import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { connect, waitFor } from '@stacksjs/testing/browser'
import { createAndroidEmulator } from 'craft-native/android'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'

const [apk, databasePath, artifactsDirectory] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
assert(apk && databasePath && artifactsDirectory && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')

const origin = 'http://localhost:47227'
const packageName = 'org.tipami.app'
const activity = `${packageName}/.MainActivity`
const recordingPath = 'files/craft-location-recording.jsonl'

using database = new Database(databasePath, { readonly: true })
const assignment = database.query<{
  courier_id: number
  email: string
  route_id: number
  tracking_token: string
}, []>(`
  SELECT c.id AS courier_id, u.email, r.id AS route_id, o.tracking_token
  FROM couriers c JOIN users u ON u.id = c.user_id
  JOIN delivery_routes r ON r.courier_id = c.id
  JOIN delivery_stops s ON s.delivery_route_id = r.id AND s.type = 'pickup'
  JOIN orders o ON o.id = s.order_id
  WHERE c.name = 'Rosa Delgado' AND r.status = 'planned'
  ORDER BY r.id LIMIT 1
`).get()
assert(assignment, 'The seeded courier must have a delivery to pick up')

const emulator = await createAndroidEmulator({
  sdkRoot: sdk,
  sdkmanager: resolve(sdk, 'cmdline-tools/latest/bin/sdkmanager'),
  avdmanager: resolve(sdk, 'cmdline-tools/latest/bin/avdmanager'),
  image: 'system-images;android-35;google_apis;x86_64',
  acceleration: 'hardware',
  virtualCpus: 3,
  memoryMb: 3072,
  artifactsDirectory,
})
const sessions: Awaited<ReturnType<typeof connect>>[] = []

async function adb(...args: string[]): Promise<string> {
  const child = Bun.spawn([emulator.adb, '-s', emulator.serial, ...args], {
    env: emulator.env,
    stdout: 'pipe',
    stderr: 'pipe',
    signal: AbortSignal.timeout(60_000),
  })
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  assert.equal(status, 0, `adb ${args.join(' ')}: ${stderr || stdout}`)
  return stdout.trim()
}

async function openWebView() {
  await adb('shell', 'am', 'start', '-W', '-n', activity)
  const pid = await waitFor(async () => adb('shell', 'pidof', '-s', packageName).catch(() => ''), 25_000, { label: 'Tipami process' })
  await adb('forward', 'tcp:47229', `localabstract:webview_devtools_remote_${pid}`)
  const target = await waitFor(async () => {
    try {
      const response = await fetch('http://127.0.0.1:47229/json/list', { signal: AbortSignal.timeout(2_000) })
      const pages = await response.json() as Array<{ url: string, webSocketDebuggerUrl: string }>
      return pages.find(page => page.url.startsWith(`${origin}/`))?.webSocketDebuggerUrl
    }
    catch {
      return undefined
    }
  }, 45_000, { label: 'Tipami WebView at the isolated storefront' })
  const session = await connect(target)
  sessions.push(session)
  return session
}

let web: Awaited<ReturnType<typeof openWebView>>
const text = (value: string) => waitFor(
  () => web.evaluate<boolean>(`document.body?.innerText.includes(${JSON.stringify(value)})`),
  25_000,
  { label: value },
)
async function tap(selector: string, label?: string) {
  const point = await waitFor(() => web.evaluate<{ x: number, y: number } | null>(`(() => {
    const label = ${JSON.stringify(label ?? null)}
    const control = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
      element => (label === null || element.textContent.trim() === label)
        && element.getClientRects().length && !element.matches(':disabled, [aria-disabled="true"]'),
    )
    if (!control) return null
    control.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
    const bounds = control.getBoundingClientRect()
    const x = bounds.x + bounds.width / 2
    const y = bounds.y + bounds.height / 2
    if (!control.contains(document.elementFromPoint(x, y))) return null
    return { x, y }
  })()`), 25_000, { label: label ?? selector })

  await web.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
  await web.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}
const press = (label: string, selector = 'button') => tap(selector, label)

async function account() {
  await tap('a#account-link')
  await waitFor(() => web.evaluate<boolean>('location.pathname === "/account"'), 25_000, { label: 'Account page' })
}

async function checkSecureSession() {
  const storage = await web.evaluate<{ platform: string, visitor: boolean, bearer: boolean }>(`({
    platform: globalThis.craft?.platform,
    visitor: Object.keys(localStorage).some(key => /^(?:smakelo|tipami)\\.visitor$/.test(key)),
    bearer: Object.keys(localStorage).some(key => /^(?:smakelo|tipami)\\.auth$|^secure_tipami\\.session:/.test(key))
  })`)
  assert.deepEqual(storage, { platform: 'android', visitor: true, bearer: false })
}

type Fix = { latitude: number, longitude: number, timestamp: number }
const route = assignment.route_id
const courier = assignment.courier_id
const matchingFix = database.query<{ count: number }, [number, number, string, number, number]>(`
  SELECT count(*) AS count FROM courier_pings
  WHERE delivery_route_id = ? AND courier_id = ? AND recorded_at = ?
    AND latitude = ? AND longitude = ?
`)
const routePingCount = database.query<{ count: number }, [number]>('SELECT count(*) AS count FROM courier_pings WHERE delivery_route_id = ?')
const gps = (lat: number, lon: number) => adb('emu', 'geo', 'fix', String(lon), String(lat), '0', '8')

async function recordedFix(lat: number, lon: number) {
  const raw = await adb('exec-out', 'run-as', packageName, 'cat', recordingPath).catch(() => '')
  return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as Fix)
    .find(fix => Math.abs(fix.latitude - lat) < 0.00002 && Math.abs(fix.longitude - lon) < 0.00002)
}

function countFix(fix: Fix) {
  return matchingFix.get(route, courier, new Date(Math.floor(fix.timestamp)).toISOString(), fix.latitude, fix.longitude)!.count
}

async function grantLocation() {
  const deviceUi = '/data/local/tmp/tipami-permission.xml'
  const button = await waitFor(async () => {
    await adb('shell', 'uiautomator', 'dump', deviceUi)
    const ui = await adb('exec-out', 'cat', deviceUi)
    return ui.match(/resource-id="[^"]*permission_allow_foreground_only_button"[^>]+bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)
  }, 25_000, { label: 'Android foreground location permission prompt' })
  const [left, top, right, bottom] = button.slice(1).map(Number)
  assert(left !== undefined && top !== undefined && right !== undefined && bottom !== undefined)
  await adb('shell', 'input', 'tap', String(Math.round((left + right) / 2)), String(Math.round((top + bottom) / 2)))
}

try {
  await adb('reverse', 'tcp:47227', 'tcp:47227')
  await adb('install', apk)
  web = await openWebView()
  await account()
  for (const [selector, value] of [
    ['input[type=email]', assignment.email],
    ['input[type=password]', DEMO_PASSWORD],
  ] as const) {
    await tap(selector)
    await waitFor(() => web.evaluate<boolean>(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`), 10_000, { label: `Focused ${selector}` })
    await web.send('Input.insertText', { text: value })
    await waitFor(() => web.evaluate<boolean>(`document.querySelector(${JSON.stringify(selector)}).value.length === ${value.length}`), 10_000, { label: `Filled ${selector}` })
  }
  await tap('form:has(input[type=email]) button[type=submit]')
  await text('Sign out')
  await checkSecureSession()
  web.disconnect()
  await adb('shell', 'am', 'force-stop', packageName)
  web = await openWebView()
  await text('Rosa')
  await account()
  await text('Sign out')
  await checkSecureSession()
  console.log('Courier sign-in survived a full relaunch without a WebView bearer.')

  await press('Courier', 'a')
  await text('Rosa Delgado')
  await press('On my way')
  await text('Picked it up')
  await gps(34.0257, -118.4917)
  await press('Share position')
  await grantLocation()
  await text('Records while the app is in the background and syncs when you return.')
  await waitFor(() => routePingCount.get(route)!.count > 0, 25_000, { label: 'Foreground delivery-route ping' })

  // Exercise an offline sample so a live watch request cannot stand in for backfill.
  await web.send('Network.enable')
  const link = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 }
  await web.send('Network.emulateNetworkConditions', { ...link, offline: true })
  await adb('shell', 'input', 'keyevent', 'KEYCODE_HOME')
  await waitFor(() => web.evaluate<boolean>('document.visibilityState === "hidden"'), 20_000, { label: 'Backgrounded Tipami app' })
  await gps(34.0265, -118.4898)
  const background = await waitFor(() => recordedFix(34.0265, -118.4898), 25_000, { label: 'Native background GPS fix' })
  assert.equal(countFix(background), 0)
  await web.send('Network.emulateNetworkConditions', { ...link, offline: false })
  await adb('shell', 'am', 'start', '-W', '-n', activity)
  await waitFor(() => countFix(background) === 1, 12_000, { label: 'Original background coordinates and timestamp delivered exactly once on resume' })
  console.log('The offline background fix reached the active delivery once after resume.')

  await press('Stop sharing')
  await text('Position not shared')
  await waitFor(async () => {
    const files = await adb('shell', 'run-as', packageName, 'ls', 'files')
    return !files.split('\n').includes('craft-location-recording.jsonl')
  }, 15_000, { label: 'Acknowledged and cleared native recording' })
  const stoppedAt = routePingCount.get(route)!.count
  await gps(34.0315, -118.4838)
  await Bun.sleep(5500)
  assert.equal(routePingCount.get(route)!.count, stoppedAt, 'No GPS reports should arrive after Stop sharing')
  await press('Picked it up')
  await press('On my way')
  await press('Handed it over')
  await waitFor(async () => {
    const response = await fetch(`${origin}/api/orders/track/${assignment.tracking_token}`)
    return response.ok && (await response.json()).data.status === 'DELIVERED'
  }, 20_000, { label: 'Delivered status in the buyer tracking API' })
  console.log('Courier stopped sharing, completed the handoff, and buyer tracking confirmed delivery.')

  const trackingLink = `tipami://track?code=${encodeURIComponent(assignment.tracking_token)}`
  await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', trackingLink, packageName)
  await waitFor(() => web.evaluate<boolean>(`
    location.pathname === '/track' && new URLSearchParams(location.search).get('code') === ${JSON.stringify(assignment.tracking_token)}
  `), 20_000, { label: 'Matching order tracking page opened from the Android link' })
  await text('Delivered')
  console.log('The Android order link opened the delivered order in Tipami.')
}
catch (error) {
  await Bun.write(resolve(artifactsDirectory, 'device-log.txt'), await adb('logcat', '-d', '-t', '1000').catch(String))
  throw error
}
finally {
  for (const session of sessions)
    session.disconnect()
  await emulator.dispose()
}
