// bun test locales.test.ts: translations must keep their text's {placeholders}. It also lists texts that
// have no translation yet (they show in English) and leftovers no longer in the app, without failing.
// Add a text: `tr('…')` in the code, then the same line in src/locales/*.json.
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { parseSync } from 'rolldown/utils'

const texts = new Set<string>()
const walk = (x: any, file: string) => {
  if (!x || typeof x !== 'object') return
  if (Array.isArray(x)) return x.forEach((y) => walk(y, file))
  if (x.type === 'CallExpression' && (x.callee.name === 'tr' || x.callee.name === 'trn'))
    for (const a of x.callee.name === 'tr' ? [x.arguments[0]] : x.arguments.slice(1, 3)) {
      if (typeof a.value !== 'string') throw new Error(`${file}: tr() needs a plain text, so it can be found here`)
      texts.add(a.value)
    }
  for (const k in x) walk(x[k], file)
}
for (const f of readdirSync('src')) if (/\.tsx?$/.test(f) && f !== 'i18n.ts') walk(parseSync(f, readFileSync('src/' + f, 'utf8')).program, f)

const holes = (s: string) => [...new Set(s.match(/\{\w+\}/g))].sort().join()
for (const f of readdirSync('src/locales'))
  test(f, () => {
    const t: Record<string, string> = JSON.parse(readFileSync('src/locales/' + f, 'utf8'))
    const missing = [...texts].filter((k) => !t[k])
    const unused = Object.keys(t).filter((k) => !texts.has(k))
    if (missing.length) console.warn(f, 'not translated:', missing)
    if (unused.length) console.warn(f, 'no longer in the app:', unused)
    expect(Object.keys(t).filter((k) => holes(k) !== holes(t[k])), 'placeholders differ').toEqual([])
  })
if (process.env.FOG_TEXTS) await Bun.write(process.env.FOG_TEXTS, JSON.stringify([...texts], null, 0).replace(/","/g, '",\n"'))
