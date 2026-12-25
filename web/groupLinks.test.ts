// bun test groupLinks.test.ts
import { expect, test } from 'bun:test'
import { joinUrl, linkWorks, mergeLinks, readJoins, readJoinUrl, tidy, type GroupLink } from './src/groupLinks'
import { readFolders } from './src/chatPreferences'

const me = 'A'.repeat(43), bob = 'B'.repeat(43), carol = 'C'.repeat(43)
const r = 'r'.repeat(22)
const link = (o: Partial<GroupLink> = {}): GroupLink => ({ k: 'k'.repeat(22), at: 1, used: [], ...o })

test('links survive the trip, whatever the group is called', () => {
  for (const name of ['Kitchen', 'Küche 🍳', '', '🍳'.repeat(64)]) {
    const url = joinUrl('https://getfog.org', me, `g:${bob}:${r}`, link(), name)
    expect(url).toMatch(/^https:\/\/getfog\.org\/app\/#join=[A-Za-z0-9_.-]+$/)
    expect(url.length).toBeLessThan(400)
    expect(readJoinUrl(`Join us: ${url}\nbye`)).toEqual({ by: me, r, k: 'k'.repeat(22), name: [...name].slice(0, 40).join('').slice(0, 64) })
  }
  expect(readJoinUrl(`#join=${me}.${r}`)).toBeUndefined()
  expect(readJoinUrl(`#join=${me}.${r}.${r}x`)).toBeUndefined()
  expect(readJoinUrl(`#add=${me}`)).toBeUndefined()
})

test('expiry, limits and turning off', () => {
  expect(linkWorks(link(), 5)).toBe(true)
  expect(linkWorks(link({ exp: 5 }), 5)).toBe(true)
  expect(linkWorks(link({ exp: 5 }), 6)).toBe(false)
  expect(linkWorks(link({ off: true }), 5)).toBe(false)
  const full = link({ max: 1, used: [bob] })
  expect(linkWorks(full, 5, carol)).toBe(false)
  expect(linkWorks(full, 5, bob)).toBe(true)
})

test('two devices agree on links in any order', () => {
  const a = [link({ used: [bob], max: 2 })], b = [link({ used: [carol], max: 2, off: true }), link({ k: 'z'.repeat(22), at: 2 })]
  const sorted = (ls: GroupLink[]) => ls.map((l) => ({ ...l, used: [...l.used].sort() }))
  expect(sorted(mergeLinks(a, b))).toEqual(sorted(mergeLinks(b, a)))
  expect(mergeLinks(a, b)[0]).toMatchObject({ off: true, max: 2, used: [bob, carol] })
  expect(mergeLinks(a, [null, { k: 'short' }, { k: 5 }])).toHaveLength(1)
  expect(mergeLinks(a, 'nonsense')).toHaveLength(1)
  expect(tidy(Array.from({ length: 50 }, (_, i) => link({ at: i, off: i % 2 === 0 }))).length).toBe(45)
})

test('what another device sends is checked', () => {
  expect(readJoins([{ by: me, r, k: r, name: 'x', at: 3 }, { by: 'no', r, k: r, name: '' }, null])).toEqual([{ by: me, r, k: r, name: 'x', at: 3, wait: undefined }])
  expect(readFolders([{ id: 'a', name: ' Work ', chats: [bob, 4] }, { id: 'b', name: ' ', chats: [] }, 7])).toEqual([{ id: 'a', name: 'Work', chats: [bob] }])
})
