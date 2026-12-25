// The app's languages. English is the source text itself: `tr('Copy')` looks up "Copy" in the
// language's file and falls back to it, so a missing translation shows in English.
// Locale files are checked by `bun test locales.test.ts`.
export const LANGUAGES = { en: 'English', de: 'Deutsch', es: 'Español', fr: 'Français', pt: 'Português (Brasil)' }
export type Lang = keyof typeof LANGUAGES
const known = (l?: string | null): l is Lang => !!l && Object.hasOwn(LANGUAGES, l)

/** Your choice in Settings, or null to follow the system. Kept outside the encrypted store: the lock screen needs it. */
export const chosenLang = () => {
  const l = globalThis.localStorage?.getItem('fog-lang')
  return known(l) ? l : null
}
export function setLang(l: Lang | null) {
  if (l) localStorage.setItem('fog-lang', l)
  else localStorage.removeItem('fog-lang')
  location.reload()
}
const system = () => (navigator.languages ?? []).map((l) => l.slice(0, 2).toLowerCase()).find(known)
export const lang: Lang = chosenLang() ?? system() ?? 'en'

const load: Record<Exclude<Lang, 'en'>, () => Promise<{ default: Record<string, string> }>> = {
  de: () => import('./locales/de.json'),
  es: () => import('./locales/es.json'),
  fr: () => import('./locales/fr.json'),
  pt: () => import('./locales/pt.json'),
}
// Everything else imports this file, so the texts are there before anything uses them.
const texts: Record<string, string> = lang === 'en' ? {} : await load[lang]().then((m) => m.default, () => ({}))
if (globalThis.document?.documentElement) document.documentElement.lang = lang

type Vars = Record<string, unknown>
/** The text in the app's language, with `{name}` filled in from `v`. */
export function tr(text: string, v?: Vars) {
  const s = texts[text] ?? text
  return v ? s.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? '')) : s
}
/** For a count: `one` for 1, `many` (with `{n}`) for the rest. */
export const trn = (n: number, one: string, many: string, v?: Vars) => tr(n === 1 ? one : many, { n, ...v })
