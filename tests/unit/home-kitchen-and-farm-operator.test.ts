import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { processDirectives } from '@stacksjs/stx'
import { compileNativeBundle, compileScreenSource } from '@stacksjs/stx/native'
import { mountNativeScreen } from '@stacksjs/stx/native/testing'
import { publicLocation } from '../../app/Actions/Business/privacy'
import { createCsaPlan, updateCsaPlan } from '../../app/Actions/Csa/manage-plans'
import { manageView, updateKitchenProfile } from '../../app/Actions/Merchant/manage'
import mobile from '../../config/mobile'
import { factory, refreshDatabase } from '../support/database'

const ROOT = process.cwd()
const COMPONENTS_DIR = join(ROOT, 'resources/components')
const database = refreshDatabase()

async function renderWebSnippet(snippet: string): Promise<string> {
  return processDirectives(
    snippet,
    { __stx_inject_css: false },
    join(ROOT, 'resources/views/_operator-shared-test.stx'),
    {
      root: ROOT,
      componentsDir: COMPONENTS_DIR,
      partialsDir: join(ROOT, 'resources/partials'),
      layoutsDir: join(ROOT, 'resources/layouts'),
      buildMode: 'serve',
      cache: false,
    },
    new Set(),
  )
}

describe('home kitchen and farmer native + web operator experience', () => {
  test('registers native /operator/:slug and /shares screens on both iOS and Android shells', () => {
    expect(mobile.ios.nativeScreens?.['/operator/:slug']).toBe('Operator')
    expect(mobile.android.nativeScreens?.['/operator/:slug']).toBe('Operator')
    expect(mobile.ios.nativeScreens?.['/shares']).toBe('Shares')
    expect(mobile.android.nativeScreens?.['/shares']).toBe('Shares')
  })

  test('publicLocation avoids duplicating city names and still hides home kitchen street addresses', () => {
    expect(publicLocation('Moorpark', 'Moorpark', 'farm')).toBe('Moorpark')
    expect(publicLocation('806 Broadway, Santa Monica', 'Santa Monica', 'restaurant')).toBe('806 Broadway, Santa Monica')
    expect(publicLocation('806 Broadway', 'Santa Monica', 'restaurant')).toBe('806 Broadway, Santa Monica')
    expect(publicLocation('123 Private Ln', 'Mar Vista', 'home_kitchen')).toBe('Mar Vista')
  })

  test('shared studio STX components branch on $native and render cleanly on both targets', async () => {
    for (const name of ['OperatorHeaderCard', 'HomeKitchenControls', 'FarmSeasonPanel']) {
      const src = readFileSync(join(COMPONENTS_DIR, `${name}.stx`), 'utf8')
      expect(src).toContain('@if ($native)')
      expect(src).toContain('@else')
    }

    const webHtml = await renderWebSnippet(`
      <OperatorHeaderCard businessName="Amma's Table" businessType="home_kitchen" badgeLabel="Home kitchen" subtitle="Home address hidden" title="Manage" stat1Label="Orders" stat1Value="2" stat2Label="Dishes" stat2Value="6" stat3Label="Cooking days" stat3Value="3 / 7" stat4Label="Prep lead" stat4Value="45 min" />
      <HomeKitchenControls city="Mar Vista" prepTimeMinutes="45" deliveryRadiusMeters="3000" />
      <FarmSeasonPanel market="Los Angeles" currency="usd" boxesNext="12" activeMembers="14" pausedMembers="2" />
    `)

    expect(webHtml).toContain('console-hero')
    expect(webHtml).toContain('home-kitchen-studio')
    expect(webHtml).toContain('farm-season')
    expect(webHtml).toContain('Home address stays private')

    const nativeCompiled = await compileScreenSource(`
      <script client lang="ts">
      const noop = () => {}
      </script>
      <View>
        <OperatorHeaderCard businessName="Cardoon Farm" businessType="farm" badgeLabel="Local farm" subtitle="Los Angeles" stat1Label="Boxes" stat1Value="12" stat2Label="Active" stat2Value="14" testID="op-head" />
        <HomeKitchenControls city="Mar Vista" prepTimeMinutes="45" deliveryRadiusMeters="3000" testID="op-hk" @toggleDay="noop()" @selectPrep="noop()" @selectRadius="noop()" />
        <FarmSeasonPanel market="Los Angeles" currency="usd" boxesNext="12" activeMembers="14" pausedMembers="2" testID="op-farm" @createPlan="noop()" @togglePlan="noop()" />
      </View>
    `, join(ROOT, 'resources/native/_OperatorSharedCheck.stx'), { root: ROOT, componentsDir: COMPONENTS_DIR })

    const unexpectedDiagnostics = nativeCompiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')
    expect(unexpectedDiagnostics).toEqual([])
    const serialized = JSON.stringify(nativeCompiled.document)
    expect(serialized).toContain('op-head')
    expect(serialized).toContain('op-hk')
    expect(serialized).toContain('op-farm')
    expect(serialized).toContain('lock.shield.fill')
    expect(serialized).toContain('leaf.fill')
  })

  test('backend actions update home kitchen profile and create/toggle farm CSA share plans', async () => {
    const slugHk = 'test-home-kitchen-studio'
    const slugFarm = 'test-local-farm-studio'
    const [marketId] = database.seed('markets', [factory.market()])

    database.seed('businesses', [
      factory.business({
        slug: slugHk,
        name: 'Test Home Kitchen',
        type: 'home_kitchen',
        city: 'Mar Vista',
        address: '123 Private Ln',
        market_id: marketId,
        is_partner: 1,
        offers_pickup: 1,
        offers_delivery: 1,
        offers_dine_in: 0,
        self_delivery: 1,
        prep_time_minutes: 45,
        delivery_radius_meters: 3000,
      }),
      factory.business({
        slug: slugFarm,
        name: 'Test Local Farm',
        type: 'farm',
        city: 'Moorpark',
        address: '99 Valley Rd',
        market_id: marketId,
        is_partner: 1,
        offers_pickup: 1,
        offers_delivery: 1,
        offers_dine_in: 0,
        self_delivery: 1,
        prep_time_minutes: 0,
        delivery_radius_meters: 40000,
      }),
    ])

    const before = await manageView(slugHk)
    expect(before?.business.type).toBe('home_kitchen')
    expect(before?.business.addressPrivate).toBe(true)
    expect(before?.business.prepTimeMinutes).toBe(45)
    expect(before?.business.deliveryRadiusMeters).toBe(3000)

    const updated = await updateKitchenProfile(slugHk, { prepTimeMinutes: 60, deliveryRadiusMeters: 5000 })
    expect(updated.ok).toBe(true)

    const after = await manageView(slugHk)
    expect(after?.business.prepTimeMinutes).toBe(60)
    expect(after?.business.deliveryRadiusMeters).toBe(5000)

    const invalidProfile = await updateKitchenProfile(slugHk, { prepTimeMinutes: 500 })
    expect(invalidProfile.ok).toBe(false)

    const createdPlan = await createCsaPlan(slugFarm, {
      name: 'Autumn Harvest Box',
      priceCents: 4200,
      cadence: 'weekly',
      dayOfWeek: 4,
      feeds: '2-3 people',
      offersDelivery: true,
    })
    expect(createdPlan.ok).toBe(true)
    if (!createdPlan.ok)
      throw new Error(createdPlan.reason)
    expect(createdPlan.season.plans.length).toBe(1)
    expect(createdPlan.season.plans[0]?.name).toBe('Autumn Harvest Box')
    expect(createdPlan.season.plans[0]?.isActive).toBe(true)

    const paused = await updateCsaPlan(slugFarm, createdPlan.id, { isActive: false, priceCents: 4500 })
    expect(paused.ok).toBe(true)
    if (!paused.ok)
      throw new Error(paused.reason)
    expect(paused.season.plans[0]?.isActive).toBe(false)
    expect(paused.season.plans[0]?.priceCents).toBe(4500)

    const rejectedNonFarm = await createCsaPlan(slugHk, { name: 'Not A Farm', priceCents: 3000, cadence: 'weekly', dayOfWeek: 3 })
    expect(rejectedNonFarm.ok).toBe(false)
  })

  test('native Operator screen mounts and handles both Home Kitchen and Farmer workflows', async () => {
    const origin = 'https://tipami.example.invalid'
    const compiled = await compileNativeBundle({
      screens: {
        Operator: join(ROOT, 'resources/native/Operator.stx'),
        Account: join(ROOT, 'resources/native/Account.stx'),
        Place: join(ROOT, 'resources/native/Place.stx'),
      },
      initialScreen: 'Operator',
      root: ROOT,
      minify: true,
    })

    const calls: Array<{ method: string, path: string, body?: unknown }> = []

    const hkScreen = mountNativeScreen(compiled.code, 'Operator', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'ammas-table' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && String(args[0] ?? '').startsWith('tipami.session:'))
          return 'hk-demo-token'
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativehkvisitorfixture'
      },
      api(path, request) {
        const method = request?.method ?? 'GET'
        const body = request?.body ? JSON.parse(String(request.body)) : undefined
        calls.push({ method, path, body })

        if (path === '/api/me') {
          return {
            data: {
              user: { id: 10, name: 'Priya Sundaram', email: 'amma@tipami.test' },
              roles: ['merchant'],
              permissions: ['business.manage', 'business.board'],
              businesses: [{ id: 5, slug: 'ammas-table', name: "Amma's Table", type: 'home_kitchen', city: 'Mar Vista', offersDineIn: false, role: 'owner' }],
              courier: null,
              surfaces: [],
            },
          }
        }
        if (path === '/api/manage/ammas-table') {
          return {
            data: {
              business: {
                id: 5,
                slug: 'ammas-table',
                name: "Amma's Table",
                type: 'home_kitchen',
                city: 'Mar Vista',
                addressPrivate: true,
                currency: 'usd',
                offersDelivery: true,
                offersPickup: true,
                offersDineIn: false,
                selfDelivery: true,
                prepTimeMinutes: 45,
                deliveryRadiusMeters: 3000,
                ordersPaused: false,
                ordersPausedUntil: null,
              },
              items: [{ id: 101, name: 'Masala Dosa', description: '', priceCents: 1600, isAvailable: true, archived: false, section: 'Mains' }],
              hours: [
                { dayOfWeek: 4, opensAt: 660, closesAt: 1200, isClosed: false, recorded: true, intervals: [{ opensAt: 660, closesAt: 1200 }], revision: 'rev-4' },
                { dayOfWeek: 5, opensAt: 0, closesAt: 0, isClosed: true, recorded: true, intervals: [], revision: 'rev-5' },
              ],
              counts: { tables: 0, unavailable: 0, openOrders: 1 },
            },
          }
        }
        if (path === '/api/merchant/ammas-table/board') {
          return {
            data: {
              business: { id: 5, slug: 'ammas-table', name: "Amma's Table", type: 'home_kitchen', currency: 'usd', timeZone: 'America/Los_Angeles', selfDelivery: true, isFarm: false, isHomeKitchen: true },
              active: [{ id: 901, status: 'PENDING', orderType: 'PICKUP', selfDelivery: true, deliveryHandoff: null, placedAt: null, minutesAgo: 3, scheduledFor: null, nextActionAt: null, totalCents: 1600, tableLabel: null, dispatchProgress: null, awaitingPayment: false, canCancel: true, cancellationPayment: null, csaBox: null, items: [{ name: 'Masala Dosa', quantity: 2, modifiers: [], notes: '', person: '' }], note: '', giftMessage: '', priority: false }],
              completed: [],
              today: { orders: 1, grossCents: 1600, netCents: 1520 },
            },
          }
        }
        if (path === '/api/merchant/ammas-table/kitchen-status') {
          return { data: { slug: 'ammas-table', basePrepMinutes: 45, busyPrepBumpMinutes: 0, effectivePrepMinutes: 45, ordersPaused: false, ordersPausedUntil: null, printerHost: '', printerPort: 9100 } }
        }
        if (path === '/api/manage/ammas-table/items/101')
          return { data: { ok: true } }
        if (path === '/api/manage/ammas-table/profile')
          return { data: { ok: true, prepTimeMinutes: 60, deliveryRadiusMeters: 3000 } }
        if (path === '/api/merchant/orders/901/status')
          return { data: { orderId: 901, status: 'PROCESSING' } }
        return { data: {} }
      },
    })

    try {
      await hkScreen.waitFor(() => Boolean(hkScreen.byTestID('native-operator-order-901')), 'home kitchen order renders')
      hkScreen.press(hkScreen.byTestID('native-operator-advance-901')!)
      await hkScreen.waitFor(() => calls.some(c => c.path === '/api/merchant/orders/901/status'), 'home kitchen order advances')
      await hkScreen.settle()

      hkScreen.press(hkScreen.byTestID('native-operator-tab-menu')!)
      await hkScreen.waitFor(() => Boolean(hkScreen.byTestID('native-operator-item-toggle-101')), 'home kitchen dish toggle renders')
      hkScreen.press(hkScreen.byTestID('native-operator-item-toggle-101')!)
      await hkScreen.waitFor(() => calls.some(c => c.path === '/api/manage/ammas-table/items/101'), 'home kitchen dish toggles sold out')
      await hkScreen.settle()

      hkScreen.press(hkScreen.byTestID('native-operator-tab-studio')!)
      await hkScreen.waitFor(() => Boolean(hkScreen.byTestID('native-hk-prep-60')), 'home kitchen studio renders')
      hkScreen.press(hkScreen.byTestID('native-hk-prep-60')!)
      await hkScreen.waitFor(() => calls.some(c => c.path === '/api/manage/ammas-table/profile'), 'home kitchen prep lead time saves')
    }
    finally {
      hkScreen.unmount()
    }

    const farmCalls: Array<{ method: string, path: string, body?: unknown }> = []
    const farmScreen = mountNativeScreen(compiled.code, 'Operator', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'cardoon-farm' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && String(args[0] ?? '').startsWith('tipami.session:'))
          return 'farm-demo-token'
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativefarmvisitorfixture'
      },
      api(path, request) {
        const method = request?.method ?? 'GET'
        const body = request?.body ? JSON.parse(String(request.body)) : undefined
        farmCalls.push({ method, path, body })

        if (path === '/api/me') {
          return {
            data: {
              user: { id: 12, name: 'Iris Calloway', email: 'cardoon@tipami.test' },
              roles: ['farmer'],
              permissions: ['business.manage', 'business.board', 'shares.manage'],
              businesses: [{ id: 8, slug: 'cardoon-farm', name: 'Cardoon Farm', type: 'farm', city: 'Moorpark', offersDineIn: false, role: 'owner' }],
              courier: null,
              surfaces: [],
            },
          }
        }
        if (path === '/api/manage/cardoon-farm') {
          return {
            data: {
              business: {
                id: 8,
                slug: 'cardoon-farm',
                name: 'Cardoon Farm',
                type: 'farm',
                city: 'Moorpark',
                addressPrivate: false,
                currency: 'usd',
                offersDelivery: true,
                offersPickup: true,
                offersDineIn: false,
                selfDelivery: true,
                prepTimeMinutes: 0,
                deliveryRadiusMeters: 40000,
                ordersPaused: false,
                ordersPausedUntil: null,
              },
              items: [],
              hours: [],
              counts: { tables: 0, unavailable: 0, openOrders: 0 },
            },
          }
        }
        if (path === '/api/merchant/cardoon-farm/board') {
          return { data: { business: { id: 8, slug: 'cardoon-farm', name: 'Cardoon Farm', type: 'farm', currency: 'usd', timeZone: 'America/Los_Angeles', selfDelivery: true, isFarm: true, isHomeKitchen: false }, active: [], completed: [], today: { orders: 0, grossCents: 0, netCents: 0 } } }
        }
        if (path === '/api/merchant/cardoon-farm/kitchen-status') {
          return { data: { slug: 'cardoon-farm', basePrepMinutes: 5, busyPrepBumpMinutes: 0, effectivePrepMinutes: 5, ordersPaused: false, ordersPausedUntil: null, printerHost: '', printerPort: 9100 } }
        }
        if (path === '/api/manage/cardoon-farm/shares') {
          return {
            data: {
              market: 'Los Angeles',
              boxesNext: 9,
              activeMembers: 11,
              pausedMembers: 2,
              plans: [{ id: 55, name: 'Small Harvest Box', description: '', feeds: '1-2 people', priceCents: 3200, cadence: 'weekly', dayOfWeek: 3, offersDelivery: true, isActive: true, active: 11, paused: 2, cancelled: 0, perBoxCents: 35200 }],
              members: [{ id: 1, name: 'Alex Rivera', planName: 'Small Harvest Box', status: 'active', fulfilment: 'delivery', nextBoxAt: '2026-12-03', pausedUntil: '', boxesDelivered: 4, hold: null }],
            },
          }
        }
        if (path === '/api/manage/cardoon-farm/shares/plans/55') {
          return {
            data: {
              market: 'Los Angeles',
              boxesNext: 9,
              activeMembers: 11,
              pausedMembers: 2,
              plans: [{ id: 55, name: 'Small Harvest Box', description: '', feeds: '1-2 people', priceCents: 3200, cadence: 'weekly', dayOfWeek: 3, offersDelivery: true, isActive: false, active: 11, paused: 2, cancelled: 0, perBoxCents: 35200 }],
              members: [],
            },
          }
        }
        return { data: {} }
      },
    })

    try {
      await farmScreen.waitFor(() => Boolean(farmScreen.byTestID('native-operator-tab-studio')), 'farm studio tab renders')
      farmScreen.press(farmScreen.byTestID('native-operator-tab-studio')!)
      await farmScreen.waitFor(() => Boolean(farmScreen.byTestID('native-farm-plan-toggle-55')), 'farm CSA plan toggle renders')
      farmScreen.press(farmScreen.byTestID('native-farm-plan-toggle-55')!)
      await farmScreen.waitFor(() => farmCalls.some(c => c.path === '/api/manage/cardoon-farm/shares/plans/55'), 'farm CSA plan toggles active/paused')
    }
    finally {
      farmScreen.unmount()
    }

    const placeCalls: Array<{ method: string, path: string, body?: unknown }> = []
    const placeScreen = mountNativeScreen(compiled.code, 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'cardoon-farm' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && String(args[0] ?? '').startsWith('tipami.session:'))
          return 'buyer-demo-token'
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativebuyervisitorfixture'
      },
      api(path, request) {
        const method = request?.method ?? 'GET'
        const body = request?.body ? JSON.parse(String(request.body)) : undefined
        placeCalls.push({ method, path, body })

        if (path === '/api/businesses/cardoon-farm') {
          return {
            data: {
              business: { id: 8, slug: 'cardoon-farm', name: 'Cardoon Farm', type: 'farm', city: 'Moorpark', address: 'Moorpark', description: 'Weekly harvest boxes.', is_partner: 1, price_tier: 2, rating_average: 4.5, rating_count: 2 },
              status: { state: 'open' },
              ordersPaused: false,
              currency: 'usd',
            },
          }
        }
        if (path === '/api/businesses/cardoon-farm/menu')
          return { data: { business: { id: 8, slug: 'cardoon-farm', currency: 'usd', offersDelivery: true, offersPickup: true, offersDineIn: false }, sections: [] } }
        if (path === '/api/csa/cardoon-farm/plans') {
          return {
            data: [
              { id: 55, name: 'Small Harvest Box', description: 'Fresh greens and roots.', priceCents: 3200, cadence: 'weekly', feeds: '1-2 people', dayOfWeek: 3, offersPickup: true, offersDelivery: true, ordersPaused: false, market: 'los-angeles', testCheckout: false },
            ],
          }
        }
        if (path === '/api/businesses/cardoon-farm/reviews')
          return { data: { reviews: [] } }
        if (path === '/api/csrf')
          return { token: 'csrf-test-token' }
        if (path === '/api/saved')
          return { data: [] }
        if (path === '/api/csa/join')
          return { data: { subscriptionId: 77, nextBoxAt: '2026-12-03' } }
        return { data: {} }
      },
    })

    try {
      await placeScreen.waitFor(() => Boolean(placeScreen.byTestID('native-join-share-55')), 'native farm CSA share button renders')
      await placeScreen.settle()
      placeScreen.press(placeScreen.byTestID('native-join-share-55')!)
      await placeScreen.settle()
      placeScreen.press(placeScreen.byTestID('native-share-confirm')!)
      await placeScreen.waitFor(() => placeCalls.some(c => c.path === '/api/csa/join'), 'native farm CSA join submits')
      await placeScreen.waitFor(() => Boolean(placeScreen.byTestID('native-share-joined')), 'native farm CSA confirmation renders')
    }
    finally {
      placeScreen.unmount()
    }
  }, 60_000)
})
