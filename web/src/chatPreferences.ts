import type { Chat, Msg, Sys } from './fog'

export type GroupAlerts = 'all' | 'mentions'
export const isMuted = (c: Chat, now = Date.now()) => (c.muted ?? 0) > now

/** Match whole @handles, including display names with spaces. Escape the name
 * literally so a profile can't supply a regular expression. */
export function hasMention(text: string, handle: string | null) {
  if (!handle || !text.includes('@')) return false
  const literal = handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp('(?:^|[^\\p{L}\\p{M}\\p{N}_@])' + literal + '(?![\\p{L}\\p{M}\\p{N}_])', 'iu').test(text)
}

/** Preserve a 0.6 timed mute's promise that explicit mentions still notify.
 * Choosing a new mute silences everything, then resumes the previous preference. */
export function alertMode(c: Chat, now = Date.now()): GroupAlerts | 'mute' {
  if (isMuted(c, now)) return c.group && !c.alerts ? 'mentions' : 'mute'
  return c.group && c.alerts === 'mentions' ? 'mentions' : 'all'
}

export function messageAlert(c: Chat | undefined, m: Msg) {
  if (!c || c.request || m.quiet) return false
  const mode = alertMode(c)
  return mode === 'all' || (mode === 'mentions' && !!m.mentionsMe)
}

export function badgeCount(c: Chat) {
  if (c.request || c.archived) return 0
  const mode = alertMode(c)
  return mode === 'mute' ? 0 : mode === 'mentions' ? c.mentions ?? 0 : c.unread
}

// Group administration is reconstructed from events this device actually
// witnessed. No new retention store or history shared with new members.
const management = new Set<Sys['k']>(['create', 'add', 'remove', 'leave', 'rename', 'photo', 'promote', 'demote', 'transfer', 'upgrade', 'fork', 'timer'])
export function groupActivity(c: Chat) {
  return c.messages.filter((m) => m.sys && management.has(m.sys.k)).reverse()
}
