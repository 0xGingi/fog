// Key transparency. An account id is its key, so the one thing the server could lie about is which id
// a @username means. It publishes every claim and release of a username in an append-only log
// (server/src/directory.rs, entry format in core/src/kt.rs), and this module holds a full copy:
// - a username the server tells us is believed only if the log says the same;
// - our own username is watched, so nobody can be given it without us noticing;
// - contacts compare logs inside their encrypted messages, so the server can't keep a second log for
//   some of them.
import { kt_commit, kt_extend, kt_genesis, kt_index } from './core/fog_core.js'
import { kv } from './db'

/** What the server sends along with a username, to find and open its entry in the log. */
export type KtProof = { n: number; proof: string; nonce: string | null }
/** Our log's length and head, as told to contacts. */
export type KtHead = [n: number, head: string]
export type DirectoryAlert =
  /** The log gives our username to someone else. */
  | { k: 'name'; name: string }
  /** The server's log isn't a continuation of the one it showed us before. */
  | { k: 'log' }
  /** A contact was shown a different log than we were. */
  | { k: 'peer'; peer: string }
  /** For a day now the server hasn't let us check on our username. */
  | { k: 'blocked' }
type Saved = { /** The last entry about our username that we've checked. */ seen?: { name: string; at: number }; /** Checking has failed since. */ failing?: number; alerts: DirectoryAlert[] }

const ENTRY = 64
const DAY = 86_400_000
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

/** The server's log contradicts what it showed us before. Nothing it says about usernames is believed. */
export class ForkError extends Error {
  constructor() {
    super('directory_fork')
  }
}

export class Directory {
  private pk?: Uint8Array
  private log = new Uint8Array()
  private head = new Uint8Array()
  private saved: Saved = { alerts: [] }
  private pulling?: Promise<void>
  private told = new Map<string, number>()
  private heard = new Map<string, number>()

  constructor(
    private rpc: (req: Record<string, unknown>) => Promise<any>,
    private changed: () => void,
  ) {}

  get size() {
    return this.log.length / ENTRY
  }
  get alerts(): readonly DirectoryAlert[] {
    return this.saved.alerts
  }
  private get forked() {
    return this.saved.alerts.some((a) => a.k === 'log')
  }

  async load() {
    this.saved = (await kv<Saved>('kt')) ?? { alerts: [] }
    const raw = await kv<Uint8Array>('kt-log')
    if (raw && raw.length >= 32) this.use(raw.slice(0, 32), raw.slice(32))
    this.changed()
  }
  private use(pk: Uint8Array, log: Uint8Array) {
    this.pk = pk
    this.log = new Uint8Array(log)
    this.head = new Uint8Array(kt_extend(kt_genesis(pk), this.log))
  }
  private async save(patch: Partial<Saved>) {
    this.saved = { ...this.saved, ...patch }
    this.changed()
    await kv('kt', this.saved)
  }
  private async alert(a: DirectoryAlert) {
    if (this.alerts.some((x) => JSON.stringify(x) === JSON.stringify(a))) return
    console.warn('username directory:', JSON.stringify(a))
    await this.save({ alerts: [...this.alerts, a].slice(-20) })
  }
  /** The person has read the alerts. After a rewritten log, this starts over with the server's current one. */
  async dismiss() {
    const restart = this.forked
    if (restart) {
      this.pk = undefined
      this.log = new Uint8Array()
      await kv('kt-log', null)
    }
    await this.save(restart ? { alerts: [], seen: undefined } : { alerts: [] })
  }

  /** Fetch what's new in the log, checking that it continues the log we have. */
  sync(): Promise<void> {
    return (this.pulling ??= this.pull().finally(() => (this.pulling = undefined)))
  }
  private async pull() {
    if (this.forked) throw new ForkError()
    for (;;) {
      const r = await this.rpc({ t: 'kt_log', from: this.size })
      const pk = unb64(r.pk)
      const entries = unb64(r.entries)
      const fresh = !this.pk
      const head = kt_extend(fresh ? kt_genesis(pk) : this.head, entries)
      if ((!fresh && !same(pk, this.pk!)) || !(r.n >= this.size) || !same(head, unb64(r.head))) {
        await this.alert({ k: 'log' })
        throw new ForkError()
      }
      if (fresh || entries.length) {
        const log = new Uint8Array(this.log.length + entries.length)
        log.set(this.log)
        log.set(entries, this.log.length)
        this.pk = pk
        this.log = log
        this.head = new Uint8Array(head)
      }
      if (this.size >= r.n || !entries.length) break
    }
    const raw = new Uint8Array(32 + this.log.length)
    raw.set(this.pk!)
    raw.set(this.log, 32)
    await kv('kt-log', raw)
    this.changed()
  }

  /** Where the log mentions this index, oldest first. */
  private find(index: Uint8Array) {
    const at: number[] = []
    for (let i = 0, o = 0; o < this.log.length; i++, o += ENTRY) {
      if (this.log[o] === index[0] && this.log[o + 1] === index[1] && same(this.log.subarray(o, o + 32), index)) at.push(i)
    }
    return at
  }
  private opens(at: number, nonce: string, id: string) {
    return same(this.log.subarray(at * ENTRY + 32, (at + 1) * ENTRY), kt_commit(unb64(nonce), id))
  }

  /** Does the log say that `name` belongs to `id`? */
  async confirms(name: string, id: string, kt?: KtProof | null): Promise<boolean> {
    if (this.forked) throw new ForkError()
    if (!kt?.nonce) return false
    if (!this.pk || kt.n > this.size) await this.sync()
    let index: Uint8Array
    try {
      index = kt_index(this.pk!, name, unb64(kt.proof))
    } catch {
      return false
    }
    const last = this.find(index).at(-1)
    return last !== undefined && this.opens(last, kt.nonce, id)
  }

  /** Check that our username is still ours, and that nobody else was given it since we last looked. */
  async watch(id: string, name: string | null) {
    try {
      await this.sync()
      if (!name) return
      const r = await this.rpc({ t: 'kt_mine', name })
      // Changed on our main device a moment ago; the next sign-in brings the new one.
      if (r.username && r.username !== name) return
      const all = this.find(kt_index(this.pk!, name, unb64(r.proof)))
      const seen = this.saved.seen?.name === name ? this.saved.seen.at : undefined
      // The first time, whoever had the name before us doesn't matter.
      const news = seen === undefined ? all.slice(-1) : all.filter((at) => at > seen)
      const ours = (at: number, released: boolean) => r.opens.some((o: any) => o.seq === at + 1 && (released || !o.released) && this.opens(at, o.nonce, o.released ? '' : id))
      if (!all.length || (news.length && !ours(news.at(-1)!, false)) || !news.every((at) => ours(at, true))) await this.alert({ k: 'name', name })
      else if (news.length) await this.save({ seen: { name, at: news.at(-1)! } })
      if (this.saved.failing) await this.save({ failing: undefined })
    } catch (e) {
      const why = (e as Error).message
      if (why === 'offline' || why === 'slow_down' || e instanceof ForkError || !this.pk) return
      if (!this.saved.failing) await this.save({ failing: Date.now() })
      else if (Date.now() - this.saved.failing > DAY) await this.alert({ k: 'blocked' })
    }
  }

  /** Our log's head, for the next message to `peer`: once a day each is plenty. */
  tell(peer: string): KtHead | undefined {
    if (!this.pk || this.forked || Date.now() - (this.told.get(peer) ?? 0) < DAY) return
    this.told.set(peer, Date.now())
    return [this.size, b64(this.head)]
  }
  /** What a contact's log looks like. Ours must agree at that length, whichever of us is ahead. */
  async compare(peer: string, theirs: unknown) {
    if (!Array.isArray(theirs) || !Number.isSafeInteger(theirs[0]) || theirs[0] < 0 || typeof theirs[1] !== 'string') return
    if (this.forked || Date.now() - (this.heard.get(peer) ?? 0) < 60_000) return
    this.heard.set(peer, Date.now())
    const [n, head] = theirs as KtHead
    try {
      if (!this.pk || n > this.size) await this.sync()
    } catch {
      return // offline, or the log itself is wrong, which has its own alert
    }
    const at = n <= this.size && kt_extend(kt_genesis(this.pk!), this.log.subarray(0, n * ENTRY))
    if (!at || b64(at) !== head) await this.alert({ k: 'peer', peer })
  }
}
