// Run with bun inbox.e2e.ts after building the release relay and the WASM core.
// A real phone session has a backlog when it reconnects. Interrupt its first
// write, send something new during catch-up, then examine what was persisted.
import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { Account, initSync, new_mnemonic } from './src/core/fog_core.js'
import type { Chat } from './src/fog'
import { PAGE_SIZE } from './src/inbox'

const enc = new TextEncoder()
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64')
const port = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
const host = '127.0.0.1:' + port.port
port.stop(true)
const dir = mkdtempSync(join(tmpdir(), 'fog-inbox-'))
const file = join(dir, 'relay.db')
const target = process.env.CARGO_TARGET_DIR || join(import.meta.dir, '../target')
const relay = Bun.spawn([join(target, 'release/fog-server')], {
  env: { FOG_ADDR: host, FOG_DB: file, FOG_BLOBS: join(dir, 'blobs'), FOG_STUN: 'off' },
  stdout: 'ignore', stderr: 'inherit',
})
const origin = process.env.FOG_SERVER = 'http://' + host

async function until(check: () => unknown, label: string) {
  const start = Date.now()
  while (Date.now() - start < 10_000) {
    if (await check()) return
    await Bun.sleep(10)
  }
  throw new Error('Timed out waiting for ' + label)
}

async function test() {
  initSync({ module: await Bun.file(new URL('./src/core/fog_core_bg.wasm', import.meta.url)).arrayBuffer() })
  await import('../bot/shim')
  const { openStore } = await import('../bot/store')
  const { useStore, kv } = await import('./src/db')
  const alerts: string[] = []
  let chimes = 0
  document.hasFocus = () => false
  const events = new EventTarget()
  document.addEventListener = events.addEventListener.bind(events)
  const visible = (on: boolean) => {
    Object.assign(document, { hidden: !on, visibilityState: on ? 'visible' : 'hidden' })
    events.dispatchEvent(new Event('visibilitychange'))
  }
  Object.assign(globalThis, {
    __TAURI_INTERNALS__: { async invoke(cmd: string, args: { body: string }) {
      if (cmd === 'notify') alerts.push(args.body)
      return null
    } },
    AudioContext: class { createOscillator() { chimes++; throw new Error('no audio output') } },
  })
  const fog = await import('./src/fog')
  const store = openStore(join(dir, 'phone'))
  useStore(store)
  await until(() => fetch(origin).then(() => true, () => false), 'temporary relay')

  const db = new Database(file)
  const phone = Account.create(new_mnemonic(), Date.now())
  const sender = Account.create(new_mnemonic(), Date.now())
  const laptop = Account.create_linked(phone.link_identity(), 2, Date.now())
  const downloads: string[] = []
  const media = Promise.withResolvers<void>()
  let earlyFetch = false
  const realFetch = globalThis.fetch
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!String(input).includes('/blob/')) return realFetch(input, init)
    if (fog.getState().sync) earlyFetch = true
    downloads.push(String(input))
    await media.promise
    return new Response(null, { status: 404 })
  }, realFetch)
  const now = Date.now()
  const count = PAGE_SIZE * 8 + 11
  const text = (i: number) => ({ t: 'text', id: 'mid-' + i, text: 'Hello ' + i, ts: now - count + i })
  const body = (from: Account, p: object) => b64(from.encrypt(phone.id, 1, fog.pad(enc.encode(JSON.stringify(p))), Date.now()))
  const insert = db.prepare('INSERT INTO messages(recipient, device, sender, sender_device, body, ts) VALUES(?,1,?,?,?,?)')
  const queued = () => (db.query('SELECT count(*) AS n FROM messages WHERE recipient=? AND device=1').get(phone.id) as { n: number }).n
  db.transaction(() => {
    for (const a of [phone, sender, laptop]) {
      if (a.is_main) db.run("INSERT INTO accounts(id,keys,created,main) VALUES(?,'{}',?,?)", [a.id, now, a.main_public()])
      db.run('INSERT INTO devices(account,id,keys,created,seen) VALUES(?,?,?,?,?)', [a.id, a.device, a.keys(0, 0), now, now])
    }
    for (const a of [sender, laptop]) {
      // Establish a two-way session so all queued ciphertexts are ratcheted messages.
      a.start_session(phone.id, 1, phone.keys(0, 0), now)
      phone.decrypt(a.id, a.device, a.encrypt(phone.id, 1, enc.encode('hi'), now))
      a.decrypt(phone.id, 1, phone.encrypt(a.id, a.device, enc.encode('hello'), now))
    }
  })()

  // A legacy sender signs in as usual, and obtains a real sealed-sender
  // certificate. The phone has no pinned root until it receives ready.
  const ws = new WebSocket('ws://' + host + '/ws')
  let cert: Buffer | undefined
  ws.onmessage = (event) => {
    const m = JSON.parse(String(event.data))
    if (m.t === 'challenge') {
      const proof = enc.encode('fog-auth-v1|' + host + '|' + m.nonce)
      ws.send(JSON.stringify({ id: sender.id, device: 1, sig: b64(sender.sign(proof)), main: sender.main_public(), msig: b64(sender.main_sign(proof)) }))
    } else if (m.t === 'ready') {
      assert.equal(m.sync, undefined)
      ws.send(JSON.stringify({ t: 'cert', rid: 1 }))
    } else if (m.rid === 1) cert = Buffer.from(m.cert, 'base64')
  }
  await until(() => cert, 'sender certificate')
  const seal = (p: object, wrap: boolean) => {
    const ciphertext = sender.seal(phone.id, 1, fog.pad(enc.encode(JSON.stringify(p))), cert!, Date.now())
    if (!wrap) return b64(ciphertext)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', phone.wrap_key(), iv)
    return b64(Buffer.concat([Buffer.from([0xf1]), iv, cipher.update(ciphertext), cipher.final(), cipher.getAuthTag()]))
  }
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      // The last two attachments are a large photo and a file. Both wait for a tap.
      const att = i < 8 ? { id: String(i).padStart(32, '0'), key: b64(new Uint8Array(32)), kind: i === 7 ? 'file' : 'photo', size: i === 6 ? 16_000_000 : 1024 } : undefined
      const payload = { ...text(i), att }
      if (i % 3 === 2) insert.run(phone.id, sender.id, 1, body(sender, payload), now)
      else insert.run(phone.id, '', 0, seal(payload, i % 3 === 0), now)
    }
    insert.run(phone.id, sender.id, 1, body(sender, { t: 'typing' }), now)
    // Our laptop read the first five messages before going offline itself.
    insert.run(phone.id, phone.id, 2, body(laptop, { t: 'read', chat: sender.id, at: text(4).ts }), now)
  })()
  const total = queued()
  const chatKey = 'chat:' + sender.id
  await kv('account', phone.save())
  await kv('uploaded', true)
  await kv('meta', { skipped: true, wkOut: true, username: 'bob', settings: { sounds: true, notifications: true } })
  await kv('people', { [sender.id]: { name: 'Alice', username: 'alice' } })
  await kv('chat-index', sender.id)
  await kv(chatKey, { id: sender.id, messages: [], unread: 0 })
  const login = Promise.withResolvers<void>()
  const read = store.get
  store.get = async (key) => {
    if (key === 'uploaded') await login.promise
    return read(key)
  }
  const commit = store.batch
  let writes = 0
  let fail = true
  store.batch = async (rows) => {
    assert(rows.has('account') && rows.has(chatKey))
    if (fail) throw new Error('simulated full disk')
    await commit(rows)
    writes++
  }
  const pages: number[] = []
  const acks: number[] = []
  let phoneSocket!: WebSocket
  const Socket = WebSocket
  Object.assign(globalThis, { WebSocket: class extends Socket {
    constructor(url: string | URL) {
      super(url)
      phoneSocket = this
      this.addEventListener('message', (e) => {
        const m = JSON.parse(String(e.data))
        if (m.t === 'sync') pages.push(m.msgs.length)
      })
    }
    send(data: Parameters<WebSocket['send']>[0]) {
      if (typeof data === 'string') {
        const m = JSON.parse(data)
        if (m.t === 'ack_batch') acks.push(m.ids.length)
      }
      return super.send(data)
    }
  } })
  const progress = new Set<number>()
  fog.onState(() => {
    const s = fog.getState().sync
    if (s) progress.add(s.saved)
  })
  await fog.boot()
  await until(() => pages.length === 4, 'relay pages during a slow local login')
  assert.equal(fog.getState().chats[sender.id].messages.length, 0)
  assert.equal(acks.length, 0)
  login.resolve()
  await until(() => fog.getState().sync?.paused, 'paused write')
  assert.equal(fog.getState().sync?.total, total)
  assert.equal(queued(), total)
  assert.equal((await kv<Chat>(chatKey))!.messages.length, 0)
  assert.equal(acks.length, 0)
  assert.equal(pages.length, 4)
  assert.equal(alerts.length + chimes, 0)
  assert.equal(downloads.length, 0)

  // A live message sent after the login snapshot must keep its normal alert,
  // even if it has to wait behind the backlog. This sender uses old wire framing.
  sender.start_session(phone.id, 2, laptop.keys(0, 0), Date.now())
  let sent = false
  const delivered: string[] = []
  const reads: string[] = []
  const say = (i: number, ts = Date.now()) => {
    const data = fog.pad(enc.encode(JSON.stringify({ ...text(i), ts })))
    const msgs = [1, 2].map((device) => ({ device, body: b64(sender.encrypt(phone.id, device, data, Date.now())) }))
    ws.send(JSON.stringify({ t: 'send', rid: i + 1, to: phone.id, msgs, urgent: true }))
  }
  ws.onmessage = (event) => {
    const m = JSON.parse(String(event.data))
    if (m.rid !== undefined) {
      assert(!m.error, m.error)
      sent = true
    } else if (m.t === 'msg') {
      const plain = sender.decrypt(phone.id, 1, Buffer.from(m.body, 'base64'))
      const p = JSON.parse(new TextDecoder().decode(fog.unpad(plain)))
      if (p.t === 'receipt') {
        assert(p.ids.length <= 256)
        const list = p.s === 'read' ? reads : delivered
        list.push(...p.ids)
      }
    }
  }
  say(count)
  await until(() => sent && queued() === total + 1, 'live arrival during sync')
  assert.equal(pages.length, 4, 'the relay must wait for page credit')
  fail = false
  fog.retrySync()
  await until(() => !fog.getState().sync && queued() === 0, 'full durable catch-up')
  const chat = (await kv<Chat>(chatKey))!
  assert.equal(chat.messages.length, count + 1)
  assert.deepEqual(chat.messages.map((m) => m.id), Array.from({ length: count + 1 }, (_, i) => text(i).id))
  assert.equal(chat.typing, undefined)
  assert.equal(chat.messages.filter((m) => m.seen).length, 5)
  assert.equal(chat.unread, count + 1 - 5)
  assert.deepEqual(acks, pages)
  assert.equal(writes, Math.ceil(total / PAGE_SIZE) + 1)
  assert.equal(progress.size, pages.length)
  assert.deepEqual(alerts, [text(count).text])
  assert.equal(chimes, 1)
  await until(() => delivered.length === count + 1, 'delivery receipts')
  assert.deepEqual(delivered, chat.messages.map((m) => m.id))
  await until(async () => !(await kv('inbox-receipts')), 'clearing the saved receipt queue')
  await until(() => downloads.length >= 2, 'media prefetch')
  assert.equal(earlyFetch, false)
  assert.deepEqual(downloads.map((url) => url.slice(-1)).sort(), ['4', '5'])
  media.resolve()
  await until(() => downloads.length >= 6, 'remaining small photos')
  assert.deepEqual(downloads.map((url) => url.slice(-1)).sort(), ['0', '1', '2', '3', '4', '5'])
  console.log('ok  encrypted catch-up, backpressure, storage retry, linked reads, batched receipts, media and one live alert')
  // A live arrival in an already-open conversation is also read on
  // the laptop, even though the phone's unread count never increased.
  fog.openChat(sender.id)
  await until(() => reads.length === chat.unread, 'split read receipts')
  assert.deepEqual(reads, delivered.slice(5))
  const activeAt = Date.now()
  say(count + 1, activeAt)
  await until(() => reads.includes(text(count + 1).id) && queued() === 0, 'active read')
  const copies = () => db.query('SELECT body FROM messages WHERE recipient=? AND device=2 AND sender=? ORDER BY id').all(phone.id, phone.id) as { body: string }[]
  await until(() => copies().length >= 2, 'linked read markers')
  const mirrored = copies().map(({ body }) => {
    const plain = laptop.decrypt(phone.id, 1, Buffer.from(body, 'base64'))
    return JSON.parse(new TextDecoder().decode(fog.unpad(plain)))
  })
  assert(mirrored.some((p) => p.t === 'read' && p.chat === sender.id && p.at === activeAt))
  assert.equal(fog.getState().chats[sender.id].unread, 0)
  assert.equal(alerts.length, 1)
  fog.openChat(null)

  // Background suspension can freeze a WebView while its socket stays
  // connected. Hold the actual frames and resume with a short trailing page.
  const held: MessageEvent[] = []
  const receive = phoneSocket.onmessage!
  phoneSocket.onmessage = (e) => {
    if (JSON.parse(String(e.data)).t === 'msg') held.push(e)
    else receive.call(phoneSocket, e)
  }
  const clock = Date.now
  Date.now = () => clock() - 25_000
  try { visible(false) } finally { Date.now = clock }
  const burst = PAGE_SIZE + 3
  for (let i = 0; i < burst; i++) say(count + i + 2)
  await until(() => held.length === burst, 'suspended socket')
  await Bun.sleep(20)
  const earlier = writes
  visible(true)
  phoneSocket.onmessage = receive
  for (const e of held) receive.call(phoneSocket, e)
  await until(() => !fog.getState().sync && queued() === 0, 'resumed socket')
  assert.equal(writes - earlier, 2)
  assert.equal(fog.getState().chats[sender.id].unread, burst)
  assert.equal(alerts.length, 1)
  assert.equal(chimes, 1)
  const next = count + burst + 2
  say(next, now - 86_400_000) // A sender's clock must never silence a fresh relay delivery.
  await until(() => alerts.length === 2 && queued() === 0, 'live arrival after resume')
  assert.equal(alerts.at(-1), text(next).text)
  assert.equal(chimes, 2)
  console.log('ok  active chat read markers and a suspended WebView on the same socket')
  ws.close()
  db.close()
  store.db.close()
}

try {
  await test()
} catch (e) {
  console.error(e)
  process.exitCode = 1
} finally {
  relay.kill()
  await relay.exited
  rmSync(dir, { recursive: true, force: true })
}
process.exit(process.exitCode ?? 0)
