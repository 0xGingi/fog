// bun test directory.test.ts (after bun run core and cargo build --release -p fog-server).
// The app's username checks against a real relay, then against one that lies.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Account, initSync, new_mnemonic, solve_pow } from './src/core/fog_core.js'
import { useStore } from './src/db'
import { Directory, ForkError } from './src/directory'

initSync({ module: await Bun.file(new URL('./src/core/fog_core_bg.wasm', import.meta.url)).arrayBuffer() })
const dir = mkdtempSync(join(tmpdir(), 'fog-directory-'))
const PORT = 18_000 + Math.floor(Math.random() * 2000)
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64')
type Rpc = (req: Record<string, unknown>) => Promise<any>

let relay: ReturnType<typeof Bun.spawn>
/** A relay on its own database. Two of them are what a server with two versions of the truth looks like. */
async function start(db: string, port = PORT) {
  const p = Bun.spawn([new URL('../target/release/fog-server', import.meta.url).pathname], {
    env: { ...process.env, FOG_ADDR: `127.0.0.1:${port}`, FOG_DB: join(dir, db), FOG_BLOBS: join(dir, 'blobs'), FOG_STUN: 'off', FOG_POW_BITS: '1', FOG_SIGNUP_BURST: '100' },
    stderr: 'ignore',
  })
  for (let i = 0; i < 100; i++) {
    if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) return p
    await Bun.sleep(50)
  }
  throw new Error('relay did not start')
}
async function signUp(port = PORT, acct = Account.create(new_mnemonic(), Date.now())) {
  const host = `127.0.0.1:${port}`
  const ws = new WebSocket(`ws://${host}/ws`)
  const pending = new Map<number, (m: any) => void>()
  let rid = 0
  let nonce = ''
  await new Promise<void>((res) => {
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data as string)
      if (m.t === 'challenge') {
        nonce = m.nonce
        const c = new TextEncoder().encode(`fog-auth-v1|${host}|${nonce}`)
        ws.send(JSON.stringify({ id: acct.id, device: 1, sig: b64(acct.sign(c)), main: acct.main_public(), msig: b64(acct.main_sign(c)) }))
      } else if (m.t === 'ready') res()
      else pending.get(m.rid)?.(m)
    }
  })
  const rpc: Rpc = (req) =>
    new Promise((res, rej) => {
      pending.set(++rid, (m) => (m.error ? rej(new Error(m.error)) : res(m)))
      ws.send(JSON.stringify({ ...req, rid }))
    })
  await rpc({ t: 'keys', keys: JSON.parse(acct.keys(1, 1)), replace: true, pow: solve_pow(nonce, 1) })
  return { id: acct.id, rpc }
}

const storage = new Map<string, unknown>()
beforeAll(async () => void (relay = await start('a.db')))
afterAll(async () => {
  relay.kill()
  await relay.exited
  rmSync(dir, { recursive: true, force: true })
})
beforeEach(() => {
  storage.clear()
  useStore({
    get: async (k) => structuredClone(storage.get(k)),
    put: async (k, v) => void storage.set(k, structuredClone(v)),
    del: async (k) => void storage.delete(k),
    batch: async (rows) => rows.forEach((v, k) => storage.set(k, v)),
    keys: async () => [...storage.keys()],
    clear: async () => storage.clear(),
  })
})
const name = (s: string) => `${s}_${Math.random().toString(36).slice(2, 8)}`

test('an honest answer is confirmed, and survives a restart and a change of owner', async () => {
  const [alice, bob, carol] = [await signUp(), await signUp(), await signUp()]
  const bobby = name('bob')
  await bob.rpc({ t: 'username', name: bobby })
  const d = new Directory(alice.rpc, () => {})
  const r = await alice.rpc({ t: 'lookup', name: bobby })
  expect(r.id).toBe(bob.id)
  expect(await d.confirms(bobby, r.id, r.kt)).toBe(true)
  const p = await alice.rpc({ t: 'profile', id: bob.id })
  expect(await d.confirms(p.username, bob.id, p.kt)).toBe(true)

  const again = new Directory(alice.rpc, () => {})
  await again.load()
  expect(again.size).toBe(d.size)

  await bob.rpc({ t: 'username', name: name('robert') })
  await carol.rpc({ t: 'username', name: bobby })
  const now = await alice.rpc({ t: 'lookup', name: bobby })
  expect(await again.confirms(bobby, carol.id, now.kt)).toBe(true)
  expect(await again.confirms(bobby, bob.id, now.kt)).toBe(false)
  expect(again.alerts).toEqual([])
})

test('naming someone else is refused, however the proof is dressed up', async () => {
  const [alice, bob, mallory] = [await signUp(), await signUp(), await signUp()]
  const [bobby, mal] = [name('bob'), name('mal')]
  await bob.rpc({ t: 'username', name: bobby })
  await mallory.rpc({ t: 'username', name: mal })
  const d = new Directory(alice.rpc, () => {})
  const real = (await alice.rpc({ t: 'lookup', name: bobby })).kt
  const theirs = (await alice.rpc({ t: 'lookup', name: mal })).kt
  expect(await d.confirms(bobby, mallory.id, real)).toBe(false)
  expect(await d.confirms(bobby, mallory.id, theirs)).toBe(false) // a proof for another name
  expect(await d.confirms(bobby, mallory.id, { ...real, nonce: theirs.nonce })).toBe(false)
  expect(await d.confirms(bobby, bob.id, { ...real, nonce: null })).toBe(false)
  expect(await d.confirms(bobby, bob.id, undefined)).toBe(false) // a server without a log
  expect(await d.confirms(bobby, bob.id, real)).toBe(true)
})

test('the owner notices their name being given away, even if it was given back', async () => {
  const [bob, mallory] = [await signUp(), await signUp()]
  const bobby = name('bob')
  await bob.rpc({ t: 'username', name: bobby })
  // The log is honest about what happened (it has to be); the server's answers to Bob are not.
  const rpc: Rpc = async (req) => {
    const r = await bob.rpc(req)
    return req.t === 'kt_mine' ? { ...r, username: bobby } : r
  }
  const d = new Directory(rpc, () => {})
  await d.watch(bob.id, bobby)
  await d.watch(bob.id, bobby)
  expect(d.alerts).toEqual([])
  await bob.rpc({ t: 'username', name: name('tmp') })
  await mallory.rpc({ t: 'username', name: bobby })
  const during = new Directory(rpc, () => {})
  await during.load()
  await during.watch(bob.id, bobby)
  expect(during.alerts).toEqual([{ k: 'name', name: bobby }])

  await mallory.rpc({ t: 'username', name: name('tmp') })
  await bob.rpc({ t: 'username', name: bobby })
  await d.watch(bob.id, bobby)
  expect(d.alerts).toEqual([{ k: 'name', name: bobby }])
})

test('taking a name back yourself is no alarm', async () => {
  const bob = await signUp()
  const bobby = name('bob')
  await bob.rpc({ t: 'username', name: bobby })
  const d = new Directory(bob.rpc, () => {})
  await d.watch(bob.id, bobby)
  await bob.rpc({ t: 'username', name: name('tmp') })
  await d.watch(bob.id, bobby) // another device of ours, which hasn't heard yet
  await bob.rpc({ t: 'username', name: bobby })
  await d.watch(bob.id, bobby)
  expect(d.alerts).toEqual([])
})

test('a rewritten or shortened log is refused until the person starts over', async () => {
  const bob = await signUp()
  const bobby = name('bob')
  await bob.rpc({ t: 'username', name: bobby })
  let lie: (r: any) => any = (r) => r
  const d = new Directory(async (req) => (req.t === 'kt_log' ? lie(await bob.rpc(req)) : bob.rpc(req)), () => {})
  await d.sync()
  const kt = (await bob.rpc({ t: 'lookup', name: bobby })).kt
  lie = (r) => ({ ...r, n: r.n - 1 })
  await expect(d.sync()).rejects.toBeInstanceOf(ForkError)
  expect(d.alerts).toEqual([{ k: 'log' }])
  lie = (r) => r
  await expect(d.confirms(bobby, bob.id, kt)).rejects.toBeInstanceOf(ForkError)
  await d.dismiss()
  expect(await d.confirms(bobby, bob.id, kt)).toBe(true)

  // A changed entry shows in the head.
  const e = new Directory(async (req) => {
    const r = await bob.rpc(req)
    const entries = Buffer.from(r.entries, 'base64')
    if (entries.length) entries[40]! ^= 1
    return { ...r, entries: entries.toString('base64') }
  }, () => {})
  await expect(e.sync()).rejects.toBeInstanceOf(ForkError)
})

test('two contacts shown different logs find out from each other', async () => {
  const other = await start('b.db', PORT + 2000)
  try {
    const [alice, bob] = [await signUp(), await signUp(PORT + 2000)]
    await alice.rpc({ t: 'username', name: name('one') })
    await bob.rpc({ t: 'username', name: name('two') })
    const [a, b] = [new Directory(alice.rpc, () => {}), new Directory(bob.rpc, () => {})]
    await a.sync()
    await b.sync()
    await a.compare(bob.id, b.tell(alice.id))
    expect(a.alerts).toEqual([{ k: 'peer', peer: bob.id }])

    // On the same log, being behind or ahead is fine, and so is nonsense from an older app.
    const carol = await signUp()
    const c = new Directory(carol.rpc, () => {})
    await c.sync()
    const early = c.tell(alice.id)
    await carol.rpc({ t: 'username', name: name('new') })
    await c.sync()
    const d = new Directory(alice.rpc, () => {})
    await d.compare('p1', early)
    await d.compare('p2', c.tell('p2'))
    await c.compare('p3', early)
    await d.compare('p4', ['x', 1])
    expect([...d.alerts, ...c.alerts]).toEqual([])
    expect(c.tell('p2')).toBeUndefined() // once a day each
    await d.compare('p5', [d.size + 50, 'AAAA'])
    expect(d.alerts).toEqual([{ k: 'peer', peer: 'p5' }])
  } finally {
    other.kill()
    await other.exited
  }
})
