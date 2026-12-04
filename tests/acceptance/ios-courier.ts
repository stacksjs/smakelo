import type { Database } from 'bun:sqlite'
import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { AcceptanceLocale } from './android-checkout'
import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import type { CourierFix } from '../../resources/functions/courier-recording'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import { acceptanceCopy } from './android-checkout'

const foreground = [34.0257, -118.4917] as const
const background = [34.0265, -118.4898] as const
const stopped = [34.0315, -118.4838] as const

export function prepareCourierJourney(database: Database, simulator: () => string | undefined, bundleId: string, locale: AcceptanceLocale = 'en') {
  const copy = acceptanceCopy(locale)
  const language = nativeLanguageOptions.find(option => option.code === locale)
  assert(language)
  const sharing = copy.t('courier.share_position')
  const stopSharing = copy.t('courier.stop_sharing')
  const locationToggle = 'native-courier-location-toggle'
  const onMyWay = copy.t('courier.on_my_way')
  const pickedUp = copy.t('courier.picked_it_up')
  const handedOver = copy.t('courier.handed_it_over')
  const assignment = database.query<{ courierId: number, routeId: number, code: string, email: string }, []>(`
    SELECT c.id AS courierId, r.id AS routeId, o.tracking_token AS code, u.email
    FROM couriers c JOIN users u ON u.id = c.user_id
    JOIN delivery_routes r ON r.courier_id = c.id
    JOIN delivery_stops s ON s.delivery_route_id = r.id AND s.type = 'pickup'
    JOIN orders o ON o.id = s.order_id
    WHERE c.name = 'Rosa Delgado' AND r.status = 'planned'
    ORDER BY r.id LIMIT 1
  `).get()
  assert(assignment && /^[a-f0-9]{24}$/.test(assignment.code), 'The seed must include Rosa’s assigned pickup')
  const { courierId, routeId, code, email } = assignment
  const consolePath = `/api/courier/${courierId}/console`
  const pingsPath = `/api/courier/${courierId}/pings`
  const trackingPath = '/api/orders/track/' + code
  const countFix = database.query<{ count: number }, [number, number, string, number, number]>(`
    SELECT count(*) AS count FROM courier_pings
    WHERE courier_id = ? AND delivery_route_id = ? AND recorded_at = ? AND latitude = ? AND longitude = ?
  `)
  const routeCount = database.query<{ count: number }, [number]>('SELECT count(*) AS count FROM courier_pings WHERE delivery_route_id = ?')

  let acceptedLogin: string | undefined
  let relaunch = false
  let sessionRestored = false
  const consoleRequests: { endpoint: 'viewer' | 'console', authorization: 'fixture' | 'different' | 'missing', status: number | null }[] = []
  let outage = false
  let failedUploads = 0
  let foregroundFix: CourierFix | undefined
  let backgroundFix: CourierFix | undefined
  let confirmedStop = false
  let delivered = false

  async function simctl(action: string, ...args: string[]) {
    const device = simulator()
    assert(device, 'The courier journey requires the booted test simulator')
    const child = Bun.spawn(['xcrun', 'simctl', action, device, ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      signal: AbortSignal.timeout(20_000),
    })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    assert.equal(status, 0, `simctl ${action} ${args.join(' ')} failed${stderr ? ': ' + stderr.trim() : ''}`)
    return stdout.trim()
  }

  async function record(target: readonly [number, number]) {
    await simctl('location', 'set', target.join(','))
    const container = await simctl('get_app_container', bundleId, 'data')
    const archive = Bun.file(join(container, 'Library/Application Support/craft-location-recording.jsonl'))
    return await waitFor(async () => {
      const data = await archive.text().catch(() => '')
      // The recorder can be appending the last line while we read it.
      return data.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line) as CourierFix)
        .find(fix => Math.abs(fix.latitude - target[0]) < 0.00002 && Math.abs(fix.longitude - target[1]) < 0.00002)
    }, 7_000, { label: 'Core Location saved the simulated position in the native recording' })
  }

  function stored(fix: CourierFix) {
    return countFix.get(courierId, routeId, new Date(Math.floor(fix.timestamp)).toISOString(), fix.latitude, fix.longitude)!.count
  }

  const openCourier: SimulatorStep[] = [
    { command: 'openurl', url: 'tipami://courier' },
    { command: 'expectid', text: 'native-courier-scroll', seconds: 45 },
    { command: 'expectexact', text: 'Rosa Delgado', seconds: 35 },
  ]
  const selectLanguage: SimulatorStep[] = locale === 'en' ? [] : [
    { command: 'tapid', text: `native-language-${locale}` },
    { command: 'labelid', id: `native-language-${locale}`, text: copy.t('native.account.language_selected', { language: language.label }) },
  ]
  const steps: SimulatorStep[] = [
    { command: 'tab', text: 'Account' },
    { command: 'expectid', text: 'native-account-scroll' },
    { command: 'expectid', text: `native-language-${locale}` },
    { command: 'shot', name: `courier-account-before-sign-in-${locale}` },
    ...selectLanguage,
    { command: 'scrollto', text: 'native-account-email' },
    { command: 'typeid', id: 'native-account-email', text: email },
    { command: 'typeid', id: 'native-account-password', text: DEMO_PASSWORD },
    { command: 'return' },
    { command: 'scrollto', text: copy.t('account.sign_in') },
    { command: 'tapexact', text: copy.t('account.sign_in') },
    { command: 'expectexact', text: copy.t('nav.sign_out'), seconds: 45 },
    { command: 'terminate' },
    { command: 'exec', name: 'courier-relaunch' },
    { command: 'launch' },
    { command: 'expectid', text: 'native-home-scroll', seconds: 55 },
    ...openCourier,
    { command: 'tapexact', text: onMyWay },
    { command: 'expectexact', text: pickedUp, seconds: 35 },
    { command: 'shot', name: `courier-pickup-${locale}` },
    { command: 'scrollto', text: locationToggle },
    { command: 'tapid', text: locationToggle },
    { command: 'systemtap', text: 'Allow While Using App' },
    { command: 'expectexact', text: stopSharing, seconds: 35 },
    { command: 'labelid', id: locationToggle, text: stopSharing },
    { command: 'exec', name: 'courier-foreground-fix' },
    { command: 'home' },
    { command: 'exec', name: 'courier-background-fix' },
    { command: 'activate' },
    { command: 'exec', name: 'courier-reconnect' },
    { command: 'scrollto', text: locationToggle },
    { command: 'tapid', text: locationToggle },
    { command: 'labelid', id: locationToggle, text: sharing },
    { command: 'exec', name: 'courier-stop-confirmed' },
    { command: 'scrollto', text: pickedUp },
    { command: 'tapexact', text: pickedUp },
    { command: 'expectexact', text: onMyWay, seconds: 35 },
    { command: 'tapexact', text: onMyWay },
    { command: 'expectexact', text: handedOver, seconds: 35 },
    { command: 'tapexact', text: handedOver },
    { command: 'exec', name: 'courier-handoff' },
    { command: 'openurl', url: `tipami://track?code=${code}` },
    { command: 'expectid', text: 'native-track-scroll', seconds: 45 },
    { command: 'expectexact', text: copy.t('status.delivered'), seconds: 35 },
    { command: 'shot', name: `courier-delivered-${locale}` },
  ]

  return {
    steps,
    consoleDiagnostics() {
      return { relaunch, loginObserved: Boolean(acceptedLogin), sessionRestored, requests: consoleRequests }
    },
    observeConsoleRequest(path: string, method: string, headers: Headers, status: number | null) {
      if (!relaunch || method !== 'GET' || (path !== '/api/me' && path !== consolePath))
        return
      const bearer = headers.get('authorization')
      consoleRequests.push({
        endpoint: path === '/api/me' ? 'viewer' : 'console',
        authorization: acceptedLogin && bearer === `Bearer ${acceptedLogin}` ? 'fixture' : bearer ? 'different' : 'missing',
        status,
      })
    },
    refuse(path: string) {
      if (path !== pingsPath || !outage)
        return false
      failedUploads++
      return true
    },
    async observe(path: string, method: string, headers: Headers, response: Response) {
      if (!response.ok)
        return
      if (path === '/login' && method === 'POST' && !relaunch)
        acceptedLogin = (await response.clone().json()).access_token
      if (path === consolePath && relaunch && acceptedLogin)
        sessionRestored ||= headers.get('authorization') === `Bearer ${acceptedLogin}`
      if (!delivered && path === trackingPath && method === 'GET' && headers.get('accept-language') === locale) {
        const result = await response.clone().json()
        if (result.data.status === 'DELIVERED')
          delivered = true
      }
    },
    async checkpoint(name: string) {
      switch (name) {
        case 'courier-relaunch':
          relaunch = true
          break
        case 'courier-foreground-fix': {
          assert(sessionRestored, 'Courier restored the bearer from the installed app’s secure store after relaunch')
          const fix = await record(foreground)
          await waitFor(() => stored(fix) === 1, 12_000, { label: 'Foreground position reached the active delivery route' })
          foregroundFix = fix
          break
        }
        case 'courier-background-fix':
          assert(foregroundFix)
          outage = true
          backgroundFix = await record(background)
          assert.equal(stored(backgroundFix), 0, 'The background fix has not been uploaded during the outage')
          break
        case 'courier-reconnect':
          assert(backgroundFix)
          await waitFor(() => failedUploads > 0, 12_000, { label: 'The foreground app tried to replay its offline position' })
          assert.equal(stored(backgroundFix), 0)
          outage = false
          break
        case 'courier-stop-confirmed': {
          assert(backgroundFix)
          const fix = backgroundFix
          await waitFor(() => stored(fix) === 1, 12_000, { label: 'The original background fix reached its delivery route exactly once' })
          const before = routeCount.get(routeId)!.count
          await simctl('location', 'set', stopped.join(','))
          await Bun.sleep(5_000)
          assert.equal(routeCount.get(routeId)!.count, before, 'Stop sharing prevents new location uploads')
          confirmedStop = true
          break
        }
        case 'courier-handoff': {
          const order = database.query<{ status: string }, [string]>('SELECT status FROM orders WHERE tracking_token = ?')
          await waitFor(() => order.get(code)?.status === 'DELIVERED', 12_000, { label: 'Courier handoff completed the real order' })
          break
        }
        default:
          return false
      }
      return true
    },
    verify() {
      assert(sessionRestored, 'Restore the courier session after relaunch')
      assert(foregroundFix && backgroundFix, 'Record both foreground and background positions')
      assert(confirmedStop, 'Stop position uploads after disabling sharing')
      assert(delivered, `Read the assigned order’s delivered status in ${locale} through the buyer tracking endpoint`)
      assert.equal(stored(foregroundFix), 1)
      assert.equal(stored(backgroundFix), 1)
      return { locale, sessionRestored, foregroundFixes: 1, replayedBackgroundFixes: 1, failedUploads, confirmedStop, delivered }
    },
  }
}
