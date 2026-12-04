import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { readAndroidAnrEvents, readAndroidAnrStacks } from './android-anr'
import { packageName, startAndroidDevice } from './android-device'

const [apk, databasePath, artifactsDirectory] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
assert(apk && databasePath && artifactsDirectory && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')

const origin = 'http://localhost:47227'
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

// The courier recorder uses Google Play services for foreground and background fixes.
const courierImage = process.arch === 'arm64' ? 'system-images;android-35;google_apis_playstore;arm64-v8a' : undefined
const { adb, uiNodes, tapNode, visible, press, enterText, open, dispose } = await startAndroidDevice(sdk, artifactsDirectory, courierImage)

async function answerLocationPermission(button: string) {
  const choice = await waitFor(async () => (await uiNodes()).find(node =>
    node['resource-id']?.endsWith(`:id/permission_${button}_button`),
  ), 30_000, { label: `Android location permission ${button} button` })
  await tapNode(choice)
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
  trackedStatus?: string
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
    const tracking = incoming.pathname === `/api/orders/track/${assignment.tracking_token}` && request.method === 'GET'
    const pings = incoming.pathname.endsWith('/pings')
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
    if (['/api/me', '/api/csrf', '/login', '/api/account/link'].includes(incoming.pathname) || pings || tracking) {
      const data = pings || tracking ? (await response.clone().json().catch(() => null))?.data : undefined
      const csrfCookie = incoming.pathname === '/api/csrf' ? response.headers.has('set-cookie') : undefined
      courierTraffic.push({
        time: new Date().toISOString(),
        path: tracking ? '/api/orders/track/:code' : incoming.pathname,
        status: response.status,
        accepted: pings ? data?.accepted : undefined,
        rejected: pings ? data?.rejected : undefined,
        trackedStatus: tracking ? data?.status : undefined,
        csrfCookie,
        loginInput: login ? loginInput : undefined,
      })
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
  // Craft hashes the preference name and stores an AES-GCM envelope in the matching entry.
  const digest = new Bun.CryptoHasher('sha256').update(`craft_secure_prefs:tipami.session:${origin}`).digest('base64')
  const key = digest.replaceAll('+', '-').replaceAll('/', '_')
  const value = encrypted.match(new RegExp(`<string name="k1:${key}">v2:([A-Za-z0-9+/=]+)</string>`))?.[1]
  assert(value, 'Missing the encrypted courier session record')
  const envelope = Uint8Array.fromBase64(value)
  assert(envelope.length === 12 + new TextEncoder().encode(issuedBearer).length + 16, 'Invalid encrypted courier session envelope')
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
  await enterText('native-account-email', assignment.email)
  await enterText('native-account-password', DEMO_PASSWORD, false)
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
  await waitFor(() => courierTraffic.some(request => request.trackedStatus === 'DELIVERED'), 35_000, {
    label: 'Native tracking loaded the delivered order',
  })
  await visible('Delivered')
  console.log('The native Courier handoff appeared in the buyer’s native tracking screen.')
}
catch (error) {
  const [log, nodes, events] = await Promise.all([
    adb('logcat', '-d', '-t', '1000').catch(String),
    uiNodes(),
    adb('logcat', '-d', '-b', 'events', '-v', 'epoch', '-s', 'am_anr').then(readAndroidAnrEvents).catch(() => []),
  ])
  const dialogVisible = nodes.some(node => node.package === 'android' && node['resource-id'] === 'android:id/aerr_wait')
  const latestEvent = events.at(-1)
  if (latestEvent || dialogVisible) {
    const traces = latestEvent ? await adb('shell', 'dumpsys', '-t', '15', 'activity', 'lastanr-traces').catch(() => '') : ''
    const stacks = latestEvent ? readAndroidAnrStacks(traces, latestEvent) : { mainStack: [], renderStack: [] }
    await Bun.write(resolve(artifactsDirectory, 'android-anr.json'), JSON.stringify({ dialogVisible, events, ...stacks }, null, 2))
      .catch(() => console.warn('Could not save Android ANR evidence.'))
  }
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
  await dispose()
}
