// The group id fixes the founder. A transfer is a signed delegation, not a rename of
// the group. A newcomer can check the chain without receiving any old member lists.
import { tr } from './i18n'
import { verify, type Account } from './core/fog_core.js'

export class GroupError extends Error {}

export const PAIRWISE_LIMIT = 50
export const MAX_GROUP = 100
export const ID_RE = /^[A-Za-z0-9_-]{43}$/
export const GID_RE = /^g:[A-Za-z0-9_-]{43}:[A-Za-z0-9_-]{22}$/
// Signatures also identify ownership links. Reject alternate encodings of the
// same bytes (the last four bits of a base64-encoded 64-byte signature are zero).
const SIGNATURE = /^[A-Za-z0-9+/]{85}[AQgw]==$/
const MAX_TRANSFERS = 64
const upgradeName = 'Update Fog to 0.7 to reopen this group'
const te = new TextEncoder()
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const hash = async (s: string) => b64(new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(s))).subarray(0, 16))
const sign = (acct: Account, s: string) => b64(acct.sign(te.encode(s)))
const check = (id: string, s: string, sig: string) => typeof sig === 'string' && SIGNATURE.test(sig) && verify(id, te.encode(s), Uint8Array.from(atob(sig), (c) => c.charCodeAt(0)))
const ids = (xs: string[]) => [...xs].sort().join(',')
const version = (v: number) => Number.isSafeInteger(v) && v >= 1
const list = (xs: string[]) => Array.isArray(xs) && xs.length <= MAX_GROUP && new Set(xs).size === xs.length && xs.every((x) => typeof x === 'string' && ID_RE.test(x))

type Transfer = { to: string; at: number; roles: string; sig: string }
/** The description, and whether only admins may write. The snapshot's signer signs it apart from the
 * snapshot: apps before 0.11 check the snapshot's exact text, and would refuse one with new fields in it. */
export type GroupInfo = { desc?: string; lock?: boolean; /** Missing: carried over from an earlier snapshot. */ sig?: string }
export const MAX_DESC = 500
type Roles = {
  admins?: string[]
  /** Owner-signed authorization to manage ordinary members, name and photo. */
  grant?: { at: number; sig: string }
  transfers?: Transfer[]
}
export type Group = Roles & {
  members: string[]
  owner: string
  left?: boolean
  /** A voluntary departure must survive an unrelated rename or roster update. */
  departed?: boolean
  invitedBy?: string
  v?: number
  sig?: string
  hash?: string
  by?: string
  /** Members who announced they left, until signed out. */
  gone?: string[]
  /** Version of the most recent invitation we witnessed for each current member. */
  joined?: Record<string, number>
  forkedAt?: number
  info?: GroupInfo
  /** Since when only admins may write: that snapshot's version, and when it got here. */
  locked?: { v: number; at: number }
}
export type GroupPacket = Roles & {
  info?: GroupInfo
  t: 'group'
  g: string
  name: string
  avatar?: string
  members: string[]
  owner: string
  v: number
  sig: string
  /** When upgrading a v1 group the outer packet retires the old roster on older clients. */
  next?: GroupPacket
}
export type GroupPatch = { name?: string; avatar?: string | null; add?: string[]; remove?: string[]; promote?: string; demote?: string; transfer?: string; desc?: string; lock?: boolean }
export const activeMembers = (g: Group) => g.members.filter((m) => !g.gone?.includes(m))
export const manages = (g: Group | undefined, id: string) => !!g && !g.left && !g.gone?.includes(id) && (g.owner === id || !!g.admins?.includes(id))
export const canRemove = (g: Group, actor: string, id: string) => manages(g, actor) && id !== g.owner && id !== actor && g.members.includes(id) && (actor === g.owner || !g.admins?.includes(id))
export const needsTransfer = (g: Group | undefined, me: string) => !!g && !g.left && g.owner === me && g.members.some((m) => m !== me && !g.gone?.includes(m))

/** May `who` write here? Someone's message that was already on its way when an admin turned this on (it names an older
 * version, and got to the server by a minute later) still counts. */
export function canPost(g: Group | undefined, who: string, sent?: { v?: number; ts: number }) {
  if (!g?.info?.lock || manages(g, who)) return true
  return !!sent && !!g.locked && (sent.v ?? g.locked.v) < g.locked.v && sent.ts < g.locked.at + 60_000
}
export function noteLock(prev: Group | undefined, next: Group, ts: number) {
  if (next.info?.lock) next.locked = prev?.info?.lock ? prev.locked : prev && { v: next.v!, at: ts }
}

/** Carry local facts forward without changing the signed snapshot. An old leave
 * delayed in transit must not cancel a later invitation. */
export function carryMembership(prev: Group, next: Group) {
  next.gone = prev.gone?.filter((m) => next.members.includes(m))
  const joined: Record<string, number> = {}
  for (const m of next.members) {
    const v = prev.members.includes(m) ? prev.joined?.[m] : next.v
    if (v) joined[m] = v
  }
  if (Object.keys(joined).length) next.joined = joined
  // An admin on an app from before 0.11 made this change, and left the description out.
  if (!next.info && prev.info) next.info = { ...prev.info, sig: undefined }
}
export function currentLeave(g: Group, who: string, v?: number) {
  return g.members.includes(who) && !g.gone?.includes(who) && (v === undefined || (version(v) && v >= (g.joined?.[who] ?? 1)))
}

const tip = (g: Roles) => g.transfers?.at(-1)?.sig ?? ''
const handoff = (id: string, prior: string, t: Omit<Transfer, 'sig'>) => JSON.stringify(['fog-handoff-v1', id, prior, t.at, t.to, t.roles])
const grantText = (id: string, g: Roles, owner: string, at: number) => JSON.stringify(['fog-admins-v1', id, tip(g), owner, at, ids(g.admins ?? [])])
async function canonical(p: GroupPacket) {
  const av = p.avatar ? await hash(p.avatar) : ''
  if (!p.grant) return ['fog-group-v1', p.g, p.v, p.owner, p.name, av, ids(p.members)].join('\n')
  return JSON.stringify(['fog-group-v2', p.g, p.v, p.owner, tip(p), p.grant.at, ids(p.admins!), p.name, av, ids(p.members)])
}

const infoText = (snapshot: string, i: GroupInfo) => JSON.stringify(['fog-group-info-v1', snapshot, i.desc ?? '', i.lock ? 1 : 0])

function assertRoster(owner: string, members: string[], admins: string[]) {
  if (members.length > MAX_GROUP) throw new GroupError(tr('Groups can have up to {max} members', { max: MAX_GROUP }))
  if (!list(members) || !members.includes(owner) || !list(admins) || admins.some((m) => m === owner || !members.includes(m))) throw new GroupError('Invalid group members')
}

/** One local mutation, including its authorization. Callers serialize this with incoming changes. */
export async function signGroup(acct: Account, id: string, current: { group?: Group; name?: string; avatar?: string }, patch: GroupPatch) {
  const prev = current.group
  const me = acct.id
  if (!GID_RE.test(id) || (prev ? !manages(prev, me) : id.slice(2, 45) !== me)) throw new GroupError(tr('Only an admin can change this group'))
  const name = (patch.name ?? current.name ?? '').trim().slice(0, 64)
  if (!name) throw new GroupError(tr('Enter a group name'))
  const avatar = patch.avatar === null ? undefined : (patch.avatar ?? current.avatar)
  if (avatar && !validPhoto(avatar)) throw new GroupError(tr('Choose a smaller group photo'))
  const v = (prev?.v ?? 0) + 1
  if (!version(v)) throw new GroupError('Invalid group version')
  const owner = prev?.owner ?? me
  const remove = patch.remove ?? []
  if (remove.some((m) => !prev || !canRemove(prev, me, m))) throw new GroupError(tr('You cannot remove this member'))
  const members = [...new Set([...(prev?.members ?? [me]).filter((m) => !remove.includes(m)), ...(patch.add ?? [])])]
  let admins = (prev?.admins ?? []).filter((m) => members.includes(m))
  const roles = [patch.promote, patch.demote, patch.transfer].filter((m) => m !== undefined)
  if (roles.length) {
    if (roles.length !== 1 || me !== owner || !prev) throw new GroupError(tr('Only the owner can change roles'))
    const who = roles[0]
    if (who === owner || !prev.members.includes(who) || prev.gone?.includes(who) || !members.includes(who)) throw new GroupError(tr('Choose a current group member'))
    if (patch.promote && !admins.includes(who)) admins = [...admins, who]
    if (patch.demote || patch.transfer) admins = admins.filter((m) => m !== who)
  }
  const p: GroupPacket = { t: 'group', g: id, owner: patch.transfer ?? owner, v, name, avatar, members, sig: '' }
  assertRoster(p.owner, members, admins)
  if (prev?.grant || members.length > PAIRWISE_LIMIT || roles.length) {
    p.admins = admins
    p.transfers = prev?.transfers ?? []
    if (patch.transfer) {
      if (p.transfers.length >= MAX_TRANSFERS) throw new GroupError(tr('This group has reached its ownership transfer limit'))
      const t = { to: patch.transfer, at: v, roles: await hash(ids(admins)) }
      const sig = sign(acct, handoff(id, tip(p), t))
      p.transfers = [...p.transfers, { ...t, sig }]
      p.grant = { at: v, sig }
    } else if (!prev?.grant || ids(admins) !== ids(prev.admins ?? []) || (me === owner && prev.forkedAt)) {
      if (me !== owner) throw new GroupError(tr('Only the owner can change roles'))
      p.grant = { at: v, sig: sign(acct, grantText(id, p, owner, v)) }
    } else p.grant = prev.grant
  }
  const text = await canonical(p)
  p.sig = sign(acct, text)
  if (prev?.info || patch.desc !== undefined || patch.lock !== undefined) {
    const info: GroupInfo = { desc: (patch.desc ?? prev?.info?.desc ?? '').trim().slice(0, MAX_DESC) || undefined, lock: (patch.lock ?? prev?.info?.lock) || undefined }
    p.info = { ...info, sig: sign(acct, infoText(text, info)) }
  }
  const group = asGroup(p, me, await hash(text))
  if (prev) carryMembership(prev, group)
  let notice = p
  if (prev && !prev.grant && p.grant) {
    // An old app would otherwise keep sending to a membership list it can no longer update.
    notice = { t: 'group', g: id, name: upgradeName, owner: me, members: [me], v, sig: '', next: p }
    notice.sig = sign(acct, await canonical(notice))
  }
  return { notice, group, name, avatar }
}

/** The owner can leave immediately after a handoff. If their successor's old
 * app consumed just the retirement notice, they can repeat that exact handoff
 * to that successor only. Never serve a departed member's general history. */
export function canRepeatHandoff(g: Group, me: string, peer: string, v?: number) {
  const last = g.transfers?.at(-1)
  // A promotion can retire the old roster before the actual handoff. The
  // recipient must have been a continuous member since that older notice.
  if (!last || v === undefined || !version(v) || v < 2 || v > last.at || v < (g.joined?.[peer] ?? 1)) return false
  return !!g.departed && !!g.left && !!g.grant && g.by === me && g.owner === peer
    && last.to === peer && last.at === g.v && !g.gone?.includes(peer)
}

/** Forward only the signed fields, with the original signer's identity. A recovering
 * device verifies this proof just as it would an update from the signer itself. */
export function signedSnapshot(id: string, name: string, avatar: string | undefined, group: Group): GroupPacket {
  const { owner, members, admins, grant, transfers, v, sig } = group
  return { t: 'group', g: id, name, avatar, owner, members, admins, grant, transfers, v: v!, sig: sig!, info: group.info?.sig ? group.info : undefined }
}

/** Older clients saved only the outer, owner-signed retirement notice. A normal
 * removal, a voluntary departure and a group that just has a similar name must
 * never trigger the recovery protocol. */
export async function retirement(id: string, name: string, avatar: string | undefined, g: Group) {
  if (g.grant || g.departed || avatar || g.members.length !== 1 || !g.v || g.v < 2) return false
  if (name !== upgradeName && name !== 'Update Fog to use this group') return false
  const signed = await readGroup(g.owner, signedSnapshot(id, name, avatar, g))
  return !!signed && signed.group.hash === g.hash
}

const validPhoto = (av: string) => typeof av === 'string' && av.length <= 120_000 && /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(av)
function asGroup(p: GroupPacket, by: string, hash: string): Group {
  // Only retain fields covered by the signatures. These proofs are forwarded on later edits.
  const grant = p.grant && { at: p.grant.at, sig: p.grant.sig }
  const transfers = p.transfers?.map(({ to, at, roles, sig }) => ({ to, at, roles, sig }))
  return { owner: p.owner, members: p.members, admins: p.admins, grant, transfers, v: p.v, sig: p.sig, by, hash, info: p.info }
}

/** Authenticate the snapshot independently of local history (including on a brand new invite).
 * The transport tells us which account wrote it. The owner must authorize the entire admin set,
 * and an admin cannot exclude the owner or any other admin from the signed membership. */
export async function readGroup(from: string, packet: GroupPacket) {
  const p = packet.next ?? packet
  if (!p || p.t !== 'group' || p.next !== undefined || typeof p.g !== 'string' || p.g !== packet.g || !GID_RE.test(p.g) || !version(p.v)) return
  if (typeof p.name !== 'string' || !p.name.trim() || p.name !== p.name.trim() || p.name.length > 64 || (p.avatar !== undefined && !validPhoto(p.avatar))) return
  if (!list(p.members) || !p.members.includes(from) || !p.members.includes(p.owner)) return
  let owner = p.g.slice(2, 45)
  if (p.grant === undefined) {
    if (packet.next || p.admins !== undefined || p.transfers !== undefined || p.members.length > PAIRWISE_LIMIT || p.owner !== owner || from !== owner) return
  } else {
    if (!p.grant || !version(p.grant.at) || p.grant.at > p.v || !list(p.admins!) || p.admins!.some((m) => m === p.owner || !p.members.includes(m))) return
    if (!Array.isArray(p.transfers) || p.transfers.length > MAX_TRANSFERS) return
    let former = ''
    let prior = ''
    let at = 0
    for (const t of p.transfers) {
      if (!t || !version(t.at) || t.at <= at || t.at > p.grant.at || typeof t.to !== 'string' || !ID_RE.test(t.to) || t.to === owner || typeof t.roles !== 'string' || t.roles.length !== 24) return
      if (!check(owner, handoff(p.g, prior, t), t.sig)) return
      former = owner
      owner = t.to
      prior = t.sig
      at = t.at
    }
    if (p.owner !== owner) return
    if (p.grant.at === at) {
      if (p.grant.sig !== prior || p.transfers.at(-1)!.roles !== await hash(ids(p.admins!))) return
    } else if (!check(owner, grantText(p.g, p, owner, p.grant.at), p.grant.sig)) return
    // Only the former owner signs the handoff itself. An admin may act on
    // the grant starting with the next version, never issue the grant.
    if (p.v === at) {
      if (from !== former) return
    } else if (from !== owner && (!p.admins!.includes(from) || p.v === p.grant.at)) return
  }
  const text = await canonical(p)
  if (!check(from, text, p.sig)) return
  const i = p.info
  const desc = typeof i?.desc === 'string' && i.desc ? i.desc : undefined
  const info: GroupInfo | undefined = i && typeof i === 'object' ? { desc, lock: i.lock === true || undefined, sig: i.sig } : undefined
  const known = info && (desc?.length ?? 0) <= MAX_DESC && check(from, infoText(text, info), info.sig!)
  return { group: { ...asGroup(p, from, await hash(text)), info: known ? info : undefined }, name: p.name, avatar: p.avatar }
}

/** A former owner or revoked admin can't regain authority by signing a higher version.
 * Concurrent changes from different devices can share a version. Signal the conflict and
 * converge on one signed snapshot, preferring the owner, then a stable fingerprint. */
export function compareGroup(cur: Group, next: Group): 'older' | 'newer' | 'conflict' | 'replace-conflict' {
  const old = cur.transfers ?? []
  const chain = next.transfers ?? []
  if (chain.length < old.length || (cur.grant && !next.grant)) return 'older'
  if (old.some((t, i) => t.sig !== chain[i].sig)) return 'conflict'
  if (chain.length > old.length) return 'newer'
  const delta = (next.grant?.at ?? 0) - (cur.grant?.at ?? 0)
  if (delta) return delta > 0 ? 'newer' : 'older'
  if (ids(cur.admins ?? []) !== ids(next.admins ?? [])) return 'conflict'
  if (next.v !== cur.v) return next.v! > (cur.v ?? 0) ? 'newer' : 'older'
  if (next.hash === cur.hash) return 'older'
  const rank = (g: Group) => (g.by === g.owner ? '1' : '0') + g.hash
  return rank(next) > rank(cur) ? 'replace-conflict' : 'conflict'
}
