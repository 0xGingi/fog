import { chosenLang, LANGUAGES, setLang, tr, trn, type Lang } from './i18n'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as fog from './fog'
import { chatAvatar, chatTitle, isMuted, msgStatus, personName, SAVED, shortId, timerLabel, TIMERS, useFog, type Chat, type Msg } from './fog'
import { ChatPane, ForwardDialog } from './chat'
import { CallScreen } from './callscreen'
import { renderSVG } from 'uqr'
import { dayLabel, fmtTime, Rich, snippet, sysText, Ticks } from './bubble'
import { avatarFrom, DEFAULT_SERVER, download, fmtSize, SERVER, useLocalUrl } from './media'
import * as db from './db'
import { BotDialogs } from './botui'
import { LinkCheck } from './markdown'
import { Avatar, BotBadge, Button, copy, Dialog, Drawer, Icon, IconButton, InboxProgress, Menu, MenuItem, Row, Section, Spinner, Toaster, Toggle, usePressMenu, type MenuAt } from './ui'
function fmtListTime(ts: number) {
  const d = new Date(ts)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return fmtTime(ts)
  if (now.getTime() - ts < 6 * 864e5) return d.toLocaleDateString([], { weekday: 'short' })
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' })
}

// ---------- app ----------
export function App() {
  const phase = useFog((s) => s.phase)
  return (
    <>
      {phase === 'loading' ? (
        <div className="fogbank h-full" />
      ) : phase === 'locked' ? (
        <Locked />
      ) : phase === 'unlock' ? (
        <LockScreen />
      ) : phase === 'terms' ? (
        <HostedTerms />
      ) : phase === 'delete' || phase === 'deleted' ? (
        <DeleteOnline done={phase === 'deleted'} />
      ) : phase === 'welcome' ? (
        <Onboarding />
      ) : phase === 'username' ? (
        <UsernameStep />
      ) : (
        <Main />
      )}
      {phase === 'app' && <CallScreen />}
      {phase === 'app' && <BotDialogs />}
      <LinkCheck />
      <Toaster />
    </>
  )
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="fogbank flex min-h-full items-center justify-center p-4">
      <div className="fade-in w-full max-w-md rounded-3xl bg-panel p-8 shadow-[0_30px_80px_-30px_rgba(20,30,40,0.35)]">{children}</div>
    </div>
  )
}

function PolicyLink({ path, children }: { path: string; children: ReactNode }) {
  const url = new URL(path, SERVER).href
  return <a className="underline" href={url} target="_blank" rel="noopener noreferrer" onClick={(e) => fog.externalClick(e, url)}>{children}</a>
}

function HostedTerms() {
  const [adult, setAdult] = useState(false)
  return (
    <Centered>
      <h1 className="text-2xl font-bold">{tr('Use Fog on getfog.org')}</h1>
      <p className="mt-3">{tr('Read the')}{' '}<PolicyLink path="/terms/">{tr('Terms of Use')}</PolicyLink>{' '}{tr('before continuing. The')}{' '}<PolicyLink path="/privacy/">{tr('Privacy Policy')}</PolicyLink>{' '}{tr('explains how Fog handles your data.')}</p>
      <label className="my-5 flex items-center gap-3"><input type="checkbox" checked={adult} onChange={(e) => setAdult(e.target.checked)} />{' '}{tr('I am 18 or older.')}</label>
      <Button disabled={!adult} onClick={() => fog.acceptTerms().catch(() => fog.toast(tr("Couldn't save your acceptance on this device. Try again.")))}>{tr('Agree to the Terms and continue')}</Button>
      <button className="mt-5 block text-sm underline" onClick={fog.openAccountDeletion}>{tr('Delete an existing account')}</button>
      <ServerChoice className="mt-3" />
    </Centered>
  )
}

/** Native apps, before signing up: which Fog server to use. (On the web it's the one the page came from.) */
function ServerChoice({ className = '' }: { className?: string }) {
  const [fresh, setFresh] = useState(false)
  const [open, setOpen] = useState(false)
  const [address, setAddress] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  useEffect(() => void db.kv('account').then((a) => setFresh(!a)), [])
  if (!fog.isDesktop || !fresh) return null
  const save = (to: string) => (setBusy(true), setErr(''), fog.useServer(to).catch((e) => (setErr(e.message), setBusy(false))))
  const other = DEFAULT_SERVER && new URL(DEFAULT_SERVER).origin !== SERVER.origin
  return (
    <>
      <button className={`block text-sm underline ${className}`} onClick={() => setOpen(true)}>
        {tr('Server: {host}', { host: SERVER.host })}
      </button>
      {open && (
        <Dialog
          title={tr('Fog server')}
          onClose={() => setOpen(false)}
          actions={
            <>
              <Button kind="ghost" onClick={() => setOpen(false)}>
                {tr('Cancel')}
              </Button>
              <Button disabled={busy || !address.trim()} onClick={() => save(address.trim())}>
                {busy ? tr('Checking…') : tr('Use this server')}
              </Button>
            </>
          }
        >
          <p>{tr('Use a server that you or someone you trust runs. You can only message people on the same server.')}</p>
          <input
            aria-label={tr('Server address')}
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && address.trim() && !busy && save(address.trim())}
            placeholder="fog.example.com"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            inputMode="url"
            className="mt-4 w-full rounded-xl bg-raised px-4 py-3 text-base text-ink outline-none"
          />
          {err && (
            <p role="alert" className="mt-3 text-sm text-danger">
              {err}
            </p>
          )}
          {/Android|iPhone|iPad/i.test(navigator.userAgent) && <p className="mt-3 text-sm">{tr('Notifications while Fog is closed only work with getfog.org in this app.')}</p>}
          {other && (
            <button className="mt-3 block text-sm underline" disabled={busy} onClick={() => save(DEFAULT_SERVER!)}>
              {tr('Go back to {host}', { host: new URL(DEFAULT_SERVER!).host })}
            </button>
          )}
        </Dialog>
      )}
    </>
  )
}

function DeleteOnline({ done }: { done: boolean }) {
  const me = useFog((s) => s.me)
  const [phrase, setPhrase] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const localDeletionFailed = useFog((s) => s.localDeletionFailed)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const words = phrase.trim().toLowerCase().replace(/\s+/g, ' ')
  const submit = async () => {
    setBusy(true)
    setError('')
    try { await fog.deleteFromBrowser(words) }
    catch (e) { setError((e as Error).message) }
    finally { setPhrase(''); setBusy(false) }
  }
  return (
    <Centered>
      <h1 className="text-2xl font-bold">{done ? tr('Account deleted') : tr('Delete your Fog account')}</h1>
      {done ? <p className="mt-3">{tr('The server confirmed deletion.')}{' '}{localDeletionFailed ? tr('Local data could not be erased. Clear Fog’s data in your browser or device settings.') : tr('You can close this page.')}</p> : <>
        {me && <p className="mt-3 break-all">{tr('Account on this device:')}{' '}{me.username ? '@' + me.username : me.id}</p>}
        {!me?.main && <label className="mt-5 block">{tr('Your recovery phrase')}
          <input type="password" autoComplete="off" autoCapitalize="none" spellCheck={false} value={phrase} onChange={(e) => setPhrase(e.target.value)} className="mt-2 w-full rounded-lg border border-line bg-raised p-3" />
          <span className="mt-2 block text-sm text-muted">{tr('Fog uses your words on this device to prove account ownership. Never send them to support.')}</span>
        </label>}
        <p className="mt-4">{tr('Deletion removes your account, username and backups from {host}. Delivered messages can remain with recipients.', { host: SERVER.host })}{' '}<PolicyLink path="/delete/">{tr('See what is kept.')}</PolicyLink></p>
        <label className="my-5 flex items-start gap-3"><input className="mt-1" type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />{' '}{tr('I understand that deleting this account is permanent.')}</label>
        <Button kind="danger" disabled={busy || !confirmed || (!me?.main && !fog.validPhrase(words))} onClick={submit}>{busy ? tr('Deleting…') : tr('Permanently delete account')}</Button>
        {error && <p className="mt-3 text-danger" role="alert">{error}</p>}
        <button className="mt-5 block text-sm underline" disabled={busy} onClick={() => { const url = new URL(location.href); url.searchParams.delete('delete'); location.replace(url.href) }}>{tr('Cancel')}</button>
      </>}
    </Centered>
  )
}

function Locked() {
  return (
    <Centered>
      <h1 className="text-2xl font-bold">{tr('Fog is open in another tab')}</h1>
      <p className="mt-2 text-muted">{tr('Only one tab can hold your keys at a time. Close the other tab and Fog continues here.')}</p>
    </Centered>
  )
}

const BIO_NAME: Record<string, string> = { face: 'Face ID', touch: 'Touch ID', optic: 'Optic ID', biometric: tr('fingerprint') }
const waitLabel = (ms: number) => (ms < 60_000 ? `${Math.ceil(ms / 1000)} s` : `${Math.ceil(ms / 60_000)} min`)

function LockScreen() {
  const [code, setCode] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [passkey, setPasskey] = useState(false)
  /** Biometrics that unlock Fog here ('face', 'touch'...), or '' */
  const [bio, setBio] = useState('')
  const [pin, setPin] = useState(0)
  const [wait, setWait] = useState(0)
  const [forgot, setForgot] = useState(false)
  const word = pin ? tr('PIN') : tr('passcode')
  const done = () => fog.unlocked()
  const tryBio = async (kind: string, word: string) => {
    setErr(null)
    try {
      await db.unlockWithBiometric()
      done()
    } catch (e) {
      if (e === 'invalidated') {
        setBio('')
        setErr(tr('{bio} changed on this phone. Use your {word}, then turn it back on in Settings.', { bio: BIO_NAME[kind], word }))
      } else if (e !== 'cancelled') setErr(tr("{bio} didn't work. Use your {word}.", { bio: BIO_NAME[kind], word }))
    }
  }
  useEffect(() => {
    void (async () => {
      const [pk, len, ms, bioOn, kind] = await Promise.all([db.passkeyEnabled(), db.lockPin(), db.lockDelay(), db.biometricEnabled(), db.biometry()])
      setPasskey(pk)
      setPin(len)
      setWait(ms)
      if (bioOn && kind) {
        setBio(kind)
        // Ask right away, like the phone's own lock screen.
        void tryBio(kind, len ? tr('PIN') : tr('passcode'))
      }
    })()
  }, [])
  useEffect(() => {
    if (wait <= 0) return
    const t = setTimeout(() => setWait((w) => Math.max(0, w - 1000)), 1000)
    return () => clearTimeout(t)
  }, [wait])
  const submit = async (value: string) => {
    setBusy(true)
    setErr(null)
    try {
      await db.unlockWithPasscode(value)
      done()
    } catch {
      setErr(tr('Wrong {word}. Try again.', { word }))
      setCode('')
      setBusy(false)
      setWait(await db.lockDelay())
    }
  }
  const blocked = busy || wait > 0
  return (
    <Centered>
      <div className="flex flex-col items-center text-center">
        <span className="grid size-16 place-items-center rounded-2xl bg-lamp text-lamp-ink">
          <Icon name="lockOn" className="size-8" />
        </span>
        <h1 className="mt-4 text-2xl font-bold">{tr('Fog is locked')}</h1>
        <p className="mt-1 text-muted">{tr('Your messages are encrypted on this device.')}</p>
      </div>
      <form onSubmit={(e) => (e.preventDefault(), void submit(code))} className="mt-6">
        <input
          type="password"
          inputMode={pin ? 'numeric' : undefined}
          value={code}
          disabled={blocked}
          onChange={(e) => {
            const v = pin ? e.target.value.replace(/\D/g, '') : e.target.value
            setCode(v)
            // A PIN unlocks as soon as it's all typed.
            if (pin && v.length === pin) void submit(v)
          }}
          autoFocus
          autoComplete="current-password"
          placeholder={pin ? tr('PIN') : tr('Passcode')}
          aria-label={pin ? tr('PIN') : tr('Passcode')}
          aria-invalid={!!err}
          className={`h-14 w-full rounded-2xl border bg-raised px-4 text-center text-lg tracking-widest outline-none focus:border-lamp disabled:opacity-60 ${err ? 'border-danger' : 'border-line'}`}
        />
        <p role="alert" className="mt-1 min-h-5 text-center text-sm text-danger">
          {wait > 0 ? tr('Too many tries. Try again in {time}.', { time: waitLabel(wait) }) : err}
        </p>
        {!pin && (
          <Button className="mt-2 w-full" disabled={!code || blocked}>
            {busy ? <Spinner /> : tr('Unlock')}
          </Button>
        )}
      </form>
      {bio && (
        <Button kind="soft" className="mt-2 w-full" onClick={() => tryBio(bio, word)}>
          <span className="flex items-center justify-center gap-2">
            <Icon name="shield" className="size-5" />{' '}{tr('Unlock with {bio}', { bio: BIO_NAME[bio] })}
          </span>
        </Button>
      )}
      {passkey && (
        <Button
          kind="soft"
          className="mt-2 w-full"
          onClick={async () => {
            try {
              await db.unlockWithPasskey()
              done()
            } catch {
              setErr(tr("Passkey didn't work. Use your {word} instead.", { word }))
            }
          }}
        >
          <span className="flex items-center justify-center gap-2">
            <Icon name="key" className="size-5" />{' '}{tr('Unlock with passkey')}
          </span>
        </Button>
      )}
      <button onClick={() => setForgot(true)} className="mt-4 w-full text-sm text-muted hover:text-ink">
        {tr('Forgot your {word}?', { word })}
      </button>
      {forgot && (
        <Dialog
          title={tr('Reset Fog on this device?')}
          onClose={() => setForgot(false)}
          actions={
            <>
              <Button kind="ghost" onClick={() => setForgot(false)}>
                {tr('Cancel')}
              </Button>
              <Button kind="danger" onClick={fog.logout}>
                {tr('Erase and start over')}
              </Button>
            </>
          }
        >
          {tr("Without the {word}, the data on this device can't be decrypted. You can erase it and restore your account with your 24-word recovery phrase. Messages stored only on this device will be lost.", { word })}
        </Dialog>
      )}
    </Centered>
  )
}

/** App lock settings: PIN or passcode, Face ID / fingerprint (phones), passkey (browsers), auto-lock. */
function AppLockDialog({ onClose }: { onClose: () => void }) {
  const settings = useFog((s) => s.settings)
  const [on, setOn] = useState<boolean | null>(null)
  const [hasPasskey, setHasPasskey] = useState(false)
  const [hasBio, setHasBio] = useState(false)
  /** Biometrics this phone has ('face', 'touch'...), or '' */
  const [bioKind, setBioKind] = useState('')
  /** PINs are offered only on phones, where they're bound to the device. */
  const [canPin, setCanPin] = useState(false)
  const [usePin, setUsePin] = useState(false)
  const [step, setStep] = useState<'main' | 'set' | 'autolock'>('main')
  const [a, setA] = useState('')
  const [b, setB] = useState('')
  const [busy, setBusy] = useState(false)
  const refresh = () =>
    Promise.all([db.lockEnabled(), db.passkeyEnabled(), db.biometricEnabled(), db.biometry()]).then(([l, p, bi, k]) => (setOn(l), setHasPasskey(p), setHasBio(bi), setBioKind(k)))
  useEffect(() => {
    void refresh()
    void db.pinSupported().then((ok) => (setCanPin(ok), setUsePin(ok)))
  }, [])
  const bits = db.passcodeBits(a)
  const word = usePin ? tr('PIN') : tr('passcode')
  const ok = (usePin ? db.pinOk(a) : a.length >= 8 && bits >= db.MIN_PASSCODE_BITS) && a === b
  const field = 'mt-2 h-12 w-full rounded-xl border border-line bg-raised px-4 text-base text-ink outline-none focus:border-lamp'
  const typed = (v: string) => (usePin ? v.replace(/\D/g, '') : v)
  if (on === null) return null
  if (step === 'autolock')
    return (
      <Choice
        title={tr('Auto-lock')}
        options={[
          [1, tr('After 1 minute')],
          [5, tr('After 5 minutes')],
          [60, tr('After 1 hour')],
          [0, tr('Never (only when I lock it)')],
        ]}
        value={settings.autoLock}
        onPick={(v) => fog.updateSettings({ autoLock: v })}
        onClose={() => setStep('main')}
      />
    )
  if (step === 'set' || !on)
    return (
      <Dialog
        title={on ? tr('Change {word}', { word }) : tr('Turn on app lock')}
        onClose={onClose}
        actions={
          <>
            <Button kind="ghost" onClick={onClose}>
              {tr('Cancel')}
            </Button>
            <Button
              disabled={!ok || busy}
              onClick={async () => {
                setBusy(true)
                if (on) await db.changePasscode(a, usePin)
                else await db.enableLock(a, usePin)
                fog.toast(on ? tr('{word} changed', { word: usePin ? tr('PIN') : tr('Passcode') }) : tr('App lock is on'))
                setBusy(false)
                setA('')
                setB('')
                setStep('main')
                refresh()
              }}
            >
              {busy ? <Spinner /> : on ? tr('Change') : tr('Turn on')}
            </Button>
          </>
        }
      >
        <p>{tr("Everything Fog stores on this device gets encrypted with your {word}. If you forget it, you'll need your recovery phrase.", { word })}</p>
        {canPin && (
          <button className="mt-2 text-sm text-lamp underline" onClick={() => (setUsePin(!usePin), setA(''), setB(''))}>
            {usePin ? tr('Use a passcode with letters instead') : tr('Use a number PIN instead')}
          </button>
        )}
        <input
          key={word}
          type="password"
          inputMode={usePin ? 'numeric' : undefined}
          autoFocus
          autoComplete="new-password"
          value={a}
          onChange={(e) => setA(typed(e.target.value))}
          placeholder={usePin ? tr('New PIN (6+ digits)') : tr('New passcode (8+ characters)')}
          aria-label={tr('New {word}', { word })}
          className={`${field} mt-4`}
        />
        {a && usePin && !db.pinOk(a) && <p className="mt-1 text-sm text-danger">{a.length < 6 ? tr('Use at least 6 digits.') : tr('Too easy to guess. Avoid repeats and runs like 123456.')}</p>}
        {a && !usePin && (
          <div className="mt-2" aria-live="polite">
            <div className="flex h-1.5 gap-1">
              {[0, 1, 2].map((i) => (
                <span key={i} className={`flex-1 rounded-full ${bits >= [20, db.MIN_PASSCODE_BITS, 60][i] ? (bits >= 60 ? 'bg-emerald-500' : bits >= db.MIN_PASSCODE_BITS ? 'bg-lamp' : 'bg-danger') : 'bg-line'}`} />
              ))}
            </div>
            <p className={`mt-1 text-sm ${bits >= db.MIN_PASSCODE_BITS && a.length >= 8 ? 'text-muted' : 'text-danger'}`}>
              {a.length < 8 ? tr('Use at least 8 characters.') : bits < db.MIN_PASSCODE_BITS ? tr('Too easy to guess. Add length or mix in letters and symbols.') : bits < 60 ? tr('Good.') : tr('Strong.')}
            </p>
          </div>
        )}
        <input type="password" inputMode={usePin ? 'numeric' : undefined} autoComplete="new-password" value={b} onChange={(e) => setB(typed(e.target.value))} placeholder={tr('Repeat {word}', { word })} aria-label={tr('Repeat {word}', { word })} className={field} />
        {b && a !== b && <p className="mt-1 text-sm text-danger">{usePin ? tr("PINs don't match.") : tr("Passcodes don't match.")}</p>}
      </Dialog>
    )
  return (
    <Dialog title={tr('App lock')} onClose={onClose} actions={<Button onClick={onClose}>{tr('Done')}</Button>}>
      <div className="-mx-3 mt-1 text-ink">
        <Row icon="timer" title={tr('Auto-lock')} sub={settings.autoLock ? settings.autoLock === 60 ? tr('After 1 hour without activity') : trn(settings.autoLock, 'After 1 minute without activity', 'After {n} minutes without activity') : tr('Never')} onClick={() => setStep('autolock')} />
        {bioKind && (
          <Row
            icon="shield"
            title={hasBio ? tr('{bio} unlock is on', { bio: BIO_NAME[bioKind] }) : tr('Unlock with {bio}', { bio: BIO_NAME[bioKind] })}
            sub={hasBio ? tr('Tap to turn off') : bioKind === 'biometric' ? tr('Fingerprint or face unlock on this phone') : tr('Instead of typing your PIN or passcode')}
            onClick={async () => {
              try {
                if (hasBio) await db.removeBiometric()
                else await db.addBiometric()
                fog.toast(hasBio ? tr('{bio} unlock is off', { bio: BIO_NAME[bioKind] }) : tr('{bio} unlock is on', { bio: BIO_NAME[bioKind] }))
                refresh()
              } catch (e) {
                if (e !== 'cancelled') fog.toast(tr("Couldn't turn on {bio} unlock", { bio: BIO_NAME[bioKind] }))
              }
            }}
          />
        )}
        {db.passkeySupported() && (
          <Row
            icon="key"
            title={hasPasskey ? tr('Passkey unlock is on') : tr('Unlock with a passkey')}
            sub={hasPasskey ? tr('Tap to remove') : tr('Touch ID, Face ID, Windows Hello or a security key')}
            onClick={async () => {
              try {
                if (hasPasskey) await db.removePasskey()
                else await db.addPasskey()
                fog.toast(hasPasskey ? tr('Passkey removed') : tr('Passkey added'))
                refresh()
              } catch {
                fog.toast(tr("This browser or device can't use a passkey for app lock"))
              }
            }}
          />
        )}
        <Row icon="pencil" title={canPin ? tr('Change PIN or passcode') : tr('Change passcode')} onClick={() => setStep('set')} />
        <Row icon="lockOn" title={tr('Lock now')} onClick={fog.lockNow} />
        <Row
          icon="close"
          title={<span className="text-danger">{tr('Turn off app lock')}</span>}
          onClick={async () => {
            await db.disableLock()
            fog.toast(tr('App lock is off'))
            onClose()
          }}
        />
      </div>
    </Dialog>
  )
}

function Onboarding() {
  const [step, setStep] = useState<'welcome' | 'create' | 'restore' | 'link'>('welcome')
  const [unlinked] = useState(() => fog.wasUnlinked())
  if (step === 'create') return <CreateStep onBack={() => setStep('welcome')} />
  if (step === 'restore') return <RestoreStep onBack={() => setStep('welcome')} />
  if (step === 'link') return <LinkStep onBack={() => setStep('welcome')} />
  return (
    <div className="fogbank flex min-h-full flex-col items-center justify-center px-6 text-center">
      <h1 className="wordmark text-[clamp(96px,22vw,180px)] leading-none font-[850] tracking-[-0.06em]">fog</h1>
      <p className="mt-8 max-w-sm text-lg text-muted">{tr('Private messaging with no phone number, email or password. Your account is a key that only you hold.')}</p>
      {unlinked && (
        <p role="status" className="mt-6 max-w-sm rounded-2xl bg-raised px-4 py-3 text-sm">
          {tr('This device was unlinked from your account, and everything Fog stored on it was erased.')}
        </p>
      )}
      <div className="mt-10 flex w-full max-w-xs flex-col gap-2">
        <Button onClick={() => setStep('create')}>{tr('Create account')}</Button>
        <Button kind="ghost" onClick={() => setStep('link')}>
          {tr('Link to an existing account')}
        </Button>
        <Button kind="ghost" onClick={() => setStep('restore')}>
          {tr('I have a recovery phrase')}
        </Button>
      </div>
      <p className="mt-10 flex items-center gap-1.5 text-sm text-muted">
        <Icon name="lock" className="size-4" />{' '}{tr('End-to-end encrypted with the Signal protocol')}
      </p>
      <ServerChoice className="mt-3 text-muted" />
      <style>{`.wordmark{animation:clear 1.6s cubic-bezier(.2,.7,.2,1) both}@keyframes clear{from{filter:blur(18px);opacity:.15;letter-spacing:.05em}}`}</style>
    </div>
  )
}

function Back({ onClick }: { onClick: () => void }) {
  return (
    <button onClick={onClick} className="-ml-2 mb-4 flex items-center text-sm text-muted hover:text-ink">
      <Icon name="back" className="size-5" />{' '}{tr('Back')}
    </button>
  )
}

function CreateStep({ onBack }: { onBack: () => void }) {
  const phrase = useMemo(() => fog.newPhrase(), [])
  const [shown, setShown] = useState(false)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  return (
    <Centered>
      <Back onClick={onBack} />
      <h1 className="text-2xl font-bold">{tr('Your recovery phrase')}</h1>
      <p className="mt-2 text-muted">{tr('These 24 words are your account. Anyone who has them can read your messages. If you lose them, nobody can recover your account.')}</p>
      <div className="relative mt-6">
        <ol className={`grid grid-cols-2 gap-x-4 gap-y-2 rounded-2xl bg-raised p-4 sm:grid-cols-3 ${shown ? '' : 'fogged'}`}>
          {phrase.split(' ').map((w, i) => (
            <li key={i} className="flex gap-2 text-[15px]">
              <span className="w-5 text-right text-muted tabular-nums">{i + 1}</span>
              <span className="font-medium">{w}</span>
            </li>
          ))}
        </ol>
        {!shown && (
          <button onClick={() => setShown(true)} className="absolute inset-0 grid place-items-center rounded-2xl font-semibold">
            <span className="flex items-center gap-2 rounded-full bg-panel px-4 py-2 shadow">
              <Icon name="eye" className="size-5" />{' '}{tr('Show words')}
            </span>
          </button>
        )}
      </div>
      {shown && (
        <button onClick={() => copy(phrase, tr('Recovery phrase copied'))} className="mt-2 flex items-center gap-1.5 text-sm text-muted hover:text-ink">
          <Icon name="copy" className="size-4" />{' '}{tr('Copy words')}
        </button>
      )}
      <label className="mt-6 flex cursor-pointer items-start gap-3">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} disabled={!shown} className="mt-0.5 size-5 accent-[var(--lamp)]" />
        <span>{tr("I've written these words down somewhere safe")}</span>
      </label>
      {err && (
        <p role="alert" className="mt-4 text-sm text-danger">
          {err}
        </p>
      )}
      <Button
        className="mt-6 w-full"
        disabled={!saved || busy}
        onClick={() => (setBusy(true), setErr(null), fog.createAccount(phrase).catch((e) => (setErr(e.message), setBusy(false))))}
      >
        {busy ? (
          <span className="flex items-center justify-center gap-2">
            <Spinner />{' '}{tr('Creating your keys')}
          </span>
        ) : (
          tr('Continue')
        )}
      </Button>
    </Centered>
  )
}

function PhraseInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const words = value.trim().split(/\s+/).filter(Boolean).length
  const invalid = words >= 24 && !fog.validPhrase(value.toLowerCase())
  return (
    <>
      <textarea
        aria-label={tr('Recovery phrase')}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={5}
        autoFocus
        spellCheck={false}
        autoCapitalize="none"
        autoComplete="off"
        placeholder={tr('word1 word2 word3 …')}
        className="mt-6 w-full resize-none rounded-2xl border border-line bg-raised p-4 text-base outline-none focus:border-lamp"
      />
      <p className={`mt-1 text-sm ${invalid ? 'text-danger' : 'text-muted'}`}>{invalid ? tr("That phrase isn't valid. Check each word's spelling.") : tr('{words} of 24 words', { words })}</p>
    </>
  )
}

function RestoreStep({ onBack }: { onBack: () => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const valid = fog.validPhrase(text.toLowerCase())
  return (
    <Centered>
      <Back onClick={onBack} />
      <h1 className="text-2xl font-bold">{tr('Restore your account')}</h1>
      <p className="mt-2 text-muted">
        {tr('Enter your 24-word recovery phrase. This becomes your main device, any linked devices are signed out, and your chats come back from your latest backup if backups were on. To add a device instead, use')}{' '}
        <span className="font-medium text-ink">{tr('Link to an existing account')}</span>.
      </p>
      <PhraseInput value={text} onChange={setText} />
      {err && (
        <p role="alert" className="mt-4 text-sm text-danger">
          {err}
        </p>
      )}
      <Button
        className="mt-6 w-full"
        disabled={!valid || busy}
        onClick={() => (setBusy(true), setErr(null), fog.createAccount(text.toLowerCase()).catch((e) => (setErr(e.message), setBusy(false))))}
      >
        {busy ? (
          <span className="flex items-center justify-center gap-2">
            <Spinner />{' '}{tr('Restoring')}
          </span>
        ) : (
          tr('Restore account')
        )}
      </Button>
    </Centered>
  )
}

/** New device: show a code for the main device to scan, then receive the account and chat history. */
function LinkStep({ onBack }: { onBack: () => void }) {
  const [code, setCode] = useState<string | null>(null)
  const [step, setStep] = useState<'waiting' | 'confirm' | 'approve' | 'linking' | 'history'>('waiting')
  const [check, setCheck] = useState<{ code: string; answer: (ok: boolean) => void } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const ctl = new AbortController()
    setErr(null)
    setCode(null)
    setStep('waiting')
    const confirm = (c: string) => new Promise<boolean>((answer) => (setCheck({ code: c, answer }), setStep('confirm')))
    fog
      .linkThisDevice(setCode, setStep, ctl.signal, confirm)
      .catch(
        (e) =>
          !ctl.signal.aborted &&
          setErr(
            (
              {
                expired: tr('This code expired.'),
                cancelled: tr('Linking cancelled. Nothing was copied to this device.'),
                old_main: tr('Update Fog on your main device, then try again. Nothing was copied to this device.'),
                old_server: tr('This Fog server needs updating before it can link devices.'),
              } as Record<string, string>
            )[e.message] ?? e.message,
          ),
      )
    return () => ctl.abort()
  }, [attempt])
  const qr = useMemo(() => code && `data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(code, { border: 2, blackColor: '#15202b', whiteColor: '#ffffff' }))}`, [code])
  if (step === 'confirm' && check && !err)
    return (
      <Centered>
        <h1 className="text-2xl font-bold">{tr('Check the code')}</h1>
        <p className="mt-2 text-muted">{tr("Your main device is showing a code. Make sure it's the same as this one before you continue.")}</p>
        <p className="mt-6 text-center font-mono text-4xl font-semibold tracking-wider tabular-nums">{check.code}</p>
        <Button className="mt-8 w-full" onClick={() => check.answer(true)}>
          {tr('It matches')}
        </Button>
        <Button kind="ghost" className="mt-2 w-full" onClick={() => check.answer(false)}>
          {tr("It doesn't match")}
        </Button>
      </Centered>
    )
  return (
    <Centered>
      <Back onClick={onBack} />
      <h1 className="text-2xl font-bold">{tr('Link to your account')}</h1>
      <p className="mt-2 text-muted">
        {tr('On your main device (the one with your recovery phrase), open')}{' '}<span className="font-medium text-ink">{tr('Settings → Devices → Link a device')}</span>{' '}{tr('and scan this code.')}
      </p>
      <div className="mx-auto mt-6 grid aspect-square w-full max-w-72 place-items-center rounded-3xl bg-white p-4 shadow-sm">
        {step === 'waiting' && qr && !err ? <img src={qr} alt={tr('Link code')} className="size-full" /> : err ? <Icon name="qr" className="size-16 text-[#9aa5b1]" /> : <Spinner />}
      </div>
      {step !== 'waiting' && !err && (
        <p role="status" className="mt-4 text-center font-medium">
          {step === 'approve' ? tr('Now confirm the code on your main device…') : step === 'linking' ? tr('Setting up this device…') : tr('Copying your chats…')}
        </p>
      )}
      {step === 'waiting' && code && !err && (
        <button onClick={() => copy(code, tr('Code copied. Paste it on your main device.'))} className="mt-4 flex items-center justify-center gap-1.5 text-sm text-muted hover:text-ink">
          <Icon name="copy" className="size-4" />{' '}{tr("Can't scan? Copy the code instead")}
        </button>
      )}
      {err && (
        <>
          <p role="alert" className="mt-4 text-center text-sm text-danger">
            {err}
          </p>
          <Button className="mt-4 w-full" onClick={() => setAttempt((n) => n + 1)}>
            {tr('Show a new code')}
          </Button>
        </>
      )}
      <p className="mt-6 text-center text-sm text-muted">{tr("Your chats are copied to this device end-to-end encrypted. The server can't read them.")}</p>
    </Centered>
  )
}

/** Username field with live availability. Shared by onboarding and settings. */
function useUsername(initial = '') {
  const [name, setName] = useState(initial)
  const [status, setStatus] = useState<'idle' | 'checking' | 'available' | 'taken' | 'invalid'>('idle')
  useEffect(() => {
    if (!name || name === initial) return setStatus('idle')
    setStatus('checking')
    const t = setTimeout(() => fog.checkUsername(name).then(setStatus), 350)
    return () => clearTimeout(t)
  }, [name, initial])
  const hint = {
    idle: tr('3 to 32 characters: lowercase letters, numbers and underscores.'),
    checking: tr('Checking…'),
    available: tr('@{name} is available', { name }),
    taken: tr('@{name} is taken', { name }),
    invalid: tr('Start with a letter. Use only lowercase letters, numbers and underscores.'),
  }[status]
  const field = (
    <>
      <div className="flex items-center rounded-2xl border border-line bg-raised px-4 focus-within:border-lamp">
        <span className="text-lg text-muted">@</span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s/g, ''))}
          autoFocus
          maxLength={32}
          spellCheck={false}
          autoCapitalize="none"
          className="h-14 w-full bg-transparent pl-1 text-lg text-ink outline-none"
          aria-describedby="uname-hint"
        />
      </div>
      <p id="uname-hint" className={`mt-1 text-sm ${status === 'available' ? 'text-emerald-600 dark:text-emerald-400' : status === 'taken' || status === 'invalid' ? 'text-danger' : 'text-muted'}`}>
        {hint}
      </p>
    </>
  )
  return { name, status, setStatus, field }
}

function UsernameStep() {
  const u = useUsername()
  const [busy, setBusy] = useState(false)
  return (
    <Centered>
      <h1 className="text-2xl font-bold">{tr('Choose a username')}</h1>
      <p className="mt-2 text-muted">{tr("People find you by your username. It's the only thing about you the server knows.")}</p>
      <form
        className="mt-6"
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          try {
            await fog.claimUsername(u.name)
          } catch {
            u.setStatus('taken')
            setBusy(false)
          }
        }}
      >
        {u.field}
        <Button className="mt-6 w-full" disabled={u.status !== 'available' || busy}>
          {busy ? <Spinner /> : tr('Continue')}
        </Button>
      </form>
      <button onClick={fog.skipUsername} className="mt-3 w-full text-sm text-muted hover:text-ink">
        {tr('Skip for now. People can still reach you by account ID.')}
      </button>
    </Centered>
  )
}

// ---------- main layout ----------
const lastTs = (c: Chat) => c.messages.at(-1)?.ts ?? 0
const sortedChats = (chats: Record<string, Chat>) => Object.values(chats).sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || lastTs(b) - lastTs(a))

/**
 * Phone back button / gesture (and the browser's Back on a phone): close whatever is on top (a menu,
 * dialog or panel), then the open chat, then leave. Works by keeping one history entry of our own
 * and putting it back after each step.
 */
function useBackButton() {
  useEffect(() => {
    if (!matchMedia('(max-width: 767px)').matches) return
    history.pushState({ fog: 1 }, '')
    const onPop = () => {
      if (document.querySelector('[role=menu],[role=dialog],[data-drawer]')) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        history.pushState({ fog: 1 }, '')
      } else if (fog.getState().active) {
        fog.openChat(null)
        history.pushState({ fog: 1 }, '')
      }
      // Nothing left to close: don't re-arm, so the next Back leaves the app as usual.
    }
    addEventListener('popstate', onPop)
    return () => removeEventListener('popstate', onPop)
  }, [])
}

/**
 * Phones: swipe right on a chat to go back to the chat list, the chat following the finger with the list
 * showing underneath (iOS has no Back gesture of its own in the app; Android's system Back also works,
 * through useBackButton). Starts anywhere in the chat, except in a text box or something that scrolls
 * sideways and isn't at its start, and only for a clearly sideways drag, so vertical scrolling is untouched.
 */
function useSwipeBack(main: React.RefObject<HTMLElement | null>, active: string | null, setPeek: (on: boolean) => void) {
  useEffect(() => {
    const el = main.current
    if (!el || !active || !matchMedia('(max-width: 767px)').matches) return
    // Sideways drags are ours, not the browser's (vertical scrolling stays native, and so does
    // sideways scrolling inside a code block or table, which is its own scroll container).
    el.style.touchAction = 'pan-y'
    let x0 = 0, y0 = 0, dx = 0, vx = 0, last = 0, edge = false
    let on: boolean | null = false // null: deciding, true: swiping
    const blocked = (t: EventTarget | null) => {
      for (let n = t as HTMLElement | null; n && n !== el; n = n.parentElement) {
        if (n.matches('input,textarea,select,[contenteditable=true],.touch-none')) return true
        if (n.scrollWidth > n.clientWidth + 1 && n.scrollLeft > 0 && getComputedStyle(n).overflowX !== 'visible') return true
      }
      return false
    }
    const start = (e: TouchEvent) => {
      const t = e.touches[0]
      const ok = e.touches.length === 1 && !document.querySelector('[role=menu],[role=dialog],[data-drawer]') && !blocked(e.target)
      on = ok ? null : false
      edge = t.clientX < 32
      x0 = t.clientX; y0 = t.clientY; dx = 0; vx = 0; last = e.timeStamp
    }
    const move = (e: TouchEvent) => {
      if (on === false) return
      const t = e.touches[0]
      const x = Math.max(0, t.clientX - x0)
      const dy = Math.abs(t.clientY - y0)
      if (on === null) {
        // From the very edge, claim the touch at once, before iOS can start scrolling the messages.
        if (edge && e.cancelable) e.preventDefault()
        if (x < 10 && dy < 10) return
        on = edge ? x > dy : x > dy * 1.5
        if (!on) return
        setPeek(true)
        el.style.transition = 'none'
      }
      if (e.cancelable) e.preventDefault()
      vx = (x - dx) / Math.max(1, e.timeStamp - last)
      dx = x; last = e.timeStamp
      el.style.transform = `translateX(${dx}px)`
    }
    const end = () => {
      if (!on) return void (on = false)
      on = false
      const back = dx > el.offsetWidth / 3 || (vx > 0.35 && dx > 40)
      el.style.transition = 'transform 180ms ease-out'
      el.style.transform = `translateX(${back ? el.offsetWidth : 0}px)`
      setTimeout(() => {
        el.style.transition = el.style.transform = ''
        if (back) fog.openChat(null)
        setPeek(false)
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
  }, [active])
}

function Main() {
  const active = useFog((s) => s.active)
  const lockPrompted = useFog((s) => s.settings.lockPrompted)
  const [protect, setProtect] = useState<'ask' | 'set' | null>(null)
  useBackButton()
  const mainEl = useRef<HTMLElement>(null)
  const [peek, setPeek] = useState(false)
  useSwipeBack(mainEl, active, setPeek)
  useEffect(() => {
    if (!lockPrompted) db.lockEnabled().then((on) => (on ? fog.updateSettings({ lockPrompted: true }) : setProtect('ask')))
  }, [])
  const joining = useFog((s) => s.joining)
  const shared = useFog((s) => s.shared)
  useEffect(() => {
    const take = () => void fog.takeShared()
    take()
    window.addEventListener('fog-share', take)
    return () => window.removeEventListener('fog-share', take)
  }, [])
  const [panel, setPanel] = useState<'none' | 'settings' | 'new' | 'group' | 'archived' | 'requests' | 'starred' | 'storage'>('none')
  const aside = useRef<HTMLElement>(null)
  const width = useFog((s) => s.settings.sidebar ?? 360)
  const collapsed = useFog((s) => !!s.settings.sidebarCollapsed)
  const [dragW, setDragW] = useState<number | null>(null)
  // Folded to a rail, except while a panel (settings, new chat...) needs the room. While dragging,
  // the preview is either the rail or a real chat list, never a full list squeezed in between.
  const rail = panel === 'none' && (dragW === null ? collapsed : dragW === RAIL)
  const [info, setInfo] = useState(false)
  const [deleteId, setDeleteId] = useState<string>()
  const deleting = useFog((s) => deleteId ? s.chats[deleteId] : undefined)
  const search = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = fog.getState()
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPanel('none')
        search.current?.focus()
      } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault()
        const list = sortedChats(s.chats)
        const i = list.findIndex((c) => c.id === s.active)
        const next = list[i + (e.key === 'ArrowDown' ? 1 : -1)] ?? list[e.key === 'ArrowDown' ? 0 : list.length - 1]
        if (next) fog.openChat(next.id)
      } else if (e.key === 'Escape' && !document.querySelector('[data-drawer],[role=menu],[role=dialog]')) {
        fog.openChat(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useEffect(() => setInfo(false), [active])
  return (
    <div className="relative flex h-full overflow-hidden bg-panel pt-[env(safe-area-inset-top)]">
      <aside
        ref={aside}
        style={{ '--sb': `${rail ? RAIL : (dragW ?? width)}px` } as React.CSSProperties}
        className={`relative flex w-full shrink-0 flex-col overflow-hidden border-line md:w-[var(--sb)] md:border-r ${dragW === null || dragW === RAIL || dragW === SB_MIN ? 'md:transition-[width] md:duration-150' : ''} ${active && !peek ? 'max-md:hidden' : ''}`}
      >
        <Sidebar
          compact={rail}
          searchRef={search}
          onMenu={() => setPanel('settings')}
          onNew={() => setPanel('new')}
          onArchived={() => setPanel('archived')}
          onRequests={() => setPanel('requests')}
          onSearch={() => (fog.updateSettings({ sidebarCollapsed: false }), setTimeout(() => search.current?.focus(), 220))}
        />
        <SidebarHandle aside={aside} width={width} collapsed={collapsed} onDrag={setDragW} />
        {panel === 'settings' && <Settings onClose={() => setPanel('none')} onOpen={setPanel} />}
        {panel === 'starred' && <Starred onClose={() => setPanel('none')} />}
        {panel === 'storage' && <Storage onClose={() => setPanel('none')} />}
        {panel === 'new' && <NewChat onClose={() => setPanel('none')} onGroup={() => setPanel('group')} />}
        {panel === 'group' && <NewGroup onClose={() => setPanel('none')} />}
        {panel === 'archived' && <Archived onClose={() => setPanel('none')} />}
        {panel === 'requests' && <Archived requests onClose={() => setPanel('none')} />}
      </aside>
      <main
        ref={mainEl}
        className={`min-w-0 flex-1 ${active ? '' : 'max-md:hidden'} ${peek ? 'absolute inset-x-0 top-[env(safe-area-inset-top)] bottom-0 z-10 bg-panel shadow-[-8px_0_24px_rgba(0,0,0,.25)]' : ''}`}
      >
        {active ? <ChatPane key={active} id={active} onInfo={() => setInfo((v) => !v)} onDelete={() => setDeleteId(active)} /> : <EmptyPane />}
      </main>
      {shared && (
        <ForwardDialog
          key={shared.id}
          title={tr('Send to…')}
          about={shared.files.length > 1 ? tr('{n} files', { n: shared.files.length }) : (shared.files[0]?.name ?? shared.text ?? '')}
          onClose={() => fog.dropShared()}
          onSend={(targets) => void fog.sendShared(targets)}
        />
      )}
      {deleting && <DeleteChatDialog chat={deleting} onClose={() => setDeleteId(undefined)} />}
      {active && info && <ChatInfo key={active} id={active} onClose={() => setInfo(false)} />}
      {joining && <JoinDialog key={joining.k} j={joining} />}
      {protect === 'ask' && (
        <Dialog
          title={tr('Protect Fog on this device')}
          onClose={() => (fog.updateSettings({ lockPrompted: true }), setProtect(null))}
          actions={
            <>
              <Button kind="ghost" onClick={() => (fog.updateSettings({ lockPrompted: true }), setProtect(null))}>
                {tr('Not now')}
              </Button>
              <Button onClick={() => (fog.updateSettings({ lockPrompted: true }), setProtect('set'))}>{tr('Set up app lock')}</Button>
            </>
          }
        >
          {tr("Your keys and messages are stored on this device. With app lock, they're encrypted so nobody with access to this device can read them. You can change this later in Settings.")}
        </Dialog>
      )}
      {protect === 'set' && <AppLockDialog onClose={() => setProtect(null)} />}
    </div>
  )
}

function EmptyPane() {
  return (
    <div className="fogbank grid h-full place-items-center">
      <span className="rounded-full bg-black/25 px-4 py-1.5 text-sm font-medium text-white backdrop-blur-md dark:bg-white/10">{tr('Select a chat to start messaging')}</span>
    </div>
  )
}

function Sidebar({
  onMenu,
  onNew,
  onArchived,
  onRequests,
  onSearch,
  searchRef,
  compact,
}: {
  onMenu: () => void
  onNew: () => void
  onArchived: () => void
  onRequests: () => void
  onSearch: () => void
  searchRef: React.RefObject<HTMLInputElement | null>
  compact?: boolean
}) {
  const chats = useFog((s) => s.chats)
  const people = useFog((s) => s.people)
  const active = useFog((s) => s.active)
  const conn = useFog((s) => s.conn)
  const [filter, setFilter] = useState('')
  const q = filter.trim().toLowerCase()
  const [folderId, setFolder] = useState<string>()
  const folder = useFog((s) => s.folders.find((f) => f.id === folderId))
  const joins = useFog((s) => s.joins)
  const list = sortedChats(chats).filter((c) => !c.request && (q || !folder || folder.chats.includes(c.id)) && (q ? chatTitle(c, people[c.id]).toLowerCase().includes(q) || (!c.group && people[c.id]?.name?.toLowerCase().includes(q)) || people[c.id]?.username?.includes(q) : !c.archived))
  const archived = Object.values(chats).filter((c) => c.archived && !c.request)
  const requests = Object.values(chats).filter((c) => c.request)
  const [hits, more] = useMemo(() => {
    if (q.length < 2) return [[], 0]
    const terms = fog.searchTerms(q)
    const out: { chat: Chat; m: Msg }[] = []
    for (const c of Object.values(chats)) for (const m of c.messages) if (fog.msgMatches(m, terms)) out.push({ chat: c, m })
    out.sort((a, b) => b.m.ts - a.m.ts)
    return [out.slice(0, 100), Math.max(0, out.length - 100)]
  }, [chats, q])

  // Folded: an avatar rail (unread badges stay visible), like Telegram's narrow sidebar.
  if (compact) {
    const all = sortedChats(chats).filter((c) => !c.request && !c.archived)
    return (
      <>
        <header className="flex h-16 shrink-0 items-center justify-center">
          <IconButton icon="menu" label={tr('Settings')} onClick={onMenu} />
        </header>
        <InboxProgress compact />
        <DirectoryWarning compact />
        <ReleaseHint compact />
        <nav className="scroll-thin flex flex-1 flex-col gap-1 overflow-y-auto pb-24" aria-label={tr('Chats')}>
          <button onClick={onSearch} title={tr('Search')} aria-label={tr('Search chats and messages')} className="mx-auto grid size-12 shrink-0 place-items-center rounded-full bg-raised text-muted transition hover:text-ink">
            {conn === 'online' ? <Icon name="search" className="size-5" /> : <Spinner className="size-4" />}
          </button>
          {requests.length > 0 && (
            <button onClick={onRequests} title={tr('Message requests')} aria-label={tr('Message requests, {n}', { n: requests.length })} className="relative mx-auto grid size-[64px] place-items-center rounded-2xl hover:bg-hover">
              <span className="grid size-[50px] place-items-center rounded-full bg-lamp/20 text-lamp">
                <Icon name="inbox" />
              </span>
              <span className="absolute top-1 right-1 grid h-5 min-w-5 place-items-center rounded-full bg-lamp px-1.5 text-xs font-bold text-lamp-ink ring-2 ring-panel">{requests.length}</span>
            </button>
          )}
          {archived.length > 0 && (
            <button onClick={onArchived} title={tr('Archived chats')} aria-label={tr('Archived chats')} className="relative mx-auto grid size-[64px] place-items-center rounded-2xl hover:bg-hover">
              <span className="grid size-[50px] place-items-center rounded-full bg-raised text-muted">
                <Icon name="archive" />
              </span>
            </button>
          )}
          {all.map((c) => (
            <ChatRow key={c.id} chat={c} active={c.id === active} compact />
          ))}
        </nav>
        <button
          onClick={onNew}
          aria-label={tr('New chat')}
          title={tr('New chat')}
          className="absolute bottom-[max(1.25rem,var(--safe-bottom))] left-1/2 grid size-12 -translate-x-1/2 place-items-center rounded-full bg-lamp text-lamp-ink shadow-lg shadow-black/25 transition hover:scale-105 active:scale-95"
        >
          <Icon name="pencil" className="size-5" />
        </button>
      </>
    )
  }

  return (
    <>
      {/* min-w: as the list widens out of the rail, it's revealed at its real size, not squeezed. */}
      <header className="flex h-16 shrink-0 items-center gap-2 px-3 md:min-w-[280px]">
        <IconButton icon="menu" label={tr('Settings')} onClick={onMenu} />
        <div className="flex h-10 flex-1 items-center gap-2 rounded-full bg-raised px-3 text-muted focus-within:ring-2 focus-within:ring-lamp/50">
          {conn === 'online' ? <Icon name="search" className="size-5 shrink-0" /> : <Spinner className="size-4 shrink-0" />}
          <input
            ref={searchRef}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && (setFilter(''), e.currentTarget.blur())}
            placeholder={conn === 'online' ? tr('Search') : tr('Connecting…')}
            aria-label={tr('Search chats and messages')}
            className="w-full bg-transparent text-base text-ink outline-none placeholder:text-muted md:text-[15px]"
          />
          {filter && <IconButton icon="close" label={tr('Clear search')} onClick={() => setFilter('')} className="-mr-2 size-8" />}
        </div>
      </header>
      <InboxProgress />
      <DirectoryWarning />
      {!q && <ReleaseHint />}
      {!q && <FolderTabs value={folder?.id} onPick={setFolder} />}
      <nav
        className="scroll-thin flex-1 overflow-y-auto px-2 pb-24 md:min-w-[280px]"
        aria-label={tr('Chats')}
        onKeyDown={(e) => {
          // Arrow keys move between chats, like a list.
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
          const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(':scope > button')]
          const i = rows.indexOf(document.activeElement as HTMLElement)
          if (i < 0) return
          e.preventDefault()
          rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus()
        }}
      >
        {q && list.length > 0 && <p className="px-3 pt-2 pb-1 text-sm font-semibold text-muted">{tr('Chats')}</p>}
        {!q && !folder && requests.length > 0 && (
          <button onClick={onRequests} className="flex w-full items-center gap-3 rounded-2xl p-2.5 text-left transition hover:bg-hover">
            <span className="grid size-[54px] shrink-0 place-items-center rounded-full bg-lamp/20 text-lamp">
              <Icon name="inbox" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-semibold">{tr('Message requests')}</span>
              <span className="block truncate text-[15px] text-muted">{requests.map((c) => chatTitle(c, people[c.id])).join(', ')}</span>
            </span>
            <span className="grid h-5 min-w-5 place-items-center rounded-full bg-lamp px-1.5 text-xs font-bold text-lamp-ink">{requests.length}</span>
          </button>
        )}
        {!q && !folder && archived.length > 0 && (
          <button onClick={onArchived} className="flex w-full items-center gap-3 rounded-2xl p-2.5 text-left transition hover:bg-hover">
            <span className="grid size-[54px] shrink-0 place-items-center rounded-full bg-raised text-muted">
              <Icon name="archive" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block font-semibold">{tr('Archived chats')}</span>
              <span className="block truncate text-[15px] text-muted">{archived.map((c) => chatTitle(c, people[c.id])).join(', ')}</span>
            </span>
            {archived.some((c) => c.unread) && <span className="grid h-5 min-w-5 place-items-center rounded-full bg-muted/40 px-1.5 text-xs font-bold text-ink">{archived.reduce((n, c) => n + c.unread, 0)}</span>}
          </button>
        )}
        {!q && !folder && joins.map((j) => (
          <div key={j.r} className="flex items-center gap-3 rounded-2xl p-2.5">
            <span className="grid size-[54px] shrink-0 place-items-center rounded-full bg-raised text-muted"><Icon name="users" /></span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-semibold">{j.name || tr('Group')}</span>
              <span className="block truncate text-[15px] text-muted">{j.wait ? tr('Waiting for an admin to let you in') : tr('Waiting for {name}', { name: personName(j.by, people[j.by]) })}</span>
            </span>
            <IconButton icon="close" label={tr('Stop waiting for {name}', { name: j.name || tr('Group') })} onClick={() => fog.cancelJoin(j.r)} />
          </div>
        ))}
        {list.map((c) => (
          <ChatRow key={c.id} chat={c} active={c.id === active} />
        ))}
        {!q && folder && !list.length && <p className="px-6 pt-12 text-center text-muted">{tr('No chats in this folder. Hold or right-click a chat to add it.')}</p>}
        {hits.length > 0 && (
          <>
            <p className="px-3 pt-4 pb-1 text-sm font-semibold text-muted">{tr('Messages')}</p>
            {hits.map(({ chat, m }) => (
              <Hit key={m.id} chat={chat} m={m}><Highlight text={m.text || m.poll?.q || m.link?.title || m.att?.name || ''} q={q} /></Hit>
            ))}
          </>
        )}
        {more > 0 && <p className="px-3 pt-2 pb-4 text-center text-sm text-muted">{trn(more, '1 older match. Add another word to narrow it down.', '{n} older matches. Add another word to narrow it down.')}</p>}
        {q && !list.length && !hits.length && <p className="px-6 pt-12 text-center text-muted">{tr('No chats or messages match “{filter}”.', { filter })}</p>}
        {!q && !folder && !list.length && !archived.length && !requests.length && !joins.length && (
          <div className="px-6 pt-16 text-center">
            <div className="mx-auto grid size-20 place-items-center rounded-full bg-raised text-muted">
              <Icon name="pencil" className="size-8" />
            </div>
            <p className="mt-4 font-semibold">{tr('No chats yet')}</p>
            <p className="mt-1 text-sm text-muted">{tr("Start a chat with someone's username or account ID.")}</p>
            <Button className="mt-5" onClick={onNew}>
              {tr('Start a chat')}
            </Button>
          </div>
        )}
      </nav>
      <button
        onClick={onNew}
        aria-label={tr('New chat')}
        title={tr('New chat')}
        className="absolute right-5 bottom-[max(1.25rem,var(--safe-bottom))] grid size-14 place-items-center rounded-full bg-lamp text-lamp-ink shadow-lg shadow-black/25 transition hover:scale-105 active:scale-95"
      >
        <Icon name="pencil" />
      </button>
    </>
  )
}

/** A message in a list: tap to see it in its chat. */
function Hit({ chat, m, children, onOpen }: { chat: Chat; m: Msg; children: ReactNode; onOpen?: () => void }) {
  const people = useFog((s) => s.people)
  const title = chatTitle(chat, people[chat.id])
  return (
    <button
      onClick={() => {
        onOpen?.()
        fog.openChat(chat.id)
        setTimeout(() => fog.jumpTo(m.id), 50)
      }}
      className="flex w-full min-w-0 items-center gap-3 rounded-2xl p-2.5 text-left transition hover:bg-hover"
    >
      <Avatar id={chat.id} name={title} src={chatAvatar(chat, people[chat.id])} size={46} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate font-semibold">{title}</span>
          {!chat.group && people[chat.id]?.bot && <BotBadge />}
          <span className="ml-auto shrink-0 text-xs text-muted">{fmtListTime(m.ts)}</span>
        </div>
        <p className="truncate text-[15px] text-muted">
          {m.mine ? `${tr('You')}: ` : chat.group ? `${personName(m.from ?? '', people[m.from ?? ''])}: ` : ''}
          {children}
        </p>
      </div>
    </button>
  )
}

/** Starred messages: everywhere, or in one chat. */
function Starred({ only, onClose }: { only?: string; onClose: () => void }) {
  const chats = useFog((s) => s.chats)
  const list = fog.starred(chats, only)
  return (
    <Drawer title={tr('Starred messages')} onClose={onClose} side={only ? 'right' : 'left'}>
      {(close) => (
        <>
          {list.map(({ chat, m }) => (
            <div key={m.id} className="flex items-center">
              {/* On a phone the panel covers the chat, so it goes out of the way. */}
              <Hit chat={chat} m={m} onOpen={() => (only || matchMedia('(max-width: 767px)').matches) && close()}>{snippet(m)}</Hit>
              <IconButton icon="star" label={tr('Remove star')} onClick={() => fog.star(chat.id, [m.id], false)} className="shrink-0 !text-lamp [&_svg]:fill-current" />
            </div>
          ))}
          {!list.length && <p className="px-6 pt-16 text-center text-muted">{tr('No starred messages. Hold or right-click a message and choose Star to find it here later.')}</p>}
        </>
      )}
    </Drawer>
  )
}

// ---------- storage ----------
const KIND_NAMES: Record<fog.StoredKind, string> = { photo: tr('Photos and stickers'), video: tr('Videos'), audio: tr('Voice messages and audio'), file: tr('Files') }
const sum = (u: fog.Stored) => Object.values(u).reduce((a, b) => a + b, 0)
function Storage({ onClose }: { onClose: () => void }) {
  const chats = useFog((s) => s.chats)
  const people = useFog((s) => s.people)
  const [use, setUse] = useState<Awaited<ReturnType<typeof fog.storageUse>> | null>(null)
  const [clearing, setClearing] = useState<string | null>(null)
  const [kinds, setKinds] = useState<fog.StoredKind[]>([])
  const [busy, setBusy] = useState(false)
  const count = () => fog.storageUse().then(setUse)
  useEffect(() => void count(), [])
  const list = Object.entries(use?.chats ?? {}).filter(([id]) => chats[id]).sort((a, b) => sum(b[1]) - sum(a[1]))
  const most = list.length ? sum(list[0][1]) : 0
  const picked = clearing ? use?.chats[clearing] : undefined
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    await work().catch(() => fog.toast(tr("Couldn't clear that. Try again.")))
    await count()
    setBusy(false)
    setClearing(null)
  }
  return (
    <Drawer title={tr('Storage')} onClose={onClose}>
      {!use ? <Spinner className="mx-auto mt-16 size-7 text-muted" /> : (
        <>
          <div className="rounded-2xl bg-raised p-5 text-center">
            <p className="text-3xl font-semibold tabular-nums">{fmtSize(use.total)}</p>
            <p className="mt-1 text-sm text-muted">{tr('Photos, videos and files on this device')}</p>
            {use.library > 0 && <p className="mt-1 text-sm text-muted">{tr('{size} of it is your stickers and GIFs', { size: fmtSize(use.library) })}</p>}
          </div>
          {use.unused.length > 0 && (
            <div className="mt-3 rounded-2xl bg-raised p-1">
              <Row icon="trash" title={tr('Clear leftover files')} sub={trn(use.unused.length, '1 file from a deleted message', '{n} files from deleted messages')} onClick={() => !busy && void run(fog.clearUnused)} />
            </div>
          )}
          <p className="mt-5 px-3 pb-1 text-sm text-muted">{list.length ? tr('Tap a chat to clear its files. Your messages stay.') : tr('No chat has files on this device.')}</p>
          {list.map(([id, u]) => (
            <button key={id} onClick={() => (setClearing(id), setKinds(Object.keys(u) as fog.StoredKind[]))} className="flex w-full items-center gap-3 rounded-2xl p-2.5 text-left transition hover:bg-hover">
              <Avatar id={id} name={chatTitle(chats[id], people[id])} src={chatAvatar(chats[id], people[id])} size={46} />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="truncate font-semibold">{chatTitle(chats[id], people[id])}</span>
                  <span className="ml-auto shrink-0 text-sm text-muted tabular-nums">{fmtSize(sum(u))}</span>
                </span>
                <span className="mt-1.5 block h-1.5 overflow-hidden rounded-full bg-line"><span className="block h-full rounded-full bg-lamp" style={{ width: `${Math.max(2, (sum(u) / most) * 100)}%` }} /></span>
              </span>
            </button>
          ))}
        </>
      )}
      {clearing && picked && (
        <Dialog
          title={tr('Clear files from “{chat}”?', { chat: chatTitle(chats[clearing], people[clearing]) })}
          onClose={() => setClearing(null)}
          actions={
            <>
              <Button kind="ghost" onClick={() => setClearing(null)}>{tr('Cancel')}</Button>
              <Button kind="danger" disabled={busy || !kinds.length} onClick={() => void run(() => fog.clearStored(clearing, kinds))}>{tr('Clear {size}', { size: fmtSize(kinds.reduce((n, k) => n + (picked[k] ?? 0), 0)) })}</Button>
            </>
          }
        >
          {(Object.keys(fog.STORED) as fog.StoredKind[]).filter((k) => picked[k]).map((k) => (
            <label key={k} className="flex cursor-pointer items-center gap-3 rounded-xl py-2 text-ink">
              <input type="checkbox" checked={kinds.includes(k)} onChange={(e) => setKinds((ks) => (e.target.checked ? [...ks, k] : ks.filter((x) => x !== k)))} className="size-4 accent-[var(--lamp)]" />
              <span className="flex-1">{KIND_NAMES[k]}</span>
              <span className="text-sm text-muted tabular-nums">{fmtSize(picked[k]!)}</span>
            </label>
          ))}
          <p className="mt-3 text-sm">{tr('This only affects this device. Tap a cleared file to download it again. The server deletes files after a while (45 days by default), and older ones only come back from your media backup or another of your devices. Save anything you want to keep first.')}</p>
        </Dialog>
      )}
    </Drawer>
  )
}

/** Our own name for someone and a note about them. */
function NoteDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const p = useFog((s) => s.people[id])
  const [nick, setNick] = useState(p?.nick ?? '')
  const [note, setNote] = useState(p?.note ?? '')
  const save = () => (fog.setNote(id, nick, note), onClose())
  return (
    <Dialog
      title={tr('Nickname and note')}
      onClose={onClose}
      actions={
        <>
          <Button kind="ghost" onClick={onClose}>{tr('Cancel')}</Button>
          <Button onClick={save}>{tr('Save')}</Button>
        </>
      }
    >
      <p className="text-sm">{tr('Only you see these, on all your devices.')}</p>
      <input value={nick} onChange={(e) => setNick(e.target.value)} maxLength={64} autoFocus onKeyDown={(e) => e.key === 'Enter' && save()} placeholder={p?.name || tr('Nickname')} aria-label={tr('Nickname')} className="mt-3 h-11 w-full rounded-xl border border-line bg-raised px-3.5 text-base text-ink outline-none focus:border-lamp" />
      <textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={4} placeholder={tr('Note')} aria-label={tr('Note')} className="mt-2 w-full resize-none rounded-xl border border-line bg-raised px-3.5 py-2.5 text-base text-ink outline-none focus:border-lamp" />
    </Dialog>
  )
}

/** Folders above the chat list, once you have one. Hold or right-click one to change it. */
function FolderTabs({ value, onPick }: { value?: string; onPick: (id?: string) => void }) {
  const folders = useFog((s) => s.folders)
  const chats = useFog((s) => s.chats)
  const [menu, setMenu] = useState<{ at: MenuAt; id: string } | null>(null)
  const [edit, setEdit] = useState<fog.Folder | 'new' | null>(null)
  const over = useRef('')
  const press = usePressMenu((at) => over.current && setMenu({ at, id: over.current }))
  if (!folders.length) return null
  const tabs = [{ id: '', name: tr('All'), n: 0 }, ...folders.map((f) => ({ ...f, n: f.chats.reduce((n, id) => n + (chats[id] ? fog.badgeCount(chats[id]) : 0), 0) }))]
  const target = menu && folders.find((f) => f.id === menu.id)
  return (
    <div className="scroll-thin flex shrink-0 gap-1.5 overflow-x-auto px-3 pb-2 md:min-w-[280px]" role="group" aria-label={tr('Folders')}>
      {tabs.map((f) => {
        const on = (value ?? '') === f.id
        return (
          <button
            key={f.id}
            aria-pressed={on}
            onClick={() => !menu && onPick(f.id || undefined)}
            {...press}
            onPointerDown={(e) => ((over.current = f.id), press.onPointerDown(e))}
            onContextMenu={(e) => ((over.current = f.id), press.onContextMenu(e))}
            className={`flex h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-sm font-semibold transition select-none ${on ? 'bg-lamp/20 text-ink' : 'text-muted hover:bg-hover hover:text-ink'}`}
          >
            <span className="max-w-40 truncate">{f.name}</span>
            {f.n > 0 && <span className="grid h-5 min-w-5 place-items-center rounded-full bg-lamp px-1.5 text-xs font-bold text-lamp-ink" aria-label={tr('{n} unread', { n: f.n })}>{f.n}</span>}
          </button>
        )
      })}
      {folders.length < fog.MAX_FOLDERS && <IconButton icon="plus" label={tr('New folder')} onClick={() => setEdit('new')} className="!size-9" />}
      {menu && target && (
        <Menu at={menu.at} onClose={() => setMenu(null)}>
          <MenuItem icon="pencil" label={tr('Edit folder')} onClick={() => (setEdit(target), setMenu(null))} />
          <MenuItem icon="trash" label={tr('Delete folder')} danger onClick={() => (fog.setFolders(folders.filter((f) => f !== target)), setMenu(null), fog.toast(tr('Folder deleted. Its chats are still here.')))} />
        </Menu>
      )}
      {edit && <FolderDialog folder={edit === 'new' ? undefined : edit} onClose={() => setEdit(null)} />}
    </div>
  )
}

const CheckMark = ({ on }: { on: boolean }) => (
  <span className={`grid size-6 shrink-0 place-items-center rounded-full border-2 transition ${on ? 'border-lamp bg-lamp text-lamp-ink' : 'border-muted/50'}`}>{on && <Icon name="check" className="size-4" />}</span>
)

/** Make a folder (starting with one chat, maybe), or change its name and chats. */
function FolderDialog({ folder, add, onClose }: { folder?: fog.Folder; add?: string; onClose: () => void }) {
  const chats = useFog((s) => s.chats)
  const people = useFog((s) => s.people)
  const [name, setName] = useState(folder?.name ?? '')
  const [picked, setPicked] = useState(folder?.chats ?? (add ? [add] : []))
  const list = useMemo(() => sortedChats(chats).filter((c) => !c.request), [])
  const ok = !!name.trim()
  const save = () => {
    const next = { id: folder?.id ?? crypto.randomUUID(), name: name.trim(), chats: picked }
    const all = fog.getState().folders
    fog.setFolders(folder ? all.map((f) => (f.id === folder.id ? next : f)) : [...all, next])
    onClose()
  }
  return (
    <Dialog
      title={folder ? tr('Edit folder') : tr('New folder')}
      onClose={onClose}
      actions={
        <>
          <Button kind="ghost" onClick={onClose}>{tr('Cancel')}</Button>
          <Button disabled={!ok} onClick={save}>{tr('Save')}</Button>
        </>
      }
    >
      <input
        autoFocus
        value={name}
        maxLength={30}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && ok && save()}
        placeholder={tr('Folder name')}
        aria-label={tr('Folder name')}
        className="h-12 w-full rounded-xl border border-line bg-raised px-4 text-base text-ink outline-none focus:border-lamp"
      />
      <div className="scroll-thin -mx-2 mt-2 max-h-[45dvh] overflow-y-auto text-ink">
        {list.map((c) => {
          const on = picked.includes(c.id)
          const title = chatTitle(c, people[c.id])
          return (
            <button key={c.id} role="checkbox" aria-checked={on} onClick={() => setPicked(on ? picked.filter((x) => x !== c.id) : [...picked, c.id])} className="flex w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left transition hover:bg-hover">
              <Avatar id={c.id} name={title} src={chatAvatar(c, people[c.id])} size={38} />
              <span className="min-w-0 flex-1 truncate">{title}</span>
              <CheckMark on={on} />
            </button>
          )
        })}
      </div>
    </Dialog>
  )
}

/** Which folders a chat is in. */
function ChatFolders({ id, onClose }: { id: string; onClose: () => void }) {
  const folders = useFog((s) => s.folders)
  const [make, setMake] = useState(!folders.length)
  if (make) return <FolderDialog add={id} onClose={onClose} />
  return (
    <Dialog title={tr('Folders')} onClose={onClose} actions={<Button onClick={onClose}>{tr('Done')}</Button>}>
      <div className="-mx-2 text-ink">
        {folders.map((f) => {
          const on = f.chats.includes(id)
          return (
            <button key={f.id} role="checkbox" aria-checked={on} onClick={() => fog.setFolders(folders.map((x) => (x !== f ? x : { ...f, chats: on ? f.chats.filter((c) => c !== id) : [...f.chats, id] })))} className="flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-left transition hover:bg-hover">
              <span className="min-w-0 flex-1 truncate">{f.name}</span>
              <CheckMark on={on} />
            </button>
          )
        })}
        {folders.length < fog.MAX_FOLDERS && (
          <button onClick={() => setMake(true)} className="flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-left font-semibold text-lamp transition hover:bg-hover">
            <Icon name="plus" className="size-5" />{tr('New folder')}
          </button>
        )}
      </div>
    </Dialog>
  )
}

/** The text around the first search word, with that word marked (accents ignored, as in the search). */
function Highlight({ text, q }: { text: string; q: string }) {
  // Fold character by character so positions line up with the original text.
  const folded = [...text].map((c) => fog.fold(c)[0] ?? c).join('')
  const word = fog.searchTerms(q).find((t) => folded.includes(t))
  const i = word ? folded.indexOf(word) : -1
  if (!word || i < 0) return <>{text}</>
  const chars = [...text]
  const start = Math.max(0, i - 24)
  return (
    <>
      {start > 0 && '…'}
      {chars.slice(start, i).join('')}
      <mark className="rounded bg-lamp/35 px-0.5 text-ink">{chars.slice(i, i + word.length).join('')}</mark>
      {chars.slice(i + word.length).join('')}
    </>
  )
}

const RAIL = 84
const SB_MIN = 280
const SB_MAX = 520
/** Narrower than this while dragging folds the list into the avatar rail. */
const SB_FOLD = 200

/**
 * The chat list's right edge: drag to resize, drag far left (or double-click) to fold it into an
 * avatar rail. Keyboard: arrows resize, Enter folds and unfolds.
 */
function SidebarHandle({ aside, width, collapsed, onDrag }: { aside: React.RefObject<HTMLElement | null>; width: number; collapsed: boolean; onDrag: (w: number | null) => void }) {
  const commit = (w: number) => (w < SB_FOLD ? fog.updateSettings({ sidebarCollapsed: true }) : fog.updateSettings({ sidebarCollapsed: false, sidebar: Math.round(Math.min(SB_MAX, Math.max(SB_MIN, w))) }))
  const toggle = () => fog.updateSettings({ sidebarCollapsed: !collapsed })
  // Double-click is detected here: preventDefault on pointerdown (no text selection while dragging)
  // also stops the browser's dblclick.
  const lastTap = useRef(0)
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={tr('Chat list width. Drag or use arrow keys to resize; Enter to collapse or expand.')}
      aria-valuenow={collapsed ? RAIL : width}
      aria-valuemin={RAIL}
      aria-valuemax={SB_MAX}
      tabIndex={0}
      title={tr('Drag to resize. Double-click to collapse.')}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        if (e.timeStamp - lastTap.current < 350) return (lastTap.current = 0), toggle()
        lastTap.current = e.timeStamp
        const el = e.currentTarget
        el.setPointerCapture(e.pointerId)
        const left = aside.current!.getBoundingClientRect().left
        let w = collapsed ? RAIL : width
        const move = (ev: PointerEvent) => {
          w = ev.clientX - left
          // Below the fold point, preview the rail; otherwise the clamped width.
          onDrag(w < SB_FOLD ? RAIL : Math.min(SB_MAX, Math.max(SB_MIN, w)))
        }
        const up = () => {
          el.removeEventListener('pointermove', move)
          el.removeEventListener('pointerup', up)
          el.removeEventListener('pointercancel', up)
          onDrag(null)
          if (w !== (collapsed ? RAIL : width)) commit(w)
        }
        el.addEventListener('pointermove', move)
        el.addEventListener('pointerup', up)
        el.addEventListener('pointercancel', up)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') (e.preventDefault(), toggle())
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          const step = e.key === 'ArrowLeft' ? -24 : 24
          if (collapsed) e.key === 'ArrowRight' && fog.updateSettings({ sidebarCollapsed: false })
          else commit(width + step < SB_MIN ? SB_FOLD - 1 : width + step)
        }
      }}
      className="group absolute inset-y-0 right-0 z-30 hidden w-1.5 cursor-col-resize outline-none md:block"
    >
      <span className="absolute inset-y-0 right-0 w-0.5 bg-lamp opacity-0 transition-opacity group-hover:opacity-60 group-focus-visible:opacity-100 group-active:opacity-100" />
    </div>
  )
}

function ChatRow({ chat, active, compact }: { chat: Chat; active: boolean; compact?: boolean }) {
  const person = useFog((s) => s.people[chat.id])
  const people = useFog((s) => s.people)
  const online = useFog((s) => s.conn === 'online')
  const [menu, setMenu] = useState<MenuAt | null>(null)
  const [del, setDel] = useState(false)
  const press = usePressMenu((at) => setMenu(at))
  const last = chat.messages.at(-1)
  const typing = chat.typing && chat.typing.until > Date.now() ? chat.typing : null
  const title = chatTitle(chat, person)
  const unread = chat.unread > 0 || !!chat.markedUnread
  const mode = fog.alertMode(chat)
  const muted = mode === 'mute'
  const quiet = muted || (mode === 'mentions' && !chat.mentions)
  const [muteDialog, setMuteDialog] = useState(false)
  const [foldering, setFoldering] = useState(false)
  const who = last && !last.sys && chat.group ? (last.mine ? tr('You') : personName(last.from ?? '', people[last.from ?? ''])) : null
  if (compact)
    return (
      <button
        onClick={() => fog.openChat(chat.id)}
        title={title}
        aria-label={title + (chat.unread ? `, ${tr('{n} unread', { n: chat.unread })}` : unread ? `, ${tr('unread')}` : '')}
        className={`relative mx-auto grid size-[64px] place-items-center rounded-2xl transition ${active ? 'bg-lamp/20 dark:bg-lamp/[0.13]' : 'hover:bg-hover'}`}
      >
        <Avatar id={chat.id} name={title} src={chatAvatar(chat, person)} size={50} />
        {(unread || !!chat.mentions) && (
          <span className={`pop absolute top-1 right-1 grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-xs font-bold ring-2 ring-panel ${quiet ? 'bg-muted/60 text-ink' : 'bg-lamp text-lamp-ink'}`}>
            {chat.mentions ? '@' : chat.unread || ''}
          </span>
        )}
      </button>
    )
  return (
    <>
      <button
        onClick={() => fog.openChat(chat.id)}
        {...press}
        className={`flex w-full items-center gap-3 rounded-2xl p-2.5 text-left transition select-none ${active ? 'bg-lamp/20 dark:bg-lamp/[0.13]' : 'hover:bg-hover'} ${menu ? 'bg-hover' : ''}`}
      >
        <Avatar id={chat.id} name={title} src={chatAvatar(chat, person)} size={54} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            {chat.group && <Icon name="users" className="size-4 shrink-0 self-center text-muted" />}
            <span className="truncate font-semibold">{title}</span>
            {person?.bot && <span className="self-center"><BotBadge /></span>}
            {mode !== 'all' && <span title={alertLabel(chat)} className="shrink-0 self-center text-muted"><Icon name={muted ? 'bellOff' : 'at'} className="size-4" /><span className="sr-only">{alertLabel(chat)}</span></span>}
            {chat.timer && <Icon name="timer" className="size-4 shrink-0 self-center text-muted" />}
            <span className={`ml-auto flex shrink-0 items-center gap-1 text-xs ${unread && !quiet ? 'text-lamp' : 'text-muted'}`}>
              {last?.mine && !chat.draft && <Ticks status={msgStatus(chat, last, online)} />}
              {last && fmtListTime(last.ts)}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-2">
            <span className={`truncate text-[15px] ${typing ? 'text-lamp' : 'text-muted'}`}>
              {typing ? (
                chat.group ? tr('{name} is typing…', { name: personName(typing.by, people[typing.by]) }) : tr('typing…')
              ) : chat.draft && !active ? (
                <>
                  <span className="text-danger">{tr('Draft:')}{' '}</span>
                  {chat.draft}
                </>
              ) : last ? (
                <>
                  {who && <span className="text-ink/80">{who}: </span>}
                  {snippet(last)}
                </>
              ) : (
                tr('No messages yet')
              )}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1">
              {chat.pinned && !unread && <Icon name="pin" className="size-4 text-muted" />}
              {!!chat.mentions && <span className={`pop grid size-5 place-items-center rounded-full text-xs font-bold ${muted ? 'bg-muted/40 text-ink' : 'bg-lamp text-lamp-ink'}`}>@</span>}
              {unread && (
                <span className={`pop grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-xs font-bold ${quiet ? 'bg-muted/40 text-ink' : 'bg-lamp text-lamp-ink'}`}>{chat.unread || ''}</span>
              )}
            </span>
          </div>
        </div>
      </button>
      {menu && (
        <Menu at={menu} onClose={() => setMenu(null)}>
          {!chat.archived && <MenuItem icon={chat.pinned ? 'unpin' : 'pin'} label={chat.pinned ? tr('Unpin') : tr('Pin to top')} onClick={() => (fog.pinChat(chat.id, !chat.pinned), setMenu(null))} />}
          <MenuItem icon={unread ? 'check' : 'unread'} label={unread ? tr('Mark as read') : tr('Mark as unread')} onClick={() => (fog.markUnread(chat.id, !unread), setMenu(null))} />
          {chat.group ? <MenuItem icon="bell" label={tr('Notifications')} onClick={() => (setMuteDialog(true), setMenu(null))} /> : chat.id !== SAVED && <MenuItem icon={muted ? 'bell' : 'bellOff'} label={muted ? tr('Unmute') : tr('Mute')} onClick={() => (muted ? fog.muteChat(chat.id, 0) : setMuteDialog(true), setMenu(null))} />}
          {!chat.request && <MenuItem icon="folder" label={tr('Add to folder')} onClick={() => (setFoldering(true), setMenu(null))} />}
          <MenuItem icon="archive" label={chat.archived ? tr('Unarchive') : tr('Archive')} onClick={() => (fog.archiveChat(chat.id, !chat.archived), setMenu(null), fog.toast(chat.archived ? tr('Chat unarchived') : tr('Chat archived')))} />
          <MenuItem icon="trash" label={chat.group && !chat.group.left ? tr('Leave and delete') : tr('Delete chat')} danger onClick={() => (setDel(true), setMenu(null))} />
        </Menu>
      )}
      {del && <DeleteChatDialog chat={chat} onClose={() => setDel(false)} />}
      {foldering && <ChatFolders id={chat.id} onClose={() => setFoldering(false)} />}
      {muteDialog && (chat.group ? <GroupNotifications chat={chat} onClose={() => setMuteDialog(false)} /> : <MuteDialog id={chat.id} onClose={() => setMuteDialog(false)} />)}
    </>
  )
}

function Archived({ onClose, requests }: { onClose: () => void; requests?: boolean }) {
  const chats = useFog((s) => s.chats)
  const active = useFog((s) => s.active)
  const list = sortedChats(chats).filter((c) => (requests ? c.request : c.archived && !c.request))
  useEffect(() => {
    if (!list.length) onClose()
  }, [list.length])
  return (
    <Drawer title={requests ? tr('Message requests') : tr('Archived chats')} onClose={onClose}>
      <p className="px-3 pb-2 text-sm text-muted">
        {requests
          ? tr("People you haven't chatted with yet. They can't see that you've read their messages, and their calls don't ring, until you accept.")
          : tr('Archived chats stay here until a new message arrives. Muted chats stay archived.')}
      </p>
      {list.map((c) => (
        <ChatRow key={c.id} chat={c} active={c.id === active} />
      ))}
    </Drawer>
  )
}

function Choice<T>({ title, options, value, onPick, onClose, note }: { title: string; options: [T, string][]; value?: T; onPick: (v: T) => void; onClose: () => void; note?: string }) {
  return (
    <Dialog title={title} onClose={onClose} actions={<Button kind="ghost" onClick={onClose}>{tr('Cancel')}</Button>}>
      {note && <p className="mb-2">{note}</p>}
      <div className="-mx-2" role="radiogroup">
        {options.map(([v, label]) => (
          <button
            key={String(v)}
            role="radio"
            aria-checked={v === value}
            onClick={() => (onPick(v), onClose())}
            className="flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-left text-ink transition hover:bg-hover"
          >
            <span className={`grid size-5 place-items-center rounded-full border-2 ${v === value ? 'border-lamp' : 'border-muted/50'}`}>{v === value && <span className="size-2.5 rounded-full bg-lamp" />}</span>
            {label}
          </button>
        ))}
      </div>
    </Dialog>
  )
}

function MuteDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const h = 3600_000
  return (
    <Choice
      title={tr('Mute notifications')}
      options={[
        [h, tr('For 1 hour')],
        [8 * h, tr('For 8 hours')],
        [168 * h, tr('For 1 week')],
        [-1, tr('Until I turn it back on')],
      ]}
      onPick={(d) => (fog.muteChat(id, d < 0 ? 8.64e15 : Date.now() + d), fog.toast(tr('Notifications muted')))}
      onClose={onClose}
      note={fog.isGroup(id) ? tr('Mentions will also be silent. Your previous alert setting resumes when the mute ends.') : undefined}
    />
  )
}

const muteLabel = (c: Chat) => c.muted! > 8e15 ? tr('Muted') : tr('Muted until {date}', { date: new Date(c.muted!).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) })
function alertLabel(c: Chat) {
  const mode = fog.alertMode(c)
  if (mode === 'mute') return muteLabel(c)
  if (mode === 'mentions') return isMuted(c) && c.muted! < 8e15 ? tr('{muted}, except mentions', { muted: muteLabel(c) }) : tr('Mentions only')
  return tr('All messages')
}

function GroupNotifications({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const [mute, setMute] = useState(false)
  const mode = fog.alertMode(chat)
  if (mute) return <MuteDialog id={chat.id} onClose={onClose} />
  const options = [
    ['all', tr('All messages'), tr('Get alerts for every new message.')],
    ['mentions', tr('Mentions only'), tr('Only when someone @mentions you.')],
    ['mute', tr('Mute messages'), mode === 'mute' ? muteLabel(chat) : tr('Silence all messages, including mentions.')],
  ] as const
  return (
    <Dialog title={tr('Group notifications')} onClose={onClose} actions={<Button kind="ghost" onClick={onClose}>{tr('Cancel')}</Button>}>
      <div className="-mx-2" role="radiogroup" aria-label={tr('Message alerts')}>
        {options.map(([value, name, hint]) => (
          <button key={value} role="radio" aria-checked={mode === value} aria-label={name} onClick={() => {
            if (value === 'mute') return setMute(true)
            fog.setGroupAlerts(chat.id, value)
            onClose()
          }} className="flex w-full items-center gap-3 rounded-xl px-2 py-3 text-left transition hover:bg-hover">
            <span className={`grid size-5 shrink-0 place-items-center rounded-full border-2 ${mode === value ? 'border-lamp' : 'border-muted/50'}`}>
              {value === mode && <span className="size-2.5 rounded-full bg-lamp" />}
            </span>
            <span><span className="block font-medium text-ink">{name}</span><span className="block text-sm">{hint}</span></span>
          </button>
        ))}
      </div>
      <p className="mt-3 text-sm">{tr('Applies to this group on your linked devices. Calls are unchanged.')}</p>
      {fog.isDesktop && /Android|iPhone|iPad/i.test(navigator.userAgent) && (
        <p className="mt-2 text-sm">{tr('While Fog is closed, your phone may still show a generic “New message” alert. Push notifications don’t identify the group.')}</p>
      )}
    </Dialog>
  )
}

function GroupActivity({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  useFog((s) => s.people)
  const events = useMemo(() => fog.groupActivity(chat), [chat.messages])
  const [limit, setLimit] = useState(40)
  return (
    <Dialog title={tr('Group activity')} onClose={onClose} actions={<Button onClick={onClose}>{tr('Done')}</Button>}>
      <p className="text-sm">{tr('Changes in your chat history, newest first.')}</p>
      <div className="scroll-thin mt-3 max-h-[55dvh] overflow-y-auto">
        {!events.length && <p className="py-4 text-center">{tr('No changes recorded yet.')}</p>}
        {events.slice(0, limit).map((m, i) => {
          const k = m.sys!.k
          const icon = k === 'transfer' ? 'key' : k === 'promote' || k === 'demote' ? 'shield' : k === 'rename' ? 'pencil' : k === 'photo' ? 'camera' : k === 'timer' ? 'timer' : k === 'fork' ? 'info' : 'users'
          return (
            <div key={m.id}>
              {(!i || dayLabel(events[i - 1].ts) !== dayLabel(m.ts)) && <h3 className="mt-3 mb-1 text-sm font-semibold text-lamp">{dayLabel(m.ts)}</h3>}
              <div className="flex items-start gap-3 py-2">
                <span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-full bg-raised"><Icon name={icon} className="size-5" /></span>
                <div className="min-w-0">
                  <p className="text-ink [overflow-wrap:anywhere]">{sysText(m)}</p>
                  <time className="text-xs" dateTime={new Date(m.ts).toISOString()}>{fmtTime(m.ts)}</time>
                </div>
              </div>
            </div>
          )
        })}
        {events.length > limit && <Button kind="ghost" className="mt-2 w-full" onClick={() => setLimit((n) => n + 40)}>{tr('Show earlier activity')}</Button>}
      </div>
    </Dialog>
  )
}

function TimerDialog({ id, value, onClose }: { id: string; value: number; onClose: () => void }) {
  return (
    <Choice
      title={tr('Disappearing messages')}
      note={tr("New messages vanish for everyone in this chat after they've been read. Existing messages aren't affected.")}
      options={TIMERS.map((t) => [t, timerLabel(t)] as [number, string])}
      value={value}
      onPick={(t) => t !== value && fog.setTimer(id, t)}
      onClose={onClose}
    />
  )
}

function DeleteChatDialog({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const group = chat.group && !chat.group.left && !chat.request
  if (group && fog.needsTransfer(chat.group, fog.getState().me!.id)) return <ChooseSuccessor chat={chat} onClose={onClose} />
  return (
    <Dialog
      title={group ? tr('Leave group?') : tr('Delete chat?')}
      onClose={onClose}
      actions={
        <>
          <Button kind="ghost" onClick={onClose}>
            {tr('Cancel')}
          </Button>
          <Button kind="danger" onClick={() => {
            onClose()
            void fog.deleteChat(chat.id).then(() => {
              if (!fog.getState().chats[chat.id]) fog.toast(group ? tr('You left the group') : tr('Chat deleted'))
            }).catch(groupError)
          }}>
            {group ? tr('Leave and delete') : tr('Delete chat')}
          </Button>
        </>
      }
    >
      {group ? tr("You'll stop receiving messages from “{chat}”, and the chat is deleted from this device.", { chat: chatTitle(chat) }) : tr('This deletes your conversation with {chat} from this device. They keep their copy.', { chat: chatTitle(chat) })}
      {chat.group && chat.group.by === fog.getState().me?.id && chat.awaiting?.includes(chat.group.owner) && (
        <p className="mt-3 font-medium text-ink">{tr('The new owner hasn’t confirmed the update yet. Keep this chat until they update Fog so they can recover ownership.')}</p>
      )}
    </Dialog>
  )
}

// ---------- settings ----------
function WhatsNew({ onClose }: { onClose: () => void }) {
  const updates = [
    ['crop', tr('Photo editor and albums'), tr('Crop, draw, add text or blur a face before sending. Photos sent together show as one album.')],
    ['sticker', tr('Sticker packs'), tr('Put your stickers in a pack and send the whole pack to someone.')],
    ['star', tr('Stars, nicknames and notes'), tr('Star messages to keep them in one list. Give contacts a name and a note only you see.')],
    ['storage', tr('Storage'), tr('See in Settings which chats take up space, and clear their files.')],
    ['shield', tr('Group descriptions'), tr('Admins can describe the group, and choose that only admins can write.')],
  ]
  return (
    <Dialog title={tr('What’s new in Fog {version}', { version: fog.RELEASE })} onClose={onClose} actions={<Button onClick={onClose}>{tr('Got it')}</Button>}>
      <div className="mt-4 space-y-4">
        {updates.map(([icon, title, text]) => (
          <div key={icon} className="flex items-start gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-lamp/15 text-lamp"><Icon name={icon} className="size-[22px]" /></span>
            <div className="min-w-0">
              <h3 className="font-semibold text-ink">{title}</h3>
              <p className="mt-0.5 text-sm">{text}</p>
            </div>
          </div>
        ))}
      </div>
      <p className="mt-4 rounded-2xl bg-raised px-3 py-2.5 text-sm">{tr('Update Fog on all your devices.')}{' '}{tr('People on an older version see albums as separate photos, and a note to update instead of a sticker pack.')}</p>
    </Dialog>
  )
}

/** Something's wrong with the server's public username log (directory.ts). Stays until it's dealt with. */
function DirectoryWarning({ compact = false }: { compact?: boolean }) {
  const alerts = useFog((s) => s.directory.alerts)
  const people = useFog((s) => s.people)
  const [open, setOpen] = useState(false)
  if (!alerts.length) return null
  const say = (a: fog.DirectoryAlert) => {
    if (a.k === 'name') return [tr('@{name} was given to another account', { name: a.name }), tr("{host} listed someone else as the owner of your username, so people looking for you may have reached them. Tell your contacts, and share your invite link or QR code: those can't be redirected.", { host: SERVER.host })]
    if (a.k === 'log') return [tr('The list of usernames was rewritten'), tr("{host} changed entries it had already published, or removed some. That can happen if its owner restored an old backup, or if the server is lying about who has which username. Until you start over, Fog won't look up usernames. Invite links and QR codes still work.", { host: SERVER.host })]
    if (a.k === 'blocked') return [tr("Your username can't be checked"), tr("For over a day {host} hasn't let Fog confirm that your username is still yours.", { host: SERVER.host })]
    const you = a.peer === fog.getState().me?.id
    return [you ? tr('Your devices see different username lists') : tr('You and {name} see different username lists', { name: personName(a.peer, people[a.peer]) }), you
      ? tr('Everyone on {host} should see the same list. Either the server shows some people a different one, or one of your devices reported it wrong. Compare safety numbers with anyone you found by username.', { host: SERVER.host })
      : tr('Everyone on {host} should see the same list. Either the server shows some people a different one, or their app reported it wrong. Compare safety numbers with anyone you found by username.', { host: SERVER.host })]
  }
  const label = tr('Problem with usernames')
  return (
    <>
      {compact ? <IconButton icon="shield" className="mx-auto text-danger" label={label} onClick={() => setOpen(true)} /> : (
        <button className="mx-2 mb-2 flex items-center gap-3 rounded-2xl bg-danger/10 px-3 py-2.5 text-left transition hover:bg-danger/15" onClick={() => setOpen(true)}>
          <Icon name="shield" className="size-5 shrink-0 text-danger" />
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold">{label}</span>
            <span className="block truncate text-sm text-muted">{say(alerts[0])[0]}</span>
          </span>
        </button>
      )}
      {open && (
        <Dialog
          title={label}
          onClose={() => setOpen(false)}
          actions={
            <>
              <Button kind="ghost" onClick={() => setOpen(false)}>
                {tr('Not now')}
              </Button>
              <Button onClick={() => (setOpen(false), void fog.dismissDirectoryAlerts())}>{alerts.some((a) => a.k === 'log') ? tr('Start over') : tr('Dismiss')}</Button>
            </>
          }
        >
          <div className="mt-3 space-y-4">
            {alerts.map((a) => (
              <div key={JSON.stringify(a)}>
                <h3 className="font-semibold text-ink">{say(a)[0]}</h3>
                <p className="mt-0.5 text-sm">{say(a)[1]}</p>
              </div>
            ))}
          </div>
        </Dialog>
      )}
    </>
  )
}

function ReleaseHint({ compact = false }: { compact?: boolean }) {
  const seen = useFog((s) => s.settings.seenRelease === fog.RELEASE)
  const [open, setOpen] = useState(false)
  const dismiss = () => { fog.updateSettings({ seenRelease: fog.RELEASE }); setOpen(false) }
  if (seen) return null
  const label = tr('What’s new in Fog {version}', { version: fog.RELEASE })
  return (
    <>
      {compact ? <IconButton icon="sparkle" className="mx-auto text-lamp" label={label} onClick={() => setOpen(true)} /> : (
        <div className="mx-2 mb-2 flex items-center gap-1 rounded-2xl bg-lamp/10 pr-1">
          <button className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl px-3 py-2.5 text-left transition hover:bg-hover" onClick={() => setOpen(true)}>
            <Icon name="sparkle" className="size-5 shrink-0 text-lamp" />
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold">{label}</span>
              <span className="block truncate text-sm text-muted">{tr('Photo editor, albums and more')}</span>
            </span>
          </button>
          <IconButton icon="close" label={tr('Dismiss release notes')} onClick={dismiss} className="size-9 shrink-0" />
        </div>
      )}
      {open && <WhatsNew onClose={dismiss} />}
    </>
  )
}

function Settings({ onClose, onOpen }: { onClose: () => void; onOpen: (panel: 'starred' | 'storage') => void }) {
  const directory = useFog((s) => s.directory)
  const me = useFog((s) => s.me)!
  const profile = useFog((s) => s.profile)
  const settings = useFog((s) => s.settings)
  const [name, setName] = useState(profile.name)
  const [showPhrase, setShowPhrase] = useState(false)
  const [notif, setNotif] = useState(typeof Notification === 'undefined' ? 'denied' : Notification.permission)
  const [dialog, setDialog] = useState<'none' | 'news' | 'logout' | 'username' | 'share' | 'blocked' | 'lock' | 'devices' | 'delete'>('none')
  const devices = useFog((s) => s.devices)
  const [lockOn, setLockOn] = useState(false)
  useEffect(() => void db.lockEnabled().then(setLockOn), [dialog])
  const blocked = useFog((s) => s.blocked)
  const backup = useFog((s) => s.backup)
  const [startOver, setStartOver] = useState(false)
  const file = useRef<HTMLInputElement>(null)
  const saveName = () => name.trim() !== profile.name && fog.setProfile({ name: name.trim() })
  const display = profile.name || (me.username ? `@${me.username}` : tr('You'))
  return (
    <Drawer title={tr('Settings')} onClose={onClose}>
      <div className="flex flex-col items-center pt-2 pb-4 text-center">
        <button onClick={() => file.current?.click()} className="group relative rounded-full" aria-label={tr('Change profile photo')}>
          <Avatar id={me.id} name={display} src={profile.avatar} size={104} />
          <span className="absolute inset-0 grid place-items-center rounded-full bg-black/40 text-white opacity-0 transition group-hover:opacity-100 group-focus-visible:opacity-100">
            <Icon name="camera" className="size-8" />
          </span>
          <span className="absolute right-0 bottom-0 grid size-8 place-items-center rounded-full bg-lamp text-lamp-ink ring-4 ring-panel">
            <Icon name="camera" className="size-4" />
          </span>
        </button>
        <input
          ref={file}
          type="file"
          accept="image/*"
          hidden
          onChange={async (e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (f) fog.setProfile({ avatar: await avatarFrom(f) })
          }}
        />
        {profile.avatar && (
          <button onClick={() => fog.setProfile({ avatar: undefined })} className="mt-2 text-sm text-muted hover:text-danger">
            {tr('Remove photo')}
          </button>
        )}
      </div>
      <button onClick={() => (fog.openSaved(), onClose())} className="mb-3 flex w-full items-center gap-3 rounded-2xl bg-raised p-2.5 text-left transition hover:bg-hover">
        <Avatar id={SAVED} size={40} />
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">{tr('Saved Messages')}</span>
          <span className="block text-sm text-muted">{tr('Notes and files for yourself')}</span>
        </span>
        <Icon name="next" className="size-5 text-muted" />
      </button>
      <div className="mb-3 rounded-2xl bg-raised p-1">
        <Row icon="star" title={tr('Starred messages')} onClick={() => onOpen('starred')} right={<Icon name="next" className="size-5 text-muted" />} />
        <Row icon="storage" title={tr('Storage')} sub={tr('See what takes up space, and clear it')} onClick={() => onOpen('storage')} right={<Icon name="next" className="size-5 text-muted" />} />
      </div>
      <div className="rounded-2xl bg-raised p-1">
        <label className="flex items-center gap-4 rounded-xl px-3 py-2">
          <Icon name="user" className="size-6 shrink-0 text-muted" />
          <div className="min-w-0 flex-1">
            <input
              value={name}
              onChange={(e) => setName(e.target.value.slice(0, 64))}
              onBlur={saveName}
              onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
              placeholder={tr('Add your name')}
              className="w-full bg-transparent text-base text-ink outline-none placeholder:text-muted"
            />
            <p className="text-sm text-muted">{tr('Name')}</p>
          </div>
        </label>
        <Row icon="at" title={me.username ? `@${me.username}` : tr('Set a username')} sub={tr('Username')} onClick={() => setDialog('username')} />
        <Row icon="key" title={<span className="font-mono text-sm">{shortId(me.id)}</span>} sub={tr('Account ID. Tap to copy.')} onClick={() => copy(me.id, tr('Account ID copied'))} />
        <Row icon="qr" title={tr('QR code and invite link')} sub={tr('Let people add you in one tap')} onClick={() => setDialog('share')} />
      </div>
      <p className="mt-2 px-3 text-sm text-muted">{tr('Your name and photo are end-to-end encrypted and only shared with people you message.')}</p>

      <Section title={tr('Appearance')}>
        <div className="px-3 py-2">
          <div className="grid grid-cols-3 gap-1 rounded-xl bg-raised p-1" role="radiogroup" aria-label={tr('Theme')}>
            {(['system', 'light', 'dark'] as const).map((t) => (
              <button
                key={t}
                role="radio"
                aria-checked={settings.theme === t}
                onClick={() => fog.updateSettings({ theme: t })}
                className={`h-9 rounded-lg text-sm font-medium transition ${settings.theme === t ? 'bg-panel shadow-sm dark:bg-hover' : 'text-muted hover:text-ink'}`}
              >
                {{ system: tr('System'), light: tr('Light'), dark: tr('Dark') }[t]}
              </button>
            ))}
          </div>
          <label className="mt-4 flex items-center gap-3">
            <span className="text-sm text-muted">A</span>
            <input
              type="range"
              min={14}
              max={20}
              value={settings.textSize}
              onChange={(e) => fog.updateSettings({ textSize: Number(e.target.value) })}
              className="flex-1 accent-[var(--lamp)]"
              aria-label={tr('Message text size')}
            />
            <span className="text-lg text-muted">A</span>
          </label>
          <div className="fogbank mt-3 flex flex-col gap-1.5 rounded-2xl px-5 py-3">
            <span className="text-msg tail-in relative self-start rounded-[18px] rounded-bl-[4px] bg-in px-3 py-1.5">{tr('Is this text size comfortable?')}</span>
            <span className="text-msg tail-out relative self-end rounded-[18px] rounded-br-[4px] bg-out px-3 py-1.5 text-out-ink">{tr('Just right 👌')}</span>
          </div>
        </div>
        <label className="flex items-center gap-4 px-3 py-3">
          <span className="flex-1">{tr('Language')}</span>
          <select value={chosenLang() ?? ''} onChange={(e) => setLang((e.target.value || null) as Lang | null)} className="h-10 rounded-xl bg-raised px-3 text-sm font-medium outline-none">
            <option value="">{tr('System')}</option>
            {Object.entries(LANGUAGES).map(([code, name]) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </Section>

      <Section title={tr('Notifications')}>
        {fog.isDesktop ? (
          <Row
            icon="bell"
            title={tr('Notifications')}
            sub={tr("Pop up when a message arrives and Fog isn't in front")}
            right={<Toggle label={tr('Notifications')} on={settings.notifications !== false} onChange={(v) => fog.updateSettings({ notifications: v })} />}
          />
        ) : (
          <Row
            icon="bell"
            title={tr('Desktop notifications')}
            sub={notif === 'granted' ? tr('On while Fog is in the background') : notif === 'denied' ? tr('Blocked in your browser settings') : tr('Off')}
            onClick={notif === 'default' ? () => Notification.requestPermission().then(setNotif) : undefined}
            right={notif === 'default' ? <span className="text-sm font-semibold text-lamp">{tr('Turn on')}</span> : undefined}
          />
        )}
        {fog.canWebPush() && notif !== 'denied' && (
          <Row
            icon="bell"
            title={tr('When Fog is closed')}
            sub={tr("Notify me too. Your browser's push service (run by Google, Apple, Mozilla or Microsoft) learns that something arrived and when, not what or from whom.")}
            right={<Toggle label={tr('Notify me when Fog is closed')} on={!!settings.webPush} onChange={(v) => void fog.setWebPush(v).then(() => setNotif(Notification.permission))} />}
          />
        )}
        <Row
          icon="eye"
          title={tr('Message previews')}
          sub={tr("Show who it's from and what they said. Off: just “New message”.")}
          right={<Toggle label={tr('Message previews')} on={settings.previews !== false} onChange={(v) => fog.updateSettings({ previews: v })} />}
        />
        <Row icon="volume" title={tr('Sounds')} sub={tr('Play a sound for new messages')} right={<Toggle label={tr('Sounds')} on={settings.sounds} onChange={(v) => fog.updateSettings({ sounds: v })} />} />
      </Section>

      <Section title={tr('Privacy')}>
        <Row icon="check" title={tr('Read receipts')} sub={tr("Let people see when you've read their messages")} right={<Toggle label={tr('Read receipts')} on={settings.readReceipts} onChange={(v) => fog.updateSettings({ readReceipts: v })} />} />
        <Row icon="pencil" title={tr('Typing indicators')} sub={tr("Show when you're typing")} right={<Toggle label={tr('Typing indicators')} on={settings.typing} onChange={(v) => fog.updateSettings({ typing: v })} />} />
        <Row icon="shield" title={tr('Username checks')} sub={directory.alerts.length ? tr('Something is wrong: see the warning above your chats') : directory.size ? trn(directory.size, 'Checked against the public list of 1 change', 'Checked against the public list of {count} changes', { count: directory.size.toLocaleString() }) : tr('Not checked yet')} />
        <Row icon="lockOn" title={tr('App lock')} sub={lockOn ? tr('On: unlock required to open Fog') : tr('Off')} onClick={() => setDialog('lock')} />
        <Row icon="block" title={tr('Blocked accounts')} sub={blocked.length ? tr('{n} blocked', { n: blocked.length }) : tr('None')} onClick={() => setDialog('blocked')} />
        <Row
          icon="link"
          title={tr('Link previews')}
          sub={tr('When you type a link, your Fog server fetches its preview. Recipients get it inside the encrypted message.')}
          right={<Toggle label={tr('Link previews')} on={settings.linkPreviews} onChange={(v) => fog.updateSettings({ linkPreviews: v })} />}
        />
        <Row
          icon="phone"
          title={tr('Relay all calls')}
          sub={tr('Route calls through your Fog server so the other person never sees your IP address. Calls may be slightly slower.')}
          right={<Toggle label={tr('Relay all calls')} on={settings.relayCalls} onChange={(v) => fog.updateSettings({ relayCalls: v })} />}
        />
      </Section>

      <Section title={tr('Devices')}>
        <Row
          icon="laptop"
          title={tr('Devices')}
          sub={me.main ? (devices.length > 1 ? tr('{count} devices', { count: devices.length }) : tr('Use Fog on your computer too')) : tr('This device is linked to your main device')}
          onClick={() => setDialog('devices')}
        />
      </Section>

      <Section title={tr('Chat backup')}>
        {me.main ? (
          <>
            <Row
              icon="archive"
              title={tr('Back up chats')}
              sub={
                settings.backup === false
                  ? tr('Off. Losing this device means losing your chats.')
                  : backup.busy
                    ? tr('Backing up…')
                    : backup.at
                      ? tr('Last backup {date}', { date: new Date(backup.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) })
                      : tr('Daily, encrypted with your recovery phrase')
              }
              right={<Toggle label={tr('Back up chats')} on={settings.backup !== false} onChange={(v) => fog.updateSettings({ backup: v })} />}
            />
            {backup.restoreFailed && (
              <div className="mx-1 my-2 rounded-2xl bg-danger/10 p-3 text-sm">
                <p className="font-semibold">{tr("Your chat backup couldn't be restored")}</p>
                <p className="mt-1 text-muted">{tr("Fog keeps your old backup and won't make a new one until it's restored, so those chats aren't lost. Check your connection and try again.")}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button className="h-9 px-3 text-sm" onClick={() => void fog.retryRestore()}>
                    {tr('Try again')}
                  </Button>
                  <Button kind="ghost" className="h-9 px-3 text-sm" onClick={() => setStartOver(true)}>
                    {tr('Start over without them')}
                  </Button>
                </div>
              </div>
            )}
            {startOver && (
              <Dialog
                title={tr('Start over without your old chats?')}
                onClose={() => setStartOver(false)}
                actions={
                  <>
                    <Button kind="ghost" onClick={() => setStartOver(false)}>
                      {tr('Cancel')}
                    </Button>
                    <Button kind="danger" onClick={() => (setStartOver(false), void fog.skipRestore())}>
                      {tr('Replace the backup')}
                    </Button>
                  </>
                }
              >
                <p className="text-[15px] text-muted">{tr("Your next backup replaces the old one on the server, and the chats in it can't be brought back after that.")}</p>
              </Dialog>
            )}
            {settings.backup !== false && (!!backup.limit || settings.backupMedia) && (
              <Row
                icon="image"
                title={tr('Back up photos')}
                sub={
                  !settings.backupMedia
                    ? tr('Off. With it on, up to {size} of photos and voice messages come back whenever you restore, not just the last 45 days.', { size: fmtSize(backup.limit ?? 0) })
                    : backup.full
                      ? tr("Full: {size} used. New photos aren't being backed up.", { size: fmtSize(backup.used ?? 0) })
                      : backup.mediaBusy
                        ? tr('Backing up… {used} of {limit} used', { used: fmtSize(backup.used ?? 0), limit: fmtSize(backup.limit ?? 0) })
                        : tr('{used} of {limit} used', { used: fmtSize(backup.used ?? 0), limit: fmtSize(backup.limit ?? 0) })
                }
                right={<Toggle label={tr('Back up photos and voice messages')} on={!!settings.backupMedia} onChange={(v) => fog.updateSettings({ backupMedia: v })} />}
              />
            )}
            {settings.backup !== false && !backup.restoreFailed && <Row icon="upload" title={tr('Back up now')} onClick={() => void fog.backupNow(true)} />}
            <p className="px-3 pt-1 text-sm text-muted">
              {tr("Your messages, contacts and groups, encrypted on this device with a key from your recovery phrase. The server keeps only the latest copy and can't read it. Restore your account with the phrase on a new phone and your chats come back.")}{' '}{settings.backupMedia
                ? tr('So do your photos, voice messages, stickers and GIFs. Videos and other files come back for as long as the server keeps them (45 days).')
                : tr('Photos and files come back for as long as the server keeps them (45 days).')}
            </p>
          </>
        ) : (
          <p className="px-3 text-sm text-muted">{tr('Backups are made by your main device, the one with your recovery phrase.')}</p>
        )}
      </Section>

      {me.main ? (
      <Section title={tr('Recovery phrase')}>
        <p className="px-3 text-sm text-muted">{tr('The only way back into your account on a new device. Never share it.')}</p>
        <div className="relative mx-3 mt-3">
          <p className={`rounded-2xl bg-raised p-4 text-[15px] leading-relaxed ${showPhrase ? '' : 'fogged'}`}>{fog.phrase()}</p>
          {!showPhrase && (
            <button onClick={() => setShowPhrase(true)} className="absolute inset-0 grid place-items-center font-semibold">
              <span className="flex items-center gap-2 rounded-full bg-panel px-4 py-2 shadow">
                <Icon name="eye" className="size-5" />{' '}{tr('Show phrase')}
              </span>
            </button>
          )}
        </div>
      </Section>
      ) : (
        <Section title={tr('Recovery phrase')}>
          <p className="px-3 text-sm text-muted">{tr('Your recovery phrase is on your main device. Linked devices never receive it.')}</p>
        </Section>
      )}

      <Section title={tr('Help')}>
        <Row icon="sparkle" title={tr('What’s new')} sub={tr('Fog {version}', { version: fog.RELEASE })} onClick={() => setDialog('news')} />
        <Row icon="info" title={tr('Fog guide')} sub={tr('Tips and answers, in a chat on this device')} onClick={() => (onClose(), fog.openGuide())} />
        <Row icon="info" title={tr('Privacy policy')} onClick={() => fog.openExternal('https://getfog.org/privacy/')} />
        <Row icon="info" title={tr('Terms of use')} onClick={() => fog.openExternal('https://getfog.org/terms/')} />
      </Section>

      <div className="mt-6">
        <Row icon="out" title={<span className="text-danger">{tr('Log out')}</span>} onClick={() => setDialog('logout')} />
        {me.main && <Row icon="out" title={<span className="text-danger">{tr('Delete account')}</span>} onClick={() => setDialog('delete')} />}
      </div>

      {dialog === 'news' && <WhatsNew onClose={() => (fog.updateSettings({ seenRelease: fog.RELEASE }), setDialog('none'))} />}
      {dialog === 'delete' && (
        <Dialog
          title={tr('Delete your Fog account?')}
          onClose={() => setDialog('none')}
          actions={
            <>
              <Button kind="ghost" onClick={() => setDialog('none')}>
                {tr('Cancel')}
              </Button>
              <Button kind="danger" onClick={() => fog.deleteAccount().catch(() => fog.toast(tr("Couldn't delete your account. Check your connection.")))}>
                {tr('Delete account')}
              </Button>
            </>
          }
        >
          {tr('This permanently removes your account and current chat backup, frees your username, revokes linked devices and clears this device. Recipients can keep their copies.')}
        </Dialog>
      )}

      {dialog === 'logout' && (
        <Dialog
          title={tr('Log out of Fog?')}
          onClose={() => setDialog('none')}
          actions={
            <>
              <Button kind="ghost" onClick={() => setDialog('none')}>
                {tr('Cancel')}
              </Button>
              <Button kind="danger" onClick={fog.logout}>
                {tr('Log out')}
              </Button>
            </>
          }
        >
          {me.main
            ? tr('This erases your keys and messages from this device. You need your recovery phrase to log back in.')
            : tr('This unlinks this device from your account and erases its keys and messages. Your other devices keep working.')}
        </Dialog>
      )}
      {dialog === 'devices' && <DevicesDialog onClose={() => setDialog('none')} />}
      {dialog === 'username' && <UsernameDialog current={me.username ?? ''} onClose={() => setDialog('none')} />}
      {dialog === 'share' && <ShareDialog onClose={() => setDialog('none')} />}
      {dialog === 'lock' && <AppLockDialog onClose={() => setDialog('none')} />}
      {dialog === 'blocked' && (
        <Dialog title={tr('Blocked accounts')} onClose={() => setDialog('none')} actions={<Button onClick={() => setDialog('none')}>{tr('Done')}</Button>}>
          {blocked.length ? (
            <div className="-mx-2 mt-1">
              {blocked.map((id) => (
                <PersonRow key={id} id={id} right={<Button kind="soft" className="h-9 px-3 text-sm" onClick={() => fog.unblock(id)}>{tr('Unblock')}</Button>} />
              ))}
            </div>
          ) : (
            "You haven't blocked anyone. Blocked people can't message or call you, and they aren't told."
          )}
        </Dialog>
      )}
    </Drawer>
  )
}

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60_000)
  return m < 2 ? tr('Active now') : m < 60 ? tr('Active {n} minutes ago', { n: m }) : m < 1440 ? trn(Math.round(m / 60), 'Active 1 hour ago', 'Active {n} hours ago') : trn(Math.round(m / 1440), 'Active 1 day ago', 'Active {n} days ago')
}
const deviceLabel = (d: fog.DeviceInfo) => d.name || (d.main ? tr('Main device') : tr('Device {id}', { id: d.id }))

function DevicesDialog({ onClose }: { onClose: () => void }) {
  const me = useFog((s) => s.me)!
  const devices = useFog((s) => s.devices)
  const [linking, setLinking] = useState(false)
  const [unlink, setUnlink] = useState<fog.DeviceInfo | null>(null)
  const [taking, setTaking] = useState(false)
  useEffect(() => void fog.loadDevices(), [])
  if (linking) return <LinkDeviceDialog onClose={() => setLinking(false)} />
  if (taking) return <MainDeviceDialog onClose={() => setTaking(false)} />
  if (unlink)
    return (
      <Dialog
        title={unlink.id === me.device ? tr('Unlink this device?') : tr('Unlink {device}?', { device: deviceLabel(unlink) })}
        onClose={() => setUnlink(null)}
        actions={
          <>
            <Button kind="ghost" onClick={() => setUnlink(null)}>
              {tr('Cancel')}
            </Button>
            <Button kind="danger" onClick={() => fog.unlinkDevice(unlink.id).then(() => setUnlink(null), () => fog.toast(tr("Couldn't unlink. Check your connection.")))}>
              {tr('Unlink')}
            </Button>
          </>
        }
      >
        {unlink.id === me.device ? tr('This device is signed out and everything Fog stored on it is erased.') : tr("It's signed out right away and can't get back in without being linked again.")}
      </Dialog>
    )
  const canAdd = me.main && devices.length < 5
  return (
    <Dialog
      title={tr('Devices')}
      onClose={onClose}
      actions={
        <>
          <Button kind="ghost" onClick={onClose}>
            {tr('Done')}
          </Button>
          {canAdd && <Button onClick={() => setLinking(true)}>{tr('Link a device')}</Button>}
          {!me.main && <Button onClick={() => setTaking(true)}>{tr('Make this main')}</Button>}
        </>
      }
    >
      <div className="-mx-2 mt-2">
        {devices.map((d) => (
          <div key={d.id} className="flex items-center gap-3 rounded-xl px-2 py-2.5">
            <span className="grid size-10 shrink-0 place-items-center rounded-full bg-raised text-ink">
              <Icon name="laptop" className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-ink">
                {deviceLabel(d)}
                {d.main && <span className="ml-2 rounded-full bg-lamp/20 px-2 py-0.5 text-xs font-semibold text-out-accent">{tr('Main')}</span>}
              </p>
              <p className="text-sm">{d.id === me.device ? tr('This device') : !d.ready ? tr('Setting up…') : ago(d.seen)}</p>
            </div>
            {!d.main && (me.main || d.id === me.device) && (
              <Button kind="soft" className="h-9 px-3 text-sm" onClick={() => setUnlink(d)}>
                {tr('Unlink')}
              </Button>
            )}
          </div>
        ))}
      </div>
      <p className="mt-3 text-sm">
        {me.main
          ? tr('Link a browser or the desktop app. Each device gets your chat history and its own encryption keys, and works even when this one is offline. To make another device the main one, open Devices in its settings.')
          : tr('Only your main device, the one with your recovery phrase, can link or unlink other devices.')}
      </p>
    </Dialog>
  )
}

/** Linked device: take over as the main one, with the recovery phrase. */
function MainDeviceDialog({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const old = useFog((s) => s.devices).find((d) => d.main)
  const submit = async () => {
    setBusy(true)
    setErr('')
    try {
      await fog.becomeMain(text.toLowerCase())
      fog.toast(tr('This is your main device now.'))
      onClose()
    } catch (e) {
      setErr(
        { wrong_phrase: tr('Those words belong to a different account.'), old_server: tr('This Fog server needs updating before you can change your main device.') }[(e as Error).message] ??
          tr("Couldn't change your main device. Check your connection and try again."),
      )
      setBusy(false)
    }
  }
  return (
    <Dialog
      title={tr('Make this your main device?')}
      onClose={onClose}
      actions={
        <>
          <Button kind="ghost" onClick={onClose}>
            {tr('Cancel')}
          </Button>
          <Button disabled={busy || !fog.validPhrase(text.toLowerCase())} onClick={() => void submit()}>
            {busy ? tr('Changing…') : tr('Make main')}
          </Button>
        </>
      }
    >
      <p>
        {tr("Enter your 24-word recovery phrase. Your main device shows it in Settings. It isn't sent anywhere. From then on this device links and unlinks the others and makes your chat backups; the next one replaces your last. The old main device stays linked, but forgets the phrase.")}
      </p>
      <PhraseInput value={text} onChange={setText} />
      {err && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {err}
        </p>
      )}
    </Dialog>
  )
}

const linkError = (e: string) =>
  ({
    too_many_devices: tr("You've linked as many devices as you can (5). Unlink one first."),
    gone: tr('That code expired. Show a new one on the other device.'),
    timeout: tr("The other device didn't finish setting up. Check it's online and try again."),
    main_only: tr('Only your main device can link devices.'),
    bad_code: tr("That isn't a Fog link code."),
    old_code: tr('Update Fog on the new device, then show a new code.'),
    old_server: tr('This Fog server needs updating before it can link devices.'),
    bad_kem: tr("That code doesn't match what the server passed on. Nothing was sent. Show a new code and try again."),
    cancelled: tr('Linking cancelled. Nothing was sent.'),
  })[e] ?? tr("Couldn't link that device. Check your connection and try again.")

/** Main device: scan (or paste) the new device's code, send it the account and chat history. */
function LinkDeviceDialog({ onClose }: { onClose: () => void }) {
  const [step, setStep] = useState<'scan' | 'confirm' | 'hello' | 'check' | 'sending' | 'waiting' | 'done'>('scan')
  const [err, setErr] = useState<string | null>(null)
  const [paste, setPaste] = useState('')
  const [typing, setTyping] = useState(false)
  const [pending, setPending] = useState('')
  const [check, setCheck] = useState<{ code: string; answer: (ok: boolean) => void } | null>(null)
  // Closing the dialog mid-check counts as "doesn't match", so nothing is sent.
  useEffect(() => () => check?.answer(false), [check])
  const scanned = async (code: string): Promise<string | null> => {
    setErr(null)
    if (!fog.parseLinkCode(code)) return (setErr(linkError('bad_code')), linkError('bad_code'))
    setPending(code)
    setStep('confirm')
    return null
  }
  const run = async (code: string) => {
    setStep('hello')
    try {
      await fog.linkDevice(code, setStep, (c) => new Promise<boolean>((answer) => (setCheck({ code: c, answer }), setStep('check'))))
      setStep('done')
      return null
    } catch (e) {
      const m = linkError((e as Error).message)
      setStep('scan')
      setErr(m)
      return m
    }
  }
  const busy = step === 'hello' || step === 'sending' || step === 'waiting'
  if (step === 'check' && check)
    return (
      <Dialog
        title={tr('Check the code')}
        onClose={() => check.answer(false)}
        actions={
          <>
            <Button kind="ghost" onClick={() => check.answer(false)}>
              {tr("It doesn't match")}
            </Button>
            <Button onClick={() => check.answer(true)}>{tr('It matches')}</Button>
          </>
        }
      >
        <p>{tr("The new device should be showing this code. Only continue if it's on a device in front of you. Nothing has been sent yet.")}</p>
        <p className="mt-4 text-center font-mono text-3xl font-semibold tracking-wider text-ink tabular-nums">{check.code}</p>
      </Dialog>
    )
  if (step === 'confirm')
    return (
      <Dialog
        title={tr('Link this device?')}
        onClose={onClose}
        actions={
          <>
            <Button kind="ghost" onClick={onClose}>
              {tr('Cancel')}
            </Button>
            <Button onClick={() => void run(pending)}>{tr('Link device')}</Button>
          </>
        }
      >
        {tr("It will be able to read all your messages, including your chat history, and send messages as you. Only link a device you own and can see right now. If someone sent you this code, don't continue.")}
      </Dialog>
    )
  return (
    <Dialog
      title={step === 'done' ? tr('Device linked') : tr('Link a device')}
      onClose={busy ? () => {} : onClose}
      actions={
        step === 'done' ? (
          <Button onClick={onClose}>{tr('Done')}</Button>
        ) : (
          <Button kind="ghost" onClick={onClose} disabled={busy}>
            {tr('Cancel')}
          </Button>
        )
      }
    >
      {step === 'scan' && (
        <>
          <p>{tr('On the new device, choose “Link to an existing account” and scan the code it shows.')}</p>
          {/* Typing the code instead: the camera makes way for the keyboard (and stays away while
              there's a code in the box, so the Link button doesn't jump as the keyboard closes). */}
          {canScan && !typing && !paste && <QrScanner onCode={scanned} />}
          <form
            className="mt-4 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              void scanned(paste)
            }}
          >
            <input
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
              onFocus={() => setTyping(true)}
              onBlur={() => setTyping(false)}
              placeholder={canScan ? tr('Or paste the code') : tr('Paste the code from the new device')}
              aria-label={tr('Link code')}
              className="min-w-0 flex-1 rounded-xl border border-line bg-raised px-3 py-2 text-base text-ink outline-none focus:border-lamp"
            />
            <Button disabled={!paste.trim()} className="h-10 px-4">
              {tr('Link')}
            </Button>
          </form>
          {err && (
            <p role="alert" className="mt-3 text-sm text-danger">
              {err}
            </p>
          )}
        </>
      )}
      {busy && (
        <div className="flex flex-col items-center py-8 text-center">
          <Spinner />
          <p role="status" className="mt-4 font-medium text-ink">
            {step === 'hello' ? tr('Connecting to the new device…') : step === 'sending' ? tr('Sending your chats, end-to-end encrypted…') : tr('Finishing up on the new device…')}
          </p>
        </div>
      )}
      {step === 'done' && <p>{tr('Your new device is ready. Messages now arrive on all your devices.')}</p>}
    </Dialog>
  )
}

function UsernameDialog({ current, onClose }: { current: string; onClose: () => void }) {
  const u = useUsername(current)
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true)
    try {
      await fog.claimUsername(u.name)
      fog.toast(tr("You're now @{name}", { name: u.name }))
      onClose()
    } catch {
      u.setStatus('taken')
      setBusy(false)
    }
  }
  return (
    <Dialog
      title={tr('Username')}
      onClose={onClose}
      actions={
        <>
          <Button kind="ghost" onClick={onClose}>
            {tr('Cancel')}
          </Button>
          <Button onClick={save} disabled={u.status !== 'available' || busy}>
            {tr('Save')}
          </Button>
        </>
      }
    >
      <div className="mt-2">{u.field}</div>
    </Dialog>
  )
}

// ---------- new chat / group ----------
const UNPROVEN = tr("Fog couldn't confirm whose username this is, so it isn't showing anyone. Ask them for their invite link or QR code instead.")
/** Look someone up by @username or account id as you type. */
function usePeerSearch(q: string) {
  const [res, setRes] = useState<{ id: string; username: string | null } | 'none' | 'unproven' | 'loading' | null>(null)
  useEffect(() => {
    if (q.trim().replace(/^@/, '').length < 3) return setRes(null)
    setRes('loading')
    const t = setTimeout(() => fog.findPeer(q).then(setRes, (e) => setRes(e instanceof fog.UnprovenError ? 'unproven' : 'none')), 350)
    return () => clearTimeout(t)
  }, [q])
  return res
}

function PersonRow({ id, sub, onClick, right }: { id: string; sub?: string; onClick?: () => void; right?: ReactNode }) {
  const p = useFog((s) => s.people[id])
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag onClick={onClick} className={`fade-in flex w-full items-center gap-3 rounded-2xl p-2.5 text-left ${onClick ? 'transition hover:bg-hover' : ''}`}>
      <Avatar id={id} name={personName(id, p)} src={p?.avatar} size={46} />
      <div className="min-w-0 flex-1">
        <p className="truncate font-semibold">{personName(id, p)}</p>
        <p className="truncate text-sm text-muted">{sub ?? (p?.name && p.username ? `@${p.username}` : shortId(id))}</p>
      </div>
      {right}
    </Tag>
  )
}

function NewChat({ onClose, onGroup }: { onClose: () => void; onGroup: () => void }) {
  const me = useFog((s) => s.me)!
  const [q, setQ] = useState('')
  const [dialog, setDialog] = useState<'none' | 'scan' | 'share'>('none')
  const res = usePeerSearch(q)
  return (
    <Drawer title={tr('New chat')} onClose={onClose}>
      {(close) => {
        const found = typeof res === 'object' && res ? res : null
        return (
          <>
            <form onSubmit={(e) => (e.preventDefault(), found && found.id !== me.id && (fog.startChat(found.id), close()))}>
              <div className="flex h-12 items-center gap-2 rounded-xl border border-line bg-raised px-3 focus-within:border-lamp">
                <Icon name="search" className="size-5 text-muted" />
                <input
                  value={q}
                  onChange={(e) => {
                    const join = fog.readJoinUrl(e.target.value)
                    if (join) return void fog.openJoinLink(join), close()
                    setQ(e.target.value)
                  }}
                  autoFocus
                  spellCheck={false}
                  autoCapitalize="none"
                  placeholder={tr('Username or account ID')}
                  className="w-full bg-transparent text-base text-ink outline-none placeholder:text-muted"
                />
              </div>
            </form>
            <div className="mt-3">
              {res === 'loading' && (
                <p className="flex items-center gap-2 px-3 text-sm text-muted">
                  <Spinner />{' '}{tr('Searching')}
                </p>
              )}
              {res === 'unproven' && <p className="px-3 text-sm text-danger">{UNPROVEN}</p>}
              {res === 'none' && <p className="px-3 text-sm text-muted">{tr('Nobody found with that username or account ID.')}</p>}
              {found && (found.id === me.id ? <p className="px-3 text-sm text-muted">{tr("That's your own account.")}</p> : <PersonRow id={found.id} onClick={() => (fog.startChat(found.id), close())} />)}
            </div>
            {res === null && (
              <>
                {(
                  [
                    ['users', tr('New group'), onGroup],
                    ...(canScan ? [['qr', tr('Scan a QR code'), () => setDialog('scan')]] : []),
                    ['link', tr('Share my invite link'), () => setDialog('share')],
                  ] as [string, string, () => void][]
                ).map(([icon, label, fn]) => (
                  <button key={label} onClick={fn} className="mt-1 flex w-full items-center gap-4 rounded-2xl p-2.5 text-left transition hover:bg-hover">
                    <span className="grid size-[46px] place-items-center rounded-full bg-lamp/20 text-lamp">
                      <Icon name={icon} />
                    </span>
                    <span className="font-semibold">{label}</span>
                  </button>
                ))}
                <div className="mt-4 rounded-2xl bg-raised p-4">
                  <p className="font-semibold">{tr('Invite someone')}</p>
                  <p className="mt-1 text-sm text-muted">{me.username ? tr('Share your username so people can start a chat with you.') : tr('Share your account ID so people can start a chat with you.')}</p>
                  <button
                    onClick={() => copy(me.username ? `@${me.username}` : me.id, me.username ? tr('Username copied') : tr('Account ID copied'))}
                    className="mt-3 flex w-full items-center gap-2 rounded-xl bg-panel px-3 py-2.5 text-left transition hover:bg-hover"
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">{me.username ? `@${me.username}` : me.id}</span>
                    <Icon name="copy" className="size-5 text-muted" />
                  </button>
                </div>
              </>
            )}
            {dialog === 'scan' && (
              <ScanDialog
                onClose={() => setDialog('none')}
                onCode={async (raw) => {
                  const join = fog.readJoinUrl(raw)
                  if (join) return void fog.openJoinLink(join), close(), null
                  const id = /#add=([A-Za-z0-9_-]{43})/.exec(raw)?.[1]
                  if (!id) return tr("That isn't a Fog invite code.")
                  try {
                    await fog.findPeer(id)
                    fog.startChat(id)
                    close()
                    return null
                  } catch {
                    return tr("That code doesn't match any Fog account.")
                  }
                }}
              />
            )}
            {dialog === 'share' && <ShareDialog onClose={() => setDialog('none')} />}
          </>
        )
      }}
    </Drawer>
  )
}

// Any device with a camera. (Browsers without a built-in QR reader, like iPhones, load a decoder.)
const canScan = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia

/** Your account as a QR code + invite link. The link only contains your public account id. */
function ShareDialog({ onClose }: { onClose: () => void }) {
  const me = useFog((s) => s.me)!
  const profile = useFog((s) => s.profile)
  return (
    <LinkDialog
      title={tr('Add me on Fog')}
      link={fog.inviteLink()}
      name={profile.name || (me.username ? `@${me.username}` : shortId(me.id))}
      sub={me.username && profile.name ? `@${me.username}` : undefined}
      note={tr('Scanning this opens a chat with you. It only contains your public account ID.')}
      onClose={onClose}
    />
  )
}

/** A link as a QR code, to scan, share or copy. */
function LinkDialog({ title, link, name, sub, note, onClose }: { title: string; link: string; name: string; sub?: string; note: string; onClose: () => void }) {
  // The logo covers some of the code, so it needs error correction; a long link needs bigger squares more.
  const qr = useMemo(() => `data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(link, { ecc: link.length > 120 ? 'M' : 'H', border: 2, blackColor: '#15202b', whiteColor: '#ffffff' }))}`, [link])
  return (
    <Dialog
      title={title}
      onClose={onClose}
      actions={
        <>
          {navigator.share && (
            <Button kind="ghost" onClick={() => navigator.share({ title, url: link }).catch(() => {})}>
              {tr('Share')}
            </Button>
          )}
          <Button onClick={() => copy(link, tr('Invite link copied'))}>{tr('Copy link')}</Button>
        </>
      }
    >
      <div className="mt-2 flex flex-col items-center">
        <div className="relative rounded-3xl bg-white p-3 shadow-inner">
          <img src={qr} alt={tr('QR code for your invite link')} className="size-56" />
          <img src="/icon.svg" alt="" className="absolute top-1/2 left-1/2 size-10 -translate-x-1/2 -translate-y-1/2 rounded-xl ring-4 ring-white" />
        </div>
        <p className="mt-3 font-semibold text-ink">{name}</p>
        {sub && <p className="text-sm">{sub}</p>}
        <p className="mt-2 text-center text-sm">{note}</p>
      </div>
    </Dialog>
  )
}

// ---------- group invite links ----------
/** Opened a group's invite link: who's behind it, and what joining means. */
function JoinDialog({ j }: { j: NonNullable<fog.State['joining']> }) {
  const person = useFog((s) => s.people[j.by])
  const asked = useFog((s) => s.joins.some((x) => x.r === j.r))
  const [busy, setBusy] = useState(false)
  const join = async () => {
    setBusy(true)
    try {
      await fog.joinGroup(j)
      fog.closeJoinLink()
    } catch {
      setBusy(false)
      fog.toast(tr("Couldn't ask to join. Check your connection."))
    }
  }
  return (
    <Dialog
      title={j.name ? tr('Join “{name}”?', { name: j.name }) : tr('Join this group?')}
      onClose={fog.closeJoinLink}
      actions={
        <>
          <Button kind="ghost" onClick={fog.closeJoinLink}>{tr('Cancel')}</Button>
          <Button disabled={busy} onClick={join}>{busy ? <Spinner /> : asked ? tr('Ask again') : tr('Join')}</Button>
        </>
      }
    >
      <div className="-mx-2 text-ink"><PersonRow id={j.by} sub={person?.username ? `@${person.username} · ${tr('Made this link')}` : tr('Made this link')} /></div>
      <p className="mt-2">{tr("Their device lets you in, so it can take a while if they're offline. Members will see your name and photo.")}</p>
    </Dialog>
  )
}

const DAY = 86_400_000
/** An admin's own links into a group: make, share and turn off. */
function GroupLinks({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const [making, setMaking] = useState(false)
  const [days, setDays] = useState(7)
  const [max, setMax] = useState(0)
  const [ask, setAsk] = useState(false)
  const [showing, setShowing] = useState<fog.GroupLink | null>(null)
  const links = (chat.links ?? []).filter((l) => fog.linkWorks(l, Date.now())).reverse()
  const about = (l: fog.GroupLink) =>
    [l.exp ? tr('Until {date}', { date: new Date(l.exp).toLocaleDateString([], { day: 'numeric', month: 'short' }) }) : tr('No end date'), l.max ? tr('{n} of {max} used', { n: l.used.length, max: l.max }) : trn(l.used.length, '1 person joined', '{n} people joined'), l.ask && tr('needs approval')].filter(Boolean).join(' · ')
  if (showing) return <LinkDialog title={tr('Invite to group')} link={fog.groupLink(chat.id, showing)} name={chatTitle(chat)} sub={about(showing)} note={tr('Anyone with this link can ask to join. One of your devices has to be online to let them in.')} onClose={() => setShowing(null)} />
  if (making) {
    const select = 'h-10 rounded-xl bg-raised px-3 text-sm font-medium text-ink outline-none focus-visible:ring-2 focus-visible:ring-lamp/50'
    return (
      <Dialog
        title={tr('New invite link')}
        onClose={() => setMaking(false)}
        actions={
          <>
            <Button kind="ghost" onClick={() => setMaking(false)}>{tr('Cancel')}</Button>
            <Button onClick={() => (setShowing(fog.addGroupLink(chat.id, { exp: days ? Date.now() + days * DAY : undefined, max: max || undefined, ask: ask || undefined })), setMaking(false))}>{tr('Create link')}</Button>
          </>
        }
      >
        <div className="mt-3 space-y-3 text-ink">
          <label className="flex items-center justify-between gap-3">
            {tr('Works for')}
            <select value={days} onChange={(e) => setDays(+e.target.value)} className={select}>
              {[1, 7, 30].map((d) => <option key={d} value={d}>{trn(d, '1 day', '{n} days')}</option>)}
              <option value={0}>{tr('No end date')}</option>
            </select>
          </label>
          <label className="flex items-center justify-between gap-3">
            {tr('How many can join')}
            <select value={max} onChange={(e) => setMax(+e.target.value)} className={select}>
              <option value={0}>{tr('No limit')}</option>
              {[1, 5, 10, 25, 50].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <div className="flex items-center justify-between gap-3">
            {tr('Approve each person')}
            <Toggle label={tr('Approve each person')} on={ask} onChange={setAsk} />
          </div>
        </div>
      </Dialog>
    )
  }
  return (
    <Dialog
      title={tr('Invite links')}
      onClose={onClose}
      actions={
        <>
          <Button kind="ghost" onClick={onClose}>{tr('Done')}</Button>
          {links.length < fog.MAX_LINKS && <Button onClick={() => setMaking(true)}>{tr('New link')}</Button>}
        </>
      }
    >
      <p>{tr('Links you made for this group. Your devices check them and let people in, so one of them has to be online.')}</p>
      <ul className="scroll-thin -mx-2 mt-2 max-h-[45dvh] overflow-y-auto text-ink">
        {links.map((l) => (
          <li key={l.k} className="flex items-center gap-1 rounded-xl px-2 py-1.5">
            <span className="min-w-0 flex-1 text-[15px]">{about(l)}</span>
            <IconButton icon="qr" label={tr('Show link')} onClick={() => setShowing(l)} />
            <IconButton icon="copy" label={tr('Copy link')} onClick={() => copy(fog.groupLink(chat.id, l), tr('Invite link copied'))} />
            <IconButton icon="trash" label={tr('Turn off link')} onClick={() => (fog.stopGroupLink(chat.id, l.k), fog.toast(tr('Link turned off')))} />
          </li>
        ))}
      </ul>
    </Dialog>
  )
}

/** Camera QR scanner. `onCode` returns an error to show, or null when the code was handled. */
function ScanDialog({ onClose, onCode, title = tr('Scan a QR code'), hint = tr('Point your camera at a Fog QR code.') }: { onClose: () => void; onCode: (raw: string) => Promise<string | null>; title?: string; hint?: string }) {
  return (
    <Dialog title={title} onClose={onClose} actions={<Button kind="ghost" onClick={onClose}>{tr('Cancel')}</Button>}>
      <QrScanner onCode={onCode} hint={hint} />
    </Dialog>
  )
}

/** Live camera QR scanner. `onCode` returns an error to show (and keeps scanning), or null when done. */
function QrScanner({ onCode, hint = tr('Point your camera at the code.') }: { onCode: (raw: string) => Promise<string | null>; hint?: string }) {
  const video = useRef<HTMLVideoElement>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let stream: MediaStream | undefined
    let stop = false
    ;(async () => {
      try {
        const detect = await qrReader()
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
        if (stop) return stream.getTracks().forEach((t) => t.stop())
        video.current!.srcObject = stream
        await video.current!.play()
        let last = ''
        while (!stop) {
          const raw = await detect(video.current!).catch(() => null)
          if (raw && raw !== last) {
            last = raw
            const e = await onCode(raw)
            if (!e) break
            setErr(e)
          }
          await new Promise((r) => setTimeout(r, 250))
        }
      } catch {
        setErr(tr('Fog needs camera access to scan a code.'))
      }
    })()
    return () => {
      stop = true
      stream?.getTracks().forEach((t) => t.stop())
    }
  }, [])
  return (
    <>
      <div className="relative mt-3 aspect-square overflow-hidden rounded-3xl bg-black">
        <video ref={video} playsInline muted className="size-full object-cover" />
        <div className="pointer-events-none absolute inset-10 rounded-3xl border-4 border-white/80 shadow-[0_0_0_999px_rgba(0,0,0,0.35)]" />
      </div>
      <p className={`mt-3 text-center text-sm ${err ? 'text-danger' : ''}`}>{err ?? hint}</p>
    </>
  )
}

/**
 * Read a QR code from the camera. Chrome and Android have a built-in reader; iPhones, Safari and
 * Firefox don't, so they get jsQR, loaded only then.
 */
async function qrReader(): Promise<(v: HTMLVideoElement) => Promise<string | null>> {
  if ('BarcodeDetector' in window) {
    const d = new (window as any).BarcodeDetector({ formats: ['qr_code'] })
    return async (v) => (await d.detect(v))[0]?.rawValue ?? null
  }
  const { default: jsQR } = await import('jsqr')
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  return async (v) => {
    if (!v.videoWidth) return null
    // A smaller frame decodes faster and is plenty for a code filling the frame.
    const scale = Math.min(1, 640 / v.videoWidth)
    canvas.width = Math.round(v.videoWidth * scale)
    canvas.height = Math.round(v.videoHeight * scale)
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height)
    return jsQR(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)?.data || null
  }
}

/** Pick people: your existing contacts plus anyone found by username or account id. */
function PeoplePicker({ picked, setPicked, exclude = [] }: { picked: string[]; setPicked: (f: (p: string[]) => string[]) => void; exclude?: string[] }) {
  const chats = useFog((s) => s.chats)
  const people = useFog((s) => s.people)
  const me = useFog((s) => s.me)!
  const [q, setQ] = useState('')
  const res = usePeerSearch(q)
  const contacts = Object.values(chats)
    .filter((c) => !c.group && !fog.isLocalChat(c.id) && c.id !== me.id && !exclude.includes(c.id) && !fog.isBlocked(c.id))
    .map((c) => c.id)
    .filter((id) => !q || `${personName(id, people[id])}\n${people[id]?.name ?? ''}`.toLowerCase().includes(q.toLowerCase().replace(/^@/, '')))
  const found = typeof res === 'object' && res && res.id !== me.id && !fog.isBlocked(res.id) && !exclude.includes(res.id) && !contacts.includes(res.id) ? res.id : null
  const room = fog.MAX_GROUP - (exclude.length || 1)
  const toggle = (id: string) => {
    if (!picked.includes(id) && picked.length >= room) return fog.toast(tr('Groups can have up to {max} members', { max: fog.MAX_GROUP }))
    setPicked((p) => p.includes(id) ? p.filter((x) => x !== id) : [...p, id])
  }
  const check = (id: string) => (
    <span className={`grid size-6 place-items-center rounded-full border-2 transition ${picked.includes(id) ? 'border-lamp bg-lamp text-lamp-ink' : 'border-muted/50'}`}>{picked.includes(id) && <Icon name="check" className="size-4" />}</span>
  )
  return (
    <>
      <div className="mb-2 flex items-center justify-between px-1 text-sm text-muted" role="status">
        <span>{tr('{n} selected', { n: picked.length })}</span>
        <span>{trn(Math.max(0, room - picked.length), '1 place left', '{n} places left')}</span>
      </div>
      {picked.length > 0 && (
        <div className="scroll-thin mb-2 flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
          {picked.map((id) => (
            <button key={id} onClick={() => toggle(id)} className="pop flex items-center gap-1.5 rounded-full bg-lamp/20 py-1 pr-2.5 pl-1 text-sm font-medium" aria-label={tr('Remove {name}', { name: personName(id, people[id]) })}>
              <Avatar id={id} name={personName(id, people[id])} src={people[id]?.avatar} size={22} />
              {personName(id, people[id])}
              <Icon name="close" className="size-3.5 text-muted" />
            </button>
          ))}
        </div>
      )}
      <div className="flex h-12 items-center gap-2 rounded-xl border border-line bg-raised px-3 focus-within:border-lamp">
        <Icon name="search" className="size-5 text-muted" />
        <input value={q} onChange={(e) => setQ(e.target.value)} autoFocus spellCheck={false} autoCapitalize="none" placeholder={tr('Search contacts or a username')} className="w-full bg-transparent text-base text-ink outline-none placeholder:text-muted" />
      </div>
      <div className="mt-2">
        {found && <PersonRow id={found} onClick={() => (toggle(found), setQ(''))} right={check(found)} />}
        {contacts.map((id) => (
          <PersonRow key={id} id={id} onClick={() => toggle(id)} right={check(id)} />
        ))}
        {!contacts.length && !found && <p className="px-3 py-4 text-sm text-muted">{res === 'loading' ? tr('Searching…') : res === 'unproven' ? UNPROVEN : tr('Type a username or paste an account ID to add someone.')}</p>}
      </div>
    </>
  )
}

const groupError = (e: unknown) => fog.toast(e instanceof db.StorageError ? tr("Couldn't save the group. Check your device storage.") : e instanceof Error ? e.message : tr("Couldn't update this group"))

function NewGroup({ onClose }: { onClose: () => void }) {
  const [picked, setPicked] = useState<string[]>([])
  const [step, setStep] = useState<1 | 2>(1)
  const [name, setName] = useState('')
  const [avatar, setAvatar] = useState<string>()
  const file = useRef<HTMLInputElement>(null)
  const [creating, setCreating] = useState(false)
  const create = async (close: () => void) => {
    if (!name.trim() || creating) return
    setCreating(true)
    try {
      await fog.createGroup(name.trim(), picked, avatar)
      close()
    } catch (e) {
      groupError(e)
      setCreating(false)
    }
  }
  return (
    <Drawer
      title={step === 1 ? tr('Add members') : tr('New group')}
      onClose={onClose}
      actions={
        step === 1 && (
          <Button className="h-9 px-4 text-sm" disabled={!picked.length} onClick={() => setStep(2)}>
            {tr('Next')}
          </Button>
        )
      }
    >
      {(close) =>
        step === 1 ? (
          <PeoplePicker picked={picked} setPicked={setPicked} />
        ) : (
          <div className="fade-in">
            <div className="flex items-center gap-4 py-2">
              <button onClick={() => file.current?.click()} aria-label={tr('Group photo')} className="relative grid size-20 shrink-0 place-items-center overflow-hidden rounded-full bg-lamp/20 text-lamp">
                {avatar ? <img src={avatar} alt="" className="size-full object-cover" /> : <Icon name="camera" className="size-8" />}
              </button>
              <input ref={file} type="file" accept="image/*" hidden onChange={async (e) => e.target.files?.[0] && setAvatar(await avatarFrom(e.target.files[0]))} />
              <input
                value={name}
                onChange={(e) => setName(e.target.value.slice(0, 64))}
                autoFocus
                placeholder={tr('Group name')}
                onKeyDown={(e) => e.key === 'Enter' && void create(close)}
                className="h-12 min-w-0 flex-1 border-b-2 border-line bg-transparent text-lg text-ink outline-none focus:border-lamp"
              />
            </div>
            <Button className="mt-5 w-full" disabled={!name.trim() || creating} onClick={() => void create(close)}>
              {creating ? tr('Creating…') : tr('Create group')}
            </Button>
            <p className="mt-3 text-center text-xs text-muted">{tr('Messages are end-to-end encrypted.')}{picked.length + 1 > fog.PAIRWISE_LIMIT && ' ' + tr('Everyone needs Fog 0.7 or later to join a large group.')}</p>
            <p className="mt-4 px-1 text-sm font-semibold text-lamp">{tr('{n} members', { n: picked.length + 1 })}</p>
            {picked.map((id) => (
              <PersonRow key={id} id={id} />
            ))}
          </div>
        )
      }
    </Drawer>
  )
}

// ---------- group membership ----------
type MemberAction = 'promote' | 'demote' | 'transfer' | 'remove'
function MemberDialog({ chat, member, action, onClose }: { chat: Chat; member: string; action: MemberAction; onClose: () => void }) {
  const person = useFog((s) => s.people[member])
  const name = personName(member, person)
  const [title, text, label] = {
    promote: [tr('Make admin?'), tr('{name} will be able to add and remove members and change the group name and photo. Only the owner can change roles.', { name }), tr('Make admin')],
    demote: [tr('Remove admin privileges?'), tr('{name} will stay in the group as a member.', { name }), tr('Make member')],
    transfer: [tr('Transfer ownership?'), tr('{name} will become the owner of “{chat}”. You’ll stay as a regular member. Only the new owner can transfer it back.', { name, chat: chatTitle(chat) }), tr('Transfer')],
    remove: [tr('Remove from group?'), tr('{name} will keep their chat history and stop receiving messages once everyone has the new member list.', { name }), tr('Remove')],
  }[action]
  const change = () => {
    const patch = action === 'remove' ? { remove: [member] } : { [action]: member }
    void fog.updateGroup(chat.id, patch).catch(groupError)
    onClose()
  }
  return (
    <Dialog title={title} onClose={onClose} actions={
      <>
        <Button kind="ghost" onClick={onClose}>{tr('Cancel')}</Button>
        <Button kind={action === 'promote' ? 'primary' : 'danger'} onClick={change}>{label}</Button>
      </>
    }>
      <div className="mb-3 flex items-center gap-3 rounded-2xl bg-raised p-3">
        <Avatar id={member} name={name} src={person?.avatar} size={42} />
        <div className="min-w-0">
          <p className="truncate font-semibold text-ink">{name}</p>
          <p className="truncate text-sm">{person?.username ? `@${person.username} · ` : ''}{shortId(member)}</p>
        </div>
      </div>
      {text}
      {!chat.group?.grant && (action === 'transfer' || action === 'promote') && (
        <p className="mt-3 text-sm">{tr('This upgrades the group to Fog 0.7. Older apps may show a removal notice. Members should keep the chat and update Fog to restore access.')}</p>
      )}
    </Dialog>
  )
}

/** Keep role ordering and matching consistent across both member pickers. */
function useMembers(chat: Chat, query: string, excludeSelf = false) {
  const people = useFog((s) => s.people)
  const me = useFog((s) => s.me!.id)
  const g = chat.group!
  return useMemo(() => {
    const rank = (m: string) => m === g.owner ? 0 : g.admins?.includes(m) ? 1 : 2
    const terms = fog.searchTerms(query.trim().replace(/^@/, ''))
    const name = (m: string) => personName(m, people[m])
    const all = fog.activeMembers(g).filter((m) => !excludeSelf || m !== me)
      .sort((a, b) => rank(a) - rank(b) || name(a).localeCompare(name(b), undefined, { sensitivity: 'base', numeric: true }))
    const matches = !terms.length ? all : all.filter((m) => {
      const label = fog.fold(`${name(m)} ${people[m]?.username ?? ''} ${m}`)
      return terms.every((t) => label.includes(t))
    })
    return { all, matches }
  }, [g, query, me, people, excludeSelf])
}

function MemberSearch({ value, set }: { value: string; set: (s: string) => void }) {
  return (
    <div className="mt-3 mb-2 flex h-11 items-center gap-2 rounded-xl bg-raised px-3 focus-within:ring-1 focus-within:ring-lamp">
      <Icon name="search" className="size-4 shrink-0 text-muted" />
      <input type="search" autoComplete="off" autoCapitalize="none" value={value} onChange={(e) => set(e.target.value)}
        aria-label={tr('Search members')} placeholder={tr('Search members')} className="min-w-0 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-muted" />
    </div>
  )
}

const emptyMembers = <p role="status" className="p-4 text-center text-sm text-muted">{tr('No matching members')}</p>

/** Leaving and deleting both need a successor. The transfer never deletes history or leaves for you. */
function ChooseSuccessor({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const [target, setTarget] = useState('')
  const [q, setQ] = useState('')
  const { all, matches } = useMembers(chat, q, true)
  if (target && all.includes(target)) return <MemberDialog chat={chat} member={target} action="transfer" onClose={onClose} />
  return (
    <Dialog title={tr('Choose a new owner')} onClose={onClose} actions={<Button kind="ghost" onClick={onClose}>{tr('Cancel')}</Button>}>
      {tr('Transfer ownership before leaving. You’ll stay in the group until you choose to leave.')}
      <MemberSearch value={q} set={setQ} />
      <div className="scroll-thin max-h-[42dvh] overflow-y-auto text-ink">
        {!matches.length && emptyMembers}
        {matches.map((m) => <PersonRow key={m} id={m} sub={chat.group?.admins?.includes(m) ? tr('Admin') : undefined} onClick={() => setTarget(m)} />)}
      </div>
    </Dialog>
  )
}

function GroupMembers({ chat, add, onClose }: { chat: Chat; add: () => void; onClose: () => void }) {
  const g = chat.group!
  const me = useFog((s) => s.me!.id)
  const people = useFog((s) => s.people)
  const [q, setQ] = useState('')
  const [menu, setMenu] = useState<{ at: MenuAt; id: string } | null>(null)
  const [action, setAction] = useState<{ member: string; action: MemberAction } | null>(null)
  const pending = useFog(() => fog.pendingGroupChanges(chat.id))
  const manage = !chat.request && fog.manages(g, me)
  const owner = manage && me === g.owner
  const [expanded, setExpanded] = useState(false)
  const [links, setLinks] = useState(false)
  const { all, matches } = useMembers(chat, q)
  const choose = (action: MemberAction) => {
    setAction({ member: menu!.id, action })
    setMenu(null)
  }
  const rows = matches.map((m) => (
    <div key={m} className="flex items-center text-ink">
      <div className="min-w-0 flex-1">
        <PersonRow id={m} sub={[m === g.owner ? tr('Owner') : g.admins?.includes(m) ? tr('Admin') : m === me ? tr('Member') : '', chat.awaiting?.includes(m) && tr('Waiting for update')].filter(Boolean).join(' · ') || undefined}
          onClick={m === me ? undefined : () => (fog.startChat(m), onClose())} />
      </div>
      {manage && fog.canRemove(g, me, m) && (
        <IconButton icon="more" label={tr('Options for {name}', { name: personName(m) })} onClick={(e) => {
          const box = e.currentTarget.getBoundingClientRect()
          setMenu({ at: { x: box.right, y: box.bottom }, id: m })
        }} />
      )}
    </div>
  ))
  const closeMembers = () => { setExpanded(false); setQ(''); setMenu(null) }
  return (
    <Section title={tr('Members · {n} of {max}', { n: all.length, max: fog.MAX_GROUP })}>
      {pending > 0 && (
        <Row icon="timer" title={tr('Changes syncing')} sub={trn(pending, 'Waiting to reach 1 account. Tap to retry.', 'Waiting to reach {n} accounts. Tap to retry.')} onClick={() => void fog.retryGroupChanges(chat.id)} />
      )}
      {manage && fog.waitingToJoin(chat).map((a) => (
        <div key={a.id} className="flex items-center rounded-2xl bg-lamp/10 pr-2">
          <div className="min-w-0 flex-1"><PersonRow id={a.id} sub={tr('Asks to join')} /></div>
          <IconButton icon="check" label={tr('Let {name} in', { name: personName(a.id, people[a.id]) })} onClick={() => void fog.answerAsk(chat.id, a.id, true)} className="text-lamp" />
          <IconButton icon="close" label={tr('Decline {name}', { name: personName(a.id, people[a.id]) })} onClick={() => void fog.answerAsk(chat.id, a.id, false)} />
        </div>
      ))}
      {manage && (g.members.length < fog.MAX_GROUP ? (
        <button onClick={add} className="flex w-full items-center gap-3 rounded-2xl p-2.5 text-left text-lamp transition hover:bg-hover">
          <span className="grid size-[46px] place-items-center rounded-full bg-lamp/15"><Icon name="plus" /></span>
          <span className="font-semibold">{tr('Add members')}</span>
        </button>
      ) : <p className="px-3 py-2 text-sm text-muted">{tr('This group is full.')}</p>)}
      {manage && (
        <button onClick={() => setLinks(true)} className="flex w-full items-center gap-3 rounded-2xl p-2.5 text-left text-lamp transition hover:bg-hover">
          <span className="grid size-[46px] place-items-center rounded-full bg-lamp/15"><Icon name="link" /></span>
          <span className="font-semibold">{tr('Invite links')}</span>
        </button>
      )}
      {links && <GroupLinks chat={chat} onClose={() => setLinks(false)} />}
      {all.length <= 4 && !expanded ? rows : (
        <button onClick={() => setExpanded(true)} aria-haspopup="dialog" className="flex w-full items-center gap-3 rounded-2xl p-2.5 text-left transition hover:bg-hover">
          <span className="flex shrink-0 -space-x-3" aria-hidden>
            {all.slice(0, 3).map((m) => <span key={m} className="rounded-full ring-2 ring-panel"><Avatar id={m} name={personName(m, people[m])} src={people[m]?.avatar} size={32} /></span>)}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-semibold">{tr('View all members')}</span>
            <span className="block truncate text-sm text-muted">{g.owner === me ? tr('You own this group') : tr('Owner · {name}', { name: personName(g.owner) })}</span>
          </span>
          <Icon name="next" className="size-5 shrink-0 text-muted" />
        </button>
      )}
      {expanded && !action && (
        <Dialog title={tr('Members · {n}', { n: all.length })} onClose={closeMembers} actions={<Button onClick={closeMembers}>{tr('Done')}</Button>}>
          <MemberSearch value={q} set={setQ} />
          <div className="scroll-thin -mx-1 max-h-[52dvh] overflow-y-auto">{rows.length ? rows : emptyMembers}</div>
        </Dialog>
      )}
      {menu && manage && fog.canRemove(g, me, menu.id) && (
        <Menu at={menu.at} onClose={() => setMenu(null)}>
          <MenuItem icon="send" label={tr('Message')} onClick={() => (fog.startChat(menu.id), setMenu(null), onClose())} />
          {owner && (g.admins?.includes(menu.id)
            ? <MenuItem icon="user" label={tr('Remove admin rights')} onClick={() => choose('demote')} />
            : <MenuItem icon="shield" label={tr('Make admin')} onClick={() => choose('promote')} />)}
          {owner && <MenuItem icon="key" label={tr('Transfer ownership')} onClick={() => choose('transfer')} />}
          <MenuItem icon="trash" label={tr('Remove from group')} danger onClick={() => choose('remove')} />
        </Menu>
      )}
      {action && <MemberDialog chat={chat} {...action} onClose={() => setAction(null)} />}
    </Section>
  )
}

// ---------- chat info ----------
function ChatInfo({ id, onClose }: { id: string; onClose: () => void }) {
  const chat = useFog((s) => s.chats[id])
  const person = useFog((s) => s.people[id])
  const me = useFog((s) => s.me)!
  const [dialog, setDialog] = useState<'none' | 'delete' | 'add' | 'leave' | 'mute' | 'activity' | 'timer' | 'block' | 'report' | 'scan' | 'note' | 'starred'>('none')
  useFog((s) => s.blocked)
  const [name, setName] = useState(chat?.name ?? '')
  useEffect(() => setName(chat?.name ?? ''), [chat?.name])
  const about = chat?.group?.info?.desc ?? ''
  const [desc, setDesc] = useState(about)
  useEffect(() => setDesc(about), [about])
  const file = useRef<HTMLInputElement>(null)
  if (!chat) return null
  if (dialog === 'starred') return <Starred only={id} onClose={() => setDialog('none')} />
  const g = chat.group
  const count = g ? fog.activeMembers(g).length : 0
  const manage = !chat.request && fog.manages(g, me.id)
  const title = chatTitle(chat, person)
  const media = chat.messages.filter((m) => m.att && (m.att.kind === 'photo' || m.att.kind === 'video')).reverse()
  const docs = chat.messages.filter((m) => m.att && (m.att.kind === 'file' || m.att.kind === 'audio')).reverse()
  const saved = fog.isLocalChat(id)
  const sn = g || saved ? [] : (fog.safetyNumber(id).match(/.{5}/g) ?? [])
  return (
    <Drawer title={g ? tr('Group info') : tr('Info')} onClose={onClose} side="right">
      <div className="flex flex-col items-center pt-2 pb-6 text-center">
        <button onClick={() => manage && file.current?.click()} className={`group relative rounded-full ${manage ? '' : 'cursor-default'}`} aria-label={manage ? tr('Change group photo') : undefined} tabIndex={manage ? 0 : -1}>
          <Avatar id={id} name={title} src={chatAvatar(chat, person)} size={104} />
          {manage && (
            <span className="absolute inset-0 grid place-items-center rounded-full bg-black/40 text-white opacity-0 transition group-hover:opacity-100">
              <Icon name="camera" className="size-8" />
            </span>
          )}
        </button>
        <input ref={file} type="file" accept="image/*" hidden onChange={async (e) => e.target.files?.[0] && avatarFrom(e.target.files[0]).then((avatar) => fog.updateGroup(id, { avatar })).catch(groupError)} />
        {manage ? (
          <input
            value={name}
            onChange={(e) => setName(e.target.value.slice(0, 64))}
            onBlur={() => name.trim() && name.trim() !== chat.name && fog.updateGroup(id, { name: name.trim() }).catch(groupError)}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            aria-label={tr('Group name')}
            className="mt-3 w-full rounded-lg bg-transparent text-center text-xl font-semibold outline-none hover:bg-hover focus:bg-raised"
          />
        ) : (
          <p className="mt-3 flex items-center gap-1.5 text-xl font-semibold">
            {title}
            {person?.verified && <Icon name="shield" className="size-5 text-emerald-500" />}
          </p>
        )}
        <p className="text-muted">{chat.recovering ? tr('Restoring group access…') : g ? trn(count, '1 member', '{n} members') : [person?.nick && person.name, (person?.nick || person?.name) && person.username && `@${person.username}`].filter(Boolean).join(' · ')}</p>
        {person?.note && <p className="mt-3 max-w-full rounded-2xl bg-raised px-4 py-2.5 text-left text-[15px] whitespace-pre-wrap [overflow-wrap:anywhere]">{person.note}</p>}
      </div>

      {g && !chat.recovering && (manage || about) && (
        <Section title={tr('Description')}>
          {manage ? (
            <textarea
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              onBlur={() => desc.trim() !== about && fog.updateGroup(id, { desc }).catch(groupError)}
              maxLength={fog.MAX_DESC}
              rows={Math.min(8, Math.max(2, desc.split('\n').length + Math.floor(desc.length / 45)))}
              placeholder={tr('What is this group about?')}
              aria-label={tr('Description')}
              className="w-full resize-none rounded-2xl bg-raised px-4 py-2.5 text-[15px] outline-none placeholder:text-muted focus:ring-2 focus:ring-lamp/40"
            />
          ) : <p className="px-3 text-[15px] whitespace-pre-wrap [overflow-wrap:anywhere]"><Rich text={about} /></p>}
        </Section>
      )}

      {!saved && (!g || !g.left) && (
        <div className="mt-3 mb-3 rounded-2xl bg-raised p-1">
          {g ? (
            <Row icon={fog.alertMode(chat) === 'mute' ? 'bellOff' : 'bell'} title={tr('Notifications')} sub={alertLabel(chat)}
              onClick={() => setDialog('mute')} right={<Icon name="next" className="size-5 text-muted" />} />
          ) : <Row
            icon={isMuted(chat) ? 'bellOff' : 'bell'}
            title={tr('Notifications')}
            sub={isMuted(chat) ? muteLabel(chat) : tr('On')}
            right={<Toggle label={tr('Notifications')} on={!isMuted(chat)} onChange={(on) => (on ? fog.muteChat(id, 0) : setDialog('mute'))} />}
          />}
          <Row icon="timer" title={tr('Disappearing messages')} sub={timerLabel(chat.timer)} onClick={() => setDialog('timer')} />
          {g && <Row icon="history" title={tr('Group activity')} onClick={() => setDialog('activity')} right={<Icon name="next" className="size-5 text-muted" />} />}
          {manage && <Row icon="shield" title={tr('Only admins can write')} sub={g!.info?.lock ? tr('Messages others write from an older version of Fog are hidden from everyone who has updated.') : tr('Off: everyone can write')} right={<Toggle label={tr('Only admins can write')} on={!!g!.info?.lock} onChange={(lock) => void fog.updateGroup(id, { lock }).catch(groupError)} />} />}
        </div>
      )}
      {!g && !saved && (
        <div className="rounded-2xl bg-raised p-1">
          <Row icon="pencil" title={tr('Nickname and note')} sub={tr('Only you see these')} onClick={() => setDialog('note')} />
          {person?.username && <Row icon="at" title={`@${person.username}`} sub={tr('Username. Tap to copy.')} onClick={() => copy(`@${person.username}`, tr('Username copied'))} />}
          <Row icon="key" title={<span className="font-mono text-sm">{shortId(id)}</span>} sub={tr('Account ID. Tap to copy.')} onClick={() => copy(id, tr('Account ID copied'))} />
        </div>
      )}

      {g?.left && <Row icon="history" title={tr('Group activity')} onClick={() => setDialog('activity')} />}
      {g && !chat.recovering && <GroupMembers chat={chat} add={() => setDialog('add')} onClose={onClose} />}

      {g && !g.left && !chat.request && <div className="mt-2"><Row icon="out" title={<span className="text-danger">{tr('Leave group')}</span>} onClick={() => setDialog('leave')} /></div>}

      {chat.messages.some((m) => m.star) && (
        <div className="mt-3 rounded-2xl bg-raised p-1">
          <Row icon="star" title={tr('Starred messages')} onClick={() => setDialog('starred')} right={<Icon name="next" className="size-5 text-muted" />} />
        </div>
      )}

      {media.length > 0 && (
        <Section title={tr('Photos and videos')}>
          <div className="grid grid-cols-3 gap-1 overflow-hidden rounded-2xl">
            {media.slice(0, 15).map((m) => (
              <Thumb key={m.id} m={m} />
            ))}
          </div>
        </Section>
      )}
      {docs.length > 0 && (
        <Section title={tr('Files')}>
          {docs.slice(0, 20).map((m) => (
            <button key={m.id} onClick={() => fog.jumpTo(m.id)} className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left transition hover:bg-hover">
              <span className="grid size-10 place-items-center rounded-lg bg-slate-500 text-white">
                <Icon name="file" className="size-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{m.att!.name}</span>
                <span className="text-xs text-muted">{fmtListTime(m.ts)}</span>
              </span>
            </button>
          ))}
        </Section>
      )}

      {!g && !saved && (
        <Section title={tr('Safety number')}>
          <p className="px-3 text-sm text-muted">
            {person?.verified
              ? tr("You've verified that this is really them. Their keys can't change without this chat becoming a different account.")
              : tr('Scan their code, or compare the numbers in person or on a call. A match proves nobody is impersonating them.')}
          </p>
          <div className="mx-3 mt-3 flex items-center gap-4 rounded-2xl bg-raised p-4">
            <img src={`data:image/svg+xml;utf8,${encodeURIComponent(renderSVG(fog.safetyQr(id), { border: 1, blackColor: '#15202b', whiteColor: '#ffffff' }))}`} alt={tr('Your safety code for this chat')} className="size-28 shrink-0 rounded-lg bg-white p-1" />
            <div className="grid flex-1 grid-cols-3 gap-x-2 gap-y-1 font-mono text-sm tabular-nums">
              {sn.map((s, i) => (
                <span key={i}>{s}</span>
              ))}
            </div>
          </div>
          {canScan && <Row icon="qr" title={tr('Scan their code')} onClick={() => setDialog('scan')} />}
          <Row
            icon="shield"
            title={person?.verified ? tr('Clear verification') : tr('Mark as verified')}
            sub={person?.verified ? tr('Verified') : tr('Only after comparing the numbers')}
            onClick={() => fog.setVerified(id, !person?.verified)}
          />
        </Section>
      )}

      <div className="mt-6">
        <Row icon={chat.pinned ? 'unpin' : 'pin'} title={chat.pinned ? tr('Unpin chat') : tr('Pin chat')} onClick={() => fog.pinChat(id, !chat.pinned)} />
        {!g && !saved && (
          <>
            <Row icon="block" title={<span className="text-danger">{fog.isBlocked(id) ? tr('Unblock') : tr('Block')}</span>} onClick={() => (fog.isBlocked(id) ? fog.unblock(id) : setDialog('block'))} />
            <Row icon="flag" title={<span className="text-danger">{tr('Report and block')}</span>} onClick={() => setDialog('report')} />
          </>
        )}
        <Row icon="trash" title={<span className="text-danger">{tr('Delete chat')}</span>} onClick={() => setDialog('delete')} />
      </div>

      {dialog === 'delete' && <DeleteChatDialog chat={chat} onClose={() => setDialog('none')} />}
      {dialog === 'mute' && (g ? <GroupNotifications chat={chat} onClose={() => setDialog('none')} /> : <MuteDialog id={id} onClose={() => setDialog('none')} />)}
      {dialog === 'note' && <NoteDialog id={id} onClose={() => setDialog('none')} />}
      {dialog === 'activity' && <GroupActivity chat={chat} onClose={() => setDialog('none')} />}
      {dialog === 'scan' && (
        <ScanDialog
          title={tr('Scan their safety code')}
          hint={tr("Ask them to open this chat's info and show you their code.")}
          onClose={() => setDialog('none')}
          onCode={async (raw) => {
            if (fog.verifySafetyCode(id, raw)) {
              fog.toast(tr('{title} is verified', { title }))
              setDialog('none')
              return null
            }
            return tr("Codes don't match. You may not be talking to who you think, or they scanned a different chat.")
          }}
        />
      )}
      {(dialog === 'block' || dialog === 'report') && (
        <Dialog
          title={dialog === 'block' ? tr('Block {title}?', { title }) : tr('Report {title}?', { title })}
          onClose={() => setDialog('none')}
          actions={
            <>
              <Button kind="ghost" onClick={() => setDialog('none')}>
                {tr('Cancel')}
              </Button>
              <Button kind="danger" onClick={() => (dialog === 'block' ? fog.block(id) : fog.report(id), setDialog('none'))}>
                {dialog === 'block' ? tr('Block') : tr('Report and block')}
              </Button>
            </>
          }
        >
          {dialog === 'block'
            ? tr("They won't be able to message or call you, and they won't be told you blocked them.")
            : tr('Fog is told this account is sending spam or abuse. Your messages stay end-to-end encrypted, so nothing you wrote is shared. They are also blocked.')}
        </Dialog>
      )}
      {dialog === 'timer' && <TimerDialog id={id} value={chat.timer ?? 0} onClose={() => setDialog('none')} />}
      {dialog === 'leave' && fog.needsTransfer(g, me.id) && <ChooseSuccessor chat={chat} onClose={() => setDialog('none')} />}
      {dialog === 'leave' && !fog.needsTransfer(g, me.id) && (
        <Dialog
          title={tr('Leave group?')}
          onClose={() => setDialog('none')}
          actions={
            <>
              <Button kind="ghost" onClick={() => setDialog('none')}>
                {tr('Cancel')}
              </Button>
              <Button kind="danger" onClick={() => (void fog.leaveGroup(id).catch(groupError), setDialog('none'))}>
                {tr('Leave')}
              </Button>
            </>
          }
        >
          {tr("You'll stop receiving messages from “{title}”. The chat history stays on this device.", { title })}
        </Dialog>
      )}
      {dialog === 'add' && g && <AddMembers id={id} exclude={g.members} onClose={() => setDialog('none')} />}
    </Drawer>
  )
}

function AddMembers({ id, exclude, onClose }: { id: string; exclude: string[]; onClose: () => void }) {
  const [picked, setPicked] = useState<string[]>([])
  return (
    <Dialog
      title={tr('Add members')}
      onClose={onClose}
      actions={
        <>
          <Button kind="ghost" onClick={onClose}>
            {tr('Cancel')}
          </Button>
          <Button disabled={!picked.length || picked.length + exclude.length > fog.MAX_GROUP} onClick={() => (void fog.updateGroup(id, { add: picked }).catch(groupError), onClose())}>
            {picked.length > 1 ? tr('Add {n}', { n: picked.length }) : tr('Add')}
          </Button>
        </>
      }
    >
      <div className="scroll-thin mt-2 max-h-[55vh] overflow-y-auto text-ink">
        {exclude.length <= fog.PAIRWISE_LIMIT && exclude.length + picked.length > fog.PAIRWISE_LIMIT && (
          <p className="mb-3 text-sm text-muted">{tr('Everyone will need Fog 0.7 or later. If an older app shows a removal notice, keep the chat and update Fog.')}</p>
        )}
        <PeoplePicker picked={picked} setPicked={setPicked} exclude={exclude} />
      </div>
    </Dialog>
  )
}

function Thumb({ m }: { m: Msg }) {
  const a = m.att!
  const url = useLocalUrl(a.lid)
  useEffect(() => {
    if (a.kind === 'photo' && !url) a.off ? fog.prefetchMedia(a) : void download(a)
  }, [a.lid])
  return (
    <button onClick={() => fog.jumpTo(m.id)} className="relative aspect-square overflow-hidden bg-black/10" aria-label={tr('Show in chat')}>
      {a.thumb && <img src={a.thumb} alt="" className="absolute inset-0 size-full object-cover" />}
      {url && a.kind === 'photo' && <img src={url} alt="" className="fade-in absolute inset-0 size-full object-cover" />}
      {a.kind === 'video' && (
        <span className="absolute bottom-1 left-1 rounded bg-black/50 px-1 text-[11px] font-medium text-white">▶</span>
      )}
    </button>
  )
}
