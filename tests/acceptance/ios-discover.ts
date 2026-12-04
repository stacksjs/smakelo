import type { SimulatorStep } from '@stacksjs/mobile/testing'
import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { generateXcodeProject, resolveXcodegen } from '@stacksjs/actions/build/ios-toolchain'
import { prepareIosSimulatorDriver, serializeSimulatorSteps } from '@stacksjs/mobile/testing'
import mobile from '../../config/mobile'
import { NATIVE_REGIONS } from '../../resources/functions/native-api'
import { acceptanceLocales, slug as localizationPlace } from './android-checkout'
import { communityPlace } from './community-fixture'
import { prepareBuyerSessionJourney } from './ios-buyer-session'
import { prepareIosCommunity } from './ios-community'
import { prepareCourierJourney } from './ios-courier'
import { prepareIosLocalization } from './ios-localization'
import { prepareIosOfflineCatalog } from './ios-offline-catalog'
import { prepareTrackingJourney } from './native-tracking'

const [appPath, databasePath, artifactPath] = Bun.argv.slice(2)
assert(appPath && databasePath && artifactPath, 'Supply the simulator app, seeded database, and artifact directory')
const artifacts = resolve(artifactPath)
await mkdir(artifacts, { recursive: true })
const testResult = join(artifacts, 'discover.xcresult')

const origin = new URL(Bun.env.APP_URL || 'http://127.0.0.1:47227').origin
const requestedJourney = Bun.env.TIPAMI_IOS_TEST_JOURNEY ?? 'all'
assert(['all', 'buyer', 'community', 'courier', 'localization', 'offline'].includes(requestedJourney), 'Choose all, buyer, community, courier, localization, or offline for iOS acceptance')
const includesJourney = (journey: string) => requestedJourney === 'all' || requestedJourney === journey
const requestedLocale = Bun.env.TIPAMI_IOS_TEST_LOCALE
const language = acceptanceLocales.find(locale => locale === requestedLocale)
assert(!requestedLocale || (['localization', 'courier', 'offline'].includes(requestedJourney) && language), 'Choose en, de, or nl for a localization, courier, or offline run')
const region = NATIVE_REGIONS.find(region => region.slug === 'los-angeles')!
const query = new URLSearchParams({
  lat: String(region.latitude),
  lng: String(region.longitude),
  radius: String(region.radiusMeters),
  sort: 'distance',
  limit: '20',
  offset: '0',
})

interface SearchPage {
  data: { slug: string, name: string }[]
  total: number
}
async function catalog(query: URLSearchParams): Promise<SearchPage> {
  const response = await fetch(`${origin}/api/businesses?${query}`, { signal: AbortSignal.timeout(15_000) })
  assert.equal(response.status, 200)
  return response.json()
}

using database = new Database(resolve(databasePath), { readonly: true })
const lookup = database.query<{ partner: number }, [string]>('SELECT is_partner AS partner FROM businesses WHERE slug = ?')
const orderable = (page: SearchPage) => page.data.length > 0 && page.data.every(row => lookup.get(row.slug)?.partner === 1)
const count = (total: number) => `${total} ${total === 1 ? 'place' : 'places'}`
const tracking = includesJourney('buyer') ? await prepareTrackingJourney(database, origin) : undefined
const buyer = includesJourney('buyer') ? await prepareBuyerSessionJourney(database, origin) : undefined
const localization = includesJourney('localization') ? await prepareIosLocalization(database, origin, language ? [language] : acceptanceLocales) : undefined
const community = requestedJourney === 'community' ? await prepareIosCommunity(origin) : null
const offline = requestedJourney === 'offline' ? prepareIosOfflineCatalog(language ? [language] : acceptanceLocales) : undefined
let device: string | undefined
const courier = includesJourney('courier') ? prepareCourierJourney(database, () => device, mobile.ios.bundleId, language) : undefined
const traffic: { filtered: boolean, total: number, orderable: boolean }[] = []
const restaurantTrafficRoutes = new Map<string, string>()
const tracedRestaurant = community ? communityPlace : localization ? localizationPlace : undefined
if (tracedRestaurant) {
  restaurantTrafficRoutes.set(`GET /api/businesses/${tracedRestaurant}`, 'restaurant')
  restaurantTrafficRoutes.set(`GET /api/businesses/${tracedRestaurant}/menu`, 'menu')
}
if (community) {
  restaurantTrafficRoutes.set('GET /api/businesses', 'discover')
  restaurantTrafficRoutes.set(`GET /api/businesses/${communityPlace}/questions`, 'questions')
  restaurantTrafficRoutes.set('GET /api/csrf', 'guest-session')
  restaurantTrafficRoutes.set('POST /login', 'sign-in')
  for (const [endpoint, label] of community.observedRoutes)
    restaurantTrafficRoutes.set(endpoint, label)
}
const restaurantTraffic: {
  route: string
  startedAt: number
  upstreamStatus?: number | null
  upstreamMs?: number
  returnedMs?: number
}[] = []
const verified = new Set<string>()
const journeys: { name: string, steps: SimulatorStep[], verify: () => unknown, file?: string }[] = []
let catalogCounts: { all: number, filtered: number } | undefined
if (tracking && buyer) {
  const all = await catalog(query)
  query.set('partners_only', '1')
  const filtered = await catalog(query)
  const first = filtered.data[0]
  assert(first && filtered.total > 0 && filtered.total < all.total, 'The fixture must distinguish filtered and unfiltered results')
  assert(orderable(filtered), 'Every filtered result belongs to an orderable partner')
  catalogCounts = { all: all.total, filtered: filtered.total }
  const fromOrders: SimulatorStep[] = [
    { command: 'tab', text: 'Orders' },
    { command: 'expectid', text: 'native-orders-scroll', seconds: 40 },
    { command: 'expectexact', text: 'You have not ordered anything yet.', seconds: 40 },
    { command: 'tapexact', text: 'Find somewhere to order from' },
    { command: 'expectid', text: 'native-discover-scroll', seconds: 45 },
    { command: 'expectexact', text: count(filtered.total), seconds: 40 },
    { command: 'expectexact', text: 'Reset filters', seconds: 25 },
    { command: 'expectexact', text: first.name, seconds: 30 },
  ]
  journeys.push({
    name: 'verify-discover',
    steps: [
      ...fromOrders,
      { command: 'shot', name: 'cold-discover-filtered' },
      { command: 'tapexact', text: 'Reset filters' },
      { command: 'expectexact', text: count(all.total), seconds: 40 },
      ...fromOrders,
      { command: 'shot', name: 'warm-discover-filtered' },
    ],
    verify() {
      const cold = traffic.findIndex(row => row.filtered && row.total === filtered.total && row.orderable)
      const reset = traffic.findIndex((row, index) => index > cold && !row.filtered && row.total === all.total)
      const warm = traffic.findIndex((row, index) => index > reset && row.filtered && row.total === filtered.total && row.orderable)
      assert(cold >= 0 && reset > cold && warm > reset, 'The device must request filtered, reset, and filtered results in that order')
      console.log(`iOS opened ${filtered.total} orderable places from Orders on both the first and retained Discover visit.`)
    },
  })
  journeys.push(
    { name: 'verify-tracking', steps: tracking.steps, verify: tracking.verify, file: 'tracking-stream.json' },
    { name: 'verify-buyer', steps: buyer.steps, verify: buyer.verify, file: 'buyer-session.json' },
  )
}
if (community)
  journeys.push({ name: 'verify-community', steps: community.steps, verify: community.verify, file: 'community.json' })
if (localization)
  journeys.push({ name: 'verify-localization', steps: localization.steps, verify: localization.verify, file: 'localized-orders.json' })
if (courier)
  journeys.push({ name: 'verify-courier', steps: courier.steps, verify: courier.verify, file: 'courier-journey.json' })
if (offline)
  journeys.push({ name: 'verify-offline', steps: offline.steps, verify: offline.verify, file: 'offline-catalog.json' })
assert(journeys.length > 0, 'The selected iOS acceptance suite must run at least one journey')
const script = serializeSimulatorSteps([
  { command: 'launch' },
  { command: 'expectid', text: 'native-home-scroll', seconds: 55 },
  ...journeys.flatMap(journey => [...journey.steps, { command: 'exec' as const, name: journey.name }]),
])

const transport = Bun.serve({
  hostname: '127.0.0.1',
  port: 47229,
  async fetch(request) {
    const incoming = new URL(request.url)
    if (courier?.refuse(incoming.pathname))
      return new Response(null, { status: 503 })
    const catalogAttempt = offline?.matchingRequest(incoming, request)
    if (catalogAttempt?.unavailable) {
      catalogAttempt.record(503)
      return new Response(null, { status: 503 })
    }
    const upstream = new URL(origin)
    upstream.pathname = incoming.pathname
    upstream.search = incoming.search
    const headers = new Headers(request.headers)
    for (const name of ['host', 'connection', 'content-length', 'transfer-encoding'])
      headers.delete(name)
    headers.set('accept-encoding', 'identity')
    const startedAt = performance.now()
    const route = restaurantTrafficRoutes.get(`${request.method} ${incoming.pathname}`)
    const trace: typeof restaurantTraffic[number] | undefined = route ? { route, startedAt: Date.now() } : undefined
    if (trace)
      restaurantTraffic.push(trace)
    const response = await fetch(upstream, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      signal: incoming.pathname === '/api/orders/tracking/events' ? request.signal : AbortSignal.timeout(20_000),
    }).catch((error: unknown) => {
      if (trace) {
        trace.upstreamStatus = null
        trace.upstreamMs = Math.round(performance.now() - startedAt)
      }
      courier?.observeConsoleRequest(incoming.pathname, request.method, headers, null)
      throw error
    })
    if (trace) {
      trace.upstreamStatus = response.status
      trace.upstreamMs = Math.round(performance.now() - startedAt)
    }
    catalogAttempt?.record(response.status)
    courier?.observeConsoleRequest(incoming.pathname, request.method, headers, response.status)
    const params = incoming.searchParams
    if (response.ok && request.method === 'GET' && incoming.pathname === '/api/businesses'
      && params.get('lat') === String(region.latitude) && params.get('lng') === String(region.longitude)
      && params.get('limit') === '20' && params.get('offset') === '0') {
      const result = await response.clone().json() as SearchPage
      traffic.push({ filtered: params.get('partners_only') === '1', total: result.total, orderable: orderable(result) })
    }
    await buyer?.observe(incoming.pathname, headers, response)
    await courier?.observe(incoming.pathname, request.method, headers, response)
    await localization?.observe(incoming.pathname, request.method, headers, response)
    const result = tracking ? await tracking.observe(incoming.pathname, headers, startedAt, response) : response
    if (trace)
      trace.returnedMs = Math.round(performance.now() - startedAt)
    return result
  },
})
const noteRequests: { receivedAt: number, bodyReadMs?: number, responseReadyMs?: number, failedMs?: number }[] = []
const eventLoopDelays: { observedAt: number, delayMs: number }[] = []
const heartbeatIntervalMs = 1_000
let lastHeartbeat = performance.now()
const heartbeat = setInterval(() => {
  const now = performance.now()
  const delayMs = Math.round(now - lastHeartbeat - heartbeatIntervalMs)
  if (delayMs >= 250)
    eventLoopDelays.push({ observedAt: Date.now(), delayMs })
  lastHeartbeat = now
}, heartbeatIntervalMs)
heartbeat.unref()

const controller = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  // XCTest waits for simulator control and the matching application evidence.
  idleTimeout: 90,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/script')
      return new Response(script)
    if (url.pathname === '/note') {
      const start = performance.now()
      const timing: typeof noteRequests[number] = { receivedAt: Date.now() }
      noteRequests.push(timing)
      try {
        const note = (await request.text()).trim()
        timing.bodyReadMs = Math.round(performance.now() - start)
        tracking?.note(note)
        console.log(note.replace(/(tipami:\/\/track\?code=)[a-f0-9]+/g, '$1[fixture]').replace(/\bTIP-[A-F0-9]{10}\b/g, '[fixture code]'))
        const response = new Response('ok')
        timing.responseReadyMs = Math.round(performance.now() - start)
        return response
      }
      catch (error) {
        timing.failedMs = Math.round(performance.now() - start)
        throw error
      }
    }
    if (url.pathname === '/exec') {
      const name = url.searchParams.get('name') ?? ''
      try {
        const journey = journeys.find(entry => entry.name === name)
        if (journey) {
          assert(!verified.has(name), 'Each journey must be verified once')
          const evidence = await journey.verify()
          if (journey.file)
            await Bun.write(join(artifacts, journey.file), JSON.stringify(evidence, null, 2))
          verified.add(name)
          return new Response('ok')
        }
        if (await buyer?.exec(name) || await courier?.checkpoint(name) || await offline?.checkpoint(name))
          return new Response('ok')
      }
      catch (error) {
        console.error(name, error)
        return new Response('Simulator checkpoint failed', { status: 500 })
      }
    }
    if (url.pathname === '/save') {
      const name = url.searchParams.get('name') ?? ''
      if (name === 'failed-assertion-tree.txt') {
        await Bun.write(join(artifacts, name), await request.text())
        return new Response('ok')
      }
      if (!/^[\w-]+\.png$/.test(name))
        return new Response('Invalid screenshot name', { status: 400 })
      await Bun.write(join(artifacts, name), await request.arrayBuffer())
      await buyer?.checkpoint(name)
      return new Response('ok')
    }
    return new Response('Not found', { status: 404 })
  },
})

async function run(args: string[], timeout = 600_000) {
  const child = Bun.spawn(args, { stdout: 'inherit', stderr: 'inherit', signal: AbortSignal.timeout(timeout) })
  assert.equal(await child.exited, 0, `${args.slice(0, 3).join(' ')} failed`)
}

async function captureFailedRun(simulator: string) {
  const bundleId = mobile.ios.bundleId
  // Keep launch and idle evidence even when XCTest fails before a driver assertion.
  const predicate = [
    `(process IN {"SpringBoard", "runningboardd", "launchd_sim"} AND eventMessage CONTAINS "${bundleId}")`,
    '(process == "Tipami" AND (eventMessage CONTAINS[c] "animations are idle" OR eventMessage CONTAINS[c] "main run loop idle" OR eventMessage BEGINSWITH "[craft animations]"))',
    '(subsystem == "craft.native" AND eventMessage BEGINSWITH "[checkout tracking]")',
  ].join(' OR ')

  async function collect(file: string, args: string[]) {
    const child = Bun.spawn(args, {
      stdout: Bun.file(join(artifacts, file)),
      stderr: 'inherit',
      signal: AbortSignal.timeout(30_000),
    })
    assert.equal(await child.exited, 0, `Could not collect ${file}`)
  }

  const attempts = await Promise.allSettled([
    run(['xcrun', 'simctl', 'io', simulator, 'screenshot', join(artifacts, 'failed-simulator-screen.png')], 15_000),
    collect('ios-simulator-lifecycle.log', ['xcrun', 'simctl', 'spawn', simulator, 'log', 'show', '--last', '15m', '--style', 'compact', '--info', '--predicate', predicate]),
    collect('ios-test-summary.json', ['xcrun', 'xcresulttool', 'get', 'test-results', 'summary', '--path', testResult]),
  ])
  for (const attempt of attempts) {
    if (attempt.status === 'rejected')
      console.error('iOS diagnostics incomplete', attempt.reason)
  }
}

try {
  const available = Bun.spawnSync(['xcrun', 'simctl', 'list', '-j', 'devices', 'available'])
  assert.equal(available.exitCode, 0, available.stderr.toString())
  const { devices } = JSON.parse(available.stdout.toString()) as {
    devices: Record<string, { udid: string, name: string, isAvailable: boolean }[]>
  }
  const selection = Bun.env.TIPAMI_IOS_TEST_DEVICE
  device = Object.entries(devices).filter(([runtime]) => runtime.includes('.iOS-')).reverse()
    .flatMap(([, entries]) => entries)
    .find(entry => entry.isAvailable && (selection ? entry.udid === selection : entry.name.startsWith('iPhone')))?.udid
  assert(device, 'The macOS runner needs an available iPhone simulator')
  const { output, projectName } = prepareIosSimulatorDriver({
    ...mobile.ios,
    simulator: { output: join(artifacts, 'driver'), controlUrl: controller.url.origin },
  })
  generateXcodeProject(await resolveXcodegen(process.cwd()), output)
  const driverArguments = [
    '-project', join(output, projectName + '.xcodeproj'),
    '-scheme', projectName, '-destination', `id=${device}`,
    '-derivedDataPath', join(artifacts, 'driver-build'),
    'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGN_IDENTITY=-', 'ONLY_ACTIVE_ARCH=YES',
  ]
  await run(['xcodebuild', 'build-for-testing', ...driverArguments])
  await run(['xcrun', 'simctl', 'boot', device])
  await run(['xcrun', 'simctl', 'bootstatus', device, '-b'])
  await run(['xcrun', 'simctl', 'install', device, resolve(appPath)])
  // Xcode limits the test itself. The process deadline also covers its simulator runner starting.
  await run([
    'xcodebuild', 'test-without-building', ...driverArguments,
    '-parallel-testing-enabled', 'NO',
    '-resultBundlePath', testResult,
    '-test-timeouts-enabled', 'YES', '-maximum-test-execution-time-allowance', '540',
  ], 1_200_000)
  assert.deepEqual([...verified], journeys.map(journey => journey.name), 'Verify every installed iOS journey in order')
}
catch (error) {
  if (courier)
    await Bun.write(join(artifacts, 'courier-console-requests.json'), JSON.stringify(courier.consoleDiagnostics(), null, 2))
  if (offline)
    await Bun.write(join(artifacts, 'offline-catalog.json'), JSON.stringify(offline.evidence, null, 2))
  if (device)
    await captureFailedRun(device)
  throw error
}
finally {
  clearInterval(heartbeat)
  await Bun.write(join(artifacts, 'ios-controller-timing.json'), JSON.stringify({ journey: requestedJourney, noteRequests, eventLoopDelays }, null, 2))
  await Bun.write(join(artifacts, 'discover-requests.json'), JSON.stringify({
    ...catalogCounts, traffic, verified: [...verified],
    ...(community ? { communityTraffic: restaurantTraffic } : {}),
    ...(localization ? { localizationTraffic: restaurantTraffic } : {}),
  }, null, 2))
  buyer?.close()
  controller.stop(true)
  transport.stop(true)
  if (device)
    await Bun.spawn(['xcrun', 'simctl', 'shutdown', device], { signal: AbortSignal.timeout(20_000) }).exited
}
