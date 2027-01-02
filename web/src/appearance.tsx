// How Fog looks: the theme panel (light, dark, black, accent colors, text size) and chat backgrounds.
import { tr } from './i18n'
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import * as fog from './fog'
import { useFog, type Accent, type Settings, type Wall } from './fog'
import { localUrl, useLocalUrl } from './media'
import { Button, Dialog, Drawer, Icon, Row, Section, Spinner, Toggle } from './ui'

// ---------- chat backgrounds ----------
/** Fills its (positioned, `isolate`) parent, behind everything in it. `as`: show this one instead of the chat's. */
export function Background({ chat, as }: { chat?: string; as?: Wall }) {
  const own = useFog((s) => fog.wallOf(s.settings, chat))
  const w = as ?? own
  const lid = w.k === 'photo' ? w.lid : ''
  const url = useLocalUrl(lid)
  useEffect(() => void (lid && localUrl(lid).catch(() => {})), [lid])
  // Labels over the background are siblings of this layer, so they're told through the parent.
  const ref = useRef<HTMLDivElement>(null)
  const busy = w.k === 'photo' || w.k === 'color'
  useEffect(() => {
    const parent = ref.current?.parentElement
    parent?.classList.toggle('on-photo', busy)
    return () => parent?.classList.remove('on-photo')
  }, [busy])
  return (
    <div ref={ref} data-wall={w.k} aria-hidden className="wall absolute inset-0 -z-10 overflow-hidden rounded-[inherit]" style={w.k === 'color' ? { background: w.c } : undefined}>
      {w.k === 'photo' && url && (
        // As tall as the screen in a chat, so the photo doesn't rescale when the keyboard opens.
        <div className={`fade-in absolute inset-x-0 top-0 ${as || !chat ? 'h-full' : 'h-full min-h-lvh'}`}>
          <img src={url} alt="" draggable={false} className={`size-full object-cover ${w.blur ? 'scale-110 blur-lg' : ''}`} />
          <div className="absolute inset-0 bg-black" style={{ opacity: w.dim / 100 }} />
        </div>
      )}
    </div>
  )
}

const wallNames = { fog: tr('Fog'), plain: tr('Plain'), dawn: tr('Dawn'), tide: tr('Tide'), grove: tr('Grove'), dusk: tr('Dusk'), dots: tr('Dots'), rain: tr('Rain') }

function Tile({ on, label, onClick, children }: { on: boolean; label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button role="radio" aria-checked={on} onClick={onClick} className="min-w-0 rounded-2xl p-1 text-center">
      <span className={`relative isolate grid h-20 w-full place-items-center overflow-hidden rounded-xl ring-offset-2 ring-offset-panel transition ${on ? 'ring-2 ring-lamp' : 'ring-1 ring-line'}`}>
        {children}
        {on && <span className="pop grid size-7 place-items-center rounded-full bg-lamp text-lamp-ink"><Icon name="check" className="size-4" /></span>}
      </span>
      <span className={`mt-1.5 block truncate text-[13px] ${on ? 'font-semibold text-ink' : 'text-muted'}`}>{label}</span>
    </button>
  )
}

function WallPicker({ chat }: { chat?: string }) {
  const wall = useFog((s) => fog.wallOf(s.settings, chat))
  const file = useRef<HTMLInputElement>(null)
  const color = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  return (
    <div className="relative">
      <div className="grid grid-cols-5 gap-y-2" role="radiogroup" aria-label={tr('Chat background')}>
        <Tile on={wall.k === 'photo'} label={tr('Photo')} onClick={() => file.current?.click()}>
          {wall.k === 'photo' ? <Background as={wall} /> : busy ? <Spinner className="size-5 text-muted" /> : <Icon name="image" className="size-6 text-muted" />}
        </Tile>
        <Tile on={wall.k === 'color'} label={tr('Color')} onClick={() => color.current?.click()}>
          {wall.k === 'color' ? <Background as={wall} /> : <span className="size-7 rounded-full bg-[conic-gradient(#e0705f,#e8b64a,#6fb07a,#5b9bd0,#9a7bd0,#e0705f)]" />}
        </Tile>
        {fog.WALLS.map((k) => (
          <Tile key={k} on={wall.k === k} label={wallNames[k]} onClick={() => fog.setWall({ k }, chat)}>
            <Background as={{ k }} />
          </Tile>
        ))}
      </div>
      <input
        ref={color}
        type="color"
        tabIndex={-1}
        aria-label={tr('Background color')}
        value={wall.k === 'color' ? wall.c : '#3d5a73'}
        onChange={(e) => fog.setWall({ k: 'color', c: e.target.value }, chat)}
        className="pointer-events-none absolute top-20 left-[30%] size-px opacity-0"
      />
      <input
        ref={file}
        type="file"
        accept="image/*"
        hidden
        onChange={async (e) => {
          const f = e.target.files?.[0]
          e.target.value = ''
          if (!f) return
          setBusy(true)
          await fog.setWallPhoto(f, chat)
          setBusy(false)
        }}
      />
      {wall.k === 'photo' && (
        <div className="rise mt-3 rounded-2xl bg-raised px-4 py-3 text-ink">
          <label className="flex items-center gap-4">
            <span>{tr('Dim')}</span>
            <input type="range" min={0} max={80} step={5} value={wall.dim} onChange={(e) => fog.setWall({ ...wall, dim: Number(e.target.value) }, chat)} className="h-8 min-w-0 flex-1 accent-[var(--lamp)]" />
          </label>
          <div className="mt-2 flex items-center justify-between">
            <span>{tr('Blur')}</span>
            <Toggle label={tr('Blur')} on={!!wall.blur} onChange={(blur) => fog.setWall({ ...wall, blur }, chat)} />
          </div>
        </div>
      )}
    </div>
  )
}

/** Two bubbles on the background, to judge it (and the text size) by. */
function Preview({ chat }: { chat?: string }) {
  return (
    <div className="relative isolate flex flex-col gap-1.5 rounded-2xl px-5 py-4 text-ink ring-1 ring-line">
      <Background chat={chat} as={useFog((s) => fog.wallOf(s.settings, chat))} />
      <span className="self-center rounded-full bg-chip px-3 py-1 text-[13px] font-medium text-white backdrop-blur-md">{tr('Today')}</span>
      <span className="text-msg tail-in relative self-start rounded-[18px] rounded-bl-[4px] bg-in px-3 py-1.5">{tr('How does this look?')}</span>
      <span className="text-msg tail-out relative self-end rounded-[18px] rounded-br-[4px] bg-out px-3 py-1.5 text-out-ink">{tr('Just right 👌')}</span>
    </div>
  )
}

/** One chat's own background. */
export function WallDialog({ chat, onClose }: { chat: string; onClose: () => void }) {
  const own = useFog((s) => !!s.settings.walls?.[chat])
  return (
    <Dialog
      title={tr('Chat background')}
      onClose={onClose}
      actions={
        <>
          {own && <Button kind="ghost" onClick={() => fog.setWall(null, chat)}>{tr('Use the default')}</Button>}
          <Button onClick={onClose}>{tr('Done')}</Button>
        </>
      }
    >
      <p className="mb-3 text-sm">{tr('Only for this chat, and only you see it.')}</p>
      <Preview chat={chat} />
      <div className="-mx-1 mt-4"><WallPicker chat={chat} /></div>
    </Dialog>
  )
}

// ---------- theme ----------
type Look = 'system' | 'light' | 'dark' | 'black'
const LOOKS: Record<Look, { name: string; set: Partial<Settings>; c: [string, string, string][] }> = {
  // Panel, line and bubble colors of each, as in index.css.
  system: { name: tr('System'), set: { theme: 'system' }, c: [['#ffffff', '#dfe5eb', '#dfe5eb'], ['#17202a', '#2c3947', '#222e3b']] },
  light: { name: tr('Light'), set: { theme: 'light' }, c: [['#ffffff', '#dfe5eb', '#dfe5eb']] },
  dark: { name: tr('Dark'), set: { theme: 'dark', oled: false }, c: [['#17202a', '#2c3947', '#222e3b']] },
  black: { name: tr('Black'), set: { theme: 'dark', oled: true }, c: [['#000000', '#23282e', '#1b2026']] },
}
const accentNames: Record<Accent, string> = { amber: tr('Amber'), rose: tr('Rose'), moss: tr('Moss'), sea: tr('Sea'), violet: tr('Violet'), slate: tr('Slate') }

export function Appearance({ onClose }: { onClose: () => void }) {
  const s = useFog((s) => s.settings)
  const look: Look = s.theme === 'dark' && s.oled ? 'black' : s.theme
  const accent = s.accent ?? 'amber'
  return (
    <Drawer title={tr('Appearance')} onClose={onClose}>
      <div className="px-3"><Preview /></div>

      <Section title={tr('Theme')}>
        <div className="grid grid-cols-4 gap-x-1 px-2 pt-1" role="radiogroup" aria-label={tr('Theme')}>
          {(Object.keys(LOOKS) as Look[]).map((k) => (
            <button key={k} role="radio" aria-checked={look === k} onClick={() => fog.updateSettings(LOOKS[k].set)} className="min-w-0 rounded-2xl p-1 text-center">
              <span className={`relative flex h-20 overflow-hidden rounded-xl ring-offset-2 ring-offset-panel transition ${look === k ? 'ring-2 ring-lamp' : 'ring-1 ring-line'}`}>
                {LOOKS[k].c.map(([bg, line, bubble]) => (
                  <span key={bg} className="flex min-w-0 flex-1 flex-col justify-center gap-1.5 px-2" style={{ background: bg }}>
                    <span className="h-1.5 w-1/2 rounded-full" style={{ background: line }} />
                    <span className="h-3.5 w-4/5 rounded-full" style={{ background: bubble }} />
                    <span className="h-3.5 w-3/5 self-end rounded-full bg-lamp" />
                  </span>
                ))}
              </span>
              <span className={`mt-1.5 block truncate text-[13px] ${look === k ? 'font-semibold text-ink' : 'text-muted'}`}>{LOOKS[k].name}</span>
            </button>
          ))}
        </div>
        {s.theme === 'system' && (
          <Row icon="sun" title={tr('Black instead of dark')} sub={tr('When your device is in dark mode. Saves battery on OLED screens.')} right={<Toggle label={tr('Black instead of dark')} on={!!s.oled} onChange={(oled) => fog.updateSettings({ oled })} />} />
        )}
      </Section>

      <Section title={tr('Color')}>
        <div className="grid grid-cols-6 px-2 pt-1" role="radiogroup" aria-label={tr('Color')}>
          {fog.ACCENTS.map((a) => (
            <button key={a} role="radio" aria-checked={accent === a} onClick={() => fog.updateSettings({ accent: a })} className="grid min-w-0 justify-items-center gap-1.5 rounded-2xl py-1.5">
              {/* Amber is the base palette rather than a hue, so its swatch is set here. */}
              <span data-accent={a} style={a === 'amber' ? ({ '--lamp': '#eeae38', '--lamp-ink': '#2a1d04' } as CSSProperties) : undefined} className="grid size-10 place-items-center rounded-full bg-lamp text-lamp-ink">
                {accent === a && <Icon name="check" className="pop size-5" />}
              </span>
              <span className={`max-w-full truncate text-[13px] ${accent === a ? 'font-semibold text-ink' : 'text-muted'}`}>{accentNames[a]}</span>
            </button>
          ))}
        </div>
      </Section>

      <Section title={tr('Chat background')}>
        <div className="px-2 pt-1"><WallPicker /></div>
        <p className="mt-2 px-3 text-sm text-muted">{tr('To give one chat its own background, open its info. Photos stay on this device.')}</p>
      </Section>

      <Section title={tr('Text size')}>
        <label className="flex items-center gap-3 px-3">
          <span className="text-sm text-muted">A</span>
          <input type="range" min={14} max={20} value={s.textSize} onChange={(e) => fog.updateSettings({ textSize: Number(e.target.value) })} className="h-10 min-w-0 flex-1 accent-[var(--lamp)]" aria-label={tr('Message text size')} />
          <span className="text-lg text-muted">A</span>
        </label>
      </Section>
    </Drawer>
  )
}
