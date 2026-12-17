import { expect, test } from 'bun:test'
import { InboxBuffer, PAGE_SIZE, queuedBeforeResume, Receipts, type Envelope } from './src/inbox'

const envelope = (id: number, body = 'encrypted'): Envelope => ({ id, body, ts: 50, from: 'alice' })

test('individual relay frames are paged in order, including a short last page', () => {
  const buffer = new InboxBuffer()
  const pages = []
  for (let i = 1; i <= PAGE_SIZE * 2 + 1; i++) {
    const items = buffer.add(envelope(i))
    if (items) pages.push(items)
  }
  pages.push(buffer.take())
  expect(pages.map((p) => p.length)).toEqual([PAGE_SIZE, PAGE_SIZE, 1])
  expect(pages.flat().map((m) => m.id)).toEqual(Array.from({ length: PAGE_SIZE * 2 + 1 }, (_, i) => i + 1))
  expect(buffer.take()).toEqual([])
  expect(buffer.add(envelope(1, 'x'.repeat(256 * 1024)))?.length).toBe(1)
  expect(buffer.add(envelope(2))).toBeUndefined()
})

test('buffered receipts never expose another sender, conversation, or read status', () => {
  const r = new Receipts()
  for (let i = 0; i < 513; i++) r.add('alice', { t: 'receipt', s: 'delivered', ids: [String(i)] })
  r.add('alice', { t: 'receipt', s: 'read', ids: ['read'] })
  r.add('alice', { t: 'receipt', s: 'read', ids: ['group-a'], g: 'group' })
  r.add('bob', { t: 'receipt', s: 'read', ids: ['group-b'], g: 'group' })
  for (const start of [0, 256, 512]) {
    const ids = Array.from({ length: Math.min(256, 513 - start) }, (_, i) => String(start + i))
    expect(r.take()).toEqual({ peer: 'alice', packet: { t: 'receipt', s: 'delivered', ids } })
  }
  expect(r.take()).toEqual({ peer: 'alice', packet: { t: 'receipt', s: 'read', ids: ['read'] } })
  expect(r.take()).toEqual({ peer: 'alice', packet: { t: 'receipt', s: 'read', ids: ['group-a'], g: 'group' } })
  expect(r.take()).toEqual({ peer: 'bob', packet: { t: 'receipt', s: 'read', ids: ['group-b'], g: 'group' } })
  expect(r.take()).toBeUndefined()
})

test('a saved receipt queue survives a restart even after some IDs were sent', () => {
  const r = new Receipts()
  const ids = Array.from({ length: 300 }, (_, i) => String(i))
  r.add('alice', { t: 'receipt', s: 'delivered', ids })
  const snapshot = r.snapshot()
  r.take()
  r.take()
  const restored = new Receipts()
  for (const { peer, packet } of snapshot) restored.add(peer, packet)
  expect(restored.take()?.packet).toEqual({ t: 'receipt', s: 'delivered', ids: ids.slice(0, 256) })
  expect(restored.take()?.packet).toEqual({ t: 'receipt', s: 'delivered', ids: ids.slice(256) })
})

test('repeated Sender Key distributions are confirmed once while repair references stay distinct', () => {
  const r = new Receipts()
  const packet = { t: 'sk-ack', g: 'group', id: 'chain', received: true } as const
  r.add('alice', packet)
  r.add('alice', packet)
  r.add('bob', packet)
  for (const ref of ['one', 'two']) r.add('alice', { ...packet, received: false, ref })
  expect(r.take()).toEqual({ peer: 'alice', packet })
  expect(r.take()).toEqual({ peer: 'bob', packet })
  for (const ref of ['one', 'two']) expect(r.take()?.packet).toEqual({ ...packet, received: false, ref })
  expect(r.take()).toBeUndefined()
})

test('a suspended socket distinguishes queued frames from the next live one', () => {
  expect(queuedBeforeResume(79_999, 80_100, 80_000)).toBe(true)
  expect(queuedBeforeResume(80_001, 80_100, 80_000)).toBe(false)
  expect(queuedBeforeResume(20_000, 80_100, 0)).toBe(true)
  expect(queuedBeforeResume(80_000, 80_100, 0)).toBe(false)
  expect(queuedBeforeResume(20_000, 80_100, 0, false)).toBe(false)
  expect(queuedBeforeResume(20_000, 80_100, 80_000, false)).toBe(true)
  expect(queuedBeforeResume(20_000, 86_000, 80_000, false)).toBe(false)
})
