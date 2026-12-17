// Per-account delivery. A relay acceptance is "sent". Only the recipient's
// encrypted receipt can move a message to "delivered" or "read".
import type { Chat, Msg, Status } from './fog'

export const audience = (m: Msg) => m.only ? [m.only] : m.audience
export const recipients = (m: Msg) => audience(m) ?? Object.keys(m.rc ?? {})

export function outstanding(m: Msg) {
  const pending = m.pending ?? (m.status === 'failed' || m.status === 'sending' ? audience(m) : [])
  return (pending ?? []).filter((peer) => !m.rc?.[peer])
}

export function eligible(c: Chat, m: Msg, peer: string) {
  const g = c.group
  return !!g && !c.request && !g.left && g.members.includes(peer) && !g.gone?.includes(peer)
    && (!m.groupVersion || (g.joined?.[peer] ?? 1) <= m.groupVersion)
}

export function canRetry(c: Chat, m: Msg) {
  if (m.relayed || m.status !== 'failed') return false
  return !c.group || outstanding(m).some((peer) => eligible(c, m, peer) && !c.awaiting?.includes(peer))
}

export function checkpoint(m: Msg, sent: string[], refused: string[] = []): Msg {
  const pending = outstanding(m).filter((p) => !sent.includes(p))
  const sealed = [...new Set([...(m.sealed ?? []), ...refused])].filter((p) => pending.includes(p))
  return {
    ...m, pending: pending.length ? pending : undefined, sealed: sealed.length ? sealed : undefined,
    sealFail: !!sealed.length || undefined, status: pending.length ? m.status : 'sent',
  }
}

export function receipt(m: Msg, peer: string, s: 'read' | 'delivered') {
  const list = audience(m)
  if ((list && !list.includes(peer)) || m.rc?.[peer] === 'read' || m.rc?.[peer] === s) return m
  const next = { ...m, rc: { ...m.rc, [peer]: s } }
  return list && outstanding(m).includes(peer) ? checkpoint(next, [peer]) : next
}

export function deliveryCount(m: Msg) {
  const list = recipients(m)
  const delivered = list.filter((p) => m.rc?.[p]).length
  const read = list.filter((p) => m.rc?.[p] === 'read').length
  return { total: list.length, delivered, read }
}

export function recipientStatus(c: Chat, m: Msg, peer: string): Status | 'upgrade' | 'left' {
  if (m.rc?.[peer]) return m.rc[peer]
  if (!outstanding(m).includes(peer)) return 'sent'
  if (!eligible(c, m, peer)) return 'left'
  if (c.awaiting?.includes(peer)) return 'upgrade'
  return m.status === 'sending' ? 'sending' : 'failed'
}

/** A partially successful send can still require a manual retry for someone
 * else. Show a waiting state only if it explains every outstanding delivery. */
export function waitingForUpgrade(c: Chat, m: Msg) {
  if (!c.awaiting?.length || m.sealFail) return false
  const rest = outstanding(m)
  return rest.length > 0 && rest.every((p) => c.awaiting!.includes(p) && eligible(c, m, p))
}

export function msgStatus(c: Chat, m: Msg, online = true): Status | 'waiting' | 'upgrade' | undefined {
  if (c.group && audience(m)?.length) {
    const { total, delivered, read } = deliveryCount(m)
    if (read === total) return 'read'
    if (delivered === total) return 'delivered'
  }
  if (m.status === 'failed' && !m.sealFail) {
    if (waitingForUpgrade(c, m)) return online ? 'upgrade' : 'waiting'
    if (!online && canRetry(c, m)) return 'waiting'
  }
  return m.status
}
