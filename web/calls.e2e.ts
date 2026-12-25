// bun calls.e2e.ts after building the release relay and WASM. Two real browsers (Chrome, with a fake
// camera and microphone) call each other through a disposable relay: the call connects, its frames are
// sealed, and it moves to a new network path when the one it was using goes away for good.
import assert from 'node:assert/strict'
import { createSocket, type Socket } from 'node:dgram'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright-core'
import { createServer } from 'vite'

const freePort = () => {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const { port } = l
  l.stop(true)
  return port
}
const dir = mkdtempSync(join(tmpdir(), 'fog-calls-'))
const [relayPort, webPort] = [freePort(), freePort()]
const origin = `http://127.0.0.1:${webPort}`
const target = process.env.CARGO_TARGET_DIR || join(import.meta.dir, '../target')
const relay = Bun.spawn([join(target, 'release/fog-server')], {
  env: { FOG_ADDR: `127.0.0.1:${relayPort}`, FOG_DB: join(dir, 'relay.db'), FOG_BLOBS: join(dir, 'blobs'), FOG_POW_BITS: '3', FOG_STUN: 'off', FOG_CORS_ORIGINS: origin },
  stdout: 'ignore', stderr: 'ignore',
})
process.env.VITE_FOG_SERVER = `http://127.0.0.1:${relayPort}`
const web = await createServer({ root: import.meta.dir, logLevel: 'error', server: { host: '127.0.0.1', port: webPort, strictPort: true, hmr: false } })
await web.listen()
const browser = await chromium.launch({ channel: 'chrome', args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] })

// Call packets go through UDP forwarders of ours, so the test can take the network away: each address a
// browser is told about leads to a forwarder. (Chrome's own packet loss emulation doesn't reach WebRTC.)
const paths = new Set<Socket>()
async function forwarder(ip: string, port: number) {
  const front = createSocket('udp4')
  const backs = new Map<string, Socket>()
  paths.add(front)
  front.on('message', (data, from) => {
    const key = `${from.address}:${from.port}`
    let back = backs.get(key)
    if (!back) {
      backs.set(key, (back = createSocket('udp4')))
      paths.add(back)
      back.on('message', (d) => paths.has(front) && front.send(d, from.port, from.address))
      back.bind(0, ip)
    }
    back.send(data, port, ip)
  })
  await new Promise<void>((done) => front.bind(0, ip, done))
  return front.address().port
}
/** The network they were on is gone. Connections made from here on get new paths, which work. */
function cut() {
  const old = [...paths]
  paths.clear()
  old.forEach((s) => s.close())
}
async function reroute(sdp: string) {
  const out: string[] = []
  for (const line of sdp.split('\r\n')) {
    const m = /^(a=candidate:\S+ \d+ udp \d+) (\d+\.\d+\.\d+\.\d+) (\d+) (typ host.*)$/i.exec(line)
    if (m) out.push(`${m[1]} ${m[2]} ${await forwarder(m[2], Number(m[3]))} ${m[4]}`)
    else if (!line.startsWith('a=candidate')) out.push(line)
  }
  return out.join('\r\n')
}

/** Runs in the page, before the app: remember its connections, and what the sealing worker reports. */
const spy = `
  window.conns = []; window.worked = new Set()
  const PC = RTCPeerConnection
  window.RTCPeerConnection = class extends PC { constructor(...a) { super(...a); conns.push(this) }
    async setRemoteDescription(d) { return super.setRemoteDescription({ type: d.type, sdp: await reroute(d.sdp) }) } }
  const W = Worker
  window.Worker = class extends W { constructor(...a) { super(...a); this.addEventListener('message', (e) => worked.add(String(e.data).split('.').at(-1))) } }
`
async function open(name: string) {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] })
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  await page.exposeFunction('reroute', reroute)
  page.on('pageerror', (e) => console.error(name, e.message))
  await page.addInitScript(spy)
  await page.goto(origin + '/app/')
  /** The app's own modules, as the page has them loaded. */
  const run = <T = any>(code: string) => page.evaluate<T>(`(async () => { const fog = await import('/src/fog.ts'); ${code} })()`)
  await page.getByText('Create', { exact: false }).first().waitFor()
  const id = await run<string>(`
    const { new_mnemonic } = await import('/src/core/fog_core.js')
    await fog.createAccount(new_mnemonic()); fog.skipUsername()
    fog.updateSettings({ relayCalls: false, lockPrompted: true })
    return fog.getState().me.id`)
  return {
    page, run, id,
    media: () => page.evaluate(async () => {
      const w = window as any
      const pc = w.conns.at(-1) as RTCPeerConnection
      const r = { state: pc.connectionState, frames: 0, audio: 0, ufrag: /ice-ufrag:(\S+)/.exec(pc.localDescription?.sdp ?? '')?.[1], sealed: [...w.worked].sort().join() }
      ;(await pc.getStats()).forEach((s: any) => {
        if (s.type !== 'inbound-rtp') return
        if (s.kind === 'video') r.frames += s.framesDecoded ?? 0
        else r.audio += s.packetsReceived ?? 0
      })
      return r
    }),
  }
}
type Side = Awaited<ReturnType<typeof open>>
async function until(check: () => Promise<unknown>, label: string, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await Bun.sleep(100)
  }
  throw new Error('Timed out waiting for ' + label)
}
const sees = (p: Page, text: string | RegExp) => p.getByText(text).first().isVisible()
/** Picture and sound from the other side keep arriving. */
async function flowing(s: Side, label: string, ms?: number) {
  await until(() => s.page.evaluate(() => (window as any).conns.length), 'a connection')
  const from = await s.media()
  await until(async () => {
    const m = await s.media()
    return m.frames > from.frames + 5 && m.audio > from.audio + 20
  }, label, ms)
}

try {
  const [a, b] = await Promise.all([open('alice'), open('bob')])
  await a.run(`fog.startChat('${b.id}'); await fog.sendMessage('${b.id}', 'Hi')`)
  await until(() => b.run(`return !!fog.getState().chats['${a.id}']`), 'first message')
  await b.run(`fog.acceptRequest('${a.id}'); await fog.sendMessage('${a.id}', 'Hello')`)
  await until(() => a.run(`return !!fog.getState().people['${b.id}']?.ak`), 'reply')

  await a.run(`const call = await import('/src/call.ts'); await call.startCall('${b.id}', true)`)
  await b.page.getByRole('button', { name: /^(Accept|Answer)/ }).first().click()
  await Promise.all([flowing(a, 'media to the caller'), flowing(b, 'media to the callee')])
  for (const s of [a, b]) assert.equal((await s.media()).sealed, 'dec,enc', 'frames go through the sealing worker, both ways')
  console.log('ok  a video call connects, and its frames are sealed')

  const before = await a.media()
  cut()
  await Promise.all([a, b].map((s, i) => until(() => sees(s.page, 'Reconnecting…'), (i ? 'the callee' : 'the caller') + ' to notice')))
  await Promise.all([flowing(a, 'media back to the caller', 30_000), flowing(b, 'media back to the callee', 30_000)])
  assert.notEqual((await a.media()).ufrag, before.ufrag, 'on a new path')
  await until(async () => !(await sees(a.page, 'Reconnecting…')) && !(await sees(b.page, 'Reconnecting…')), 'both to be back')
  console.log('ok  the call moves to a new path when its network goes away')

  await a.page.mouse.move(300, 300) // brings the controls back
  await a.page.getByRole('button', { name: 'End', exact: true }).click()
  await until(() => b.run(`return fog.getState().chats['${a.id}'].messages.some((m) => m.sys?.k === 'call' && m.sys.call.dur > 5)`), 'the call record')
  console.log('ok  hanging up ends it on both sides')
} finally {
  await browser.close()
  await web.close()
  relay.kill()
  await relay.exited
  rmSync(dir, { recursive: true, force: true })
}
process.exit(0)
