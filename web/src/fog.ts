// Client engine: keys, server connection, Signal sessions, chats, groups.
// Everything that touches crypto goes through `serial` so ratchet state is saved in order.
import { tr, trn } from './i18n'
import { useSyncExternalStore } from 'react'
import init, { Account, link_agree, link_kem_decap, link_kem_encap, link_kem_keypair, link_keypair, new_mnemonic, solve_pow, valid_mnemonic } from './core/fog_core.js'
import { InboxBuffer, PAGE_SIZE, queuedBeforeResume, Receipts, type Arrival, type Envelope, type Receipt, type SyncProgress } from './inbox'
import { isUnlocked, kv, kvBatch, kvClear, lockEnabled, lockPrivacy, storedFiles, StorageError } from './db'
import { chime, DEFAULT_SERVER, dropLocal, MAX_FILE, SERVER, prepare, prepareSticker, upload, download, clearTransfer, expired, justStored, localBlob, localUrl, MAX_COPY, onExpired, uploadCopy, type Att, type Kind } from './media'

import { alertMode, badgeCount, messageAlert, readFolders, type Folder, type GroupAlerts } from './chatPreferences'
export { alertMode, badgeCount, groupActivity, isMuted, MAX_FOLDERS, type Folder, type GroupAlerts } from './chatPreferences'
import { audience, checkpoint, eligible, outstanding, receipt as recordReceipt, waitingForUpgrade } from './delivery'
export { audience, canRetry, deliveryCount, msgStatus, outstanding, recipients, recipientStatus } from './delivery'
import { GroupOutbox, type GroupNotice } from './groupOutbox'
import { ciphertextRef, confirmKey, decryptGroup, dropGroupKeys, dropSendingKey, encryptGroup, hasKey, rememberBroadcast } from './senderKeys'
import { activeMembers, canPost, canRepeatHandoff, carryMembership, compareGroup, currentLeave, GID_RE, GroupError, ID_RE, manages, MAX_GROUP, needsTransfer, noteLock, PAIRWISE_LIMIT, readGroup, retirement, signedSnapshot, signGroup, type Group, type GroupPacket, type GroupPatch } from './groups'
export { activeMembers, canPost, canRemove, GroupError, manages, MAX_DESC, MAX_GROUP, needsTransfer, PAIRWISE_LIMIT, type Group, type GroupPatch } from './groups'
import { joinUrl, linkWorks, MAX_ASKS, MAX_LINKS, mergeLinks, readJoins, readJoinUrl, tidy, type Ask, type GroupLink, type Join, type JoinLink } from './groupLinks'
export { linkWorks, MAX_LINKS, readJoinUrl, type GroupLink } from './groupLinks'
import { hostedService, TERMS_VERSION } from './hostedTerms'
import { Directory, ForkError, type DirectoryAlert, type KtHead } from './directory'
export type { DirectoryAlert } from './directory'

export { new_mnemonic as newPhrase, valid_mnemonic as validPhrase }

export type Status = 'sending' | 'sent' | 'delivered' | 'read' | 'failed'
export type CallRecord = { out: boolean; video: boolean; dur?: number; missed?: boolean; declined?: boolean; group?: boolean }
export type Sys = { k: 'create' | 'add' | 'remove' | 'promote' | 'demote' | 'transfer' | 'leave' | 'rename' | 'photo' | 'upgrade' | 'decrypt' | 'timer' | 'pin' | 'call' | 'fork' | 'thread' | 'desc' | 'lock'; by: string; who?: string[]; name?: string; secs?: number; /** k 'lock': turned on. */ on?: boolean; call?: CallRecord; /** k 'thread': which one. */ th?: string }
/** A side conversation in a chat: started from a message (`root`), or on its own (like a topic). */
export type Thread = { id: string; name: string; root?: string; by: string; ts: number; v: number }
export type Poll = { q: string; o: string[]; multi?: boolean }
/** Several photos and videos sent together: which album, and the place in it. Each is still its own message. */
export type Album = { id: string; i: number }
export type StickerPack = { name: string; s: Att[] }
export const MAX_ALBUM = 10
export const MAX_PACK = 60
export type LinkPreview = { url: string; title?: string; desc?: string; site?: string; img?: string }
// ---------- bots ----------
/** A button under a bot's message: `d` goes back to the bot when tapped; `u` opens a link instead. */
export type Btn = { l: string; d?: string; u?: string; s?: 'primary' | 'danger' | 'success' }
/** A dropdown under a bot's message (it takes a whole row). */
export type Sel = { sel: string; ph?: string; o: { l: string; v: string; d?: string; on?: boolean }[]; min?: number; max?: number }
export type Row = Btn[] | Sel
/** A form a bot asks you to fill in after a tap (shown as a dialog). */
export type Form = { id: string; title: string; f: { id: string; l: string; ph?: string; long?: boolean; secret?: boolean; req?: boolean; min?: number; max?: number }[] }
/** A frame around a bot's message: title, accent colour and footer. */
export type Card = { title?: string; color?: string; footer?: string }
/** A command a bot takes, with its options (choices, or suggestions the bot gives as you type). */
export type BotCmd = { n: string; d: string; o?: { n: string; d: string; req?: boolean; ch?: { l: string; v: string }[]; auto?: boolean }[] }
/** A bot's public card, inside its encrypted profile: the server doesn't know who's a bot. */
export type BotInfo = { about?: string; cmds?: BotCmd[] }
export type Msg = {
  id: string
  mine: boolean
  text: string
  ts: number
  /** Sender, for incoming group messages. */
  from?: string
  status?: Status
  /** Fixed at send time, including after delivery. Sent only to our own devices. */
  audience?: string[]
  groupVersion?: number
  /** Recipients still awaiting relay acceptance. Sealed refusals require explicit consent. */
  pending?: string[]
  sealed?: string[]
  /** A copy from another device. Only the original device retries a partial send. */
  relayed?: boolean
  /** Per-member receipts in groups. */
  rc?: Record<string, 'delivered' | 'read'>
  seen?: boolean
  sys?: Sys
  reply?: string
  att?: Att
  fwd?: boolean
  edited?: boolean
  /** Reactions by person id ('me' for ours). */
  re?: Record<string, string>
  /** Disappearing: seconds after reading, and the resulting deadline. */
  ttl?: number
  exp?: number
  /** Group members mentioned; whether that includes us. */
  men?: string[]
  mentionsMe?: boolean
  poll?: Poll
  link?: LinkPreview
  /** Poll votes by person id ('me' for ours): chosen option indexes. */
  votes?: Record<string, number[]>
  /** Bots: Markdown text, buttons/dropdowns, a card frame. */
  md?: boolean
  kb?: Row[]
  card?: Card
  /** Still being written (a streamed reply): edits don't count as edits. */
  live?: boolean
  /** No notification or sound. */
  quiet?: boolean
  /** Shown to one group member only: their id. */
  only?: string
  /** In this thread (not the main conversation). */
  th?: string
  /** Not sent: the recipient's server refused it as a sealed (anonymous) message. Sending it anyway would reveal it's from us. */
  sealFail?: boolean
  /** View-once photo: the file, until it's opened (then `true`, and the file and its key are gone). Kept apart
   *  from `att`, so nothing that saves, forwards, backs up or lists files can touch it. */
  once?: Att | true
  alb?: Album
  pack?: StickerPack
  /** Starred by us (only our devices know). */
  star?: true
}
/** A message to send later. It waits here, on the device it was written on. */
export type Later = { id: string; at: number; text: string; opts: SendOpts }
export type Chat = {
  id: string
  messages: Msg[]
  unread: number
  group?: Group
  /** Verified v1 retirement. Only the founder and prior members may supply the signed replacement. */
  recovering?: string[]
  /** Members whose devices have not confirmed support after the group upgraded. */
  awaiting?: string[]
  /** Group name / photo. People's names live in `people`. */
  name?: string
  avatar?: string
  typing?: { by: string; until: number }
  pinned?: boolean
  draft?: string
  markedUnread?: boolean
  /** Muted until this timestamp. */
  muted?: number
  /** Private preference synced only to our own devices. */
  alerts?: GroupAlerts
  archived?: boolean
  /** Disappearing-message timer in seconds (0 = off). */
  timer?: number
  /** Pinned message ids, oldest first. */
  pins?: string[]
  /** Unread mentions of us. */
  mentions?: number
  /** Side conversations, by id. */
  threads?: Record<string, Thread>
  /** From someone we haven't accepted yet: no receipts, no ringing, no notifications. */
  request?: boolean
  /** Scheduled messages, soonest first. */
  later?: Later[]
  /** Groups: invite links we made, and who's waiting for our approval. */
  links?: GroupLink[]
  asks?: Ask[]
}
export type Person = { username?: string | null; name?: string; /** Our own name for them, and a note: only our devices know. */ nick?: string; note?: string; noted?: number; avatar?: string; sent?: number; /** Their sealed-sender access key. */ ak?: string; /** Their sealed-sender wrap key (never sent to the server), and which of their devices open wrapped messages. */ wk?: string; wd?: number[]; /** Devices that understand upgraded groups. */ gd?: number[]; /** Safety number confirmed in person. */ verified?: boolean; /** A bot, and what it offers. */ bot?: BotInfo; /** Their devices the server says were unlinked (ids aren't reused): sealed messages from one are refused. */ gone?: number[] }
export type Profile = { name: string; avatar?: string; v: number; bot?: BotInfo }
export const RELEASE = '0.12.0'
export const ACCENTS = ['amber', 'rose', 'moss', 'sea', 'violet', 'slate'] as const
export type Accent = (typeof ACCENTS)[number]
export const WALLS = ['fog', 'plain', 'dawn', 'tide', 'grove', 'dusk', 'dots', 'rain'] as const
/** A chat background: a built-in one (index.css), a colour, or a photo from this device. `dim` is 0-80 (%). */
export type Wall = { k: (typeof WALLS)[number] } | { k: 'color'; c: string } | { k: 'photo'; lid: string; dim: number; blur?: boolean }
export type Settings = { seenRelease?: string; readReceipts: boolean; typing: boolean; sounds: boolean; theme: 'system' | 'light' | 'dark'; /** Dark mode uses true black (OLED screens). */ oled?: boolean; accent?: Accent; /** Chat background: for every chat, and for single chats that have their own. Kept on this device. */ wall?: Wall; walls?: Record<string, Wall>; /** Return makes a new line instead of sending (phones). */ returnNewline?: boolean; textSize: number; linkPreviews: boolean; relayCalls: boolean; autoLock: number; lockPrompted?: boolean; /** Encrypted chat backup to the server (main device; on unless turned off). */ backup?: boolean; /** With it, a copy of photos, voice messages, stickers and GIFs (off unless turned on). */ backupMedia?: boolean; /** Web: notifications through the browser's push service while Fog is closed (off unless turned on). */ webPush?: boolean; /** Desktop app: native notifications. */ notifications?: boolean; /** Show the sender and text in notifications (off: just "New message"). */ previews?: boolean; /** Desktop layout: chat list width, or folded to an avatar rail. */ sidebar?: number; sidebarCollapsed?: boolean }
export type State = {
  localDeletionFailed?: boolean
  phase: 'loading' | 'locked' | 'unlock' | 'terms' | 'delete' | 'deleted' | 'welcome' | 'username' | 'app'
  /** `device` is this device's id; `main` means it holds the recovery phrase (device 1). */
  me: { id: string; username: string | null; device: number; main: boolean } | null
  profile: Profile
  conn: 'connecting' | 'online' | 'offline'
  /** Items committed on this device. Includes receipts and linked-device updates. */
  sync?: SyncProgress
  chats: Record<string, Chat>
  people: Record<string, Person>
  active: string | null
  settings: Settings
  jump: { id: string; at: number } | null
  toast: { text: string; at: number } | null
  /** Personal sticker library (already uploaded, so sending never re-uploads). */
  stickers: Att[]
  /** Saved GIFs, the same way: our own collection, no GIF service involved. */
  gifs: Att[]
  blocked: string[]
  /** Our devices, from the server. */
  devices: DeviceInfo[]
  /** Chat backup (main device): when the last one was made, and whether one is being made now. */
  backup: { at: number | null; busy: boolean; /** Restoring from the backup failed: no new backup until it works or you choose to start over. */ restoreFailed?: boolean; /** Media backup, in bytes. `limit` is what the server allows (missing: an older server without it). */ limit?: number; used?: number; mediaBusy?: boolean; full?: boolean }
  /** The public log of who has which username (directory.ts), and what's wrong with it, if anything. */
  directory: { size: number; alerts: readonly DirectoryAlert[] }
  /** A bot answered a tap with something to read, or a form to fill in. */
  alert: { text: string; at: number; from: string } | null
  form: { chat: string; msg: string; bot: string; form: Form } | null
  /** The thread open in the active chat (null: its main conversation). */
  thread: string | null
  /** Phones: something another app shared with Fog, waiting for you to pick a chat. */
  shared?: Shared
  folders: Folder[]
  /** Groups we asked to join through a link, and a link just opened. */
  joins: Join[]
  joining?: JoinLink
}
export type Shared = { id: number; text?: string | null; files: { name: string; mime: string; size: number }[]; failed: number }
export type DeviceInfo = { id: number; name: string | null; created: number; seen: number; ready: boolean; /** Has the recovery phrase and manages the others. */ main: boolean }

// Wire form of an attachment pointer (inside the encryption).
type WireAtt = Omit<Att, 'lid' | 'off' | 'pack'>
// Payloads inside the encryption. The server never sees these. `g` scopes a payload to a group.
type Payload = (
  | { t: 'text'; id: string; text: string; ts: number; reply?: string; att?: WireAtt; /** A view-once photo. Older apps only show `text`, which says so. */ once?: WireAtt; alb?: Album; /** A sticker pack. Older apps only show `text`. */ pack?: { name: string; s: WireAtt[] }; fwd?: boolean; ttl?: number; men?: string[]; poll?: Poll; link?: LinkPreview; md?: 1; kb?: Row[]; card?: Card; live?: 1; quiet?: 1; /** Sent to one group member only (to our devices: which one). */ only?: 1 | string; th?: string }
  | { t: 'vote'; id: string; c: number[] }
  /** `to`: only that device of the recipient acts on it. 'elsewhere': answered or declined on another of our devices. */
  /** 'screen': the sender started (`on`) or stopped sharing their screen, so the other side shows it whole.
   *  Group calls: 'ring', 'hello' (joined) and 'leave' go to the whole group; offers and answers go
   *  device to device with `gc`, the group the call is in. */
  | { t: 'call'; id: string; k: 'offer' | 'answer' | 'end' | 'decline' | 'busy' | 'elsewhere' | 'screen' | 'ring' | 'hello' | 'leave' | 'restart' | 'restarted'; sdp?: string; video?: boolean; to?: number; on?: boolean; gc?: string; /** 'restart' and 'restarted' (a dropped call finding a new network path): which try. */ n?: number; /** Offers and answers: the sender's key for sealing call media (callseal.ts). */ ek?: string }
  | Receipt
  | { t: 'typing' }
  | { t: 'reset' }
  | { t: 'react'; id: string; emoji: string | null }
  /** `kb`/`card`: replaced (null removes). `live`: the message is still being written (1) or done (0). */
  | { t: 'edit'; id: string; text: string; kb?: Row[] | null; card?: Card | null; live?: 0 | 1 }
  /** Bots: a tap on a button (`d`), a dropdown choice (`d` = its id, `v`), or a filled-in form (`d` = its id, `f`). */
  | { t: 'btn'; id: string; d: string; q: string; v?: string[]; f?: Record<string, string> }
  /** The bot's answer to a tap: something to show, or a form to fill in. */
  | { t: 'btnack'; q: string; text?: string; alert?: 1; form?: Form }
  /** A thread was started, or renamed (newer `v` wins). An admin sets `by` when catching a new member up on an existing thread. */
  | { t: 'thread'; id: string; name: string; root?: string; v: number; by?: string }
  /** Bots: suggestions for a command option as you type it, and the bot's answer. */
  | { t: 'auto'; q: string; cmd: string; opt: string; val: string; /** everything typed after the command */ args?: string }
  | { t: 'autoans'; q: string; o: { l: string; v: string }[] }
  | { t: 'delete'; id: string }
  | { t: 'profile'; name: string; avatar?: string; ak?: string; /** Our sealed-sender wrap key. */ wk?: string; bot?: BotInfo }
  /** "Your access key stopped working, please re-share it." */
  | { t: 'akreq' }
  | GroupPacket
  | { t: 'group-query'; g: string; recover?: boolean }
  | { t: 'group-ready'; g: string }
  | { t: 'group-proof'; g: string; by: string; packet: GroupPacket }
  /** A Sender Key distribution and the first message for a new or unconfirmed device. */
  | { t: 'sk'; g: string; key?: string; body: string; urgent?: boolean }
  | { t: 'leave' }
  /** Asking to join a group through an invite link, to the admin who made it; and the answer, unless it's simply being added. */
  | { t: 'join'; r: string; k: string }
  | { t: 'joined'; r: string; s: 'wait' | 'no' }
  /** A view-once photo was opened: tells its sender, and (with `chat`) our other devices. */
  | { t: 'opened'; id: string; chat?: string }
  | { t: 'timer'; s: number }
  | { t: 'pin'; id: string; on: boolean }
  // Between our own devices only:
  /** Something we did in a chat on another device (a message we sent, a reaction, an edit...). */
  | { t: 'sent'; chat: string; p: Payload; audience?: string[]; groupVersion?: number }
  | { t: 'progress'; chat: string; id: string; pending: string[] }
  /** The server has deleted this file (45 days): does another of our devices still have it? `chat` and
   *  `id` say which message it's in; `lid` finds a saved sticker or GIF, the same on every device. */
  | { t: 'need'; lid: string; chat?: string; id?: string }
  /** Yes, and here it is, uploaded again. */
  | { t: 'media'; lid: string; chat?: string; id?: string; att: WireAtt }
  /** We read a chat up to `at` on another device. */
  | { t: 'read'; chat: string; at: number }
  | { t: 'acct'; profile?: Profile; blocked?: string[]; ak?: string; /** When that key was made (older apps leave it out). */ akAt?: number; /** The account's sealed-sender wrap key, for linked devices from before it existed. */ wk?: string }
  /** Our invite links for a group, and someone whose request we've dealt with. */
  | { t: 'links'; chat: string; links: GroupLink[]; done?: string }
  | { t: 'joins'; joins: Join[] }
  | { t: 'folders'; folders: Folder[]; at: number }
  | { t: 'star'; chat: string; id: string; on: boolean }
  /** Our own name for someone and our note about them. */
  | { t: 'note'; id: string; nick?: string; note?: string; at: number }
  | { t: 'chatmeta'; chat: string; pinned?: boolean; muted?: number; alerts?: GroupAlerts; archived?: boolean; accepted?: boolean; deleted?: boolean }
) & { /** The sender's copy of the username log (directory.ts). */ kt?: KtHead; g?: string; /** Sender's view of the group: version + fingerprint. */ gv?: number; gh?: string }

// ---------- search (on this device only; nothing is sent anywhere) ----------
/** Lowercase, accents off: "Café" and "cafe" match. */
export const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
/** The words to look for. Every one must appear, in any order. */
export const searchTerms = (q: string) => fold(q).split(/\s+/).filter(Boolean)
/** Does a message match? Looks at its text, file name, link title and poll. */
export function msgMatches(m: Msg, terms: string[]) {
  if (m.sys || !terms.length) return false
  const hay = fold([m.text, m.att?.name, m.pack?.name, m.link?.title, m.link?.site, m.poll?.q, ...(m.poll?.o ?? [])].filter(Boolean).join(' '))
  return terms.every((t) => hay.includes(t))
}

// ---------- store ----------
let state: State = {
  phase: 'loading',
  me: null,
  profile: { name: '', v: 0 },
  conn: 'connecting',
  chats: {},
  people: {},
  active: null,
  // Calls go through our relay by default, so the people you call never see your IP address.
  settings: { readReceipts: true, typing: true, sounds: true, theme: 'system', textSize: 16, linkPreviews: false, relayCalls: true, autoLock: 5, ...savedLook() },
  jump: null,
  toast: null,
  stickers: [],
  gifs: [],
  blocked: [],
  devices: [],
  backup: { at: null, busy: false },
  directory: { size: 0, alerts: [] },
  alert: null,
  form: null,
  thread: null,
  folders: [],
  joins: [],
}
// Owned by the serial receive queue. While opening a page, publish its chat
// and profile changes together instead of re-rendering the whole list per item.
type InboxPage = { records: Map<string, unknown>; receipts: { peer: string; packet: Receipt }[]; reads: Map<string, number>; people: boolean }
let inboxPage: InboxPage | undefined
const listeners = new Set<() => void>()
function set(patch: Partial<State>) {
  state = { ...state, ...patch }
  if (inboxPage && (patch.chats || patch.people)) return
  listeners.forEach((l) => l())
}
function setChat(id: string, fn: (c: Chat) => Chat) {
  const c = state.chats[id] ?? { id, messages: [], unread: 0 }
  dirty.add(id)
  set({ chats: { ...state.chats, [id]: fn(c) } })
}
function setMsgs(chat: string, fn: (ms: Msg[]) => Msg[]) {
  setChat(chat, (c) => ({ ...c, messages: fn(c.messages) }))
  saveChatsSoon()
}
function setPerson(id: string, patch: Partial<Person>) {
  set({ people: { ...state.people, [id]: { ...state.people[id], ...patch } } })
  if (inboxPage) inboxPage.people = true
  else savePeopleSoon()
}
export function useFog<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => sel(state),
  )
}
export const getState = () => state
/** Outside React: run `l` after every state change. Returns the unsubscribe. */
export const onState = (l: () => void) => (listeners.add(l), () => listeners.delete(l))
export const toast = (text: string) => set({ toast: { text, at: Date.now() } })
export const jumpTo = (id: string) => set({ jump: { id, at: Date.now() } })
export const isGroup = (id: string) => id.startsWith('g:')
/** Notes to self: a local-only chat that never touches the network. */
export const SAVED = 'saved'
/** The Fog guide: a scripted chat that lives only on this device (see guide.ts). */
export const GUIDE = 'guide'
/** Chats that exist only on this device: nothing in them is ever sent. */
export const isLocalChat = (id: string) => id === SAVED || id === GUIDE
export const TIMERS = [0, 30, 300, 3600, 86400, 604800]
export const timerLabel = (s = 0) => (!s ? tr('Off') : s < 60 ? tr('{n} seconds', { n: s }) : s < 3600 ? trn(s / 60, '1 minute', '{n} minutes') : s < 86400 ? trn(s / 3600, '1 hour', '{n} hours') : s < 604800 ? trn(s / 86400, '1 day', '{n} days') : tr('1 week'))

export const shortId = (id: string) => `${id.slice(0, 6)}…${id.slice(-4)}`
/** Display name for a person: our own name for them, else their shared name, else @username, else a short id. */
export const personName = (id: string, p = state.people[id]) => (id === state.me?.id ? tr('You') : p?.nick || p?.name || (p?.username ? `@${p.username}` : shortId(id)))
export const chatTitle = (c: Chat, p?: Person) => (c.id === SAVED ? tr('Saved Messages') : c.id === GUIDE ? tr('Fog Guide') : c.recovering ? tr('Updating group') : c.group ? c.name || tr('Group') : personName(c.id, p ?? state.people[c.id]))
export const chatAvatar = (c: Chat, p?: Person) => (c.id === GUIDE ? '/icon.svg' : c.group ? c.avatar : (p ?? state.people[c.id])?.avatar)
export const others = (c: Chat) => (isLocalChat(c.id) ? [] : c.group ? activeMembers(c.group).filter((m) => m !== state.me?.id) : [c.id])

// ---------- helpers ----------
const b64 = (u: Uint8Array) => {
  let s = ''
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000))
  return btoa(s)
}
const unb64 = (s: string) => {
  const raw = atob(s)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}
const te = new TextEncoder()
const td = new TextDecoder()

// Padding (like Signal): plaintexts are padded to multiples of 160 bytes before encryption so the
// server can't tell a "k" from a paragraph. ISO 7816-4 style: 0x80 then zeros.
const PAD = 160
export function pad(b: Uint8Array) {
  const out = new Uint8Array(Math.ceil((b.length + 1) / PAD) * PAD)
  out.set(b)
  out[b.length] = 0x80
  return out
}
export function unpad(b: Uint8Array) {
  let i = b.length - 1
  while (i >= 0 && b[i] === 0) i--
  return i >= 0 && b[i] === 0x80 ? b.subarray(0, i) : b
}

let acct: Account | null = null
const directory: Directory = new Directory((req) => rpc(req), () => set({ directory: { size: directory.size, alerts: directory.alerts } }))
export const dismissDirectoryAlerts = async () => (await directory.dismiss(), watchUsername())
/** Keep our copy of the username log fresh, and make sure our own username is still ours. */
function watchUsername() {
  if (acct && state.conn === 'online' && !unlinkedNow) return directory.watch(acct.id, state.me?.username ?? null)
}
setInterval(() => void watchUsername(), 6 * 3_600_000)
let q: Promise<unknown> = Promise.resolve()
/** Run crypto + persistence one at a time. Ratchet state must never fork. */
function serial<T>(fn: () => Promise<T> | T): Promise<T> {
  const p = q.then(fn)
  q = p.catch(() => {})
  return p
}
const saveAccount = () => kv('account', acct!.save())
// Each chat is its own record (plus an index), so a new message rewrites one chat, not all of them.
const dirty = new Set<string>()
let indexed = ''
async function saveChats(page?: InboxPage) {
  // The receive queue calls us again for the complete page, including its keys.
  if (inboxPage && !page) return
  const ids = [...dirty]
  dirty.clear()
  try {
    if (page) {
      const index = Object.keys(state.chats).join('\n')
      // Rebuild mutable chat snapshots on every retry. The user may have
      // read, changed, or removed a conversation while storage was paused.
      const records = new Map(page.records)
      for (const id of ids) records.set('chat:' + id, state.chats[id] ?? null)
      if (index !== indexed) records.set('chat-index', index)
      if (page.people) records.set('people', state.people)
      records.set('account', acct!.save())
      await kvBatch(records)
      indexed = index
      return
    }
    for (const id of ids) await kv(`chat:${id}`, state.chats[id] ?? null)
  } catch (e) {
    ids.forEach((id) => dirty.add(id)) // retried on the next save
    throw e
  }
  const index = Object.keys(state.chats).join('\n')
  if (index !== indexed) {
    await kv('chat-index', index)
    indexed = index // only once it's really stored, so a failed write is retried next save
  }
}
async function loadChats(): Promise<Record<string, Chat>> {
  const index = await kv<string>('chat-index')
  if (index === undefined) {
    // Migrate the old single-blob format.
    const legacy = (await kv<Record<string, Chat>>('chats')) ?? {}
    Object.keys(legacy).forEach((id) => dirty.add(id))
    state = { ...state, chats: legacy }
    await saveChats()
    await kv('chats', null)
    return legacy
  }
  indexed = index
  const chats: Record<string, Chat> = {}
  // Keep a few reads in flight while unlocking local history, without
  // attempting to decrypt every long conversation at once on a phone.
  const ids = index ? index.split('\n') : []
  for (let i = 0; i < ids.length; i += 12) {
    const slice = ids.slice(i, i + 12)
    const rows = await Promise.all(slice.map((id) => kv<Chat>('chat:' + id)))
    rows.forEach((c, j) => { if (c) chats[slice[j]] = c })
  }
  return chats
}
let chatTimer = 0
const saveChatsSoon = () => {
  clearTimeout(chatTimer)
  chatTimer = window.setTimeout(saveChats, 300)
}
let peopleTimer = 0
const savePeopleSoon = () => {
  clearTimeout(peopleTimer)
  peopleTimer = window.setTimeout(() => kv('people', state.people), 300)
}

// ---------- desktop app ----------
/** The native apps' bridge (desktop and phones). The page may call only the few commands in src-tauri/src/lib.rs. */
const desktop = (window as unknown as { __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__
export const isDesktop = !!desktop
/** Open a web link in a new tab, or in the native apps (which can't open windows themselves), the browser. */
export function openExternal(url: string) {
  if (desktop) desktop.invoke('open_url', { url }).catch(() => {})
  else window.open(url, '_blank', 'noopener,noreferrer')
}
/** onClick for a plain `<a target="_blank">`: in the native apps, hand the link to the browser instead. */
export function externalClick(e: { preventDefault(): void; stopPropagation(): void }, url: string) {
  e.stopPropagation()
  // An invite link from our own server: that's us.
  const u = URL.parse(url)
  if (u?.origin === SERVER.origin && /^#(add|join)=/.test(u.hash)) return e.preventDefault(), void (location.hash = u.hash)
  if (desktop) (e.preventDefault(), openExternal(url))
}
if (desktop) {
  // Unread count next to the menu bar icon and on the Dock icon (muted and archived chats don't count).
  let shown = -1
  listeners.add(() => {
    const n = state.phase === 'app' ? Object.values(state.chats).reduce((sum, c) => sum + badgeCount(c), 0) : 0
    if (n !== shown) desktop.invoke('set_unread', { count: (shown = n) }).catch(() => {})
  })
}

/**
 * Phone apps: a push token lets the server wake this device when a message arrives while Fog is closed
 * or in the background. The push itself only says "New message"; the message comes over the socket.
 */
let pushOn = false
/** Bumped by every registration (and logout): a phone slow to hand over a token mustn't undo a later "off". */
let pushGen = 0
async function registerPush() {
  const gen = ++pushGen
  const r = (await (desktop ? desktop.invoke('push_token', { on: state.settings.notifications !== false }) : webPush()).catch(() => null)) as { kind: string; token: string } | null
  if (!r) return // desktop and the web unless turned on: no push (no token on this phone either)
  // Superseded while we waited. The newer call sends its own answer, after this point in the socket's order.
  if (gen !== pushGen) return
  await rpc({ t: 'push', kind: r.kind, token: r.token }).catch(() => {})
  // A computer's browser keeps Fog running in the background, where it shows its own notifications.
  pushOn = !!r.token && (!!desktop || touchOnly)
  if (pushOn) rpc({ t: 'away', away: document.hidden }).catch(() => {})
}
const touchOnly = navigator.maxTouchPoints > 1 && matchMedia('(pointer: coarse)').matches
/** The server's Web Push key (older servers have none). */
let vapid = ''
/** Whether notifications can reach this browser while Fog is closed. (iPhones: only from the Home Screen.) */
export const canWebPush = () => !desktop && !!vapid && 'serviceWorker' in navigator && 'PushManager' in window
/** The browser's push address, or an empty token once it's off. Null if it was never on. */
async function webPush() {
  if (state.settings.webPush === undefined || !canWebPush()) return null
  if (!state.settings.webPush) return await dropWebPush(), { kind: 'web', token: '' }
  await navigator.serviceWorker.register(`/app/sw.js?text=${encodeURIComponent(tr('New message or call'))}`, { scope: '/app/' })
  const { pushManager } = await navigator.serviceWorker.ready
  const key = unb64url(vapid)
  let sub = await pushManager.getSubscription()
  // From before the server's key changed: it can't be used any more.
  if (sub && b64url(new Uint8Array(sub.options.applicationServerKey ?? new ArrayBuffer(0))) !== vapid) await sub.unsubscribe(), (sub = null)
  // Browsers cut off from their push service (or built without one) can leave this hanging.
  const late = new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 20_000))
  sub ??= await Promise.race([pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) }), late])
  return { kind: 'web', token: sub.endpoint }
}
/** From Settings (a tap: browsers only ask for permission then). */
export async function setWebPush(on: boolean) {
  if (on) {
    if ((await Notification.requestPermission()) !== 'granted') return toast('Notifications for Fog are blocked in your browser settings')
    const old = state.settings
    set({ settings: { ...old, webPush: true } })
    try {
      await webPush()
    } catch {
      set({ settings: { ...state.settings, webPush: old.webPush } })
      return toast(tr("This browser couldn't turn on notifications"))
    }
  }
  updateSettings({ webPush: on })
}
/** Give up the browser's push address. */
async function dropWebPush() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration('/app/')
    await (await reg?.pushManager?.getSubscription())?.unsubscribe()
    await reg?.unregister()
  } catch {} // not supported here
}
/** Opening Fog clears the "New message" it was opened for. */
const clearPushed = () => {
  if (!desktop && !document.hidden && state.settings.webPush) navigator.serviceWorker?.getRegistration('/app/').then((r) => r?.getNotifications()).then((ns) => ns?.forEach((n) => n.close()), () => {})
}
document.addEventListener('visibilitychange', clearPushed)
// In the background the socket may live on for a while, but nobody's looking: ask for pushes.
document.addEventListener('visibilitychange', () => pushOn && state.conn === 'online' && rpc({ t: 'away', away: document.hidden }).catch(() => {}))

// ---------- theme ----------
const mq = matchMedia('(prefers-color-scheme: dark)')
let shownBars = ''
/** The theme is also kept outside the encrypted store: the lock screen and the first paint need it. */
function savedLook(): Partial<Settings> {
  try {
    const { theme, oled, accent } = JSON.parse(globalThis.localStorage?.getItem('fog-look') ?? '{}')
    return { ...(['light', 'dark'].includes(theme) && { theme }), ...(oled === true && { oled }), ...(ACCENTS.includes(accent) && { accent }) }
  } catch {
    return {}
  }
}
function saveLook() {
  try {
    const { theme, oled, accent } = state.settings
    globalThis.localStorage?.setItem('fog-look', JSON.stringify({ theme, oled, accent }))
  } catch {}
}
function applyTheme() {
  const s = state.settings
  const t = s.theme === 'system' ? (mq.matches ? 'dark' : 'light') : s.theme
  const root = document.documentElement
  root.dataset.theme = t
  root.dataset.oled = String(t === 'dark' && !!s.oled)
  root.dataset.accent = s.accent ?? 'amber'
  root.style.setProperty('--msg', `${s.textSize}px`)
  const bar = t === 'light' ? '#ffffff' : s.oled ? '#000000' : '#17202a' // --panel in index.css
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', bar)
  // Native apps: the system bars (phones) or the title bar (desktop) match too.
  const bars = `${s.theme} ${bar}`
  if (bars !== shownBars) desktop?.invoke('set_theme', { theme: s.theme, dark: t === 'dark', bar }).catch(() => {})
  shownBars = bars
}
mq.addEventListener('change', applyTheme)
applyTheme()

// ---------- boot ----------
type Meta = { username: string | null; skipped?: boolean; settings?: Partial<Settings>; profile?: Profile; blocked?: string[]; ak?: string; akAt?: number; trust?: string; wk?: string; /** The wrap key has gone out to our contacts and other devices. */ wkOut?: boolean }

let acceptedThisBoot = false
export async function acceptTerms() {
  await kv('hostedTerms', TERMS_VERSION)
  acceptedThisBoot = true
  if (state.phase === 'terms') set({ phase: 'loading' })
}

/**
 * Native apps, before there's an account: use another Fog server. It has to answer like one, both on
 * its socket and to requests from the app (its FOG_CORS_ORIGINS), before we switch.
 */
export async function useServer(address: string) {
  if (await kv('account')) throw new Error(tr('Log out first to use another server.'))
  let url: URL
  try {
    if (/\s/.test(address)) throw 0 // URL would escape it
    url = new URL(/^[a-z]+:\/\//i.test(address) ? address : `https://${address}`)
  } catch {
    throw new Error(tr("That isn't a server address. It looks like fog.example.com."))
  }
  if (url.protocol !== 'https:') throw new Error(tr('The server needs an address that starts with https://'))
  const sock = new WebSocket(`wss://${url.host}/ws`)
  try {
    await new Promise<void>((res, rej) => {
      setTimeout(rej, 10_000)
      sock.onerror = sock.onclose = rej
      sock.onmessage = (e) => (JSON.parse(e.data).t === 'challenge' ? res() : rej())
    })
    await fetch(`${url.origin}/blob/${'0'.repeat(32)}`, { signal: AbortSignal.timeout(10_000) })
  } catch {
    throw new Error(tr('No Fog server answered at {host}. Check the address and your connection.', { host: url.host }))
  } finally {
    sock.onclose = null
    sock.close()
  }
  if (DEFAULT_SERVER && url.origin === new URL(DEFAULT_SERVER).origin) localStorage.removeItem('fog-server')
  else localStorage.setItem('fog-server', url.origin)
  location.reload()
}

export function openAccountDeletion() {
  set({ phase: 'delete' })
}

export async function boot() {
  // One tab owns the keys. Two tabs advancing the same ratchet would corrupt sessions.
  // On reload the old page may still hold the lock for a moment, so wait instead of failing;
  // show "open in another tab" only if it takes a while, and take over once that tab closes.
  await new Promise<void>((res) => {
    const t = setTimeout(() => set({ phase: 'locked' }), 1500)
    navigator.locks.request('fog-owner', () => {
      clearTimeout(t)
      res()
      return new Promise(() => {})
    })
  })
  set({ phase: 'loading' })
  await init()
  // App lock: wait for the passcode or passkey before reading anything.
  if (await lockEnabled()) {
    lockPrivacy(true)
    set({ phase: 'unlock' })
    await waitFor(isUnlocked)
    set({ phase: 'loading' })
  }
  const saved = await kv<Uint8Array>('account')
  const meta = (await kv<Meta>('meta')) ?? null
  if (meta?.settings) set({ settings: { ...state.settings, ...meta.settings } })
  // New accounts and newly linked devices start with this version. Only show
  // an upgrade hint to existing installations, after app lock has opened.
  if (!saved) set({ settings: { ...state.settings, seenRelease: RELEASE } })
  applyTheme()
  saveLook()
  if (saved) {
    acct = Account.load(saved)
    skipped = !!meta?.skipped
    myAk = meta?.ak ?? b64(crypto.getRandomValues(new Uint8Array(16)))
    akAt = meta?.akAt ?? 0
    const savedWk = meta?.wk
    myWk = acct.is_main ? b64(acct.wrap_key()) : isWk(savedWk) ? savedWk : ''
    wkOut = !!meta?.wkOut
    pinnedTrust = meta?.trust ?? null
    set({ me: { id: acct.id, username: meta?.username ?? null, device: acct.device, main: acct.is_main }, profile: meta?.profile ?? state.profile })
  }
  await directory.load()
  // Deletion stays available to people who decline the terms, even after uninstalling.
  if (!bot && new URLSearchParams(location.search).has('delete')) return openAccountDeletion()
  if (!bot && hostedService(SERVER) && (!saved || await kv('hostedTerms') !== TERMS_VERSION)) {
    set({ phase: 'terms' })
    await waitFor(() => acceptedThisBoot || state.phase === 'delete')
    if (state.phase === 'delete') return
  }
  let queued: GroupNotice[] = []
  if (saved) {
    outbox = (await kv<Payload[]>('outbox')) ?? []
    const pending = await kv<PendingReceipts>(pendingReceiptKey)
    if (pending) {
      for (const { peer, packet } of pending.replies) receipts.add(peer, packet)
      for (const [chat, at] of pending.reads) pendingReads.set(chat, at)
      receiptsSaved = true
    }
    queued = await groupOutbox.load()
    // Connect while the chats load: the network round trips (TLS, sign-in) overlap reading the
    // database, and whatever the server sends waits for `loaded` (see onPush).
    connect()
  }
  kept = (await kv<Kept>('kept')) ?? {}
  set({ chats: await loadChats(), people: (await kv<Record<string, Person>>('people')) ?? {}, stickers: (await kv<Att[]>('stickers')) ?? [], gifs: (await kv<Att[]>('gifs')) ?? [], blocked: meta?.blocked ?? [], folders: (await kv<Folders>('folders'))?.list ?? [], joins: (await kv<Join[]>('joins')) ?? [] })
  // The outbox is written before the local chat. Repair a crash between those
  // commits before replaying incoming messages or publishing the queued snapshots.
  for (const p of queued) {
    if (p.t === 'group') await onGroup(acct!.id, p, Date.now())
    else await leftHere(p.g, p.gv, Date.now())
  }
  if (queued.length) await saveChats()
  if (saved) {
    await findRetiredGroups()
    await releaseBroadcasts()
  }
  markLoaded()
  if (!saved) return set({ phase: 'welcome' })
  set({ phase: meta?.username || meta?.skipped ? 'app' : 'username' })
}
/** Chats, contacts and blocks are in memory: until then, what the server sends waits (onPush). */
let markLoaded!: () => void
const loaded = new Promise<void>((r) => (markLoaded = r))

/** Create a new account, or restore one from its phrase. Resolves once the server knows our keys. */
export async function createAccount(phrase: string): Promise<void> {
  acct = Account.create(phrase, Date.now())
  myAk = b64(crypto.getRandomValues(new Uint8Array(16)))
  myWk = b64(acct.wrap_key())
  // A new account has nobody to tell yet; a restored one tells its contacts as it writes to them.
  wkOut = true
  pinnedTrust = null
  await saveAccount()
  await kv('uploaded', null)
  // Until the old backup is back (or turns out not to exist), nothing may replace it on the server.
  await kv('restore', true)
  set({ me: { id: acct.id, username: null, device: acct.device, main: true } })
  await saveMeta()
  signupError = null
  connect()
  await waitFor(() => state.conn === 'online' || !!signupError)
  if (signupError) {
    // Start clean so a retry gets fresh keys and a fresh connection.
    ws?.close()
    ws = null
    await kv('account', null)
    throw new Error(signupError)
  }
  // Restoring from the phrase: the chats come back from the backup, if there is one.
  await tryRestore()
  // A brand-new account starts with the guide, as a first chat to try things in.
  if (!Object.keys(state.chats).length) guide?.start()
  set({ phase: state.me?.username ? 'app' : 'username' })
}
let signupError: string | null = null

let skipped = false
// Sealed sender: our access key (shared only with accepted contacts) and the server's pinned trust root.
let myAk = ''
/** When myAk was made, so a device that was offline can't bring back a key a block replaced. */
let akAt = 0
let pinnedTrust: string | null = null
// Sealed sender, second lock. libsignal seals the sender's name to our identity key with X25519
// alone, so whoever kept sealed messages (the server) could read who sent them once a quantum
// computer exists. Contacts therefore wrap each sealed message once more, in AES-256-GCM under our
// wrap key: 32 bytes from the recovery phrase that the server never sees, shared with contacts inside
// Signal messages (next to the access key) and handed to our linked devices. Every contact holds it,
// so it hides senders from the server, not from a contact who also had the server's records.
// A device says it can open wrapped messages by putting `w: 1` in what it sends; a sender wraps only
// for devices that said so in their latest message, so older apps keep getting what they can read.
let myWk = ''
let wkOut = false
const isWk = (k: unknown): k is string => typeof k === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(k)
/** First byte of a wrapped sealed message (libsignal's own start 0x1_ or 0x2_), then iv + ciphertext. */
const WRAPPED = 0xf1
// Inside the recipient's wrap only. The relay still sees an ordinary wrapped sealed message.
const SEALED_GROUP = 0xf2
const wrapKey = (wk: string, use: 'encrypt' | 'decrypt') => crypto.subtle.importKey('raw', bytes(unb64(wk)), 'AES-GCM', false, [use])
async function sealWrap(wk: string, sealed: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  return new Uint8Array([WRAPPED, ...iv, ...new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await wrapKey(wk, 'encrypt'), bytes(sealed)))])
}
type Outer = { body: Uint8Array; wrapped: boolean }
/** The outer AES layer has no ratchet. Start opening a bounded page together,
 * reusing the imported key. Keep the inner Signal operations strictly ordered. */
function openWrappers(items: Envelope[]) {
  let key: Promise<CryptoKey> | undefined
  const open = async (m: Envelope): Promise<Outer | null> => {
    try {
      const raw = unb64(m.body)
      if (raw[0] !== WRAPPED) return { body: raw, wrapped: false }
      if (!myWk) throw new Error('no wrap key')
      key ??= wrapKey(myWk, 'decrypt')
      const body = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(1, 13) }, await key, raw.subarray(13))
      return { body: new Uint8Array(body), wrapped: true }
    } catch (e) {
      console.warn('failed to open message wrapper', e)
      return null
    }
  }
  // A previously linked device can receive its first wrap key earlier in
  // this very page. In that case wait until we reach the sealed message.
  const opened = myWk ? items.map((m) => m.sealed ? open(m) : undefined) : []
  return (i: number) => opened[i] ?? open(items[i])
}
/** A payload as it goes into a Signal message: padded JSON, saying whether this device opens wrapped sealed messages. */
const onWire = (p: object) => pad(te.encode(JSON.stringify({ ...p, w: myWk ? 1 : undefined, gr: 2 })))
/** Remember whether this device of `from` opens wrapped sealed messages, going by its latest message. */
function noteCapabilities(from: string, dev: number, p: Payload & { w?: number; gr?: number }) {
  if (from === acct?.id) return
  const { wd = [], gd = [] } = state.people[from] ?? {}
  const broadcast = p.t === 'sk' && !p.key
  const wrap = broadcast || p.w === 1
  const groups = broadcast || p.gr === 2
  if (wd.includes(dev) === wrap && gd.includes(dev) === groups) return
  const update = (xs: number[], on: boolean) => on ? [...new Set([...xs, dev])] : xs.filter((d) => d !== dev)
  setPerson(from, { wd: update(wd, wrap), gd: update(gd, groups) })
}
function saveMeta() {
  return kv<Meta>('meta', { username: state.me?.username ?? null, skipped, settings: state.settings, profile: state.profile, blocked: state.blocked, ak: myAk, akAt, trust: pinnedTrust ?? undefined, wk: myWk || undefined, wkOut })
}

export function skipUsername() {
  skipped = true
  set({ phase: 'app' })
  saveMeta()
}

export function updateSettings(patch: Partial<Settings>) {
  set({ settings: { ...state.settings, ...patch } })
  applyTheme()
  saveLook()
  saveMeta()
  if ('notifications' in patch || 'webPush' in patch) registerPush()
  // Backups off: delete the copy on the server too (see dropBackup). Back on: make one now.
  if (patch.backup === false && acct?.is_main) void kv('backupDrop', true).then(dropBackup)
  if (patch.backup === true) void kv('backupDrop', null).then(() => backupNow(true))
  if (patch.backup === false || 'backupMedia' in patch) (mediaAtLast = 0), void backupMedia()
}

/** The background a chat shows: its own, or the one for every chat. */
export const wallOf = (s: Settings, chat?: string): Wall => (chat && s.walls?.[chat]) || s.wall || FOG_WALL
const FOG_WALL: Wall = { k: 'fog' } // one object, so useFog sees no change
/** Change the background of every chat, or of one (`null`: back to the same as the others). */
export function setWall(wall: Wall | null, chat?: string) {
  const old = chat ? state.settings.walls?.[chat] : state.settings.wall
  const { [chat ?? '']: _, ...rest } = state.settings.walls ?? {}
  updateSettings(chat ? { walls: wall ? { ...rest, [chat]: wall } : rest } : { wall: wall ?? undefined })
  if (old?.k === 'photo') release([old.lid])
}
/** Use a photo as the background. It's shrunk, and stays on this device. */
export async function setWallPhoto(file: File, chat?: string) {
  const a = await prepare(file).catch(() => null)
  if (a?.kind === 'photo') return setWall({ k: 'photo', lid: a.lid, dim: 20 }, chat)
  if (a) void dropLocal(a.lid)
  toast(tr("Fog can't open that photo. Try another one."))
}

/** Update our display name / photo and push it (encrypted) to everyone we've written to. */
export function setProfile(patch: Partial<Omit<Profile, 'v'>>) {
  set({ profile: { ...state.profile, ...patch, v: Date.now() } })
  saveMeta()
  mirror({ t: 'acct', profile: state.profile, ak: myAk, akAt, wk: myWk || undefined })
  const ids = new Set<string>()
  for (const c of Object.values(state.chats)) if (c.messages.some((m) => m.mine) && !c.group?.left) others(c).forEach((m) => ids.add(m))
  ids.forEach((id) => shareProfile(id).catch(() => {}))
}

export async function checkUsername(name: string): Promise<'available' | 'taken' | 'invalid'> {
  if (!/^[a-z][a-z0-9_]{2,31}$/.test(name)) return 'invalid'
  try {
    const r = await rpc({ t: 'lookup', name })
    return r.id === state.me?.id ? 'available' : 'taken'
  } catch (e) {
    return (e as Error).message === 'not_found' ? 'available' : 'taken'
  }
}

export async function claimUsername(name: string) {
  const r = await rpc({ t: 'username', name })
  set({ me: { ...state.me!, username: r.username }, phase: 'app' })
  await saveMeta()
  void watchUsername()
}

export async function logout() {
  pushGen++ // a token still on its way must not register after the "off" below
  // A linked device also takes itself off the account, so it stops receiving copies.
  if (acct && !acct.is_main) await rpc({ t: 'unlink', device: acct.device }).catch(() => {})
  // The main device stays, but this phone's push token goes, so it stops being woken for this account.
  else if (acct) await rpc({ t: 'push', kind: '', token: '' }).catch(() => {})
  unlinkedNow = true
  ws?.close()
  await dropWebPush()
  await kvClear()
  location.reload()
}
/** A fresh browser can prove ownership without registering a new account or restoring chat history. */
export async function deleteFromBrowser(phrase: string) {
  const localAccount = acct
  const owner = localAccount?.is_main ? localAccount : Account.create(phrase, Date.now())
  try {
    if (localAccount && owner.id !== localAccount.id) throw new Error(tr('These words belong to a different account.'))
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`${wsBase()}/ws`)
      const finish = (error?: string) => {
        clearTimeout(timeout)
        socket.onmessage = socket.onclose = socket.onerror = null
        socket.close()
        if (error) reject(new Error(error))
        else resolve()
      }
      const interrupted = () => finish(tr("Couldn't confirm deletion. Check your connection and try again."))
      const timeout = window.setTimeout(interrupted, 60_000)
      socket.onerror = socket.onclose = interrupted
      socket.onmessage = ({ data }) => {
        try {
          const m = JSON.parse(data)
          if (m.t === 'challenge') socket.send(JSON.stringify(loginProof(owner, m.nonce)))
          else if (m.t === 'ready') {
            if (!m.registered) return finish(tr('There is no active account for this key on this server.'))
            socket.send(JSON.stringify({ t: 'delete_account', rid: 1 }))
          } else if (m.error) finish(tr('The server could not authorize or complete deletion.'))
          else if (m.rid === 1) finish()
        } catch { interrupted() }
      }
    })
    await finishDeletion()
  } finally {
    if (owner !== localAccount) owner.free()
  }
}

/** A failed local wipe cannot undo a confirmed server deletion. */
async function finishDeletion() {
  const hadLocalAccount = !!acct
  acct?.free()
  acct = null
  await dropWebPush()
  let localDeletionFailed = false
  if (hadLocalAccount) {
    try { await kvClear() }
    catch { localDeletionFailed = true }
  }
  set({ phase: 'deleted', me: null, localDeletionFailed })
}
/** Main device: delete the account from the server, then erase this device like logging out. */
export async function deleteAccount() {
  await rpc({ t: 'delete_account' })
  unlinkedNow = true
  ws?.close()
  await finishDeletion()
  if (!state.localDeletionFailed) location.reload()
}
export const loadDevices = () => refreshDevices()

/** The lock screen calls this after db.unlockWith…() succeeds; boot() then carries on. */
export const unlocked = () => listeners.forEach((l) => l())
/** Lock now: reloading drops every key and message from memory. */
export const lockNow = () => location.reload()

// Auto-lock after inactivity (only when the app lock is on).
let lastActive = Date.now()
for (const e of ['pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(e, () => (lastActive = Date.now()), { passive: true })
const autoLock = async () => {
  const mins = state.settings.autoLock
  const inCall = !!document.querySelector('[data-call]')
  if (acct && ['app', 'terms', 'delete'].includes(state.phase) && mins > 0 && !inCall && Date.now() - lastActive > mins * 60_000 && (await lockEnabled())) lockNow()
}
setInterval(autoLock, 15_000)
// Back from another app: check right away, not up to 15 s later with the chats on screen.
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void autoLock())

export const phrase = () => acct?.phrase ?? ''
export const safetyNumber = (peer: string) => acct?.safety_number(peer) ?? ''
export const safetyQr = (peer: string) => b64(acct!.safety_qr(peer))
/** Check a scanned safety code; on a match the contact is marked verified. */
export function verifySafetyCode(peer: string, scanned: string) {
  let ok = false
  try {
    ok = acct!.safety_compare(peer, unb64(scanned))
  } catch {}
  if (ok) setPerson(peer, { verified: true })
  return ok
}
export const setVerified = (peer: string, verified: boolean) => setPerson(peer, { verified })

/** Resolves once connected to the server. */
export const waitOnline = () => waitFor(() => state.conn === 'online')
function waitFor(cond: () => boolean): Promise<void> {
  return new Promise((res) => {
    if (cond()) return res()
    const l = () => cond() && (listeners.delete(l), res())
    listeners.add(l)
  })
}

// ---------- connection ----------
let ws: WebSocket | null = null
let rid = 0
let backoff = 500
let reconnect: ReturnType<typeof setTimeout> | undefined
const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>()

type Replay = { total: number; saved: number; batch: boolean }
let relayOffset = 0
let resumedAt = 0
function connect() {
  clearTimeout(reconnect)
  if (unlinkedNow || !acct) return
  ws?.close()
  set({ conn: 'connecting', sync: undefined })
  const sock = (ws = new WebSocket(`${SERVER.protocol === 'https:' ? 'wss' : 'ws'}://${SERVER.host}/ws`))
  let ready = Promise.resolve()
  let replay: Replay | undefined
  let paged = false
  const buffer = new InboxBuffer()
  const session = (total = 0): Replay => ({ total, saved: 0, batch: paged })
  const enqueue = (items: Envelope[], session?: Replay, done = false) => {
    // RPC replies bypass the queue. Login (and loading the local keys) must
    // finish before the first ciphertext can be decrypted.
    void ready.then(() => {
      if (ws === sock && state.conn === 'online' && !unlinkedNow) return receivePage(sock, items, session, done)
    }).catch((error) => {
      console.warn('inbox interrupted', error)
      if (ws === sock) sock.close()
    })
  }
  // A suspended view can also resume without a new login. Coalesce
  // already-queued frames, ending the batch before the first live arrival.
  let resumed: Replay | undefined
  let idle: ReturnType<typeof setTimeout>
  const flush = () => {
    if (!resumed) return
    clearTimeout(idle)
    enqueue(buffer.take(), resumed, true)
    resumed = undefined
  }
  sock.onmessage = (e) => {
    if (ws !== sock || unlinkedNow) return
    const m = JSON.parse(e.data)
    if (m.rid !== undefined) {
      // Old relays finish replay before answering even the first RPC.
      if (replay && !paged) {
        enqueue(buffer.take(), replay, true)
        replay = undefined
      }
      const p = pending.get(m.rid)
      pending.delete(m.rid)
      m.error ? p?.rej(Object.assign(new Error(m.error), { data: m })) : p?.res(m)
    } else if (m.t === 'ready') {
      paged = Number.isSafeInteger(m.sync?.total) && m.sync.total >= 0
      relayOffset = paged && Number.isFinite(m.sync.now) ? m.sync.now - Date.now() : 0
      resumedAt = 0
      if (paged ? m.sync.total > 0 : m.registered) {
        replay = session(paged ? m.sync.total : 0)
      }
      ready = onPush(m, sock)
    } else if (m.t === 'sync' && replay && paged) {
      if (!Array.isArray(m.msgs) || m.msgs.length > PAGE_SIZE) return sock.close()
      enqueue(m.msgs, replay, m.done === true)
      if (m.done) replay = undefined
    } else if (m.t === 'msg') {
      if (replay && !paged) {
        const items = buffer.add(m)
        if (items) enqueue(items, replay)
      } else if (queuedBeforeResume(m.ts, Date.now() + relayOffset, resumedAt, paged)) {
        resumed ??= session()
        const items = buffer.add(m)
        if (items) enqueue(items, resumed)
        clearTimeout(idle)
        idle = setTimeout(flush, 40)
      } else {
        flush()
        enqueue([m])
      }
    } else void onPush(m, sock)
  }
  sock.onclose = () => {
    clearTimeout(idle)
    if (ws !== sock || unlinkedNow) return
    ws = null // A slow local login must never mark this closed connection online.
    set({ conn: 'offline', sync: undefined })
    pending.forEach((p) => p.rej(new Error('offline')))
    pending.clear()
    // Focus or the browser's online event can reconnect before this fires.
    // Never replace the new socket and strand its in-flight deliveries.
    reconnect = setTimeout(connect, backoff)
    backoff = Math.min(backoff * 2, 15000)
  }
}

/**
 * Heartbeat. A phone app in the background or a Mac app hidden in the menu bar can have its
 * connection die without the socket noticing, and then it looks connected while nothing arrives.
 * So every 30 s while Fog is open, and right away when it comes back to the front or the network
 * returns, ask the server something small; no answer within 5 s means reconnect now.
 */
async function checkAlive(resumed = false) {
  if (!acct || unlinkedNow || !['welcome', 'username', 'app'].includes(state.phase)) return
  if (state.conn === 'offline') {
    backoff = 500 // back from the background or offline: reconnect now, not after the backoff
    return connect()
  }
  if (state.conn !== 'online' || ws?.readyState !== WebSocket.OPEN) return
  const sock = ws
  // Back on a phone after a while away: the connection is probably gone, so give the ping less time.
  const dead = setTimeout(() => {
    if (ws !== sock) return
    pending.forEach((p) => p.rej(new Error('offline')))
    pending.clear()
    connect()
  }, resumed ? 1500 : 5000)
  // Any answer (even an error) proves the connection is alive. `away` also tells the server
  // whether anyone's looking, which phones need for push.
  await rpc({ t: 'away', away: document.hidden }).catch(() => {})
  clearTimeout(dead)
}
setInterval(() => document.visibilityState === 'visible' && void checkAlive(), 30_000)
let hiddenAt = 0
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return void (hiddenAt = Date.now())
  const resumed = !!hiddenAt && Date.now() - hiddenAt > 20_000
  hiddenAt = 0
  if (resumed) resumedAt = Date.now() + relayOffset
  void checkAlive(resumed)
})
window.addEventListener('online', () => void checkAlive())
window.addEventListener('offline', () => void checkAlive(true))
window.addEventListener('focus', () => void checkAlive())

function rpc(req: Record<string, unknown>): Promise<any> {
  // Before `ready` the socket isn't authenticated; only the key upload in the ready handler may go out.
  if (ws?.readyState !== WebSocket.OPEN || (state.conn !== 'online' && req.t !== 'keys'))
    return Promise.reject(new Error('offline'))
  const id = ++rid
  return new Promise((res, rej) => {
    pending.set(id, { res, rej })
    ws!.send(JSON.stringify({ ...req, rid: id }))
  })
}

// Older relays accept only individual acks. Keep the number in flight
// bounded and fall back to their sustained rate after a burst.
const unacked = new Set<number>()
let sendingAcks = false
async function flushAcks() {
  if (sendingAcks) return
  sendingAcks = true
  try {
    let paced = false
    while (unacked.size && state.conn === 'online' && !unlinkedNow) {
      if (paced) await new Promise((resolve) => setTimeout(resolve, 1000))
      if (state.conn !== 'online' || unlinkedNow) break
      const ids: number[] = []
      for (const id of unacked) {
        ids.push(id)
        if (ids.length >= (paced ? 45 : 128)) break
      }
      await Promise.all(ids.map(async (id) => {
        try {
          await rpc({ t: 'ack', id })
          unacked.delete(id)
        } catch {
          paced = true
        }
      }))
    }
  } finally {
    sendingAcks = false
  }
}

// Send one receipt at a time behind the inbox. In a busy group, queueing
// every sender's round trip ahead of the next page stalls the entire sync.
const receipts = new Receipts()
const pendingReads = new Map<string, number>()
type PendingReceipts = { replies: ReturnType<Receipts['snapshot']>; reads: [string, number][] }
const pendingReceiptKey = 'inbox-receipts'
let receiptsSaved = false
let sendingReceipts = false
async function flushReceipts() {
  if (sendingReceipts) return
  sendingReceipts = true
  try {
    while (!state.sync && state.conn === 'online' && !unlinkedNow) {
      if (ownDevices.length && pendingReads.size) {
        for (const [chat, at] of pendingReads) {
          if (state.chats[chat] && !state.chats[chat].request) mirror({ t: 'read', chat, at })
        }
        pendingReads.clear()
      }
      const next = receipts.take()
      if (!next) {
        if (receiptsSaved && !pendingReads.size) {
          receiptsSaved = false
          void kv(pendingReceiptKey, null).catch(() => {})
        }
        break
      }
      const { peer, packet } = next
      const chat = state.chats[packet.g ?? peer]
      if (!chat || chat.request || isBlocked(peer)) continue
      if (packet.t === 'receipt' && packet.s === 'read' && !state.settings.readReceipts) continue
      try {
        await deliver(peer, packet)
      } catch (e) {
        if (e instanceof Error && (e.message === 'offline' || e.message === 'slow_down')) {
          receipts.add(peer, packet)
          if (e.message === 'slow_down') setTimeout(flushReceipts, 2000)
          break
        }
      }
    }
  } finally {
    sendingReceipts = false
  }
}

function loginProof(account: Account, nonce: string) {
  const challenge = te.encode(`fog-auth-v1|${SERVER.host}|${nonce}`)
  const auth: Record<string, unknown> = { id: account.id, device: account.device, sig: b64(account.sign(challenge)) }
  // Device 1 also proves the key derived from the recovery phrase, for as long as it's the main device.
  if (account.is_main && account.device === 1) Object.assign(auth, { main: account.main_public(), msig: b64(account.main_sign(challenge)) })
  // Every other device signs with its own login key, so the shared identity key alone can't sign in as them.
  else Object.assign(auth, { dkey: account.device_public(), dsig: b64(account.device_sign(challenge)) })
  return auth
}

async function onPush(m: any, sock: WebSocket) {
  // Signing in can start before the chats are loaded; everything after it waits for them (in order).
  if (m.t !== 'challenge') await loaded
  if (ws !== sock || unlinkedNow) return
  switch (m.t) {
    case 'challenge': {
      authNonce = m.nonce
      const auth = loginProof(acct!, m.nonce)
      // A newly linked device's first login carries the approval token from the main device.
      if (linkToken) auth.token = linkToken
      auth.name = deviceName()
      auth.sync = true
      ws!.send(JSON.stringify(auth))
      break
    }
    case 'ready': {
      backoff = 500
      // First connect on this device: replace any keys an old device left on the server.
      const uploaded = await kv<boolean>('uploaded')
      if (!uploaded) {
        try {
          await serial(async () => {
            const keys = JSON.parse(acct!.keys(100, 40))
            await saveAccount()
            // New accounts pay a small proof-of-work (about a second) so signups can't be scripted cheaply.
            const pow = m.registered ? undefined : solve_pow(authNonce, m.pow ?? 20)
            await rpc({ t: 'keys', keys, replace: true, pow })
            await kv('uploaded', true)
          })
        } catch (e) {
          signupError =
            (e as Error).message === 'signup_limit' ? tr('Too many new accounts from your network. Try again in a few minutes.') : tr("Couldn't create your account. Check your connection and try again.")
          listeners.forEach((l) => l())
          return
        }
      }
      if (ws !== sock || unlinkedNow) return
      if (m.username && m.username !== state.me?.username) {
        // Only this device can change it, so if we didn't, that's worth seeing.
        if (acct!.is_main && state.me?.username) toast(tr('Your username is now @{username}', { username: m.username }))
        set({ me: { ...state.me!, username: m.username } })
        saveMeta()
      }
      vapid = typeof m.vapid === 'string' ? m.vapid : ''
      set({ backup: { ...state.backup, limit: typeof m.media === 'number' ? m.media : undefined } })
      // Sealed sender setup: pin the server's trust root on first sight, register our access key.
      if (typeof m.trust === 'string') {
        if (!pinnedTrust) pinnedTrust = m.trust
        else if (pinnedTrust !== m.trust) console.warn('server trust root changed; sealed messages will be refused')
      }
      const newAk = !myAk
      if (newAk) myAk = b64(crypto.getRandomValues(new Uint8Array(16)))
      saveMeta()
      const backlog = m.sync ? m.sync.total > 0 : m.registered
      set({ conn: 'online', sync: backlog ? { total: m.sync?.total ?? 0, saved: 0 } : undefined })
      void flushAcks()
      void flushReceipts()
      drainMedia()
      linkToken = null
      refreshDevices()
      // Decrypt as soon as local keys are ready. Don't hold the first page
      // behind an extra round trip or generating a new supply of prekeys.
      void afterLogin(sock, newAk, uploaded ? m : undefined).catch((e) => console.warn('login maintenance', e))
      break
    }
    case 'prekeys':
      topUp(m.count, m.kyber ?? 40)
      break
    case 'devices':
      refreshDevices()
      break
    case 'unlinked':
      unlinkedHere()
      break
    case 'error':
      if (m.error === 'unlinked') unlinkedHere()
      else console.error('server:', m.error)
  }
}

/** Ask the browser not to clear Fog's data when the device runs low on space: it holds our keys. */
async function keepStorage() {
  try {
    if (!desktop && !(await navigator.storage.persisted())) await navigator.storage.persist()
  } catch {} // not supported here
}

async function afterLogin(sock: WebSocket, newAk: boolean, replenish?: { prekeys: number; kyber?: number }) {
  // Register before sending. A linked device that was offline may still
  // hold a key from before a block and must never put the old one back.
  if (acct!.is_main || newAk) await rpc({ t: 'access', key: myAk }).catch(() => {})
  if (ws !== sock || unlinkedNow) return
  void registerPush()
  clearPushed()
  void watchUsername()
  void keepStorage()
  await waitFor(() => !state.sync || ws !== sock || unlinkedNow)
  if (ws !== sock || state.conn !== 'online' || unlinkedNow) return

  if (replenish) {
    const { prekeys, kyber = 0 } = replenish
    if (prekeys < 20 || kyber < 10) void topUp(prekeys, kyber).catch(() => {})
    void serial(async () => {
      if (!acct!.rotate(Date.now())) return
      const keys = JSON.parse(acct!.keys(0, 0))
      await saveAccount()
      await rpc({ t: 'keys', keys })
    }).catch(() => {})
  }
  if (acct!.is_main && !wkOut) {
    wkOut = true
    setProfile({})
  }
  // Finish restoring before a new backup could replace the old one.
  if (acct!.is_main) void (async () => ((await kv('restore')) ? (await tryRestore()) && backupSoon() : backupSoon()))()
  recoverGroups()
  void groupOutbox.flush()
  void retryPending()
  void flushOutbox()
  if (state.phase === 'app') handleInvite()
}

// ---------- devices ----------
let linkToken: string | null = null
let unlinkedNow = false
/** Device ids of ours that can receive messages (this one included). */
let ownDevices: number[] = []
const otherDevices = () => ownDevices.filter((d) => d !== acct?.device)
async function refreshDevices() {
  try {
    const r = await rpc({ t: 'devices' })
    const before = state.devices
    const devices: DeviceInfo[] = r.devices.map((d: DeviceInfo) => ({ ...d, main: d.id === (r.main ?? 1) }))
    set({ devices })
    ownDevices = r.devices.filter((d: DeviceInfo) => d.ready).map((d: DeviceInfo) => d.id)
    if (pendingReads.size) void flushReceipts()
    // Tell every device when one is added, so a device you didn't link can't hide.
    for (const d of r.devices as DeviceInfo[])
      if (before.length && d.ready && !before.some((b) => b.id === d.id && b.ready) && d.id !== acct?.device) toast(tr('New device linked to your account: {device}', { device: d.name ?? tr('Device {id}', { id: d.id }) }))
    // Another device took over as the main one. (Not while restoring: the server hears about that first.)
    const main = devices.find((d) => d.main)
    if (r.main && r.main !== acct?.device && acct?.is_main && !takingOver && (await kv('uploaded'))) {
      if (!devices.some((d) => d.id === acct?.device)) return void unlinkedHere() // and unlinked this one since
      if (await stepDown()) toast(tr('{name} is your main device now. This one stays linked.', { name: main?.name ?? tr('Another device') }))
    } else if (main && main.id !== acct?.device && before.length && !before.some((d) => d.main && d.id === main.id)) toast(tr('{name} is your main device now.', { name: main.name ?? tr('Another device') }))
    if (acct && !takingOver && state.me?.main !== acct.is_main) set({ me: { ...state.me!, main: acct.is_main } })
  } catch {}
}
let takingOver = false
/**
 * Make this linked device the main one. The recovery phrase is typed in here, never sent: signing the
 * server's challenge with the key derived from it is what proves the change is yours, so it also works
 * when the old main device is gone. That one forgets the phrase when it next connects (stepDown).
 */
export async function becomeMain(phrase: string) {
  if ((await rpc({ t: 'devices' })).main === undefined) throw new Error('old_server')
  // The next backup comes from here. Off on the old main device (so none on the server) means off here too.
  const { id } = await rpc({ t: 'backup' })
  const media = state.backup.limit !== undefined ? (await rpc({ t: 'media' })).used > 0 : false
  await kv('backup', null)
  await kv('kept', null) // the backup has the latest list of what's in the media backup
  set({ settings: { ...state.settings, backup: !!id, backupMedia: media } })
  takingOver = true
  try {
    await serial(async () => {
      try {
        acct!.add_phrase(phrase)
      } catch {
        throw new Error('wrong_phrase')
      }
      // Saved first: if the connection drops halfway, the next sign-in's device list settles who it is.
      await saveAccount()
      try {
        await rpc({ t: 'make_main', sig: b64(acct!.main_sign(te.encode(`fog-main-v1|${SERVER.host}|${authNonce}|${acct!.device}`))) })
      } catch (e) {
        if ((e as Error).message !== 'offline') {
          acct!.login_key()
          acct!.drop_phrase()
          await saveAccount()
        }
        throw e
      }
    })
  } finally {
    takingOver = false
  }
  if (!myWk) myWk = b64(acct!.wrap_key())
  await saveMeta()
  await refreshDevices()
  void backupSoon()
}
/** Another device is the main one now: swap the phrase for a login key of our own. */
function stepDown() {
  return serial(async () => {
    if (!acct?.is_main) return false
    const key = acct!.login_key()
    await saveAccount()
    // The others have had theirs since they were linked.
    if (acct!.device === 1) await rpc({ t: 'device_key', key })
    acct!.drop_phrase()
    await saveAccount()
    return true
  })
}
/** A label for this device in the main device's list. */
function deviceName() {
  const ua = navigator.userAgent
  if (ua === 'fog-bot') return 'Fog bot'
  // iPhones say "like Mac OS X", and iPads can report a Mac: check them first.
  const ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
  const os = /iPhone/.test(ua) ? 'iPhone' : ipad ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'this computer'
  if (location.protocol === 'tauri:' || location.hostname === 'tauri.localhost') return `Fog for ${os}`
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  return `${browser} on ${os}`
}
/**
 * This device was unlinked (by the main device, by itself, or by a restore elsewhere). Everything
 * local goes: an unlinked device may be lost or stolen.
 */
async function unlinkedHere() {
  if (unlinkedNow) return
  unlinkedNow = true
  ws?.close()
  try {
    sessionStorage.setItem('fog-unlinked', '1')
  } catch {}
  await dropWebPush()
  await kvClear()
  location.reload()
}
/** Shown once on the welcome screen after an unlink. */
export function wasUnlinked() {
  try {
    const v = sessionStorage.getItem('fog-unlinked')
    sessionStorage.removeItem('fog-unlinked')
    return !!v
  } catch {
    return false
  }
}
export async function unlinkDevice(id: number) {
  await rpc({ t: 'unlink', device: id })
  if (id === acct?.device) return unlinkedHere()
  // It keeps what it already had, so stop trusting it: forget our sessions with it, and replace the
  // access key it knew (contacts get the new one) so it can't deliver sealed messages to us.
  await serial(() => (acct!.drop_session(acct!.id, id), saveAccount()))
  rotateAccessKey()
  refreshDevices()
}

let authNonce = ''
function topUp(count: number, kyber: number) {
  return serial(async () => {
    const keys = JSON.parse(acct!.keys(Math.max(0, 100 - count), Math.max(0, 40 - kyber)))
    await saveAccount()
    await rpc({ t: 'keys', keys })
  })
}

// ---------- linking devices ----------
// The new device shows a QR code: a link channel on the server plus a one-time public key. The main
// device scans it, gets the server's approval for a new device slot, uploads your chat history as an
// encrypted blob, and sends the identity key, that approval and the blob's key to the new device,
// encrypted to its one-time keys: X25519 and Kyber-1024 together (then HKDF + AES-GCM), so a recording
// of the transfer stays shut even to someone who later breaks X25519 with a quantum computer. The
// Kyber public key is too big for a QR code: the new device leaves it on its link channel and the code
// carries its hash, so the server can't swap it. The server relays ciphertext only.
const wsBase = () => `${SERVER.protocol === 'https:' ? 'wss' : 'ws'}://${SERVER.host}`
const b64url = (u: Uint8Array) => b64(u).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64url = (s: string) => unb64(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
type Bytes = Uint8Array<ArrayBuffer>
const bytes = (u: Uint8Array) => new Uint8Array(u) as Bytes
/** A Kyber-1024 public key or ciphertext, as the core serializes it. */
const KEM = 1569
const sha256b = async (u: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(u)))
async function linkKey(secret: Uint8Array) {
  const base = await crypto.subtle.importKey('raw', bytes(secret), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: te.encode('fog/link/v3') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}
/** Both shared secrets (either one alone opens nothing), tied to the keys this exchange used. */
const linkSecret = (x: Uint8Array, kem: Uint8Array, eph: Uint8Array, pub: Uint8Array) => new Uint8Array([...x, ...kem, ...eph, ...pub])
/** Six digits both screens show, from the link's shared secret: they only match if nobody else got in between. */
async function linkCode(secret: Uint8Array) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(new Uint8Array([...te.encode('fog/link/code'), ...secret]))))
  const n = ((h[0] << 16) | (h[1] << 8) | h[2]) % 1_000_000
  return String(n).padStart(6, '0').replace(/(\d{3})(\d{3})/, '$1 $2')
}
/** iv + AES-GCM ciphertext under a link key. */
async function linkSealWith(key: CryptoKey, data: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes(data)))
  return new Uint8Array([...iv, ...ct])
}
const linkOpenWith = async (key: CryptoKey, raw: Uint8Array) => new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(raw.subarray(0, 12)) }, key, bytes(raw.subarray(12))))
/** Main device. Wire format: ephemeral X25519 public key, Kyber ciphertext, then iv + AES-GCM ciphertext. */
async function linkSeal(theirPub: Uint8Array, theirKem: Uint8Array, data: Uint8Array) {
  const eph = link_keypair()
  const kem = link_kem_encap(theirKem)
  const secret = linkSecret(link_agree(eph.subarray(0, 32), theirPub), kem.subarray(0, 32), eph.subarray(32), theirPub)
  const key = await linkKey(secret)
  return { body: new Uint8Array([...eph.subarray(32), ...kem.subarray(32), ...(await linkSealWith(key, data))]), code: await linkCode(secret), key }
}
/** New device: `kp` is its X25519 pair (private ++ public), `kemSecret` its Kyber secret key. */
async function linkOpen(kp: Uint8Array, kemSecret: Uint8Array, raw: Uint8Array) {
  // An older main device sends no Kyber ciphertext: X25519 alone isn't accepted any more.
  if (raw.length < 32 + KEM + 28) throw new Error('old_main')
  const eph = raw.subarray(0, 32)
  const secret = linkSecret(link_agree(kp.subarray(0, 32), eph), link_kem_decap(kemSecret, raw.subarray(32, 32 + KEM)), eph, kp.subarray(32))
  const key = await linkKey(secret)
  return { data: await linkOpenWith(key, raw.subarray(32 + KEM)), code: await linkCode(secret), key }
}
/**
 * What the new device shows (as a QR code and as text to paste): two link channels, its X25519
 * public key and the hash of its Kyber public key. The main device first sends only a hello on the
 * first channel, both screens show the code, and the account goes to the second one only after you
 * confirm the code on the main device. (`second` and `kem` are missing in codes from older apps.)
 */
export function parseLinkCode(code: string) {
  const m = /fog-link:([0-9a-f]{32}):([A-Za-z0-9_-]{43})(?::([0-9a-f]{32}))?(?::([A-Za-z0-9_-]{43}))?/.exec(code.trim())
  return m ? { channel: m[1], pub: unb64url(m[2]), second: m[3], kem: m[4] } : null
}

type LinkPayload = { v: 1; identity: string; device: number; token: string; ak: string; wk?: string; username: string | null; skipped: boolean; profile: Profile; archive?: ArchiveRef }
type ArchiveRef = { id: string; key: string; gz: boolean }
type Archive = { v: 1; chats: Record<string, Chat>; people: Record<string, Person>; stickers: Att[]; gifs?: Att[]; blocked: string[]; profile?: Profile; /** What's in the media backup, and the keys to it. */ kept?: Kept; folders?: Folder[] }

const pipe = async (data: Uint8Array, t: CompressionStream | DecompressionStream) => new Uint8Array(await new Response(new Blob([bytes(data)]).stream().pipeThrough(t)).arrayBuffer())

/** A copy of the history never holds the way to a view-once photo. */
const forCopy = (m: Msg): Msg => withoutOnce(m.att?.off ? { ...m, att: { ...m.att, off: undefined } } : m)
const withoutOnce = (m: Msg): Msg => (!m.once || m.once === true ? m : { ...m, once: m.mine ? { ...m.once, id: undefined, key: undefined } : true })

/** Our chat history as JSON (gzipped where the browser can). */
async function packArchive(withProfile = false) {
  // Attachments travel as their encrypted pointers (re-downloaded while the server keeps them);
  // unsent messages stay behind so the new device doesn't send them a second time.
  const chats = Object.fromEntries(
    Object.entries(state.chats).map(([id, c]) => [id, { ...c, typing: undefined, draft: undefined, later: undefined, messages: c.messages.filter((m) => !(m.mine && (m.status === 'sending' || m.status === 'failed'))).map(forCopy) }]),
  )
  const archive: Archive = { v: 1, chats, people: state.people, stickers: state.stickers, gifs: state.gifs, blocked: state.blocked, profile: withProfile ? state.profile : undefined, kept: Object.keys(kept).length ? kept : undefined, folders: state.folders.length ? state.folders : undefined }
  const json = te.encode(JSON.stringify(archive))
  const gz = typeof CompressionStream !== 'undefined'
  return { data: gz ? await pipe(json, new CompressionStream('gzip')) : json, gz, json }
}

/** Encrypt (AES-256-GCM, fresh IV) and upload like an attachment. Returns the blob id. */
async function sealUpload(data: Uint8Array, key: Uint8Array, backup = false) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const k = await crypto.subtle.importKey('raw', bytes(key), 'AES-GCM', false, ['encrypt'])
  const blob = new Uint8Array([...iv, ...new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, bytes(data)))])
  const { id } = await rpc({ t: 'upload', size: blob.length, backup })
  const r = await fetch(`${SERVER.origin}/blob/${id}`, { method: 'PUT', body: blob })
  if (!r.ok) throw new Error('upload failed')
  return id as string
}

async function openDownload(id: string, key: Uint8Array, gz: boolean): Promise<Archive> {
  const r = await fetch(`${SERVER.origin}/blob/${id}`)
  if (!r.ok) throw new Error(r.status === 404 ? 'gone' : 'download failed')
  const raw = new Uint8Array(await r.arrayBuffer())
  const k = await crypto.subtle.importKey('raw', bytes(key), 'AES-GCM', false, ['decrypt'])
  let data = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(raw.subarray(0, 12)) }, k, bytes(raw.subarray(12))))
  if (gz) data = await pipe(data, new DecompressionStream('gzip'))
  const a: Archive = JSON.parse(td.decode(data))
  if (a.v !== 1) throw new Error('unknown archive')
  return a
}

/** Chat history for a new device: encrypted with a fresh key and uploaded like an attachment. */
async function makeArchive(): Promise<ArchiveRef> {
  const { data, gz } = await packArchive()
  const key = crypto.getRandomValues(new Uint8Array(32))
  return { id: await sealUpload(data, key), key: b64(key), gz }
}

async function importArchive(ref: ArchiveRef) {
  await mergeArchive(await openDownload(ref.id, unb64(ref.key), ref.gz))
}

/**
 * Encrypted chat backup. The main device uploads its history once a day (when it changed),
 * encrypted with a key derived from the recovery phrase, so it opens with the phrase alone, on a new
 * phone after losing the old one. The server keeps the latest one and only ever sees ciphertext and
 * its size. Attachments come back while the server still has them (45 days), or for good with the media
 * backup (below); text is kept for good.
 */
const BACKUP_EVERY = 24 * 3_600_000
export async function backupNow(force = false) {
  if (!acct?.is_main || state.backup.busy || state.conn !== 'online' || typeof CompressionStream === 'undefined') return
  if (state.settings.backup === false) return
  // Never replace a backup we haven't restored yet: it may hold the only copy of the old chats.
  if (await kv('restore')) return void (force && toast(tr("Your old chats haven't been restored yet, so Fog won't replace their backup. Try restoring again in Settings.")))
  set({ backup: { ...state.backup, busy: true } })
  try {
    await loadKept()
    const { data, json } = await packArchive(true)
    const hash = b64(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(json))))
    const last = await kv<{ at: number; hash: string }>('backup')
    // Nothing changed since the last one: no need to upload the same thing again.
    if (!force && last?.hash === hash) return void (await kv('backup', { ...last, at: Date.now() }), set({ backup: { ...state.backup, at: Date.now(), busy: false } }))
    const id = await sealUpload(data, acct.backup_key(), true)
    // Backups were turned off while this was on its way up: it doesn't become the backup after all.
    // (Read afresh: TypeScript would assume it can't have changed since the check above.)
    if ((state.settings.backup as boolean | undefined) === false) return void set({ backup: { ...state.backup, busy: false } })
    await rpc({ t: 'backup', id })
    await kv('backup', { at: Date.now(), hash })
    set({ backup: { ...state.backup, at: Date.now(), busy: false } })
    if (force) toast(tr('Chats backed up'))
    if (force) void backupMedia()
  } catch {
    set({ backup: { ...state.backup, busy: false } })
    if (force) toast(tr("Couldn't back up your chats. Try again in a bit."))
  }
}
/**
 * Backups turned off: delete the server's copy. The wish is kept (`backupDrop`) and tried again on
 * every connect until the server confirms, so going offline or restarting doesn't leave it there.
 * Not while the old backup is still waiting to be restored: it may be the only copy of those chats.
 */
async function dropBackup() {
  if (!acct?.is_main || !(await kv('backupDrop')) || (await kv('restore')) || state.settings.backup !== false) return
  await rpc({ t: 'backup', id: '' }).then(() => Promise.all([kv('backup', null), kv('backupDrop', null)]), () => {})
}
async function backupSoon() {
  void dropBackup()
  const last = await kv<{ at: number }>('backup')
  if (last) set({ backup: { ...state.backup, at: last.at } })
  const due = !last || Date.now() - last.at > BACKUP_EVERY
  const mediaDue = state.backup.limit !== undefined && Date.now() - mediaAtLast > BACKUP_EVERY
  if (due || mediaDue) setTimeout(() => void (due ? backupNow() : Promise.resolve()).then(backupMedia), 30_000)
}

// ---------- media backup ----------
/**
 * Opt-in, up to what the server allows (1 GB unless its owner changed it): the main device uploads a
 * second copy of each photo, voice message, sticker and saved GIF, which the server keeps until we
 * drop it. Each has its own id and key, so the server can't match it to a file that was sent. `kept`,
 * listing them by the original's id, goes into the encrypted chat backup and to newly linked devices.
 */
type Kept = Record<string, { id: string; key: string }>
let kept: Kept = {}
const mediaOn = () => state.settings.backup !== false && !!state.settings.backupMedia
/** The list, from this device or (the first time on a new main device) the chat backup. */
async function loadKept() {
  const here = await kv<Kept>('kept')
  if (here) return void (kept = here)
  if (!acct?.is_main || state.backup.limit === undefined || !(await rpc({ t: 'media' })).used) return
  const { id } = await rpc({ t: 'backup' })
  const a = id && (await openDownload(id, acct.backup_key(), true).catch((e) => {
    if (e instanceof TypeError || (e as Error).message === 'download failed') throw e // no connection: later
  }))
  kept = { ...(a || undefined)?.kept, ...kept }
  await kv('kept', kept)
}
/** The files the media backup should hold, newest first, by their id. Disappearing ones never. */
function toKeep() {
  const want = new Map<string, Att>()
  const add = (a?: Att) => a?.id && a.key && a.size <= MAX_COPY && want.set(a.id, a)
  ;[...state.stickers, ...state.gifs].forEach(add)
  Object.values(state.chats)
    .filter((c) => !c.request)
    .flatMap((c) => c.messages.filter((m) => m.att && !m.ttl && ['photo', 'voice', 'sticker'].includes(m.att.kind)))
    .sort((a, b) => b.ts - a.ts)
    .forEach((m) => add(m.att))
  return want
}
let mediaAtLast = 0
let mediaRun: Promise<void> = Promise.resolve()
/** Bring the media backup up to date (or, once it's off, delete it), one run at a time. */
export const backupMedia = () => (mediaRun = mediaRun.then(runMediaBackup).catch((e) => console.warn('media backup', e)).finally(() => set({ backup: { ...state.backup, mediaBusy: false } })))
async function runMediaBackup() {
  // Like the chats: nothing changes until an old backup has been restored.
  if (!acct?.is_main || state.backup.limit === undefined || state.conn !== 'online' || (await kv('restore'))) return
  if (!mediaOn()) {
    if ((await patiently({ t: 'media' })).used) await patiently({ t: 'media', clear: true })
    kept = {}
    await kv('kept', null)
    mediaAtLast = Date.now()
    return set({ backup: { ...state.backup, used: undefined, full: false } })
  }
  await loadKept()
  const want = toKeep()
  const now: { ids: string[]; used: number } = await patiently({ t: 'media', list: true })
  const before = JSON.stringify(kept)
  // Gone from the server (its owner restored an old copy of it), or from our chats.
  const there = new Set(now.ids)
  kept = Object.fromEntries(Object.entries(kept).filter(([of, c]) => there.has(c.id) && want.has(of)))
  const ours = new Set(Object.values(kept).map((c) => c.id))
  // The rest includes uploads we were interrupted before writing down.
  const drop = now.ids.filter((id) => !ours.has(id))
  // In pieces: a request has a size limit.
  for (let i = 0; i < drop.length; i += 500) now.used = (await patiently({ t: 'media', drop: drop.slice(i, i + 500) })).used
  set({ backup: { ...state.backup, used: now.used, mediaBusy: true, full: false } })
  let unsaved = 0
  let stopped = false
  for (const [of, att] of want) {
    if (kept[of]) continue
    try {
      const copy = await uploadCopy(att, async (size) => {
        const { id } = await patiently({ t: 'upload', size, keep: true })
        now.used += size
        return id
      })
      if (!copy) continue // not on this device
      kept[of] = { id: copy.id!, key: copy.key! }
    } catch (e) {
      stopped = true
      if ((e as Error).message === 'backup_full') set({ backup: { ...state.backup, full: true } })
      break // offline, today's upload allowance is used up, or the server has no room: carry on next time
    }
    if (!mediaOn()) return // the run queued by turning it off deletes it all
    set({ backup: { ...state.backup, used: now.used } })
    if (++unsaved % 20 === 0) await kv('kept', kept)
  }
  await kv('kept', kept)
  if (!stopped || state.backup.full) mediaAtLast = Date.now()
  set({ backup: { ...state.backup, used: (await patiently({ t: 'media' })).used } })
  // The keys are only in the chat backup.
  if (JSON.stringify(kept) !== before) await backupNow()
}
/** An rpc for background work: when the server says to slow down, it waits its turn. */
async function patiently(req: Record<string, unknown>) {
  for (;;) {
    try {
      return await rpc(req)
    } catch (e) {
      if ((e as Error).message !== 'slow_down') throw e
      await new Promise((r) => setTimeout(r, 5000))
    }
  }
}

/** Restore from the backup, once at a time. True when done (or there was nothing to restore). */
let restoring: Promise<boolean> | null = null
function tryRestore() {
  return (restoring ??= (async () => {
    try {
      await restoreBackup()
      await kv('restore', null)
      set({ backup: { ...state.backup, restoreFailed: false } })
      return true
    } catch {
      set({ backup: { ...state.backup, restoreFailed: true } })
      toast(tr("Your account is back, but its chat backup couldn't be restored yet. Fog keeps the old backup until it is."))
      return false
    } finally {
      restoring = null
    }
  })())
}
export async function retryRestore() {
  if (await tryRestore()) void backupSoon()
}
/** Give up on the old backup and start fresh: the next backup replaces it. Only on the user's say-so. */
export async function skipRestore() {
  await kv('restore', null)
  set({ backup: { ...state.backup, restoreFailed: false } })
  // Backups on: the next one replaces it. Off: it's deleted.
  await dropBackup()
  await backupNow(true)
}

/** After restoring an account from its phrase: bring back the chats from its backup, if there is one. */
async function restoreBackup() {
  if (!acct?.is_main) return
  const { id } = await rpc({ t: 'backup' })
  if (!id) return
  const a = await openDownload(id, acct.backup_key(), true)
  await mergeArchive(a)
  if (a.kept) updateSettings({ backupMedia: true })
  if (a.profile && !state.profile.name) setProfile({ name: a.profile.name, avatar: a.profile.avatar })
  const n = Object.keys(a.chats).length
  toast(trn(n, 'Restored 1 chat from your backup', 'Restored {n} chats from your backup'))
}

/** What this device knows wins, except that our own names and notes may only be in the copy. */
const mergePeople = (old: State['people'], here: State['people']) =>
  ({ ...old, ...Object.fromEntries(Object.entries(here).map(([id, p]) => [id, (p.noted ?? 0) >= (old[id]?.noted ?? 0) ? p : { ...p, nick: old[id].nick, note: old[id].note, noted: old[id].noted }])) })
async function mergeArchive(a: Archive) {
  // Anything that arrived here while the history was on its way wins.
  const chats = { ...a.chats }
  for (const [id, c] of Object.entries(state.chats)) {
    const old = chats[id]
    chats[id] = old ? { ...old, messages: [...old.messages, ...c.messages.filter((m) => !old.messages.some((x) => x.id === m.id))], unread: old.unread + c.unread } : c
  }
  Object.keys(chats).forEach((id) => dirty.add(id))
  if (a.kept) await kv('kept', (kept = { ...a.kept, ...kept }))
  set({ chats, people: mergePeople(a.people, state.people), stickers: a.stickers ?? [], gifs: a.gifs ?? [], blocked: a.blocked ?? [] })
  if (a.folders && !state.folders.length) await keepFolders(readFolders(a.folders), Date.now())
  await findRetiredGroups()
  recoverGroups()
  await saveChats()
  await kv('people', state.people)
  await saveStickers()
  await saveGifs()
  await saveMeta()
}

/**
 * New device: show `onCode` (QR + text), wait for the main device, then set up this device and copy
 * the chat history. Resolves once it's ready to use.
 */
export async function linkThisDevice(onCode: (code: string) => void, onStep: (s: 'approve' | 'linking' | 'history') => void, signal: AbortSignal, confirm: (code: string) => Promise<boolean>) {
  const kp = link_keypair()
  const kem = link_kem_keypair()
  const a = linkChannel(signal, kem.subarray(0, KEM))
  const b = linkChannel(signal)
  let data: Uint8Array
  try {
    // A server from before Kyber linking never confirms the key.
    const [ca, cb] = await Promise.race([Promise.all([a.id, b.id, a.kem]), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('old_server')), 15_000))])
    onCode(`fog-link:${ca}:${b64url(kp.subarray(32))}:${cb}:${b64url(await sha256b(kem.subarray(0, KEM)))}`)
    const opened = await linkOpen(kp, kem.subarray(KEM), unb64(await a.body))
    a.close()
    // Someone who saw this screen's code could link it to *their* account; the matching code proves it's yours.
    if (!(await confirm(opened.code))) throw new Error('cancelled')
    // The main device sent just a hello; the account comes only once you've confirmed the code there too.
    onStep('approve')
    data = await linkOpenWith(opened.key, unb64(await b.body))
  } finally {
    a.close()
    b.close()
  }
  onStep('linking')
  const p: LinkPayload = JSON.parse(td.decode(data))
  acct = Account.create_linked(unb64(p.identity), p.device, Date.now())
  linkToken = p.token
  myAk = p.ak
  myWk = isWk(p.wk) ? p.wk : ''
  pinnedTrust = null
  skipped = p.skipped
  await saveAccount()
  await kv('uploaded', null)
  set({ me: { id: acct.id, username: p.username, device: acct.device, main: false }, profile: p.profile ?? state.profile })
  await saveMeta()
  signupError = null
  connect()
  await waitFor(() => state.conn === 'online' || !!signupError)
  if (signupError) {
    ws?.close()
    ws = null
    await kvClear()
    throw new Error(tr("Couldn't finish linking. Try again."))
  }
  onStep('history')
  if (p.archive) await importArchive(p.archive).catch(() => toast(tr("Your chat history couldn't be copied. New messages will arrive here.")))
  set({ phase: 'app' })
}

/**
 * One /link socket on the new device: its channel id, then the one transfer the main device sends
 * to it. With `kemPub`, our Kyber public key is left on the channel for the main device (`kem`
 * resolves once the server has it; a server too old to take it never answers, and the code expires).
 */
function linkChannel(signal: AbortSignal, kemPub?: Uint8Array) {
  const sock = new WebSocket(`${wsBase()}/link`)
  const next = (t: 'channel' | 'kem' | 'provision') =>
    new Promise<string>((res, rej) => {
      sock.addEventListener('message', (e) => {
        const m = JSON.parse(e.data)
        if (m.t === t) res(t === 'channel' ? m.id : m.body)
      })
      sock.addEventListener('close', () => rej(new Error(signal.aborted ? 'cancelled' : 'expired')))
    })
  const id = next('channel')
  const kem = next('kem')
  const body = next('provision')
  if (kemPub) id.then(() => sock.send(JSON.stringify({ t: 'kem', key: b64(kemPub) })), () => {})
  // Any may go unawaited if the other socket fails first.
  id.catch(() => {})
  kem.catch(() => {})
  body.catch(() => {})
  signal.addEventListener('abort', () => sock.close())
  return { id, kem, body, close: () => sock.close() }
}

/**
 * Main device: link the device showing `code`. Resolves once the new device is set up. Nothing
 * secret leaves this device until `confirm` says the code matches the one on the new device: a
 * code someone else made (or swapped in) only ever gets a hello.
 */
export async function linkDevice(code: string, onStep: (s: 'sending' | 'waiting') => void, confirm: (check: string) => Promise<boolean>) {
  const c = parseLinkCode(code)
  if (!c) throw new Error('bad_code')
  // Codes from older apps have one channel (the account would have to go before the check) or no
  // Kyber key (the transfer would be protected by X25519 alone).
  if (!c.second || !c.kem) throw new Error('old_code')
  const theirKem = unb64((await rpc({ t: 'link_kem', channel: c.channel }).catch((e) => Promise.reject(new Error(String(e.message).startsWith('bad request') ? 'old_server' : e.message)))).key)
  // The server relayed this key; the hash came from the new device's own screen.
  if (b64url(await sha256b(theirKem)) !== c.kem) throw new Error('bad_kem')
  const hello = await linkSeal(c.pub, theirKem, te.encode(JSON.stringify({ v: 3 })))
  await rpc({ t: 'provision', channel: c.channel, body: b64(hello.body) })
  if (!(await confirm(hello.code))) throw new Error('cancelled')
  const { device, token } = await rpc({ t: 'link_begin' })
  onStep('sending')
  // ponytail: messages that arrive between this snapshot and the new device going live only reach this one.
  const archive = await makeArchive().catch(() => undefined)
  const payload: LinkPayload = { v: 1, identity: b64(acct!.link_identity()), device, token, ak: myAk, wk: myWk || undefined, username: state.me!.username, skipped, profile: state.profile, archive }
  await rpc({ t: 'provision', channel: c.second, body: b64(await linkSealWith(hello.key, te.encode(JSON.stringify(payload)))) })
  onStep('waiting')
  await Promise.race([waitFor(() => state.devices.some((d) => d.id === device && d.ready)), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 120_000))])
  if (!archive) toast(tr("Linked, but your chat history couldn't be copied"))
}

// ---------- sending ----------
// Renewed after half an hour by our own clock. Certificates are short-lived (an unlinked device can use
// its last one until it runs out), and the expiry is in the server's clock, which ours may not match.
let cert: { b: Uint8Array; at: number } | null = null
async function senderCert() {
  if (!cert || Math.abs(Date.now() - cert.at) > 1_800_000) {
    const r = await rpc({ t: 'cert' })
    cert = { b: unb64(r.cert), at: Date.now() }
  }
  return cert.b
}

/**
 * Prekey bundles for a contact, fetched without logging in: the request carries their access key
 * instead of who we are, so asking doesn't tell the server who's about to write to them.
 */
async function sealedBundles(peer: string, access: string, devices?: number[]): Promise<{ device: number; bundle: unknown }[]> {
  const r = await sealedRequest('/sealed/bundles', { to: peer, access, devices })
  if (r.status === 401) throw new SealedRefused()
  if (!r.ok) throw new Error(`bundles ${r.status}`)
  return (await r.json()).bundles
}
/** A contact's server refused our sealed send. Retrying in the open would tell the server it's us, so that's the user's call. */
export class SealedRefused extends Error {
  constructor() {
    super('sealed_refused')
  }
}

/** The relay can decline a burst before queueing anything. Retry only explicit throttles,
 * reusing the already persisted ciphertext. Ambiguous network failures go to the outbox. */
async function deliveryRpc(req: Record<string, unknown>) {
  for (let n = 0; ; n++) {
    try {
      return await rpc(req)
    } catch (e) {
      if (!(e instanceof Error) || e.message !== 'slow_down' || n >= 5) throw e
      await new Promise((res) => setTimeout(res, 60 * 2 ** n))
    }
  }
}

async function sealedRequest(path: '/sealed' | '/sealed/bundles', payload: object) {
  const body = JSON.stringify(payload)
  for (let n = 0; ; n++) {
    const r = await fetch(SERVER.origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(30_000) })
    if (r.status !== 429 || n >= 5) return r
    await new Promise((res) => setTimeout(res, 100 * 2 ** n))
  }
}

/** Make sure we have sessions with each of these devices of `peer`, fetching their prekey bundles. With their access key (`ak`), anonymously. */
async function ensureSessions(peer: string, devices?: number[], ak?: string) {
  if (ak) {
    const need = devices?.filter((d) => !acct!.has_session(peer, d))
    if (need && !need.length) return
    for (const b of await sealedBundles(peer, ak, need)) if (!acct!.has_session(peer, b.device)) acct!.start_session(peer, b.device, JSON.stringify(b.bundle), Date.now())
    return
  }
  if (!devices) {
    const { bundles } = await deliveryRpc({ t: 'bundles', id: peer })
    for (const b of bundles) if (!acct!.has_session(peer, b.device)) acct!.start_session(peer, b.device, JSON.stringify(b.bundle), Date.now())
    return
  }
  for (const d of devices) {
    if (acct!.has_session(peer, d)) continue
    const { bundle } = await deliveryRpc({ t: 'bundle', id: peer, device: d })
    acct!.start_session(peer, d, JSON.stringify(bundle), Date.now())
  }
}
/** The server says our device list for `peer` is stale: forget removed devices, add new ones. */
async function fixDevices(peer: string, m: { missing?: number[]; extra?: number[] }, ak?: string) {
  for (const d of m.extra ?? []) acct!.drop_session(peer, d)
  // Remembered, so the unlinked device can't carry on writing to us with its last sender certificate.
  if (m.extra?.length) {
    setPerson(peer, { gone: [...new Set([...(state.people[peer]?.gone ?? []), ...m.extra])].slice(-50), wd: state.people[peer]?.wd?.filter((d) => !m.extra!.includes(d)), gd: state.people[peer]?.gd?.filter((d) => !m.extra!.includes(d)) })
    // A removed device may still hold our previous chain. Start a new one on the
    // next broadcast, even though the account itself remains in the group.
    for (const c of Object.values(state.chats)) {
      if (c.group && c.group.members.length > PAIRWISE_LIMIT && c.group.members.includes(peer)) await dropSendingKey(c.id)
    }
  }
  await ensureSessions(peer, m.missing ?? [], ak)
}

/**
 * Send one encrypted payload to every device of `peer` (to your own other devices when `peer` is
 * you). To contacts who've shared their access key it goes sealed (the server never learns it was
 * from us); otherwise, e.g. a first message to a stranger, it's a normal send.
 */
function deliver(peer: string, p: Payload, opts: { openOk?: boolean } = {}) {
  return serial(async () => {
    const self = peer === acct!.id
    const recovery = p.t === 'group-query' && p.recover && state.chats[p.g]?.recovering?.includes(peer)
    if (!self && p.g && p.t !== 'group' && p.t !== 'leave' && !recovery && !isGroupMember(p.g, peer)) throw new Error('not in this chat')
    if ((p.t === 'group-query' || p.t === 'group-proof' || p.t === 'group-ready') && (isBlocked(peer) || state.chats[p.g]?.request)) throw new Error('not_allowed')
    if (p.g && p.gh && p.gh !== state.chats[p.g]?.group?.hash) throw new Error('Group changed during send')
    // fog-bot's allowlist: nothing at all (messages, profile, receipts) goes to anyone not on it.
    if (!self && bot?.reach && !bot.reach(peer)) throw new Error('not_allowed')
    // Contacts compare their copy of the username log with ours (they ignore it from strangers).
    const bytes = onWire({ ...p, kt: p.t !== 'typing' && (self || isTrusted(peer)) ? directory.tell(peer) : undefined })
    // Worth waking their phone for: messages and incoming calls, not receipts, typing or our own syncs.
    // (The server learns this one bit per message; Signal sends the same.)
    // Incoming calls ring (a 1:1 offer, or a group call starting); offers inside a group call don't.
    const call = p.t === 'call' && ((p.k === 'offer' && !p.gc) || p.k === 'ring')
    const urgent = (p.t === 'text' && !p.quiet) || (p.t === 'sk' && !!p.urgent) || call
    let ak = self ? undefined : state.people[peer]?.ak
    let akRequest = false
    const targets = () => Array.from(acct!.session_devices(peer)).filter((d) => !(self && d === acct!.device))
    if (!targets().length) await ensureSessions(peer, undefined, ak)
    // Each try encrypts for the devices we know; a stale list is corrected and we go again.
    for (let attempt = 0; attempt < 4; attempt++) {
      const devices = targets()
      if (!devices.length) return
      if (ak) {
        const c = await senderCert()
        const sealed = devices.map((d) => ({ device: d, body: acct!.seal(peer, d, bytes, c, Date.now()) }))
        await saveAccount()
        // The second lock, for each of their devices that opens it (see myWk).
        const { wk, wd } = state.people[peer] ?? {}
        const msgs = await Promise.all(sealed.map(async ({ device, body }) => ({ device, body: b64(wk && wd?.includes(device) ? await sealWrap(wk, body) : body) })))
        const r = await sealedRequest('/sealed', { to: peer, msgs, access: ak, urgent, call })
        if (r.ok) return
        if (r.status === 409) {
          await fixDevices(peer, await r.json(), ak)
          continue
        }
        // Anything but "wrong access key" fails the send instead of quietly revealing who we are.
        if (r.status !== 401) throw new Error(`sealed send failed: ${r.status}`)
        // Their key changed, they blocked us, or the server is trying to make us reveal ourselves. A
        // normal send would tell the server who's writing to them, so it only happens if the user says so.
        // (Then, like Signal, we ask for their new key so later messages go sealed again.)
        if (!opts.openOk) throw new SealedRefused()
        setPerson(peer, { ak: undefined })
        ak = undefined
        akRequest = true
        continue
      }
      const msgs = devices.map((d) => ({ device: d, body: b64(acct!.encrypt(peer, d, bytes, Date.now())) }))
      await saveAccount()
      try {
        await deliveryRpc({ t: 'send', to: peer, msgs, urgent, call })
      } catch (e: any) {
        if (e.message !== 'devices') throw e
        await fixDevices(peer, e.data)
        continue
      }
      if (akRequest) {
        const req = onWire({ t: 'akreq' })
        const again = targets().map((d) => ({ device: d, body: b64(acct!.encrypt(peer, d, req, Date.now())) }))
        await saveAccount()
        await rpc({ t: 'send', to: peer, msgs: again }).catch(() => {})
      }
      return
    }
    throw new Error(tr("Couldn't reach every device"))
  })
}

/**
 * Mirror something we did to our other devices (nothing to do with just one). Syncs go through a
 * saved outbox, in order: one lost to a dropped connection is sent again on reconnect (or after a
 * restart), and nothing overtakes it, so a delete never arrives before the message it deletes.
 * Our devices skip message ids they already have, so a resend after a lost reply is harmless.
 */
let outbox: Payload[] = []
let flushing = false
function mirror(p: Payload) {
  if ('chat' in p && p.chat === GUIDE) return // the guide lives only on this device
  if (!otherDevices().length) return
  // ponytail: capped; past 1000 unsent syncs (a long time offline) the oldest are dropped.
  outbox = [...outbox, p].slice(-1000)
  kv('outbox', outbox).catch(() => {})
  void flushOutbox()
}
async function flushOutbox() {
  if (flushing || !acct) return
  flushing = true
  try {
    // deliver() is called before any await here, so a sync queues ahead of the send that follows it.
    while (outbox.length) {
      try {
        await deliver(acct.id, outbox[0])
      } catch (e) {
        // Offline: the rest waits for the next connection. Anything else (the server refused this
        // one) is dropped, so a sync that can never go out doesn't hold up all the others.
        if (e instanceof Error && e.message === 'offline') break
        console.warn('dropping a sync our other devices refused', e)
      }
      outbox = outbox.slice(1)
    }
  } finally {
    flushing = false
    kv('outbox', outbox.length ? outbox : null).catch(() => {})
  }
}

/** Send to one person in a chat (in a group: tagged as group traffic, so it shows in the group). */
async function deliverTo(chatId: string, who: string, p: Payload, opts: { openOk?: boolean } = {}) {
  const c = state.chats[chatId]
  if (!c || c.group?.left || !others(c).includes(who)) throw new Error('not in this chat')
  if (c.group && groupOutbox.waitingFor(chatId, who)) {
    await groupOutbox.flush()
    if (groupOutbox.waitingFor(chatId, who)) throw new Error('Membership update pending')
  }
  await deliver(who, c.group ? { ...p, g: chatId, gv: c.group.v, gh: c.group.hash } : p, opts)
}

/** The original multi-device relay contract still applies. Fast delivery requires a confirmed
 * distribution and a wrap key for every current device. A 409 falls back to the ordinary
 * pairwise path, which repairs the list and distributes at this message's iteration. */
async function sendCiphertext(peer: string, chat: string, g: Group, bundle: Awaited<ReturnType<typeof encryptGroup>>, first: Extract<Payload, { t: 'sk' }>, cert: Uint8Array | undefined, opts: { openOk?: boolean }, remember?: (peer: string, device: number) => void) {
  if (bot?.reach && !bot.reach(peer)) throw new Error('not_allowed')
  const { ak, wk, wd } = state.people[peer] ?? {}
  const devices = Array.from(acct!.session_devices(peer))
  if (cert && ak && wk && devices.length && devices.every((d) => wd?.includes(d) && hasKey(chat, bundle.id, peer, d))) {
    const msgs = await Promise.all(devices.map(async (device) => {
      const sealed = acct!.seal_group(peer, device, chat, bundle.ciphertext, cert)
      const tagged = new Uint8Array(1 + sealed.length)
      tagged[0] = SEALED_GROUP
      tagged.set(sealed, 1)
      return { device, body: b64(await sealWrap(wk, tagged)) }
    }))
    if (state.chats[chat]?.group !== g || !isGroupMember(chat, peer)) throw new Error('Group changed during send')
    for (const d of devices) remember?.(peer, d)
    const r = await sealedRequest('/sealed', { to: peer, access: ak, msgs, urgent: first.urgent })
    if (r.ok) return
    if (r.status === 401 && !opts.openOk) throw new SealedRefused()
    if (r.status !== 409 && r.status !== 401) throw new Error(`sealed send failed: ${r.status}`)
  }
  if (state.chats[chat]?.group !== g) throw new Error('Group changed during send')
  return deliver(peer, first, opts)
}

const broadcasts = new Set(['text', 'edit', 'delete', 'react', 'vote', 'timer', 'pin', 'thread'])
const sendingGroups = new Map<string, Promise<void>>()

/** Sender Keys are for broadcasts only. One-member messages, receipts, calls, and control
 * traffic retain per-device Signal sessions. Keep broadcasts in order within a group. */
function deliverChat(chat: string, p: Payload, opts: { openOk?: boolean; audience?: string[]; message?: Msg } = {}) {
  const c = state.chats[chat]
  if (!c?.group) return isGroup(chat) || isLocalChat(chat) ? Promise.resolve() : deliver(chat, p, opts)
  const g = c.group
  if (g.left) return Promise.reject(new Error('Not a member of this group'))
  // Typing indicators expire quickly. Never build a backlog of them behind a
  // large broadcast, and yield to a message as soon as the current batch ends.
  if (p.t === 'typing' && (sendingGroups.has(chat) || groupOutbox.pending(chat))) return Promise.resolve()
  const send = async () => {
    if (groupOutbox.pending(chat)) await groupOutbox.flush()
    if (state.chats[chat]?.group !== g) throw new Error('Group changed during send')
    const payload = { ...p, g: chat, gv: g.v, gh: g.hash }
    const members = others(c)
    const message = opts.message
    const peers = opts.audience ? members.filter((peer) => opts.audience!.includes(peer) && (!message || eligible(c, message, peer))) : members
    if (!peers.length && opts.audience?.length) throw new Error('Original recipients left the group')
    const options = (peer: string) => ({ openOk: opts.openOk && !!message?.sealed?.includes(peer) })
    let sendOne = (peer: string) => deliver(peer, payload, options(peer))
    if (!message?.only && peers.length === members.length && g.members.length > PAIRWISE_LIMIT && g.grant && broadcasts.has(p.t)) {
      const plain = onWire({ ...payload, sender: acct!.id, device: acct!.device })
      // Distribution envelopes add a base64 layer. Oversized payloads fit more efficiently
      // directly in the pairwise session (the relay caps each body at 256 KiB).
      if (plain.length < 130_000) {
        const bundle = await serial(() => encryptGroup(acct!, chat, g, plain))
        const first: Extract<Payload, { t: 'sk' }> = { t: 'sk', g: chat, gv: g.v, gh: g.hash, key: b64(bundle.distribution), body: b64(bundle.ciphertext), urgent: p.t === 'text' && !p.quiet }
        const cert = peers.some((m) => state.people[m]?.ak) ? await senderCert() : undefined
        const remember = p.t === 'text' ? await rememberBroadcast(chat, bundle.id, bundle.ciphertext, p.id) : undefined
        sendOne = (peer) => sendCiphertext(peer, chat, g, bundle, first, cert, options(peer), remember)
      }
    }
    const errors: unknown[] = []
    // Bound simultaneous sealed HTTP requests, without serializing a network round trip
    // for every established recipient. Always try the other recipients after a failure.
    for (let i = 0; i < peers.length; i += 8) {
      if (p.t === 'typing' && sendingGroups.get(chat) !== pending) break
      const batch = peers.slice(i, i + 8)
      const results = await Promise.allSettled(batch.map(async (peer) => {
        if (groupOutbox.waitingFor(chat, peer)) throw new Error('Membership update pending')
        if (message) {
          const current = state.chats[chat]?.messages.find((m) => m.id === message.id)
          if (!current || !outstanding(current).includes(peer)) return
          if (state.chats[chat].awaiting?.includes(peer)) {
            checkUpgrade(chat, peer)
            throw new Error('Waiting for upgrade')
          }
          await shareProfile(peer, options(peer).openOk)
        }
        await sendOne(peer)
      }))
      const accepted: string[] = []
      const refused: string[] = []
      results.forEach((result, j) => {
        if (result.status === 'fulfilled') accepted.push(batch[j])
        else {
          errors.push(result.reason)
          if (result.reason instanceof SealedRefused) refused.push(batch[j])
        }
      })
      if (message && (accepted.length || refused.length)) {
        await serial(async () => {
          updateMessage(chat, message.id, (m) => checkpoint(m, accepted, refused))
          await saveChats()
        })
      }
    }
    if (errors.length) throw errors.find((e) => e instanceof SealedRefused) ?? errors[0]
  }
  const pending: Promise<void> = (sendingGroups.get(chat) ?? Promise.resolve()).catch(() => {}).then(send)
  sendingGroups.set(chat, pending)
  return pending.finally(() => { if (sendingGroups.get(chat) === pending) sendingGroups.delete(chat) })
}

function updateMessage(chat: string, id: string, update: (m: Msg) => Msg) {
  if (state.chats[chat]) setMsgs(chat, (ms) => ms.map((m) => m.id === id ? update(m) : m))
}
const patchMsg = (chat: string, id: string, patch: Partial<Msg>) => updateMessage(chat, id, (m) => ({ ...m, ...patch }))
/** A video's thumbnail came out black (made on an older app): use a frame we grabbed while it played. Local only. */
export function setVideoThumb(chat: string, id: string, thumb: string) {
  setMsgs(chat, (ms) => ms.map((m) => (m.id === id && m.att ? { ...m, att: { ...m.att, thumb } } : m)))
  saveChatsSoon()
}

/**
 * After blocking someone, replace our sealed-sender access key and re-share it with everyone else,
 * so the blocked person can no longer deliver sealed messages to us at all.
 */
export function rotateAccessKey() {
  myAk = b64(crypto.getRandomValues(new Uint8Array(16)))
  akAt = Date.now()
  rpc({ t: 'access', key: myAk }).catch(() => {})
  setProfile({})
  for (const c of Object.values(state.chats)) if (c.group && !c.group.left && !c.request) shareWithGroup(c.id)
}

// A first message often races profile sharing from the invitation, especially in a
// large group. Coalesce those sends without widening permission to send unsealed.
const sharing = new Map<string, Promise<void>>()
async function shareProfile(peer: string, openOk = false) {
  const p = state.profile
  if (isBlocked(peer) || state.people[peer]?.sent === p.v) return
  const key = peer + '/' + p.v + '/' + openOk
  const pending = sharing.get(key)
  if (pending) return pending
  const send = deliver(peer, { t: 'profile', name: p.name, avatar: p.avatar, ak: myAk, wk: myWk || undefined, bot: p.bot }, { openOk })
    .then(() => setPerson(peer, { sent: p.v }))
    .finally(() => sharing.delete(key))
  sharing.set(key, send)
  return send
}

const wire = ({ lid: _, off: _o, pack: _p, ...a }: Att): WireAtt => a
const wirePack = (p?: StickerPack) => p && { name: p.name, s: p.s.map(wire) }

// ---------- files the server has deleted (45 days after upload) ----------
/** Point everything here that uses this file at a newer upload of it. */
function repoint(lid: string, { id, key, ch }: Pick<Att, 'id' | 'key' | 'ch'>) {
  const fix = (a: Att) => {
    if (a.lid !== lid) return a
    // Its copy in the media backup is listed under the file's id.
    if (id && a.id && a.id !== id && kept[a.id]) (kept[id] = kept[a.id]), delete kept[a.id], void kv('kept', kept)
    return { ...a, id, key, ch }
  }
  const has = (as: Att[]) => as.some((a) => a.lid === lid)
  for (const c of Object.values(state.chats))
    if (c.messages.some((m) => m.att?.lid === lid)) setMsgs(c.id, (ms) => ms.map((m) => (m.att?.lid === lid ? { ...m, att: fix(m.att) } : m)))
  if (has(state.stickers)) set({ stickers: state.stickers.map(fix) }), saveStickers()
  if (has(state.gifs)) set({ gifs: state.gifs.map(fix) }), saveGifs()
}
/** The file is on this device, or was just fetched from our media backup. */
const haveFile = async (att: Att) => !!(await localBlob(att.lid)) || (!!kept[att.id!] && !!(await download(att)))
const renewing = new Map<string, Promise<Att>>()
/**
 * Before an earlier upload is used again (a forward, a sticker, a saved GIF, another of our devices
 * asking): if the server has deleted it and we still have the file, upload it again.
 * ponytail: one deleted soon after isn't renewed, so someone offline until then misses it.
 */
function renew(att: Att): Promise<Att> {
  const running = renewing.get(att.lid)
  if (running) return running
  const p = (async () => {
    if (!att.id || !(await expired(att)) || !(await haveFile(att))) return att
    try {
      const up = await upload({ ...att, ch: undefined }, (size) => rpc({ t: 'upload', size }).then((r) => r.id))
      repoint(att.lid, up)
      return up
    } finally {
      clearTransfer(att.lid) // it's still here, whether or not the upload worked
    }
  })().finally(() => renewing.delete(att.lid))
  renewing.set(att.lid, p)
  return p
}
type MediaRef = { lid: string; chat?: string; id?: string }
/** The file one of our other devices means, as this device has it. */
const mediaAt = (r: MediaRef) => (r.chat && r.id ? findMessage(r.chat, r.id)?.att : [...state.stickers, ...state.gifs].find((a) => a.lid === r.lid))
const asked = new Map<string, number>()
onExpired((att) => kept[att.id!], (att) => {
  if (!otherDevices().length || Object.values(state.chats).some((c) => c.messages.some((m) => m.once && m.once !== true && m.once.lid === att.lid))) return false
  // The request waits on the server for devices that are offline, so asking once in a while is plenty.
  if (Date.now() - (asked.get(att.lid) ?? 0) < 600_000) return true
  asked.set(att.lid, Date.now())
  for (const c of Object.values(state.chats)) {
    const m = c.messages.find((m) => m.att?.lid === att.lid)
    if (m) return mirror({ t: 'need', lid: att.lid, chat: c.id, id: m.id }), true
  }
  mirror({ t: 'need', lid: att.lid })
  return true
})
let answering: Promise<unknown> = Promise.resolve()
/** Another of our devices needs a file. One at a time, once we've caught up on messages. */
function answerNeed(r: MediaRef) {
  const before = mediaAt(r)?.id
  answering = answering.then(async () => {
    await waitFor(() => !state.sync)
    // ponytail: our devices take turns by a fixed delay, so a slow upload may be repeated by the next one.
    await new Promise((done) => setTimeout(done, otherDevices().filter((d) => d < acct!.device).length * 5000))
    const att = mediaAt(r)
    if (!att || att.id !== before || !(await haveFile(att))) return // gone, answered by another device, or not here
    const up = await renew(att)
    mirror({ t: 'media', lid: r.lid, chat: r.chat, id: r.id, att: wire(up) })
  }).catch((e) => console.warn("couldn't send a file to our other device", e))
}

export type SendOpts = { reply?: string; att?: Att; fwd?: boolean; men?: string[]; poll?: Poll; link?: LinkPreview; md?: boolean; kb?: Row[]; card?: Card; live?: boolean; quiet?: boolean; only?: string; th?: string; /** `att` is a photo to be seen once. */ once?: boolean; alb?: Album; pack?: StickerPack }
const inAlbum = (a?: Att) => a?.kind === 'photo' || a?.kind === 'video'
/** Whether we may write in this chat (some groups are for admins only). */
export const canWrite = (chat: string) => canPost(state.chats[chat]?.group, state.me!.id)
/** Send a message. Resolves (with its id) once it's sent, or has failed: see its status. */
export async function sendMessage(chat: string, text: string, opts: SendOpts = {}) {
  if (!canWrite(chat)) return toast(tr('Only admins can write in this group')), ''
  const ttl = state.chats[chat]?.timer || undefined
  const now = Date.now()
  const m: Msg = { id: msgId(), mine: true, text, ts: now, status: 'sending', reply: opts.reply, att: opts.once ? undefined : opts.att, once: opts.once ? opts.att : undefined, fwd: opts.fwd, ttl, exp: ttl ? now + ttl * 1000 : undefined, men: opts.men?.length ? opts.men : undefined, poll: opts.poll, link: opts.link }
  const c = state.chats[chat]
  if (c?.group) {
    m.audience = opts.only ? [opts.only] : others(c)
    m.pending = m.audience
    m.groupVersion = c.group.v
  }
  for (const k of ['md', 'kb', 'card', 'live', 'quiet', 'only', 'th', 'alb', 'pack'] as const) if (opts[k]) Object.assign(m, { [k]: opts[k] })
  setChat(chat, (c) => ({ ...c, request: undefined, messages: [...c.messages, m] }))
  saveChatsSoon()
  await push(chat, m)
  return m.id
}
/** The bot fields of a message, as they go on the wire. */
const botWire = (m: Msg) => ({ md: m.md ? 1 : undefined, kb: m.kb, card: m.card, live: m.live ? 1 : undefined, quiet: m.quiet ? 1 : undefined, th: m.th }) as const

/** Attach files: each becomes its own message (caption goes on the first). Photos and videos show together, up to ten in an album. */
export async function sendFiles(chat: string, files: File[], opts: { caption?: string; reply?: string; asFile?: boolean; th?: string; quiet?: boolean; once?: boolean; /** Send it then instead. */ at?: number } = {}) {
  const visual = files.filter((f) => /^(image|video)\//.test(f.type)).length > 1 && !opts.asFile && !opts.once
  const albums = files.map(() => crypto.randomUUID())
  let nth = 0
  for (const [i, f] of files.entries()) {
    if (f.size > MAX_FILE) {
      toast(tr('{name} is over 2 GB', { name: f.name }))
      continue
    }
    try {
      const att = await prepare(f, opts.asFile)
      const alb = visual && inAlbum(att) ? { id: albums[Math.floor(nth / MAX_ALBUM)], i: nth++ % MAX_ALBUM } : undefined
      if (opts.once) {
        if (att.kind !== 'photo') throw (dropLocal(att.lid), new Error('not a photo'))
        Object.assign(att, { thumb: undefined, name: 'photo' })
      }
      const text = i === 0 ? opts.caption ?? '' : ''
      const o: SendOpts = { att, alb, reply: i === 0 ? opts.reply : undefined, th: opts.th, quiet: opts.quiet, once: opts.once }
      // Don't wait for the upload: every file shows up immediately with its own progress.
      if (opts.at) sendLater(chat, text, opts.at, o)
      else void sendMessage(chat, text, o)
    } catch {
      toast(tr("Couldn't send {name}", { name: f.name }))
    }
  }
}

export async function sendAtt(chat: string, att: Att, text = '', reply?: string, th?: string) {
  await sendMessage(chat, text, { att, reply, th })
}

// ---------- scheduled messages ----------
// They wait on this device and go out from it, so the server never learns they exist. If Fog isn't
// running (or is offline) when one is due, it goes as soon as Fog is back.
export function sendLater(chat: string, text: string, at: number, opts: SendOpts = {}) {
  setChat(chat, (c) => ({ ...c, later: [...(c.later ?? []), { id: crypto.randomUUID(), at, text, opts }].sort((a, b) => a.at - b.at) }))
  saveChatsSoon()
}
function takeLater(chat: string, id: string) {
  const l = state.chats[chat]?.later?.find((x) => x.id === id)
  if (l) setChat(chat, (c) => ({ ...c, later: c.later!.length > 1 ? c.later!.filter((x) => x !== l) : undefined }))
  saveChatsSoon()
  return l
}
export function moveLater(chat: string, id: string, at: number) {
  const l = takeLater(chat, id)
  if (l) sendLater(chat, l.text, at, l.opts)
}
export function sendLaterNow(chat: string, id: string) {
  if (!canWrite(chat)) return toast(tr('Only admins can write in this group')) // it stays in the list
  const l = takeLater(chat, id)
  // Taken from the list and added to the chat before anything is saved: never lost, never sent twice.
  if (l) void sendMessage(chat, l.text, l.opts)
}
export function dropLater(chat: string, id: string) {
  const l = takeLater(chat, id)
  if (l?.opts.att) dropLocal(l.opts.att.lid)
}
function sendDue() {
  if (state.conn !== 'online' || state.phase !== 'app' || state.sync || unlinkedNow) return
  for (const c of Object.values(state.chats)) {
    if (!c.later || c.request || c.recovering || c.group?.left || isBlocked(c.id) || !canWrite(c.id)) continue
    for (const l of c.later) if (l.at <= Date.now()) sendLaterNow(c.id, l.id)
  }
}

// ---------- view-once photos ----------
/**
 * Open a view-once photo: a URL that shows it, or null if it couldn't be downloaded (try again).
 * Its file and key are gone from this device before it's shown, so closing Fog doesn't buy a second look.
 */
export async function openOnce(chat: string, id: string): Promise<string | null> {
  const m = findMessage(chat, id)
  if (!m || m.mine || !m.once || m.once === true || !(await download(m.once))) return null
  const { lid } = m.once
  const file = await localBlob(lid)
  const bytes = await file?.arrayBuffer()
  if (!file || !bytes || findMessage(chat, id)?.once === true) return null
  patchMsg(chat, id, { once: true })
  dropLocal(lid)
  await serial(saveChats)
  mirror({ t: 'opened', chat, id })
  if (!isGroup(chat) && !state.chats[chat]?.request && state.settings.readReceipts) void deliver(chat, { t: 'opened', id }).catch(() => {})
  return URL.createObjectURL(new Blob([bytes], { type: file.type }))
}

function textPayload(m: Msg, att = m.att): Extract<Payload, { t: 'text' }> {
  return { t: 'text', id: m.id, text: m.once ? tr('View-once photo. Update Fog to see it.') : m.pack ? tr('Sticker pack “{name}”. Update Fog to add it.', { name: m.pack.name }) : m.text, alb: m.alb, pack: wirePack(m.pack), once: m.once && m.once !== true ? wire(m.once) : undefined, ts: m.ts, reply: m.reply, fwd: m.fwd, att: att && wire(att), ttl: m.ttl, men: m.men, poll: m.poll, link: m.link, ...botWire(m) }
}

const sending = new Map<string, Promise<void>>()
const retries = new Map<string, { delay: number; timer: ReturnType<typeof setTimeout> }>()
const findMessage = (chat: string, id: string) => state.chats[chat]?.messages.find((m) => m.id === id)

function push(chat: string, m: Msg, openOk = false): Promise<void> {
  const current = sending.get(m.id)
  if (current) return current
  const latest = findMessage(chat, m.id)
  if (!latest || latest.relayed || !['failed', 'sending'].includes(latest.status ?? '') || (latest.exp && latest.exp <= Date.now())) return Promise.resolve()
  const previous = retries.get(m.id)
  clearTimeout(previous?.timer)
  retries.delete(m.id)
  // Avoid re-encrypting a broadcast, mirroring its contents or flickering the
  // delivery indicator on each timer tick while every remaining peer is on 0.6.
  const waiting = latest.status === 'failed' && waitingForUpgrade(state.chats[chat], latest)
  if (waiting) for (const peer of outstanding(latest)) checkUpgrade(chat, peer)
  else if (latest.status === 'failed') patchMsg(chat, m.id, { status: 'sending' })
  const attempt = (waiting ? Promise.resolve(true) : sendAttempt(chat, latest, openOk)).then((retryable) => {
    if (!retryable || state.conn !== 'online' || findMessage(chat, m.id)?.status !== 'failed') return
    const delay = Math.min(300_000, (previous?.delay ?? 2_500) * 2)
    const timer = setTimeout(() => {
      const next = findMessage(chat, m.id)
      if (next?.status === 'failed' && state.conn === 'online') void push(chat, next)
      else retries.delete(m.id)
    }, delay)
    retries.set(m.id, { delay, timer })
  }).finally(() => sending.delete(m.id))
  sending.set(m.id, attempt)
  return attempt
}

async function sendAttempt(chat: string, m: Msg, openOk: boolean) {
  if (chat === SAVED && !otherDevices().length) return patchMsg(chat, m.id, { status: 'sent' })
  if (chat === GUIDE) return patchMsg(chat, m.id, { status: 'read' }), guide?.hear(m), false
  const group = isGroup(chat)
  try {
    if (group) await serial(saveChats)
    if (state.conn !== 'online') throw new Error('offline')
    let att = m.att
    if (m.once && m.once !== true && !m.once.id) {
      const once = await upload(m.once, (size) => rpc({ t: 'upload', size }).then((r) => r.id))
      patchMsg(chat, m.id, { once })
      dropLocal(once.lid) // not even we can look again
    } else if (att && !att.id) {
      att = await upload(att, (size) => rpc({ t: 'upload', size }).then((r) => r.id))
      patchMsg(chat, m.id, { att })
    } else if (att) att = await renew(att)
    if (m.pack) {
      const s = [...m.pack.s]
      for (let i = 0; i < s.length; i += 6) s.splice(i, 6, ...(await Promise.all(s.slice(i, i + 6).map((a) => renew(a).catch(() => a)))))
      patchMsg(chat, m.id, { pack: { ...m.pack, s } })
    }
    const c = state.chats[chat]
    const current = findMessage(chat, m.id)
    if (!current || (current.exp && current.exp <= Date.now())) return
    if (group && (!c?.group || c.group.left || c.request || !audience(current) || !canWrite(chat))) throw new Error('Missing original recipients')
    if (c && !group && !isLocalChat(chat)) await shareProfile(chat, openOk)
    if (chat === SAVED) {
      // Other devices are the only recipients, so a dropped connection needs a retry.
      await deliver(acct!.id, { t: 'sent', chat, p: { t: 'text', id: m.id, text: m.text, ts: m.ts, reply: m.reply, att: att && wire(att), alb: m.alb, pack: wirePack(current.pack) } })
      return patchMsg(chat, m.id, { status: 'sent' })
    }
    const p = textPayload(current, att)
    // Keep the recipient list inside our own device sync, never in the broadcast.
    mirror({ t: 'sent', chat, p: current.only ? { ...p, only: current.only } : p, audience: current.audience, groupVersion: current.groupVersion })
    if (group) {
      const to = outstanding(current)
      if (to.length) await deliverChat(chat, current.only ? { ...p, only: 1 } : p, { openOk, message: current, audience: to })
      const after = findMessage(chat, m.id)
      if (after && outstanding(after).length) throw new Error('Original recipients left the group')
    } else await deliverChat(chat, p, { openOk })
    updateMessage(chat, m.id, (x) => x.status === 'read' || x.status === 'delivered' ? x : { ...x, status: 'sent', pending: undefined, sealFail: undefined })
  } catch (e) {
    updateMessage(chat, m.id, (x) => {
      if (x.status === 'read' || x.status === 'delivered' || (group && audience(x) && !outstanding(x).length)) return x
      return { ...x, status: 'failed', sealFail: group ? x.sealFail : e instanceof SealedRefused || undefined }
    })
    if (e instanceof Error && ['not_found', 'not_allowed', 'Missing original recipients', 'Original recipients left the group'].includes(e.message)) return false
    if (!group) return !(e instanceof SealedRefused)
    const x = findMessage(chat, m.id)
    return !!x && outstanding(x).some((peer) => !x.sealed?.includes(peer) && eligible(state.chats[chat], x, peer))
  } finally {
    if (group) {
      const x = findMessage(chat, m.id)
      if (x) mirror({ t: 'progress', chat, id: m.id, pending: outstanding(x) })
      await serial(saveChats).catch(storageFull)
    }
  }
}

/** A retry uses the latest checkpoints even if its button was rendered before a receipt arrived. */
export const retry = (chat: string, m: Msg, openOk = false) => push(chat, m, openOk)

function retryPending(chat?: string, peer?: string) {
  const sends: Promise<void>[] = []
  for (const c of Object.values(state.chats)) {
    if (chat && chat !== c.id) continue
    for (const m of c.messages) {
      if (!m.mine || m.relayed || (m.status !== 'sending' && m.status !== 'failed')) continue
      if (peer && !outstanding(m).includes(peer)) continue
      if (c.group && !outstanding(m).some((p) => eligible(c, m, p))) continue
      sends.push(push(c.id, m))
    }
  }
  return Promise.allSettled(sends)
}

const lastTyping = new Map<string, number>()
export function typing(chat: string) {
  if (!state.settings.typing || Date.now() - (lastTyping.get(chat) ?? 0) < 4000 || !state.chats[chat]?.messages.length) return
  lastTyping.set(chat, Date.now())
  deliverChat(chat, { t: 'typing' }).catch(() => {})
}

export function react(chat: string, id: string, emoji: string | null) {
  setMsgs(chat, (ms) => ms.map((m) => (m.id === id ? { ...m, re: withReaction(m.re, 'me', emoji) } : m)))
  deliverChat(chat, { t: 'react', id, emoji }).catch(() => toast(tr("Reaction wasn't sent. Check your connection.")))
  mirror({ t: 'sent', chat, p: { t: 'react', id, emoji } })
}
function withReaction(re: Msg['re'], who: string, emoji: string | null | undefined) {
  const next = { ...re }
  if (emoji) next[who] = emoji
  else delete next[who]
  return next
}

// ---------- link previews, stickers, call servers ----------
/** Ask our server to fetch a preview (sender side only; recipients get it inside the message). */
export async function fetchPreview(url: string): Promise<{ url: string; title?: string; desc?: string; site?: string; image?: string } | null> {
  try {
    return (await rpc({ t: 'preview', url })).preview
  } catch {
    return null
  }
}

const saveStickers = () => kv('stickers', state.stickers)
export async function addSticker(file: File) {
  try {
    const att = await upload(await prepareSticker(file), (size) => rpc({ t: 'upload', size }).then((r) => r.id))
    set({ stickers: [att, ...state.stickers] })
    saveStickers()
    toast(tr('Sticker added'))
  } catch (e) {
    toast((e as Error).message === 'animated_too_large' ? tr('Animated stickers can be up to 2 MB') : tr("Couldn't add that sticker"))
  }
}
/** Save a received sticker or photo to your stickers (reuses the uploaded blob). */
export function saveSticker(att: Att) {
  if (state.stickers.some((s) => s.id === att.id)) return toast(tr('Already in your stickers'))
  set({ stickers: [{ ...att, off: undefined, kind: 'sticker' }, ...state.stickers] })
  saveStickers()
  toast(tr('Saved to your stickers'))
}
// ---------- sticker packs ----------
// A pack is a name on some of our stickers. Sharing one sends all their files' keys in a single message.
const packName = (name: string) => {
  const base = name.trim().slice(0, 40) || tr('Stickers')
  let free = base
  for (let n = 2; state.stickers.some((s) => s.pack === free); n++) free = `${base} ${n}`
  return free
}
/** Put some of our stickers together under a name (which gets a number if it's taken). */
export function makePack(name: string, lids: string[]) {
  const pack = packName(name)
  set({ stickers: state.stickers.map((s) => (lids.includes(s.lid) ? { ...s, pack } : s)) })
  saveStickers()
}
export const sendPack = (chat: string, name: string, opts: SendOpts = {}) =>
  sendMessage(chat, '', { ...opts, pack: { name, s: state.stickers.filter((s) => s.pack === name && s.id).slice(0, MAX_PACK).map(({ thumb: _, pack: _p, ...s }) => s) } })
/** The stickers of a pack that aren't among ours yet. */
export const packRest = (p: StickerPack, ours = state.stickers) => p.s.filter((a) => !ours.some((s) => s.id === a.id))
export function addPack(p: StickerPack) {
  const pack = packName(p.name)
  const fresh = packRest(p).map((a) => ({ ...a, pack }))
  set({ stickers: [...state.stickers, ...fresh] })
  saveStickers()
  fresh.forEach((a) => prefetchMedia(a)) // kept here from now on: the server deletes its copies after a while
  toast(tr('Added “{name}” to your stickers', { name: pack }))
}
export function removePack(name: string) {
  const gone = state.stickers.filter((s) => s.pack === name)
  set({ stickers: state.stickers.filter((s) => s.pack !== name) })
  saveStickers()
  release(gone.map((s) => s.lid))
}
// Saved GIFs: sending one reuses its upload, like a sticker. Nothing goes to a GIF service.
const saveGifs = () => kv('gifs', state.gifs)
export const isGif = (a?: Att) => a?.mime === 'image/gif'
export async function addGif(file: File) {
  if (file.type !== 'image/gif') return toast(tr('Choose a GIF'))
  try {
    const att = await upload(await prepare(file), (size) => rpc({ t: 'upload', size }).then((r) => r.id))
    set({ gifs: [att, ...state.gifs] })
    saveGifs()
    toast(tr('GIF saved'))
  } catch {
    toast(tr("Couldn't add that GIF"))
  }
}
/** Save a GIF someone sent to your GIFs. */
export function saveGif(att: Att) {
  if (state.gifs.some((g) => g.id === att.id)) return toast(tr('Already in your GIFs'))
  set({ gifs: [{ ...att, off: undefined, kind: 'photo' }, ...state.gifs] })
  saveGifs()
  toast(tr('Saved to your GIFs'))
}
export function removeGif(lid: string) {
  set({ gifs: state.gifs.filter((g) => g.lid !== lid) })
  saveGifs()
  release([lid])
}

export function removeSticker(lid: string) {
  set({ stickers: state.stickers.filter((s) => s.lid !== lid) })
  saveStickers()
  release([lid])
}

let ice: { at: number; servers: RTCIceServer[] } | null = null
/** STUN/TURN servers for calls, with short-lived TURN credentials minted by our server. */
export async function iceServers(): Promise<RTCIceServer[]> {
  if (ice && Date.now() - ice.at < 3_600_000) return ice.servers
  try {
    ice = { at: Date.now(), servers: (await rpc({ t: 'ice' })).servers }
    return ice.servers
  } catch {
    return [{ urls: `stun:${SERVER.hostname}:3478` }]
  }
}

/** Vote in a poll (empty choices retracts). */
export function vote(chat: string, id: string, c: number[]) {
  setMsgs(chat, (ms) => ms.map((m) => (m.id === id ? { ...m, votes: withVote(m.votes, 'me', c) } : m)))
  if (chat === GUIDE) return void guide?.voted(id, c)
  deliverChat(chat, { t: 'vote', id, c }).catch(() => toast(tr("Vote wasn't sent. Check your connection.")))
  mirror({ t: 'sent', chat, p: { t: 'vote', id, c } })
}
function withVote(v: Msg['votes'], who: string, c: number[]) {
  const next = { ...v }
  if (c.length) next[who] = c
  else delete next[who]
  return next
}

// ---------- the Fog guide (script in guide.ts) ----------
type Guide = { start: () => void; hear: (m: Msg) => void; voted: (id: string, c: number[]) => void }
let guide: Guide | null = null
export const setGuide = (g: Guide) => void (guide = g)
/** Open the guide chat (from Settings), starting it again if it was deleted. */
export function openGuide() {
  // The chat has to exist before it's opened (the guide's first message arrives a moment later).
  if (!state.chats[GUIDE]) {
    setChat(GUIDE, (c) => c)
    saveChatsSoon()
    guide?.start()
  }
  openChat(GUIDE)
}
/** The guide writes a message (shown as typing first, like a person). */
export function guideSay(text: string, extra: Partial<Msg> = {}, typingMs = 900) {
  return new Promise<string>((res) => {
    setChat(GUIDE, (c) => ({ ...c, typing: { by: GUIDE, until: Date.now() + typingMs + 500 } }))
    setTimeout(() => {
      const m: Msg = { id: `guide.${crypto.randomUUID()}`, mine: false, from: GUIDE, text, ts: Date.now(), ...extra }
      setChat(GUIDE, (c) => ({ ...c, typing: undefined, unread: state.active === GUIDE && document.visibilityState === 'visible' ? c.unread : c.unread + 1, messages: [...c.messages, m] }))
      saveChatsSoon()
      if (state.active === GUIDE) markRead(GUIDE)
      res(m.id)
    }, typingMs)
  })
}
/** The guide reacts to one of your messages. */
export function guideReact(id: string, emoji: string) {
  setMsgs(GUIDE, (ms) => ms.map((m) => (m.id === id ? { ...m, re: withReaction(m.re, GUIDE, emoji) } : m)))
  saveChatsSoon()
}

// ---------- calls (signaling only; media lives in call.ts) ----------
type CallSignal = Extract<Payload, { t: 'call' }>
let onCall: ((from: string, dev: number, p: CallSignal) => void) | null = null
export const setCallHandler = (f: typeof onCall) => void (onCall = f)
/** Call signaling rides the Signal session, so SDP (incl. DTLS fingerprints) is end-to-end authenticated. */
export const sendSignal = (peer: string, p: Omit<CallSignal, 't'>) => deliver(peer, { t: 'call', ...p })
/** A group call signal for everyone in the group (each copy end-to-end encrypted, like any message). */
export const sendGroupSignal = (group: string, p: Omit<CallSignal, 't'>) => deliverChat(group, { t: 'call', ...p })
/** Is `who` a current member of group `gid` (and are we)? */
export const isGroupMember = (gid: string, who: string) => {
  const g = state.chats[gid]?.group
  return !!g && !g.left && g.members.includes(who) && !g.gone?.includes(who)
}
/** Answered or declined here: stop the ringing on our other devices. Only useful right now, so not queued. */
export const callHandled = (id: string) => void (otherDevices().length && deliver(acct!.id, { t: 'call', id, k: 'elsewhere' }).catch(() => {}))

export function addCallRecord(peer: string, call: CallRecord, by?: string, historicalAt?: number) {
  const me = state.me!.id
  const missed = !call.out && call.missed
  const req = !state.chats[peer] || !!state.chats[peer].request
  if (req && !call.out && requestFull(peer)) return
  setChat(peer, (c) => ({ ...c, request: req && !call.out ? true : c.request, unread: missed && state.active !== peer ? c.unread + 1 : c.unread, messages: [...c.messages, sysMsg({ k: 'call', by: by ?? (call.out ? me : peer), call }, historicalAt)] }))
  saveChats()
  if (missed && !req && historicalAt === undefined) notify(peer, call.video ? tr('Missed video call') : tr('Missed voice call'))
}

/**
 * Invite links: https://host/app/#add=<account id> opens a chat with that account. On phones with
 * the app installed, /app/ links open the app (see public/.well-known). The id stays in the
 * fragment, so it never reaches the server. Older links (https://host/#add=...) still work.
 */
export const inviteLink = () => `${SERVER.origin}/app/#add=${state.me?.id}`
async function handleInvite() {
  const join = readJoinUrl(location.hash)
  if (join) {
    history.replaceState(null, '', location.pathname)
    return openJoinLink(join)
  }
  const m = /^#add=([A-Za-z0-9_-]{43})$/.exec(location.hash)
  if (!m) return
  history.replaceState(null, '', location.pathname)
  if (m[1] === state.me?.id) return
  try {
    await findPeer(m[1])
    startChat(m[1])
  } catch {
    toast(tr("That invite link doesn't match any account"))
  }
}
window.addEventListener('hashchange', () => state.conn === 'online' && handleInvite())

export type EditOpts = { kb?: Row[] | null; card?: Card | null; live?: boolean }
/** Edit one of our messages. Bots can also swap its buttons or card, and stream into it (`live`). */
export function editMessage(chat: string, id: string, text: string, opts: EditOpts = {}) {
  const m = state.chats[chat]?.messages.find((x) => x.id === id)
  if (!m?.mine || (m.text === text && opts.kb === undefined && opts.card === undefined && opts.live === undefined)) return Promise.resolve()
  const p: Extract<Payload, { t: 'edit' }> = { t: 'edit', id, text, kb: opts.kb, card: opts.card, live: opts.live === undefined ? undefined : opts.live ? 1 : 0 }
  patchMsg(chat, id, applyEdit(m, p))
  mirror({ t: 'sent', chat, p })
  const targets = audience(m)?.filter((peer) => eligible(state.chats[chat], m, peer) && !outstanding(m).includes(peer))
  const sent = deliverChat(chat, p, { audience: targets })
  sent.catch(() => toast(tr("Edit wasn't sent. Check your connection.")))
  return sent
}
/** What an edit changes. A message being streamed (or just finished) isn't marked "edited". */
function applyEdit(x: Msg, p: Extract<Payload, { t: 'edit' }>): Partial<Msg> {
  const patch: Partial<Msg> = { text: str(p.text, 65536) }
  if (p.live !== undefined) patch.live = p.live === 1 || undefined
  else if (!x.live && patch.text !== x.text) patch.edited = true // swapping only buttons or the card isn't an edit
  if (p.kb !== undefined) patch.kb = p.kb === null ? undefined : readKb(p.kb)
  if (p.card !== undefined) patch.card = p.card === null ? undefined : readCard(p.card)
  return patch
}

/** Every file something here still uses: messages (e.g. a forward), scheduled ones, stickers and GIFs. */
function* filesInUse(): Generator<string> {
  for (const a of state.stickers) yield a.lid
  for (const a of state.gifs) yield a.lid
  for (const w of [state.settings.wall, ...Object.values(state.settings.walls ?? {})]) if (w?.k === 'photo') yield w.lid
  for (const c of Object.values(state.chats)) {
    for (const m of c.messages) {
      if (m.att) yield m.att.lid
      if (m.once && m.once !== true) yield m.once.lid
      if (m.pack) for (const a of m.pack.s) yield a.lid
    }
    for (const l of c.later ?? []) {
      if (l.opts.att) yield l.opts.att.lid
      if (l.opts.pack) for (const a of l.opts.pack.s) yield a.lid
    }
  }
}
/** Drop local files, except those something else still uses. */
function release(lids: string[]) {
  if (!lids.length) return
  const used = new Set(filesInUse())
  for (const lid of lids) if (!used.has(lid)) dropLocal(lid)
}
/** Drop the local files of deleted messages. */
function releaseAtt(ms: (Msg | undefined)[]) {
  for (const m of ms) if (m?.once && m.once !== true) dropLocal(m.once.lid)
  release(ms.flatMap((m) => [...(m?.att ? [m.att.lid] : []), ...(m?.pack?.s.map((a) => a.lid) ?? [])]))
}

// ---------- storage on this device ----------
export const STORED = { photo: ['photo', 'sticker'], video: ['video', 'videonote'], audio: ['voice', 'audio'], file: ['file'] } as const
export type StoredKind = keyof typeof STORED
/** Kinds of files, and how many bytes of each are stored here. */
export type Stored = Partial<Record<StoredKind, number>>
const storedKind = (a: Att) => (Object.keys(STORED) as StoredKind[]).find((k) => (STORED[k] as readonly string[]).includes(a.kind))!
/** A file that can be cleared: it's uploaded, and isn't one of our stickers or GIFs. */
const clearable = (a: Att | undefined, keep: Set<string>): a is Att => !!a?.id && !keep.has(a.lid)
const ours = () => new Set([...state.stickers, ...state.gifs].map((a) => a.lid))
/** What the files on this device take up, by chat (a file in two chats counts in both, but once in `total`),
 *  and files no message needs any more (deleted while they were still downloading, say). */
export async function storageUse() {
  const here = await storedFiles()
  const keep = ours()
  const chats: Record<string, Stored> = {}
  const sizes = new Map<string, number>()
  for (const c of Object.values(state.chats)) {
    const seen = new Set<string>()
    for (const { att } of c.messages) {
      if (!clearable(att, keep) || !here.has(att.lid) || seen.has(att.lid)) continue
      seen.add(att.lid)
      sizes.set(att.lid, att.size)
      const k = storedKind(att)
      const use = (chats[c.id] ??= {})
      use[k] = (use[k] ?? 0) + att.size
    }
  }
  const library = [...state.stickers, ...state.gifs].reduce((n, a) => n + (here.has(a.lid) ? a.size : 0), 0)
  const used = new Set(filesInUse())
  return { chats, library, total: [...sizes.values()].reduce((a, b) => a + b, 0) + library, unused: [...here].filter((lid) => !used.has(lid) && !justStored.has(lid)) }
}
/** Delete a chat's files from this device. The messages stay, and a tap fetches a file again if it can still be had. */
export async function clearStored(chat: string, kinds: StoredKind[]) {
  const here = await storedFiles()
  const keep = ours()
  const gone = new Set((state.chats[chat]?.messages ?? []).flatMap(({ att }) => (clearable(att, keep) && here.has(att.lid) && kinds.includes(storedKind(att)) ? [att.lid] : [])))
  if (!gone.size) return
  for (const c of Object.values(state.chats))
    if (c.messages.some((m) => m.att && gone.has(m.att.lid))) setMsgs(c.id, (ms) => ms.map((m) => (m.att && gone.has(m.att.lid) ? { ...m, att: { ...m.att, off: true } } : m)))
  await serial(saveChats)
  await Promise.all([...gone].map(dropLocal))
}
export const clearUnused = async () => void (await Promise.all((await storageUse()).unused.map(dropLocal)))

export function deleteMessages(chat: string, ids: string[], everyone: boolean) {
  const gone = state.chats[chat]?.messages.filter((x) => ids.includes(x.id)) ?? []
  setMsgs(chat, (ms) => ms.filter((x) => !ids.includes(x.id)))
  releaseAtt(gone)
  if (everyone)
    for (const m of gone)
      if (m.mine && (m.status !== 'failed' || audience(m)?.length)) {
        const targets = audience(m)?.filter((peer) => eligible(state.chats[chat], m, peer))
        deliverChat(chat, { t: 'delete', id: m.id }, { audience: targets }).catch(() => toast(tr("Couldn't delete for everyone. Check your connection.")))
        mirror({ t: 'sent', chat, p: { t: 'delete', id: m.id } })
      }
}

/** Forward copies (attachments reuse the uploaded blob, unless the server has deleted it: see renew). */
export function forward(chat: string, ids: string[], targets: string[]) {
  const msgs = (state.chats[chat]?.messages ?? []).filter((m) => ids.includes(m.id) && !m.sys && !m.once)
  if (!msgs.length) return
  for (const t of targets) {
    const albums = new Map<string, string>()
    for (const m of msgs) {
      if (m.alb && !albums.has(m.alb.id)) albums.set(m.alb.id, crypto.randomUUID())
      sendMessage(t, m.text, { att: m.att, fwd: true, poll: m.poll, pack: m.pack, alb: m.alb && { id: albums.get(m.alb.id)!, i: m.alb.i } })
    }
  }
  toast(trn(targets.length, 'Forwarded to {chat}', 'Forwarded to {n} chats', { chat: chatTitle(state.chats[targets[0]]) }))
}

// ---------- shared from other apps ----------
/** Phones: pick up what another app shared with Fog. It waits in the app's native side until we're unlocked. */
export async function takeShared() {
  const s = (await desktop?.invoke('shared').catch(() => null)) as Shared | null | undefined
  if (!s) return
  if (s.failed) toast(trn(s.failed, "One file couldn't be read", "{n} files couldn't be read"))
  if (s.text || s.files.length) set({ shared: s })
  else dropShared(s)
}
export function dropShared(s = state.shared) {
  if (!s) return
  if (state.shared?.id === s.id) set({ shared: undefined })
  desktop?.invoke('shared_done', { id: s.id }).catch(() => {})
}
export async function sendShared(targets: string[]) {
  const s = state.shared
  if (!s) return
  set({ shared: undefined })
  try {
    const files: File[] = []
    for (const [file, f] of s.files.entries()) {
      if (f.size > MAX_FILE) {
        toast(tr('{name} is over 2 GB', { name: f.name }))
        continue
      }
      const parts: BlobPart[] = []
      for (let offset = 0; offset < f.size; ) {
        const part = new Uint8Array((await desktop!.invoke('shared_read', { id: s.id, file, offset })) as ArrayBuffer)
        if (!part.length) throw new Error('short read')
        parts.push(part)
        offset += part.length
      }
      files.push(new File(parts, f.name, { type: f.mime }))
    }
    let text = s.text ?? ''
    // Longer than a message can be: it goes as a text file, whole.
    if (text.length > 65_536) files.push(new File([text], 'text.txt', { type: 'text/plain' })), (text = '')
    for (const t of targets) {
      if (files.length) await sendFiles(t, files, { caption: text })
      else if (text) void sendMessage(t, text)
    }
    if (targets.length === 1) openChat(targets[0])
  } catch {
    toast(tr("Couldn't read what was shared. Try sharing it again."))
  } finally {
    dropShared(s)
  }
}

// ---------- chat list actions ----------
export function setDraft(chat: string, draft: string) {
  if (!state.chats[chat] || (state.chats[chat].draft ?? '') === draft) return
  setChat(chat, (c) => ({ ...c, draft }))
  saveChatsSoon()
}
export function pinChat(chat: string, pinned: boolean) {
  setChat(chat, (c) => ({ ...c, pinned }))
  saveChatsSoon()
  mirror({ t: 'chatmeta', chat, pinned })
}
export function markUnread(chat: string, unread: boolean) {
  if (unread) setChat(chat, (c) => ({ ...c, markedUnread: true }))
  else (setChat(chat, (c) => ({ ...c, markedUnread: false })), markRead(chat))
  saveChatsSoon()
}
export function muteChat(chat: string, until: number) {
  const c = state.chats[chat]
  if (c?.group) return setGroupAlerts(chat, c.alerts ?? 'all', until)
  setChat(chat, (c) => ({ ...c, muted: until || undefined }))
  saveChatsSoon()
  mirror({ t: 'chatmeta', chat, muted: until })
}
export function setGroupAlerts(chat: string, alerts: GroupAlerts, until = 0) {
  if (!state.chats[chat]?.group) return
  setChat(chat, (c) => ({ ...c, alerts, muted: until || undefined }))
  void serial(saveChats).catch(storageFull)
  mirror({ t: 'chatmeta', chat, alerts, muted: until })
}
export function archiveChat(chat: string, archived: boolean) {
  setChat(chat, (c) => ({ ...c, archived: archived || undefined, pinned: archived ? false : c.pinned }))
  saveChatsSoon()
  mirror({ t: 'chatmeta', chat, archived, ...(archived ? { pinned: false } : {}) })
  if (archived && state.active === chat) openChat(null)
}
// Folders are only a way to look at the chat list: synced between our devices, unknown to the server.
type Folders = { list: Folder[]; at: number }
async function keepFolders(list: Folder[], at: number) {
  set({ folders: list })
  await kv<Folders>('folders', { list, at })
}
export function setFolders(folders: Folder[]) {
  const at = Date.now()
  void keepFolders(readFolders(folders), at).catch(storageFull)
  mirror({ t: 'folders', folders: state.folders, at })
}
/** Star messages, or unstar them. */
export function star(chat: string, ids: string[], on: boolean) {
  setMsgs(chat, (ms) => ms.map((m) => (ids.includes(m.id) ? { ...m, star: on || undefined } : m)))
  for (const id of ids) mirror({ t: 'star', chat, id, on })
}
export const starred = (chats = state.chats, only?: string) =>
  Object.values(chats).filter((c) => !only || c.id === only).flatMap((chat) => chat.messages.filter((m) => m.star).map((m) => ({ chat, m }))).sort((a, b) => b.m.ts - a.m.ts)
/** Our own name for someone, and a note about them. Nobody else is told. */
export function setNote(id: string, nick: string, note: string) {
  const at = Date.now()
  keepNote(id, nick, note, at)
  mirror({ t: 'note', id, nick: state.people[id]?.nick, note: state.people[id]?.note, at })
}
const keepNote = (id: string, nick: unknown, note: unknown, noted: number) => setPerson(id, { nick: str(nick, 64).trim() || undefined, note: str(note, 1000).trim() || undefined, noted })
export function openSaved() {
  if (!state.chats[SAVED]) setChat(SAVED, (c) => c)
  saveChatsSoon()
  openChat(SAVED)
}

/** Disappearing messages: both sides switch together; the change shows as a system line. */
export function setTimer(chat: string, secs: number) {
  setChat(chat, (c) => ({ ...c, timer: secs || undefined, messages: [...c.messages, sysMsg({ k: 'timer', by: state.me!.id, secs })] }))
  saveChats()
  deliverChat(chat, { t: 'timer', s: secs }).catch(() => toast(tr("Timer change wasn't sent. Check your connection.")))
  mirror({ t: 'sent', chat, p: { t: 'timer', s: secs } })
}

export function pinMessage(chat: string, id: string, on: boolean) {
  const m = state.chats[chat]?.messages.find((x) => x.id === id)
  setChat(chat, (c) => ({
    ...c,
    pins: on ? [...(c.pins ?? []).filter((x) => x !== id), id] : (c.pins ?? []).filter((x) => x !== id),
    messages: on && m ? [...c.messages, sysMsg({ k: 'pin', by: state.me!.id, name: msgLabel(m).slice(0, 60) })] : c.messages,
  }))
  saveChats()
  deliverChat(chat, { t: 'pin', id, on }).catch(() => {})
  mirror({ t: 'sent', chat, p: { t: 'pin', id, on } })
}

// ---------- message requests & blocking ----------
export const isBlocked = (id: string) => state.blocked.includes(id)
/** Someone we've accepted: we started the chat, wrote to them, or accepted their request. */
export const isTrusted = (id: string) => !isBlocked(id) && !!state.chats[id] && !state.chats[id].request

/** Bots: treat a chat as an unanswered request again (no receipts or profile), e.g. after removing someone from the allowlist. */
export function unaccept(chat: string) {
  if (!state.chats[chat] || state.chats[chat].request) return
  setChat(chat, (c) => ({ ...c, request: true }))
  saveChatsSoon()
}

export function acceptRequest(chat: string) {
  setChat(chat, (c) => ({ ...c, request: undefined }))
  saveChats()
  mirror({ t: 'chatmeta', chat, accepted: true })
  markRead(chat)
  if (state.chats[chat]?.recovering) recoverGroups(chat)
  else if (state.chats[chat]?.group) {
    shareWithGroup(chat)
    const g = state.chats[chat].group!
    if (g.grant && g.by && g.by !== acct!.id) sendReady(chat, g.by)
  }
}

export function block(id: string) {
  if (!isBlocked(id)) set({ blocked: [...state.blocked, id] })
  rotateAccessKey()
  saveMeta()
  mirror({ t: 'acct', blocked: state.blocked, ak: myAk, akAt, wk: myWk || undefined })
  if (state.chats[id]?.request) deleteChat(id)
  toast(tr('Blocked'))
}
export function unblock(id: string) {
  set({ blocked: state.blocked.filter((b) => b !== id) })
  saveMeta()
  mirror({ t: 'acct', blocked: state.blocked })
  toast(tr('Unblocked'))
}
export async function report(id: string) {
  rpc({ t: 'report', id }).catch(() => {})
  block(id)
  if (state.chats[id]) deleteChat(id)
  toast(tr('Reported and blocked'))
}

export async function deleteChat(chat: string) {
  const c = state.chats[chat]
  // Declining an unsolicited invite stays silent, even if the inviter has already
  // assigned us a role. An unaccepted handoff must never prevent deletion.
  if (c?.group && !c.request && !c.group.left && !(await leaveGroup(chat))) return
  await serial(async () => {
    const current = state.chats[chat]
    if (!current || (current.group && !current.request && !current.group.left)) return
    await forgetChat(current)
    await saveChats()
    mirror({ t: 'chatmeta', chat, deleted: true })
  })
}

// Keep only a version and a flag for a deleted group. Otherwise an old queued
// rename can silently recreate it, even when the user deliberately left.
type DeletedGroup = { v: number; awaitingRemoval: boolean }
async function forgetChat(c: Chat) {
  const chat = c.id
  if (c.group) {
    clearTimeout(recovering.get(chat)?.timer)
    recovering.delete(chat)
    await inboundRecord<DeletedGroup>('left:' + chat, { v: c.group.v ?? 0, awaitingRemoval: c.group.members.includes(state.me!.id) })
    await dropGroupKeys(chat, inboxPage?.records)
  }
  const { [chat]: _, ...rest } = state.chats
  dirty.add(chat)
  set({ chats: rest, active: state.active === chat ? null : state.active })
  if (c.group) await releaseBroadcasts()
  if (state.settings.walls?.[chat]) setWall(null, chat)
  releaseAtt(c.messages)
  c.later?.forEach((l) => l.opts.att && dropLocal(l.opts.att.lid))
}

// ---------- groups ----------
/** Message ids start with the sender's account id prefix (checked on receipt in groups). */
const msgId = () => `${state.me!.id.slice(0, 16)}.${crypto.randomUUID()}`
const sysMsg = (sys: Sys, ts = Date.now()): Msg => ({ id: crypto.randomUUID(), mine: false, text: '', ts, sys, seen: true })

// 0.6 kept only the founder's signed retirement, along with synthetic
// "removed everyone" and "renamed" events. Verify it before contacting anyone.
// A voluntary leave on an older build is recorded in the conversation itself.
async function findRetiredGroups() {
  const me = acct!.id
  for (const c of Object.values(state.chats)) {
    const g = c.group
    if (!g || (!g.left && g.owner !== me) || !(await retirement(c.id, c.name ?? '', c.avatar, g))) continue
    const rename = c.messages.findLast((m) => m.sys?.k === 'rename' && m.sys.by === g.owner && m.sys.name === c.name)
    const removed = rename && c.messages.findLast((m) => m.ts === rename.ts && m.sys?.k === 'remove' && m.sys.by === g.owner)
    const last = c.messages.findLast((m) => (m.sys?.k === 'leave' && m.sys.by === me) || (m.sys?.k === 'add' && m.sys.who?.includes(me)))
    if (last?.sys?.k === 'leave') {
      // Older clients didn't persist a separate voluntary departure flag.
      // Any later invitation still needs the user's explicit acceptance.
      setChat(c.id, (chat) => ({ ...chat, group: { ...g, left: true, departed: true } }))
      continue
    }
    const prior = c.recovering ?? [g.owner, ...(removed?.sys?.who ?? []).filter((m) => m !== me)]
    setChat(c.id, (chat) => ({
      ...chat, recovering: [...new Set(prior)], group: { ...g, left: true },
      messages: chat.messages.filter((m) => m !== removed && m !== rename),
    }))
  }
}

const recovering = new Map<string, { delay: number; timer: ReturnType<typeof setTimeout> }>()
export function recoverGroups(only?: string) {
  if (state.conn !== 'online' || !acct) return
  for (const c of Object.values(state.chats)) {
    if (only && only !== c.id) continue
    const last = recovering.get(c.id)
    clearTimeout(last?.timer)
    recovering.delete(c.id)
    if (!c.recovering || c.request) continue
    // Try the original signer first. Another former participant may have a
    // newer proof if ownership changed or the founder is no longer available.
    const candidates = c.recovering.filter((m) => !isBlocked(m) && (m === acct!.id || !bot?.reach || bot.reach(m)))
    const peer = candidates[0]
    if (!peer) continue
    const ask = (who: string) => void deliver(who, { t: 'group-query', g: c.id, gv: c.group?.v, recover: true }).catch(() => {})
    ask(peer)
    if (last && candidates.length > 1) ask(candidates[1 + Math.floor(Math.random() * (candidates.length - 1))])
    const delay = last ? Math.min(3_600_000, last.delay * 2) : 5_000
    recovering.set(c.id, { delay, timer: setTimeout(() => recoverGroups(c.id), delay) })
  }
}

// A relay acknowledgement from an old app doesn't mean it understood the
// upgrade. Keep its deliveries local until it confirms a usable roster.
function awaitingUpgrade(g: Group, prev?: Chat) {
  if (!g.grant) return
  const pending = activeMembers(g).filter((peer) => {
    if (peer === acct!.id || peer === g.by) return false
    if (prev?.awaiting?.includes(peer)) return true
    const person = state.people[peer]
    if (person?.gd?.length) return false
    return (!prev?.group?.grant && prev?.group?.members.includes(peer)) || person?.gd !== undefined || !!person?.wd?.length
  })
  return pending.length ? pending : undefined
}

const lastQuery = new Map<string, number>()
function checkUpgrade(chat: string, peer: string) {
  const key = chat + '/' + peer
  if (state.conn !== 'online' || Date.now() - (lastQuery.get(key) ?? 0) < 60_000) return
  lastQuery.set(key, Date.now())
  const c = state.chats[chat]
  const g = c?.group
  if (!g?.grant || c.request || !isGroupMember(chat, peer) || isBlocked(peer)) return
  // An old device may also have missed a brand new invitation in the new format.
  if (g.by === acct!.id) {
    void deliver(peer, { ...signedSnapshot(chat, c.name!, c.avatar, g), gh: g.hash }).catch(() => {})
  }
  void deliver(peer, { t: 'group-query', g: chat }).catch(() => {})
}

function sendReady(chat: string, peer: string) {
  void deliver(peer, { t: 'group-ready', g: chat }).catch(() => {})
}

type GroupSync = Extract<Payload, { t: 'group-query' | 'group-ready' | 'group-proof' }>
async function groupSync(from: string, p: GroupSync, ts: number) {
  const id = p.g
  const c = state.chats[id]
  const g = c?.group
  if (!g || c.request || isBlocked(from)) return
  if (p.t === 'group-proof') {
    if (!c.recovering?.includes(from) || typeof p.by !== 'string' || !ID_RE.test(p.by) || !p.packet?.grant || p.packet.next || p.packet.g !== id) return
    // The responder must be a participant. The actual signer may be a different
    // admin. onGroup independently checks all signatures and the version.
    if (!Array.isArray(p.packet.members) || !p.packet.members.includes(from) || !p.packet.members.includes(acct!.id)) return
    await onGroup(p.by, p.packet, ts)
    await saveChats()
    bot?.group?.(id)
    await releaseBroadcasts()
    return
  }
  if (p.t === 'group-query' && p.recover === true && canRepeatHandoff(g, acct!.id, from, p.gv)) {
    // The same proofs originally sent to this successor. A deleted chat has
    // no retained membership, and an actual removal cannot take this path.
    const packet = signedSnapshot(id, c.name!, c.avatar, g)
    void deliver(from, { ...packet, gh: g.hash }).then(() => deliver(from, { t: 'leave', g: id, gv: g.v })).catch(() => {})
    return
  }
  if (!g.grant || !isGroupMember(id, from)) return
  if (p.t === 'group-ready') {
    if (!c.awaiting?.includes(from)) return
    setChat(id, (chat) => ({ ...chat, awaiting: chat.awaiting?.filter((m) => m !== from) }))
    lastQuery.delete(id + '/' + from)
    await saveChats()
    void retryPending(id, from)
  } else if (p.recover === true) {
    const packet = signedSnapshot(id, c.name!, c.avatar, g)
    void deliver(from, { t: 'group-proof', g: id, by: g.by!, packet, gh: g.hash }).catch(() => {})
  } else sendReady(id, from)
}

const groupOutbox = new GroupOutbox(
  () => state.conn === 'online' && !!acct,
  async (peer, p) => {
    if (peer === acct!.id) return deliver(peer, { t: 'sent', chat: p.g, p })
    await deliver(peer, p)
  },
  () => set({}),
)
export const pendingGroupChanges = (id: string) => groupOutbox.pending(id)
export const retryGroupChanges = (id?: string) => groupOutbox.flush().then(() => retryPending(id))

function queueNotice(notice: GroupNotice, peers: string[]) {
  const me = state.me!.id
  const to = peers.filter((m) => m !== me)
  // While booting (or after starting offline) we don't know our device list yet.
  if (!ownDevices.length || otherDevices().length) to.push(me)
  return groupOutbox.enqueue(notice, to)
}

/** Do not wait on the network inside serial(): deliver() itself enters that queue. */
export async function createGroup(name: string, members: string[], avatar?: string) {
  const me = state.me!.id
  const id = `g:${me}:${b64url(crypto.getRandomValues(new Uint8Array(16)))}`
  await serial(async () => {
    const signed = await signGroup(acct!, id, {}, { name, add: members, avatar })
    await queueNotice(signed.notice, signed.group.members)
    setChat(id, () => ({ id, messages: [sysMsg({ k: 'create', by: me, name: signed.name })], unread: 0, group: signed.group, awaiting: awaitingUpgrade(signed.group), name: signed.name, avatar }))
    await saveChats()
    openChat(id)
  })
  // The chat can open as soon as the signed invitation is durable. Broadcasts
  // wait for these invitations, and Group info shows any outstanding recipients.
  void groupOutbox.flush().then(() => shareWithGroup(id))
  return id
}

/** Joining a group means choosing to be seen by its members, so they get our name and photo. */
function shareWithGroup(id: string) {
  const c = state.chats[id]
  if (c?.group && !c.group.left && !c.request) others(c).forEach((m) => void shareProfile(m).catch(() => {}))
}

/** Derive system messages from the signed result, never from the requested changes. */
function groupEvents(c: Chat, group: Group, name: string, from: string, ts: number, avatar?: string) {
  const cur = c.group!
  const sys: Msg[] = []
  const change = (k: 'add' | 'remove' | 'promote' | 'demote' | 'transfer', who: string[]) => {
    if (who.length) sys.push(sysMsg({ k, by: from, who }, ts))
  }
  change('add', group.members.filter((m) => !cur.members.includes(m)))
  change('remove', cur.members.filter((m) => !group.members.includes(m) && !cur.gone?.includes(m)))
  change('promote', (group.admins ?? []).filter((m) => !cur.admins?.includes(m)))
  change('demote', (cur.admins ?? []).filter((m) => m !== group.owner && group.members.includes(m) && !group.admins?.includes(m)))
  if (cur.owner !== group.owner) change('transfer', [group.owner])
  if (name !== c.name) sys.push(sysMsg({ k: 'rename', by: from, name }, ts))
  if (avatar !== c.avatar) sys.push(sysMsg({ k: 'photo', by: from }, ts))
  if (group.info?.desc !== cur.info?.desc) sys.push(sysMsg({ k: 'desc', by: from }, ts))
  if (!!group.info?.lock !== !!cur.info?.lock) sys.push(sysMsg({ k: 'lock', by: from, on: !!group.info?.lock }, ts))
  return sys
}

export const updateGroup = (id: string, patch: GroupPatch) => applyGroupChange(id, patch)

async function applyGroupChange(id: string, patch: GroupPatch, departed?: string) {
  const added = await serial(async () => {
    const c = state.chats[id]
    if (departed && !c?.group?.gone?.includes(departed)) return []
    // A bot goes quiet if someone outside its allowlist joins. It can still remove
    // them, without accepting the chat or sharing its profile with them.
    const removal = bot?.reach && patch.remove?.length && !patch.add?.length && !patch.name && !patch.avatar && !patch.promote && !patch.demote && !patch.transfer
    if (c?.recovering) throw new GroupError(tr('Wait for this group to finish updating'))
    if (!c?.group || (c.request && !removal)) throw new GroupError(tr('Join this group before changing it'))
    const { group, name, avatar, notice } = await signGroup(acct!, id, c, patch)
    await queueNotice(notice, [...group.members, ...c.group.members])
    noteLock(c.group, group, Date.now())
    const sys = groupEvents(c, group, name, state.me!.id, Date.now(), avatar)
    if (c.group.members.length > PAIRWISE_LIMIT) await dropGroupKeys(id, inboxPage?.records)
    setChat(id, (chat) => ({ ...chat, name, avatar, group, awaiting: awaitingUpgrade(group, chat), messages: [...chat.messages, ...sys] }))
    await saveChats()
    return group.members.filter((m) => !c.group!.members.includes(m))
  })
  await groupOutbox.flush()
  if (added.length) shareWithGroup(id)
  const threads = Object.values(state.chats[id]?.threads ?? {}).filter((t) => t.v)
  for (const m of added) for (const t of threads) deliverTo(id, m, { t: 'thread', id: t.id, name: t.name, v: t.v, by: '' }).catch(() => {})
}

// ---------- group invite links ----------
export const groupLink = (chat: string, l: GroupLink) => joinUrl(SERVER.origin, state.me!.id, chat, l, state.chats[chat]?.name ?? '')
export function addGroupLink(chat: string, o: { exp?: number; max?: number; ask?: boolean }) {
  const l: GroupLink = { k: b64url(crypto.getRandomValues(new Uint8Array(16))), at: Date.now(), used: [], ...o }
  if ((state.chats[chat]?.links ?? []).filter((x) => linkWorks(x, Date.now())).length < MAX_LINKS) setLinks(chat, (ls) => [...ls, l])
  return l
}
export const stopGroupLink = (chat: string, k: string) => setLinks(chat, (ls) => ls.map((l) => (l.k === k ? { ...l, off: true } : l)))
function setLinks(chat: string, fn: (ls: GroupLink[]) => GroupLink[], done?: string) {
  setChat(chat, (c) => ({ ...c, links: tidy(fn(c.links ?? [])), asks: c.asks?.filter((a) => a.id !== done) }))
  saveChatsSoon()
  mirror({ t: 'links', chat, links: state.chats[chat].links!, done })
}
/** People waiting for our approval who still aren't in. */
export const waitingToJoin = (c: Chat) => (c.asks ?? []).filter((a) => !isGroupMember(c.id, a.id) && !isBlocked(a.id))

/** Someone opened one of our links. A link we don't know gets no answer, so there's nothing to probe for. */
function onJoin(from: string, p: Extract<Payload, { t: 'join' }>, ts: number) {
  const c = Object.values(state.chats).find((c) => c.group && c.id.endsWith(`:${p.r}`) && c.links?.some((l) => l.k === p.k))
  const l = c?.links?.find((l) => l.k === p.k)
  if (!c?.group || !l || from === acct!.id) return
  const answer = (s: 'wait' | 'no') => void deliver(from, { t: 'joined', r: p.r, s }).catch(() => {})
  const inside = isGroupMember(c.id, from)
  if (!inside && (!linkWorks(l, ts, from) || c.group.left || c.request || !manages(c.group, acct!.id) || (c.group.members.length >= MAX_GROUP && !c.group.members.includes(from)))) return answer('no')
  // Whoever an admin removed doesn't walk back in through the same link.
  const last = c.messages.findLast((m) => (m.sys?.k === 'add' || m.sys?.k === 'remove') && m.sys.who?.includes(from))
  if (!inside && (l.ask || last?.sys?.k === 'remove')) {
    if (!c.asks?.some((a) => a.id === from)) {
      if (waitingToJoin(c).length >= MAX_ASKS) return answer('no')
      setChat(c.id, (c) => ({ ...c, markedUnread: state.active === c.id ? c.markedUnread : true, asks: [...waitingToJoin(c), { id: from, k: l.k, ts }] }))
      if (!state.people[from]?.username) void resolveName(from)
      if (alertMode(c) === 'all') notify(c.id, tr('{name} asks to join', { name: personName(from) }))
    }
    return answer('wait')
  }
  setChat(c.id, (c) => ({ ...c, links: c.links!.map((x) => (x === l ? withUse(x, from) : x)) }))
  // Every device of ours that's online gets this. They take turns, so only one of them signs.
  admit(c.id, from, otherDevices().filter((d) => d < acct!.device).length * 5000)
}
const withUse = (l: GroupLink, who: string) => (l.used.includes(who) ? l : { ...l, used: [...l.used, who] })

let admitting: Promise<unknown> = Promise.resolve()
function admit(chat: string, who: string, delay = 0) {
  admitting = admitting.then(async () => {
    if (delay) await new Promise((done) => setTimeout(done, delay))
    await waitFor(() => !state.sync) // the group may have changed meanwhile
    const c = state.chats[chat]
    const g = c?.group
    if (!g || g.left) return
    if (isGroupMember(chat, who)) {
      // Already in, but they don't seem to know: the last update may be ours to repeat.
      if (g.by === acct!.id) await deliver(who, { ...signedSnapshot(chat, c.name!, c.avatar, g), gh: g.hash })
      return
    }
    if (g.gone?.includes(who)) await applyGroupChange(chat, { remove: [who] }, who) // they left, and that isn't signed yet
    await updateGroup(chat, { add: [who] })
  }).catch((e) => console.warn("couldn't let someone into the group", e))
  return admitting
}
/** Let someone who's waiting in, or turn them away. */
export async function answerAsk(chat: string, who: string, yes: boolean) {
  const a = state.chats[chat]?.asks?.find((a) => a.id === who)
  if (!a) return
  setLinks(chat, (ls) => (yes ? ls.map((l) => (l.k === a.k ? withUse(l, who) : l)) : ls), who)
  if (yes) return admit(chat, who)
  await deliver(who, { t: 'joined', r: chat.slice(-22), s: 'no' }).catch(() => {})
}

/** Show what a group link leads to, or the group itself if we're in it. */
export async function openJoinLink(j: JoinLink) {
  const c = Object.values(state.chats).find((c) => c.group && !c.group.left && c.id.endsWith(`:${j.r}`))
  if (c || j.by === state.me?.id) return c ? openChat(c.id) : toast(tr("You're no longer a member of this group."))
  try {
    await findPeer(j.by)
    set({ joining: j })
  } catch {
    toast(tr("That invite link doesn't match any account"))
  }
}
export const closeJoinLink = () => set({ joining: undefined })
function setJoins(joins: Join[], tell = false) {
  set({ joins })
  void kv('joins', joins).catch(() => {})
  if (tell) mirror({ t: 'joins', joins })
}
/** Asked from this device just now: open the group when it comes. */
let askedHere = ''
export async function joinGroup(j: JoinLink) {
  if (isBlocked(j.by)) return toast(tr('You blocked {title}.', { title: personName(j.by) }))
  askedHere = j.r
  // Remembered first (our other devices too), so the group is expected when it arrives.
  const before = state.joins
  setJoins([...before.filter((x) => x.r !== j.r), { ...j, at: Date.now() }].slice(-50), true)
  try {
    await shareProfile(j.by)
    await deliver(j.by, { t: 'join', r: j.r, k: j.k })
  } catch (e) {
    setJoins(state.joins.filter((x) => x.r !== j.r), true)
    throw e
  }
}
export const cancelJoin = (r: string) => setJoins(state.joins.filter((x) => x.r !== r), true)
/** The group a link promised: from the admin we asked, and that very group. */
function joined(from: string, id: string) {
  const j = state.joins.find((j) => j.by === from && id.endsWith(`:${j.r}`))
  if (!j) return false
  setJoins(state.joins.filter((x) => x !== j))
  if (askedHere === j.r && Date.now() - j.at < 15_000) setTimeout(() => state.chats[id] && openChat(id), 0) // still looking at it
  return true
}

/** Leaving is its own message; the owner then signs a new member list without us. */
export async function leaveGroup(id: string) {
  const left = await serial(async () => {
    const c = state.chats[id]
    const me = state.me!.id
    if (!c?.group || c.group.left) return true
    if (needsTransfer(c.group, me)) {
      toast(tr('Transfer ownership to another member before leaving'))
      return false
    }
    await queueNotice({ t: 'leave', g: id, gv: c.group.v }, others(c))
    await leftHere(id, c.group.v, Date.now())
    await saveChats()
    return true
  })
  void groupOutbox.flush()
  return left
}

async function leftHere(id: string, v: number | undefined, ts: number) {
  const g = state.chats[id]?.group
  const me = state.me!.id
  if (!g || g.departed || !currentLeave(g, me, v)) return
  await dropGroupKeys(id, inboxPage?.records)
  setChat(id, (c) => ({ ...c, group: { ...c.group!, left: true, departed: true, gone: [...(c.group!.gone ?? []), me] }, messages: [...c.messages, sysMsg({ k: 'leave', by: me }, ts)] }))
  await releaseBroadcasts()
}

function onLeave(from: string, id: string, ts: number, v?: number) {
  const c = state.chats[id]
  if (!c?.group || !currentLeave(c.group, from, v)) return
  setChat(id, (c) => ({ ...c, group: { ...c.group!, gone: [...(c.group!.gone ?? []), from] }, messages: [...c.messages, sysMsg({ k: 'leave', by: from }, ts)] }))
  if (c.group.owner === state.me?.id && !c.group.left && !c.request) queueMicrotask(() => void applyGroupChange(id, { remove: [from] }, from).catch(() => {}))
}

async function onGroup(from: string, p: GroupPacket, ts: number) {
  const id = p.g
  const me = state.me!.id
  const signed = await readGroup(from, p)
  if (!signed) return
  const { group, name, avatar } = signed
  const { members } = group
  const c = state.chats[id]
  const cur = c?.group
  if (!cur) {
    const deleted = await inboundRecord<DeletedGroup>('left:' + id)
    if (deleted) {
      if (group.v! <= deleted.v) return
      if (!members.includes(me)) {
        await inboundRecord<DeletedGroup>('left:' + id, { v: group.v!, awaitingRemoval: false })
        return
      }
      if (deleted.awaitingRemoval) return
    }
    if (!members.includes(me)) return
    if (from === me) return setChat(id, () => ({ id, messages: [sysMsg({ k: 'create', by: me, name }, ts)], unread: 0, group, awaiting: awaitingUpgrade(group), name, avatar }))
    const request = !joined(from, id) && (!!deleted || !isTrusted(from))
    if (request && requestFull(id)) return
    group.invitedBy = from
    setChat(id, () => ({ id, messages: [sysMsg({ k: 'add', by: from, who: [me] }, ts)], unread: 1, group, awaiting: awaitingUpgrade(group), name, avatar, request: request || undefined }))
    members.forEach((m) => m !== me && !state.people[m] && resolveName(m))
    if (!request) shareWithGroup(id)
    return
  }
  if (c.recovering && (!group.grant || group.v! < cur.v!)) return
  const order = compareGroup(cur, group)
  if (order === 'older') return
  if (order === 'conflict' || order === 'replace-conflict') {
    forked(id, ts)
    if (order === 'conflict') return
    group.forkedAt = group.v
  }
  if (cur.members.length > PAIRWISE_LIMIT) await dropGroupKeys(id, inboxPage?.records)
  const added = members.filter((m) => !cur.members.includes(m))
  // An explicit removal followed by an invitation restores participation. If we chose to
  // leave, stay out through intervening snapshots and ask before rejoining.
  const rejoin = added.includes(me)
  const asked = rejoin && joined(from, id)
  group.departed = !c.recovering && !rejoin && (cur.departed || (!!cur.left && cur.members.includes(me)))
  group.left = !members.includes(me) || group.departed
  group.invitedBy = rejoin ? from : cur.invitedBy
  carryMembership(cur, group)
  noteLock(cur, group, ts)
  const sys = c.recovering ? [sysMsg({ k: 'upgrade', by: from }, ts)] : groupEvents(c, group, name, from, ts, avatar)
  setChat(id, (chat) => ({
    ...chat, name, avatar, group, recovering: undefined, awaiting: awaitingUpgrade(group, chat),
    request: asked ? undefined : (rejoin && cur.departed) || chat.request,
    messages: requestFull(id) ? chat.messages : [...chat.messages, ...sys],
  }))
  added.forEach((m) => m !== me && !state.people[m] && resolveName(m))
  if (c.recovering) {
    clearTimeout(recovering.get(id)?.timer)
    recovering.delete(id)
  }
  if (c.recovering && !group.left && !state.chats[id].request) {
    // A departure can reach the old device after the handoff it could not
    // open. The newly recovered owner can now sign out that participant.
    if (group.owner === me) for (const peer of group.gone ?? []) {
      queueMicrotask(() => void applyGroupChange(id, { remove: [peer] }, peer).catch(() => {}))
    }
    // Previous peers may be holding messages for us. No previous history is requested.
    for (const peer of others(state.chats[id])) sendReady(id, peer)
  }
  if (rejoin) shareWithGroup(id)
  else if (added.length && !state.chats[id]?.request && !group.left) added.forEach((m) => m !== me && void shareProfile(m).catch(() => {}))
}

// A reply can race the signed roster, including while upgrading. Only retain
// pairwise-authenticated traffic from a known participant. Revalidate membership
// and the exact signed roster before displaying anything or issuing a receipt.
type WaitingBroadcast = {
  m: Arrival; from: string; dev: number
  g: string; gv: number; gh: string; payload: Payload
}
const waitingKey = 'waiting-broadcasts'
// Reads in the same page see queued changes, even before its transaction commits.
async function inboundRecord<T>(key: string, value?: T | null): Promise<T | undefined> {
  const records = inboxPage?.records
  if (!records) return kv<T>(key, value)
  if (value !== undefined) {
    records.set(key, value)
    return
  }
  if (records.has(key)) return (records.get(key) ?? undefined) as T | undefined
  return kv<T>(key)
}
async function deferBroadcast(entry: WaitingBroadcast) {
  const waiting = (await inboundRecord<WaitingBroadcast[]>(waitingKey)) ?? []
  const next = [...waiting.filter((w) => w.m.id !== entry.m.id), entry].slice(-32)
  // One global budget across all groups, including when a sender invents versions.
  const sizes = next.map((w) => te.encode(JSON.stringify(w.payload)).length)
  let bytes = sizes.reduce((a, b) => a + b, 0)
  while (bytes > 512_000) {
    next.shift()
    bytes -= sizes.shift()!
  }
  await inboundRecord(waitingKey, next)
}

// Called inside the receive queue, or while booting before it starts.
async function releaseBroadcasts() {
  const waiting = await inboundRecord<WaitingBroadcast[]>(waitingKey)
  if (!waiting?.length) return
  const keep: WaitingBroadcast[] = []
  for (const w of waiting) {
    const c = state.chats[w.g]
    const g = c?.group
    if (!g || c.request || isBlocked(w.from) || state.people[w.from]?.gone?.includes(w.dev)) continue
    if (!isGroupMember(w.g, w.from) && !c.recovering?.includes(w.from)) continue
    if (c.recovering || w.gv > (g.v ?? 0)) {
      if (Date.now() - w.m.ts < 86400_000) keep.push(w)
      continue
    }
    if (w.gv !== g.v || w.gh !== g.hash || w.payload?.g !== w.g) continue
    try {
      await handlePayload(w.m, w.from, w.dev, w.payload)
    } catch (e) {
      if (e instanceof StorageError) throw e
      // A malformed or replayed ciphertext must not hold up the signed change.
    }
  }
  if (keep.length !== waiting.length) await inboundRecord(waitingKey, keep.length ? keep : null)
}

/** Two signed snapshots disagree at the same version. Warn once, including on concurrent edits. */
function forked(id: string, ts: number) {
  const c = state.chats[id]
  if (!c?.group || c.group.forkedAt === c.group.v) return
  setChat(id, (c) => ({ ...c, group: { ...c.group!, forkedAt: c.group!.v }, messages: [...c.messages, sysMsg({ k: 'fork', by: c.group!.owner }, ts)] }))
}

// ---------- receiving ----------
const rank: Record<Status, number> = { failed: 0, sending: 1, sent: 2, delivered: 3, read: 4 }
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
const num = (v: unknown, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(Number(v) || lo)))
const imgUrl = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max && /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(v) ? v : undefined)
const KINDS: Kind[] = ['photo', 'video', 'audio', 'voice', 'file', 'sticker', 'videonote']

// Message requests come from people you haven't accepted: keep a readable preview of what they send,
// not all of it, so a stranger can't fill this device's storage.
const REQ_MSGS = 20
const REQ_TEXT = 2000
const REQ_CHATS = 50
/** Is request chat `id` (or, if it doesn't exist yet, the pile of requests) already full? */
function requestFull(id: string) {
  const c = state.chats[id]
  if (c) return !!c.request && c.messages.length >= REQ_MSGS
  return Object.values(state.chats).filter((x) => x.request).length >= REQ_CHATS
}

/** Validate an attachment pointer from a peer. */
function readAtt(a: any): Att | undefined {
  if (!a || typeof a.id !== 'string' || !/^[0-9a-f]{32}$/.test(a.id) || typeof a.key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(a.key)) return
  return {
    // Local cache key includes the key, so a forged pointer to a known blob id can't reuse our plaintext.
    lid: `${a.id}.${a.key.slice(0, 10).replace(/[+/]/g, '_')}`,
    id: a.id,
    key: a.key,
    kind: KINDS.includes(a.kind) ? a.kind : 'file',
    size: num(a.size, 0, MAX_FILE),
    mime: str(a.mime, 100),
    name: str(a.name, 255).replace(/[\\/\0]/g, '_') || 'file',
    w: a.w ? num(a.w, 1, 16384) : undefined,
    h: a.h ? num(a.h, 1, 16384) : undefined,
    dur: Number.isFinite(+a.dur) ? Math.min(Math.max(0, +a.dur), 86400) : undefined,
    thumb: imgUrl(a.thumb, 80_000),
    wave: Array.isArray(a.wave) ? a.wave.slice(0, 100).map((v: unknown) => num(v, 0, 31)) : undefined,
    // Big files come in 4 MB encrypted chunks (the only chunk size there is).
    ch: a.ch === 4 * 1024 * 1024 ? a.ch : undefined,
  }
}

const ALBUM = /^[0-9a-f-]{36}$/
/** The album and sticker pack of a message from a peer (or another of our devices), checked. */
function readParts(p: any, msg: Msg) {
  if (inAlbum(msg.att) && ALBUM.test(p.alb?.id)) msg.alb = { id: p.alb.id, i: num(p.alb.i, 0, MAX_ALBUM - 1) }
  if (!p.pack || typeof p.pack !== 'object' || !Array.isArray(p.pack.s) || bot?.message) return
  const s = (p.pack.s as unknown[]).slice(0, MAX_PACK).map(readAtt).filter((a) => a && a.size <= MAX_STICKER && /^image\//.test(a.mime)).map((a): Att => ({ ...a!, kind: 'sticker', name: 'sticker', thumb: undefined }))
  if (s.length) (msg.pack = { name: str(p.pack.name, 40).trim() || tr('Stickers'), s }), (msg.text = '')
}
// Photos can be saved as stickers whole, so this is above what a made one can be.
const MAX_STICKER = 15_000_000

// ---------- bots: what a peer may send, checked and capped like everything else ----------
const COLOR = /^#[0-9a-fA-F]{6}$/
const CMD = /^[a-z0-9_-]{1,32}$/
const isUrl = (u: string) => /^https?:\/\/[^\s]+$/.test(u)
const choice = (x: any, max = 100) => ({ l: str(x?.l, max).trim(), v: str(x?.v, max) })
function readKb(v: unknown): Row[] | undefined {
  if (!Array.isArray(v)) return
  const rows: Row[] = []
  for (const r of v.slice(0, 10)) {
    if (Array.isArray(r)) {
      const bs: Btn[] = []
      for (const b of r.slice(0, 8)) {
        const l = str(b?.l, 64).trim()
        const d = str(b?.d, 256)
        const u = str(b?.u, 2048)
        if (!l || (!d && !isUrl(u))) continue
        bs.push({ l, ...(d ? { d } : { u }), ...(['primary', 'danger', 'success'].includes(b.s) ? { s: b.s } : {}) })
      }
      if (bs.length) rows.push(bs)
    } else if (r && typeof r === 'object' && typeof (r as Sel).sel === 'string') {
      const s = r as Sel
      const o = Array.isArray(s.o) ? s.o.slice(0, 25).map((x) => ({ ...choice(x), ...(x?.d ? { d: str(x.d, 100) } : {}), ...(x?.on ? { on: true } : {}) })).filter((x) => x.l && x.v) : []
      if (!o.length || !s.sel) continue
      const max = num(s.max ?? 1, 1, o.length)
      rows.push({ sel: str(s.sel, 100), ph: str(s.ph, 150) || undefined, o, min: num(s.min ?? 1, 0, max), max })
    }
  }
  return rows.length ? rows : undefined
}
function readCard(v: any): Card | undefined {
  if (!v || typeof v !== 'object') return
  const c: Card = { title: str(v.title, 256) || undefined, color: COLOR.test(v.color) ? v.color : undefined, footer: str(v.footer, 256) || undefined }
  return c.title || c.color || c.footer ? c : undefined
}
function readBot(v: any): BotInfo | undefined {
  if (!v || typeof v !== 'object') return
  const cmds = Array.isArray(v.cmds)
    ? v.cmds
        .slice(0, 100)
        .filter((c: any) => CMD.test(c?.n))
        .map((c: any): BotCmd => {
          const o = Array.isArray(c.o)
            ? c.o
                .slice(0, 25)
                .filter((x: any) => CMD.test(x?.n))
                .map((x: any) => ({ n: x.n, d: str(x.d, 100), ...(x.req ? { req: true } : {}), ...(x.auto ? { auto: true } : {}), ...(Array.isArray(x.ch) ? { ch: x.ch.slice(0, 25).map((y: any) => choice(y)).filter((y: any) => y.l && y.v) } : {}) }))
            : []
          return { n: c.n, d: str(c.d, 100), ...(o.length ? { o } : {}) }
        })
    : []
  return { about: str(v.about, 512) || undefined, cmds: cmds.length ? cmds : undefined }
}
function readForm(v: any): Form | undefined {
  if (!v || typeof v !== 'object' || !str(v.id, 100) || !Array.isArray(v.f)) return
  const f = v.f
    .slice(0, 5)
    .map((x: any) => ({ id: str(x?.id, 100), l: str(x?.l, 45).trim(), ph: str(x?.ph, 100) || undefined, long: !!x?.long || undefined, secret: !!x?.secret || undefined, req: !!x?.req || undefined, min: x?.min ? num(x.min, 0, 4000) : undefined, max: x?.max ? num(x.max, 1, 4000) : undefined }))
    .filter((x: any) => x.id && x.l)
  return f.length ? { id: str(v.id, 100), title: str(v.title, 45) || 'Form', f } : undefined
}
/** The bot parts of a text payload, checked. */
function readBotParts(p: any): Partial<Msg> {
  const out: Partial<Msg> = {}
  if (p.md) out.md = true
  if (p.live) out.live = true
  if (p.quiet) out.quiet = true
  const kb = readKb(p.kb)
  if (kb) out.kb = kb
  const card = readCard(p.card)
  if (card) out.card = card
  return out
}

/** The bot daemon (bot/) listens here; the app doesn't. */
export type Tap = { chat: string; from: string; msg: string; data: string; q: string; values?: string[]; fields?: Record<string, string> }
export type BotHooks = {
  message?(chat: string, m: Msg, from: string): void
  edited?(chat: string, m: Msg, from: string): void
  deleted?(chat: string, id: string, from: string): void
  reaction?(chat: string, id: string, from: string, emoji: string | null): void
  /** Someone read these messages of ours (only when their read receipts are on). */
  read?(chat: string, ids: string[], from: string): void
  button?(e: Tap): void
  autocomplete?(e: { chat: string; from: string; q: string; cmd: string; opt: string; val: string; args: string }): void
  group?(chat: string): void
  thread?(chat: string, t: Thread, from: string, created: boolean): void
  /** Whether anything may be sent to this person (checked before every send to someone else). */
  reach?(peer: string): boolean
}
let bot: BotHooks | null = null
export const setBotHooks = (h: BotHooks) => void (bot = h)
// ---------- threads ----------
/** Thread ids are message-style: the starter's id prefix, then a uuid (so nobody can start one as someone else). */
const THREAD_RE = /^[A-Za-z0-9_-]{16}\.[0-9a-f-]{36}$/
/** The thread a message says it's in. One we haven't heard of yet (we joined later) gets a placeholder. */
function threadOf(chat: string, th: unknown): string | undefined {
  if (typeof th !== 'string' || !THREAD_RE.test(th)) return
  // Placeholder until its name arrives (the owner sends existing threads to new members; see updateGroup).
  if (!state.chats[chat]?.threads?.[th]) setChat(chat, (c) => ({ ...c, threads: { ...c.threads, [th]: { id: th, name: 'Thread', by: '', ts: Date.now(), v: 0 } } }))
  return th
}
function onThread(chat: string, from: string, p: Extract<Payload, { t: 'thread' }>, ts: number) {
  const c = state.chats[chat]
  const id = str(p.id, 64)
  if (!c || !THREAD_RE.test(id)) return
  const cur = c.threads?.[id]
  const fresh = !cur || !cur.v
  // An admin catching us up on a thread from before we joined. The starter can't be
  // verified from this snapshot, so the thread isn't credited to anyone.
  const sync = fresh && typeof p.by === 'string' && manages(c.group, from)
  const prefixOf = (who: string) => id.startsWith(`${who.slice(0, 16)}.`)
  // Started by whoever's id it carries; renamed by them (for a thread we were caught up on: whoever's id
  // prefix it has) or a group admin.
  if (fresh && !sync && !canPost(c.group, from)) return
  if (fresh ? !sync && !prefixOf(from) : !manages(c.group, from) && (cur.by ? from !== cur.by : !prefixOf(from))) return
  const v = num(p.v, 1, 1e15)
  if (cur && v <= cur.v) return
  const root = typeof p.root === 'string' && c.messages.some((x) => x.id === p.root) ? p.root : cur?.root
  const t: Thread = { id, name: str(p.name, 100).trim() || 'Thread', root, by: fresh ? (sync ? '' : from) : cur.by, ts: cur?.ts ?? ts, v }
  // A thread we're only being caught up on is in the Threads list, not announced in the chat as new.
  setChat(chat, (c) => ({ ...c, threads: { ...c.threads, [id]: t }, messages: fresh && !root && !sync ? [...c.messages, sysMsg({ k: 'thread', by: from, name: t.name, th: id }, ts)] : c.messages }))
  if (from !== state.me?.id) bot?.thread?.(chat, t, from, fresh)
}
/** Start a thread, from a message or on its own. Resolves with its id. */
export async function createThread(chat: string, name: string, root?: string) {
  const p = { t: 'thread' as const, id: msgId(), name: name.trim().slice(0, 100) || 'Thread', root, v: Date.now() }
  onThread(chat, state.me!.id, p, p.v)
  await saveChats()
  mirror({ t: 'sent', chat, p })
  await deliverChat(chat, p)
  return p.id
}
export async function renameThread(chat: string, id: string, name: string) {
  const t = state.chats[chat]?.threads?.[id]
  if (!t) return
  const p = { t: 'thread' as const, id, name: name.trim().slice(0, 100) || t.name, root: t.root, v: Math.max(Date.now(), t.v + 1) }
  onThread(chat, state.me!.id, p, Date.now())
  saveChatsSoon()
  mirror({ t: 'sent', chat, p })
  await deliverChat(chat, p)
}
export const openThread = (id: string | null) => set({ thread: id })

/** Forms we asked someone to fill in, so only those can come back (key: who:form id). */
const forms = new Map<string, { msg: string; until: number; form: Form }>()

/** A tap on one of our messages. Only on buttons we really sent, or forms we asked for: nobody can invent callback data. */
function onTap(chat: string, from: string, p: Extract<Payload, { t: 'btn' }>) {
  const m = state.chats[chat]?.messages.find((x) => x.id === p.id && x.mine)
  const d = str(p.d, 256)
  const q = str(p.q, 64)
  if (!m || !d || !q || (m.only && m.only !== from)) return
  const rows = m.kb ?? []
  const sel = rows.find((r): r is Sel => !Array.isArray(r) && r.sel === d)
  const form = forms.get(`${from}:${d}`)
  const e: Tap = { chat, from, msg: m.id, data: d, q }
  if (sel) {
    const v = Array.isArray(p.v) ? [...new Set(p.v.map((x) => str(x, 100)))].filter((x) => sel.o.some((o) => o.v === x)) : []
    if (v.length < (sel.min ?? 1) || v.length > (sel.max ?? 1)) return
    e.values = v
  } else if (form && form.msg === m.id && form.until > Date.now()) {
    // Exactly the fields we asked for, within their rules (a modified client can send anything), and only once.
    if (!p.f || typeof p.f !== 'object') return
    const got = p.f as Record<string, unknown>
    if (Object.keys(got).some((k) => !form.form.f.some((f) => f.id === k))) return
    const fields: Record<string, string> = {}
    for (const f of form.form.f) {
      const v = typeof got[f.id] === 'string' ? (got[f.id] as string) : ''
      const n = v.trim().length
      if ((f.req && !n) || (n && f.min && v.length < f.min) || v.length > (f.max ?? 4000)) return
      fields[f.id] = v
    }
    forms.delete(`${from}:${d}`)
    e.fields = fields
  } else if (!rows.some((r) => Array.isArray(r) && r.some((b) => b.d === d))) return
  bot?.button?.(e)
}

/** Taps waiting for the bot's answer (key: bot:query id). Answers nobody asked for are ignored. */
const tapWaits = new Map<string, { chat: string; msg: string; done: () => void }>()
function onTapAnswer(chat: string, from: string, p: Extract<Payload, { t: 'btnack' }>) {
  const w = tapWaits.get(`${from}:${p.q}`)
  if (!w || w.chat !== chat) return
  const form = readForm(p.form)
  const text = str(p.text, 2000).trim()
  if (form) set({ form: { chat, msg: w.msg, bot: from, form } })
  else if (text && p.alert) set({ alert: { text, at: Date.now(), from } })
  else if (text) toast(text)
  w.done()
}
/** Tap a bot's button or choose from its dropdown (`v`), or send a filled-in form (`f`). Resolves when the bot answers (or after 15 s). */
export function tap(chat: string, msg: string, botId: string, d: string, extra: { v?: string[]; f?: Record<string, string> } = {}) {
  const q = crypto.randomUUID()
  const key = `${botId}:${q}`
  return new Promise<void>((res) => {
    const done = () => (tapWaits.delete(key), res())
    tapWaits.set(key, { chat, msg, done })
    setTimeout(done, 15_000)
    deliverTo(chat, botId, { t: 'btn', id: msg, d, q, ...extra }).catch(() => (toast(tr("Couldn't reach the bot. Check your connection.")), done()))
  })
}
export const closeForm = () => set({ form: null })
export const closeAlert = () => set({ alert: null })
/** Suggestions from a bot for a command option, as you type it (nothing after 3 s: none). */
const autoWaits = new Map<string, (o: { l: string; v: string }[]) => void>()
export function suggest(chat: string, botId: string, cmd: string, opt: string, val: string, args = val) {
  const q = crypto.randomUUID()
  const key = `${botId}:${q}`
  return new Promise<{ l: string; v: string }[]>((res) => {
    const done = (o: { l: string; v: string }[] = []) => (autoWaits.delete(key), res(o))
    autoWaits.set(key, done)
    setTimeout(done, 3000)
    deliverTo(chat, botId, { t: 'auto', q, cmd, opt, val, args }).catch(() => done())
  })
}
/** Bots: answer a tap with a note, an alert, or a form to fill in (on message `msg`). */
export function answerTap(chat: string, to: string, q: string, a: { text?: string; alert?: boolean; form?: Form; msg?: string }) {
  const form = a.form && readForm(a.form)
  if (form && a.msg) forms.set(`${to}:${form.id}`, { msg: a.msg, until: Date.now() + 15 * 60_000, form })
  return deliverTo(chat, to, { t: 'btnack', q, text: a.text, alert: a.alert ? 1 : undefined, form })
}
/** Bots: answer an autocomplete request. */
export const answerSuggest = (chat: string, to: string, q: string, o: { l: string; v: string }[]) => deliverTo(chat, to, { t: 'autoans', q, o: o.slice(0, 25) })

export const attLabel = (a: Att) => ({ photo: tr('📷 Photo'), video: tr('🎬 Video'), voice: tr('🎤 Voice message'), audio: `🎵 ${a.name}`, file: `📎 ${a.name}`, sticker: tr('✨ Sticker'), videonote: tr('📹 Video message') })[a.kind]

/** A message in a few words, for notifications and pins. */
const msgLabel = (m: Msg) => (m.pack ? `✨ ${m.pack.name}` : m.poll ? `📊 ${m.poll.q}` : m.text || (m.once ? tr('📷 View-once photo') : m.att ? attLabel(m.att) : ''))

let warnedFull = 0
function storageFull() {
  if (Date.now() - warnedFull < 600_000) return
  warnedFull = Date.now()
  toast(tr('This device is out of storage. New messages are waiting on the server until you free up space.'))
}
const lastReset = new Map<string, number>()
// A failed checkpoint must hold the crypto queue. Subsequent sends cannot
// persist a ratchet that has already passed an unsaved message. A restart
// meanwhile re-opens the entire unacknowledged page with the previous keys.
let resumeSave: (() => void) | undefined
export const retrySync = () => resumeSave?.()
async function withStorageRetry(work: () => Promise<void>) {
  while (!unlinkedNow) {
    try {
      return await work()
    } catch (e) {
      if (!(e instanceof StorageError)) throw e
      set({ sync: { saved: 0, total: 0, ...state.sync, paused: true } })
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10_000)
        resumeSave = () => { clearTimeout(timer); resolve() }
      })
      resumeSave = undefined
    }
  }
}

function ackPage(sock: WebSocket, ids: number[]) {
  if (ws !== sock || sock.readyState !== WebSocket.OPEN || !ids.length || unlinkedNow) return
  void rpc({ t: 'ack_batch', ids }).catch(() => {
    // A transient rate limit must not leave the relay waiting for credit.
    if (ws === sock && state.conn === 'online') setTimeout(() => ackPage(sock, ids), 2000)
  })
}

function receivePage(sock: WebSocket, items: Envelope[], session?: Replay, done = false) {
  return serial(async () => {
    if (ws !== sock || unlinkedNow) return
    const page: InboxPage = { records: new Map(), receipts: [], reads: new Map(), people: false }
    if (session && !state.sync && items.length) set({ sync: { total: session.total, saved: session.saved } })
    inboxPage = page
    try {
      const outer = openWrappers(items)
      for (const [i, m] of items.entries()) {
        const sealed = m.sealed ? await outer(i) : undefined
        if (unlinkedNow) return
        if (sealed !== null) await receiveOne(m, !!session, sealed)
      }
    } finally {
      inboxPage = undefined
    }
    for (const { peer, packet } of page.receipts) receipts.add(peer, packet)
    for (const [chat, at] of page.reads) pendingReads.set(chat, Math.max(at, pendingReads.get(chat) ?? 0))
    // A restart can happen between saving a page and sending the combined
    // receipts. Keep their ids with the page until the catch-up has drained.
    if (session && (page.receipts.length || page.reads.size)) {
      page.records.set(pendingReceiptKey, { replies: receipts.snapshot(), reads: [...pendingReads] } satisfies PendingReceipts)
      receiptsSaved = true
    }
    if (items.length) await withStorageRetry(() => saveChats(page))
    if (unlinkedNow) return
    // A committed page is safe to acknowledge. Live frames are always outside
    // the snapshot, even if they arrived while the last page was being saved.
    if (ws === sock) {
      if (session?.batch) ackPage(sock, items.map((m) => m.id))
      else {
        for (const m of items) unacked.add(m.id)
        void flushAcks()
      }
    }
    if (session) session.saved += items.length
    if (ws === sock && state.conn === 'online' && session) {
      set({ sync: done ? undefined : { total: session.total, saved: session.saved } })
    } else set(state.sync?.paused ? { sync: undefined } : {})
    if (!state.sync && mediaQueue.length) drainMedia()
    void flushReceipts()
  })
}

async function receiveOne(m: Envelope, replay: boolean, sealed?: Outer) {
  let decoded: Payload
  let from = m.from ?? ''
  let dev = m.dev ?? 1
  // Don't establish a session for a blocked sender.
  if (!m.sealed && isBlocked(from)) return
  try {
    if (sealed) {
      // Sealed: the server doesn't know the sender; the certificate inside tells us, and the
      // inner Signal message must still decrypt under that sender's identity.
      if (!pinnedTrust) throw new Error('no trust root')
      // Certificates are checked at server receipt time, so messages that waited offline still open.
      const { body, wrapped } = sealed
      if (wrapped && body[0] === SEALED_GROUP) {
        const group = acct!.unseal_group(body.subarray(1), unb64(pinnedTrust), m.ts)
        try {
          from = group.sender
          dev = group.device
          decoded = { t: 'sk', g: group.group, body: b64(group.ciphertext) }
        } finally {
          group.free()
        }
      } else {
        const out = acct!.unseal(body, unb64(pinnedTrust), m.ts)
        from = td.decode(out.subarray(0, 43))
        dev = out[43]
        decoded = JSON.parse(td.decode(unpad(out.subarray(44))))
      }
      if (state.people[from]?.gone?.includes(dev)) throw new Error('from an unlinked device')
    } else decoded = JSON.parse(td.decode(unpad(acct!.decrypt(from, dev, unb64(m.body)))))
  } catch (e) {
    // Already handled (its ack was lost): libsignal refuses the reused message key. Nothing to show.
    if (/old counter/.test(String(e))) return
    console.warn('decrypt failed', e)
    if (m.sealed || !ID_RE.test(from) || isBlocked(from) || from === acct!.id) return
    // No session (e.g. we restored on a new device): start a fresh one so their next message works.
    // At most once per sender per 10 minutes, so a server can't use us to burn people's prekeys.
    if (from !== acct!.id && !acct!.has_session(from, dev) && Date.now() - (lastReset.get(from) ?? 0) > 600_000) {
      lastReset.set(from, Date.now())
      queueMicrotask(() => deliver(from, { t: 'reset' }).catch(() => {}))
    }
    const unknown = !state.chats[from]
    if (!state.chats[from]?.messages.some((x) => x.id === `sys-${m.id}`))
      setChat(from, (c) => ({ ...c, request: unknown || c.request, messages: [...c.messages, { ...sysMsg({ k: 'decrypt', by: from }, m.ts), id: `sys-${m.id}` }] }))
    return
  }
  if (isBlocked(from) || !decoded || typeof decoded !== 'object' || Array.isArray(decoded) || typeof decoded.t !== 'string') return
  noteCapabilities(from, dev, decoded)
  // Strangers can't raise alarms; contacts and our own devices can. Not awaited: we're in the receive queue.
  if (decoded.kt && (from === acct!.id || isTrusted(from))) void directory.compare(from, decoded.kt).catch(() => {})
  const arrival = { id: m.id, ts: m.ts, replay }
  try {
    // From another of our own devices: only sync messages, never chat traffic.
    await withStorageRetry(() => from === acct!.id ? handleSync(arrival, dev, decoded) : handlePayload(arrival, from, dev, decoded))
  } catch (e) {
    // A malformed payload must not prevent the rest of the page from arriving.
    console.warn('dropping message that failed to process', e)
  }
}

/** A chat id we accept in sync messages: a person, a group, or Saved Messages. */
const okChat = (id: unknown): id is string => typeof id === 'string' && (ID_RE.test(id) || GID_RE.test(id) || id === SAVED)

/**
 * From another of our own devices: things we did there. Applied as our own actions, never as
 * someone else's message, and nothing is sent onward.
 */
async function handleSync(m: Arrival, dev: number, p: Payload) {
  const me = acct!.id
  // Only from devices currently on the account (a just-linked one may not be in our list yet).
  if (!ownDevices.includes(dev)) await refreshDevices()
  if (!ownDevices.includes(dev)) return
  if ((p.t === 'group-query' || p.t === 'group-proof') && GID_RE.test(p.g)) return groupSync(me, p, m.ts)
  if (p.t === 'sent' && okChat(p.chat) && p.p && typeof p.p === 'object') {
    const chat = p.chat
    const q = p.p
    if (q.t === 'text') {
      const id = str(q.id, 64)
      if (!id || state.chats[chat]?.messages.some((x) => x.id === id) || (isGroup(chat) && !state.chats[chat]?.group)) return
      const ttl = num(q.ttl, 0, 604800)
      const msg: Msg = { id, mine: true, text: str(q.text, 65536), ts: Math.min(Number(q.ts) || m.ts, m.ts), status: 'sent' }
      if (q.reply) msg.reply = str(q.reply, 64)
      if (q.fwd) msg.fwd = true
      if (ttl) (msg.ttl = ttl), (msg.exp = Date.now() + ttl * 1000)
      if (Array.isArray(q.men)) msg.men = q.men.filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, MAX_GROUP)
      const att = readAtt(q.att)
      if (att) msg.att = att
      const once = readAtt(q.once)
      if (once) (msg.once = once), (msg.text = '')
      readParts(q, msg)
      if (q.poll && typeof q.poll === 'object' && Array.isArray(q.poll.o)) msg.poll = { q: str(q.poll.q, 300), o: q.poll.o.map((x) => str(x, 100)).slice(0, 10), multi: !!q.poll.multi }
      if (q.link && typeof q.link === 'object' && /^https?:\/\//.test(str(q.link.url, 2048))) msg.link = { url: str(q.link.url, 2048), title: str(q.link.title, 200) || undefined, desc: str(q.link.desc, 300) || undefined, site: str(q.link.site, 80) || undefined, img: imgUrl(q.link.img, 120_000) }
      Object.assign(msg, readBotParts(q))
      if (typeof q.only === 'string' && ID_RE.test(q.only)) msg.only = q.only
      if (isGroup(chat) && Array.isArray(p.audience)) {
        msg.audience = [...new Set(p.audience.filter((x) => typeof x === 'string' && ID_RE.test(x)))].slice(0, MAX_GROUP)
        if (Number.isSafeInteger(p.groupVersion)) msg.groupVersion = p.groupVersion
        msg.relayed = true
        msg.pending = msg.audience
        msg.status = 'sending'
      }
      const th = threadOf(chat, q.th)
      if (th) msg.th = th
      setChat(chat, (c) => ({ ...c, request: undefined, archived: undefined, messages: [...c.messages, msg] }))
      if (att && att.size < 15_000_000) {
        prefetchMedia(att, chat, id)
      }
    } else if (q.t === 'react') {
      setChat(chat, (c) => ({ ...c, messages: c.messages.map((x) => (x.id === q.id ? { ...x, re: withReaction(x.re, 'me', q.emoji ? str(q.emoji, 16) : null) } : x)) }))
    } else if (q.t === 'edit') {
      setChat(chat, (c) => ({ ...c, messages: c.messages.map((x) => (x.id === q.id && x.mine ? { ...x, ...applyEdit(x, q) } : x)) }))
    } else if (q.t === 'delete') {
      const gone = state.chats[chat]?.messages.find((x) => x.id === q.id && x.mine)
      setChat(chat, (c) => ({ ...c, messages: c.messages.filter((x) => !(x.mine && x.id === q.id)) }))
      releaseAtt([gone])
    } else if (q.t === 'vote' && Array.isArray(q.c)) {
      setChat(chat, (c) => ({ ...c, messages: c.messages.map((x) => (x.id === q.id && x.poll ? { ...x, votes: withVote(x.votes, 'me', q.c.map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < x.poll!.o.length)) } : x)) }))
    } else if (q.t === 'timer') {
      const secs = TIMERS.includes(Number(q.s)) ? Number(q.s) : 0
      setChat(chat, (c) => ({ ...c, timer: secs || undefined, messages: [...c.messages, sysMsg({ k: 'timer', by: me, secs }, m.ts)] }))
    } else if (q.t === 'pin') {
      const target = state.chats[chat]?.messages.find((x) => x.id === q.id)
      if (target)
        setChat(chat, (c) => ({
          ...c,
          pins: q.on ? [...(c.pins ?? []).filter((x) => x !== q.id), q.id] : (c.pins ?? []).filter((x) => x !== q.id),
          messages: q.on ? [...c.messages, sysMsg({ k: 'pin', by: me, name: msgLabel(target).slice(0, 60) }, m.ts)] : c.messages,
        }))
    } else if (q.t === 'thread') {
      onThread(chat, me, q, m.ts)
    } else if (q.t === 'group' && GID_RE.test(chat)) {
      await onGroup(me, { ...q, g: chat }, m.ts)
      await releaseBroadcasts()
    } else if (q.t === 'leave') await leftHere(chat, q.gv, m.ts)
  } else if (p.t === 'progress' && okChat(p.chat) && Array.isArray(p.pending)) {
    updateMessage(p.chat, p.id, (m) => {
      if (!m.mine || !m.relayed || !m.audience) return m
      const pending = outstanding(m).filter((x) => p.pending.includes(x))
      return { ...m, pending: pending.length ? pending : undefined, status: pending.length ? 'failed' : 'sent' }
    })
  } else if ((p.t === 'need' || p.t === 'media') && typeof p.lid === 'string') {
    const ref: MediaRef = okChat(p.chat) && typeof p.id === 'string' ? { lid: p.lid, chat: p.chat, id: p.id } : { lid: p.lid }
    if (p.t === 'need') return answerNeed(ref) // not awaited: we're in the receive queue
    const att = mediaAt(ref)
    const up = readAtt(p.att)
    if (!att || !up) return
    repoint(att.lid, up)
    if (asked.has(att.lid)) prefetchMedia({ ...att, off: undefined, id: up.id, key: up.key, ch: up.ch }, ref.chat, ref.id)
  } else if (p.t === 'read' && okChat(p.chat) && state.chats[p.chat]) {
    const at = Number(p.at) || m.ts
    const now = Date.now()
    // A delayed read from another device only covers what was there at
    // that time. Keep more recent messages and mentions in the badge.
    setChat(p.chat, (c) => {
      let unread = 0, mentions = 0
      const messages = c.messages.map((x) => {
        if (x.mine || x.seen || x.sys) return x
        if (x.ts > at) {
          unread++
          if (x.mentionsMe) mentions++
          return x
        }
        return { ...x, seen: true, exp: x.ttl ? Math.min(now, at) + x.ttl * 1000 : undefined }
      })
      return { ...c, unread, mentions, markedUnread: false, messages }
    })
  } else if (p.t === 'acct') {
    if (p.profile && typeof p.profile === 'object' && Number(p.profile.v) > state.profile.v)
      set({ profile: { name: str(p.profile.name, 64), avatar: imgUrl(p.profile.avatar, 120_000), v: Number(p.profile.v), bot: readBot(p.profile.bot) } })
    if (Array.isArray(p.blocked)) set({ blocked: p.blocked.filter((x) => typeof x === 'string' && ID_RE.test(x)) })
    if (typeof p.ak === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(p.ak) && p.ak !== myAk) {
      // A newer key from another of our devices (say, one that just blocked someone). The main device
      // re-registers it, in case it put its own older key back on connecting. A key without a date
      // comes from an older app: taken as before, but not pushed.
      const at = Number(p.akAt)
      if (!p.akAt) myAk = p.ak
      else if (Number.isFinite(at) && at > akAt) {
        myAk = p.ak
        akAt = at
        if (acct!.is_main) rpc({ t: 'access', key: myAk }).catch(() => {})
      }
    }
    // Linked before wrap keys existed: this is where we get ours (it never changes afterwards).
    if (!myWk && isWk(p.wk)) myWk = p.wk
    await saveMeta()
  } else if (p.t === 'opened' && okChat(p.chat)) {
    const m = findMessage(p.chat, p.id)
    if (m?.once && !m.mine) releaseAtt([m]), patchMsg(p.chat, m.id, { once: true })
  } else if (p.t === 'links' && okChat(p.chat) && state.chats[p.chat]?.group) {
    setChat(p.chat, (c) => ({ ...c, links: mergeLinks(c.links, p.links), asks: c.asks?.filter((a) => a.id !== p.done) }))
  } else if (p.t === 'joins') {
    setJoins(readJoins(p.joins))
  } else if (p.t === 'folders') {
    const at = Number(p.at)
    if (at > ((await kv<Folders>('folders'))?.at ?? 0)) await keepFolders(readFolders(p.folders), Math.min(at, Date.now()))
  } else if (p.t === 'star' && okChat(p.chat) && state.chats[p.chat]) {
    updateMessage(p.chat, p.id, (x) => ({ ...x, star: p.on === true || undefined }))
  } else if (p.t === 'note' && typeof p.id === 'string' && ID_RE.test(p.id)) {
    const at = Math.min(Number(p.at) || 0, Date.now())
    if (at > (state.people[p.id]?.noted ?? 0)) keepNote(p.id, p.nick, p.note, at)
  } else if (p.t === 'chatmeta' && okChat(p.chat) && state.chats[p.chat]) {
    const chat = p.chat
    if (p.deleted) await forgetChat(state.chats[chat])
    else
      setChat(chat, (c) => ({
        ...c,
        pinned: p.pinned ?? c.pinned,
        muted: p.muted === undefined ? c.muted : p.muted || undefined,
        alerts: c.group && (p.alerts === 'mentions' || p.alerts === 'all') ? p.alerts : c.alerts,
        archived: p.archived === undefined ? c.archived : p.archived || undefined,
        request: p.accepted ? undefined : c.request,
      }))
  } else if (p.t === 'call' && p.k === 'elsewhere') {
    const sig = p
    setTimeout(() => onCall?.(me, dev, sig), 0)
  }
  if (p.t !== 'call') await saveChats()
}

async function handlePayload(m: Arrival, from: string, dev: number, decoded: Payload) {
  // The peer is a trust boundary too: everything below is validated and size-capped.
  const p = decoded
  if (p.t === 'join') {
    if (typeof p.r === 'string' && typeof p.k === 'string') onJoin(from, p, m.ts)
    return saveChats()
  }
  if (p.t === 'joined') {
    const j = state.joins.find((j) => j.by === from && j.r === p.r)
    if (!j) return
    setJoins(p.s === 'wait' ? state.joins.map((x) => (x === j ? { ...j, wait: true } : x)) : state.joins.filter((x) => x !== j))
    if (p.s !== 'wait') toast(tr("You can't join {name} with that link", { name: j.name || tr('Group') }))
    return
  }
  let chat = from
  if (p.g !== undefined) {
    if (typeof p.g !== 'string' || !GID_RE.test(p.g)) return
    if (p.t === 'group-query' || p.t === 'group-proof' || p.t === 'group-ready') return groupSync(from, p, m.ts)
    if (p.t === 'group') {
      const legacy = !state.chats[p.g]?.group?.grant
      await onGroup(from, p, m.ts)
      const c = state.chats[p.g]
      if (legacy && c?.group?.grant && !c.request && isGroupMember(p.g, from)) sendReady(p.g, from)
      await saveChats()
      bot?.group?.(p.g)
      await releaseBroadcasts()
      return
    }
    if (p.t === 'leave') {
      onLeave(from, p.g, m.ts, p.gv)
      await saveChats()
      bot?.group?.(p.g)
      return
    }
    const current = state.chats[p.g]
    const g = current?.group
    const tagged = typeof p.gv === 'number' && Number.isSafeInteger(p.gv) && typeof p.gh === 'string' && p.gh.length === 24
    if (g && tagged && current.recovering?.includes(from) && !current.request && p.gv! >= g.v! && (broadcasts.has(p.t) || p.t === 'sk')) {
      await deferBroadcast({ m: { id: m.id, ts: m.ts, replay: m.replay }, from, dev, g: p.g, gv: p.gv!, gh: p.gh!, payload: p })
      return
    }
    // Group traffic is only accepted from current members.
    if (!g || g.left || !g.members.includes(from) || g.gone?.includes(from)) return
    chat = p.g
    if (p.t === 'sk-ack') {
      if (typeof p.id !== 'string' || typeof p.received !== 'boolean' || state.chats[chat].request) return
      const retry = confirmKey(chat, p.id, from, dev, p.received, typeof p.ref === 'string' ? p.ref : undefined)
      if (retry) {
        const msg = state.chats[chat].messages.find((x) => x.id === retry)
        if (msg?.mine && !msg.only && msg.audience?.includes(from) && eligible(state.chats[chat], msg, from) && (!msg.exp || msg.exp > Date.now())) {
          void deliverTo(chat, from, textPayload(msg)).catch(() => {})
        }
      }
      return
    }
    if (p.t === 'sk') {
      if (typeof p.body !== 'string' || p.body.length > 190_000) return
      if (p.key !== undefined && (typeof p.key !== 'string' || p.key.length > 1024)) return
      if (p.key && tagged && p.gv! > (g.v ?? 0)) {
        if (!current.request) await deferBroadcast({ m: { id: m.id, ts: m.ts, replay: m.replay }, from, dev, g: chat, gv: p.gv!, gh: p.gh!, payload: p })
        return
      }
      if (!g.hash || !g.grant || g.members.length <= PAIRWISE_LIMIT) return
      const body = unb64(p.body)
      const opened = await decryptGroup(chat, g.hash, from, dev, body, p.key ? unb64(p.key) : undefined, inboxPage?.records)
      if (opened.plaintext) {
        const inner = JSON.parse(td.decode(unpad(opened.plaintext)))
        // Never interpret a broadcast as a DM, a private bot reply, an update to the
        // roster, or a key distribution. The signed payload binds the exact sending device.
        if (inner?.g !== chat || inner.sender !== from || inner.device !== dev || !broadcasts.has(inner.t) || inner.only) return
        if (inner.gv !== g.v || inner.gh !== g.hash) {
          if (inner.gv === g.v) forked(chat, m.ts)
          return
        }
        await handlePayload(m, from, dev, inner)
        await opened.commit()
      }
      if ((p.key || !opened.plaintext) && !state.chats[chat]?.request) {
        const ref = opened.plaintext ? undefined : await ciphertextRef(body)
        const packet: Receipt = { t: 'sk-ack', g: chat, id: opened.id, received: !!opened.plaintext, ref }
        if (inboxPage) inboxPage.receipts.push({ peer: from, packet })
        else void deliver(from, packet).catch(() => {})
      }
      return
    }
    // Same version, different fingerprint: members were shown different groups.
    if (Number(p.gv) === g.v && typeof p.gh === 'string' && g.hash && p.gh !== g.hash) forked(chat, m.ts)
  }
  const known = !!state.chats[chat]
  const inGroup = chat !== from
  // A DM from someone with no chat yet starts as a message request.
  const fresh = (c: Chat): Chat => (!known && !inGroup ? { ...c, request: true } : c)
  const own = (id: unknown) => state.chats[chat]?.messages.find((x) => x.id === id && !x.mine && (x.from ?? from) === from)
  let receipt: Payload | null = null
  const req = !known ? !inGroup : !!state.chats[chat].request
  if (p.t === 'text') {
    const id = str(p.id, 64)
    if (inGroup && !canPost(state.chats[chat].group, from, { v: Number(p.gv) || undefined, ts: m.ts })) return // only admins write here
    if (id && (!inGroup || id.startsWith(`${from.slice(0, 16)}.`)) && !state.chats[chat]?.messages.some((x) => x.id === id) && !(req && requestFull(chat))) {
      const viewing = state.active === chat && document.visibilityState === 'visible'
      const msg: Msg = { id, mine: false, text: str(p.text, req ? REQ_TEXT : 65536), ts: Math.min(Number(p.ts) || m.ts, m.ts), seen: viewing }
      if (inGroup) msg.from = from
      if (p.reply) msg.reply = str(p.reply, 64)
      if (p.fwd) msg.fwd = true
      const ttl = num(p.ttl, 0, 604800)
      if (ttl) (msg.ttl = ttl), viewing && (msg.exp = Date.now() + ttl * 1000)
      if (inGroup && Array.isArray(p.men)) {
        msg.men = p.men.filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, MAX_GROUP)
        msg.mentionsMe = msg.men.includes(state.me!.id)
      }
      const att = readAtt(p.att)
      if (att) msg.att = att
      const once = readAtt(p.once)
      // (A bot can't open one: it gets the text older apps show.)
      if (once?.kind === 'photo' && !bot?.message) (msg.once = { ...once, thumb: undefined }), (msg.text = '')
      readParts(p, msg)
      if (p.poll && typeof p.poll === 'object' && Array.isArray(p.poll.o)) {
        const o = p.poll.o.map((x) => str(x, 100).trim()).filter(Boolean).slice(0, 10)
        const q = str(p.poll.q, 300).trim()
        if (q && o.length >= 2) msg.poll = { q, o, multi: !!p.poll.multi }
      }
      // A card must describe a link that's really in the message, labelled with its real host,
      // so a sender can't dress evil.example up as a bank.
      const linkUrl = p.link && typeof p.link === 'object' ? str(p.link.url, 2048) : ''
      const linkHost = /^https?:\/\//.test(linkUrl) && msg.text.includes(linkUrl) ? URL.parse(linkUrl)?.hostname.replace(/^www\./, '') : undefined
      if (p.link && linkHost) {
        msg.link = {
          url: linkUrl,
          title: str(p.link.title, 200) || undefined,
          desc: str(p.link.desc, 300) || undefined,
          site: linkHost,
          img: imgUrl(p.link.img, 120_000),
        }
      }
      Object.assign(msg, readBotParts(p))
      const th = threadOf(chat, p.th)
      if (th) msg.th = th
      // "Only you can see this": in a group, a message sent to us alone.
      if (p.only && inGroup) msg.only = state.me!.id
      if (msg.text || msg.att || msg.poll || msg.once || msg.pack) {
        const c0 = state.chats[chat]
        // An album is one thing to be told about, not ten.
        const alert = messageAlert(c0, msg) && !(msg.alb && c0?.messages.some((x) => x.from === msg.from && !x.mine && x.alb?.id === msg.alb!.id))
        setChat(chat, (c) => ({
          ...fresh(c),
          typing: undefined,
          unread: viewing ? 0 : c.unread + 1,
          mentions: !viewing && msg.mentionsMe ? (c.mentions ?? 0) + 1 : c.mentions,
          // Only messages that can notify pull an archived chat back into the list.
          archived: c.archived && (!alert || viewing) ? c.archived : undefined,
          messages: [...c.messages, msg],
        }))
        // Requests get no receipts: they don't learn you've seen anything until you accept.
        if (!req) receipt = { t: 'receipt', ids: [id], s: viewing && state.settings.readReceipts ? 'read' : 'delivered' }
        // An open conversation marks each arrival seen immediately, so
        // markRead() has nothing left to mirror to the other devices.
        if (viewing && !req && inboxPage) inboxPage.reads.set(chat, Math.max(msg.ts, inboxPage.reads.get(chat) ?? 0))
        // Photos, voice notes and other media download right away, like other messengers. Big files
        // wait for a tap, and so does anything in a request (it may be from anyone).
        if (att && !req && att.kind !== 'file' && att.size < 15_000_000) {
          prefetchMedia(att, chat, id)
        }
        if (!m.replay && !viewing && alert) {
          if (state.settings.sounds && !(pushOn && document.hidden)) chime()
          const body = msgLabel(msg)
          notify(chat, inGroup ? `${personName(from)}: ${body}` : body)
        }
        bot?.message?.(chat, msg, from)
      }
    }
  } else if (p.t === 'receipt' && known && Array.isArray(p.ids)) {
    const ids = new Set(p.ids)
    const s = p.s === 'read' ? 'read' : 'delivered'
    setChat(chat, (c) => ({
      ...c,
      messages: c.messages.map((x) => {
        if (!x.mine || !ids.has(x.id)) return x
        if (inGroup) return recordReceipt(x, from, s)
        return rank[s] > rank[x.status ?? 'sent'] ? { ...x, status: s } : x
      }),
    }))
    if (s === 'read' && bot?.read) {
      const read = state.chats[chat].messages.filter((x) => x.mine && ids.has(x.id) && (!inGroup || x.rc?.[from] === 'read')).map((x) => x.id)
      if (read.length) bot.read(chat, read, from)
    }
  } else if (p.t === 'opened' && known && !inGroup) {
    if (typeof p.id === 'string' && findMessage(chat, p.id)?.mine) updateMessage(chat, p.id, (x) => (x.once ? { ...x, once: true } : x))
  } else if (p.t === 'typing' && !m.replay && known && !state.chats[chat].request) {
    setChat(chat, (c) => ({ ...c, typing: { by: from, until: Date.now() + 5000 } }))
    setTimeout(() => set({ chats: { ...state.chats } }), 5100)
  } else if (p.t === 'react' && known) {
    const emoji = p.emoji ? str(p.emoji, 16) : null
    setChat(chat, (c) => ({ ...c, messages: c.messages.map((x) => (x.id === p.id ? { ...x, re: withReaction(x.re, from, emoji) } : x)) }))
    if (typeof p.id === 'string') bot?.reaction?.(chat, p.id, from, emoji)
  } else if (p.t === 'edit' && own(p.id)) {
    if (req) p.text = str(p.text, REQ_TEXT)
    setChat(chat, (c) => ({ ...c, messages: c.messages.map((x) => (x.id === p.id && !x.mine ? { ...x, ...applyEdit(x, p) } : x)) }))
    bot?.edited?.(chat, own(p.id)!, from)
  } else if (p.t === 'delete' && own(p.id)) {
    const gone = own(p.id)
    setChat(chat, (c) => ({
      ...c,
      messages: c.messages.filter((x) => x !== gone),
      unread: gone && !gone.seen ? Math.max(0, c.unread - 1) : c.unread,
      mentions: gone?.mentionsMe && !gone.seen ? Math.max(0, (c.mentions ?? 0) - 1) : c.mentions,
    }))
    releaseAtt([gone])
    bot?.deleted?.(chat, p.id, from)
  } else if (p.t === 'thread' && known) {
    onThread(chat, from, p, m.ts)
  } else if (p.t === 'btn' && known && !state.chats[chat].request) {
    onTap(chat, from, p)
  } else if (p.t === 'btnack' && typeof p.q === 'string') {
    onTapAnswer(chat, from, p)
  } else if (p.t === 'auto' && known && !state.chats[chat].request && typeof p.q === 'string') {
    bot?.autocomplete?.({ chat, from, q: str(p.q, 64), cmd: str(p.cmd, 32), opt: str(p.opt, 32), val: str(p.val, 100), args: str(p.args, 1000) })
  } else if (p.t === 'autoans' && typeof p.q === 'string') {
    const o = Array.isArray(p.o) ? p.o.slice(0, 25).map((x) => ({ l: str(x?.l, 100), v: str(x?.v, 100) })).filter((x) => x.l && x.v) : []
    autoWaits.get(`${from}:${p.q}`)?.(o)
  } else if (p.t === 'vote' && known && Array.isArray(p.c)) {
    const target = state.chats[chat].messages.find((x) => x.id === p.id && x.poll)
    if (target?.poll) {
      const n = target.poll.o.length
      const c = [...new Set(p.c.map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < n))].slice(0, target.poll.multi ? n : 1)
      setChat(chat, (ch) => ({ ...ch, messages: ch.messages.map((x) => (x.id === p.id ? { ...x, votes: withVote(x.votes, from, c) } : x)) }))
    }
  } else if (p.t === 'call' && !inGroup && (p.to === undefined || p.to === acct!.device)) {
    if (m.replay && Date.now() + relayOffset - m.ts > 45_000) {
      if (onCall && p.k === 'offer' && !p.gc && typeof p.sdp === 'string' && p.sdp.length <= 30_000 && typeof p.id === 'string' && p.id.length <= 64) {
        addCallRecord(from, { out: false, video: !!p.video, missed: true }, from, m.ts)
      }
      return
    }
    const sig = p
    setTimeout(() => onCall?.(from, dev, sig), 0)
  } else if (p.t === 'call' && inGroup && known && (p.k === 'ring' || p.k === 'hello' || p.k === 'leave' || p.k === 'screen')) {
    // Group call signals: the sender is a member (checked above), and `gc` is the group itself.
    if (m.replay && Date.now() + relayOffset - m.ts > 45_000) {
      if (onCall && p.k === 'ring' && !req && typeof p.id === 'string' && p.id.length <= 64) {
        addCallRecord(chat, { out: false, video: !!p.video, group: true, missed: true }, from, m.ts)
      }
      return
    }
    const sig = { ...p, gc: chat }
    setTimeout(() => onCall?.(from, dev, sig), 0)
  } else if (p.t === 'timer' && (known || !inGroup)) {
    const secs = TIMERS.includes(Number(p.s)) ? Number(p.s) : 0
    setChat(chat, (c) => ({ ...fresh(c), timer: secs || undefined, messages: [...c.messages, sysMsg({ k: 'timer', by: from, secs }, m.ts)] }))
  } else if (p.t === 'pin' && known) {
    const target = state.chats[chat].messages.find((x) => x.id === p.id)
    if (target)
      setChat(chat, (c) => ({
        ...c,
        pins: p.on ? [...(c.pins ?? []).filter((x) => x !== p.id), p.id] : (c.pins ?? []).filter((x) => x !== p.id),
        messages: p.on ? [...c.messages, sysMsg({ k: 'pin', by: from, name: msgLabel(target).slice(0, 60) }, m.ts)] : c.messages,
      }))
  } else if (p.t === 'akreq') {
    // Not awaited: we're inside the receive queue.
    if (isTrusted(from)) setPerson(from, { sent: undefined }), void shareProfile(from).catch(() => {})
  } else if (p.t === 'profile') {
    setPerson(from, { name: str(p.name, 64).trim() || undefined, avatar: imgUrl(p.avatar, 120_000), ak: typeof p.ak === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(p.ak) ? p.ak : undefined, wk: isWk(p.wk) ? p.wk : state.people[from]?.wk, bot: readBot(p.bot) })
    // A contact may only send their sealed delivery keys once. A restart between
    // acknowledging this profile and a debounced save must not lose them.
    if (!inboxPage) await kv('people', state.people)
  }
  if (p.t !== 'typing' && p.t !== 'call') await saveChats()
  if (receipt) {
    const packet = inGroup ? { ...receipt, g: chat } : receipt
    if (inboxPage) inboxPage.receipts.push({ peer: from, packet })
    else void deliver(from, packet).catch(() => {})
  }
  if (!state.people[from]?.username && state.people[from]?.username !== null) resolveName(from)
}

// Restore text first. Prefetch recent media two files at a time after the
// backlog, re-checking for intervening deletions and expired messages.
const mediaQueue: { chat?: string; id?: string; att: Att }[] = []
const queuedMedia = new Set<string>()
let fetchingMedia = 0
/** Automatic loads share a small queue. A tap still calls download() directly. */
export function prefetchMedia(att: Att, chat?: string, id?: string) {
  if (att.off) return void localUrl(att.lid) // cleared to free up space: only shown if it's been fetched again since
  if (queuedMedia.has(att.lid)) return
  queuedMedia.add(att.lid)
  mediaQueue.push({ chat, id, att })
  drainMedia()
}
function drainMedia() {
  while (!state.sync && !unlinkedNow && mediaQueue.length && fetchingMedia < 2) {
    const { chat, id, att } = mediaQueue.pop()!
    queuedMedia.delete(att.lid)
    if (chat && id) {
      const msg = findMessage(chat, id)
      if (state.chats[chat]?.request || msg?.att?.lid !== att.lid || (msg.exp && msg.exp <= Date.now())) continue
    }
    fetchingMedia++
    void download(att).catch(() => {}).finally(() => {
      if (chat && id && !findMessage(chat, id)) release([att.lid]) // deleted meanwhile
      fetchingMedia--
      drainMedia()
    })
  }
}

const resolving = new Set<string>()
async function resolveName(id: string) {
  if (resolving.has(id)) return
  resolving.add(id)
  try {
    setPerson(id, { username: (await askDirectory({ t: 'profile', id }, id)).username })
  } catch {
    resolving.delete(id)
  }
}

function notify(chat: string, text: string) {
  const c = state.chats[chat]
  const previews = state.settings.previews !== false
  const title = previews && c ? chatTitle(c) : 'Fog'
  const body = previews ? text : tr('New message')
  if (desktop) {
    // Native notification whenever the window isn't in front (including hidden in the menu bar).
    // Phones with push in the background: the push already says "New message".
    if (pushOn && document.hidden) return
    if (state.settings.notifications !== false && !document.hasFocus()) desktop.invoke('notify', { title, body }).catch(() => {})
    return
  }
  if (document.visibilityState === 'visible' || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  if (pushOn) return // a phone's browser: the push says it
  let n: Notification
  try {
    n = new Notification(title, { body, tag: chat, icon: previews && c ? chatAvatar(c) : undefined })
  } catch {
    return // Android browsers only have them through a push
  }
  n.onclick = () => (window.focus(), openChat(chat), n.close())
}

/** Open a chat and send read receipts for anything unseen. */
export function openChat(id: string | null) {
  set({ active: id, thread: null })
  if (id) markRead(id)
}

export function markRead(id: string) {
  const c = state.chats[id]
  if (!c || document.visibilityState !== 'visible') return
  const unseen = c.messages.filter((m) => !m.mine && !m.seen && !m.sys)
  if (!c.unread && !c.markedUnread && !c.mentions && (!unseen.length || c.request)) return
  const now = Date.now()
  setChat(id, (c) => ({
    ...c,
    unread: 0,
    mentions: 0,
    markedUnread: false,
    // Requests stay unacknowledged (no receipts, timers not started) until accepted.
    messages: c.request ? c.messages : c.messages.map((m) => (m.mine || m.seen ? m : { ...m, seen: true, exp: m.ttl ? now + m.ttl * 1000 : undefined })),
  }))
  saveChatsSoon()
  if (unseen.length || c.unread) mirror({ t: 'read', chat: id, at: now })
  if (!unseen.length || !state.settings.readReceipts || isLocalChat(id) || c.request) return
  // In groups each sender gets receipts for only their own messages.
  for (const m of unseen) {
    if (c.group && !m.from) continue
    receipts.add(c.group ? m.from! : id, { t: 'receipt', ids: [m.id], s: 'read', g: c.group ? id : undefined })
  }
  void flushReceipts()
}

document.addEventListener('visibilitychange', () => state.active && markRead(state.active))

// Disappearing messages vanish (with their attachments) once their deadline passes.
// ponytail: scans every message each second; index deadlines if histories get huge.
setInterval(() => {
  sendDue()
  const now = Date.now()
  for (const c of Object.values(state.chats)) {
    if (!c.messages.some((m) => m.exp && m.exp <= now)) continue
    const gone = c.messages.filter((m) => m.exp && m.exp <= now)
    setChat(c.id, (c) => ({ ...c, messages: c.messages.filter((m) => !(m.exp && m.exp <= now)), pins: c.pins?.filter((p) => !gone.some((g) => g.id === p)) }))
    releaseAtt(gone)
    saveChatsSoon()
  }
}, 1000)

/** The server's word on who has a username didn't match the public log, so we don't take it. */
export class UnprovenError extends Error {
  constructor(name: string) {
    super(tr("Fog couldn't confirm who @{name} is", { name }))
  }
}
/** Ask the server who has a username, or which username an account has. Its answer must match the log. */
async function askDirectory(req: { t: 'lookup'; name: string } | { t: 'profile'; id: string }, id?: string): Promise<{ id: string; username: string | null }> {
  for (let attempt = 0; ; attempt++) {
    const r = await rpc(req)
    if (typeof r.id !== 'string' || !ID_RE.test(r.id) || (id && r.id !== id)) throw new Error('bad answer')
    const name = req.t === 'lookup' ? req.name : typeof r.username === 'string' ? r.username.toLowerCase() : null
    if (!name) return { id: r.id, username: null }
    const ok = await directory.confirms(name, r.id, r.kt).catch((e) => {
      if (e instanceof ForkError) return false
      throw e
    })
    if (ok) return { id: r.id, username: name }
    // It may have changed hands between the answer and our copy of the log: ask once more.
    if (attempt) throw new UnprovenError(name)
  }
}

/** Find someone by @username or by pasted account id. */
export async function findPeer(query: string): Promise<{ id: string; username: string | null }> {
  // Accept a pasted invite link too.
  const q = (/#add=([A-Za-z0-9_-]{43})/.exec(query)?.[1] ?? query).trim().replace(/^@/, '')
  // An id is a key and needs no vouching for; only the name shown with it does.
  const r = ID_RE.test(q)
    ? await askDirectory({ t: 'profile', id: q }, q).catch((e) => {
        if (e instanceof UnprovenError) return { id: q, username: null }
        throw e
      })
    : await askDirectory({ t: 'lookup', name: q.toLowerCase() })
  if (r.id !== state.me?.id) setPerson(r.id, { username: r.username })
  return r
}

export function startChat(id: string) {
  if (id === state.me?.id) throw new Error(tr("That's you"))
  if (!state.chats[id]) setChat(id, (c) => c)
  saveChatsSoon()
  openChat(id)
}
