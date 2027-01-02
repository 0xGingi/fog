// Shared UI primitives: icons, avatar, buttons, menus, dialogs, drawers, toasts.
import { tr } from './i18n'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { retrySync, toast, useFog } from './fog'

const paths: Record<string, string> = {
  menu: 'M4 7h16M4 12h16M4 17h16',
  more: 'M12 5h.01M12 12h.01M12 19h.01',
  back: 'M15 5l-7 7 7 7',
  pencil: 'M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4',
  send: 'M5 12l14-7-5 15-2.5-6.5L5 12z',
  search: 'M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4',
  lock: 'M7 11V8a5 5 0 0110 0v3M6 11h12v9H6z',
  info: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 11v6M12 7.5v.5',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  close: 'M6 6l12 12M18 6L6 18',
  eye: 'M2.5 12S6 5 12 5s9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7zM12 15a3 3 0 100-6 3 3 0 000 6z',
  key: 'M7.5 15.5a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM11 12h10M18 12v3M15 12v2',
  bell: 'M6 16V11a6 6 0 0112 0v5l1.5 2h-15L6 16zM10 20.5a2 2 0 004 0',
  out: 'M14 5h5v14h-5M10 8l-4 4 4 4M6 12h10',
  reply: 'M10 7L5 12l5 5M5 12h9a5 5 0 015 5v1',
  trash: 'M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12M10 11v5M14 11v5',
  pin: 'M9 4h6l-1 6 4 3H6l4-3-1-6zM12 13v7',
  unpin: 'M9 4h6l-1 6 4 3H6l4-3-1-6zM12 13v7M4 4l16 16',
  smile: 'M12 21a9 9 0 100-18 9 9 0 000 18zM8.5 14.5s1.2 2 3.5 2 3.5-2 3.5-2M9 10h.01M15 10h.01',
  clip: 'M20 11.5l-7.8 7.8a5 5 0 01-7.1-7.1l8.5-8.5a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4l7.8-7.8',
  down: 'M6 9l6 6 6-6',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  unread: 'M12 21a9 9 0 100-18 9 9 0 000 18zM12 12h.01',
  palette: 'M12 21a9 9 0 119-9c0 2.5-2 3.5-4 3.5h-1.8a1.7 1.7 0 00-1.2 2.9c.8 1 .2 2.6-2 2.6zM8 11h.01M11 7.5h.01M15.5 8.5h.01',
  sun: 'M12 16a4 4 0 100-8 4 4 0 000 8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  text: 'M5 7V5h14v2M12 5v14M9 19h6',
  camera: 'M4 8h3l2-3h6l2 3h3v11H4zM12 16.5a3.5 3.5 0 100-7 3.5 3.5 0 000 7z',
  flip: 'M4 8h3l2-3h6l2 3h3v11H4zM9 13.5a3 3 0 015.12-2.12M14.1 9.6v1.8h-1.8M15 13.5a3 3 0 01-5.12 2.12M9.9 17.4v-1.8h1.8',
  user: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0',
  at: 'M16 12a4 4 0 11-8 0 4 4 0 018 0zM16 12v1.5a2.5 2.5 0 005 0V12a9 9 0 10-3.5 7.1',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15 9.5h.01',
  next: 'M9 5l7 7-7 7',
  up: 'M6 15l6-6 6 6',
  laptop: 'M5 5h14a1 1 0 011 1v9H4V6a1 1 0 011-1zM2 18h20',
  shield: 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6zM9 12l2 2 4-4',
  block: 'M12 21a9 9 0 100-18 9 9 0 000 18zM5.6 5.6l12.8 12.8',
  flag: 'M5 21V4h11l-1.5 4L16 12H5',
  inbox: 'M3 13h5l1.5 3h5l1.5-3h5M5 5h14l2 8v6H3v-6z',
  lockOn: 'M7 11V8a5 5 0 0110 0v3M5 11h14v10H5zM12 15v2',
  screen: 'M3 5h18v11H3zM8 20h8M12 16v4',
  muted: 'M4 10v4h3l4 4V6L7 10zM15.5 9.5l5 5M20.5 9.5l-5 5',
  sticker: 'M14 3H7a4 4 0 00-4 4v10a4 4 0 004 4h6l8-8V7a4 4 0 00-4-4h-3zM13 21v-4a4 4 0 014-4h4',
  videonote: 'M12 21a9 9 0 100-18 9 9 0 000 18zM10 9v6l5-3z',
  phone: 'M6.6 10.8a15 15 0 006.6 6.6l2.2-2.2a1 1 0 011-.3 11 11 0 003.6.6 1 1 0 011 1V20a1 1 0 01-1 1A17 17 0 013 4a1 1 0 011-1h3.5a1 1 0 011 1 11 11 0 00.6 3.6 1 1 0 01-.3 1z',
  video: 'M3 7h12v10H3zM15 10.5l6-3.5v10l-6-3.5',
  poll: 'M5 20V10M12 20V4M19 20v-7',
  qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2zM6.5 6.5h1v1h-1zM16.5 6.5h1v1h-1zM6.5 16.5h1v1h-1z',
  link: 'M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1',
  star: 'M12 4l2.4 5 5.6.7-4.1 3.8 1 5.5-4.9-2.7-4.9 2.7 1-5.5L4 9.7 9.6 9z',
  crop: 'M7 3v14h14M3 7h14v14',
  blur: 'M12 4s6 6 6 10a6 6 0 01-12 0c0-4 6-10 6-10zM10 15h.01M13 13h.01M13.5 16h.01',
  undo: 'M8 5L4 9l4 4M4 9h10a5.5 5.5 0 010 11H9',
  rotate: 'M18 9a7 7 0 10.5 5M18.5 4v5h-5',
  storage: 'M4 6h16v5H4zM4 13h16v5H4zM7.5 8.5h.01M7.5 15.5h.01',
  bookmark: 'M7 4h10v16l-5-4-5 4z',
  bellOff: 'M6 16V11a6 6 0 019.5-4.9M18 11v5l1.5 2H8M10 20.5a2 2 0 004 0M4 4l16 16',
  folder: 'M3 6h6l2 2h10v11H3z',
  archive: 'M4 5h16v4H4zM5 9v10h14V9M10 13h4',
  offline: 'M3 3l18 18M3 9a14 14 0 012.9-1.8M9 5.4A14 14 0 0121 9M6 12.5a9 9 0 013.2-1.9M14 10.3a9 9 0 014 2.2M9 16a4.3 4.3 0 016 0M12 19h.01',
  sync: 'M20 10a8 8 0 00-14-4L4 8m0-5v5h5M4 14a8 8 0 0014 4l2-2m0 5v-5h-5',
  history: 'M3.5 10a8.5 8.5 0 118.5 10.5A8.4 8.4 0 015 17M3 5.5V10h4.5M12 7.5V12l3 2',
  sparkle: 'M10 4l2.1 6L18 12l-5.9 2L10 20l-2-6-6-2 6-2zM19 2v6m-3-3h6M19 16v5m-2.5-2.5h5',
  timer: 'M12 21a8 8 0 100-16 8 8 0 000 16zM12 9v4l2.5 2M10 3h4',
  mic: 'M12 15a3 3 0 003-3V6a3 3 0 00-6 0v6a3 3 0 003 3zM6 11a6 6 0 0012 0M12 17v4',
  forward: 'M14 7l5 5-5 5M19 12h-9a5 5 0 00-5 5v1',
  select: 'M12 21a9 9 0 100-18 9 9 0 000 18zM8 12.5l2.5 2.5L16 9.5',
  thread: 'M4 5h16v10H9l-5 4V5zM8 9h8M8 12h5',
  users: 'M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM2.5 20a6.5 6.5 0 0113 0M16 4.5a3.5 3.5 0 010 6.5M18 14a6 6 0 013.5 6',
  plus: 'M12 5v14M5 12h14',
  file: 'M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8zM14 3v5h5',
  volume: 'M5 10v4h3l4 4V6L8 10zM16 9a4 4 0 010 6M18.5 6.5a8 8 0 010 11',
  play: 'M8 5.5v13l11-6.5z',
  pause: 'M8 5v14M16 5v14',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  upload: 'M12 16V4M7 9l5-5 5 5M5 20h14',
}
export function Icon({ name, className = 'size-6' }: { name: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d={paths[name]} />
    </svg>
  )
}

const tones = [
  ['#7c93b5', '#4f6a92'],
  ['#8fa892', '#5c7a62'],
  ['#c09a6c', '#8a6d4d'],
  ['#a58bb5', '#755d8a'],
  ['#7fa7aa', '#4d7d82'],
  ['#c08484', '#8a5a5a'],
  ['#9a9fb0', '#686e82'],
]
export function Avatar({ id, name, src, size = 48 }: { id: string; name?: string | null; src?: string; size?: number }) {
  let h = 0
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0
  const [a, b] = tones[h % tones.length]
  const initials = (name ?? '?')
    .replace(/^@/, '')
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => [...w][0] ?? '')
    .join('')
    .toUpperCase()
  if (src) return <img src={src} alt="" width={size} height={size} className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />
  if (id === 'saved')
    return (
      <div className="grid shrink-0 place-items-center rounded-full bg-lamp bg-gradient-to-br from-white/25 to-black/10 text-lamp-ink" style={{ width: size, height: size }} aria-hidden>
        <Icon name="bookmark" className="w-[45%]" />
      </div>
    )
  return (
    <div
      className="grid shrink-0 place-items-center rounded-full font-semibold text-white select-none"
      style={{ width: size, height: size, fontSize: size * (initials.length > 1 ? 0.36 : 0.42), background: `linear-gradient(160deg, ${a}, ${b})` }}
      aria-hidden
    >
      {initials || '?'}
    </div>
  )
}

/** Marks a bot account (it says so in its own encrypted profile). */
export const BotBadge = () => (
  <span className="shrink-0 rounded-md bg-lamp/15 px-1.5 py-px text-[11px] leading-4 font-semibold text-lamp" title={tr('Bot')}>
    {tr('bot')}
  </span>
)

export function Button({ children, kind = 'primary', className = '', ...p }: React.ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'ghost' | 'danger' | 'soft' }) {
  const k = {
    primary: 'bg-lamp text-lamp-ink hover:brightness-105 active:brightness-95',
    ghost: 'text-ink hover:bg-hover',
    soft: 'bg-raised text-ink hover:bg-hover',
    danger: 'text-danger hover:bg-danger/10',
  }[kind]
  return (
    <button {...p} className={`h-12 rounded-xl px-5 font-semibold transition disabled:pointer-events-none disabled:opacity-40 ${k} ${className}`}>
      {children}
    </button>
  )
}

export function IconButton({ icon, label, onClick, className = '' }: { icon: string; label: string; onClick?: (e: React.MouseEvent) => void; className?: string }) {
  return (
    <button onClick={onClick} aria-label={label} title={label} className={`grid size-10 shrink-0 place-items-center rounded-full text-muted transition hover:bg-hover hover:text-ink ${className}`}>
      <Icon name={icon} />
    </button>
  )
}

export function Spinner({ className = 'size-4' }: { className?: string }) {
  return <span className={`inline-block animate-spin rounded-full border-2 border-current border-r-transparent ${className}`} aria-hidden />
}

/** Don't flash a banner for a quick reconnect. The relay also queues receipts
 * and device changes, so show progress rather than calling every item a message. */
export function InboxProgress({ compact, mobile }: { compact?: boolean; mobile?: boolean }) {
  const sync = useFog((s) => s.sync)
  const [shown, setShown] = useState(false)
  const active = !!sync
  useEffect(() => {
    if (!active) return setShown(false)
    const timer = setTimeout(() => setShown(true), 400)
    return () => clearTimeout(timer)
  }, [active])
  if (!sync || (!shown && !sync.paused)) return null
  const percent = sync.total ? Math.min(99, Math.floor(100 * sync.saved / sync.total)) : undefined
  if (compact) return sync.paused
    ? <IconButton className="mx-auto text-danger" icon="sync" label={tr('Retry saving messages')} onClick={retrySync} />
    : <span role="progressbar" aria-label={tr('Syncing messages')} aria-valuenow={percent} className="mx-auto py-2 text-lamp"><Spinner /></span>
  return (
    <div className={`shrink-0 px-4 py-2 text-[13px] ${mobile ? 'border-b border-line bg-panel md:hidden' : 'mb-1'}`}>
      {sync.paused ? (
        <div className="flex items-center gap-3">
          <button className="min-h-10 rounded-xl bg-lamp/15 px-3 font-semibold text-ink hover:bg-lamp/25" onClick={retrySync}>{tr('Retry')}</button>
          <p role="alert" className="flex-1">{tr('Sync paused. Free up space to save messages.')}</p>
        </div>
      ) : (
        <div role="progressbar" aria-label={tr('Syncing messages')} aria-valuenow={percent} className="flex items-center gap-2 text-muted">
          <Spinner className="size-3.5 shrink-0 text-lamp motion-reduce:animate-none" />
          <span>{tr('Syncing messages…')}</span>
          {percent !== undefined && <>
            <span className="tabular-nums">{percent}%</span>
            <span className="h-1 flex-1 overflow-hidden rounded-full bg-line"><span className="block h-full rounded-full bg-lamp transition-[width] motion-reduce:transition-none" style={{ width: percent + '%' }} /></span>
          </>}
        </div>
      )}
    </div>
  )
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)} className={`relative h-6 w-10 shrink-0 rounded-full transition-colors ${on ? 'bg-lamp' : 'bg-line'}`}>
      <span className={`absolute top-0.5 size-5 rounded-full bg-white shadow transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
    </button>
  )
}

export const copy = (t: string, what = tr('Copied')) =>
  navigator.clipboard.writeText(t).then(
    () => toast(what),
    () => toast("Couldn't copy. Your browser blocked clipboard access."),
  )

// ---------- toasts ----------
export function Toaster() {
  const t = useFog((s) => s.toast)
  const [shown, setShown] = useState<typeof t>(null)
  useEffect(() => {
    if (!t) return
    setShown(t)
    const h = setTimeout(() => setShown(null), 2600)
    return () => clearTimeout(h)
  }, [t])
  if (!shown) return null
  return (
    <div role="status" className="pointer-events-none fixed inset-x-0 bottom-24 z-50 flex justify-center px-4">
      <span key={shown.at} className="rise rounded-full bg-[#1c242d]/95 px-4 py-2.5 text-sm font-medium text-white shadow-xl dark:ring-1 dark:ring-white/10">
        {shown.text}
      </span>
    </div>
  )
}

// ---------- context menu ----------
export type MenuAt = { x: number; y: number }

/** A floating menu at the pointer, kept inside the viewport. Closes on outside press, Esc, scroll. */
/** `below`: keep clear of this rect (a long-pressed bubble), opening under it or else above it. */
export function Menu({ at, onClose, children, header, below }: { at: MenuAt; onClose: () => void; children: ReactNode; header?: ReactNode; below?: DOMRect }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: at.x, top: at.y, origin: 'top left' })
  useLayoutEffect(() => {
    const el = ref.current!
    const { width: w, height: h } = el.getBoundingClientRect()
    if (below) {
      const left = Math.min(Math.max(8, below.left), innerWidth - w - 8)
      const under = below.bottom + 10 + h < innerHeight - 8
      const top = under ? below.bottom + 10 : below.top - h - 10 > 8 ? below.top - h - 10 : Math.max(8, innerHeight - h - 8)
      setPos({ left, top, origin: `${under ? 'top' : 'bottom'} left` })
      el.querySelector<HTMLElement>('[role=menuitem]')?.focus({ preventScroll: true })
      return
    }
    const flipX = at.x + w > innerWidth - 8
    const flipY = at.y + h > innerHeight - 8
    setPos({
      left: Math.max(8, flipX ? at.x - w : at.x),
      top: Math.max(8, flipY ? at.y - h : at.y),
      origin: `${flipY ? 'bottom' : 'top'} ${flipX ? 'right' : 'left'}`,
    })
    el.querySelector<HTMLElement>('[role=menuitem]')?.focus({ preventScroll: true })
  }, [at.x, at.y])
  useEffect(() => {
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && onClose()
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') (e.stopPropagation(), onClose())
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const items = [...ref.current!.querySelectorAll<HTMLElement>('[role=menuitem]')]
        const i = items.indexOf(document.activeElement as HTMLElement)
        items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
      }
    }
    const t = setTimeout(() => document.addEventListener('pointerdown', down), 0)
    window.addEventListener('keydown', key, true)
    window.addEventListener('resize', onClose)
    document.addEventListener('scroll', onClose, true)
    return () => {
      clearTimeout(t)
      document.removeEventListener('pointerdown', down)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('resize', onClose)
      document.removeEventListener('scroll', onClose, true)
    }
  }, [onClose])
  return (
    <div
      ref={ref}
      role="menu"
      className="menu-in fixed z-50 min-w-52 rounded-2xl bg-panel/95 p-1.5 shadow-[0_12px_40px_-8px_rgba(0,0,0,0.35)] ring-1 ring-black/5 backdrop-blur-xl dark:ring-white/10"
      style={{ left: pos.left, top: pos.top, transformOrigin: pos.origin }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {header}
      {children}
    </div>
  )
}

export function MenuItem({ icon, label, onClick, danger }: { icon: string; label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      role="menuitem"
      onClick={onClick}
      className={`flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-[15px] outline-none hover:bg-hover focus-visible:bg-hover ${danger ? 'text-danger' : ''}`}
    >
      <Icon name={icon} className={`size-5 ${danger ? '' : 'text-muted'}`} />
      {label}
    </button>
  )
}

/** Long-press (touch) or right-click opens a menu at the pointer. */
export function usePressMenu(open: (at: MenuAt, touch: boolean) => void) {
  const timer = useRef(0)
  const start = useRef<MenuAt | null>(null)
  const cancel = () => (clearTimeout(timer.current), (start.current = null))
  return {
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault()
      open({ x: e.clientX, y: e.clientY }, false)
    },
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType !== 'touch') return
      start.current = { x: e.clientX, y: e.clientY }
      timer.current = window.setTimeout(() => {
        navigator.vibrate?.(10)
        open(start.current!, true)
        start.current = null
      }, 450)
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) cancel()
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
  }
}

/**
 * Phones: swipe right on a chat or a panel to go back, the screen following the finger with the one under
 * it showing (iOS has no Back gesture of its own in the app; Android's system Back also works, through
 * useBackButton). Starts anywhere, except in a text box or something that scrolls sideways and isn't at its
 * start, and only for a clearly sideways drag, so vertical scrolling is untouched. `on` turns it off.
 */
export function useSwipeBack(box: React.RefObject<HTMLElement | null>, on: unknown, onBack: () => void, setPeek?: (on: boolean) => void) {
  const back = useRef(onBack)
  back.current = onBack
  useEffect(() => {
    const el = box.current
    if (!el || !on || !matchMedia('(max-width: 767px)').matches) return
    // Sideways drags are ours, not the browser's (vertical scrolling stays native, and so does
    // sideways scrolling inside a code block or table, which is its own scroll container).
    el.style.touchAction = 'pan-y'
    let x0 = 0, y0 = 0, dx = 0, vx = 0, last = 0, edge = false
    let swiping: boolean | null = false // null: deciding
    const blocked = (t: EventTarget | null) => {
      for (let n = t as HTMLElement | null; n && n !== el; n = n.parentElement) {
        if (n.matches('input,textarea,select,[contenteditable=true],.touch-none')) return true
        if (n.scrollWidth > n.clientWidth + 1 && n.scrollLeft > 0 && getComputedStyle(n).overflowX !== 'visible') return true
      }
      return false
    }
    /** Nothing is open on top of us. */
    const onTop = () => !document.querySelector('[role=menu],[role=dialog]') && [el, ...document.querySelectorAll('[data-drawer]')].at(-1) === el
    const start = (e: TouchEvent) => {
      const t = e.touches[0]
      swiping = e.touches.length === 1 && onTop() && !blocked(e.target) ? null : false
      edge = t.clientX < 32
      x0 = t.clientX; y0 = t.clientY; dx = 0; vx = 0; last = e.timeStamp
    }
    const move = (e: TouchEvent) => {
      if (swiping === false) return
      const t = e.touches[0]
      const x = Math.max(0, t.clientX - x0)
      const dy = Math.abs(t.clientY - y0)
      if (swiping === null) {
        // From the very edge, claim the touch at once, before iOS can start scrolling the messages.
        if (edge && e.cancelable) e.preventDefault()
        if (x < 10 && dy < 10) return
        swiping = edge ? x > dy : x > dy * 1.5
        if (!swiping) return
        setPeek?.(true)
        el.style.transition = 'none'
      }
      if (e.cancelable) e.preventDefault()
      vx = (x - dx) / Math.max(1, e.timeStamp - last)
      dx = x; last = e.timeStamp
      el.style.transform = `translateX(${dx}px)`
    }
    const end = () => {
      if (!swiping) return void (swiping = false)
      swiping = false
      const done = dx > el.offsetWidth / 3 || (vx > 0.35 && dx > 40)
      el.style.transition = 'transform 180ms ease-out'
      el.style.transform = `translateX(${done ? el.offsetWidth : 0}px)`
      setTimeout(() => {
        el.style.transition = el.style.transform = ''
        if (done) back.current()
        setPeek?.(false)
      }, 180)
    }
    const opts = { capture: true, passive: false }
    el.addEventListener('touchstart', start, { capture: true, passive: true })
    el.addEventListener('touchmove', move, opts)
    el.addEventListener('touchend', end, true)
    el.addEventListener('touchcancel', end, true)
    return () => {
      el.style.touchAction = ''
      el.removeEventListener('touchstart', start, true)
      el.removeEventListener('touchmove', move, true)
      el.removeEventListener('touchend', end, true)
      el.removeEventListener('touchcancel', end, true)
    }
  }, [on])
}

// ---------- focus management ----------
const FOCUSABLE = 'button:not([disabled]),[href],input:not([disabled]),textarea:not([disabled]),select,[tabindex]:not([tabindex="-1"])'

/** Move focus into a modal surface, keep Tab inside it, and give focus back on close. */
export function useFocusTrap(ref: React.RefObject<HTMLElement | null>, trap = true) {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const prev = document.activeElement as HTMLElement | null
    requestAnimationFrame(() => !el.contains(document.activeElement) && el.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true }))
    const key = (e: KeyboardEvent) => {
      if (!trap || e.key !== 'Tab') return
      const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null)
      if (!items.length) return
      const [first, last] = [items[0], items[items.length - 1]]
      if (e.shiftKey && document.activeElement === first) (e.preventDefault(), last.focus())
      else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first.focus())
    }
    el.addEventListener('keydown', key)
    return () => {
      el.removeEventListener('keydown', key)
      if (prev?.isConnected) prev.focus({ preventScroll: true })
    }
  }, [])
}

// ---------- dialog ----------
export function Dialog({ title, children, onClose, actions }: { title: string; children?: ReactNode; onClose: () => void; actions: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  useFocusTrap(box)
  // Phones: pull the top of the sheet down to close it.
  const pull = useRef<{ y: number; t: number } | null>(null)
  const drop = (e: React.PointerEvent, cancelled = false) => {
    const el = box.current!
    const from = pull.current
    pull.current = null
    if (!from) return
    const dy = e.clientY - from.y
    const away = !cancelled && (dy > 110 || (dy > 30 && dy / Math.max(1, e.timeStamp - from.t) > 0.5))
    el.style.transition = 'transform 180ms ease-out'
    el.style.transform = away ? 'translateY(100%)' : ''
    setTimeout(() => {
      if (away) onClose()
      el.style.transition = el.style.transform = '' // a dialog may choose to stay open
    }, 180)
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('[role=menu]') && (e.stopPropagation(), onClose())
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [onClose])
  return (
    <div className="fade-in overlay z-50 grid place-items-center bg-scrim p-4 max-md:place-items-end max-md:px-0 max-md:pt-[max(1rem,env(safe-area-inset-top))] max-md:pb-0" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={box}
        role="dialog"
        aria-modal
        aria-label={title}
        className="pop sheet scroll-thin max-h-full w-full max-w-sm overflow-y-auto overscroll-contain rounded-3xl bg-panel p-6 shadow-2xl max-md:max-w-none max-md:rounded-b-none max-md:px-5 max-md:pt-0 max-md:pb-[max(1.25rem,var(--safe-bottom))] dark:ring-1 dark:ring-white/10"
      >
        <div
          className="max-md:sticky max-md:top-0 max-md:z-10 max-md:-mx-5 max-md:touch-none max-md:bg-panel max-md:px-5 max-md:pb-1"
          onPointerDown={(e) => {
            if (e.pointerType !== 'touch' || !matchMedia('(max-width: 767px)').matches) return
            e.currentTarget.setPointerCapture(e.pointerId)
            pull.current = { y: e.clientY, t: e.timeStamp }
            box.current!.style.transition = 'none'
          }}
          onPointerMove={(e) => pull.current && (box.current!.style.transform = `translateY(${Math.max(0, e.clientY - pull.current.y)}px)`)}
          onPointerUp={drop}
          onPointerCancel={(e) => drop(e, true)}
        >
          <span className="mx-auto mb-3 block h-1 w-9 translate-y-2 rounded-full bg-muted/35 md:hidden" />
          <h2 className="text-lg font-semibold">{title}</h2>
        </div>
        {children && <div className="mt-2 text-[15px] text-muted">{children}</div>}
        <div className="mt-6 flex justify-end gap-2 max-md:flex-wrap max-md:[&>*]:flex-1 max-md:[&>*]:whitespace-nowrap">{actions}</div>
      </div>
    </div>
  )
}

// ---------- drawer ----------
/** Side panel with enter and exit animations. `close()` from the render prop animates out first. */
export function Drawer({ title, onClose, children, side = 'left', actions }: { title: string; onClose: () => void; children: ReactNode | ((close: () => void) => ReactNode); side?: 'left' | 'right'; actions?: ReactNode }) {
  const [leaving, setLeaving] = useState(false)
  const box = useRef<HTMLElement>(null)
  useFocusTrap(box, false)
  const close = () => {
    if (leaving) return
    setLeaving(true)
    setTimeout(onClose, 190)
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('[role=menu],[role=dialog]') && [...document.querySelectorAll('[data-drawer]')].at(-1) === box.current && (e.stopImmediatePropagation(), close())
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })
  useSwipeBack(box, true, onClose)
  const anim = side === 'left' ? (leaving ? 'slide-out' : 'slide-in') : leaving ? 'slide-out-right' : 'slide-in-right'
  return (
    <section
      ref={box}
      data-drawer
      className={`${anim} ${side === 'left' ? 'absolute inset-0' : 'fixed inset-0 bottom-[var(--keyboard-lift)] pt-[env(safe-area-inset-top)] md:static md:w-[360px] md:border-l md:border-line md:pt-0'} z-20 flex flex-col bg-panel max-md:shadow-[-8px_0_24px_rgba(0,0,0,.2)] max-md:outline max-md:outline-line`}
      aria-label={title}
    >
      <header className="flex h-16 shrink-0 items-center gap-2 px-3">
        <IconButton icon={side === 'left' ? 'back' : 'close'} label={tr('Close')} onClick={close} />
        <h2 className="flex-1 text-lg font-semibold">{title}</h2>
        {actions}
      </header>
      <div className="scroll-thin flex-1 overflow-y-auto overscroll-contain px-3 pb-[max(2rem,calc(var(--safe-bottom)+1rem))]">{typeof children === 'function' ? children(close) : children}</div>
    </section>
  )
}

export function Row({ icon, title, sub, onClick, right }: { icon: string; title: ReactNode; sub?: ReactNode; onClick?: () => void; right?: ReactNode }) {
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag onClick={onClick} className={`flex w-full items-center gap-4 rounded-xl px-3 py-3 text-left ${onClick ? 'transition hover:bg-hover' : ''}`}>
      <Icon name={icon} className="size-6 shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <div className="line-clamp-2 break-words">{title}</div>
        {sub && <div className="text-sm text-muted">{sub}</div>}
      </div>
      {right}
    </Tag>
  )
}

export const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="mt-6">
    <h3 className="mb-1 px-3 text-sm font-semibold text-lamp">{title}</h3>
    {children}
  </section>
)

/**
 * Pinch, pan and double-tap zoom for a photo, a video or a shared screen (wheel and double-click on
 * desktop). At normal size, a swipe left/right or down is reported instead (next photo, close). A
 * single tap is reported after a short wait, so it can't be the first half of a double tap.
 */
export function Zoomable({ children, onTap, onSwipe, reset, className = '' }: { children: ReactNode; onTap?: () => void; onSwipe?: (dir: 'left' | 'right' | 'down') => void; reset?: unknown; className?: string }) {
  const box = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const z = useRef({ s: 1, x: 0, y: 0 })
  const g = useRef<{ pts: Map<number, { x: number; y: number }>; start?: { s: number; x: number; y: number; d: number; mx: number; my: number; px: number; py: number; t: number }; moved: boolean; lastTap: { t: number; x: number; y: number }; tapTimer: number }>({ pts: new Map(), moved: false, lastTap: { t: 0, x: 0, y: 0 }, tapTimer: 0 })
  const apply = (animate = false) => {
    const el = inner.current
    if (!el) return
    el.style.transition = animate ? 'transform 0.22s cubic-bezier(0.2, 0.9, 0.3, 1)' : 'none'
    el.style.transform = `translate(${z.current.x}px, ${z.current.y}px) scale(${z.current.s})`
  }
  // Keep the zoomed content covering the frame (no panning off into empty space).
  const clamp = (s: number, x: number, y: number) => {
    const r = box.current!.getBoundingClientRect()
    const mx = ((s - 1) * r.width) / 2
    const my = ((s - 1) * r.height) / 2
    return { s, x: Math.max(-mx, Math.min(mx, x)), y: Math.max(-my, Math.min(my, y)) }
  }
  const zoomAt = (s: number, cx: number, cy: number, animate = true) => {
    const r = box.current!.getBoundingClientRect()
    const ns = Math.max(1, Math.min(6, s))
    // Keep the point under the finger/cursor where it is.
    const px = (cx - r.left - r.width / 2 - z.current.x) / z.current.s
    const py = (cy - r.top - r.height / 2 - z.current.y) / z.current.s
    z.current = clamp(ns, cx - r.left - r.width / 2 - px * ns, cy - r.top - r.height / 2 - py * ns)
    apply(animate)
  }
  useEffect(() => {
    z.current = { s: 1, x: 0, y: 0 }
    apply()
  }, [reset])
  useEffect(() => () => clearTimeout(g.current.tapTimer), [])
  // React's wheel listener is passive, so it can't stop the page from scrolling: attach our own.
  useEffect(() => {
    const el = box.current!
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      zoomAt(z.current.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX, e.clientY, false)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [])

  const begin = () => {
    const pts = [...g.current.pts.values()]
    const [a, b = a] = pts
    g.current.start = { ...z.current, d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, px: a.x, py: a.y, t: Date.now() }
  }
  return (
    <div
      ref={box}
      className={`touch-none overflow-hidden select-none ${className}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.currentTarget.setPointerCapture(e.pointerId)
        g.current.pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
        if (g.current.pts.size === 1) g.current.moved = false
        begin()
      }}
      onPointerMove={(e) => {
        const st = g.current.start
        if (!g.current.pts.has(e.pointerId) || !st) return
        g.current.pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
        const pts = [...g.current.pts.values()]
        if (pts.length >= 2) {
          g.current.moved = true
          const [a, b] = pts
          const r = box.current!.getBoundingClientRect()
          const s = Math.max(1, Math.min(6, (st.s * Math.hypot(a.x - b.x, a.y - b.y)) / st.d))
          const mx = (a.x + b.x) / 2 - r.left - r.width / 2
          const my = (a.y + b.y) / 2 - r.top - r.height / 2
          const px = (st.mx - r.left - r.width / 2 - st.x) / st.s
          const py = (st.my - r.top - r.height / 2 - st.y) / st.s
          z.current = clamp(s, mx - px * s, my - py * s)
          return apply()
        }
        const dx = e.clientX - st.px
        const dy = e.clientY - st.py
        if (Math.abs(dx) > 8 || Math.abs(dy) > 8) g.current.moved = true
        if (!g.current.moved) return
        if (st.s > 1) z.current = clamp(st.s, st.x + dx, st.y + dy)
        // At normal size the content follows a swipe, then springs back or is swiped away.
        else z.current = { s: 1, x: onSwipe && Math.abs(dx) > Math.abs(dy) ? dx : 0, y: onSwipe && dy > Math.abs(dx) ? dy : 0 }
        apply()
      }}
      onPointerUp={(e) => {
        const st = g.current.start
        g.current.pts.delete(e.pointerId)
        if (g.current.pts.size) return begin() // one finger lifted mid-pinch: keep panning with the other
        if (!st) return
        const dx = e.clientX - st.px
        const dy = e.clientY - st.py
        if (!g.current.moved) {
          // A tap. Two in a row: zoom in there, or back out.
          const now = Date.now()
          const last = g.current.lastTap
          clearTimeout(g.current.tapTimer)
          if (now - last.t < 300 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 40) {
            g.current.lastTap = { t: 0, x: 0, y: 0 }
            if (z.current.s > 1) (z.current = { s: 1, x: 0, y: 0 }), apply(true)
            else zoomAt(2.5, e.clientX, e.clientY)
          } else {
            g.current.lastTap = { t: now, x: e.clientX, y: e.clientY }
            g.current.tapTimer = window.setTimeout(() => onTap?.(), 300)
          }
          return
        }
        if (z.current.s === 1 && onSwipe) {
          const fast = Date.now() - st.t < 300
          const dir = Math.abs(dx) > Math.abs(dy) ? (Math.abs(dx) > (fast ? 40 : 100) ? (dx < 0 ? 'left' : 'right') : null) : dy > (fast ? 50 : 140) ? 'down' : null
          z.current = { s: 1, x: 0, y: 0 }
          apply(true)
          if (dir) onSwipe(dir)
        }
      }}
      onPointerCancel={(e) => {
        g.current.pts.delete(e.pointerId)
        if (z.current.s <= 1) (z.current = { s: 1, x: 0, y: 0 }), apply(true)
      }}
    >
      <div ref={inner} className="size-full will-change-transform">
        {children}
      </div>
    </div>
  )
}
