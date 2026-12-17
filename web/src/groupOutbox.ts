// Signed membership updates and departures have a different lifetime from chat messages.
// A failed recipient needs its own retry, even if the user left and deleted the chat.
import { kv } from './db'
import type { GroupPacket } from './groups'

export type GroupNotice = GroupPacket | { t: 'leave'; g: string; gv?: number }
type Delivery = { notice: GroupNotice; to: string[] }
type Send = (peer: string, notice: GroupNotice) => Promise<void>

export class GroupOutbox {
  private jobs: Delivery[] = []
  private writing = Promise.resolve()
  private running?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  private delay = 2_000
  private again = false

  constructor(private online: () => boolean, private send: Send, private changed: () => void) {}

  async load() {
    this.jobs = (await kv<Delivery[]>('group-outbox')) ?? []
    this.changed()
    return this.jobs.map((j) => j.notice)
  }

  pending(id: string) {
    return new Set(this.jobs.filter((job) => job.notice.g === id).flatMap((job) => job.to)).size
  }

  waitingFor(id: string, peer: string) {
    return this.jobs.some((job) => job.notice.g === id && job.to.includes(peer))
  }

  // Enqueues race delivery checkpoints. Compute the next immutable snapshot after
  // the previous write, and expose it to flush() only once the write succeeds.
  private change(update: (jobs: Delivery[]) => Delivery[]) {
    const write = this.writing.then(async () => {
      const next = update(this.jobs)
      await kv('group-outbox', next.length ? next : null)
      this.jobs = next
      this.changed()
    })
    this.writing = write.catch(() => {})
    return write
  }

  async enqueue(notice: GroupNotice, to: string[]) {
    if (to.length) await this.change((jobs) => [...jobs, { notice, to: [...new Set(to)] }])
  }

  // Reconnect and explicit retry both wake the queue. Never let a missed removal be overtaken
  // by a later reinvite, or one unreachable member stall delivery to everyone else.
  flush(): Promise<void> {
    clearTimeout(this.timer)
    if (this.running) {
      this.again = true
      return this.running
    }
    if (!this.online() || !this.jobs.length) return Promise.resolve()
    this.running = this.drain().finally(() => {
      this.running = undefined
      if (!this.jobs.length) this.delay = 2_000
      else if (this.online()) {
        this.timer = setTimeout(() => void this.flush(), this.delay)
        this.delay = Math.min(this.delay * 2, 300_000)
      }
    })
    return this.running
  }

  private async drain() {
    do {
      this.again = false
      const blocked = new Set<string>()
      for (const job of [...this.jobs]) {
        const { notice } = job
        const delivered = new Set<string>()
        for (const peer of job.to) {
          if (!this.online()) break
          const target = notice.g + '/' + peer
          if (blocked.has(target)) continue
          try {
            await this.send(peer, notice)
            delivered.add(peer)
          } catch (e) {
            // A deleted account or a bot allowlist refusal is permanent. In particular, never
            // fall back to unsealed delivery when the recipient refused a sealed message.
            if (e instanceof Error && ['not_found', 'not_allowed'].includes(e.message)) delivered.add(peer)
            else blocked.add(target)
          }
        }
        if (delivered.size) {
          const to = job.to.filter((peer) => !delivered.has(peer))
          // A failed checkpoint just replays already signed, idempotent notices.
          await this.change((jobs) => jobs.flatMap((j) => j !== job ? [j] : to.length ? [{ notice, to }] : [])).catch(() => {})
        }
        if (!this.online()) return
      }
    } while (this.again)
  }
}
