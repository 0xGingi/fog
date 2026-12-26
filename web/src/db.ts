// IndexedDB key-value store, optionally encrypted at rest (app lock).
//
// App lock: every value is sealed with AES-256-GCM under a random data key (DEK). The DEK is stored
// only wrapped: by a key derived from your passcode (Argon2id, 64 MiB / 3 passes; older locks used
// PBKDF2-SHA256 600k) and, optionally, by a passkey's PRF output run through HKDF (Touch ID / Face ID /
// Windows Hello). Locking = reloading the page, which drops every key from memory.
//
// Phones (the app): the passcode or PIN key is also mixed with a secret held in the phone's Keychain /
// Keystore, so a copied database can't be brute-forced off the device (that's what makes a 6-digit PIN
// reasonable), and failed attempts back off. Face ID / Touch ID / fingerprint unlock wraps the data key
// with another secret the phone releases only after a biometric check.
import { argon2id } from './core/fog_core.js'
let dbp: Promise<IDBDatabase> | null = null
const idb = () =>
  (dbp ??= new Promise<IDBDatabase>((res, rej) => {
    const r = indexedDB.open('fog', 1)
    r.onupgradeneeded = () => r.result.createObjectStore('kv')
    r.onsuccess = () => res(r.result)
    r.onerror = () => rej(r.error)
  }))

/** Somewhere else to keep the records instead of IndexedDB: the bot daemon (bot/store.ts) uses a folder. */
export type Store = {
  get(key: string): Promise<unknown>
  put(key: string, value: unknown): Promise<void>
  del(key: string): Promise<void>
  /** Commit all records together or leave every record unchanged. */
  batch(records: ReadonlyMap<string, unknown>): Promise<void>
  keys(): Promise<string[]>
  clear(): Promise<void>
}
let store: Store | null = null
export const useStore = (s: Store) => void (store = s)

const subtle = crypto.subtle
const te = new TextEncoder()
const td = new TextDecoder()
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n))

type Wrapped = { iv: Uint8Array<ArrayBuffer>; ct: ArrayBuffer }
type LockRecord = {
  salt: Uint8Array<ArrayBuffer>
  iter: number
  kdf?: 'argon2id'
  pass: Wrapped
  prf?: Wrapped & { cred: ArrayBuffer; salt: Uint8Array<ArrayBuffer>; v?: 2 }
  /** The passcode key is mixed with this phone's device secret. */
  dev?: 1
  /** The passcode is a PIN of this many digits (number keypad, unlocks as soon as it's typed). */
  pin?: number
  /** The data key wrapped by the phone's biometric secret. */
  bio?: Wrapped
  /** Failed attempts in a row, and when the next one is allowed (ms since epoch). */
  fails?: number
  wait?: number
}
/** `a: 1`: the record's key name is bound in as AES-GCM additional data, so records can't be swapped. */
type Sealed = { __fog: 1; iv: Uint8Array<ArrayBuffer>; ct: ArrayBuffer; k: 'json' | 'bytes' | 'blob'; type?: string; a?: 1 }
const LOCK = 'lock'
/**
 * Turning the lock on or off converts every record, one at a time. This record (sealed, so it can't be
 * planted) says a conversion is under way ('on' / 'off'); if the app closes midway, unlocking finishes it.
 */
const MIG = 'lock-mig'
let migrating: 'on' | 'off' | null = null

let dek: CryptoKey | null = null
let dekRaw: Uint8Array<ArrayBuffer> | null = null

/** The device couldn't store something (quota, I/O). Callers must not treat the data as saved. */
export class StorageError extends Error {}

async function raw<T>(key: string, value?: unknown): Promise<T | undefined> {
  if (store) {
    try {
      if (value === undefined) return (await store.get(key)) as T | undefined
      await (value === null ? store.del(key) : store.put(key, value))
      return
    } catch (e) {
      throw new StorageError(String(e))
    }
  }
  const db = await idb()
  return new Promise((res, rej) => {
    const fail = (e: unknown) => rej(new StorageError(String(e)))
    try {
      const tx = db.transaction('kv', value === undefined ? 'readonly' : 'readwrite')
      const store = tx.objectStore('kv')
      const r = value === undefined ? store.get(key) : value === null ? store.delete(key) : store.put(value, key)
      tx.oncomplete = () => res(value === undefined ? (r.result as T) : undefined)
      tx.onerror = tx.onabort = () => fail(tx.error)
    } catch (e) {
      fail(e)
    }
  })
}

async function seal(key: string, v: unknown): Promise<Sealed> {
  const iv = rand(12)
  const [k, bytes, type] =
    v instanceof Blob ? (['blob', await v.arrayBuffer(), v.type] as const) : v instanceof Uint8Array ? (['bytes', v, undefined] as const) : (['json', te.encode(JSON.stringify(v)), undefined] as const)
  return { __fog: 1, iv, ct: await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(key) }, dek!, bytes as BufferSource), k, type, a: 1 }
}
async function unseal(key: string, s: Sealed): Promise<unknown> {
  if (!dek) throw new Error('locked')
  const pt = await subtle.decrypt(s.a ? { name: 'AES-GCM', iv: s.iv, additionalData: te.encode(key) } : { name: 'AES-GCM', iv: s.iv }, dek, s.ct)
  return s.k === 'blob' ? new Blob([pt], { type: s.type }) : s.k === 'bytes' ? new Uint8Array(pt) : JSON.parse(td.decode(pt))
}
const isSealed = (v: any): v is Sealed => v && typeof v === 'object' && v.__fog === 1

/**
 * Writes to one key commit in the order they were made, though sealing each takes a while: otherwise
 * an older snapshot still being sealed could land after a newer one (a just-received message gone).
 * Converting a key for the lock (read, seal or unseal, write back) waits its turn the same way.
 */
const queues = new Map<string, Promise<unknown>>()
function inTurn<T>(key: string | string[], f: () => Promise<T>): Promise<T> {
  // Reserve every key together, before awaiting any prior write. Two overlapping
  // batches cannot deadlock, and a single-key write cannot overtake a batch.
  const keys = typeof key === 'string' ? [key] : key
  const ready = typeof key === 'string' ? queues.get(key) ?? Promise.resolve() : Promise.all(keys.map((k) => queues.get(k)))
  const run = ready.then(f)
  const tail = run.catch(() => {})
  for (const k of keys) queues.set(k, tail)
  void tail.then(() => {
    for (const k of keys) if (queues.get(k) === tail) queues.delete(k)
  })
  return run
}

let generation = 0
/** Save the chats and the key state used to open them together. Encrypt first,
 * then open a single transaction with no async gaps between its writes. */
export function kvBatch(records: ReadonlyMap<string, unknown>) {
  const epoch = generation
  const rows = new Map(records)
  return inTurn([...rows.keys()], async () => {
    try {
      if (dek && migrating !== 'off') {
        await Promise.all([...rows].map(async ([key, value]) => {
          if (value !== null) rows.set(key, await seal(key, value))
        }))
      }
      const db = store ? null : await idb()
      if (epoch !== generation) throw new StorageError('Store cleared')
      if (store) return await store.batch(rows)
      await new Promise<void>((resolve, reject) => {
        const tx = db!.transaction('kv', 'readwrite')
        const table = tx.objectStore('kv')
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error)
        try {
          for (const [k, v] of rows) v === null ? table.delete(k) : table.put(v, k)
        } catch (e) {
          tx.abort()
          reject(e)
        }
      })
    } catch (e) {
      throw new StorageError(String(e))
    }
  })
}

/** get (value omitted), put (value), or delete (null). Transparent encryption when the app lock is on. */
export async function kv<T>(key: string, value?: T | null): Promise<T | undefined> {
  if (value === undefined) {
    const v = await raw<unknown>(key)
    if (isSealed(v)) return (await unseal(key, v)) as T
    // With the lock on, everything we wrote is sealed: a plaintext record was planted, so ignore it.
    // (Except while records are being converted: then some are legitimately still plaintext.)
    return v !== undefined && key !== LOCK && !migrating && (await lockIsOn()) ? undefined : (v as T | undefined)
  }
  // Seal before opening the transaction: IndexedDB transactions don't survive awaiting other work.
  // While the lock is being turned off, new writes go in plaintext (the key is about to be dropped).
  const epoch = generation
  return inTurn(key, async () => {
    const row = value !== null && dek && key !== LOCK && migrating !== 'off' ? await seal(key, value) : value
    if (epoch === generation) return raw<T>(key, row)
  })
}

export async function kvClear() {
  generation++
  lockOn = Promise.resolve(false)
  dek = dekRaw = null
  migrating = null
  if (store) return store.clear()
  // The few small things kept outside kv (recent emoji) go too: the next person on this browser
  // shouldn't see them.
  try {
    localStorage.clear()
  } catch {}
  const db = await idb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite')
    tx.objectStore('kv').clear()
    tx.oncomplete = () => resolve()
    tx.onerror = tx.onabort = () => reject(new StorageError(String(tx.error)))
  })
}

/** The ids of the attachments stored here. */
export const storedFiles = async () => new Set((await allKeys()).filter((k) => k.startsWith('att:')).map((k) => k.slice(4)))
async function allKeys(): Promise<string[]> {
  if (store) return (await store.keys()).filter((k) => k !== LOCK && k !== MIG)
  const db = await idb()
  return new Promise((res) => {
    const r = db.transaction('kv').objectStore('kv').getAllKeys()
    r.onsuccess = () => res((r.result as string[]).filter((k) => k !== LOCK && k !== MIG))
  })
}

// ---------- app lock ----------
const lockRecord = () => raw<LockRecord>(LOCK)
let lockOn: Promise<boolean> | null = null
const lockIsOn = () => (lockOn ??= lockRecord().then((l) => !!l))
export const lockEnabled = async () => !!(await lockRecord())
export const passkeyEnabled = async () => !!(await lockRecord())?.prf
export const isUnlocked = () => !!dek

async function hkdfKey(ikm: BufferSource, info: string, salt: BufferSource = new Uint8Array(32)) {
  const base = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: te.encode(info) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}
async function passKey(code: string, salt: Uint8Array<ArrayBuffer>, iter: number, kdf?: 'argon2id', dev?: Uint8Array<ArrayBuffer> | null) {
  if (kdf === 'argon2id') {
    const k = new Uint8Array(argon2id(code, salt))
    return dev ? hkdfKey(k, 'fog/applock/dev/v1', dev) : subtle.importKey('raw', k, 'AES-GCM', false, ['encrypt', 'decrypt'])
  }
  const base = await subtle.importKey('raw', te.encode(code), 'PBKDF2', false, ['deriveKey'])
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}
async function wrap(kek: CryptoKey, data: Uint8Array<ArrayBuffer>): Promise<Wrapped> {
  const iv = rand(12)
  return { iv, ct: await subtle.encrypt({ name: 'AES-GCM', iv }, kek, data) }
}
async function useDek(bytes: Uint8Array<ArrayBuffer>) {
  dekRaw = bytes
  dek = await subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const l = await lockRecord()
  if (l?.fails) await raw(LOCK, { ...l, fails: undefined, wait: undefined })
  // Records sealed before key binding existed get re-sealed with it.
  for (const k of await allKeys())
    await inTurn(k, async () => {
      const v = await raw<unknown>(k)
      if (isSealed(v) && !v.a) await raw(k, await seal(k, await unseal(k, v)))
    })
  // Turning the lock on or off was interrupted (app closed, storage error): finish it now.
  const m = await raw<unknown>(MIG)
  migrating = isSealed(m) ? ((await unseal(MIG, m)) as 'on' | 'off') : null
  if (migrating === 'on') await finishOn()
  else if (migrating === 'off') await finishOff()
}
/** Seal every record still in plaintext, then mark the conversion done. */
async function finishOn() {
  // Each value is re-read right before sealing it, in turn with other writes to its key, so writes
  // that land mid-migration aren't lost.
  for (const k of await allKeys())
    await inTurn(k, async () => {
      const v = await raw<unknown>(k)
      if (v !== undefined && !isSealed(v)) await raw(k, await seal(k, v))
    })
  await raw(MIG, null)
  migrating = null
}
/** Decrypt every sealed record, then remove the lock (and the key) for good. */
async function finishOff() {
  for (const k of await allKeys())
    await inTurn(k, async () => {
      const v = await raw<unknown>(k)
      if (isSealed(v)) await raw(k, await unseal(k, v))
    })
  await raw(LOCK, null)
  await raw(MIG, null)
  lockOn = Promise.resolve(false)
  dek = dekRaw = null
  migrating = null
}

/** Milliseconds until the next passcode attempt is allowed (0: now). */
export const lockDelay = async () => Math.max(0, ((await lockRecord())?.wait ?? 0) - Date.now())
/** After 5 wrong tries: 30 s, then doubling, up to an hour. */
export const delayAfter = (fails: number) => (fails < 5 ? 0 : Math.min(30_000 * 2 ** (fails - 5), 3_600_000))

export async function unlockWithPasscode(code: string) {
  const l = await lockRecord()
  if (!l) return
  // ponytail: wall-clock backoff; moving the phone's clock skips it. The device binding is what stops offline guessing.
  if ((l.wait ?? 0) > Date.now()) throw new Error('wait')
  let bytes: Uint8Array<ArrayBuffer>
  try {
    const kek = await passKey(code, l.salt, l.iter, l.kdf, l.dev ? await deviceSecret() : null)
    bytes = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: l.pass.iv }, kek, l.pass.ct))
  } catch {
    const fails = (l.fails ?? 0) + 1
    await raw(LOCK, { ...l, fails, wait: Date.now() + delayAfter(fails) })
    throw new Error('wrong_passcode')
  }
  await useDek(bytes)
}

/** The lock's passcode is a PIN: its length, else 0. */
export const lockPin = async () => (await lockRecord())?.pin ?? 0

/** Locks made on this device bind the passcode to it (see the top of this file). */
async function passRecord(code: string, pin: boolean) {
  const salt = rand(16)
  const dev = await deviceSecret()
  return { salt, iter: 0, kdf: 'argon2id' as const, dev: dev ? (1 as const) : undefined, pin: pin ? code.length : undefined, pass: await wrap(await passKey(code, salt, 0, 'argon2id', dev), dekRaw!) }
}

/**
 * Turn the lock on: new data key, wrapped by the passcode, then every stored value re-sealed.
 * The wrapped key is saved before any record is sealed, and the conversion is marked as under way,
 * so closing the app midway never leaves a record sealed under a key that wasn't kept.
 */
export async function enableLock(code: string, pin = false) {
  const bytes = rand(32)
  dekRaw = bytes
  const rec: LockRecord = await passRecord(code, pin)
  dek = await subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
  await raw(MIG, await seal(MIG, 'on'))
  migrating = 'on'
  await raw(LOCK, rec)
  lockOn = Promise.resolve(true)
  lockPrivacy(true)
  await finishOn()
}

export async function changePasscode(code: string, pin = false) {
  const l = await lockRecord()
  if (!l || !dekRaw) return
  // Changing the passcode also upgrades older PBKDF2 locks to Argon2id (and binds it to this phone).
  await raw(LOCK, { ...l, ...(await passRecord(code, pin)) })
}

/** Turn the lock off: decrypt everything back in place (resumed on the next unlock if interrupted). Requires being unlocked. */
export async function disableLock() {
  if (!dek) return
  await raw(MIG, await seal(MIG, 'off'))
  migrating = 'off'
  await finishOff()
  lockPrivacy(false)
  void native?.invoke('lock_forget').catch(() => {})
}

/** Rough passcode strength in bits (character pool × length, penalised for repeats and sequences). */
export function passcodeBits(code: string) {
  if (!code) return 0
  const pool = (/[0-9]/.test(code) ? 10 : 0) + (/[a-z]/.test(code) ? 26 : 0) + (/[A-Z]/.test(code) ? 26 : 0) + (/[^0-9a-zA-Z]/.test(code) ? 33 : 0)
  let bits = code.length * Math.log2(Math.max(pool, 2))
  const unique = new Set(code).size
  if (unique < code.length / 2) bits /= 2
  if (/(0123|1234|2345|3456|4567|5678|6789|abcd|qwer|asdf|password|fogfog)/i.test(code)) bits -= 20
  return Math.max(0, Math.round(bits))
}
export const MIN_PASSCODE_BITS = 40
/** 6+ digits, not all the same and not a run like 123456 or 987654. */
export const pinOk = (pin: string) => /^\d{6,}$/.test(pin) && new Set(pin).size > 1 && !'01234567890123456789 98765432109876543210'.includes(pin)

// ---------- passkey (WebAuthn PRF) ----------
export const passkeySupported = () => typeof PublicKeyCredential !== 'undefined' && !('__TAURI_INTERNALS__' in window)

async function prfOutput(cred: ArrayBuffer, salt: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> {
  const a = (await navigator.credentials.get({
    publicKey: { challenge: rand(32), allowCredentials: [{ type: 'public-key', id: cred }], userVerification: 'required', extensions: { prf: { eval: { first: salt } } } as any },
  })) as PublicKeyCredential | null
  const out = (a?.getClientExtensionResults() as any)?.prf?.results?.first as ArrayBuffer | undefined
  if (!out) throw new Error('prf_unsupported')
  return out
}
/** Passkey PRF output → wrapping key via HKDF (v2). Locks made before v2 used the output directly. */
async function prfKey(out: ArrayBuffer, v?: 2) {
  if (v !== 2) return subtle.importKey('raw', out, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const base = await subtle.importKey('raw', out, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: te.encode('fog/applock/prf/v2') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

/** Register a passkey whose PRF output also wraps the data key. Requires being unlocked. */
export async function addPasskey() {
  const l = await lockRecord()
  if (!l || !dekRaw) throw new Error('locked')
  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: rand(32),
      rp: { name: 'Fog' },
      user: { id: rand(16), name: 'Fog app lock', displayName: 'Fog app lock' },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      extensions: { prf: {} } as any,
    },
  })) as PublicKeyCredential | null
  if (!cred || !(cred.getClientExtensionResults() as any)?.prf?.enabled) throw new Error('prf_unsupported')
  const salt = rand(32)
  const kek = await prfKey(await prfOutput(cred.rawId, salt), 2)
  await raw(LOCK, { ...l, prf: { ...(await wrap(kek, dekRaw)), cred: cred.rawId, salt, v: 2 } })
}

export async function removePasskey() {
  const l = await lockRecord()
  if (l) await raw(LOCK, { ...l, prf: undefined })
}

export async function unlockWithPasskey() {
  const l = await lockRecord()
  if (!l?.prf) throw new Error('no_passkey')
  const kek = await prfKey(await prfOutput(l.prf.cred, l.prf.salt), l.prf.v)
  await useDek(new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: l.prf.iv }, kek, l.prf.ct)))
}

// ---------- phones: device secret and biometric unlock (Keychain / Keystore, through the app) ----------
const native = (globalThis as { __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<any> } }).__TAURI_INTERNALS__
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
/** Rejects with 'cancelled', 'invalidated' (biometrics changed), 'failed' or 'unsupported' (desktop). */
const nativeSecret = async (bio: boolean, create = false) => unb64(await native!.invoke('lock_secret', { bio, create }))
let devSecret: Promise<Uint8Array<ArrayBuffer> | null> | null = null
/** This phone's device secret; null in a browser or on desktop. */
const deviceSecret = () => (devSecret ??= native ? nativeSecret(false).catch(() => null) : Promise.resolve(null))
/** A PIN is offered only where it's bound to the device. */
export const pinSupported = async () => !!(await deviceSecret())
/** Keep Fog's content out of the phone's app switcher while the lock is on. */
export const lockPrivacy = (on: boolean) => void native?.invoke('lock_privacy', { on }).catch(() => {})

/** Biometrics that can unlock Fog here: 'face' | 'touch' | 'optic' (iOS), 'biometric' (Android), or ''. */
export const biometry = async (): Promise<string> => (native ? ((await native.invoke('lock_biometry').catch(() => '')) as string) : '')
export const biometricEnabled = async () => !!(await lockRecord())?.bio
const bioKey = (secret: Uint8Array<ArrayBuffer>) => hkdfKey(secret, 'fog/applock/bio/v1')

/** Turn on biometric unlock (asks for Face ID / a fingerprint once to prove it works). Requires being unlocked. */
export async function addBiometric() {
  const l = await lockRecord()
  if (!l || !dekRaw) throw new Error('locked')
  const kek = await bioKey(await nativeSecret(true, true))
  await raw(LOCK, { ...l, bio: await wrap(kek, dekRaw) })
}

export async function removeBiometric() {
  const l = await lockRecord()
  if (l) await raw(LOCK, { ...l, bio: undefined })
  await native?.invoke('lock_forget').catch(() => {})
}

/** Rejects with 'cancelled', 'invalidated' (faces or fingers changed: biometric unlock is turned off) or 'failed'. */
export async function unlockWithBiometric() {
  const l = await lockRecord()
  if (!l?.bio) throw 'failed'
  let secret: Uint8Array<ArrayBuffer>
  try {
    secret = await nativeSecret(true)
  } catch (e) {
    if (e === 'invalidated') await raw(LOCK, { ...l, bio: undefined })
    throw e
  }
  try {
    await useDek(new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: l.bio.iv }, await bioKey(secret), l.bio.ct)))
  } catch {
    throw 'failed'
  }
}
