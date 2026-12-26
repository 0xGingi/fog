// Editing a photo before it's sent: crop, turn, draw, blur and text. Everything happens on this device, on a
// canvas, and what's blurred is really gone from the picture that comes out.
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { tr } from './i18n'
import { Button, Icon, Spinner, useFocusTrap } from './ui'

type Pt = [number, number]
type Rect = { x: number; y: number; w: number; h: number }
type Text = { text: string; x: number; y: number; size: number; color: string }
/** Each in the coordinates of the picture as it was then, so undoing is redoing all but the last. */
type Op = ({ t: 'draw'; color: string; w: number; pts: Pt[] }) | { t: 'blur'; w: number; pts: Pt[] } | ({ t: 'text' } & Text) | ({ t: 'crop' } & Rect) | { t: 'turn' }
type Tool = 'crop' | 'draw' | 'blur' | 'text'

/** As big as a sent photo gets (see `prepare` in media.ts). */
const MAX = 2560
const COLORS = { '#ffffff': tr('White'), '#111827': tr('Black'), '#e5484d': tr('Red'), '#f0a92b': tr('Yellow'), '#30a46c': tr('Green'), '#3b82f6': tr('Blue'), '#a855f7': tr('Purple') }
const FONT = "'Onest Variable', ui-sans-serif, system-ui, sans-serif"

const canvas = (w: number, h: number) => Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) })
const ctx = (c: HTMLCanvasElement) => c.getContext('2d')!

/** The picture shrunk until a face is a handful of dots, then stretched back: there's nothing left to sharpen. */
function blurred(c: HTMLCanvasElement) {
  const cell = Math.max(c.width, c.height) / 16
  let small = c
  // By halves, so every pixel is averaged in rather than a few being picked.
  while (Math.max(small.width, small.height) > 32) {
    const half = canvas(small.width / 2, small.height / 2)
    ctx(half).drawImage(small, 0, 0, half.width, half.height)
    small = half
  }
  const tiny = canvas(c.width / cell, c.height / cell)
  ctx(tiny).drawImage(small, 0, 0, tiny.width, tiny.height)
  const out = canvas(c.width, c.height)
  ctx(out).drawImage(tiny, 0, 0, out.width, out.height)
  return out
}
function stroke(c: HTMLCanvasElement, pts: Pt[], w: number, style: string | CanvasPattern) {
  const g = ctx(c)
  // Where a photo is see-through the blur is too: take what's under it away first.
  if (typeof style !== 'string') {
    g.globalCompositeOperation = 'destination-out'
    stroke(c, pts, w, '#000')
    g.globalCompositeOperation = 'lighter' // (adds up exactly at the soft edge)
  }
  g.strokeStyle = style
  g.lineWidth = w
  g.lineCap = g.lineJoin = 'round'
  g.beginPath()
  g.moveTo(...pts[0])
  // (A tap is a dot: a line to where it already is.)
  for (const p of pts.length > 1 ? pts.slice(1) : pts) g.lineTo(...p)
  g.stroke()
  if (typeof style !== 'string') g.globalCompositeOperation = 'source-over'
}
function write(c: HTMLCanvasElement, t: Text) {
  const g = ctx(c)
  g.font = `600 ${t.size}px ${FONT}`
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.lineJoin = 'round'
  g.lineWidth = t.size / 7
  g.strokeStyle = t.color === '#111827' ? '#ffffffcc' : '#000000a0'
  g.strokeText(t.text, t.x, t.y)
  g.fillStyle = t.color
  g.fillText(t.text, t.x, t.y)
}
/** The picture after one more change: a new canvas if its shape changes, else the same one. */
function apply(c: HTMLCanvasElement, op: Op): HTMLCanvasElement {
  if (op.t === 'crop') {
    const out = canvas(Math.floor(op.w), Math.floor(op.h))
    ctx(out).drawImage(c, -Math.round(op.x), -Math.round(op.y))
    return out
  }
  if (op.t === 'turn') {
    const out = canvas(c.height, c.width)
    const g = ctx(out)
    g.translate(out.width, 0)
    g.rotate(Math.PI / 2)
    g.drawImage(c, 0, 0)
    return out
  }
  if (op.t === 'text') write(c, op)
  else stroke(c, op.pts, op.w, op.t === 'draw' ? op.color : ctx(c).createPattern(blurred(c), 'no-repeat')!)
  return c
}
const copyOf = (c: HTMLCanvasElement) => {
  const out = canvas(c.width, c.height)
  ctx(out).drawImage(c, 0, 0)
  return out
}

export function PhotoEditor({ file, onClose, onDone }: { file: File; onClose: () => void; onDone: (f: File) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const view = useRef<HTMLCanvasElement>(null)
  /** The photo as it came, and with every change so far. */
  const base = useRef<HTMLCanvasElement>(null)
  const now = useRef<HTMLCanvasElement>(null)
  const [ops, setOps] = useState<Op[]>([])
  const [tool, setTool] = useState<Tool>('draw')
  const [color, setColor] = useState('#e5484d')
  const [size, setSize] = useState(30)
  const [text, setText] = useState('')
  const [at, setAt] = useState<Pt | null>(null) // where the text is (null: the middle)
  const [rect, setRect] = useState<Rect | null>(null) // the crop (null: all of it)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const line = useRef<Pt[] | null>(null)
  const pattern = useRef<CanvasPattern | null>(null)
  const drag = useRef<{ from: Pt; rect: Rect; x: -1 | 0 | 1; y: -1 | 0 | 1 } | null>(null)
  useFocusTrap(box)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') (e.stopPropagation(), onClose())
      if (e.key === 'z' && (e.metaKey || e.ctrlKey) && !(e.target instanceof HTMLInputElement)) (e.preventDefault(), undo())
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })
  useEffect(() => {
    let live = true
    createImageBitmap(file).then(
      (bmp) => {
        if (!live) return
        const s = Math.min(1, MAX / Math.max(bmp.width, bmp.height))
        base.current = canvas(bmp.width * s, bmp.height * s)
        ctx(base.current).drawImage(bmp, 0, 0, base.current.width, base.current.height)
        now.current = copyOf(base.current)
        setReady(true)
      },
      () => live && onClose(),
    )
    return () => void (live = false)
  }, [file])

  const width = () => {
    const c = now.current!
    return (Math.max(c.width, c.height) * size * (tool === 'blur' ? 4 : 1)) / 1500
  }
  const draft = (): Text | null => {
    const c = now.current!
    return tool === 'text' && text.trim() ? { text: text.trim(), x: at?.[0] ?? c.width / 2, y: at?.[1] ?? c.height / 2, size: (Math.max(c.width, c.height) * (size + 12)) / 700, color } : null
  }
  const paint = () => {
    const c = now.current
    const v = view.current
    if (!c || !v) return
    if (v.width !== c.width || v.height !== c.height) Object.assign(v, { width: c.width, height: c.height })
    const g = ctx(v)
    g.clearRect(0, 0, v.width, v.height)
    g.drawImage(c, 0, 0)
    if (line.current) stroke(v, line.current, width(), tool === 'blur' ? pattern.current! : color)
    const t = draft()
    if (t) write(v, t)
    if (tool !== 'crop') return
    const r = rect ?? { x: 0, y: 0, w: c.width, h: c.height }
    const px = c.width / v.getBoundingClientRect().width // one pixel on the screen
    g.fillStyle = '#000000a0'
    g.beginPath()
    g.rect(0, 0, c.width, c.height)
    g.rect(r.x, r.y, r.w, r.h)
    g.fill('evenodd')
    g.strokeStyle = '#ffffff'
    g.lineWidth = px
    g.strokeRect(r.x, r.y, r.w, r.h)
    g.lineWidth = 4 * px
    g.lineCap = 'square'
    const l = Math.min(22 * px, r.w / 3, r.h / 3)
    for (const [x, y, dx, dy] of [[r.x, r.y, 1, 1], [r.x + r.w, r.y, -1, 1], [r.x, r.y + r.h, 1, -1], [r.x + r.w, r.y + r.h, -1, -1]]) {
      g.beginPath()
      g.moveTo(x + dx * l, y)
      g.lineTo(x, y)
      g.lineTo(x, y + dy * l)
      g.stroke()
    }
  }
  useEffect(paint)

  const add = (op: Op) => {
    now.current = apply(now.current!, op)
    setOps((o) => [...o, op])
  }
  /** Make the text or crop being worked on part of the picture. */
  const settle = () => {
    const t = draft()
    if (t) add({ t: 'text', ...t })
    if (rect) add({ t: 'crop', ...rect })
    setText('')
    setAt(null)
    setRect(null)
  }
  function undo() {
    if (rect) return setRect(null)
    if (text) return setText('')
    const rest = ops.slice(0, -1)
    now.current = rest.reduce(apply, copyOf(base.current!))
    setOps(rest)
  }
  const done = async () => {
    setBusy(true)
    settle()
    const c = now.current!
    // `prepare` compresses it once more, so barely here. (Safari can't write WebP: it gives a PNG instead.)
    let blob = await new Promise<Blob | null>((res) => c.toBlob(res, 'image/webp', 0.95))
    if (blob?.type !== 'image/webp') blob = await new Promise<Blob | null>((res) => c.toBlob(res, 'image/jpeg', 0.95))
    if (!blob) return setBusy(false)
    onDone(new File([blob], file.name.replace(/\.\w+$/, '') + (blob.type === 'image/webp' ? '.webp' : '.jpg'), { type: blob.type }))
  }

  const point = (e: React.PointerEvent): Pt => {
    const r = view.current!.getBoundingClientRect()
    const c = now.current!
    return [((e.clientX - r.left) / r.width) * c.width, ((e.clientY - r.top) / r.height) * c.height]
  }
  const down = (e: React.PointerEvent) => {
    if (!ready || busy || !e.isPrimary) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const p = point(e)
    if (tool === 'text') return setAt(p)
    if (tool === 'crop') {
      const c = now.current!
      const r = rect ?? { x: 0, y: 0, w: c.width, h: c.height }
      const near = (32 * c.width) / view.current!.getBoundingClientRect().width
      const side = (v: number, a: number, len: number) => (Math.abs(v - a) < Math.min(near, len / 3) || v < a ? -1 : Math.abs(v - a - len) < Math.min(near, len / 3) || v > a + len ? 1 : 0)
      drag.current = { from: p, rect: r, x: side(p[0], r.x, r.w), y: side(p[1], r.y, r.h) }
      return
    }
    if (tool === 'blur') pattern.current = ctx(view.current!).createPattern(blurred(now.current!), 'no-repeat')
    line.current = [p]
    paint()
  }
  const move = (e: React.PointerEvent) => {
    const p = point(e)
    if (line.current) (line.current.push(p), paint())
    else if (tool === 'text' && e.currentTarget.hasPointerCapture(e.pointerId)) setAt(p)
    else if (drag.current) {
      const { from, rect: r, x, y } = drag.current
      const c = now.current!
      const min = Math.min(c.width, c.height) / 12
      const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
      const d: Pt = [p[0] - from[0], p[1] - from[1]]
      // Inside, it moves; at an edge or corner, that one follows the finger.
      const span = (s: -1 | 0 | 1, a: number, len: number, by: number, full: number): Pt =>
        !s && !x && !y ? [clamp(a + by, 0, full - len), len] : s < 0 ? ((n) => [n, a + len - n] as Pt)(clamp(a + by, 0, a + len - min)) : s > 0 ? [a, clamp(len + by, min, full - a)] : [a, len]
      const [nx, nw] = span(x, r.x, r.w, d[0], c.width)
      const [ny, nh] = span(y, r.y, r.h, d[1], c.height)
      setRect({ x: nx, y: ny, w: nw, h: nh })
    }
  }
  const up = () => {
    drag.current = null
    const pts = line.current
    line.current = null
    if (pts) add(tool === 'blur' ? { t: 'blur', w: width(), pts } : { t: 'draw', color, w: width(), pts })
  }

  const tools: [Tool, string, string][] = [['crop', 'crop', tr('Crop')], ['draw', 'pencil', tr('Draw')], ['blur', 'blur', tr('Blur')], ['text', 'text', tr('Text')]]
  const round = 'grid size-11 shrink-0 place-items-center rounded-full transition disabled:opacity-35'
  return createPortal(
    <div ref={box} className="fade-in fixed inset-0 bottom-[var(--keyboard-lift)] z-50 flex flex-col bg-[#0b0f14] text-white" role="dialog" aria-modal aria-label={tr('Edit photo')}>
      <header className="flex items-center gap-2 p-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <button onClick={onClose} aria-label={tr('Cancel')} className={`${round} hover:bg-white/10`}><Icon name="close" /></button>
        <span className="flex-1" />
        <button onClick={undo} disabled={!ops.length && !rect && !text} aria-label={tr('Undo')} title={tr('Undo')} className={`${round} hover:bg-white/10`}><Icon name="undo" /></button>
        <Button onClick={() => void done()} disabled={!ready || busy}>{tr('Done')}</Button>
      </header>
      <div className="grid min-h-0 flex-1 place-items-center px-3">
        {!ready && <Spinner className="size-8" />}
        <canvas
          ref={view}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
          className={`max-h-full min-h-0 max-w-full touch-none rounded-lg select-none ${ready ? '' : 'hidden'} ${tool === 'text' ? 'cursor-move' : 'cursor-crosshair'}`}
        />
      </div>
      <div className="mx-auto flex h-14 w-full max-w-md items-center justify-center gap-3 px-4">
        {tool === 'crop' ? (
          <button onClick={() => (settle(), add({ t: 'turn' }))} disabled={!ready} className="flex h-10 items-center gap-2 rounded-full bg-white/10 px-4 text-sm font-semibold transition hover:bg-white/20"><Icon name="rotate" className="size-5" />{tr('Turn')}</button>
        ) : tool === 'text' ? (
          <input value={text} onChange={(e) => setText(e.target.value.slice(0, 100))} onKeyDown={(e) => e.key === 'Enter' && settle()} autoFocus placeholder={tr('Write something, then drag it into place')} aria-label={tr('Text')} className="h-11 w-full rounded-full bg-white/10 px-4 text-base outline-none placeholder:text-white/50 focus:ring-2 focus:ring-lamp/60" />
        ) : (
          <p className="text-center text-sm text-white/60">{tool === 'blur' ? tr('Rub over a face or anything else to hide it') : tr('Draw on the photo')}</p>
        )}
      </div>
      <div className={`mx-auto flex w-full max-w-md items-center gap-3 px-4 pb-2 ${tool === 'crop' ? 'invisible' : ''}`}>
        <input type="range" min={6} max={100} value={size} onChange={(e) => setSize(Number(e.target.value))} aria-label={tr('Size')} className="min-w-0 flex-1 accent-[var(--lamp)]" />
        {tool !== 'blur' && (
          <span className="flex gap-1.5" role="group" aria-label={tr('Color')}>
            {Object.entries(COLORS).map(([c, name]) => (
              <button key={c} onClick={() => setColor(c)} aria-label={name} title={name} aria-pressed={c === color} className={`size-7 rounded-full border-2 transition ${c === color ? 'scale-110 border-lamp' : 'border-white/40'}`} style={{ background: c }} />
            ))}
          </span>
        )}
      </div>
      <nav className="flex justify-center gap-2 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        {tools.map(([t, icon, label]) => (
          <button key={t} onClick={() => (settle(), setTool(t))} aria-pressed={tool === t} className={`flex w-[72px] flex-col items-center gap-1 rounded-2xl py-2 text-xs font-medium transition ${tool === t ? 'bg-lamp/20 text-lamp' : 'text-white/75 hover:bg-white/10'}`}>
            <Icon name={icon} />{label}
          </button>
        ))}
      </nav>
    </div>,
    document.body,
  )
}
