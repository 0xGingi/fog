// App lock self-check: device-bound PIN, failed-try backoff, biometric unlock. `bun applock-check.ts`
// The phone's Keychain / Keystore is faked: fixed secrets, and a flag to simulate re-enrolled biometrics.
import { initSync } from './src/core/fog_core.js'
initSync({ module: await Bun.file(new URL('./src/core/fog_core_bg.wasm', import.meta.url)).arrayBuffer() })
const secrets: Record<string, string> = { dev: btoa('d'.repeat(32)), bio: btoa('b'.repeat(32)) }
let bioGone = false
;(globalThis as any).__TAURI_INTERNALS__ = {
  invoke: async (cmd: string, a: any) => {
    if (cmd === 'lock_secret') {
      if (a.bio && bioGone) throw 'invalidated'
      return a.bio ? secrets.bio : secrets.dev
    }
    if (cmd === 'lock_biometry') return 'face'
  },
}
const mem = new Map<string, unknown>()
const store = {
  get: async (k: string) => structuredClone(mem.get(k)),
  put: async (k: string, v: unknown) => void mem.set(k, structuredClone(v)),
  del: async (k: string) => void mem.delete(k),
  batch: async (rows: ReadonlyMap<string, unknown>) => {
    for (const [k, v] of structuredClone(rows)) v === null ? mem.delete(k) : mem.set(k, v)
  },
  keys: async () => [...mem.keys()],
  clear: async () => mem.clear(),
}
// A fresh copy of the module = a locked app (keys only live in memory).
const fresh = async (): Promise<typeof import('./src/db.ts')> => {
  const m = await import('./src/db.ts?' + Math.random())
  m.useStore(store)
  return m
}
const db = await fresh()
const assert = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg) }

assert(db.pinOk('482915') && !db.pinOk('123456') && !db.pinOk('111111') && !db.pinOk('98765') && !db.pinOk('654321'), 'pinOk')
await db.kv('secret', 'hello')
await db.enableLock('482915', true)
assert((mem.get('secret') as any).__fog === 1, 'records sealed')
assert((await db.lockPin()) === 6, 'pin length kept')
// A replay checkpoint must seal every key and keep its place in the
// write order even when sealing the account takes longer than a chat.
await db.kv('deleted', 'old')
await Promise.all([
  db.kv('chat:alice', 'old'),
  db.kvBatch(new Map<string, unknown>([['chat:alice', 'page'], ['account', new Uint8Array([7, 9])], ['deleted', null]])),
  db.kv('chat:alice', 'newer'),
])
assert((mem.get('account') as any).__fog === 1 && (mem.get('chat:alice') as any).__fog === 1, 'sync checkpoint sealed')
assert(!mem.has('deleted'), 'sync checkpoint removed old record')
await db.addBiometric()

let m = await fresh()
assert(!m.isUnlocked(), 'starts locked')
await m.unlockWithBiometric()
assert((await m.kv('secret')) === 'hello', 'biometric unlock reads data')
assert((await m.kv('chat:alice')) === 'newer', 'later writes win over a sealed checkpoint')
assert((await m.kv<Uint8Array>('account'))?.[1] === 9, 'ratchet state opens as bytes after restart')

// A copied database on another phone (different device secret) can't be opened with the right PIN.
m = await fresh()
secrets.dev = btoa('X'.repeat(32))
await m.unlockWithPasscode('482915').then(() => assert(false, 'other device opened it'), () => {})
secrets.dev = btoa('d'.repeat(32))

m = await fresh()
mem.set('lock', { ...(mem.get('lock') as any), fails: 0 })
for (let i = 0; i < 4; i++) await m.unlockWithPasscode('000000').catch(() => {})
assert((await m.lockDelay()) === 0, 'no wait before 5 fails')
await m.unlockWithPasscode('000000').catch(() => {})
assert((await m.lockDelay()) > 25_000, 'waits after 5 fails')
await m.unlockWithPasscode('482915').then(() => assert(false, 'tried during wait'), (e) => assert(e.message === 'wait', 'wait error'))
const l = mem.get('lock') as any
mem.set('lock', { ...l, wait: 0 })
await m.unlockWithPasscode('482915')
assert(!(mem.get('lock') as any).fails, 'fails reset on unlock')

bioGone = true
m = await fresh()
await m.unlockWithBiometric().then(() => assert(false, 'invalidated bio opened it'), (e) => assert(e === 'invalidated', 'invalidated error'))
assert(!(await m.biometricEnabled()), 'invalidated biometric turned off')
assert(db.delayAfter(4) === 0 && db.delayAfter(5) === 30_000 && db.delayAfter(30) === 3_600_000, 'delayAfter')
console.log('app lock ok')
