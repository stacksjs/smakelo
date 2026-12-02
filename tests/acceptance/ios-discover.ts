import type { SimulatorStep } from '@stacksjs/mobile/testing'
import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { generateXcodeProject, resolveXcodegen } from '@stacksjs/actions/build/ios-toolchain'
import { prepareIosSimulatorDriver, serializeSimulatorSteps } from '@stacksjs/mobile/testing'
import mobile from '../../config/mobile'
import { NATIVE_REGIONS } from '../../resources/functions/native-api'
import { prepareBuyerSessionJourney } from './ios-buyer-session'
import { prepareCourierJourney } from './ios-courier'
import { prepareIosLocalization } from './ios-localization'
import { prepareTrackingJourney } from './ios-tracking'

const [appPath, databasePath, artifactPath] = Bun.argv.slice(2)
assert(appPath && databasePath && artifactPath, 'Supply the simulator app, seeded database, and artifact directory')
const artifacts = resolve(artifactPath)
await mkdir(artifacts, { recursive: true })

const origin = 'http://127.0.0.1:47227'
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

const all = await catalog(query)
query.set('partners_only', '1')
const filtered = await catalog(query)
const first = filtered.data[0]
assert(first && filtered.total > 0 && filtered.total < all.total, 'The fixture must distinguish filtered and unfiltered results')

using database = new Database(resolve(databasePath), { readonly: true })
const lookup = database.query<{ partner: number }, [string]>('SELECT is_partner AS partner FROM businesses WHERE slug = ?')
const orderable = (page: SearchPage) => page.data.length > 0 && page.data.every(row => lookup.get(row.slug)?.partner === 1)
assert(orderable(filtered), 'Every filtered result belongs to an orderable partner')
const count = (total: number) => `${total} ${total === 1 ? 'place' : 'places'}`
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
const tracking = await prepareTrackingJourney(database, origin)
const buyer = await prepareBuyerSessionJourney(database, origin)
const localization = await prepareIosLocalization(database, origin)
let device: string | undefined
const courier = prepareCourierJourney(database, () => device, mobile.ios.bundleId)
const script = serializeSimulatorSteps([
  { command: 'launch' },
  { command: 'expectid', text: 'native-home-scroll', seconds: 55 },
  ...fromOrders,
  { command: 'shot', name: 'cold-discover-filtered' },
  { command: 'tapexact', text: 'Reset filters' },
  { command: 'expectexact', text: count(all.total), seconds: 40 },
  ...fromOrders,
  { command: 'shot', name: 'warm-discover-filtered' },
  ...tracking.steps,
  ...buyer.steps,
  ...localization.steps,
  ...courier.steps,
])

const traffic: { filtered: boolean, total: number, orderable: boolean }[] = []
const transport = Bun.serve({
  hostname: '127.0.0.1',
  port: 47229,
  async fetch(request) {
    const incoming = new URL(request.url)
    if (courier.refuse(incoming.pathname))
      return new Response(null, { status: 503 })
    const upstream = new URL(origin)
    upstream.pathname = incoming.pathname
    upstream.search = incoming.search
    const headers = new Headers(request.headers)
    for (const name of ['host', 'connection', 'content-length', 'transfer-encoding'])
      headers.delete(name)
    headers.set('accept-encoding', 'identity')
    const startedAt = performance.now()
    const response = await fetch(upstream, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      signal: incoming.pathname === '/api/orders/tracking/events' ? request.signal : AbortSignal.timeout(20_000),
    })
    const params = incoming.searchParams
    if (response.ok && request.method === 'GET' && incoming.pathname === '/api/businesses'
      && params.get('lat') === String(region.latitude) && params.get('lng') === String(region.longitude)
      && params.get('limit') === '20' && params.get('offset') === '0') {
      const result = await response.clone().json() as SearchPage
      traffic.push({ filtered: params.get('partners_only') === '1', total: result.total, orderable: orderable(result) })
    }
    await buyer.observe(incoming.pathname, headers, response)
    await courier.observe(incoming.pathname, request.method, headers, response)
    await localization.observe(incoming.pathname, request.method, headers, response)
    return tracking.observe(incoming.pathname, headers, startedAt, response)
  },
})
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
      const note = (await request.text()).trim()
      tracking.note(note)
      console.log(note.replace(/(tipami:\/\/track\?code=)[a-f0-9]+/g, '$1[fixture]').replace(/\bTIP-[A-F0-9]{10}\b/g, '[fixture code]'))
      return new Response('ok')
    }
    if (url.pathname === '/exec') {
      const name = url.searchParams.get('name') ?? ''
      try {
        if (await buyer.exec(name) || await courier.checkpoint(name))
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
      await buyer.checkpoint(name)
      return new Response('ok')
    }
    return new Response('Not found', { status: 404 })
  },
})

async function run(args: string[], timeout = 600_000) {
  const child = Bun.spawn(args, { stdout: 'inherit', stderr: 'inherit', signal: AbortSignal.timeout(timeout) })
  assert.equal(await child.exited, 0, `${args.slice(0, 3).join(' ')} failed`)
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
  await run(['xcrun', 'simctl', 'boot', device])
  await run(['xcrun', 'simctl', 'bootstatus', device, '-b'])
  await run(['xcrun', 'simctl', 'install', device, resolve(appPath)])
  await run([
    'xcodebuild', 'test', '-project', join(output, projectName + '.xcodeproj'),
    '-scheme', projectName, '-destination', `id=${device}`, '-parallel-testing-enabled', 'NO',
    '-derivedDataPath', join(artifacts, 'driver-build'),
    '-resultBundlePath', join(artifacts, 'discover.xcresult'),
    '-test-timeouts-enabled', 'YES', '-maximum-test-execution-time-allowance', '540',
    'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGN_IDENTITY=-', 'ONLY_ACTIVE_ARCH=YES',
  ])
  const cold = traffic.findIndex(row => row.filtered && row.total === filtered.total && row.orderable)
  const reset = traffic.findIndex((row, index) => index > cold && !row.filtered && row.total === all.total)
  const warm = traffic.findIndex((row, index) => index > reset && row.filtered && row.total === filtered.total && row.orderable)
  assert(cold >= 0 && reset > cold && warm > reset, 'The device must request filtered, reset, and filtered results in that order')
  console.log(`iOS opened ${filtered.total} orderable places from Orders on both the first and retained Discover visit.`)
  await Bun.write(join(artifacts, 'tracking-stream.json'), JSON.stringify(await tracking.verify(), null, 2))
  await Bun.write(join(artifacts, 'courier-journey.json'), JSON.stringify(courier.verify(), null, 2))
  await Bun.write(join(artifacts, 'buyer-session.json'), JSON.stringify(buyer.verify(), null, 2))
  await Bun.write(join(artifacts, 'localized-orders.json'), JSON.stringify(localization.verify(), null, 2))
}
catch (error) {
  if (device) {
    try {
      await run(['xcrun', 'simctl', 'io', device, 'screenshot', join(artifacts, 'failed-simulator-screen.png')], 15_000)
    }
    catch (screenshotError) {
      console.error('Could not capture the failed simulator screen', screenshotError)
    }
  }
  throw error
}
finally {
  await Bun.write(join(artifacts, 'discover-requests.json'), JSON.stringify({ all: all.total, filtered: filtered.total, traffic }, null, 2))
  buyer.close()
  controller.stop(true)
  transport.stop(true)
  if (device)
    await Bun.spawn(['xcrun', 'simctl', 'shutdown', device], { signal: AbortSignal.timeout(20_000) }).exited
}
