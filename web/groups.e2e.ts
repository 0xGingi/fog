// bun groups.e2e.ts (and: bun groups.e2e.ts links, bun groups.e2e.ts extras) after building the release relay and WASM. The relay, accounts and
// SQLite stores are disposable. Every client runs the app engine in its own process.
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { Account, initSync, new_mnemonic, SenderChain } from './src/core/fog_core.js'
import { MAX_GROUP, readGroup } from './src/groups'

initSync({ module: await Bun.file(new URL('./src/core/fog_core_bg.wasm', import.meta.url)).arrayBuffer() })
if (process.argv[2] === 'client') await client(process.argv[3])
else await suite()

async function client(dir: string) {
  await import('../bot/shim')
  const { openStore } = await import('../bot/store')
  const { useStore, kv } = await import('./src/db')
  const { hasKey } = await import('./src/senderKeys')
  const fog = await import('./src/fog')
  const media = await import('./src/media')
  useStore(openStore(dir))
  fog.setBotHooks({})
  await fog.boot()
  let linked: Promise<void>
  const sealed: Record<string, number> = {}
  const accessKeys = new Set<string>()
  const original = Account.prototype.seal_group
  Account.prototype.seal_group = function (peer, ...args) {
    sealed[peer] = (sealed[peer] ?? 0) + 1
    return original.call(this, peer, ...args)
  }
  // Reproduce the old wire contract with real sessions. A 0.6 client didn't
  // advertise group support, retained the outer v1 update only, and ignored v2.
  let legacy = false
  let modernContact = ''
  const encode = (p: unknown) => fog.pad(new TextEncoder().encode(JSON.stringify(p)))
  const unpack = (p: Uint8Array) => JSON.parse(new TextDecoder().decode(fog.unpad(p)))
  let otherLog = false
  const outgoing = (peer: string, bytes: Uint8Array | number[]) => {
    if (otherLog) {
      const p = unpack(Uint8Array.from(bytes))
      if (p.kt) return encode({ ...p, kt: [p.kt[0], btoa('another log'.padEnd(32))] })
    }
    if (!legacy || peer === modernContact) return bytes
    const p = unpack(Uint8Array.from(bytes))
    delete p.gr
    return encode(p)
  }
  const incoming = (bytes: Uint8Array) => {
    if (!legacy) return bytes
    const p = unpack(bytes)
    if (p.t === 'group' && p.grant) return encode({ t: 'ignored' })
    delete p.next
    return encode(p)
  }
  const { encrypt, seal, decrypt, unseal } = Account.prototype
  Account.prototype.encrypt = function (peer, device, bytes, now) { return encrypt.call(this, peer, device, outgoing(peer, bytes), now) }
  Account.prototype.seal = function (peer, device, bytes, cert, now) { return seal.call(this, peer, device, outgoing(peer, bytes), cert, now) }
  Account.prototype.decrypt = function (...args) { return incoming(decrypt.call(this, ...args)) }
  Account.prototype.unseal = function (...args) {
    const bytes = unseal.call(this, ...args)
    return legacy ? new Uint8Array([...bytes.subarray(0, 44), ...incoming(bytes.subarray(44))]) : bytes
  }
  let fail = ''
  const attempts: string[] = []
  // Hold one encrypted delivery so a reply to the new roster can overtake it.
  const fetchNow = globalThis.fetch
  let held: { peer: string; gate: ReturnType<typeof Promise.withResolvers<void>> } | undefined
  globalThis.fetch = Object.assign(async (input: any, init?: RequestInit) => {
    if (String(input).endsWith('/sealed') && typeof init?.body === 'string') {
      const { urgent, to } = JSON.parse(init.body)
      if (urgent) {
        attempts.push(to)
        if (to === fail) return new Response('temporary error', { status: 503 })
      }
      if (held && to === held.peer) await held.gate.promise
    }
    return fetchNow(input, init)
  }, fetchNow)
  let snapshot: unknown
  const actions = {
    legacy(contact = '') { legacy = true; modernContact = contact },
    claim: fog.claimUsername,
    find: fog.findPeer,
    chat: fog.startChat,
    directory: () => fog.getState().directory,
    showAnotherLog() { otherLog = true },
    fail(peer: string) { fail = peer; attempts.length = 0 },
    attempts() { return attempts },
    alerts: fog.setGroupAlerts,
    mute: fog.muteChat,
    hold(peer: string) { held = { peer, gate: Promise.withResolvers<void>() } },
    release() { held?.gate.resolve(); held = undefined },
    async checkpoint(id: string) { snapshot = await kv('chat:' + id) },
    async loseChatWrite(id: string) { await kv('chat:' + id, snapshot) },
    async loseReceivingKeys(id: string) { await kv('received-keys:' + id, null) },
    async register() {
      if (!fog.getState().me) await fog.createAccount(new_mnemonic())
      await fog.waitOnline()
      fog.skipUsername()
      return fog.getState().me!.id
    },
    async info(id: string, peer?: string) {
      const s = fog.getState()
      const c = s.chats[id]
      const ak = peer && s.people[peer]?.ak
      if (ak) accessKeys.add(ak)
      const tx = await kv<{ id: string }>('sender-key:' + id)
      const waiting = await kv<{ g: string }[]>('waiting-broadcasts')
      const last = c?.messages.findLast((m) => m.mine)
      return {
        alerts: c ? fog.alertMode(c) : null, awaiting: c?.awaiting, recovering: !!c?.recovering, capable: peer && s.people[peer]?.gd,
        last: last && { status: last.status, recipients: fog.recipients(last), pending: fog.outstanding(last), relayed: last.relayed, counts: fog.deliveryCount(last) },
        conn: s.conn, threads: c?.threads, waiting: waiting?.filter((w) => w.g === id).length ?? 0, group: c?.group, name: c?.name, pending: fog.pendingGroupChanges(id), request: c?.request,
        texts: c?.messages.filter((m) => !m.sys).map((m) => m.text), key: tx?.id, confirmed: !!peer && !!tx && hasKey(id, tx.id, peer, 1),
        wrapped: peer && !!s.people[peer]?.wk, access: ak && [...accessKeys].indexOf(ak) + 1, supported: peer && s.people[peer]?.wd,
        sealed: peer ? sealed[peer] ?? 0 : 0, devices: s.devices.length, device: s.me?.device }
    },
    create: fog.createGroup,
    thread: fog.createThread,
    renameThread: fog.renameThread,
    change: fog.updateGroup,
    accept: fog.acceptRequest,
    leave: fog.leaveGroup,
    remove: fog.deleteChat,
    async say(id: string, text: string, opts = {}) {
      const mid = await fog.sendMessage(id, text, opts)
      return fog.getState().chats[id].messages.find((m) => m.id === mid)?.status
    },
    /** A file made here, sent to a chat; or one of a chat's files, by its place in the chat. */
    async sendFile(id: string, text: string) {
      await media.storeLocal('file-' + text, new Blob([text]))
      await fog.sendAtt(id, { lid: 'file-' + text, kind: 'file', size: text.length, mime: 'text/plain', name: 'a.txt' })
    },
    async file(id: string, n = -1, open = false) {
      const att = fog.getState().chats[id]?.messages.filter((m) => m.att).at(n)?.att
      if (att && open) await media.download(att)
      return att && { id: att.id, text: await (await media.localBlob(att.lid))?.text() }
    },
    files: (id: string) => fog.getState().chats[id]?.messages.filter((m) => m.att).length,
    async loseFiles(id: string) {
      for (const m of fog.getState().chats[id].messages) if (m.att) media.dropLocal(m.att.lid)
    },
    async addSticker(id: string) { fog.saveSticker(fog.getState().chats[id].messages.findLast((m) => m.att)!.att!) },
    async sendSticker(id: string) { await fog.sendAtt(id, fog.getState().stickers[0]) },
    /** A "photo" is any bytes here: nothing in the media backup looks inside. */
    async sendPhoto(id: string, text: string, size = text.length) {
      await media.storeLocal('photo-' + text, new Blob([text.padEnd(size)]))
      await fog.sendAtt(id, { lid: 'photo-' + text, kind: 'photo', size, mime: 'image/webp', name: 'a.webp' })
    },
    async backupMedia(on: boolean) {
      fog.updateSettings({ backupMedia: on })
      await fog.backupMedia()
      return fog.getState().backup
    },
    async backUp() { await fog.backupNow(); await fog.backupMedia(); return fog.getState().backup },
    settings: () => fog.getState().settings,
    async deleteLast(id: string) { fog.deleteMessages(id, [fog.getState().chats[id].messages.findLast((m) => m.att)!.id], false) },
    async restore(phrase: string) { await fog.createAccount(phrase); await fog.waitOnline() },
    forward(chat: string, to: string) { fog.forward(chat, [fog.getState().chats[chat].messages.findLast((m) => m.att)!.id], [to]) },
    addLink: (id: string, o = {}) => fog.groupLink(id, fog.addGroupLink(id, o)),
    stopLink: (id: string, url: string) => fog.stopGroupLink(id, fog.readJoinUrl(url)!.k),
    join: (url: string) => fog.joinGroup(fog.readJoinUrl(url)!),
    joins: () => fog.getState().joins,
    asks: (id: string) => fog.waitingToJoin(fog.getState().chats[id]).map((a) => a.id),
    answer: fog.answerAsk,
    folders(list?: fog.Folder[]) { if (list) fog.setFolders(list); return fog.getState().folders },
    later: (id: string, text: string, inMs: number, opts = {}) => fog.sendLater(id, text, Date.now() + inMs, opts),
    waiting: (id: string) => fog.getState().chats[id]?.later?.length ?? 0,
    quiet: (id: string) => fog.getState().chats[id]?.messages.filter((m) => m.quiet).map((m) => m.text),
    async sendOnce(id: string, text: string) {
      await media.storeLocal('once-' + text, new Blob([text]))
      await fog.sendMessage(id, '', { once: true, att: { lid: 'once-' + text, kind: 'photo', size: text.length, mime: 'image/webp', name: 'a.webp' } })
    },
    /** The last view-once photo: what the message holds, and what opening it shows. */
    async once(id: string, open = false) {
      const m = fog.getState().chats[id]?.messages.findLast((m) => m.once)
      if (!m) return null
      const file = m.once === true ? undefined : await media.localBlob(m.once!.lid)
      const url = open ? await fog.openOnce(id, m.id) : null
      return { opened: m.once === true, att: !!m.att, text: m.text, stored: !!file, shows: url && await (await fetch(url)).text() }
    },
    async sendAlbum(id: string, n: number) {
      const album = crypto.randomUUID()
      for (let i = 0; i < n; i++) {
        await media.storeLocal(album + i, new Blob([album + i]))
        await fog.sendMessage(id, i ? '' : 'The trip', { alb: { id: album, i }, att: { lid: album + i, kind: 'photo', size: 37, mime: 'image/webp', name: 'a.webp' } })
      }
    },
    albums: (id: string) => fog.getState().chats[id]?.messages.flatMap((m) => (m.alb ? [[m.alb.id, m.alb.i]] : [])) ?? [],
    /** Stickers are saved from photos sent to `via`, since making one needs a canvas. */
    async makePack(name: string, n: number, via: string) {
      for (let i = 0; i < n; i++) {
        const lid = name + i
        await media.storeLocal(lid, new Blob([lid]))
        const mid = await fog.sendMessage(via, '', { att: { lid, kind: 'photo', size: lid.length, mime: 'image/webp', name: 'a.webp' } })
        const sent = () => fog.getState().chats[via].messages.find((m) => m.id === mid)?.att
        await until(async () => sent()?.id, 'an upload')
        fog.saveSticker(sent()!)
      }
      fog.makePack(name, fog.getState().stickers.map((s) => s.lid))
    },
    sendPack: (id: string, name: string) => fog.sendPack(id, name),
    pack: (id: string) => fog.getState().chats[id]?.messages.findLast((m) => m.pack)?.pack,
    async addPack(id: string) { fog.addPack(fog.getState().chats[id].messages.findLast((m) => m.pack)!.pack!) },
    stickers: () => Promise.all(fog.getState().stickers.map(async (s) => [s.pack, await (await media.localBlob(s.lid))?.text()])),
    star: (id: string, text: string, on: boolean) => fog.star(id, fog.getState().chats[id].messages.filter((m) => m.text === text).map((m) => m.id), on),
    starred: () => fog.starred().map((s) => s.m.text),
    note: fog.setNote,
    person: (id: string) => { const p = fog.getState().people[id]; return { nick: p?.nick, note: p?.note, shown: fog.personName(id) } },
    storage: fog.storageUse,
    /** Like an app that has never heard of the rule. */
    ignoreLock(id: string) { delete fog.getState().chats[id].group!.info },
    clear: fog.clearStored,
    linkCode: () => new Promise<string>((resolve, reject) => {
      linked = fog.linkThisDevice(resolve, () => {}, new AbortController().signal, async () => true)
      linked.catch(reject)
    }),
    link: (code: string) => fog.linkDevice(code, () => {}, async () => true),
    linked: () => linked,
    unlink: fog.unlinkDevice,
    phrase: fog.phrase,
    becomeMain: fog.becomeMain,
    account: () => ({ main: fog.getState().me?.main, phrase: fog.phrase(), devices: fog.getState().devices.map((d) => [d.id, d.main]), conn: fog.getState().conn }),
  }
  process.on('message', async ({ seq, op, args }: any) => {
    try {
      const result = await (actions as any)[op](...args)
      process.send!({ seq, result })
    } catch (e) {
      process.send!({ seq, error: String(e) })
    }
  })
  process.send!({ ready: true })
}

async function until(check: () => Promise<unknown>, label: string) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return
    await Bun.sleep(40)
  }
  throw new Error('Timed out waiting for ' + label)
}

// Seed offline fixtures directly in our temporary relay database. Their signed key bundles
// are real. Issuing 97 loopback signups would spend a minute on the connection rate limit
// before testing a single message. Live clients above use the complete registration flow.
function offlineMembers(dir: string, count: number) {
  const db = new Database(join(dir, 'relay.db'))
  try {
    const account = db.prepare("INSERT INTO accounts(id, keys, created, main) VALUES(?, '{}', ?, ?)")
    const device = db.prepare("INSERT INTO devices(account, id, keys, created, seen) VALUES(?, 1, ?, ?, ?)")
    return db.transaction(() => Array.from({ length: count }, () => {
      const a = Account.create(new_mnemonic(), Date.now())
      try {
        account.run(a.id, Date.now(), a.main_public())
        device.run(a.id, a.keys(0, 0), Date.now(), Date.now())
        return { id: a.id, state: a.save() }
      } finally {
        a.free()
      }
    }))()
  } finally {
    db.close()
  }
}

// Verify the actual queue for every offline account, including the inner Sender
// Key signatures and both rosters. A successful relay response alone is insufficient.
async function verifyOffline(dir: string, members: ReturnType<typeof offlineMembers>, owner: string, group: string, expected: string[]) {
  const db = new Database(join(dir, 'relay.db'), { readonly: true })
  const unpack = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b.subarray(0, b.lastIndexOf(0x80))))
  try {
    const rows = db.query<{ body: string }, [string, string]>('SELECT body FROM messages WHERE recipient = ? AND sender = ? ORDER BY id')
    for (const fixture of members) {
      const account = Account.load(fixture.state)
      let chain: SenderChain | undefined
      let hash: string | undefined
      const texts: string[] = []
      const sizes: number[] = []
      try {
        for (const { body } of rows.all(fixture.id, owner)) {
          const p = unpack(account.decrypt(owner, 1, Buffer.from(body, 'base64')))
          if (p.g !== group) continue
          if (p.t === 'group') {
            const signed = await readGroup(owner, p)
            assert.ok(signed && signed.group.members.includes(fixture.id))
            sizes.push(signed.group.members.length)
            hash = signed.group.hash
          } else if (p.t === 'sk') {
            assert.ok(hash && p.key)
            const ciphertext = Buffer.from(p.body, 'base64')
            if (chain?.id !== SenderChain.message_id(ciphertext)) {
              chain?.free()
              chain = SenderChain.accept(owner, 1, Buffer.from(p.key, 'base64'))
            }
            const inner = unpack(chain.decrypt(ciphertext))
            assert.equal(inner.g, group)
            assert.equal(inner.gh, hash)
            assert.equal(inner.sender, owner)
            if (inner.t === 'text') texts.push(inner.text)
          } else assert.notEqual(p.t, 'text', 'unexpected pairwise text for an offline member')
        }
        assert.deepEqual(sizes, [members.length + 3, members.length + 3, members.length + 2])
        assert.deepEqual(texts, expected)
      } finally {
        chain?.free()
        account.free()
      }
    }
  } finally {
    db.close()
  }
  console.log('ok ', members.length, 'offline accounts verified the signed rosters and decrypted every broadcast')
}

// An account made in a browser moves its main device to a linked phone, and then on to a laptop.
async function mainDevice(launch: (name: string) => Promise<any>, a: any) {
  const link = async (main: any, name: string) => {
    const p = await launch(name)
    await main.call('link', await p.call('linkCode'))
    await p.call('linked')
    return p
  }
  const is = (p: any, main: boolean, devices: [number, boolean][], label: string) => until(async () => {
    const s = await p.call('account')
    return s.main === main && !!s.phrase === main && JSON.stringify(s.devices) === JSON.stringify(devices)
  }, label)
  let browser = await launch('browser')
  const dave = await browser.call('register')
  const phrase = await browser.call('phrase')
  const phone = await link(browser, 'phone')
  await assert.rejects(phone.call('becomeMain', new_mnemonic()), /wrong_phrase/)
  await is(phone, false, [[1, true], [2, false]], 'phone unchanged by another phrase')
  // The browser is closed: the phrase alone moves it.
  await browser.stop()
  await phone.call('becomeMain', phrase)
  await is(phone, true, [[1, false], [2, true]], 'phone is the main device')
  browser = await launch('browser')
  assert.equal(await browser.call('register'), dave)
  await is(browser, false, [[1, false], [2, true]], 'browser forgets the phrase')
  await assert.rejects(browser.call('claim', 'dave_e2e'), /main_only/)
  await phone.call('claim', 'dave_e2e')
  // It signs in with a key of its own from now on, and both still get messages.
  await browser.stop()
  browser = await launch('browser')
  assert.equal(await browser.call('register'), dave)
  await a.call('chat', dave)
  const alice = await a.call('register')
  await a.call('say', dave, 'To both')
  for (const p of [browser, phone]) await p.wait(alice, 'message on every device', (s: any) => s.texts?.includes('To both'))
  // Without device 1 the account works as before.
  await phone.call('unlink', 1)
  await is(phone, true, [[2, true]], 'browser unlinked')
  assert.equal(await a.call('say', dave, 'No device 1'), 'sent')
  await phone.wait(alice, 'message without device 1', (s: any) => s.texts.includes('No device 1'))
  await phone.call('accept', alice)
  await phone.call('say', alice, 'Reply')
  await a.wait(dave, 'reply from the new main device', (s: any) => s.texts.includes('Reply'))
  // Again, with the old main device connected this time. It was never device 1.
  const laptop = await link(phone, 'daves-laptop')
  await laptop.call('becomeMain', phrase)
  await is(laptop, true, [[2, false], [3, true]], 'laptop is the main device')
  await is(phone, false, [[2, false], [3, true]], 'phone forgets the phrase')
  await a.call('remove', dave)
  await Promise.all([browser, phone, laptop].map((p) => p.stop()))
  console.log('ok  main device moved with the recovery phrase, offline and online')
}

// The server deletes uploads after 45 days. A linked device gets old files from another one, and
// sending an old file again uploads it again.
async function expiredFiles(dir: string, launch: (name: string) => Promise<any>, a: any) {
  const blobs = join(dir, 'blobs')
  const expire = () => readdirSync(blobs).forEach((f) => rmSync(join(blobs, f)))
  const main = await launch('erin')
  const erin = await main.call('register')
  const alice = await a.call('register')
  await main.call('chat', alice)
  await main.call('say', alice, 'Hi')
  await a.wait(erin, 'first message', (s: any) => s.texts?.includes('Hi'))
  await a.call('accept', erin)
  await main.call('sendFile', alice, 'holiday')
  await main.call('addSticker', alice)
  const old = (await main.call('file', alice)).id
  assert.equal((await a.call('file', erin, -1, true)).text, 'holiday')
  const laptop = await launch('erins-laptop')
  await main.call('link', await laptop.call('linkCode'))
  await laptop.call('linked')
  expire()
  // The phone is off: the request waits for it.
  await main.stop()
  assert.equal((await laptop.call('file', alice, -1, true)).text, undefined)
  const phone = await launch('erin')
  await phone.call('register')
  await until(async () => (await laptop.call('file', alice)).text === 'holiday', 'expired file from another device')
  const fresh = (await laptop.call('file', alice)).id
  assert.notEqual(fresh, old)
  assert.equal((await phone.call('file', alice)).id, fresh)
  // The upload is still there, so using it again doesn't repeat it.
  await phone.call('sendSticker', alice)
  assert.equal(readdirSync(blobs).length, 1)
  for (const again of ['sendSticker', 'forward']) {
    const n = await a.call('files', erin)
    expire()
    await phone.call(again, alice, alice)
    await until(async () => (await a.call('files', erin)) > n, again + ' of an expired file')
    assert.equal((await a.call('file', erin, -1, true)).text, 'holiday', again)
    // The laptop fetches it too. Let it finish, or it may still be saving the file when we wipe it below.
    const sent = await phone.call('files', alice)
    await until(async () => (await laptop.call('files', alice)) === sent && (await laptop.call('file', alice)).text === 'holiday', again + ' on the other device')
  }
  // Nobody has it any more: no answer, and no upload.
  expire()
  await phone.call('loseFiles', alice)
  await laptop.call('loseFiles', alice)
  assert.equal((await laptop.call('file', alice, -1, true)).text, undefined)
  await Bun.sleep(300)
  assert.equal(readdirSync(blobs).length, 0)
  await a.call('remove', erin)
  await Promise.all([phone, laptop].map((p) => p.stop()))
  console.log('ok  files the server deleted come back from another device, and are uploaded again when reused')
}

// Albums, sticker packs, storage, stars, notes, and groups only admins write in.
async function extraFeatures(launch: (name: string) => Promise<any>) {
  const [phone, bob, carol] = await Promise.all(['ana', 'bob', 'carol'].map(launch))
  const [me, b, c] = await Promise.all([phone, bob, carol].map((p) => p.call('register')))
  const laptop = await launch('anas-laptop')
  await phone.call('link', await laptop.call('linkCode'))
  await laptop.call('linked')
  await phone.call('chat', b)
  await phone.call('say', b, 'Hi')
  await bob.wait(me, 'first message', (s: any) => s.texts?.includes('Hi'))
  await bob.call('accept', me)

  await phone.call('sendAlbum', b, 3)
  const album = await phone.call('albums', b)
  assert.deepEqual(album.map((x: any) => x[1]), [0, 1, 2])
  for (const [p, id] of [[bob, me], [laptop, b]]) await until(async () => JSON.stringify(await p.call('albums', id)) === JSON.stringify(album), 'the album')
  await phone.call('forward', b, b)
  await until(async () => (await bob.call('albums', me)).length === 4, 'the forwarded photo')
  assert.notEqual((await bob.call('albums', me))[3][0], album[0][0])
  console.log('ok  photos sent together are one album on every device')

  await phone.call('makePack', 'Cats', 3, c)
  await phone.call('sendPack', b, 'Cats')
  await until(() => bob.call('pack', me), 'the sticker pack')
  assert.equal((await bob.call('pack', me)).s.length, 3)
  await bob.call('addPack', me)
  await until(async () => (await bob.call('stickers')).filter(([p, text]: any) => p === 'Cats' && /^Cats[012]$/.test(text)).length === 3, 'its stickers')
  await until(async () => (await laptop.call('pack', b))?.name === 'Cats', 'the pack on the other device')
  console.log('ok  a sticker pack can be sent and added')

  // Everything this chat stores is cleared, except our stickers. A tap brings a photo back.
  assert.equal(await (await bob.call('file', me, 0, true)).text, album[0][0] + '0')
  const before = await bob.call('storage')
  assert.ok(before.chats[me].photo >= 37)
  await bob.call('clear', me, ['video'])
  assert.deepEqual((await bob.call('storage')).chats, before.chats)
  await bob.call('clear', me, ['photo'])
  const after = await bob.call('storage')
  assert.deepEqual(after.chats, {})
  assert.equal(after.total, before.library)
  assert.equal((await bob.call('stickers')).filter((s: any) => s[1]).length, 3)
  assert.equal((await bob.call('file', me, 0)).text, undefined)
  assert.equal((await bob.call('file', me, 0, true)).text, album[0][0] + '0')
  console.log('ok  clearing a chat’s files leaves its messages and our stickers, and they can be fetched again')

  await phone.call('star', b, 'Hi', true)
  await until(async () => (await laptop.call('starred')).includes('Hi'), 'the star on the other device')
  await laptop.call('star', b, 'Hi', false)
  await until(async () => !(await phone.call('starred')).length, 'the star removed')
  await laptop.call('note', b, 'Bobby', 'Met in Lisbon')
  await until(async () => (await phone.call('person', b)).shown === 'Bobby', 'the nickname on the other device')
  assert.equal((await phone.call('person', b)).note, 'Met in Lisbon')
  await phone.call('say', b, 'Later')
  await bob.wait(me, 'a later message', (s: any) => s.texts.includes('Later'))
  assert.deepEqual([(await bob.call('starred')).length, (await bob.call('person', b)).nick], [0, undefined])
  await phone.call('note', b, '', '')
  await until(async () => !(await laptop.call('person', b)).nick, 'the nickname removed')
  console.log('ok  stars, nicknames and notes reach our own devices and nobody else')

  const g = await phone.call('create', 'News', [b, c])
  for (const p of [bob, carol]) {
    await p.wait(g, 'invitation', (s: any) => s.group)
    await p.call('accept', g)
  }
  await phone.call('change', g, { desc: 'What is on', lock: true })
  for (const p of [bob, carol, laptop]) await p.wait(g, 'the rule', (s: any) => s.group.info?.lock && s.group.info.desc === 'What is on')
  await bob.call('say', g, 'Me too')
  await phone.call('say', g, 'Welcome')
  await laptop.wait(g, 'the message', (s: any) => s.texts.includes('Welcome'))
  await laptop.call('say', g, 'From here too')
  for (const p of [bob, carol]) await p.wait(g, 'what the admin wrote', (s: any) => s.texts.includes('Welcome') && s.texts.includes('From here too'))
  // An app that doesn't know the rule sends anyway. The others don't show it.
  await bob.call('ignoreLock', g)
  await bob.call('say', g, 'Buy this')
  await phone.call('change', g, { promote: c })
  await carol.wait(g, 'being an admin', (s: any) => s.group.admins?.includes(c))
  await carol.call('say', g, 'Hello all')
  for (const p of [phone, laptop]) {
    await p.wait(g, 'the new admin', (s: any) => s.texts.includes('Hello all'))
    assert.ok(!(await p.info(g)).texts.some((t: string) => t === 'Buy this' || t === 'Me too'))
  }
  await carol.call('change', g, { lock: false })
  await bob.wait(g, 'the rule being lifted', (s: any) => !s.group.info?.lock)
  await bob.call('say', g, 'Finally')
  for (const p of [phone, laptop, carol]) await p.wait(g, 'the member', (s: any) => s.texts.includes('Finally'))
  assert.equal((await phone.info(g)).group.info.desc, 'What is on')
  console.log('ok  only admins write in a group that is set so, whatever a member’s app does')
}

// Links into a group are checked by the admin's own devices, whichever is on.
async function inviteLinks(launch: (name: string) => Promise<any>) {
  let phone = await launch('grace')
  const [heidi, ivan] = await Promise.all(['heidi', 'ivan'].map(launch))
  const [g, h, i] = await Promise.all([phone, heidi, ivan].map((p) => p.call('register')))
  const laptop = await launch('graces-laptop')
  const code = await laptop.call('linkCode')
  await phone.call('link', code)
  await laptop.call('linked')
  const id = await phone.call('create', 'Climbing', [])
  await laptop.wait(id, 'the group', (s: any) => s.group)

  const one = await phone.call('addLink', id, { max: 1 })
  await heidi.call('join', one)
  await heidi.wait(id, 'joining', (s: any) => s.group?.members.includes(h))
  assert.equal((await heidi.info(id)).request, undefined, 'a group you asked for is not a request')
  assert.deepEqual(await heidi.call('joins'), [])
  await heidi.call('say', id, 'Made it')
  for (const p of [phone, laptop]) await p.wait(id, 'the newcomer', (s: any) => s.texts.includes('Made it'))
  assert.equal((await laptop.info(id)).group.hash, (await phone.info(id)).group.hash)

  // Used up. Then a link that nobody made: no answer at all.
  await ivan.call('join', one)
  await until(async () => !(await ivan.call('joins')).length, 'being turned away')
  await ivan.call('join', one.replace(/\.[^.]+(\.[^.]*)$/, '.' + 'x'.repeat(22) + '$1'))
  await Bun.sleep(400)
  assert.equal((await ivan.call('joins')).length, 1)
  assert.equal((await ivan.info(id)).group, undefined)

  const ask = await phone.call('addLink', id, { ask: true })
  await ivan.call('join', ask)
  await until(async () => (await ivan.call('joins'))[0]?.wait, 'the approval notice')
  for (const p of [phone, laptop]) await until(async () => (await p.call('asks', id)).includes(i), 'the request to join')
  await laptop.call('answer', id, i, true)
  await ivan.wait(id, 'approval', (s: any) => s.group?.members.includes(i) && !s.request)
  await until(async () => !(await phone.call('asks', id)).length, 'the request settled on the other device')

  // Leaving is a choice you can take back. Being removed isn't.
  const open = await phone.call('addLink', id)
  await ivan.call('leave', id)
  await phone.wait(id, 'a member leaving', (s: any) => !s.group.members.includes(i))
  await ivan.call('join', open)
  await ivan.wait(id, 'coming back', (s: any) => !s.group.left && !s.request)
  await phone.call('change', id, { remove: [h] })
  await heidi.wait(id, 'removal', (s: any) => s.group.left)
  await heidi.call('join', open)
  await until(async () => (await phone.call('asks', id)).includes(h), 'a removed member having to ask')
  assert.equal((await heidi.info(id)).group.left, true)
  await phone.call('answer', id, h, false)
  await until(async () => !(await heidi.call('joins')).length, 'the refusal')

  // The phone that made the link is off: the laptop knows it too.
  await laptop.wait(id, 'the same members', (s: any) => !s.group.members.includes(h) && s.group.members.includes(i))
  await phone.stop()
  const judy = await launch('judy')
  const j = await judy.call('register')
  await judy.call('join', open)
  await judy.wait(id, 'joining through the other device', (s: any) => s.group?.members.includes(j))
  await laptop.call('stopLink', id, open)
  phone = await launch('grace')
  await phone.call('register')
  await phone.wait(id, 'the member its laptop let in', (s: any) => s.group.members.includes(j))
  const ken = await launch('ken')
  await ken.call('register')
  await ken.call('join', open)
  await until(async () => !(await ken.call('joins')).length, 'a link that was turned off')
  await ken.stop()
  assert.equal((await phone.info(id)).group.hash, (await judy.info(id)).group.hash)
  console.log('ok  group invite links: limits, approval, removed members, and either device of the admin')

  // View-once photos.
  await ivan.call('chat', g)
  await ivan.call('say', g, 'Hi')
  await phone.wait(i, 'a request', (s: any) => s.texts?.includes('Hi'))
  await phone.call('accept', i)
  await laptop.wait(i, 'the accepted chat', (s: any) => s.texts?.includes('Hi') && !s.request)
  await ivan.call('sendOnce', g, 'secret')
  for (const p of [phone, laptop]) {
    await until(() => p.call('once', i), 'the view-once photo')
    assert.deepEqual(await p.call('once', i), { opened: false, att: false, text: '', stored: false, shows: null })
  }
  assert.equal((await ivan.call('once', g)).stored, false, 'the sender keeps no copy')
  assert.equal((await ivan.call('once', g, true)).shows, null)
  assert.equal((await phone.call('once', i, true)).shows, 'secret')
  assert.deepEqual(await phone.call('once', i, true), { opened: true, att: false, text: '', stored: false, shows: null })
  await until(async () => (await laptop.call('once', i)).opened, 'opened on the other device')
  assert.equal((await laptop.call('once', i, true)).shows, null)
  await until(async () => (await ivan.call('once', g)).opened, 'the sender hearing it was opened')
  await phone.call('sendOnce', id, 'everyone')
  for (const p of [ivan, judy]) {
    await until(() => p.call('once', id), 'a view-once photo in a group')
    assert.equal((await p.call('once', id, true)).shows, 'everyone')
  }
  console.log('ok  view-once photos open once, on one device, and leave nothing behind')

  // Scheduled messages: sent when due, or on the next start; once, and only from the device they wait on.
  await phone.call('later', i, 'soon', 1200, { quiet: true })
  assert.equal(await phone.call('waiting', i), 1)
  assert.ok(!(await phone.info(i)).texts.includes('soon'))
  await ivan.wait(g, 'a scheduled message', (s: any) => s.texts.includes('soon'))
  assert.deepEqual(await ivan.call('quiet', g), ['soon'])
  await phone.call('later', i, 'while closed', 1500)
  await Bun.sleep(600)
  await phone.stop()
  await Bun.sleep(1200)
  assert.equal(await laptop.call('waiting', i), 0)
  assert.ok(!(await ivan.info(g)).texts.includes('while closed'))
  phone = await launch('grace')
  await phone.call('register')
  await ivan.wait(g, 'an overdue message', (s: any) => s.texts.includes('while closed'))
  await Bun.sleep(1200)
  assert.equal((await ivan.info(g)).texts.filter((t: string) => t === 'while closed').length, 1)
  assert.equal(await phone.call('waiting', i), 0)
  console.log('ok  scheduled messages go out once, also after a restart, and silently if asked')

  const folders = [{ id: 'f1', name: 'Friends', chats: [i, id] }]
  await phone.call('folders', folders)
  await until(async () => (await laptop.call('folders')).length, 'folders on the other device')
  const tablet = await launch('graces-tablet')
  await phone.call('link', await tablet.call('linkCode'))
  await tablet.call('linked')
  assert.deepEqual(await tablet.call('folders'), folders)
  assert.equal((await tablet.call('once', i)).opened, true)
  console.log('ok  chat folders on every device')
  await Promise.all([phone, laptop, tablet, heidi, ivan, judy].map((p) => p.stop()))
}

function freeHost() {
  const port = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const host = '127.0.0.1:' + port.port
  port.stop(true)
  return host
}

// With the media backup on, photos outlive the 45 days: on this device, on a linked one, and on a new
// phone with only the recovery phrase.
async function mediaBackup(dir: string, launch: (name: string) => Promise<any>, a: any) {
  const blobs = join(dir, 'blobs')
  const rows = () => {
    const db = new Database(join(dir, 'relay.db'), { readonly: true })
    try {
      return db.query<{ blob: string }, []>('SELECT blob FROM media_backup UNION SELECT backup FROM accounts WHERE backup IS NOT NULL').all().map((r) => r.blob)
    } finally { db.close() }
  }
  // What the hourly sweep would leave after 45 days.
  const expire = () => { const keep = rows(); readdirSync(blobs).filter((f) => !keep.includes(f)).forEach((f) => rmSync(join(blobs, f))) }
  const phone = await launch('frank')
  const frank = await phone.call('register')
  const alice = await a.call('register')
  await phone.call('chat', alice)
  await phone.call('sendPhoto', alice, 'beach')
  await phone.call('sendFile', alice, 'taxes')
  await a.wait(frank, 'photo and file', (s: any) => s.texts?.length === 2)
  await a.call('accept', frank)
  assert.equal((await phone.call('backUp')).used, undefined, 'off unless turned on')
  assert.equal(rows().length, 1)
  assert.equal((await phone.call('backupMedia', true)).used, 65_536)
  assert.equal(rows().length, 2, 'the photo, not the file')
  assert.ok(!rows().includes((await phone.call('file', alice, 0)).id), 'under another id')
  const laptop = await launch('franks-laptop')
  await phone.call('link', await laptop.call('linkCode'))
  await laptop.call('linked')
  expire()
  await phone.call('loseFiles', alice)
  for (const p of [phone, laptop]) assert.equal((await p.call('file', alice, 0, true)).text, 'beach')
  // Room for one megabyte in this test: a photo that doesn't fit is left out, and it says so.
  await phone.call('sendPhoto', alice, 'huge', 1_100_000)
  assert.equal((await phone.call('backUp')).full, true)
  await phone.call('deleteLast', alice)
  assert.equal((await phone.call('backUp')).full, false)
  const phrase = await phone.call('phrase')
  await Promise.all([phone, laptop].map((p) => p.stop()))
  const fresh = await launch('franks-new-phone')
  await fresh.call('restore', phrase)
  await until(async () => (await fresh.call('files', alice)) === 2, 'chats from the backup')
  assert.equal((await fresh.call('file', alice, 0, true)).text, 'beach')
  assert.equal((await fresh.call('file', alice, 1, true)).text, undefined)
  await until(async () => (await fresh.call('settings')).backupMedia, 'media backup to stay on')
  assert.equal((await fresh.call('backUp')).used, 65_536)
  // Deleted from the chat: out of the backup too. Off: all of it goes.
  await fresh.call('sendPhoto', alice, 'city')
  assert.equal((await fresh.call('backUp')).used, 131_072)
  await fresh.call('deleteLast', alice)
  assert.equal((await fresh.call('backUp')).used, 65_536)
  await fresh.call('backupMedia', false)
  assert.equal(rows().length, 1)
  await a.call('remove', frank)
  await fresh.stop()
  console.log('ok  media backup brings photos back after they expire, and on a new phone')
}

async function suite() {
  const dir = mkdtempSync(join(tmpdir(), 'fog-groups-'))
  const host = freeHost()
  const origin = 'http://' + host
  const procs = new Set<ReturnType<typeof Bun.spawn>>()
  const relay = async () => {
    const target = process.env.CARGO_TARGET_DIR || join(import.meta.dir, '../target')
    const p = Bun.spawn([join(target, 'release/fog-server')], {
      env: { FOG_ADDR: host, FOG_DB: join(dir, 'relay.db'), FOG_BLOBS: join(dir, 'blobs'), FOG_POW_BITS: '3', FOG_STUN: 'off', FOG_MEDIA_BACKUP_MB: '1' },
      stdout: 'ignore', stderr: 'inherit',
    })
    procs.add(p)
    await until(() => fetch(origin).then(() => true, () => false), 'local relay')
    return p
  }
  const launch = async (name: string) => {
    let seq = 0
    const calls = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
    const ready = Promise.withResolvers<void>()
    const p = Bun.spawn([process.execPath, import.meta.path, 'client', join(dir, name)], {
      env: { ...process.env, FOG_SERVER: origin }, stdout: 'inherit', stderr: 'inherit',
      ipc(msg: any) {
        if (msg.ready) return ready.resolve()
        const job = calls.get(msg.seq)!
        calls.delete(msg.seq)
        if (msg.error) job.reject(new Error(msg.error))
        else job.resolve(msg.result)
      },
    })
    procs.add(p)
    void p.exited.then(() => {
      const err = new Error(name + ' exited')
      ready.reject(err)
      calls.forEach((call) => call.reject(err))
    })
    await ready.promise
    const call = (op: string, ...args: any[]) => new Promise<any>((resolve, reject) => {
      const n = ++seq
      const timer = setTimeout(() => reject(new Error(name + ' timed out on ' + op)), 60_000)
      calls.set(n, { resolve: (v) => { clearTimeout(timer); resolve(v) }, reject: (e) => { clearTimeout(timer); reject(e) } })
      p.send({ seq: n, op, args })
    })
    return {
      call, stop: async () => { p.kill(); await p.exited },
      info: (g: string, peer?: string) => call('info', g, peer),
      wait: (g: string, label: string, test: (s: any) => boolean) => until(async () => test(await call('info', g)), name + ' ' + label),
    }
  }
  try {
    let server = await relay()
    // A run of its own: the relay limits how many accounts one address may create at a time.
    if (process.argv[2] === 'links') return await inviteLinks(launch)
    if (process.argv[2] === 'extras') return await extraFeatures(launch)
    let a = await launch('alice')
    const b = await launch('bob')
    let c = await launch('carol')
    const [alice, bob, carol] = await Promise.all([a, b, c].map((p) => p.call('register')))
    // Usernames are checked against the public log, and contacts compare their copies of it.
    await b.call('claim', 'bob_e2e')
    assert.deepEqual(await a.call('find', '@bob_e2e'), { id: bob, username: 'bob_e2e' })
    assert.deepEqual(await a.call('find', bob), { id: bob, username: 'bob_e2e' })
    await assert.rejects(a.call('find', '@nobody_e2e'), /not_found/)
    await c.call('showAnotherLog')
    for (const [p, id] of [[b, bob], [c, carol]] as const) {
      await a.call('chat', id)
      await a.call('say', id, 'Hi')
      await p.wait(alice, 'first message', (s) => s.texts?.includes('Hi'))
      await p.call('accept', alice)
      await p.call('say', alice, 'Hello')
      await a.wait(id, 'reply', (s) => s.texts.includes('Hello'))
    }
    await until(async () => (await a.call('directory')).alerts.length, 'different log noticed')
    assert.deepEqual((await a.call('directory')).alerts, [{ k: 'peer', peer: carol }])
    assert.deepEqual((await b.call('directory')).alerts, [])
    // The rest starts with strangers.
    for (const [p, id] of [[b, bob], [c, carol]] as const) await Promise.all([p.call('remove', alice), a.call('remove', id)])
    console.log('ok  usernames checked against the log, and a contact on another log noticed')
    await mainDevice(launch, a)
    await expiredFiles(dir, launch, a)
    await mediaBackup(dir, launch, a)
    const g = await a.call('create', 'Team', [bob, carol])
    for (const p of [b, c]) {
      await p.wait(g, 'invitation', (s) => s.group?.v === 1)
      await p.call('accept', g)
    }
    assert.equal(await a.call('leave', g), false)
    server.kill()
    await server.exited
    await a.wait(g, 'offline', (s) => s.conn !== 'online')
    await a.call('checkpoint', g)
    await a.call('change', g, { remove: [carol] })
    assert.ok((await a.info(g)).pending >= 2)
    // Simulate a crash between the durable enqueue and the local chat write.
    await a.call('loseChatWrite', g)
    await a.stop()
    server = await relay()
    a = await launch('alice')
    assert.equal(await a.call('register'), alice)
    assert.ok(!(await a.info(g)).group.members.includes(carol))
    await c.wait(g, 'removal after sender restart', (s) => s.group?.left)
    await b.wait(g, 'updated roster', (s) => s.group?.members.length === 2)
    await a.call('change', g, { add: [carol] })
    await c.wait(g, 'reinstate', (s) => s.group?.v === 3 && !s.group.left)
    assert.equal(await b.call('say', g, 'Welcome back'), 'sent')
    await c.wait(g, 'message after rejoin', (s) => s.texts.includes('Welcome back'))
    console.log('ok  offline removal, restart, reinvite and delivery')

    const mixed = await a.call('create', 'Mixed', [bob, carol])
    for (const p of [b, c]) {
      await p.wait(mixed, 'mixed invite', (s) => !!s.group)
      await p.call('accept', mixed)
    }
    // Bob has heard from an upgraded device of Carol's before. Alice has not.
    await c.call('legacy', bob)
    await c.call('say', mixed, 'Before upgrading')
    await a.wait(mixed, 'legacy message', (s) => s.texts.includes('Before upgrading'))
    await b.wait(mixed, 'legacy message', (s) => s.texts.includes('Before upgrading'))
    await a.call('change', mixed, { promote: bob })
    await b.wait(mixed, 'promoted on new client', (s) => s.group.admins?.includes(bob))
    await c.wait(mixed, 'retired on old client', (s) => s.group.left && !s.group.grant)
    assert.ok((await a.info(mixed)).awaiting.includes(carol))
    await a.call('say', mixed, 'Held through update')
    await b.wait(mixed, 'unaffected recipient', (s) => s.texts.includes('Held through update'))
    assert.deepEqual((await a.info(mixed)).last.pending, [carol])
    assert.ok(!(await c.info(mixed)).texts.includes('Held through update'))
    await b.call('change', mixed, { name: 'Newest proof' })
    await a.wait(mixed, 'delegated proof', (s) => s.name === 'Newest proof')
    // Wait for the old client to consume and ack even the updates it ignored.
    // Otherwise the relay itself can give the upgrade a fresh roster on boot.
    const inbox = new Database(join(dir, 'relay.db'), { readonly: true })
    try {
      await until(async () => !inbox.query('SELECT 1 FROM messages WHERE recipient = ? LIMIT 1').get(carol), 'legacy relay acks')
    } finally { inbox.close() }
    await c.stop()
    await a.call('hold', carol)
    c = await launch('carol')
    await c.call('register')
    await c.wait(mixed, 'waiting for proof', (s) => s.recovering)
    assert.equal(await b.call('say', mixed, 'While waiting'), 'sent')
    await c.wait(mixed, 'held until verified', (s) => s.waiting === 1 && !s.texts.includes('While waiting'))
    await a.call('release')
    await c.wait(mixed, 'automatic upgrade with proof signed by admin', (s) => !s.recovering && s.name === 'Newest proof' && !s.group.left && !s.waiting && s.texts.includes('Held through update') && s.texts.includes('While waiting'))
    await a.wait(mixed, 'upgrade acknowledgment', (s) => !s.last.pending.length && s.last.counts.delivered === 2)
    console.log('ok  mixed versions, recovered signed roster, waiting delivery and receipts')

    // Refuse one sealed request. Only that account should see another send
    // after the sender restarts, even if a receipt was lost.
    await a.call('fail', carol)
    assert.equal(await a.call('say', mixed, 'Partially sent'), 'failed')
    await b.wait(mixed, 'successful partial send', (s) => s.texts.includes('Partially sent'))
    assert.deepEqual((await a.info(mixed)).last.pending, [carol])
    assert.deepEqual((await a.call('attempts')).sort(), [bob, carol].sort())
    await a.stop()
    a = await launch('alice')
    await a.call('register')
    await c.wait(mixed, 'retry across restart', (s) => s.texts.includes('Partially sent'))
    await a.wait(mixed, 'both receipts', (s) => s.last.counts.delivered === 2 && !s.last.pending.length)
    assert.deepEqual(await a.call('attempts'), [carol])
    await a.call('change', mixed, { remove: [carol] })
    await c.wait(mixed, 'real removal', (s) => s.group.left)
    assert.deepEqual((await a.info(mixed)).last.recipients.sort(), [bob, carol].sort())
    console.log('ok  original recipients and partial send across restart')

    // When the owner transfers and immediately leaves, no current member may
    // have both the new software and the proof. The successor can still update.
    const handoff = await a.call('create', 'Successor', [carol])
    await c.wait(handoff, 'invitation for handoff', (s) => !!s.group)
    await c.call('accept', handoff)
    await c.call('legacy')
    await c.call('say', handoff, 'Ready')
    await a.wait(handoff, 'legacy member before handoff', (s) => s.texts.includes('Ready'))
    // The only roster 0.6 sees is the retirement at promotion, one version
    // earlier than the signed transfer it needs when it updates.
    await a.call('change', handoff, { promote: carol })
    await c.wait(handoff, 'handoff retirement', (s) => s.group.left && !s.group.grant)
    await a.call('change', handoff, { transfer: carol })
    assert.equal(await a.call('leave', handoff), true)
    await c.wait(handoff, 'departure before upgrade', (s) => s.group.gone?.includes(alice))
    await c.stop()
    c = await launch('carol')
    await c.call('register')
    await c.wait(handoff, 'ownership restored', (s) => s.group?.owner === carol && !s.group.left && s.group.members.length === 1)
    await a.wait(handoff, 'former owner remains out', (s) => s.group.left && !s.group.members.includes(alice))
    assert.ok((await c.info(mixed)).group.left)
    console.log('ok  successor upgrades after outgoing owner leaves')

    const thread = await a.call('thread', g, 'Plans')
    await b.wait(g, 'discussion thread', (s) => s.threads?.[thread]?.name === 'Plans')
    await a.call('change', g, { promote: bob })
    await b.wait(g, 'promotion', (s) => s.group?.admins?.includes(bob))
    await a.stop()
    await b.call('change', g, { name: 'Team 2' })
    await b.call('renameThread', g, thread, 'Admin plans')
    await c.wait(g, 'thread renamed by an admin', (s) => s.threads?.[thread]?.name === 'Admin plans')
    await c.wait(g, 'admin update', (s) => s.name === 'Team 2')
    a = await launch('alice')
    await a.call('register')
    await a.wait(g, 'admin update while offline', (s) => s.name === 'Team 2' && s.threads?.[thread]?.name === 'Admin plans')
    await a.call('change', g, { transfer: carol })
    await b.wait(g, 'handoff', (s) => s.group?.owner === carol)
    await c.wait(g, 'handoff', (s) => s.group?.owner === carol)
    await assert.rejects(a.call('change', g, { name: 'Not allowed' }))
    await c.call('change', g, { demote: bob })
    await b.wait(g, 'demotion', (s) => !s.group.admins.includes(bob))
    await assert.rejects(b.call('change', g, { name: 'Not allowed' }))
    console.log('ok  delegated edit with owner offline, transfer and revocation')

    const declined = await a.call('create', 'Unsolicited', [carol])
    await c.wait(declined, 'request', (s) => s.request)
    await a.call('change', declined, { transfer: carol })
    await c.wait(declined, 'handoff before accepting', (s) => s.group?.owner === carol && s.request)
    await c.call('remove', declined)
    assert.equal((await c.info(declined)).group, undefined)
    assert.equal((await c.info(declined)).pending, 0)

    const deleted = await a.call('create', 'Old group', [bob, carol])
    const delayed = await a.call('create', 'Delayed group', [bob])
    await c.wait(deleted, 'invite before deletion', (s) => !!s.group)
    await c.call('accept', deleted)
    await b.wait(delayed, 'original invite', (s) => !!s.group)
    await b.call('accept', delayed)
    server.kill()
    await server.exited
    for (const p of [a, c]) await p.wait(deleted, 'offline again', (s) => s.conn !== 'online')
    await c.call('remove', deleted)
    assert.ok((await c.info(deleted)).pending >= 1)
    await c.stop()
    await a.call('change', deleted, { name: 'Queued before the departure' })
    assert.equal(await a.call('say', delayed, 'Before invitation'), 'failed')
    await a.call('change', delayed, { add: [carol] })
    server = await relay()
    await a.wait(deleted, 'rename queued at relay', (s) => !s.pending)
    c = await launch('carol')
    assert.equal(await c.call('register'), carol)
    await a.wait(deleted, 'leave delivered after deletion', (s) => !s.group.members.includes(carol))
    await b.wait(delayed, 'pending message', (s) => s.texts.includes('Before invitation'))
    await c.wait(delayed, 'later invitation', (s) => !!s.group)
    assert.equal((await c.info(deleted)).group, undefined)
    assert.deepEqual((await c.info(delayed)).texts, [])
    await a.call('change', deleted, { add: [carol] })
    await c.wait(deleted, 'new request after voluntary departure', (s) => s.request && s.group && !s.group.left)
    await c.call('accept', deleted)
    console.log('ok  delayed chat deletion, voluntary rejoin and original audience on retry')

    // Exercise the public API with an isolated account and a restricted allowlist.
    const api = 'http://' + freeHost()
    const botDir = join(dir, 'bot')
    const bot = (op: string, ...args: string[]) => {
      const p = Bun.spawn([process.execPath, join(import.meta.dir, '../bot/main.ts'), op, '--dir', botDir, '--server', origin, '--port', new URL(api).port, ...args], {
        stdout: 'ignore', stderr: 'inherit',
      })
      procs.add(p)
      return p
    }
    assert.equal(await bot('init', '--name', 'Helper').exited, 0)
    const token = (await Bun.file(join(botDir, 'token')).text()).trim()
    const helper = bot('run', '--allow', [alice, bob].join(','))
    await until(async () => fetch(api + '/health').then(async (r) => (await r.json()).connected, () => false), 'bot API')
    const request = async (method: string, route: string, data?: unknown, status = 200) => {
      const response = await fetch(api + '/v1/' + route, { method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
      const result = await response.json()
      assert.equal(response.status, status, method + ' ' + route + ' ' + JSON.stringify(result))
      return result
    }
    const me = await request('GET', 'me')
    const created = await request('POST', 'groups', { name: 'Test bot', members: [alice, bob] })
    const route = 'chats/' + encodeURIComponent(created.id)
    assert.equal(created.owner, me.id)
    assert.equal((await request('POST', route + '/leave', {}, 409)).error, 'transfer_required')
    assert.deepEqual((await request('PATCH', route, { promote: bob })).admins, [bob])
    assert.deepEqual((await request('PATCH', route, { demote: bob })).admins, [])
    await request('PATCH', route, { promote: bob, transfer: alice }, 400)
    await request('PATCH', route, { add: [carol] }, 403)
    assert.equal((await request('PATCH', route, { transfer: alice })).owner, alice)
    await a.wait(created.id, 'bot handoff', (s) => s.group?.owner === alice)
    await a.call('accept', created.id)
    await request('PATCH', route, { name: 'No longer owner' }, 403)
    await a.call('change', created.id, { promote: me.id })
    await until(async () => (await request('GET', route)).admins.includes(me.id), 'bot promotion')
    await request('PATCH', route, { transfer: bob }, 403)
    await request('PATCH', route, { remove: [alice] }, 403)
    await request('PATCH', route, { name: 'Admin edit', remove: [bob] })
    await b.wait(created.id, 'bot removal', (s) => s.group?.left)
    await request('POST', route + '/leave')
    await a.wait(created.id, 'bot departure', (s) => s.group?.members.length === 1)
    helper.kill()
    await helper.exited
    console.log('ok  bot API, allowlist, owner guard and delegated permissions')

    const size = Number(process.env.FOG_GROUP_TEST_SIZE || MAX_GROUP)
    assert.ok(size >= 52 && size <= MAX_GROUP)
    const extras = offlineMembers(dir, size - 3)
    const big = await a.call('create', 'Large group', [bob, carol, ...extras.map((a) => a.id)])
    for (const p of [b, c]) {
      await p.wait(big, 'large group invite', (s) => s.group?.members.length === size)
      await p.call('accept', big)
    }
    assert.equal(await a.call('say', big, 'First'), 'sent')
    await c.wait(big, 'initial sender key message', (s) => s.texts.includes('First'))
    await until(async () => (await a.info(big, bob)).confirmed, 'sender key acknowledgement')
    const before = await a.info(big, bob)
    assert.equal(await a.call('say', big, 'Second'), 'sent')
    await b.wait(big, 'steady-state sender key message', (s) => s.texts.includes('Second'))
    const after = await a.info(big, bob)
    assert.ok(after.sealed > before.sealed && before.key === after.key, JSON.stringify([before, after].map(({ supported, wrapped, access, confirmed, sealed, key }) => ({ supported, wrapped, access, confirmed, sealed, same: key === after.key }))))
    await b.call('loseReceivingKeys', big)
    assert.equal(await a.call('say', big, 'Recover me'), 'sent')
    await b.wait(big, 'pairwise recovery after losing local keys', (s) => s.texts.includes('Recover me'))
    assert.equal(await a.call('say', big, 'Reprovision'), 'sent')
    await b.wait(big, 'fresh key distribution', (s) => s.texts.includes('Reprovision'))
    await until(async () => (await a.info(big, bob)).confirmed, 'new key acknowledgement')
    assert.equal(await a.call('say', big, 'Private', { only: bob }), 'sent')
    await b.wait(big, 'one-member delivery', (s) => s.texts.includes('Private'))
    console.log('ok ', size, 'members, initial distribution and sealed sender key delivery')

    const laptop = await launch('laptop')
    await b.call('link', await laptop.call('linkCode'))
    await laptop.call('linked')
    assert.equal((await laptop.info(big)).key, undefined)
    await b.call('alerts', big, 'mentions')
    await laptop.wait(big, 'linked mentions only', (s) => s.alerts === 'mentions')
    await laptop.call('mute', big, Date.now() + 60000)
    await b.wait(big, 'linked mute', (s) => s.alerts === 'mute')
    await b.call('mute', big, 0)
    await laptop.wait(big, 'linked unmute', (s) => s.alerts === 'mentions')
    await b.call('say', big, 'Message for Alice', { only: alice })
    await laptop.wait(big, 'linked private audience', (s) => s.last?.relayed && s.last.status === 'sent' && s.last.recipients.length === 1 && s.last.recipients[0] === alice)
    console.log('ok  linked notification preferences and private audience')
    assert.equal(await a.call('say', big, 'New device'), 'sent')
    await laptop.wait(big, 'distribution for newly linked device', (s) => s.texts.includes('New device'))
    const oldAccess = (await a.info(big, bob)).access
    await b.call('unlink', (await laptop.info(big)).device)
    await b.wait(big, 'unlink', (s) => s.devices === 1)
    await until(async () => (await a.info(big, bob)).access > oldAccess, 'updated sealed delivery key')
    const prior = (await a.info(big)).key
    assert.equal(await a.call('say', big, 'Device list changed'), 'sent')
    await b.wait(big, 'delivery after unlink', (s) => s.texts.includes('Device list changed'))
    assert.equal(await a.call('say', big, 'After unlink'), 'sent')
    await c.wait(big, 'rotation after unlink', (s) => s.texts.includes('After unlink'))
    const unlinkKey = (await a.info(big)).key
    assert.ok(unlinkKey && unlinkKey !== prior)
    await a.call('hold', carol)
    const rename = a.call('change', big, { name: 'Large group 2' })
    await b.wait(big, 'earlier roster delivery', (s) => s.name === 'Large group 2')
    assert.equal(await b.call('say', big, 'Racing reply'), 'sent')
    await c.wait(big, 'deferred reply', (s) => s.waiting === 1 && s.name === 'Large group' && !s.texts.includes('Racing reply'))
    await c.stop()
    c = await launch('carol')
    assert.equal(await c.call('register'), carol)
    assert.equal((await c.info(big)).waiting, 1)
    await a.call('release')
    await rename
    await c.wait(big, 'message racing the signed update', (s) => s.name === 'Large group 2' && !s.waiting && s.texts.includes('Racing reply'))
    console.log('ok  a reply that overtakes the signed roster survives a restart and arrives after verification')
    await a.call('change', big, { remove: [carol] })
    await c.wait(big, 'large group removal', (s) => s.group.left)
    assert.equal(await a.call('say', big, 'Rotated'), 'sent')
    await b.wait(big, 'new chain', (s) => s.texts.includes('Rotated'))
    assert.notEqual((await a.info(big)).key, unlinkKey)
    const broadcasts = ['First', 'Second', 'Recover me', 'Reprovision', 'New device', 'Device list changed', 'After unlink']
    assert.deepEqual((await c.info(big)).texts, [...broadcasts, 'Racing reply'])
    await verifyOffline(dir, extras, alice, big, [...broadcasts, 'Rotated'])
    console.log('ok  linked device provisioning, removal, key rotation and private delivery')
  } finally {
    for (const p of procs) if (p.exitCode === null && !p.signalCode) p.kill()
    await Promise.all([...procs].map((p) => p.exited))
    rmSync(dir, { recursive: true, force: true })
  }
}
