// bun appearance.e2e.ts after building the release relay and WASM. A phone-sized Chrome with real touches:
// themes, chat backgrounds (and that their photos are cleaned up), and the swipes that close things.
// FOG_CHROME: use this browser instead of the installed Chrome.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const freePort = () => {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const { port } = l
  l.stop(true)
  return port
}
const dir = mkdtempSync(join(tmpdir(), 'fog-look-'))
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
const browser = await chromium.launch(process.env.FOG_CHROME ? { executablePath: process.env.FOG_CHROME } : { channel: 'chrome' })

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: 'light', locale: 'en-US' })
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const run = <T = any>(code: string) => page.evaluate<T>(`(async () => { const fog = await import('/src/fog.ts'); ${code} })()`)
  const until = async (check: () => Promise<unknown>, label: string) => {
    for (const end = Date.now() + 8000; Date.now() < end; await Bun.sleep(50)) if (await check()) return
    throw new Error('Timed out waiting for ' + label)
  }
  const cdp = await context.newCDPSession(page)
  /** One finger from a to b. */
  const swipe = async (x: number, y: number, x2: number, y2: number) => {
    const at = (type: string, x?: number, y?: number) => cdp.send('Input.dispatchTouchEvent', { type: type as 'touchStart', touchPoints: x === undefined ? [] : [{ x, y: y! }] })
    await at('touchStart', x, y)
    for (let i = 1; i <= 8; i++) (await at('touchMove', x + ((x2 - x) * i) / 8, y + ((y2 - y) * i) / 8), await Bun.sleep(16))
    await at('touchEnd')
    await page.waitForTimeout(350)
  }
  const panels = () => page.locator('[data-drawer]').count()
  const files = () => run<string[]>(`return [...await (await import('/src/db.ts')).storedFiles()]`)
  const html = (name: string) => page.evaluate((n) => document.documentElement.dataset[n], name)

  await page.goto(origin + '/app/')
  await page.getByText('Create', { exact: false }).first().waitFor()
  // Two people who exist only as ids: enough for a chat list.
  const [ann, ben] = await run<string[]>(`
    const { new_mnemonic, Account } = await import('/src/core/fog_core.js')
    await fog.createAccount(new_mnemonic()); fog.skipUsername()
    fog.updateSettings({ lockPrompted: true, seenRelease: fog.RELEASE })
    const { kv } = await import('/src/db.ts')
    const ids = ['Ann', 'Ben'].map(() => Account.create(new_mnemonic(), Date.now()).id)
    for (const [i, id] of ids.entries()) await kv('chat:' + id, { id, unread: 0, messages: [{ id: 'm' + i, mine: false, text: 'Hello ' + i, ts: Date.now() - i * 1000, seen: true }] })
    await kv('chat-index', ids.join('\\n')); await kv('people', { [ids[0]]: { name: 'Ann' }, [ids[1]]: { name: 'Ben' } })
    return ids`)
  await page.reload()
  const row = (name: string) => page.locator('[data-row]', { hasText: name })
  await row('Ann').waitFor()

  // ---------- themes ----------
  await page.getByLabel('Settings').click()
  await page.getByText('Theme and chat background').click()
  await page.getByRole('radio', { name: 'Black' }).click()
  await page.getByRole('radio', { name: 'Sea' }).click()
  assert.deepEqual([await html('theme'), await html('oled'), await html('accent')], ['dark', 'true', 'sea'])
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(0, 0, 0)', 'black is really black')
  assert.equal(await page.locator('meta[name=theme-color]').getAttribute('content'), '#000000')
  await page.getByRole('radio', { name: 'System' }).click()
  assert.deepEqual([await html('theme'), await html('oled')], ['light', 'false'], 'black only applies to dark mode')
  await page.emulateMedia({ colorScheme: 'dark' })
  await until(async () => (await html('oled')) === 'true', 'black to follow the system into dark mode')
  console.log('ok  themes and colors apply, and follow the system')

  // ---------- swiping panels away ----------
  await page.waitForTimeout(300)
  assert.equal(await panels(), 2, 'Settings stays under its panel')
  await swipe(60, 700, 340, 705)
  assert.equal(await panels(), 1, 'a swipe goes back to Settings')
  await swipe(200, 300, 205, 200)
  assert.equal(await panels(), 1, 'scrolling does not')
  await swipe(120, 32, 380, 36) // (not from a text box: those keep their own gestures)
  assert.equal(await panels(), 0, 'and another one to the chats')
  console.log('ok  swiping right goes back one panel at a time')

  // ---------- chat rows ----------
  await swipe(60, 105, 200, 108)
  assert.equal(await run(`return fog.getState().chats['${ann}'].markedUnread`), true, 'swiping right marks as unread')
  assert.equal(await run(`return fog.getState().active`), null, 'without opening the chat')
  await swipe(300, 105, 270, 106)
  assert.ok(!(await run(`return fog.getState().chats['${ann}'].archived`)), 'a short swipe does nothing')
  await swipe(300, 105, 160, 108)
  assert.equal(await run(`return fog.getState().chats['${ann}'].archived`), true, 'swiping left archives')
  await run(`fog.archiveChat('${ann}', false)`)
  console.log('ok  chat rows swipe to archive and to mark unread')

  // ---------- backgrounds ----------
  const png = Buffer.from(await page.evaluate(() => {
    const c = document.createElement('canvas')
    c.width = 60; c.height = 90
    c.getContext('2d')!.fillRect(0, 0, 60, 90)
    return c.toDataURL('image/png').split(',')[1]
  }), 'base64')
  const photo = { name: 'wall.png', mimeType: 'image/png', buffer: png }
  const wall = (id: string) => run(`return fog.wallOf(fog.getState().settings, '${id}')`)
  await row('Ann').tap()
  await page.locator('main header button', { hasText: 'Ann' }).click()
  await page.getByText('Chat background').click()
  await page.locator('[role=dialog] input[type=file]').setInputFiles(photo)
  await until(async () => (await wall(ann)).k === 'photo', 'the photo')
  assert.equal((await wall(ben)).k, 'fog', 'other chats keep theirs')
  assert.equal((await files()).length, 1)
  assert.deepEqual((await run(`return (await fog.storageUse()).unused`)), [], 'the photo is not a leftover file')
  await page.getByText('Dim').waitFor() // the sheet grows by the photo's options
  await page.waitForTimeout(300)
  await swipe(195, (await page.getByRole('dialog').boundingBox())!.y + 20, 195, 800)
  assert.equal(await page.getByRole('dialog').count(), 0, 'pulling a dialog down closes it')
  await page.getByText('Search this chat').click()
  await page.getByPlaceholder('Search this chat').waitFor()
  assert.equal(await panels(), 0, 'searching closes the info panel')

  await page.reload()
  await row('Ben').waitFor()
  assert.equal((await wall(ann)).k, 'photo', 'it survives a restart')
  await row('Ann').tap()
  await page.locator('main [data-wall=photo] img').waitFor()
  await run(`fog.setWall({ k: 'dusk' }, '${ann}')`)
  await until(async () => !(await files()).length, 'a replaced photo to be deleted')
  await run(`await fog.setWallPhoto(new File([Uint8Array.fromBase64('${png.toString('base64')}')], 'a.png', { type: 'image/png' }), '${ann}'); await fog.deleteChat('${ann}')`)
  await until(async () => !(await files()).length, "a deleted chat's photo to be deleted")
  assert.deepEqual(await run(`return fog.getState().settings.walls`), {})
  await run(`await fog.setWallPhoto(new File(['not a photo'], 'a.png', { type: 'image/png' }))`)
  assert.deepEqual([(await wall(ben)).k, (await files()).length], ['fog', 0], 'a broken photo changes nothing')
  console.log('ok  chat backgrounds: per chat, kept, and cleaned up')

  // ---------- locked ----------
  const restarted = async (label: string) => {
    await page.reload()
    await until(() => run(`return fog.getState().phase === 'unlock'`), label)
    return [await html('theme'), await html('oled'), await html('accent')]
  }
  await run(`await (await import('/src/db.ts')).enableLock('correct horse')`)
  assert.deepEqual(await restarted('the lock screen'), ['dark', 'true', 'sea'], 'the lock screen has the theme, while settings are still encrypted')
  await page.evaluate(() => localStorage.setItem('fog-look', '{"theme":"nope","accent":"__proto__","oled":1}'))
  assert.deepEqual(await restarted('the lock screen again'), ['dark', 'false', 'amber'], 'a damaged saved theme is ignored')
  console.log('ok  the lock screen is themed too')
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
  await web.close()
  relay.kill()
  rmSync(dir, { recursive: true, force: true })
}
process.exit(0)
