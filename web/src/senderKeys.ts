// Device-local libsignal Sender Keys. All mutations run under fog.ts's serial queue.
// Distribution messages are secret: only put them inside pairwise Signal sessions.
// Neither these records nor transport acknowledgements belong in chat archives.
import { SenderChain, type Account } from './core/fog_core.js'
import { kv } from './db'
import type { Group } from './groups'

type RecordBytes = { id: string; bytes: string }
type Outgoing = RecordBytes & { context: string; born: number; count: number }
type Incoming = { hash: string; records: Record<string, RecordBytes[]> }
const encode = (raw: Uint8Array) => {
  let s = ''
  for (let i = 0; i < raw.length; i += 8192) s += String.fromCharCode(...raw.subarray(i, i + 8192))
  return btoa(s)
}
const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const address = (peer: string, device: number) => peer + '.' + device
const tx = (id: string) => 'sender-key:' + id
const rx = (id: string) => 'received-keys:' + id
// Losing these on a restart only causes a fresh distribution at the current iteration.
type Recent = { message: string; at: number; targets: Set<string> }
const confirmed = new Map<string, { id: string; devices: Set<string>; recent: Map<string, Recent> }>()

// A device restored from an archive has its chat history but no receiving chains.
// Match a negative acknowledgement only to a recent ciphertext we actually sent to
// that device. Keep message ids, never an old distribution or a copy of the text.
export const ciphertextRef = async (body: Uint8Array) => encode(new Uint8Array(await crypto.subtle.digest('SHA-256', body as BufferSource)))

export async function rememberBroadcast(group: string, id: string, body: Uint8Array, message: string) {
  const cur = confirmed.get(group)
  if (cur?.id !== id || !cur.devices.size) return
  const ref = await ciphertextRef(body)
  const targets = new Set<string>()
  if (cur.recent.size >= 32) cur.recent.delete(cur.recent.keys().next().value!)
  cur.recent.set(ref, { message, at: Date.now(), targets })
  return (peer: string, device: number) => targets.add(address(peer, device))
}

export function confirmKey(group: string, id: string, peer: string, device: number, received: boolean, ref?: string) {
  const cur = confirmed.get(group)
  if (cur?.id !== id) return
  const target = address(peer, device)
  if (received) {
    cur.devices.add(target)
    return
  }
  cur.devices.delete(target)
  const retry = ref && cur.recent.get(ref)
  if (retry && retry.targets.delete(target) && Date.now() - retry.at < 300_000) return retry.message
}

export function hasKey(group: string, id: string, peer: string, device: number) {
  const cur = confirmed.get(group)
  return cur?.id === id && cur.devices.has(address(peer, device))
}

export async function dropSendingKey(group: string) {
  confirmed.delete(group)
  await kv(tx(group), null)
}

export async function dropGroupKeys(group: string, batch?: Map<string, unknown>) {
  if (batch) {
    batch.set(rx(group), null)
    return dropSendingKey(group)
  }
  await Promise.all([dropSendingKey(group), kv(rx(group), null)])
}

export async function encryptGroup(acct: Account, group: string, g: Group, plaintext: Uint8Array) {
  // Rotate immediately on a departure even before the owner has signed the new roster.
  const context = JSON.stringify([acct.id, acct.device, g.hash, [...(g.gone ?? [])].sort()])
  const prev = await kv<Outgoing>(tx(group))
  const now = Date.now()
  const reuse = prev?.context === context && Math.abs(now - prev.born) < 7 * 86400_000 && prev.count < 1000
  const chain = reuse ? SenderChain.load(acct.id, acct.device, prev.id, decode(prev.bytes)) : SenderChain.create(acct.id, acct.device)
  try {
    const id = chain.id
    // A new device must start at THIS message, never at the beginning of the chain.
    const distribution = chain.distribution()
    const ciphertext = chain.encrypt(plaintext)
    // A failed write must prevent the ciphertext from ever leaving this device.
    await kv<Outgoing>(tx(group), { context, id, bytes: encode(chain.save()), born: reuse ? prev.born : now, count: reuse ? prev.count + 1 : 1 })
    if (confirmed.get(group)?.id !== id) confirmed.set(group, { id, devices: new Set(), recent: new Map() })
    return { id, distribution, ciphertext }
  } finally {
    chain.free()
  }
}

export async function decryptGroup(group: string, hash: string, peer: string, device: number, ciphertext: Uint8Array, distribution?: Uint8Array, batch?: Map<string, unknown>) {
  const id = SenderChain.message_id(ciphertext)
  const record = rx(group)
  const saved = batch?.has(record) ? batch.get(record) as Incoming | null : await kv<Incoming>(record)
  const records = saved?.hash === hash ? saved.records : {}
  const key = address(peer, device)
  const keys = records[key] ?? []
  const existing = keys.find((k) => k.id === id)
  if (!existing && !distribution) return { id }
  const chain = existing ? SenderChain.load(peer, device, id, decode(existing.bytes)) : SenderChain.accept(peer, device, distribution!)
  try {
    if (chain.id !== id) throw new Error('Wrong sender key distribution')
    const plaintext = chain.decrypt(ciphertext)
    // Keep one preceding chain for out-of-order traffic around scheduled rotations.
    const next = [{ id, bytes: encode(chain.save()) }, ...keys.filter((k) => k.id !== id)].slice(0, 2)
    // Advance only after validation. Within a replay page the next envelope
    // uses this staged chain and the chat and chain commit in one transaction.
    return { id, plaintext, commit: async () => {
      records[key] = next
      if (batch) batch.set(record, { hash, records })
      else await kv<Incoming>(record, { hash, records })
    } }
  } finally {
    chain.free()
  }
}
