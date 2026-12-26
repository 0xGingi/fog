// bun test groups.test.ts (after bun run core)
import { beforeEach, expect, test } from 'bun:test'
import { Account, initSync, new_mnemonic, verify } from './src/core/fog_core.js'
import { kv, kvBatch, StorageError, useStore } from './src/db'
import { ciphertextRef, confirmKey, decryptGroup, dropGroupKeys, dropSendingKey, encryptGroup, hasKey, rememberBroadcast } from './src/senderKeys'
import { GroupOutbox, type GroupNotice } from './src/groupOutbox'
import type { Chat, Msg, Sys } from './src/fog'
import { alertMode, badgeCount, groupActivity, hasMention, messageAlert } from './src/chatPreferences'
import { audience, canRetry, checkpoint, deliveryCount, eligible, msgStatus, outstanding, receipt, recipients, recipientStatus } from './src/delivery'
import { canPost, canRepeatHandoff, carryMembership, compareGroup, currentLeave, MAX_GROUP, needsTransfer, noteLock, readGroup, retirement, signedSnapshot, signGroup } from './src/groups'

initSync({ module: await Bun.file(new URL('./src/core/fog_core_bg.wasm', import.meta.url)).arrayBuffer() })
const [alice, bob, carol, dave] = Array.from({ length: 4 }, () => Account.create(new_mnemonic(), Date.now()))
const id = 'g:' + alice.id + ':' + 'a'.repeat(22)
const create = () => signGroup(alice, id, {}, { name: 'Kitchen', add: [bob.id, carol.id] })
const storage = new Map<string, unknown>()
let failWrites = false
beforeEach(() => {
  failWrites = false
  storage.clear()
  useStore({
    get: async (k) => structuredClone(storage.get(k)),
    batch: async (rows) => {
      if (failWrites) throw new Error('quota')
      for (const [k, v] of structuredClone(rows)) v === null ? storage.delete(k) : storage.set(k, v)
    },
    put: async (k, v) => {
      if (failWrites) throw new Error('quota')
      storage.set(k, structuredClone(v))
    },
    del: async (k) => { storage.delete(k) },
    keys: async () => [...storage.keys()],
    clear: async () => storage.clear(),
  })
})

test('restart retries a failed recipient in order, without repeating successful sends', async () => {
  const first = await create()
  const second = await signGroup(alice, id, first, { remove: [carol.id] })
  const third = await signGroup(alice, id, second, { add: [carol.id] })
  const attempts: string[] = []
  let offline = false
  const send = async (peer: string, p: GroupNotice) => {
    attempts.push(peer + (p.t === 'group' ? p.v : 'left'))
    if (peer === 'bob' && attempts.length === 1) throw new Error('offline')
  }
  const queue = new GroupOutbox(() => !offline, send, () => {})
  await queue.enqueue(second.notice, ['bob', 'carol'])
  await queue.enqueue(third.notice, ['bob', 'carol'])
  await queue.flush()
  expect(attempts).toEqual(['bob2', 'carol2', 'carol3'])
  expect(queue.pending(id)).toBe(1)
  offline = true
  await queue.enqueue({ t: 'leave', g: id }, ['bob'])
  await queue.flush()
  const after = new GroupOutbox(() => true, send, () => {})
  await after.load()
  await after.flush()
  expect(attempts).toEqual(['bob2', 'carol2', 'carol3', 'bob2', 'bob3', 'bobleft'])
  expect(after.pending(id)).toBe(0)
  expect(storage.has('group-outbox')).toBeFalse()
})

test('legacy groups keep v1 signatures and upgrade without leaving an active legacy roster', async () => {
  const a = await create()
  expect(a.notice.grant).toBeUndefined()
  const v1 = ['fog-group-v1', id, 1, alice.id, 'Kitchen', '', [...a.group.members].sort().join(',')].join('\n')
  expect(verify(alice.id, new TextEncoder().encode(v1), Buffer.from(a.notice.sig, 'base64'))).toBeTrue()
  expect((await readGroup(alice.id, a.notice))?.group.hash).toBe(a.group.hash)
  const b = await signGroup(alice, id, a, { promote: bob.id })
  const { next, ...legacy } = b.notice
  expect(next?.admins).toEqual([bob.id])
  expect((await readGroup(alice.id, legacy))?.group.members).toEqual([alice.id])
  expect((await readGroup(alice.id, b.notice))?.group.admins).toEqual([bob.id])
  expect(compareGroup(b.group, a.group)).toBe('older')
  expect(await readGroup(alice.id, { ...a.notice, admins: [dave.id] })).toBeUndefined()
})

test('only an intact signed v1 retirement supports recovery, and newer proofs preserve the original editor', async () => {
  const a = await create()
  const b = await signGroup(alice, id, a, { promote: bob.id })
  const { next, ...marker } = b.notice
  const stored = (await readGroup(alice.id, marker))!.group
  const legacy = { ...stored, by: undefined, left: true }
  expect(await retirement(id, marker.name, undefined, legacy)).toBeTrue()
  expect(await retirement(id, marker.name, undefined, { ...legacy, departed: true })).toBeFalse()
  expect(await retirement(id, marker.name, undefined, { ...legacy, hash: 'changed' })).toBeFalse()
  expect(await retirement(id, marker.name, undefined, { ...legacy, sig: a.group.sig })).toBeFalse()
  expect(await retirement(id, marker.name, undefined, a.group)).toBeFalse()
  const removed = await signGroup(alice, id, a, { remove: [bob.id, carol.id] })
  expect(await retirement(id, removed.name, removed.avatar, removed.group)).toBeFalse()
  const c = await signGroup(bob, id, b, { name: 'Updated' })
  const proof = signedSnapshot(id, c.name, c.avatar, { ...c.group, gone: [carol.id] })
  expect(proof).toEqual(c.notice)
  expect(await readGroup(alice.id, proof)).toBeUndefined()
  expect((await readGroup(bob.id, proof))!.group.hash).toBe(c.group.hash)
  expect(compareGroup(legacy, b.group)).toBe('newer')
  expect(next?.v).toBe(marker.v)
})

test('delivery checkpoints keep the original recipients and a late receipt resolves an ambiguous failure', async () => {
  const before = await create()
  const after = await signGroup(alice, id, before, { add: [dave.id] })
  const c: Chat = { id, messages: [], unread: 0, group: after.group }
  const original = [bob.id, carol.id]
  const m: Msg = { id: 'm1', ts: 1, text: '', mine: true, groupVersion: 1, status: 'sending', audience: original, pending: original }
  const failed = { ...checkpoint(m, [bob.id], [carol.id]), status: 'failed' as const }
  expect(recipients(failed)).toEqual(original)
  expect(outstanding(failed)).toEqual([carol.id])
  expect(failed.sealFail).toBeTrue()
  expect(recipientStatus(c, failed, bob.id)).toBe('sent')
  expect(recipientStatus(c, failed, carol.id)).toBe('failed')
  expect(canRetry(c, failed)).toBeTrue()
  expect(canRetry(c, { ...failed, relayed: true })).toBeFalse()
  expect(canRetry({ ...c, awaiting: [carol.id] }, failed)).toBeFalse()
  expect(recipientStatus({ ...c, awaiting: [carol.id] }, failed, carol.id)).toBe('upgrade')
  expect(receipt(failed, dave.id, 'read')).toBe(failed)
  const partial = receipt(failed, bob.id, 'read')
  expect(deliveryCount(partial)).toEqual({ total: 2, delivered: 1, read: 1 })
  expect(msgStatus(c, partial)).toBe('failed')
  const done = receipt(partial, carol.id, 'delivered')
  expect(done.sealFail).toBeUndefined()
  expect(outstanding(done)).toEqual([])
  expect(msgStatus(c, done)).toBe('delivered')
  expect(msgStatus(c, receipt(done, carol.id, 'read'))).toBe('read')
  expect(receipt(done, bob.id, 'delivered')).toBe(done)
  expect(recipients({ ...done, only: bob.id })).toEqual([bob.id])
  expect(msgStatus(c, { ...done, only: bob.id })).toBe('read')
})

test('waiting indicators preserve real failures and disappear after the final receipt', async () => {
  const c: Chat = { id, messages: [], unread: 0, group: (await create()).group, awaiting: [carol.id] }
  const m: Msg = { id: 'm', text: '', ts: 1, mine: true, status: 'failed', audience: [bob.id, carol.id] }
  expect(msgStatus(c, m)).toBe('failed')
  expect(msgStatus(c, m, false)).toBe('waiting')
  const partial = receipt(m, bob.id, 'read')
  expect(msgStatus(c, partial)).toBe('upgrade')
  expect(msgStatus(c, partial, false)).toBe('waiting')
  expect(msgStatus(c, { ...partial, sealFail: true }, false)).toBe('failed')
  expect(msgStatus(c, receipt(partial, carol.id, 'delivered'), false)).toBe('delivered')
  expect(msgStatus({ ...c, group: undefined, awaiting: undefined }, { ...m, audience: undefined }, false)).toBe('waiting')
})

test('a departure or later reinvitation cannot make an old unsent message eligible for retry', async () => {
  const a = await create()
  const removed = await signGroup(alice, id, a, { remove: [bob.id] })
  const again = await signGroup(alice, id, removed, { add: [bob.id] })
  const m: Msg = { id: 'm', ts: 1, text: 'Queued', mine: true, groupVersion: a.group.v, audience: [bob.id], pending: [bob.id], status: 'failed' }
  const c: Chat = { id, messages: [m], unread: 0, group: a.group }
  expect(eligible(c, m, bob.id)).toBeTrue()
  expect(canRetry({ ...c, group: removed.group }, m)).toBeFalse()
  expect(canRetry({ ...c, group: again.group }, m)).toBeFalse()
  expect(canRetry({ ...c, group: { ...a.group, gone: [bob.id] } }, m)).toBeFalse()
  expect(canRetry({ ...c, group: { ...a.group, left: true } }, m)).toBeFalse()
  expect(canRetry({ ...c, request: true }, m)).toBeFalse()
  expect(eligible({ ...c, group: again.group }, { ...m, groupVersion: again.group.v }, bob.id)).toBeTrue()
  const old: Msg = { id: 'old', ts: 1, text: '', mine: true, status: 'sent', rc: { [carol.id]: 'read' } }
  expect(audience(old)).toBeUndefined()
  expect(recipients(old)).toEqual([carol.id])
  expect(msgStatus(c, old)).toBe('sent')
})

test('group alerts respect explicit mentions, timed mutes, quieter archives and requests', async () => {
  const c: Chat = { id, group: (await create()).group, messages: [], unread: 5, mentions: 1 }
  const mention: Msg = { id: 'm', mine: false, text: '@alice', mentionsMe: true, ts: 1 }
  const other = { ...mention, mentionsMe: false }
  const only: Chat = { ...c, alerts: 'mentions' }
  const muted = { ...only, muted: Date.now() + 60000 }
  expect(messageAlert(c, other)).toBeTrue()
  expect(messageAlert(only, other)).toBeFalse()
  expect(messageAlert(only, mention)).toBeTrue()
  expect(messageAlert(muted, mention)).toBeFalse()
  expect(messageAlert(only, { ...mention, quiet: true })).toBeFalse()
  expect(messageAlert({ ...c, request: true }, mention)).toBeFalse()
  expect(messageAlert(undefined, mention)).toBeFalse()
  expect(alertMode(muted, muted.muted)).toBe('mentions')
  expect(alertMode({ ...c, muted: muted.muted })).toBe('mentions')
  expect(alertMode({ ...c, group: undefined, muted: muted.muted })).toBe('mute')
  expect(badgeCount(c)).toBe(5)
  expect(badgeCount(only)).toBe(1)
  expect(badgeCount(muted)).toBe(0)
  expect(badgeCount({ ...only, archived: true })).toBe(0)
  expect(hasMention('hello @BoB!', '@bob')).toBeTrue()
  expect(hasMention('hi @bobby', '@bob')).toBeFalse()
  expect(hasMention('name@bob.com', '@bob')).toBeFalse()
  expect(hasMention('hi @Cécile (QA)', '@Cécile (QA)')).toBeTrue()
  expect(hasMention('hi @Everyone', '@.*')).toBeFalse()
})

test('activity uses local management events, newest first, excluding ordinary messages and calls', async () => {
  const change = (k: Sys['k']): Msg => ({ id: k, text: '', mine: false, ts: 1, sys: { k, by: alice.id } })
  const messages = [change('create'), change('add'), change('call'), change('photo'), change('promote'), change('transfer'), change('leave'), { id: 'text', text: 'removed', mine: false, ts: 1 }]
  const activity = groupActivity({ id, group: (await create()).group, messages, unread: 0 })
  expect(activity.map((m) => m.id)).toEqual(['leave', 'transfer', 'promote', 'photo', 'add', 'create'])
  expect(messages[0].id).toBe('create')
})

test('an admin can invite or remove ordinary members and edit group info while the owner is away', async () => {
  const a = await signGroup(alice, id, await create(), { promote: bob.id })
  const b = await signGroup(bob, id, a, { name: 'Dinner', remove: [carol.id], add: [dave.id] })
  expect((await readGroup(bob.id, b.notice))?.group.members).toEqual([alice.id, bob.id, dave.id])
  expect(await readGroup(dave.id, b.notice)).toBeUndefined()
  expect(await readGroup(bob.id, { ...b.notice, admins: [bob.id, dave.id] })).toBeUndefined()
  expect(await readGroup(bob.id, { ...b.notice, members: [bob.id, dave.id] })).toBeUndefined()
  expect(await readGroup(bob.id, { ...b.notice, name: 'changed' })).toBeUndefined()
  const c = await signGroup(alice, id, a, { promote: carol.id })
  for (const patch of [{ remove: [alice.id] }, { remove: [carol.id] }, { promote: dave.id }, { demote: carol.id }, { transfer: carol.id }])
    await expect(signGroup(bob, id, c, patch)).rejects.toThrow()
  await expect(signGroup(dave, id, b, { name: 'Nope' })).rejects.toThrow()
  const demoted = await signGroup(alice, id, c, { demote: bob.id })
  const stale = await signGroup(bob, id, b, { name: 'Later' })
  expect(compareGroup(demoted.group, stale.group)).toBe('older')
  expect(compareGroup(stale.group, demoted.group)).toBe('newer')
  await expect(signGroup(bob, id, demoted, { name: 'Nope' })).rejects.toThrow()
})

test('a valid admin signature cannot invent additional admins or reuse a grant from a different group', async () => {
  const trusted = await signGroup(alice, id, await create(), { promote: bob.id })
  // Sign as a genuine admin against a modified local database. The outer signature
  // verifies, but the real owner's grant covers neither the extra admin nor another id.
  const forged = { ...trusted, group: { ...trusted.group, admins: [bob.id, carol.id] } }
  const added = await signGroup(bob, id, forged, { name: 'Extra admin' })
  expect(await readGroup(bob.id, added.notice)).toBeUndefined()
  const other = id.slice(0, -1) + 'b'
  const moved = await signGroup(bob, other, trusted, { name: 'Another group' })
  expect(await readGroup(bob.id, moved.notice)).toBeUndefined()
  const revoked = await signGroup(alice, id, trusted, { demote: bob.id })
  let stale = trusted
  for (let i = 0; i < 4; i++) stale = await signGroup(bob, id, stale, { name: 'Still admin ' + i })
  expect(stale.group.v!).toBeGreaterThan(revoked.group.v!)
  expect(compareGroup(revoked.group, stale.group)).toBe('older')
})

test('after a handoff a departed founder can replay only that signed transfer to its successor', async () => {
  const a = await signGroup(alice, id, await create(), { transfer: bob.id })
  const g = { ...a.group, left: true, departed: true, gone: [alice.id] }
  expect(canRepeatHandoff(g, alice.id, bob.id, g.v)).toBeTrue()
  expect(canRepeatHandoff(g, alice.id, carol.id, g.v)).toBeFalse()
  expect(canRepeatHandoff(g, carol.id, bob.id, g.v)).toBeFalse()
  expect(canRepeatHandoff(g, alice.id, bob.id, g.v! - 1)).toBeFalse()
  expect(canRepeatHandoff({ ...g, v: g.v! + 1 }, alice.id, bob.id, g.v! + 1)).toBeFalse()
  expect(canRepeatHandoff({ ...g, departed: false }, alice.id, bob.id, g.v)).toBeFalse()
  expect(canRepeatHandoff({ ...g, gone: [bob.id] }, alice.id, bob.id, g.v)).toBeFalse()
  const admins = await signGroup(alice, id, await create(), { promote: bob.id })
  const next = await signGroup(alice, id, admins, { transfer: bob.id })
  const left = { ...next.group, left: true, departed: true, gone: [alice.id] }
  expect(canRepeatHandoff(left, alice.id, bob.id, admins.group.v)).toBeTrue()
  expect(canRepeatHandoff(left, alice.id, bob.id, left.v! + 1)).toBeFalse()
  expect(canRepeatHandoff(left, alice.id, bob.id, undefined)).toBeFalse()
  expect(canRepeatHandoff({ ...left, joined: { [bob.id]: left.v! } }, alice.id, bob.id, admins.group.v)).toBeFalse()
})

test('ownership can change twice and a new member verifies both handoffs from the original id', async () => {
  const a = await signGroup(alice, id, await create(), { promote: carol.id })
  const b = await signGroup(alice, id, a, { transfer: bob.id })
  expect((await readGroup(alice.id, b.notice))?.group.owner).toBe(bob.id)
  expect(needsTransfer(b.group, bob.id)).toBeTrue()
  expect(needsTransfer(b.group, alice.id)).toBeFalse()
  expect(b.group.admins).toEqual([carol.id])
  const c = await signGroup(carol, id, b, { name: 'Still an admin' })
  expect((await readGroup(carol.id, c.notice))?.group.hash).toBe(c.group.hash)
  const d = await signGroup(bob, id, c, { transfer: carol.id })
  const e = await signGroup(carol, id, d, { add: [dave.id], remove: [alice.id] })
  expect((await readGroup(carol.id, e.notice))?.group.owner).toBe(carol.id)
  expect(e.group.admins).toEqual([])
  expect(compareGroup(e.group, a.group)).toBe('older')
  expect(await readGroup(carol.id, { ...e.notice, transfers: e.notice.transfers!.slice(1) })).toBeUndefined()
  const altered = structuredClone(e.notice)
  altered.transfers![0].to = dave.id
  expect(await readGroup(carol.id, altered)).toBeUndefined()
  await expect(signGroup(alice, id, b, { name: 'Former owner' })).rejects.toThrow()
  await expect(signGroup(bob, id, b, { transfer: dave.id })).rejects.toThrow()
  await expect(signGroup(bob, id, b, { remove: [bob.id] })).rejects.toThrow()
})

test('concurrent changes surface a conflict and select the same snapshot on both clients', async () => {
  const first = await signGroup(alice, id, await create(), { promote: bob.id })
  const a = await signGroup(alice, id, first, { name: 'Breakfast' })
  const b = await signGroup(bob, id, first, { name: 'Lunch' })
  expect(compareGroup(a.group, b.group)).toBe('conflict')
  expect(compareGroup(b.group, a.group)).toBe('replace-conflict')
  expect(compareGroup(a.group, a.group)).toBe('older')
})

test('conflicting grants require a fresh decision from the owner', async () => {
  const initial = await create()
  const a = await signGroup(alice, id, initial, { promote: bob.id })
  const b = await signGroup(alice, id, initial, { promote: carol.id })
  expect(compareGroup(a.group, b.group)).toBe('conflict')
  expect(compareGroup(b.group, a.group)).toBe('conflict')
  const resolved = await signGroup(alice, id, { ...a, group: { ...a.group, forkedAt: a.group.v } }, { name: 'Dinner' })
  expect(compareGroup(a.group, resolved.group)).toBe('newer')
  expect(compareGroup(b.group, resolved.group)).toBe('newer')
  expect((await readGroup(alice.id, resolved.notice))?.group.admins).toEqual([bob.id])
})

test('the limit includes the creator and never silently drops a member', async () => {
  const people = Array.from({ length: MAX_GROUP }, () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url'))
  const a = await signGroup(alice, id, {}, { name: 'Full', add: people.slice(1) })
  expect((await readGroup(alice.id, a.notice))?.group.members.length).toBe(MAX_GROUP)
  await expect(signGroup(alice, id, a, { add: [people[0]] })).rejects.toThrow()
  await expect(signGroup(alice, id, {}, { name: 'Too many', add: people })).rejects.toThrow()
  expect(await readGroup(alice.id, { ...a.notice, members: [...a.group.members, people[0]] })).toBeUndefined()
})

test('a delayed leave cannot remove someone who has since been invited back', async () => {
  const a = await create()
  const b = await signGroup(alice, id, a, { remove: [bob.id] })
  const c = await signGroup(alice, id, b, { add: [bob.id] })
  const d = await signGroup(alice, id, c, { name: 'Renamed' })
  expect(currentLeave(d.group, bob.id, a.group.v)).toBeFalse()
  expect(currentLeave(d.group, bob.id, c.group.v)).toBeTrue()
  expect(currentLeave(d.group, carol.id, a.group.v)).toBeTrue()
  expect(currentLeave(b.group, bob.id)).toBeFalse()
  expect(currentLeave(d.group, dave.id)).toBeFalse()
  expect(currentLeave(d.group, carol.id)).toBeTrue() // earlier clients omitted the version
})

test('a storage failure never hands out a ciphertext or publishes an unsaved removal', async () => {
  const a = await create()
  const delivered: string[] = []
  const queue = new GroupOutbox(() => true, async (peer) => { delivered.push(peer) }, () => {})
  failWrites = true
  const enqueue = queue.enqueue(a.notice, ['bob'])
  await queue.flush()
  await expect(enqueue).rejects.toThrow(StorageError)
  expect(queue.pending(id)).toBe(0)
  expect(delivered).toEqual([])
  await expect(encryptGroup(alice, id, a.group, new Uint8Array([1]))).rejects.toThrow(StorageError)
  expect(storage.size).toBe(0)
})

test('a page stages receiving chains in order and persists them with the chat', async () => {
  const { group } = await create()
  const page = new Map<string, unknown>()
  const first = await encryptGroup(alice, id, group, new Uint8Array([1]))
  const second = await encryptGroup(alice, id, group, new Uint8Array([2]))
  const receive = (m: typeof first, key?: Uint8Array, batch?: Map<string, unknown>) =>
    decryptGroup(id, group.hash!, alice.id, alice.device, m.ciphertext, key, batch)
  const one = await receive(first, first.distribution, page)
  await one.commit!()
  expect((await receive(second)).plaintext).toBeUndefined()
  const two = await receive(second, undefined, page)
  expect(two.plaintext).toEqual(new Uint8Array([2]))
  await two.commit!()
  expect(await kv('received-keys:' + id)).toBeUndefined()
  page.set('chat:' + id, { messages: [1, 2] })
  await kvBatch(page)
  expect(await kv('chat:' + id)).toEqual({ messages: [1, 2] })
  await expect(receive(second)).rejects.toThrow()

  const removal = new Map<string, unknown>()
  await dropGroupKeys(id, removal)
  expect(await kv('received-keys:' + id)).toBeDefined()
  expect((await receive(second, undefined, removal)).plaintext).toBeUndefined()
  await kvBatch(removal)
  expect(await kv('received-keys:' + id)).toBeUndefined()
})

test('Sender Keys persist per group and sending device, acknowledge individually and rotate on departure', async () => {
  const { group } = await create()
  const first = await encryptGroup(alice, id, group, new Uint8Array([1]))
  const second = await encryptGroup(alice, id, group, new Uint8Array([2]))
  expect(first.id).toBe(second.id)
  const receive = (m: typeof first, key?: Uint8Array) => decryptGroup(id, group.hash!, alice.id, alice.device, m.ciphertext, key)
  const opened = await receive(first, first.distribution)
  expect(opened.plaintext).toEqual(new Uint8Array([1]))
  expect((await receive(second)).plaintext).toBeUndefined() // still waiting for the application to commit
  await opened.commit!()
  await expect(receive(first, first.distribution)).rejects.toThrow()
  expect((await decryptGroup(id, group.hash!, alice.id, 2, second.ciphertext)).plaintext).toBeUndefined()
  expect((await decryptGroup(id, group.hash!, bob.id, 1, second.ciphertext)).plaintext).toBeUndefined()
  expect((await decryptGroup(id, 'other-roster', alice.id, alice.device, second.ciphertext)).plaintext).toBeUndefined()
  const next = await receive(second)
  expect(next.plaintext).toEqual(new Uint8Array([2]))
  await next.commit!()
  confirmKey(id, first.id, bob.id, 1, true)
  expect(hasKey(id, first.id, bob.id, 1)).toBeTrue()
  expect(hasKey(id, first.id, bob.id, 2)).toBeFalse()
  expect(hasKey(id, first.id, carol.id, 1)).toBeFalse()
  const remember = await rememberBroadcast(id, second.id, second.ciphertext, 'second')
  remember!(bob.id, 1)
  const ref = await ciphertextRef(second.ciphertext)
  expect(confirmKey(id, first.id, bob.id, 2, false, ref)).toBeUndefined()
  expect(confirmKey(id, first.id, carol.id, 1, false, ref)).toBeUndefined()
  expect(confirmKey(id, first.id, bob.id, 1, false, 'invalid')).toBeUndefined()
  expect(confirmKey(id, first.id, bob.id, 1, false, ref)).toBe('second')
  expect(confirmKey(id, first.id, bob.id, 1, false, ref)).toBeUndefined()
  expect(hasKey(id, first.id, bob.id, 1)).toBeFalse()
  const rotated = await encryptGroup(alice, id, { ...group, gone: [carol.id] }, new Uint8Array([3]))
  expect(rotated.id).not.toBe(first.id)
  confirmKey(id, first.id, bob.id, 1, true)
  expect(hasKey(id, rotated.id, bob.id, 1)).toBeFalse()
  await expect(receive(rotated, first.distribution)).rejects.toThrow()
  await dropSendingKey(id)
  expect(await kv('sender-key:' + id)).toBeUndefined()
  expect(await kv('received-keys:' + id)).toBeDefined()
  await dropGroupKeys(id)
  expect(storage.size).toBe(0)
})

test('a description and an admins-only rule are signed, but apps that do not know them still accept the group', async () => {
  const a = await create()
  expect(a.notice.info).toBeUndefined()
  const b = await signGroup(alice, id, a, { desc: '  Who cooks when  ', lock: true })
  expect((await readGroup(alice.id, b.notice))?.group.info).toMatchObject({ desc: 'Who cooks when', lock: true })
  // An app from before this checks the same text and signature as ever.
  const { info, ...plain } = b.notice
  expect((await readGroup(alice.id, plain))?.group.hash).toBe(b.group.hash)
  // Nobody else can change either, or move them to another version of the group.
  for (const forged of [{ ...info!, desc: 'Free money' }, { ...info!, lock: undefined }, { ...info!, sig: undefined }, { ...info!, desc: 'x'.repeat(501) }])
    expect((await readGroup(alice.id, { ...b.notice, info: forged }))?.group.info).toBeUndefined()
  const c = await signGroup(alice, id, b, { name: 'Dinner' })
  expect(c.group.info).toMatchObject({ desc: 'Who cooks when', lock: true })
  expect((await readGroup(alice.id, { ...c.notice, info }))?.group.info).toBeUndefined()
  expect((await readGroup(alice.id, signedSnapshot(id, c.name, undefined, c.group)))?.group.info).toEqual(c.group.info)
  // An admin with an older app leaves them out of a change: they stay, and the next change signs them again.
  const old = (await readGroup(alice.id, { ...c.notice, info: undefined }))!.group
  carryMembership(b.group, old)
  expect(old.info).toEqual({ desc: 'Who cooks when', lock: true, sig: undefined })
  expect(signedSnapshot(id, c.name, undefined, old).info).toBeUndefined()
  const d = await signGroup(alice, id, { group: old, name: c.name }, { desc: '' })
  expect((await readGroup(alice.id, d.notice))?.group.info).toMatchObject({ desc: undefined, lock: true })
})

test('only admins write in a locked group, except what was already on its way', async () => {
  const a = await create()
  const b = await signGroup(alice, id, a, { lock: true })
  noteLock(a.group, b.group, 1000)
  expect(canPost(a.group, bob.id)).toBeTrue()
  expect(canPost(b.group, alice.id)).toBeTrue()
  expect(canPost(b.group, bob.id)).toBeFalse()
  expect(canPost(b.group, bob.id, { v: 1, ts: 2000 })).toBeTrue()
  expect(canPost(b.group, bob.id, { v: 2, ts: 2000 })).toBeFalse()
  expect(canPost(b.group, bob.id, { ts: 2000 })).toBeFalse()
  expect(canPost(b.group, bob.id, { v: 1, ts: 61_001 })).toBeFalse()
  const c = await signGroup(alice, id, b, { name: 'Dinner' })
  noteLock(b.group, c.group, 90_000)
  expect(c.group.locked).toEqual({ v: 2, at: 1000 })
  const d = await signGroup(alice, id, c, { lock: false })
  expect(canPost(d.group, bob.id)).toBeTrue()
})
