import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { waitFor } from '@stacksjs/testing/browser'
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

async function adb(...args: string[]): Promise<string> {
  const child = Bun.spawn([emulator.adb, '-s', emulator.serial, ...args], {
    env: emulator.env,
    stdout: 'pipe',
    stderr: 'pipe',
    signal: AbortSignal.timeout(60_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  const failure = args.includes('text') ? 'shell input text failed' : `${args.join(' ')}: ${stderr || stdout}`
  assert.equal(code, 0, `adb ${failure}`)
  return stdout.trim()
}

type Node = Record<string, string>
const deviceUi = '/data/local/tmp/tipami-courier.xml'

async function uiNodes(): Promise<Node[]> {
  try {
    await adb('shell', 'uiautomator', 'dump', deviceUi)
    const xml = await adb('exec-out', 'cat', deviceUi)
    return Array.from(xml.matchAll(/<node\s+([^>]+)>/g), ([, attributes]) =>
      Object.fromEntries(Array.from(attributes!.matchAll(/([\w:-]+)="([^"]*)"/g), match => [match[1]!, match[2]!])))
  }
  catch {
    return []
  }
}

function matching(label: string) {
  return (node: Node) => node.text === label || node['content-desc'] === label || node['resource-id'] === label
}

function bounds(node: Node): [number, number, number, number] {
  const points = node.bounds?.match(/\d+/g)?.map(Number)
  assert(points?.length === 4, 'Expected a visible native control')
  return [points[0]!, points[1]!, points[2]!, points[3]!]
}

async function tapNode(node: Node) {
  const [left, top, right, bottom] = bounds(node)
  await adb('shell', 'input', 'tap', String(Math.round((left + right) / 2)), String(Math.round((top + bottom) / 2)))
}

async function visible(label: string) {
  return waitFor(async () => (await uiNodes()).find(matching(label)), 35_000, { label })
}

async function answerLocationPermission(button: string) {
  const choice = await waitFor(async () => (await uiNodes()).find(node =>
    node['resource-id']?.endsWith(`:id/permission_${button}_button`),
  ), 30_000, { label: `Android location permission ${button} button` })
  await tapNode(choice)
}

async function press(label: string, scroll?: 'up' | 'down') {
  let remaining = scroll ? 4 : 0
  const node = await waitFor(async () => {
    const nodes = await uiNodes()
    const target = nodes.find(node => matching(label)(node) && node.enabled === 'true')
    if (target)
      return target
    const area = nodes.find(node => node.scrollable === 'true')
    if (area && remaining > 0) {
      remaining--
      const [left, top, right, bottom] = bounds(area)
      const x = String(Math.round((left + right) / 2))
      const start = String(Math.round(top + (bottom - top) * 0.75))
      const end = String(Math.round(top + (bottom - top) * 0.3))
      await adb('shell', 'input', 'swipe', x, scroll === 'down' ? start : end, x, scroll === 'down' ? end : start, '350')
    }
    return undefined
  }, 35_000, { label })
  await tapNode(node)
}

async function open(path: string) {
  await adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', `tipami://${path}`, '-p', packageName)
}

async function accountInput(id: 'native-account-email' | 'native-account-password', value: string) {
  const matchesField = (node: Node) => node.class === 'android.widget.EditText' && node.package === packageName
    && node['resource-id'] === id && node.enabled === 'true'
  const field = await waitFor(async () => (await uiNodes()).find(matchesField), 25_000, { label: id })
  await tapNode(field)
  await waitFor(async () => (await uiNodes()).find(node => matchesField(node) && node.focused === 'true'),
    15_000, { label: `${id} has keyboard focus` })
  // Android timestamps an entire input text command at once. Send each key
  // separately so the platform receives a fresh timestamp for each edit.
  for (const character of value) {
    const key = character === ' ' ? '%s' : character
    await adb('shell', 'input', 'text', `'${key.replaceAll("'", "'\\''")}'`)
  }
  if (id === 'native-account-email') {
    await waitFor(async () => (await uiNodes()).find(node => matchesField(node) && node.text === value),
      15_000, { label: 'Native email field contains the fixture address' })
  }
  const keyboard = await adb('shell', 'dumpsys', 'input_method')
  if (/m(?:IsInputViewShown|InputShown)=true/.test(keyboard))
    await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK')
}

type LoginInputMatch = { emailMatchesFixture: boolean, passwordMatchesFixture: boolean }
let issuedBearer: string | undefined
let loginStatus: number | undefined
let loginInput: LoginInputMatch | undefined
let unavailable = false
let refusedUploads = 0
const courierTraffic: Array<{
  time: string
  path: string
  status: number
  accepted?: number
  rejected?: number
  csrfCookie?: boolean
  loginInput?: LoginInputMatch
}> = []
// Keep the app on its normal origin. Inject a temporary outage at the device
// transport so a pooled connection cannot reach the API during the replay check.
const upstream = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const incoming = new URL(request.url)
    if (unavailable) {
      if (incoming.pathname.endsWith('/pings'))
        refusedUploads++
      return new Response(null, { status: 503 })
    }
    const headers = new Headers(request.headers)
    headers.delete('connection')
    headers.set('accept-encoding', 'identity')
    const login = incoming.pathname === '/login' && request.method === 'POST'
    const body = request.body ? await request.arrayBuffer() : undefined
    if (login) {
      const credentials = await new Response(body).json().catch(() => null)
      loginInput = {
        emailMatchesFixture: credentials?.email === assignment.email,
        passwordMatchesFixture: credentials?.password === DEMO_PASSWORD,
      }
    }
    const response = await fetch(new URL(incoming.pathname + incoming.search, origin), {
      method: request.method,
      headers,
      body,
      redirect: 'manual',
    })
    if (['/api/me', '/api/csrf', '/login', '/api/account/link'].includes(incoming.pathname) || incoming.pathname.endsWith('/pings')) {
      const receipt = incoming.pathname.endsWith('/pings') ? (await response.clone().json().catch(() => null))?.data : undefined
      const csrfCookie = incoming.pathname === '/api/csrf' ? response.headers.has('set-cookie') : undefined
      courierTraffic.push({ time: new Date().toISOString(), path: incoming.pathname, status: response.status, accepted: receipt?.accepted, rejected: receipt?.rejected, csrfCookie, loginInput: login ? loginInput : undefined })
    }
    if (login) {
      if (response.ok)
        issuedBearer = (await response.clone().json()).access_token
      loginStatus = response.status
    }
    return response
  },
})

async function checkSecureSession() {
  assert(issuedBearer, 'The native Account screen did not receive a session')
  const encrypted = await adb('exec-out', 'run-as', packageName, 'cat', 'shared_prefs/craft_secure_prefs.xml')
  assert(encrypted.includes('__androidx_security_crypto_encrypted_prefs_key_keyset__'), 'Missing native encrypted store')
  assert(!encrypted.includes(issuedBearer), 'Bearer was found in plaintext in the native encrypted store')
  const preferences = await adb('exec-out', 'run-as', packageName, 'cat', 'shared_prefs/craft-native-storage.xml').catch(() => '')
  assert(!preferences.includes(issuedBearer), 'Bearer was found in plaintext in native app preferences')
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
  return raw.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line) as Fix }
    catch { return undefined }
  }).find(fix => fix && Math.abs(fix.latitude - lat) < 0.00002 && Math.abs(fix.longitude - lon) < 0.00002)
}

function countFix(fix: Fix) {
  return matchingFix.get(route, courier, new Date(Math.floor(fix.timestamp)).toISOString(), fix.latitude, fix.longitude)!.count
}

try {
  await adb('reverse', 'tcp:47227', `tcp:${upstream.port}`)
  await adb('install', apk)
  await open('account')
  await accountInput('native-account-email', assignment.email)
  await accountInput('native-account-password', DEMO_PASSWORD)
  await press('Sign in')
  await waitFor(() => loginStatus, 30_000, { label: 'Native sign-in response from the storefront' })
  assert(loginInput?.emailMatchesFixture, 'Native Account submitted an email different from the courier fixture')
  assert(loginInput?.passwordMatchesFixture, 'Native Account submitted a password different from the courier fixture')
  assert(issuedBearer, `The isolated storefront returned HTTP ${loginStatus} without a session`)
  await visible('Sign out')
  await checkSecureSession()
  await press('Deutsch', 'down')
  await visible('Konto')
  await adb('shell', 'am', 'force-stop', packageName)
  await open('account')
  await visible('Abmelden')
  await checkSecureSession()
  console.log('Native Account restored its encrypted session after a full process relaunch.')

  await open('courier')
  await visible('Ich bin unterwegs')
  await open('account')
  await press('Nederlands', 'down')
  await visible('Ontdekken')
  await open('courier')
  await visible('Ik ben onderweg')
  await open('account')
  await press('English', 'down')
  await visible('Discover')
  console.log('Native Account and Courier switched between German, Dutch, and English. The German preference survived a relaunch.')

  await open('courier')
  await visible('Rosa Delgado')
  await press('On my way')
  await visible('Picked it up')
  await press('Share position', 'down')
  await answerLocationPermission('deny')
  await visible('Allow location access to share your position.')
  assert.equal(routePingCount.get(route)!.count, 0)
  await press('Share position', 'down')
  await answerLocationPermission('allow_foreground_only')
  await visible('Stop sharing')
  await gps(34.0257, -118.4917)
  const foreground = await waitFor(() => recordedFix(34.0257, -118.4917), 30_000, { label: 'Native foreground GPS fix' })
  await waitFor(() => countFix(foreground) === 1, 30_000, { label: 'Original foreground fix stored on the delivery route' })
  console.log('The native recorder uploaded the foreground fix to the active delivery route.')

  unavailable = true
  await adb('shell', 'input', 'keyevent', 'KEYCODE_HOME')
  await waitFor(async () => {
    const activities = await adb('shell', 'dumpsys', 'activity', 'activities')
    const foreground = activities.match(/topResumedActivity=ActivityRecord\{[^\n]+/)?.[0]
    return Boolean(foreground && !foreground.includes(packageName))
  }, 20_000, { label: 'Tipami is backgrounded' })
  await gps(34.0265, -118.4898)
  const background = await waitFor(() => recordedFix(34.0265, -118.4898), 30_000, { label: 'Native background GPS fix' })
  assert.equal(countFix(background), 0)
  await adb('shell', 'am', 'start', '-W', '-n', activity)
  await waitFor(() => refusedUploads > 0, 25_000, { label: 'Foreground upload rejected during the outage' })
  assert.equal(countFix(background), 0)
  unavailable = false
  await waitFor(() => countFix(background) === 1, 25_000, { label: 'Original background fix stored exactly once after the outage' })
  console.log('The native recording replayed the original background coordinates and timestamp.')

  await open('courier')
  await press('Stop sharing', 'down')
  await visible('Share position')
  await waitFor(async () => {
    const files = await adb('shell', 'run-as', packageName, 'ls', 'files')
    return !files.split('\n').includes('craft-location-recording.jsonl')
  }, 25_000, { label: 'Acknowledged and cleared the native recording' })
  const stoppedAt = routePingCount.get(route)!.count
  await gps(34.0315, -118.4838)
  await Bun.sleep(6000)
  assert.equal(routePingCount.get(route)!.count, stoppedAt, 'No GPS reports should arrive after Stop sharing')
  await press('Picked it up', 'up')
  await press('On my way')
  await press('Handed it over')
  await waitFor(async () => {
    const response = await fetch(`${origin}/api/orders/track/${assignment.tracking_token}`)
    return response.ok && (await response.json()).data.status === 'DELIVERED'
  }, 20_000, { label: 'Delivered status in the buyer tracking API' })

  await open(`track?code=${encodeURIComponent(assignment.tracking_token)}`)
  await visible('Delivered')
  console.log('The native Courier handoff appeared in the buyer’s native tracking screen.')
}
catch (error) {
  const [log, nodes] = await Promise.all([adb('logcat', '-d', '-t', '1000').catch(String), uiNodes()])
  await Promise.all([
    Bun.write(resolve(artifactsDirectory, 'device-log.txt'), log),
    Bun.write(resolve(artifactsDirectory, 'courier-traffic.json'), JSON.stringify(courierTraffic, null, 2)),
    Bun.write(resolve(artifactsDirectory, 'device-ui.json'), JSON.stringify(nodes.map((node) => {
      const email = node.package === packageName && node['resource-id'] === 'native-account-email' ? node.text : undefined
      return {
        packageName: node.package,
        id: node['resource-id'],
        className: node.class,
        enabled: node.enabled,
        focused: node.focused,
        bounds: node.bounds,
        ...(node.package === packageName && node.class !== 'android.widget.EditText'
          ? { label: node.text || node['content-desc'] }
          : {}),
        ...(email === undefined ? {} : {
          emailObservation: {
            length: email.length,
            expectedLength: assignment.email.length,
            atIndex: email.indexOf('@'),
            matchesFixture: email === assignment.email,
            isFixturePrefix: assignment.email.startsWith(email),
            isFixtureSuffix: assignment.email.endsWith(email),
          },
        }),
      }
    }), null, 2)),
  ])
  throw error
}
finally {
  upstream.stop(true)
  await emulator.dispose()
}
