// Group invite links: https://host/app/#join=<admin>.<group>.<secret>.<name>. The admin's own devices check
// them and let people in; the server never sees one (the fragment stays in the browser).
import { ID_RE } from './groups'

export type GroupLink = { /** The secret in the link. */ k: string; at: number; exp?: number; max?: number; /** Each person needs approval. */ ask?: boolean; off?: boolean; /** Who it let in. */ used: string[] }
/** Someone waiting for approval. */
export type Ask = { id: string; k: string; ts: number }
/** A link someone opened: `r` is the random part of the group's id. */
export type JoinLink = { by: string; r: string; k: string; name: string }
/** A group we asked to join. Its admin may add us without it becoming a message request. */
export type Join = JoinLink & { at: number; /** Waiting for approval. */ wait?: boolean }
export const MAX_LINKS = 20
export const MAX_ASKS = 50

const RAND = /^[A-Za-z0-9_-]{22}$/
const url64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export const joinUrl = (origin: string, me: string, group: string, l: GroupLink, name: string) =>
  `${origin}/app/#join=${me}.${group.slice(-22)}.${l.k}.${url64([...name].slice(0, 40).join(''))}`

export function readJoinUrl(text: string): JoinLink | undefined {
  const m = /#join=([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})(?:\.([A-Za-z0-9_-]{0,220}))?(?![A-Za-z0-9_.-])/.exec(text)
  if (!m) return
  let name = ''
  try {
    name = new TextDecoder().decode(Uint8Array.from(atob((m[4] ?? '').replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))).slice(0, 64)
  } catch {} // the name is only a label
  return { by: m[1], r: m[2], k: m[3], name }
}

/** Does the link still work for `who`, asking at `ts`? Coming back through it doesn't use it up again. */
export const linkWorks = (l: GroupLink, ts: number, who?: string) =>
  !l.off && !(l.exp && ts > l.exp) && !(l.max && l.used.length >= l.max && !(who && l.used.includes(who)))

const time = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : undefined)
/** From another of our devices: links are added and turned off, never changed, so two lists always merge. */
export function mergeLinks(mine: GroupLink[] = [], theirs: unknown): GroupLink[] {
  const all = new Map(mine.map((l) => [l.k, l]))
  for (const l of Array.isArray(theirs) ? theirs.slice(0, 100) : []) {
    if (!l || typeof l.k !== 'string' || !RAND.test(l.k)) continue
    const have = all.get(l.k)
    const used = Array.isArray(l.used) ? l.used.filter((x: unknown) => typeof x === 'string' && ID_RE.test(x)) : []
    all.set(l.k, {
      k: l.k, at: time(l.at) ?? 0, exp: time(l.exp), max: time(l.max), ask: l.ask ? true : undefined,
      off: l.off || have?.off ? true : undefined, used: [...new Set<string>([...(have?.used ?? []), ...used])].slice(-1000),
    })
  }
  return tidy([...all.values()])
}
/** Keep every working link and the last few that stopped, so those still get a "no longer works". */
export function tidy(links: GroupLink[], now = Date.now()) {
  const old = links.filter((l) => !linkWorks(l, now)).sort((a, b) => b.at - a.at).slice(20)
  return links.filter((l) => !old.includes(l)).sort((a, b) => a.at - b.at)
}
export const readJoins = (v: unknown): Join[] =>
  (Array.isArray(v) ? v.slice(0, 50) : [])
    .filter((j) => j && [j.by, j.r, j.k, j.name].every((x) => typeof x === 'string') && ID_RE.test(j.by) && RAND.test(j.r) && RAND.test(j.k))
    .map((j) => ({ by: j.by, r: j.r, k: j.k, name: j.name.slice(0, 64), at: time(j.at) ?? 0, wait: j.wait ? true : undefined }))
