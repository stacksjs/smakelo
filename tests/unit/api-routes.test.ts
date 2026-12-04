import { beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { resolve } from 'node:path'
import { config } from '@stacksjs/config'
import { fcm } from '@stacksjs/push'
import { route } from '@stacksjs/router'
import { compileNativeBundle } from '@stacksjs/stx/native'
import type { NativeCraft } from '@stacksjs/stx/native'
import { mountNativeScreen, status as nativeStatus, type NativeNode, waitFor as waitForNative } from '@stacksjs/stx/native/testing'
import { localTime } from '../../app/Actions/Business/hours'
import { invalidateMarketplaceConfigCache } from '../../app/Actions/Config/marketplace'
import { placeViewModel } from '../../app/Actions/Business/place-view'
import { translateFor } from '../../app/Actions/Locale/translate'
import { demoKitchenRoster, seedDemoKitchenAccess } from '../../app/Actions/Merchant/demo-kitchen-access'
import type { CourierVehicleType } from '../../app/Actions/Courier/vehicle-type'
import { farmDate } from '../../app/Actions/Csa/calendar'
import { viewerFor } from '../../app/Actions/Account/access'
import type { MerchantConnectProvider } from '../../app/Actions/Payment/merchant-connect'
import { merchantConnectAccess, merchantConnectStatus, startMerchantConnect } from '../../app/Actions/Payment/merchant-connect'
import SendCourierOfferPush from '../../app/Jobs/SendCourierOfferPush'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'
import { createNativeApi, nativeMoney } from '../../resources/functions/native-api'
import { nativeCourierLocation, runNativeCourierLocation, stopNativeCourierLocationBeforeSignOut } from '../../resources/functions/native-courier-location'
import { nativeCourierOffers } from '../../resources/functions/native-courier-offers'
import { nativeCheckout } from '../../resources/lib/native-checkout'

/**
 * The HTTP layer.
 *
 * The actions behind these routes have their own tests. This is the layer
 * above them, which nothing covered: whether a path reaches the handler that
 * was meant, whether a query string arrives as the argument it should,
 * whether a missing thing is a 404 rather than a 200 with nothing in it, and -
 * the part worth the most - whether a route that should be closed is closed.
 *
 * Real requests through the real router. `route.handleRequest` is the same
 * entry point the server uses, so path parameters, query parsing and the JSON
 * envelope are all exercised rather than described.
 *
 * The paths carry no `/api` prefix here because these routes do not: the
 * prefix is added when the API process mounts them.
 */

const database = refreshDatabase({ auth: true })

beforeAll(async () => {
  // Registers all 53 routes on the shared router.
  await import('../../routes/api')
})

async function get(path: string, headers: Record<string, string> = {}): Promise<{ status: number, body: any }> {
  return read(await route.handleRequest(new Request(`http://localhost${path}`, { headers })))
}

/**
 * A POST carries a CSRF token, because every POST here is protected by one.
 *
 * Double-submit: the same value in the `X-CSRF-Token` cookie and the
 * `x-csrf-token` header. A browser will send the cookie automatically and only
 * a page on this origin can read it to set the header, which is what makes the
 * pair worth checking. Sent by default so that a test about who may do
 * something is answered by the permission check rather than by CSRF - and
 * there are tests below for the refusal itself.
 */
const CSRF = 'test-csrf-token-0123456789abcdef'

async function post(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number, body: any }> {
  return read(await route.handleRequest(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': CSRF,
      'cookie': `X-CSRF-Token=${CSRF}`,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })))
}

/** The same POST with nothing to prove it came from a page on this site. */
async function postWithoutCsrf(path: string, body?: unknown): Promise<{ status: number, body: any }> {
  return read(await route.handleRequest(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })))
}

async function read(response: any): Promise<{ status: number, body: any }> {
  const text = await response?.text?.()

  try {
    return { status: Number(response?.status ?? 0), body: JSON.parse(String(text)) }
  }
  catch {
    return { status: Number(response?.status ?? 0), body: text }
  }
}

/** A partner with a market, so prices and currencies resolve. */
function seedShop(overrides: Record<string, unknown> = {}): { businessId: number, marketId: number } {
  const [marketId] = database.seed('markets', [factory.market()])
  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'a-shop',
    name: 'A Shop',
    is_partner: 1,
    offers_pickup: 1,
    market_id: marketId,
    ...overrides,
  })])

  return { businessId, marketId }
}

describe('waitlist visibility', () => {
  test('returns only the count in public and guards the merchant queue', async () => {
    const { businessId } = seedShop({ offers_dine_in: 1, accepts_waitlist: 1 })
    database.seed('waitlist_entries', [
      { uuid: crypto.randomUUID(), business_id: businessId, guest_name: 'Test waiting party', party_size: 2, status: 'waiting' },
      { uuid: crypto.randomUUID(), business_id: businessId, guest_name: 'Test seated party', party_size: 3, status: 'seated' },
    ])

    const publicStatus = await get('/businesses/a-shop/waitlist')
    expect(publicStatus.status).toBe(200)
    expect(publicStatus.body.data).toEqual({ acceptsWaitlist: true, partyCount: 1 })
    expect((await get('/merchant/a-shop/waitlist')).status).toBe(401)
  })
})

describe('finding places', () => {
  test('lists what is there, with a count', async () => {
    seedShop()

    const { status, body } = await get('/businesses')

    expect(status).toBe(200)
    expect(body.count).toBe(1)
    expect(body.data[0].slug).toBe('a-shop')
  })

  test('passes the query string through to the search', async () => {
    // Each of these is a separate parse in the handler, and a filter that
    // silently fails to arrive looks like a search that found nothing.
    seedShop()
    database.seed('businesses', [factory.business({ slug: 'a-cafe', name: 'A Cafe', type: 'cafe' })])

    expect((await get('/businesses?type=cafe')).body.data.map((r: any) => r.slug)).toEqual(['a-cafe'])
    expect((await get('/businesses?q=Shop')).body.data.map((r: any) => r.slug)).toEqual(['a-shop'])
    expect((await get('/businesses?partners_only=1')).body.data.map((r: any) => r.slug)).toEqual(['a-shop'])
    expect((await get('/businesses?limit=1')).body.data.length).toBe(1)
  })

  test('directory pages apply order and availability filters before slicing results', async () => {
    const [pausedMarket] = database.seed('markets', [factory.market({ orders_paused: 1 })])
    database.seed('businesses', [
      factory.business({ name: 'Pickup only', slug: 'pickup-only', is_partner: 1, offers_pickup: 1 }),
      factory.business({ name: 'Paused', slug: 'paused', is_partner: 1, offers_delivery: 1, market_id: pausedMarket }),
      factory.business({ name: 'First delivery', slug: 'first-delivery', is_partner: 1, offers_delivery: 1, rating_average: 5 }),
      factory.business({ name: 'Second delivery', slug: 'second-delivery', is_partner: 1, offers_delivery: 1, rating_average: 4 }),
    ])

    const path = '/businesses?fulfilment=delivery&sort=rating&limit=1'
    expect((await get(path)).body).toMatchObject({ data: [{ slug: 'first-delivery' }], count: 1, total: 2, nextOffset: 1 })
    expect((await get(`${path}&offset=1`)).body).toMatchObject({ data: [{ slug: 'second-delivery' }], count: 1, total: 2, nextOffset: null })
    expect((await get(`${path}&open_now=1`)).body.total).toBe(2)
    expect((await get(`${path}&open_now=confirmed`)).body).toMatchObject({ data: [], total: 0, nextOffset: null })
  })

  test('native Discover loads more and can find a listing beyond the first 200 results', async () => {
    database.seed('businesses', [
      ...Array.from({ length: 201 }, (_, index) => factory.business({
        name: `Local Place ${String(index + 1).padStart(3, '0')}`,
        slug: `local-place-${index + 1}`,
      })),
      factory.business({ name: 'Rose Garden Sushi', slug: 'rose-garden-sushi', latitude: 34.11 }),
      factory.business({ name: 'Wupper Cafe', slug: 'wupper-cafe', latitude: 51.2562, longitude: 7.1508 }),
    ])
    const compiled = await compileNativeBundle({
      screens: { Discover: resolve('resources/native/Discover.stx') },
      initialScreen: 'Discover',
      root: process.cwd(),
      minify: true,
    })
    const origin = 'https://tipami.example.invalid'
    const olderSearchReady = Promise.withResolvers<void>()
    const delayedSearch = Promise.withResolvers<void>()
    let failNextPage = true
    const screen = mountNativeScreen(compiled.code, 'Discover', {
      appURL: origin,
      apiBase: origin,
      viewportWidth: 320,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativedirectoryfixture'
      },
      async api(path, init) {
        if (path.includes('offset=20') && failNextPage) {
          failNextPage = false
          return nativeStatus(503, {})
        }
        const result = await get(path.replace(/^\/api(?=\/)/, ''), init.headers)
        if (path.includes('q=Local')) {
          olderSearchReady.resolve()
          await delayedSearch.promise
        }
        return nativeStatus(result.status, result.body)
      },
    })
    const button = (label: string) => screen.ofType('Pressable').find(node => node.children.some(
      child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
    ))
    try {
      await screen.waitFor(() => screen.texts().includes('Local Place 020'), 'the first directory page loads')
      expect(screen.texts()).toContain('202 places')
      expect(screen.texts()).not.toContain('Local Place 021')
      screen.press(screen.byTestID('native-discover-more')!)
      await screen.waitFor(() => Boolean(button('Try again') && !button('Try again')?.props.disabled), 'a page error offers a retry')
      expect(screen.texts()).toContain('Local Place 001')
      screen.press(screen.byTestID('native-discover-more')!)
      await screen.waitFor(() => screen.texts().includes('Local Place 021'), 'the second directory page appends')
      expect(screen.texts()).toContain('Local Place 001')

      const typeQuery = (query: string) => screen.type(screen.byTestID('native-discover-search')!, query)
      typeQuery('Rose Garden')
      await screen.waitFor(() => screen.texts().includes('Rose Garden Sushi'), 'search finds the listing beyond the old cutoff')
      expect(screen.texts()).toContain('1 place')
      expect(screen.texts()).not.toContain('Local Place 001')

      typeQuery('Local')
      await olderSearchReady.promise
      screen.press(button('Wuppertal')!)
      typeQuery('')
      await screen.waitFor(() => screen.texts().includes('Wupper Cafe'), 'the new market loads')
      delayedSearch.resolve()
      await screen.settle()
      expect(screen.texts()).toContain('Wupper Cafe')
      expect(screen.texts()).not.toContain('Local Place 001')
      expect(screen.mutationErrors).toEqual([])
    }
    finally {
      delayedSearch.resolve()
      screen.unmount()
    }
  }, 30_000)

  test('a nonsense number in the query does not become a filter', async () => {
    // `Number('abc')` is NaN, and a NaN radius passed into the search would
    // exclude everything rather than being ignored.
    seedShop()

    expect((await get('/businesses?lat=abc&lng=abc&radius=abc')).body.count).toBe(1)
  })

  test('one business, by slug', async () => {
    seedShop()

    const { status, body } = await get('/businesses/a-shop')

    expect(status).toBe(200)
    expect(body.data.business.slug).toBe('a-shop')
  })

  test('a business nobody has is a 404, not an empty 200', async () => {
    // A 200 with nothing in it tells a client the request worked and the
    // restaurant has no name.
    const { status } = await get('/businesses/nowhere')

    expect(status).toBe(404)
  })

  test('a menu, by slug', async () => {
    const { businessId } = seedShop()
    const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
    database.seed('products', [factory.product({ name: 'A Dish', business_id: businessId, category_id: categoryId })])

    const { status, body } = await get('/businesses/a-shop/menu')

    expect(status).toBe(200)
    expect(body.data.sections[0].items[0].name).toBe('A Dish')
  })

  test('a menu for a business nobody has is a 404', async () => {
    expect((await get('/businesses/nowhere/menu')).status).toBe(404)
  })
})

function shopWithADish(shop: Record<string, unknown> = {}, product: Record<string, unknown> = {}): { businessId: number, productId: number } {
  const { businessId } = seedShop(shop)
  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
  const [productId] = database.seed('products', [factory.product({ name: 'A Dish', price: 1000, business_id: businessId, category_id: categoryId, ...product })])

  return { businessId, productId }
}

describe('placing an order over HTTP', () => {
  test('a quote prices it without writing anything', async () => {
    // The difference between quoting and ordering is the whole point of
    // having two endpoints: a quote that placed an order would charge people
    // for opening a basket.
    const { productId } = shopWithADish()

    const { status, body } = await post('/orders/quote', {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 2 }],
    })

    expect(status).toBe(200)
    expect(body.data.subtotalCents).toBe(2000)

    const orders = database.connection().query<{ n: number }, []>('SELECT COUNT(*) n FROM orders').get()

    expect(orders!.n).toBe(0)
  })

  test('an ineligible wallet selection is private and cannot place an order', async () => {
    const { productId } = shopWithADish()
    const draft = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }], walletCreditCents: 500 }
    const buyer = { 'x-visitor': 'guestwithoutwalletcredit' }
    const quote = await route.handleRequest(new Request('http://localhost/orders/quote', {
      method: 'POST',
      headers: { ...buyer, 'content-type': 'application/json', 'x-csrf-token': CSRF, 'cookie': `X-CSRF-Token=${CSRF}` },
      body: JSON.stringify(draft),
    }))

    expect(quote?.headers.get('cache-control')).toBe('private, no-store')
    expect(await read(quote)).toMatchObject({ status: 422, body: { code: 'wallet_credit_amount' } })
    const originalStripe = config.payment.stripe
    config.payment.stripe = { ...originalStripe, secretKey: 'sk_test_walletfixture', publishableKey: 'pk_test_walletfixture' }
    try {
      const price = await post('/orders/quote', { ...draft, walletCreditCents: 0 }, buyer)
      expect(await post('/orders', {
        ...draft, placementKey: crypto.randomUUID(), expectedTotalCents: price.body.data.totalCents,
      }, buyer)).toMatchObject({ status: 422, body: { code: 'wallet_credit_amount' } })
    }
    finally {
      config.payment.stripe = originalStripe
    }
    assertDatabaseCount('orders', 0)
    assertDatabaseCount('order_wallet_allocations', 0)
  })

  test('concurrent wallet-only checkouts spend the balance once and recover the winning order without opening Stripe', async () => {
    const { businessId, productId } = shopWithADish()
    const buyer = { 'x-visitor': 'walletcheckoutbuyer1234567' }
    const [customerId] = database.seed('customers', [{
      name: 'Buyer', email: `visitor-${buyer['x-visitor']}@demo.tipami.invalid`, avatar: '',
    }])
    const stripe = config.payment.stripe
    config.payment.stripe = { ...stripe, secretKey: 'sk_test_walletfixture', publishableKey: 'pk_test_walletfixture' }
    try {
      const draft = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
      const quote = await post('/orders/quote', draft, buyer)
      const total = quote.body.data.totalCents
      const [creditId] = database.seed('store_credits', [{
        uuid: crypto.randomUUID(), customer_id: customerId, business_id: businessId, currency: 'usd', amount_cents: total,
      }])
      const reviewed = { ...draft, expectedTotalCents: total, walletCreditCents: total }
      const keys = [crypto.randomUUID(), crypto.randomUUID()]
      const placements = await Promise.all(keys.map(placementKey => post('/orders', { ...reviewed, placementKey }, buyer)))
      const winner = placements.findIndex(placement => placement.status === 201)
      const placed = placements[winner]
      const placementKey = keys[winner]
      expect(placements.filter(placement => placement.status === 201)).toHaveLength(1)
      expect(placements[1 - winner]).toMatchObject({ status: 422, body: { code: 'wallet_credit_amount' } })
      expect(placed).toMatchObject({ status: 201, body: { data: {
        pricing: { walletCreditAppliedCents: total, cashDueCents: 0, totalCents: total },
      } } })
      const { orderId } = placed.body.data
      expect(await post('/orders', { ...reviewed, placementKey }, buyer)).toEqual({ status: 200, body: placed.body })
      expect(await get(`/orders/attempts/${placementKey}`, buyer)).toEqual({ status: 200, body: placed.body })
      expect((await get(`/orders/attempts/${keys[1 - winner]}`, buyer)).status).toBe(404)
      expect((await get(`/orders/attempts/${placementKey}`, { 'x-visitor': 'differentwalletshopper123' })).status).toBe(404)
      expect(await post(`/payment/${orderId}/native`, {}, buyer)).toMatchObject({ status: 200, body: { data: { state: 'complete' } } })
      assertDatabaseHas('order_wallet_allocations', { order_id: orderId, store_credit_id: creditId, amount_cents: total })
      const allocation = database.connection().query<{ captured_at: number }, [number]>('SELECT captured_at FROM order_wallet_allocations WHERE order_id = ?').get(orderId)
      expect(allocation?.captured_at).toBeGreaterThan(0)
      assertDatabaseCount('orders', 1)
      assertDatabaseCount('order_wallet_allocations', 1)
      assertDatabaseCount('payments', 0)
      assertDatabaseCount('jobs', 0)
    }
    finally {
      config.payment.stripe = stripe
    }
  })

  test('requires a fresh review when the order total changes before placement', async () => {
    const { productId } = shopWithADish()
    const buyer = { 'x-visitor': 'quotedtotalguest1234567' }
    const draft = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const quote = await post('/orders/quote', draft, buyer)
    const expectedTotalCents = quote.body.data.totalCents

    database.connection().query('UPDATE products SET price = 1200 WHERE id = ?').run(productId)
    const placementKey = crypto.randomUUID()
    expect(await post('/orders', { ...draft, placementKey, expectedTotalCents }, buyer))
      .toMatchObject({ status: 422, body: { code: 'order_total_changed' } })
    assertDatabaseCount('orders', 0)
    assertDatabaseCount('order_idempotency', 0)
    assertDatabaseCount('ledger_entries', 0)

    const current = await post('/orders/quote', draft, buyer)
    const reviewed = { ...draft, placementKey, expectedTotalCents: current.body.data.totalCents }
    const placed = await post('/orders', reviewed, buyer)
    expect(placed.status).toBe(201)
    expect(placed.body.data.pricing.totalCents).toBe(reviewed.expectedTotalCents)
    expect(await post('/orders', reviewed, buyer)).toEqual({ status: 200, body: placed.body })
    expect(await post('/orders', { ...reviewed, expectedTotalCents }, buyer))
      .toMatchObject({ status: 409, body: { code: 'order_attempt_conflict' } })
    assertDatabaseCount('orders', 1)
  })

  test('concurrent placement and retries after closing recover one private, original receipt', async () => {
    const { businessId, productId } = shopWithADish()
    const owner = { 'x-visitor': 'placementowner123456789' }
    const stranger = { 'x-visitor': 'placementother123456789' }
    const placementKey = crypto.randomUUID()
    const request = { placementKey, businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const results = await Promise.all([post('/orders', request, owner), post('/orders', request, owner)])
    expect(results.map(result => result.status).sort()).toEqual([200, 201])
    const receipt = results[0]!.body.data
    expect(results[1]!.body.data).toEqual(receipt)
    assertDatabaseCount('orders', 1)
    assertDatabaseCount('order_items', 1)
    assertDatabaseCount('order_idempotency', 1)
    const countLedger = () => database.connection().query<{ n: number }, []>('SELECT count(*) AS n FROM ledger_entries').get()!.n
    const ledgerEntries = countLedger()
    expect(ledgerEntries).toBeGreaterThan(0)

    database.seed('business_hours', [{ uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 0, opens_at: 0, closes_at: 0, is_closed: 1 }])
    database.connection().query('UPDATE products SET price = 4000 WHERE id = ?').run(productId)
    expect(await post('/orders/quote', request, owner)).toMatchObject({ status: 422, body: { code: 'order_closed' } })
    expect(await post('/orders', request, owner)).toEqual({ status: 200, body: { data: receipt } })
    expect(await get(`/orders/attempts/${placementKey}`, owner)).toEqual({ status: 200, body: { data: receipt } })
    expect(await get(`/orders/attempts/${placementKey}`, stranger)).toMatchObject({ status: 404 })
    expect(await post('/orders', request, stranger)).toMatchObject({ status: 409, body: { code: 'order_attempt_conflict' } })
    expect(await post('/orders', { ...request, lines: [{ productId, quantity: 2 }] }, owner)).toMatchObject({ status: 409, body: { code: 'order_attempt_conflict' } })
    expect(await post('/orders', { ...request, placementKey: 'invalid' }, owner)).toMatchObject({ status: 422 })
    assertDatabaseCount('orders', 1)
    assertDatabaseCount('order_items', 1)
    expect(countLedger()).toBe(ledgerEntries)

    database.connection().query('DELETE FROM business_hours WHERE business_id = ?').run(businessId)
    const next = await post('/orders', { ...request, placementKey: crypto.randomUUID() }, owner)
    expect(next.status).toBe(201)
    expect(next.body.data.orderId).not.toBe(receipt.orderId)
    expect(next.body.data.pricing.subtotalCents).toBe(4000)
    assertDatabaseCount('orders', 2)
  })

  test('offers a market-local future pickup while closed, with the same time on the receipt', async () => {
    const { businessId, productId } = shopWithADish()
    const timeZone = 'Europe/Berlin'
    const { dayOfWeek } = localTime(new Date(), timeZone)
    database.connection().query('UPDATE markets SET timezone = ?, currency = ? WHERE id = (SELECT market_id FROM businesses WHERE id = ?)').run(timeZone, 'eur', businessId)
    database.seed('business_hours', [
      { uuid: crypto.randomUUID(), business_id: businessId, day_of_week: dayOfWeek, opens_at: 0, closes_at: 0, is_closed: 1 },
      { uuid: crypto.randomUUID(), business_id: businessId, day_of_week: (dayOfWeek + 2) % 7, opens_at: 660, closes_at: 720, is_closed: 0 },
    ])
    const headers = { 'x-visitor': 'buyerorderschedule00123' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const listing = await get('/businesses/a-shop')
    const schedule = await get('/businesses/a-shop/order-times')
    expect(listing.body.data.status.state).toBe('closed')
    expect(schedule.body.data).toMatchObject({ state: 'closed', timeZone })
    const scheduledFor = String(schedule.body.data.days[0].slots[0])
    expect(localTime(new Date(scheduledFor), timeZone).minuteOfDay).toBe(660)

    for (const path of ['/orders/quote', '/orders']) {
      expect(await post(path, order, headers)).toMatchObject({ status: 422, body: { code: 'order_closed' } })
      for (const staleTime of [false, '2025-01-01T12:00:00.000Z', '2026-02-31T12:00:00.000Z']) {
        expect(await post(path, { ...order, scheduledFor: staleTime }, headers))
          .toMatchObject({ status: 422, body: { code: 'order_time_unavailable' } })
      }
    }
    assertDatabaseCount('orders', 0)

    const quote = await post('/orders/quote', { ...order, scheduledFor }, headers)
    const placed = await post('/orders', { ...order, scheduledFor }, headers)
    expect(quote.status).toBe(200)
    expect(placed).toMatchObject({ status: 201, body: { data: { scheduledFor, timeZone, pricing: quote.body.data } } })
    expect((await get(`/orders/track/${placed.body.data.trackingToken}`)).body.data).toMatchObject({ scheduledFor, timeZone })
    expect((await get('/orders/mine', headers)).body.data[0]).toMatchObject({ scheduledFor, timeZone })
    assertDatabaseHas('orders', { id: placed.body.data.orderId, scheduled_for: scheduledFor })
  })

  test('quote and placement price the same bounded quantity', async () => {
    const { productId } = shopWithADish()
    const order = {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 51 }],
    }

    const quote = await post('/orders/quote', order)
    const placed = await post('/orders', order)

    expect(quote.status).toBe(200)
    expect(placed.status).toBe(201)
    expect(quote.body.data).toEqual(placed.body.data.pricing)
    expect(quote.body.data.subtotalCents).toBe(50_000)
  })

  test('quote rejects a dish the kitchen marked unavailable', async () => {
    const { productId } = shopWithADish({}, { is_available: 0 })
    const order = {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 1 }],
    }

    const quote = await post('/orders/quote', order)
    const placed = await post('/orders', order)

    expect(quote.status).toBe(422)
    expect(quote.body.message).toBe('A Dish is not available right now.')
    expect(placed.body.message).toBe(quote.body.message)
  })

  test('delivery needs a confirmed address at both checkout steps', async () => {
    const { productId } = shopWithADish({ offers_delivery: 1 })
    const order = {
      businessSlug: 'a-shop',
      fulfilment: 'delivery',
      deliveryAddress: '100 Unverified Street',
      deliveryLatitude: 34.0195,
      deliveryLongitude: -118.4912,
      lines: [{ productId, quantity: 1 }],
    }

    const quote = await post('/orders/quote', order)
    const placed = await post('/orders', order)

    expect(quote.status).toBe(422)
    expect(quote.body.code).toBe('address_unconfirmed')
    expect(placed.body.message).toBe(quote.body.message)
  })

  test('quote rejects a fulfilment mode the kitchen does not offer', async () => {
    const { productId } = shopWithADish({ offers_delivery: 0 })
    const order = {
      businessSlug: 'a-shop',
      fulfilment: 'delivery',
      lines: [{ productId, quantity: 1 }],
    }

    const quote = await post('/orders/quote', order)
    const placed = await post('/orders', order)

    expect(quote.status).toBe(422)
    expect(quote.body.message).toBe('A Shop does not offer delivery.')
    expect(placed.body.message).toBe(quote.body.message)
  })

  test('a scanned table only takes rounds from its own code', async () => {
    const { businessId, productId } = shopWithADish({ offers_dine_in: 1 })
    database.seed('business_hours', [{ uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 0, opens_at: 0, closes_at: 0, is_closed: 1 }])
    const code = crypto.randomUUID().replaceAll('-', '')
    const otherCode = crypto.randomUUID().replaceAll('-', '')
    const [tableId] = database.seed('tables', [
      { uuid: crypto.randomUUID(), business_id: businessId, label: '7', seats: 3, qr_token: code, is_active: 1 },
      { uuid: crypto.randomUUID(), business_id: businessId, label: '8', seats: 2, qr_token: otherCode, is_active: 1 },
    ])

    const scan = await get(`/table-sessions/${code}`)
    expect(scan.status).toBe(200)
    const tabId = scan.body.data.tab.id
    const order = {
      businessSlug: 'a-shop',
      fulfilment: 'dine_in',
      lines: [{ productId, quantity: 1 }],
      tabId,
    }

    expect((await post('/orders/quote', { ...order, tableCode: otherCode })).status).toBe(422)
    expect((await post('/orders/quote', { ...order, tableCode: code })).status).toBe(200)
    expect(await post('/orders', { ...order, tableCode: code, scheduledFor: '2026-12-01T18:00:00.000Z' }))
      .toMatchObject({ status: 422, body: { code: 'order_time_unavailable' } })
    const placed = await post('/orders', { ...order, tableCode: code })
    expect(placed.status).toBe(201)

    const round = (await get(`/table-sessions/${code}`)).body.data.rounds[0]
    expect(round.orderId).toBe(placed.body.data.orderId)
    expect(round.items[0].name).toBe('A Dish')

    expect((await post(`/tabs/${tabId}/bill`, { tableCode: code, split: { mode: 'invalid' } })).status).toBe(422)
    expect((await post(`/tabs/${tabId}/bill`, { tableCode: code, split: { mode: 'even', diners: 3 } })).status).toBe(503)
    expect((await post(`/tabs/${tabId}/bill/status`, { tableCode: otherCode, reference: 'invalid' })).status).toBe(404)

    const saved = database.connection().query('SELECT table_id, tab_id FROM orders WHERE id = ?').get(round.orderId)
    expect(saved).toEqual({ table_id: tableId, tab_id: tabId })
  })

  test('an order is created and comes back with a way to follow it', async () => {
    const { productId } = shopWithADish()

    const { status, body } = await post('/orders', {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 1 }],
    })

    expect(status).toBe(201)
    expect(body.data.trackingToken).toMatch(/^[0-9a-f]{24}$/)

    const orders = database.connection().query<{ n: number }, []>('SELECT COUNT(*) n FROM orders').get()

    expect(orders!.n).toBe(1)
  })

  test('a refused order is a 4xx, not a 500', async () => {
    // The difference matters to a client: one is "fix your request" and the
    // other is "try again later".
    shopWithADish()

    const { status, body } = await post('/orders', {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId: 999_999, quantity: 1 }],
    })

    expect(status).toBeGreaterThanOrEqual(400)
    expect(status).toBeLessThan(500)
    expect(String(body.message)).toMatch(/no longer on the menu/)
  })

  test('tracking a token nobody has is a 404', async () => {
    expect((await get('/orders/track/deadbeefdeadbeefdeadbeef')).status).toBe(404)
  })

  test('tracking a real token finds the order', async () => {
    const { productId } = shopWithADish()
    const placed = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] })

    const { status, body } = await get(`/orders/track/${placed.body.data.trackingToken}`)

    expect(status).toBe(200)
    expect(body.data.status).toBe('PENDING')
    expect(body.data.totalCents).toBe(placed.body.data.pricing.totalCents)
    expect(body.data.business.slug).toBe('a-shop')
  })

  test('the receipt provides a review QR only after handover', async () => {
    const { productId } = shopWithADish()
    const order = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] })
    const { orderId, trackingToken } = order.body.data
    const tracking = `/orders/track/${trackingToken}`

    expect((await get(`${tracking}/review-code`)).status).toBe(404)
    database.connection().query("UPDATE orders SET status = 'DELIVERED' WHERE id = ?").run(orderId)

    expect((await get(tracking)).body.data.reviewPath).toBe('/places/a-shop#reviews')

    const qr = await route.handleRequest(new Request(`http://localhost${tracking}/review-code`))
    expect(qr.status).toBe(200)
    expect(qr.headers.get('content-type')).toContain('image/svg+xml')
    expect(await qr.text()).toContain('<svg')
  })
})

describe('what is closed to a stranger', () => {
  /*
   * Every one of these gates on a viewer. A route that forgets is not a
   * failing test anywhere else in the suite - the action behind it assumes it
   * was allowed to run, because that is the router's job.
   *
   * 401 rather than 403 when nobody is signed in, because those are different
   * problems: one is answered by signing in and the other never is.
   */
  const closed: Array<[string, string]> = [
    ['GET', '/merchant/a-shop/board'],
    ['POST', '/merchant/orders/1/status'],
    ['POST', '/courier/stops/1/start'],
    ['POST', '/courier/1/ping'],
    ['POST', '/courier/1/pings'],
    ['GET', '/money/balances'],
    ['GET', '/money/business/1'],
    ['POST', '/money/business/1/payout'],
    ['GET', '/claims'],
    ['POST', '/claims/1/approve'],
    ['GET', '/manage/a-shop'],
    ['GET', '/manage/a-shop/codes'],
    ['GET', '/manage/a-shop/review-code'],
    ['GET', '/manage/a-shop/shares'],
    ['GET', '/manage/a-shop/dine-payments'],
    ['POST', '/manage/a-shop/dine-payments/1/refund'],
    ['POST', '/manage/a-shop/hours'],
    ['POST', '/manage/a-shop/fulfilment'],
    ['GET', '/admin/guards'],
    ['GET', '/admin/listings'],
    ['GET', '/admin/listings/a-shop/details'],
    ['POST', '/admin/listings/a-shop/details'],
    ['GET', '/admin/courier-coverage'],
    ['GET', '/admin/delivery-issues'],
    ['POST', '/admin/delivery-issues/1/retry'],
    ['POST', '/admin/delivery-issues/1/cancel'],
    ['POST', '/admin/delivery-issues/1/retry-refund'],
    ['GET', '/admin/cancellation-payments'],
    ['GET', '/admin/cancellation-payments/by-order/1'],
    ['GET', '/admin/cancellation-payments/1/refund-evidence'],
    ['GET', '/admin/connect-transfer-balance'],
    ['GET', '/admin/destination-settlements'],
    ['POST', '/admin/destination-settlements/1/recheck'],
    ['GET', '/admin/wallet-transfers'],
    ['POST', '/admin/wallet-transfers/1/recheck'],
    ['GET', '/admin/farm-box-holds'],
    ['POST', '/admin/cancellation-payments/1/retry'],
    ['GET', '/admin/dine-refunds'],
    ['POST', '/admin/dine-refunds/1/recheck'],
    ['POST', '/admin/courier-coverage/1/1'],
    ['POST', '/admin/listings/a-shop/hide'],
  ]

  for (const [method, path] of closed) {
    test(`${method} ${path} turns away somebody who is not signed in`, async () => {
      seedShop()

      const { status } = method === 'GET' ? await get(path) : await post(path, {})

      expect(status).toBe(401)
    })
  }
})

describe('what a signed-in stranger still may not do', () => {
  /**
   * Somebody signed in, holding the roles named.
   *
   * Roles rather than permissions, because that is how the app grants: the
   * role names live in the database and the map from a role to what it may do
   * lives in `app/Permissions.ts`. Seeding a `role_permissions` row for a
   * made-up role name therefore grants nothing at all, which is a confusing
   * way to write a test that passes for the wrong reason.
   */
  async function signIn(roles: string[] = [], email = `user-${Math.random().toString(36).slice(2, 8)}@example.invalid`): Promise<string> {
    const [userId] = database.seed('users', [{
      name: 'A User',
      email,
      password: 'x',
      uuid: crypto.randomUUID(),
    }])

    database.seed('oauth_clients', [{
      name: 'Personal Access Client',
      secret: 'test',
      provider: 'users',
      redirect: '',
      personal_access_client: 1,
      password_client: 0,
      revoked: 0,
    }])

    for (const name of roles) {
      const role = database.connection().query<{ id: number }, [string]>("SELECT id FROM roles WHERE name = ? AND guard_name = 'web'").get(name)
      const roleId = role?.id ?? database.seed('roles', [{ name, guard_name: 'web', description: '' }])[0]

      database.seed('user_roles', [{ user_id: userId, role_id: roleId }])
    }

    const { createToken } = await import('@stacksjs/auth')
    const token: any = await createToken(userId, 'test', ['*'])

    return String(token?.plainTextToken ?? token?.plainText ?? token?.token ?? token)
  }

  async function connectedShop(market = 'los-angeles') {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const uuid = crypto.randomUUID()
    const { businessId, marketId } = seedShop({ uuid, team_id: teamId })
    database.connection().query('UPDATE markets SET slug = ? WHERE id = ?').run(market, marketId)
    const owner = { authorization: `Bearer ${await signIn(['merchant'], 'connect-owner@example.invalid')}` }
    const ownerId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?')
      .get('connect-owner@example.invalid')!.id
    database.seed('team_members', [{ team_id: teamId, user_id: ownerId, role: 'owner', status: 'active' }])
    const merchant = await merchantConnectAccess(await viewerFor(ownerId), 'a-shop')
    expect(merchant?.canOnboard).toBe(true)
    return { owner, merchant: merchant!, businessId, teamId, uuid }
  }

  test('only staff with access to a business board can register that business’s push device', async () => {
    const [teamId] = database.seed('teams', [{ name: 'Push Kitchen', uuid: crypto.randomUUID() }])
    const { businessId } = seedShop({ team_id: teamId })
    const memberEmail = 'push-member@example.invalid'
    const member = { authorization: `Bearer ${await signIn(['merchant'], memberEmail)}` }
    const memberId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(memberEmail)!.id
    database.seed('team_members', [{ team_id: teamId, user_id: memberId, role: 'member', status: 'active' }])
    const outsider = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const observerEmail = 'push-observer@example.invalid'
    const observer = { authorization: `Bearer ${await signIn([], observerEmail)}` }
    const observerId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(observerEmail)!.id
    database.seed('team_members', [{ team_id: teamId, user_id: observerId, role: 'member', status: 'active' }])
    const body = { businessId, platform: 'android', token: 'sandbox-kitchen-device-token' }

    expect((await post('/push/register', body)).status).toBe(401)
    expect((await post('/push/register', body, outsider)).status).toBe(403)
    expect((await post('/push/register', body, observer)).status).toBe(403)
    expect((await post('/push/register', { ...body, businessId: 1.5 }, member)).status).toBe(422)
    assertDatabaseCount('push_devices', 0)

    expect((await post('/push/register', { ...body, businessId: String(businessId) }, member)).status).toBe(200)
    assertDatabaseHas('push_devices', { business_id: businessId, user_id: memberId, token: body.token, platform: 'android', active: 1 })

    const guestDevice = { platform: 'android', token: 'sandbox-guest-device-token' }
    expect((await post('/push/register', guestDevice, { 'x-visitor': 'guestdevicefixture123' })).status).toBe(200)
    assertDatabaseHas('push_devices', { business_id: null, user_id: null, token: guestDevice.token, platform: 'android', active: 1 })
    const guest = database.connection().query<{ customer_id: number }, [string]>('SELECT customer_id FROM push_devices WHERE token = ?').get(guestDevice.token)
    expect(guest?.customer_id).toBeGreaterThan(0)
  })

  test('a courier can rotate or revoke their own offer device and a revoked registration cannot resume', async () => {
    const email = 'offer-device@example.invalid'
    const owner = { authorization: `Bearer ${await signIn(['courier'], email)}` }
    const ownerId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(email)!.id
    const [courierId] = database.seed('couriers', [factory.courier({ user_id: ownerId })])
    const outsider = { authorization: `Bearer ${await signIn(['courier'])}` }
    const path = `/courier/${courierId}/offer-notifications`
    const registration = { deviceId: crypto.randomUUID(), token: 'first-offer-device-token', locale: 'de' }
    expect((await post(path, registration)).status).toBe(401)
    expect((await post(path, registration, outsider)).status).toBe(403)
    expect((await post(path, registration, owner)).status).toBe(200)
    expect((await post(path, registration, owner)).status).toBe(200)
    assertDatabaseCount('push_devices', 1)
    assertDatabaseHas('push_devices', { uuid: registration.deviceId, user_id: ownerId, courier_id: courierId, token: registration.token, locale: 'de', active: 1 })

    const rotated = { ...registration, token: 'updated-offer-device-token' }
    expect((await post(path, rotated, owner)).status).toBe(200)
    assertDatabaseHas('push_devices', { uuid: registration.deviceId, token: rotated.token, active: 1 })
    expect((await post('/push/register', { platform: 'android', token: rotated.token })).status).toBe(422)

    expect((await post(`${path}/unsubscribe`, registration, outsider)).status).toBe(403)
    expect((await post(`${path}/unsubscribe`, registration, owner)).status).toBe(200)
    expect((await post(`${path}/unsubscribe`, registration, owner)).status).toBe(200)
    expect((await post(path, rotated, owner)).status).toBe(409)
    assertDatabaseHas('push_devices', { uuid: registration.deviceId, courier_id: courierId, active: 0 })

    const cancelled = { ...registration, deviceId: crypto.randomUUID() }
    expect((await post(`${path}/unsubscribe`, cancelled, owner)).status).toBe(200)
    expect((await post(path, cancelled, owner)).status).toBe(409)
  })

  test('only the owning team owner may onboard a merchant to Stripe', async () => {
    const { owner, teamId } = await connectedShop()
    const outsider = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const manager = { authorization: `Bearer ${await signIn(['merchant'], 'connect-manager@example.invalid')}` }
    const managerId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?')
      .get('connect-manager@example.invalid')!.id
    database.seed('team_members', [{ team_id: teamId, user_id: managerId, role: 'admin', status: 'active' }])
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const path = '/manage/a-shop/stripe-connect'
    const onboarding = `${path}/onboarding`

    expect((await get(path)).status).toBe(401)
    expect((await post(onboarding, {})).status).toBe(401)
    for (const user of [outsider, manager]) {
      expect((await get(path, user)).status).toBe(403)
      expect((await post(onboarding, {}, user)).status).toBe(403)
    }
    expect((await get(path, admin)).body.data).toEqual({ state: 'disabled', connected: false, canOnboard: false })
    expect((await post(onboarding, {}, admin)).status).toBe(403)
    expect((await get(path, owner)).body.data).toEqual({ state: 'disabled', connected: false, canOnboard: true })
    expect((await post(onboarding, {}, owner)).body.code).toBe('disabled')
    assertDatabaseCount('business_connect_accounts', 0)
  })

  test.each([['los-angeles', 'US'], ['nordrhein-westfalen', 'DE']] as const)('retries Stripe onboarding and checks provider readiness in %s', async (market, country) => {
    const { merchant, businessId, uuid } = await connectedShop(market)
    const originalOrigin = config.app.url
    config.app.url = 'https://tipami.example.invalid'
    try {
      type Account = Awaited<ReturnType<MerchantConnectProvider['retrieve']>>
      let account: Account | undefined
      const accountKeys: string[] = []
      const links: Parameters<MerchantConnectProvider['onboardingLink']>[0][] = []
      let rejectCreate = true
      let rejectLink = true
      let linkUrl = 'https://accounts.stripe.com/r/fixture'
      const provider: MerchantConnectProvider = {
        create: async (params, key) => {
          accountKeys.push(key)
          expect(params).toMatchObject({
            dashboard: 'express',
            contact_email: 'connect-owner@example.invalid',
            identity: { country: country.toLowerCase() },
            defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
            configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
            metadata: { tipamiBusiness: uuid, tipamiConnect: key },
          })
          if (country === 'DE')
            expect(params.configuration?.merchant?.capabilities?.card_payments?.requested).toBe(true)
          else
            expect(params.configuration?.merchant).toBeUndefined()
          if (rejectCreate)
            throw new Error('Provider did not return the created account')
          account = {
            id: 'acct_tipamifixture1', livemode: false, closed: false, identity: { country },
            metadata: { tipamiBusiness: uuid, tipamiConnect: key },
          }
          return account
        },
        retrieve: async (id) => {
          expect(id).toBe(account?.id)
          return account!
        },
        onboardingLink: async (params) => {
          links.push(params)
          assertDatabaseHas('business_connect_accounts', {
            business_id: businessId,
            stripe_account_id: account!.id,
            onboarding_contact_email: null,
          })
          if (rejectLink)
            throw new Error('Provider did not return a link')
          return { url: linkUrl, account: account!.id, livemode: false }
        },
      }
      const loadProvider = async () => provider
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'new', connected: false })
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ reason: 'missing' })
      assertDatabaseCount('business_connect_accounts', 0)
      expect(await startMerchantConnect(merchant, false, loadProvider)).toEqual({ reason: 'unavailable' })
      assertDatabaseCount('business_connect_accounts', 1)
      assertDatabaseHas('business_connect_accounts', { business_id: businessId, onboarding_contact_email: 'connect-owner@example.invalid' })
      database.connection().query('UPDATE users SET email = ? WHERE id = ?').run('renamed-owner@example.invalid', merchant.viewerId)
      const renamedOwner = await merchantConnectAccess(await viewerFor(merchant.viewerId), 'a-shop')
      expect(renamedOwner?.contactEmail).toBe('renamed-owner@example.invalid')
      rejectCreate = false
      expect(await startMerchantConnect(renamedOwner!, false, loadProvider)).toEqual({ reason: 'unavailable' })
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'onboarding', connected: true })

      rejectLink = false
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({
        data: { state: 'onboarding', url: 'https://accounts.stripe.com/r/fixture' },
      })
      expect(accountKeys).toEqual([accountKeys[0]!, accountKeys[0]!])
      expect(links).toEqual([links[0]!, links[0]!])
      expect(links[0]).toMatchObject({
        account: account!.id,
        use_case: {
          type: 'account_onboarding',
          account_onboarding: {
            return_url: 'https://tipami.example.invalid/manage?business=a-shop&connect=return#stripe-connect',
            refresh_url: 'https://tipami.example.invalid/manage?business=a-shop&connect=refresh#stripe-connect',
          },
        },
      })
      linkUrl = 'https://connect.stripe.com/setup/c/fixture'
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ data: { state: 'onboarding', url: linkUrl } })
      for (const host of ['accounts.stripe.com', 'connect.stripe.com']) {
        linkUrl = `https://${host}.example.invalid/r/fixture`
        expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ reason: 'review' })
      }
      account = { ...account!, livemode: true }
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'review', connected: false })
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ reason: 'review' })
      account = {
        ...account!, livemode: false,
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'active', status_details: [] } } } } },
      }
      if (country === 'DE') {
        expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'onboarding', connected: true })
        account.configuration!.merchant = { capabilities: { card_payments: { status: 'active', status_details: [] } } }
      }
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'ready', connected: true })
      expect(await startMerchantConnect(merchant, false, loadProvider)).toEqual({ data: { state: 'ready' } })
      account = { ...account, closed: true }
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'review', connected: false })
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ reason: 'review' })
      account = {
        ...account, closed: false,
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'unsupported', status_details: [] } } } } },
      }
      expect(await merchantConnectStatus(merchant, loadProvider)).toMatchObject({ state: 'review', connected: false })
      expect(await startMerchantConnect(merchant, true, loadProvider)).toEqual({ reason: 'review' })
      expect(links).toHaveLength(5)
    }
    finally {
      config.app.url = originalOrigin
    }
  })

  test('only operations sees grouped farm holds without member identifiers or destinations', async () => {
    const { businessId, marketId } = seedShop({ type: 'farm', offers_delivery: 1 })
    const now = new Date()
    const timezone = farmDate(now, 'America/Los_Angeles').hour >= 5 ? 'America/Los_Angeles' : 'Europe/Berlin'
    const date = farmDate(now, timezone).date
    database.connection().query('UPDATE markets SET timezone = ?, name = ? WHERE id = ?').run(timezone, 'Test Market', marketId)
    const [planId] = database.seed('csa_plans', [factory.csaPlan({ business_id: businessId, offers_delivery: 1 })])
    for (const name of ['First private member', 'Second private member']) {
      const [customerId] = database.seed('customers', [{ name, email: crypto.randomUUID() + '@example.invalid', avatar: '' }])
      database.seed('csa_subscriptions', [{
        csa_plan_id: planId,
        customer_id: customerId,
        status: 'active',
        fulfilment: 'delivery',
        next_box_at: date,
        delivery_address: 'A private destination',
      }])
    }
    const path = '/admin/farm-box-holds'
    expect((await get(path, { authorization: `Bearer ${await signIn(['farmer'])}` })).status).toBe(403)
    const request = new Request('http://localhost' + path, { headers: { authorization: `Bearer ${await signIn(['admin'])}` } })
    const response = await route.handleRequest(request)
    expect(response?.headers.get('cache-control')).toBe('private, no-store')
    const result = await read(response)
    expect(result.status).toBe(200)
    expect(result.body.data).toEqual([{
      farm: 'A Shop', market: 'Test Market', packingDate: date, reason: 'address_unconfirmed', count: 2,
    }])
  })

  test('being signed in is not the same as being allowed', async () => {
    // 403, not 401: this person is known and still may not do it. Answering
    // 401 would send them to a sign-in page they are already past.
    seedShop()
    const token = await signIn()

    const { status, body } = await get('/admin/guards', { authorization: `Bearer ${token}` })

    expect(status).toBe(403)
    expect(String(body.message)).toMatch(/not yours to do/)
  })

  test('and having the permission is', async () => {
    seedShop()
    const token = await signIn(['admin'])

    const { status, body } = await get('/admin/guards', { authorization: `Bearer ${token}` })

    expect(status).toBe(200)
    expect(body.data.results).toHaveLength(6)
    expect(body.data.results.find((check: { key: string }) => check.key === 'payments'))
      .toMatchObject({ title: 'Sandbox payments only', detail: expect.any(String) })
  })

  test('guard findings follow the dashboard locale, with the request locale as fallback', async () => {
    seedShop()
    const token = await signIn(['admin'])
    const headers = { authorization: `Bearer ${token}` }

    for (const [locale, title, contactDetail] of [
      ['de', 'Nur Sandbox-Zahlungen', 'Kundendatensatz'],
      ['nl', 'Alleen sandbox-betalingen', 'klantregel'],
      ['unsupported', 'Sandbox payments only', 'customer row'],
    ]) {
      const { status, body } = await get(`/admin/guards?locale=${locale}`, headers)

      expect(status).toBe(200)
      expect(body.data.results.find((check: { key: string }) => check.key === 'payments').title).toBe(title)
      const contact = body.data.results.find((check: { key: string }) => check.key === 'contact')
      expect(contact.detail).toContain(`${contact.detailValues.count} ${contactDetail}`)
    }
  })

  test('a role that runs a restaurant does not run the site', async () => {
    // A merchant may manage their own business and nothing else. The
    // operations pages are a different role, and the check is per action
    // rather than per sign-in.
    seedShop()
    const token = await signIn(['merchant'])

    expect((await get('/admin/guards', { authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await get('/admin/listings', { authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await get('/money/balances', { authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await post('/money/courier/1/payout', { amountCents: 200, currency: 'eur' }, { authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await get('/admin/courier-coverage', { authorization: `Bearer ${token}` })).status).toBe(403)
    expect((await post('/admin/courier-coverage/1/1', { enabled: true }, { authorization: `Bearer ${token}` })).status).toBe(403)
  })

  test('operations can correct a public listing without changing its URL or attribution', async () => {
    const { marketId } = seedShop({ source: 'fsq', source_id: 'fsq-existing' })
    database.seed('businesses', [factory.business({ slug: 'private-kitchen', type: 'home_kitchen', market_id: marketId })])
    const operator = { authorization: `Bearer ${await signIn(['admin'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const path = '/admin/listings/a-shop/details'
    expect((await get(path, merchant)).status).toBe(403)
    expect((await post(path, {}, merchant)).status).toBe(403)
    expect((await get('/admin/listings/private-kitchen/details', operator)).status).toBe(404)
    const { status, body: { data: original } } = await get(path, operator)
    expect(status).toBe(200)
    expect(original).toMatchObject({ slug: 'a-shop', source: 'fsq', details: { name: 'A Shop' } })

    const details = {
      name: 'Bluebird Café', description: 'Seasonal food and coffee.', cuisine: 'Bakery',
      phone: '+49 202 123456', website: 'https://example.test/menu',
    }
    const revision = original.revision
    expect((await post(path, { revision, details: { ...details, website: 'javascript:void(0)' } }, operator)).status).toBe(422)
    expect((await post(path, { revision, details: { ...details, phone: 'call us' } }, operator)).status).toBe(422)
    expect((await post(path, { revision, details }, operator)).status).toBe(200)
    expect((await post(path, { revision, details: original.details }, operator)).status).toBe(409)
    expect((await post('/admin/listings/private-kitchen/details', { revision, details }, operator)).status).toBe(404)

    const { body: { data: place } } = await get('/businesses/a-shop')
    expect(place.business).toMatchObject({ ...details, slug: 'a-shop', source: 'fsq', source_id: 'fsq-existing', market_id: marketId })
    expect(placeViewModel(place)).toMatchObject({ phoneLink: 'tel:+49202123456', website: details.website })
    expect(placeViewModel({ business: { ...place.business, type: 'home_kitchen' } })).toMatchObject({ phoneLink: '', website: '' })
    expect((await get('/businesses?q=Bluebird')).body.data.map((row: { slug: string }) => row.slug)).toEqual(['a-shop'])
  })

  test('operations can reach every matching listing when two pages share the same name', async () => {
    const { marketId } = seedShop()
    database.seed('businesses', Array.from({ length: 240 }, (_, index) => factory.business({
      name: 'Bakery',
      slug: `bakery-${index}`,
      market_id: marketId,
    })))
    const rows = Array.from({ length: 62 }, (_, index) => ({
      name: 'Café: Linden',
      slug: `listing-${index}`,
      market_id: marketId,
      deleted_at: index === 60 ? '2026-03-01T00:00:00.000Z' : null,
    }))
    database.seed('businesses', rows.map(row => factory.business(row)))
    const operator = { authorization: `Bearer ${await signIn(['admin'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const search = '/admin/listings?q=' + encodeURIComponent('CAFÉ: LINDEN')
    const first = await get(search, operator)

    expect(first.status).toBe(200)
    expect(first.body.data.map((row: { slug: string }) => row.slug)).toEqual(rows.slice(0, 60).map(row => row.slug))
    expect(first.body.nextCursor).toEqual(expect.any(String))
    const next = search + '&after=' + encodeURIComponent(first.body.nextCursor)
    const second = await get(next, operator)
    expect(second.status).toBe(200)
    expect(second.body.data).toMatchObject([{ slug: 'listing-60', hidden: true }, { slug: 'listing-61', hidden: false }])
    expect(second.body.nextCursor).toBeNull()
    expect((await get(next, merchant)).status).toBe(403)
    expect((await get(search + '&after=invalid', operator)).status).toBe(422)
  })

  test('operations can find orderable listings without an active user allowed on their kitchen board', async () => {
    const { marketId } = seedShop()
    const [staffed, inactive, customer] = database.seed('teams', ['Staffed', 'Inactive', 'Customer'].map(name => ({ name })))
    const operator = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const farmOwner = { authorization: `Bearer ${await signIn(['farmer'], 'kitchen-farmer@example.invalid')}` }
    await signIn(['merchant'], 'inactive-merchant@example.invalid')
    await signIn(['customer'], 'kitchen-customer@example.invalid')
    const userId = (email: string) => database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(email)!.id
    database.seed('team_members', [
      { team_id: staffed, user_id: userId('kitchen-farmer@example.invalid'), role: 'owner', status: 'active' },
      { team_id: inactive, user_id: userId('inactive-merchant@example.invalid'), role: 'owner', status: 'suspended' },
      { team_id: customer, user_id: userId('kitchen-customer@example.invalid'), role: 'owner', status: 'active' },
    ])
    const missing = Array.from({ length: 60 }, (_, i) => ({ name: 'Café Berg', slug: `cafe-berg-${i}`, team_id: inactive }))
    database.seed('businesses', [
      ...missing,
      { name: 'Café Berg', slug: 'cafe-berg-role-missing', team_id: customer },
      { name: 'Café Berg', slug: 'cafe-berg-staffed', team_id: staffed, type: 'farm' },
      { name: 'Café Berg', slug: 'cafe-berg-no-ordering', offers_pickup: 0 },
      { name: 'Café Berg', slug: 'cafe-berg-directory', is_partner: 0 },
    ].map(row => factory.business({
      market_id: marketId, is_partner: 1, offers_delivery: 0, offers_pickup: 1, offers_dine_in: 0, ...row,
    })))

    const path = '/admin/listings?kitchen=missing&q=' + encodeURIComponent('CAFÉ BERG')
    expect((await get(path)).status).toBe(401)
    expect((await get(path, farmOwner)).status).toBe(403)
    const response = await route.handleRequest(new Request(`http://localhost${path}`, { headers: operator }))
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const first = await read(response)
    expect(first.status).toBe(200)
    expect(first.body.data.map((row: { slug: string, kitchenAccess: string }) => [row.slug, row.kitchenAccess]))
      .toEqual(missing.map(row => [row.slug, 'missing']))
    const second = await get(`${path}&after=${encodeURIComponent(first.body.nextCursor)}`, operator)
    expect(second.body.data).toMatchObject([{ slug: 'cafe-berg-role-missing', kitchenAccess: 'missing' }])
    expect(second.body.nextCursor).toBeNull()

    const ready = await get('/admin/listings?q=cafe-berg-staffed', operator)
    expect(ready.body.data).toMatchObject([{ slug: 'cafe-berg-staffed', kitchenAccess: 'ready' }])
    expect((await get('/merchant/cafe-berg-staffed/board', farmOwner)).status).toBe(200)
    expect((await get('/merchant/cafe-berg-role-missing/board', farmOwner)).status).toBe(403)
    expect((await get('/admin/listings?q=cafe-berg-no-ordering', operator)).body.data).toMatchObject([{ kitchenAccess: null }])
    expect((await get('/admin/listings?q=cafe-berg-directory', operator)).body.data).toMatchObject([{ kitchenAccess: null }])
  })

  test('a provisioned demo kitchen signs in to its own board and keeps existing accounts and shared teams untouched', async () => {
    const { Auth, createBqbRbacStore, setRbacStore } = await import('@stacksjs/auth')
    setRbacStore(createBqbRbacStore())
    database.seed('roles', [{ name: 'kitchen', guard_name: 'web', description: '' }])
    const { marketId } = seedShop()
    const [team, shared, collision] = database.seed('teams', ['Kitchen', 'Shared', 'Collision'].map(name => ({ name })))
    const slug = 'bergischer-kaffeegarten'
    const other = 'kaffeehaus-nordbahn'
    const taken = 'baeckerei-morgenrot'
    database.seed('businesses', [
      { slug, team_id: team },
      { slug: other, team_id: shared },
      { slug: 'shared-other-business', team_id: shared },
      { slug: taken, team_id: collision },
    ].map(values => factory.business({ source: 'partner', market_id: marketId, is_partner: 1, offers_pickup: 1, ...values })))
    const collisionToken = await signIn(['customer'], `kitchen-${taken}@tipami.test`)
    const operator = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const password = crypto.randomUUID() + crypto.randomUUID()
    const hash = await Bun.password.hash(password, { algorithm: 'bcrypt', cost: 12 })
    const roster = demoKitchenRoster(JSON.stringify({ [slug]: hash, [other]: hash, [taken]: hash }))
    expect(() => demoKitchenRoster(JSON.stringify({ [slug]: password }))).toThrow('invalid bcrypt hash')
    expect(() => demoKitchenRoster(JSON.stringify({ 'a-shop': hash }))).toThrow('unknown partner')
    expect(await seedDemoKitchenAccess(roster)).toEqual({ created: 1, skipped: 2 })
    expect(await seedDemoKitchenAccess(roster)).toEqual({ created: 0, skipped: 2 })

    const session = await Auth.login({ email: `kitchen-${slug}@tipami.test`, password })
    expect(session?.token).toEqual(expect.any(String))
    const kitchen = { authorization: `Bearer ${session?.token}` }
    expect((await get('/me', kitchen)).body.data.surfaces).toEqual([
      { key: 'kitchen', href: `/kitchen?business=${slug}`, businessSlug: slug },
    ])
    expect((await get(`/merchant/${slug}/board`, kitchen)).status).toBe(200)
    expect((await get(`/merchant/${other}/board`, kitchen)).status).toBe(403)
    expect((await get(`/merchant/${taken}/board`, { authorization: `Bearer ${collisionToken}` })).status).toBe(403)
    expect((await get(`/admin/listings?q=${slug}`, operator)).body.data).toMatchObject([{ kitchenAccess: 'ready' }])
  })

  test('a merchant publishes timed section and dish menus without changing a shared section for another restaurant', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const [sectionId] = database.seed('categories', [{ name: 'Breakfast', slug: 'breakfast', display_order: 1, is_active: 1 }])
    const { businessId, productId } = shopWithADish({ team_id: teamId }, { category_id: sectionId })
    const [otherBusiness] = database.seed('businesses', [factory.business({ slug: 'other-menu-shop', is_partner: 1 })])
    const [otherProduct] = database.seed('products', [factory.product({ business_id: otherBusiness, category_id: sectionId })])
    const owner = { authorization: `Bearer ${await signIn(['merchant'], 'menu-hours-owner@example.invalid')}` }
    const ownerId = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get('menu-hours-owner@example.invalid')!.id
    database.seed('team_members', [{ team_id: teamId, user_id: ownerId, role: 'owner' }])
    const outsider = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const editor = '/manage/a-shop/menu-availability'
    const menu = '/businesses/a-shop/menu'
    const buyer = { 'x-visitor': 'timedmenubuyer123456789' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const nextDay = new Date(Date.now() + 86_400_000)
    nextDay.setUTCHours(11, 0, 0, 0)
    const weekday = nextDay.getUTCDay()
    database.connection().query("UPDATE markets SET timezone = 'UTC' WHERE id = (SELECT market_id FROM businesses WHERE id = ?)").run(businessId)
    database.seed('business_hours', [0, 1, 2, 3, 4, 5, 6].map(day_of_week => ({
      uuid: crypto.randomUUID(), business_id: businessId, day_of_week, opens_at: 0, closes_at: 1440, is_closed: 0,
    })))

    expect((await get(editor, outsider)).status).toBe(403)
    const { data } = (await get(editor, owner)).body
    const section = data.targets.find((target: { scope: string }) => target.scope === 'section')
    const item = data.targets.find((target: { scope: string }) => target.scope === 'item')
    const sectionWindow = { dayOfWeek: weekday, opensAt: 600, closesAt: 720 }
    const itemWindow = { dayOfWeek: weekday, opensAt: 660, closesAt: 750 }

    expect(await post(editor, { ...section, windows: [sectionWindow] }, outsider)).toMatchObject({ status: 403 })
    expect(await post(editor, { ...item, id: otherProduct, windows: [itemWindow] }, owner)).toMatchObject({ status: 404 })
    expect(await post(editor, { ...section, windows: [{ ...sectionWindow, closesAt: 600 }] }, owner))
      .toMatchObject({ status: 422, body: { reason: 'invalid' } })
    expect(await post(editor, { ...section, windows: [sectionWindow] }, owner)).toMatchObject({ status: 200 })
    const saved = await post(editor, { ...item, windows: [itemWindow] }, owner)
    expect(saved).toMatchObject({ status: 200, body: { data: { windows: [itemWindow] } } })
    expect(await post(editor, { ...item, windows: [itemWindow] }, owner)).toEqual(saved)
    expect(await post(editor, { ...item, windows: [] }, owner)).toMatchObject({ status: 409, body: { target: { windows: [itemWindow] } } })

    expect((await get(menu)).body.data.sections[0].items[0]).toMatchObject({ timed: true, availableAtMenuTime: false })
    expect((await get('/businesses/a-shop')).body.data.menu[0].items[0]).toMatchObject({ timed: true, availableAtMenuTime: false })
    expect((await get('/businesses/other-menu-shop/menu')).body.data.sections[0].items[0]).toMatchObject({ timed: false, availableAtMenuTime: true })
    expect(await get(menu + '?scheduledFor=bad')).toMatchObject({ status: 422 })
    expect(await post('/orders/quote', order, buyer)).toMatchObject({ status: 422, body: { code: 'menu_item_time_unavailable' } })
    expect(await post('/orders', order, buyer)).toMatchObject({ status: 422, body: { code: 'menu_item_time_unavailable' } })

    const scheduledFor = nextDay.toISOString()
    expect((await get(menu + '?scheduledFor=' + encodeURIComponent(scheduledFor))).body.data.sections[0].items[0])
      .toMatchObject({ timed: true, availableAtMenuTime: true })
    expect(await post('/orders/quote', { ...order, scheduledFor }, buyer)).toMatchObject({ status: 200 })
    expect(await post('/orders', { ...order, scheduledFor }, buyer)).toMatchObject({ status: 201, body: { data: { scheduledFor } } })
    const beyondSection = new Date(nextDay.valueOf() + 3_600_000).toISOString()
    expect((await get(menu + '?scheduledFor=' + encodeURIComponent(beyondSection))).body.data.sections[0].items[0])
      .toMatchObject({ timed: true, availableAtMenuTime: false })
    expect(await post('/orders', { ...order, scheduledFor: beyondSection }, buyer))
      .toMatchObject({ status: 422, body: { code: 'menu_item_time_unavailable' } })
    assertDatabaseCount('orders', 1)

    expect(await post(editor, { ...saved.body.data, windows: [] }, owner)).toMatchObject({ status: 200 })
    assertDatabaseCount('menu_availabilities', 1)
  })

  test('a merchant edits split hours atomically and stale or overlapping edits leave the schedule intact', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { businessId } = seedShop({ team_id: teamId })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'], 'hours-owner@example.invalid')}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const outsider = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const [night, allDay] = database.seed('business_hours', [
      { uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 0, opens_at: 1320, closes_at: 120, is_closed: 0 },
      { uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 2, opens_at: 0, closes_at: 1440, is_closed: 0 },
    ])
    const path = '/manage/a-shop'
    const readDay = async (number: number) => (await get(path, merchant)).body.data.hours.find((day: { dayOfWeek: number }) => day.dayOfWeek === number)
    const write = (draft: unknown) => post(`${path}/hours`, draft, merchant)
    const intervals = [{ opensAt: 660, closesAt: 840 }, { opensAt: 1020, closesAt: 1320 }]
    const original = await readDay(1)
    const draft = { dayOfWeek: 1, revision: original.revision, isClosed: false, intervals: intervals.toReversed() }

    expect(original).toMatchObject({ isClosed: true, intervals: [] })
    expect((await post(`${path}/hours`, draft)).status).toBe(401)
    expect((await post(`${path}/hours`, draft, outsider)).status).toBe(403)
    expect((await get(path, outsider)).status).toBe(403)
    expect(await write(draft)).toMatchObject({ status: 200, body: { data: { day: { intervals } } } })
    const monday = await readDay(1)
    expect(monday.intervals).toEqual(intervals)
    expect(await write(draft)).toMatchObject({ status: 200, body: { data: { day: monday } } })
    expect(await write({ ...draft, intervals: [intervals[0]] })).toMatchObject({ status: 409, body: { day: monday, reason: 'conflict' } })
    expect(await write({ dayOfWeek: 1, opensAt: 600, closesAt: 840, isClosed: false })).toMatchObject({ status: 409 })
    expect((await get('/businesses/a-shop')).body.data.hours.filter((hour: { dayOfWeek: number }) => hour.dayOfWeek === 1))
      .toEqual(intervals.map(shift => ({ ...shift, isClosed: false, dayOfWeek: 1 })))

    const change = (intervals: unknown, day = monday) => write({ dayOfWeek: day.dayOfWeek, revision: day.revision, isClosed: false, intervals })
    expect(await change([{ opensAt: 660, closesAt: 840 }, { opensAt: 780, closesAt: 900 }])).toMatchObject({ status: 422, body: { reason: 'overlap' } })
    expect(await change([{ opensAt: 119, closesAt: 180 }])).toMatchObject({ status: 422, body: { reason: 'overlap' } })
    expect(await change([{ opensAt: 1320, closesAt: 120 }])).toMatchObject({ status: 422, body: { reason: 'overlap' } })
    const saturday = await readDay(6)
    expect(await change([{ opensAt: 1380, closesAt: 120 }], saturday)).toMatchObject({ status: 200 })
    const sunday = await readDay(0)
    expect(await change([{ opensAt: 119, closesAt: 180 }], sunday)).toMatchObject({ status: 422, body: { reason: 'overlap' } })
    expect(await change([{ opensAt: 119.5, closesAt: 180 }])).toMatchObject({ status: 422, body: { reason: 'invalid' } })
    expect(await change([{ opensAt: 780, closesAt: 780 }])).toMatchObject({ status: 422, body: { reason: 'invalid' } })
    expect(await change([])).toMatchObject({ status: 422, body: { reason: 'invalid' } })
    expect(await readDay(1)).toEqual(monday)
    expect(sunday.intervals).toEqual([{ opensAt: 1320, closesAt: 1560 }])
    expect((await readDay(2)).intervals).toEqual([{ opensAt: 0, closesAt: 1440 }])
    const { body: { data: listing } } = await get('/businesses/a-shop')
    expect(placeViewModel(listing).week).toContainEqual({ name: 'Monday', text: '11:00 to 14:00, 17:00 to 22:00' })
    expect(placeViewModel(listing).week).toContainEqual({ name: 'Tuesday', text: 'Open 24 hours' })
    expect(placeViewModel(listing).week).toContainEqual({ name: 'Sunday', text: '22:00 to 02:00 next day' })

    const changed = [{ opensAt: 120, closesAt: 840 }, { opensAt: 840, closesAt: 1200 }]
    expect(await change(changed)).toMatchObject({ status: 200, body: { data: { day: { intervals: changed } } } })
    expect(await change([changed[1]], await readDay(1))).toMatchObject({ status: 200, body: { data: { day: { intervals: [changed[1]] } } } })
    expect(await write({ dayOfWeek: 1, revision: (await readDay(1)).revision, isClosed: true, intervals: [] }))
      .toMatchObject({ status: 200, body: { data: { day: { isClosed: true, intervals: [] } } } })
    const rows = database.connection().query('SELECT day_of_week, opens_at, closes_at, is_closed FROM business_hours WHERE business_id = ? AND day_of_week = 1').all(businessId)
    expect(rows).toEqual([{ day_of_week: 1, opens_at: 0, closes_at: 0, is_closed: 1 }])
    assertDatabaseHas('business_hours', { id: night, opens_at: 1320, closes_at: 120 })
    assertDatabaseHas('business_hours', { id: allDay, opens_at: 0, closes_at: 1440 })
  })

  test('only the merchant team can fetch a reusable public review QR', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    seedShop({ team_id: teamId })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const unrelated = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const path = '/manage/a-shop/review-code'
    expect((await get(path, unrelated)).status).toBe(403)
    const response = await route.handleRequest(new Request(`http://localhost${path}`, { headers: merchant }))
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const { data } = await response.json()
    const review = new URL(data.url)
    expect(data.name).toBe('A Shop')
    expect(data.svg).toStartWith('<svg')
    expect(review.pathname + review.search + review.hash).toBe('/places/a-shop#reviews')
    expect((await get('/businesses/a-shop/reviews')).body.data.canReview).toBe(true)
  })

  test('a merchant can publish, edit and archive a new dish without rewriting earlier orders', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { businessId } = seedShop({ team_id: teamId })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const stranger = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const [otherBusiness] = database.seed('businesses', [factory.business({ slug: 'other-shop', is_partner: 1 })])
    const [foreignSection] = database.seed('categories', [{ name: 'Other shop section', slug: 'other-section', display_order: 1, business_id: otherBusiness }])
    const editor = '/manage/a-shop/item-editor'
    const items = '/manage/a-shop/items'
    const requestId = crypto.randomUUID()
    const draft = { name: 'Charred red pepper', description: 'Slow-roasted peppers', priceCents: 850, prepMinutes: 12, categoryId: null, newSection: 'Small plates', requestId }
    expect((await get(editor)).status).toBe(401)
    expect((await post(items, draft, stranger)).status).toBe(403)
    expect((await post(items, { ...draft, newSection: '', categoryId: foreignSection }, merchant)).body.reason).toBe('section')
    expect((await post(items, { ...draft, priceCents: 0.1 }, merchant)).status).toBe(422)

    const attempts = await Promise.all([post(items, draft, merchant), post(items, draft, merchant)])
    expect(attempts.map(reply => reply.status)).toEqual([201, 201])
    const { id } = attempts[0]!.body.data
    expect(attempts[1]!.body.data).toEqual({ id })
    assertDatabaseCount('products', 1)
    const { data: saved } = (await get(`${editor}?item=${id}`, merchant)).body
    const section = saved.sections[0]
    expect(saved.item).toMatchObject({ id, name: draft.name, isAvailable: false, archived: false, categoryId: section.id })
    assertDatabaseHas('categories', { id: section.id, business_id: businessId, name: 'Small plates' })

    const buyer = { 'x-visitor': 'testmenuitemguest2026' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId: id, quantity: 1 }] }
    const menu = async () => (await get('/businesses/a-shop/menu')).body.data
    const placeMenu = async () => (await get('/businesses/a-shop')).body.data.menu
    expect((await menu()).sections).toEqual([])
    expect(await placeMenu()).toEqual([])
    expect((await post('/orders/quote', order, buyer)).status).toBe(422)
    expect((await post(`${items}/${id}`, { isAvailable: true }, merchant)).status).toBe(200)
    expect((await menu()).sections).toMatchObject([{ name: 'Small plates', items: [{ id, name: draft.name, priceCents: 850, prepMinutes: 12 }] }])
    expect(await placeMenu()).toMatchObject([{ section: 'Small plates', items: [{ id, name: draft.name }] }])
    expect((await post('/orders/quote', order, buyer)).status).toBe(200)
    const placed = await post('/orders', order, buyer)
    expect(placed.status).toBe(201)
    const orderId = placed.body.data.orderId
    assertDatabaseHas('order_items', { order_id: orderId, product_name: draft.name, price: 850 })
    const legacy = await post('/orders', order, buyer)
    expect(legacy.status).toBe(201)
    database.connection().query('UPDATE order_items SET product_name = NULL WHERE order_id = ?').run(legacy.body.data.orderId)

    expect((await post(`${items}/${id}/details`, { ...draft, name: 'Roasted peppers', priceCents: 925, newSection: '', categoryId: section.id }, merchant)).status).toBe(200)
    expect((await menu()).sections[0].items[0]).toMatchObject({ id, name: 'Roasted peppers', priceCents: 925 })
    const archive = `${items}/${id}/archive`
    expect((await post(archive, { archived: true }, stranger)).status).toBe(403)
    expect((await post(archive, { archived: true }, merchant)).status).toBe(200)
    expect((await post(`${items}/${id}`, { isAvailable: true }, merchant)).status).toBe(422)
    expect((await post(`${items}/${id}/details`, draft, merchant)).status).toBe(409)
    expect((await get(`${items}/${id}/options`, merchant)).status).toBe(404)
    expect((await menu()).sections).toEqual([])
    expect(await placeMenu()).toEqual([])
    expect((await post('/orders', order, buyer)).status).toBe(422)
    assertDatabaseHas('order_items', { order_id: legacy.body.data.orderId, product_name: draft.name, price: 850 })
    expect((await get('/orders/mine', buyer)).body.data.map((entry: { items: string[] }) => entry.items)).toEqual([[`1 × ${draft.name}`], [`1 × ${draft.name}`]])
    expect((await post(archive, { archived: false }, merchant)).status).toBe(200)
    expect((await get(`${editor}?item=${id}`, merchant)).body.data.item).toMatchObject({ archived: false, isAvailable: false })
    expect((await post('/orders/quote', order, buyer)).status).toBe(422)
  })

  test('merchant options reach the menu and checkout while archived choices retain their order history', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { productId } = shopWithADish({ team_id: teamId }, { price: 1000 })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const other = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const path = `/manage/a-shop/items/${productId}/options`

    expect((await get(path)).status).toBe(401)
    expect((await get(path, other)).status).toBe(403)
    expect((await post(path, {}, other)).status).toBe(403)
    expect((await get('/manage/a-shop/items/99999/options', merchant)).status).toBe(404)
    const { data: original } = (await get(path, merchant)).body
    expect(original.groups).toEqual([])
    const draft = {
      name: 'Extra toppings', description: '', min: 0, max: 1, options: [
        { name: 'Olives', delta: 150, available: true, selected: false },
        { name: 'Peppers', delta: 75, available: true, selected: false },
      ],
    }
    expect((await post(path, {
      revision: original.revision, groups: [{ ...draft, options: [{ ...draft.options[0], delta: -1000 }] }],
    }, merchant)).body.reason).toBe('price')
    const save = await post(path, { revision: original.revision, groups: [draft] }, merchant)
    expect(save.status).toBe(200)
    const { data: created } = save.body
    const [group] = created.groups
    const [olives, peppers] = group.options
    expect((await post(path, { revision: original.revision, groups: [] }, merchant)).status).toBe(409)

    const menu = (await get('/businesses/a-shop/menu')).body.data
    expect(menu.sections.flatMap((section: any) => section.items)[0].groups).toMatchObject([
      { id: group.id, options: [
        { id: olives.id, name: 'Olives', priceDeltaCents: 150 },
        { id: peppers.id, name: 'Peppers', priceDeltaCents: 75 },
      ] },
    ])
    const order = (modifierIds: number[]) => ({ businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1, modifierIds }] })
    expect((await post('/orders/quote', order([olives.id, peppers.id]))).status).toBe(422)
    expect((await post('/orders/quote', order([olives.id, olives.id]))).status).toBe(422)
    expect((await post('/orders', order([olives.id]))).status).toBe(201)
    assertDatabaseHas('order_item_modifiers', { modifier_id: olives.id, name: 'Olives', price_delta_cents: 150 })

    const newName = { ...group, options: [{ ...peppers, name: 'Sweet peppers', selected: true }] }
    const updates = await Promise.all([
      post(path, { revision: created.revision, groups: [newName] }, merchant),
      post(path, { revision: created.revision, groups: [newName] }, merchant),
    ])
    expect(updates.map(result => result.status).sort()).toEqual([200, 409])
    expect((await post('/orders/quote', order([olives.id]))).status).toBe(422)
    assertDatabaseHas('order_item_modifiers', { modifier_id: olives.id, name: 'Olives', price_delta_cents: 150 })
    const result = updates.find(update => update.status === 200)!.body.data
    expect(result.groups[0].options).toEqual([{ ...peppers, name: 'Sweet peppers', selected: true }])
    expect((await post(path, { revision: result.revision, groups: [] }, merchant)).status).toBe(200)
    const { data: cleared } = (await get(path, merchant)).body
    expect(cleared.groups).toEqual([])
    expect((await post('/orders/quote', order([peppers.id]))).status).toBe(422)

    expect((await post(path, {
      revision: cleared.revision, groups: [{ ...draft, options: [{ ...draft.options[0], delta: -900 }] }],
    }, merchant)).status).toBe(200)
    expect((await post(`/manage/a-shop/items/${productId}`, { priceCents: 900 }, merchant)).status).toBe(422)
    expect((await post(`/manage/a-shop/items/${productId}`, { priceCents: 901 }, merchant)).status).toBe(200)
  })

  test('only a restaurant manager can request its share refund and operations can see its review', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { businessId } = seedShop({ team_id: teamId, offers_dine_in: 1 })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const [otherTeamId] = database.seed('teams', [{ name: 'Another Shop', uuid: crypto.randomUUID() }])
    database.seed('businesses', [factory.business({ slug: 'another-shop', team_id: otherTeamId, is_partner: 1 })])
    const stranger = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const otherUser = database.connection().query<{ id: number }, []>('SELECT id FROM users ORDER BY id DESC LIMIT 1').get()!
    database.seed('team_members', [{ team_id: otherTeamId, user_id: otherUser.id, role: 'owner' }])
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }

    const [tableId] = database.seed('tables', [{ business_id: businessId, label: 'Garden', seats: 2, qr_token: crypto.randomUUID() }])
    const [tabId] = database.seed('tabs', [{
      business_id: businessId, table_id: tableId, uuid: crypto.randomUUID(), status: 'closed',
      total_cents: 1801, paid_cents: 1801, split_mode: 'even',
    }])
    const [shareId] = database.seed('dine_tab_shares', [{
      uuid: crypto.randomUUID(), tab_id: tabId, currency: 'usd', amount_cents: 901, share_number: 1,
      paid_at: 1700000000, stripe_checkout_id: 'cs_test_example', stripe_payment_id: 'pi_example',
    }])
    const restaurant = '/manage/a-shop/dine-payments'
    const refund = `${restaurant}/${shareId}/refund`
    expect((await get(restaurant, stranger)).status).toBe(403)
    expect((await post(refund, {}, stranger)).status).toBe(403)
    expect((await post(`/manage/another-shop/dine-payments/${shareId}/refund`, {}, stranger)).status).toBe(404)
    expect((await get(`${restaurant}?tab=wrong`, merchant)).status).toBe(422)
    expect((await get(`${restaurant}?tab=${Number(tabId) + 1}`, merchant)).body.data).toEqual([])
    const { status, body } = await get(`${restaurant}?tab=${tabId}`, merchant)
    expect(status).toBe(200)
    expect(body.data).toEqual([{
      id: shareId, tabId, shareNumber: 1, tableName: 'Garden', amountCents: 901, currency: 'usd',
      paidAt: 1700000000, refundState: null,
    }])

    // An incomplete legacy ledger must go to review before contacting Stripe.
    expect((await post(refund, { amountCents: 1 }, merchant)).body.data.state).toBe('review')
    assertDatabaseCount('dine_share_refunds', 1)
    assertDatabaseCount('jobs', 0)
    const queue = '/admin/dine-refunds'
    expect((await get(queue, merchant)).status).toBe(403)
    const [review] = (await get(queue, admin)).body.data
    expect(review).toMatchObject({ state: 'review', reason: 'ledger', amountCents: 901, businessName: 'A Shop' })
    expect((await post(`${queue}/${review.id}/recheck`, {}, merchant)).status).toBe(403)
    expect((await post(`${queue}/${review.id}/recheck`, {}, admin)).status).toBe(409)
  })

  test('a buyer sees the tender actually returned on a cancelled order', async () => {
    const { businessId } = seedShop()
    const email = 'cancelled-wallet-buyer@example.invalid'
    const buyer = { authorization: `Bearer ${await signIn(['customer'], email)}` }
    const stranger = { authorization: `Bearer ${await signIn(['customer'])}` }
    const { id: userId } = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(email)!
    const [customer] = database.seed('customers', [{ name: 'Wallet buyer', email, avatar: '', user_id: userId }])
    const scenarios = ['wallet', 'mixed', 'card', 'uncaptured']
    const orders = database.seed('orders', scenarios.map(scenario => ({
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customer, status: 'CANCELLED', order_type: 'PICKUP',
      total_amount: 1000, currency: 'EUR', tracking_token: `cancelled-tender-${scenario}`,
    })))
    const cancellations = database.seed('delivery_cancellations', orders.map((order, index) => ({
      uuid: crypto.randomUUID(), order_id: order, source: 'kitchen', payment_state: index === 3 ? 'none' : 'refunded',
    })))
    const [credit] = database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: customer, amount_cents: 3000, currency: 'eur' }])
    database.seed('order_wallet_allocations', [0, 1, 3].map(index => ({
      order_id: orders[index], store_credit_id: credit, amount_cents: 1000, captured_at: index === 3 ? null : 1700000000,
      released_at: 1700000001,
    })))
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orders[2], transaction_id: 'pi_tracking_card_refunded', payment_provider: 'stripe',
      amount: 1000, refund_amount: 1000, currency: 'EUR', status: 'refunded', method: 'creditCard',
    }])
    database.seed('order_adjustments', [{
      uuid: crypto.randomUUID(), order_id: orders[1], kind: 'items', status: 'applied', amount_cents: 300,
      payment_reference: 'pi_tracking_adjustment_refunded', payload: JSON.stringify({ refund: { cents: 300, cancellation: cancellations[1] } }),
    }])

    const tracking = '/orders/track/cancelled-tender-'
    const expected = [
      { walletRestored: true, cardRefunded: false }, { walletRestored: true, cardRefunded: true },
      { walletRestored: false, cardRefunded: true }, { walletRestored: false, cardRefunded: false },
    ]
    for (const [index, scenario] of scenarios.entries()) {
      const { status, body } = await get(tracking + scenario, buyer)
      expect(status).toBe(200)
      expect(body.data.cancellationRefund).toEqual(expected[index])
    }
    expect((await get(tracking + 'mixed')).body.data.cancellationRefund).toBeNull()
    expect((await get(tracking + 'mixed', stranger)).body.data.cancellationRefund).toBeNull()

    const operations = { authorization: `Bearer ${await signIn(['admin'])}` }
    const cancellationQueue = '/admin/cancellation-payments'
    const lookup = `${cancellationQueue}/by-order`
    expect((await get(`${lookup}/${orders[1]}`, buyer)).status).toBe(403)
    expect((await get(`${lookup}/0`, operations)).status).toBe(404)
    expect((await get(cancellationQueue, operations)).body.data).toEqual([])
    for (const [index, orderId] of orders.entries()) {
      const response = await route.handleRequest(new Request(`http://localhost${lookup}/${orderId}`, { headers: operations }))
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      expect((await response.json()).data).toMatchObject({
        orderId,
        paymentState: index === 3 ? 'none' : 'refunded',
        refund: index === 3 ? null : expected[index],
      })
    }
  })

  test('kitchen cancellation reverses the order once and operations can recheck the card payment', async () => {
    const [teamId] = database.seed('teams', [{ name: 'A Shop', uuid: crypto.randomUUID() }])
    const { businessId, productId } = shopWithADish({ team_id: teamId })
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    database.seed('team_members', [{ team_id: teamId, user_id: userId, role: 'owner' }])
    const stranger = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }

    const placed = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] })
    expect(placed.status).toBe(201)
    const { orderId, trackingToken, pricing } = placed.body.data
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, transaction_id: 'pi_kitchen_test', payment_provider: 'stripe',
      amount: pricing.totalCents, currency: 'USD', status: 'succeeded', method: 'creditCard',
    }])
    const path = `/merchant/orders/${orderId}/status`
    const cancellation = { status: 'CANCELLED' }
    expect((await post(path, cancellation, stranger)).status).toBe(403)
    expect((await get('/merchant/a-shop/board', merchant)).body.data.active).toMatchObject([{ id: orderId, canCancel: true }])

    const attempts = await Promise.all([post(path, cancellation, merchant), post(path, cancellation, merchant)])
    expect(attempts.map(result => result.status)).toEqual([200, 200])
    const { id } = database.connection().query<{ id: number }, []>('SELECT id FROM delivery_cancellations').get()!
    assertDatabaseHas('delivery_cancellations', { id, order_id: orderId, user_id: userId, source: 'kitchen', delivery_stop_id: null, payment_state: 'pending' })
    const board = (await get('/merchant/a-shop/board', merchant)).body.data
    expect(board.active).toEqual([])
    expect(board.completed).toMatchObject([{ id: orderId, canCancel: false, cancellationPayment: 'pending' }])
    expect(board.today).toMatchObject({ grossCents: 0, netCents: 0 })
    expect((await get(`/orders/track/${trackingToken}`)).body.data).toMatchObject({ status: 'CANCELLED', cancellationPayment: 'pending' })
    expect((await get(`/money/business/${businessId}`, merchant)).body.data.outstandingCents).toBe(0)
    expect(database.connection().query(
      "SELECT SUM(amount_cents) AS cents FROM ledger_entries WHERE order_id = ?",
    ).get(orderId)).toEqual({ cents: 0 })

    const queuePath = '/admin/cancellation-payments'
    expect((await get(queuePath, merchant)).status).toBe(403)
    const evidencePath = queuePath + '/' + id + '/refund-evidence'
    expect((await get(evidencePath, merchant)).status).toBe(403)
    expect((await get(evidencePath, admin)).status).toBe(404)
    expect((await get('/admin/connect-transfer-balance', merchant)).status).toBe(403)
    expect((await get('/admin/connect-transfer-balance', admin)).body.data).toEqual({ state: 'disabled' })
    expect((await get('/admin/destination-settlements', merchant)).status).toBe(403)
    expect((await post('/admin/destination-settlements/1/recheck', {}, merchant)).status).toBe(403)
    const capturedQueue = await route.handleRequest(new Request('http://localhost/admin/destination-settlements', { headers: admin }))
    expect(capturedQueue.status).toBe(200)
    expect(capturedQueue.headers.get('cache-control')).toBe('private, no-store')
    expect((await capturedQueue.json()).data).toEqual([])
    expect((await post('/admin/destination-settlements/1/recheck', {}, admin)).status).toBe(404)
    expect((await get('/admin/wallet-transfers', merchant)).status).toBe(403)
    expect((await post('/admin/wallet-transfers/1/recheck', {}, merchant)).status).toBe(403)
    const walletQueue = await get('/admin/wallet-transfers', admin)
    expect(walletQueue.status).toBe(200)
    expect(walletQueue.body.data).toEqual([])
    expect((await post('/admin/wallet-transfers/1/recheck', {}, admin)).status).toBe(409)
    expect((await post(`${queuePath}/${id}/retry`, {}, merchant)).status).toBe(403)
    expect((await get(queuePath, admin)).body.data).toMatchObject([{ id, orderId, source: 'kitchen', paymentState: 'pending', businessName: 'A Shop' }])
    const { reconcileOrderCancellation } = await import('../../app/Actions/Order/refund')
    await reconcileOrderCancellation(id, 0, async () => null)
    expect((await get(queuePath, admin)).body.data).toMatchObject([{ id, paymentState: 'review' }])
    const evidence = await get(evidencePath, admin)
    expect(evidence.status).toBe(200)
    expect(evidence.body.data).toEqual({ state: 'unavailable' })
    const retries = await Promise.all([post(`${queuePath}/${id}/retry`, {}, admin), post(`${queuePath}/${id}/retry`, {}, admin)])
    expect(retries.map(result => result.status)).toEqual([200, 200])
    expect(database.connection().query("SELECT COUNT(*) AS count FROM jobs WHERE queue = 'delivery-refunds'").get()).toEqual({ count: 2 })
  })

  test('only operations can record a currency-selected business payout and retry it safely', async () => {
    const [businessId] = database.seed('businesses', [factory.business()])
    database.seed('ledger_entries', ['eur', 'usd'].map(currency => ({
      uuid: crypto.randomUUID(),
      party_type: 'business',
      party_id: businessId,
      kind: 'delivery_fee',
      currency,
      amount_cents: currency === 'eur' ? 550 : 400,
    })))
    const token = await signIn(['admin'])
    const headers = { authorization: `Bearer ${token}` }
    const statementPath = `/money/business/${businessId}`
    const payoutPath = `${statementPath}/payout`
    const requestId = crypto.randomUUID()

    expect((await get(statementPath + '?currency=EUR', headers)).body.data).toMatchObject({ currency: 'eur', currencies: ['eur', 'usd'], outstandingCents: 550 })
    expect((await get(statementPath + '?currency=gbp', headers)).status).toBe(404)
    expect((await post(payoutPath, { amountCents: 500 }, headers)).status).toBe(422)
    expect((await post(payoutPath, { amountCents: 500, currency: 'usd' }, headers)).status).toBe(422)
    expect((await post(payoutPath, { amountCents: '550', currency: 'eur' }, headers)).status).toBe(422)
    expect((await post(payoutPath, { amountCents: 550, currency: 'eur', requestId }, headers)).body.data)
      .toEqual({ currency: 'eur', paidCents: 550 })
    expect((await post(payoutPath, { amountCents: 550, currency: 'eur', requestId }, headers)).status).toBe(200)
    expect((await post(payoutPath, { amountCents: 550, currency: 'usd', requestId }, headers)).status).toBe(409)
    expect((await get(statementPath + '?currency=eur', headers)).body.data.outstandingCents).toBe(0)
    expect((await get(statementPath + '?currency=usd', headers)).body.data.outstandingCents).toBe(400)
  })

  test('refuses to record a courier settlement when Stripe is unavailable', async () => {
    const [courierId] = database.seed('couriers', [factory.courier()])
    database.seed('ledger_entries', [{
      uuid: crypto.randomUUID(), party_type: 'courier', party_id: courierId,
      kind: 'delivery_fee', currency: 'eur', amount_cents: 550,
    }])
    const token = await signIn(['admin'])
    const headers = { authorization: `Bearer ${token}` }
    const path = `/money/courier/${courierId}`
    const before = await get(path + '?currency=eur', headers)
    expect((await post(path + '/payout', { amountCents: 550, currency: 'eur', requestId: crypto.randomUUID() }, headers)).status).toBe(422)
    expect((await get(path + '?currency=eur', headers)).body.data).toEqual(before.body.data)
  })

  test('only a statement viewer can use its cursor, and pages stay scoped to the selected currency', async () => {
    const token = await signIn(['courier'], 'pager@example.invalid')
    const user = database.connection().query<{ id: number }, []>("SELECT id FROM users WHERE email = 'pager@example.invalid'").get()!
    const [courierId, otherCourierId] = database.seed('couriers', [factory.courier({ user_id: user.id }), factory.courier()])
    database.seed('ledger_entries', Array.from({ length: 53 }, (_, index) => ({
      uuid: crypto.randomUUID(), party_type: 'courier', party_id: courierId, kind: 'delivery_fee',
      currency: index === 0 ? 'eur' : 'usd', amount_cents: index + 1,
    })))

    const statementPath = `/money/courier/${courierId}`
    const headers = { authorization: `Bearer ${token}` }
    const first = await get(statementPath + '?currency=USD', headers)
    expect(first.status).toBe(200)
    expect(first.body.data.lines).toHaveLength(50)
    expect(first.body.data.nextCursor).toMatch(/^[1-9]\d*$/)

    const before = first.body.data.nextCursor
    const next = await get(statementPath + `?currency=usd&before=${before}`, headers)
    expect(next.status).toBe(200)
    expect(next.body.data.outstandingCents).toBe(first.body.data.outstandingCents)
    expect(next.body.data.lines.map((line: { amountCents: number }) => line.amountCents)).toEqual([3, 2])
    expect(next.body.data.nextCursor).toBeNull()
    expect((await get(statementPath + '?currency=EUR', headers)).body.data).toMatchObject({ currency: 'eur', lines: [{ amountCents: 1 }], nextCursor: null })
    for (const invalid of ['', '0', '-1', '1.1', '9007199254740992', 'yesterday'])
      expect((await get(statementPath + `?currency=usd&before=${invalid}`, headers)).status).toBe(422)
    expect((await get(statementPath + `?before=${before}`, headers)).status).toBe(422)
    expect((await get(`/money/courier/${otherCourierId}?currency=usd&before=${before}`, headers)).status).toBe(403)
    expect((await get(statementPath + `?currency=usd&before=${before}`)).status).toBe(401)
  })

  test('only the assigned courier can start Stripe onboarding, and operations can read its private status', async () => {
    const owner = await signIn(['courier'], 'connect-courier@example.invalid')
    const operator = await signIn(['admin'], 'connect-operator@example.invalid')
    const user = database.connection().query<{ id: number }, []>(
      "SELECT id FROM users WHERE email = 'connect-courier@example.invalid'",
    ).get()!
    const [courierId, otherId] = database.seed('couriers', [factory.courier({ user_id: user.id }), factory.courier()])
    const ownerHeaders = { authorization: `Bearer ${owner}` }
    const operatorHeaders = { authorization: `Bearer ${operator}` }
    const target = `/courier/${courierId}/connect`
    expect((await get(target)).status).toBe(401)
    expect((await post(`/courier/${otherId}/connect`, { country: 'DE' }, ownerHeaders)).status).toBe(403)
    expect((await post(target, { country: 'DE' }, operatorHeaders)).status).toBe(403)
    const status = await route.handleRequest(new Request(`http://localhost${target}`, { headers: operatorHeaders }))
    expect(status.status).toBe(200)
    expect(status.headers.get('cache-control')).toBe('private, no-store')
  })

  async function courierDeliveryFixture(status: 'active' | 'offline' = 'active') {
    const { businessId, marketId } = seedShop({ offers_delivery: 1 })
    const trackingToken = crypto.randomUUID().replace(/-/g, '').slice(0, 24)
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), tracking_token: trackingToken, business_id: businessId, status: 'SHIPPED', total_amount: 2000,
      order_type: 'DELIVERY', currency: 'eur', delivery_address: '12 Main Street',
      delivery_latitude: 34.02, delivery_longitude: -118.49,
    }])
    const token = await signIn(['courier'])
    const user = database.connection().query<{ id: number }, []>('SELECT id FROM users').get()!
    const [courierId] = database.seed('couriers', [factory.courier({ user_id: user.id, status })])
    database.seed('courier_markets', [{ courier_id: courierId, market_id: marketId }])
    const earnings = [{ kind: 'delivery_fee', amount_cents: 350 }, { kind: 'tip', amount_cents: 100 }]
    database.seed('ledger_entries', earnings.map(entry => ({
      ...entry, uuid: crypto.randomUUID(), order_id: orderId, party_type: 'courier', party_id: 0, currency: 'eur',
    })))
    const { dispatchReadyDeliveries } = await import('../../app/Actions/Delivery/dispatch')
    await dispatchReadyDeliveries()
    return { businessId, marketId, orderId: orderId!, courierId: courierId!, trackingToken, token }
  }

  async function deliveryWithCourier(vehicleType?: CourierVehicleType) {
    const { businessId, marketId, orderId, courierId, trackingToken, token } = await courierDeliveryFixture()
    const headers = { authorization: `Bearer ${token}` }
    if (vehicleType)
      expect((await post(`/courier/${courierId}/vehicle`, { vehicleType }, headers)).status).toBe(200)

    const courierPath = `/courier/${courierId}/console`
    const statementPath = `/money/courier/${courierId}?currency=eur`
    const { body } = await get(courierPath, headers)
    expect((await post(`/delivery-offers/${body.data.offer.id}/respond`, { accept: true }, headers)).status).toBe(200)
    const { body: accepted } = await get(courierPath, headers)
    const pickup = `/courier/stops/${accepted.data.current.stopId}`
    const dropoff = `/courier/stops/${accepted.data.remaining[0].stopId}`
    const trackingPath = `/orders/track/${trackingToken}`
    const { delivery_route_id: routeId } = database.connection()
      .query<{ delivery_route_id: number }, [number]>('SELECT delivery_route_id FROM delivery_stops WHERE id = ?').get(accepted.data.current.stopId)!
    return { headers, trackingPath, businessId, marketId, orderId: orderId!, courierId: courierId!, courierPath, statementPath, pickup, dropoff, routeId, offerId: body.data.offer.id }
  }

  test('dispatch queues an expiring FCM notification for the assigned courier and retires rejected tokens', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
    const messages: Array<{ token: string, data: Record<string, string>, notification: { title: string, body: string }, android: { ttl: string } }> = []
    const invalidToken = 'unregistered-courier-device'
    const fetch = spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) === 'https://oauth2.googleapis.com/token')
        return Response.json({ access_token: 'simulated-provider-access-token', expires_in: 3600 })
      expect(String(url)).toBe('https://fcm.googleapis.com/v1/projects/tipami-test/messages:send')
      const { message } = JSON.parse(String(init?.body))
      messages.push(message)
      if (message.token === invalidToken)
        return Response.json({ error: { details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 })
      return Response.json({ name: 'projects/tipami-test/messages/1' })
    })
    fcm.configure({ projectId: 'tipami-test', serviceAccount: { clientEmail: 'push@example.invalid', privateKey } })
    try {
      const { courierId, token, orderId } = await courierDeliveryFixture()
      const headers = { authorization: `Bearer ${token}` }
      const path = `/courier/${courierId}/offer-notifications`
      const registration = { deviceId: crypto.randomUUID(), token: 'active-courier-device', locale: 'de' }
      const invalid = { ...registration, deviceId: crypto.randomUUID(), token: invalidToken }
      expect((await get(path, headers)).body.data.configured).toBe(true)
      expect((await post(path, registration, headers)).status).toBe(200)
      expect((await post(path, invalid, headers)).status).toBe(200)

      const otherEmail = 'unassigned-courier@example.invalid'
      const otherToken = await signIn(['courier'], otherEmail)
      const otherUser = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(otherEmail)!
      const [unassignedId] = database.seed('couriers', [factory.courier({ user_id: otherUser.id })])
      expect((await post(`/courier/${unassignedId}/offer-notifications`, {
        ...registration, deviceId: crypto.randomUUID(), token: 'unassigned-courier-device',
      }, { authorization: `Bearer ${otherToken}` })).status).toBe(200)

      const offer = database.connection().query<{ id: number, expires_at: number }, [number]>('SELECT id, expires_at FROM delivery_offers WHERE order_id = ?').get(orderId)!
      expect(database.connection().query<{ queue: string }, []>("SELECT queue FROM jobs WHERE payload LIKE '%SendCourierOfferPush%'").all()).toEqual([{ queue: 'delivery-offers' }])
      await SendCourierOfferPush.handle!({ offerId: offer.id })
      expect(messages.map(message => message.token).sort()).toEqual([registration.token, invalidToken])
      const message = messages.find(message => message.token === registration.token)!
      expect(message.data).toEqual({ offerId: String(offer.id), courierId: String(courierId), expiresAt: String(offer.expires_at), category: 'courier_offer' })
      expect(message.notification).toEqual({ title: translateFor('courier.offer_title', 'de'), body: translateFor('native.courier.alerts_open', 'de') })
      expect(Number.parseInt(message.android.ttl)).toBeGreaterThan(0)
      expect(Number.parseInt(message.android.ttl)).toBeLessThanOrEqual(60)
      assertDatabaseHas('push_devices', { uuid: invalid.deviceId, active: 0 })
      expect((await post(path, invalid, headers)).status).toBe(409)
      expect((await post(path, { ...invalid, token: 'rotated-valid-courier-device' }, headers)).status).toBe(200)
      assertDatabaseHas('push_devices', { uuid: invalid.deviceId, active: 1 })

      database.connection().query('UPDATE delivery_offers SET expires_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000), offer.id)
      await SendCourierOfferPush.handle!({ offerId: offer.id })
      expect(messages).toHaveLength(2)
    }
    finally {
      fcm.resetConfiguration()
      fcm.clearAccessTokens()
      fetch.mockRestore()
    }
  })

  test('native courier waits for permission, rotates the same enrollment and revokes it before switching accounts', async () => {
    const { courierId, token } = await courierDeliveryFixture()
    const headers = { authorization: `Bearer ${token}` }
    const storage = new Map<string, unknown>()
    let permission = 'denied'
    let registrations = 0
    let issuedToken = 'native-first-courier-token'
    const host = {
      platform: 'android',
      capabilities: { storageSetIfAbsent: true, storageCompareAndSet: true },
      crypto: { randomUUID: async () => crypto.randomUUID() },
      snapshots: { get: () => 'nl' },
      storage: {
        get: async (key: string) => storage.get(key) ?? null,
        async setIfAbsent(key: string, value: unknown) {
          if (storage.has(key))
            return false
          storage.set(key, value)
          return true
        },
        async compareAndSet(key: string, previous: unknown, value: unknown) {
          if (JSON.stringify(storage.get(key)) !== JSON.stringify(previous))
            return false
          storage.set(key, value)
          return true
        },
      },
      push: {
        getPermissionStatus: async () => permission,
        requestPermission: async () => permission,
        async register() {
          registrations++
          return issuedToken
        },
      },
    } as unknown as NativeCraft
    const courier = {
      scope: 'session:courier',
      current: async () => true,
      async send(path: string, _method?: string, body?: unknown) {
        const result = await post(path.replace(/^\/api/, ''), body, headers)
        return { ...result, ok: result.status === 200 }
      },
    }
    const alerts = nativeCourierOffers(host, 'https://tipami.example.invalid')
    expect(await alerts.enable(courierId, courier)).toBe(false)
    expect(registrations).toBe(0)
    expect(await alerts.read()).toBeNull()

    permission = 'granted'
    expect(await alerts.enable(courierId, courier)).toBe(true)
    const entry = await alerts.read()
    expect(entry && entry.phase).toBe('enabled')
    if (!entry)
      throw new Error('Missing device enrollment')
    assertDatabaseHas('push_devices', { uuid: entry.id, courier_id: courierId, token: issuedToken, locale: 'nl', active: 1 })
    const other = { ...courier, scope: 'session:unrelated' }
    await alerts.disable(other)
    expect(await alerts.read()).toEqual(entry)
    issuedToken = 'native-rotated-courier-token'
    await alerts.refresh(courier, issuedToken)
    assertDatabaseHas('push_devices', { uuid: entry.id, token: issuedToken, active: 1 })
    expect(JSON.stringify([...storage.values()])).not.toContain(issuedToken)

    const finishSignOut = await alerts.beforeSignOut(courier)
    assertDatabaseHas('push_devices', { uuid: entry.id, token: `revoked:${entry.id}`, active: 0 })
    await expect(alerts.enable(courierId, courier)).rejects.toThrow('Your session changed')
    await finishSignOut()
    expect(await alerts.read()).toBe(false)
  })

  test('German native checkout recovers the original order after its placement reply is lost', async () => {
    const { productId } = shopWithADish()
    const token = await signIn(['customer'])
    const origin = 'https://tipami.example.invalid'
    const credentials: Record<string, string> = { 'tipami.visitor': 'nativecheckoutbuyer1' }
    const host = {
      secureStorage: {
        get: (key: string) => credentials[key] ?? null,
        set: (key: string, value: string) => { credentials[key] = value },
      },
    }
    const api = createNativeApi(host, origin)
    await api.saveToken(token)
    await nativeCheckout(api, host, 'a-shop').saveBasket([{
      productId, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'A Dish', labels: [], unitCents: 1000,
    }])
    const compiled = await compileNativeBundle({
      screens: { Checkout: resolve('resources/native/Checkout.stx') },
      initialScreen: 'Checkout',
      root: process.cwd(),
      minify: true,
    })
    let quotedTotal: number | undefined
    let placed: { orderId: number, trackingToken: string } | undefined
    let placements = 0
    const mount = () => mountNativeScreen(compiled.code, 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      snapshots: { 'tipami-language': 'de' },
      secureStorage: credentials,
      capabilities: ['crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return host.secureStorage.get(String(args[0]))
        if (module === 'SecureStorage' && method === 'set')
          host.secureStorage.set(String(args[0]), String(args[1]))
        if (module === 'Crypto' && method === 'randomUUID')
          return crypto.randomUUID()
      },
      async api(path, init) {
        const result = await route.handleRequest(new Request(`http://localhost${path.replace(/^\/api(?=\/)/, '')}`, {
          method: init.method, body: init.body, headers: init.headers,
        }))
        const body = await result.json()
        if (path === '/api/orders/quote' && result.ok)
          quotedTotal = body.data.totalCents
        if (path === '/api/orders' && init.method === 'POST') {
          placements++
          expect(result.status).toBe(201)
          placed = body.data
          throw new Error('Connection closed before checkout received its receipt')
        }
        return nativeStatus(result.status, body)
      },
    })
    let screen = mount()
    const button = (label: string) => screen.ofType('Pressable').find(node => !node.props.disabled && node.children.some(
      child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
    ))
    try {
      await screen.waitFor(() => screen.texts().includes('A Shop') && Boolean(button('Gesamtbetrag prüfen')), 'German pickup checkout loads', 4_000)
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => quotedTotal !== undefined && Boolean(button('Bestellung aufgeben'))
        && screen.texts().includes(`Gesamt · ${nativeMoney(quotedTotal, '$', 'de')}`), 'pickup quote retains the market currency', 4_000)
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-place-confirm')), 'the order waits for a last look')
      screen.press(screen.byTestID('native-place-confirm')!)
      await screen.waitFor(() => Boolean(placed && button('Bestellung prüfen')), 'receipt recovery after lost reply', 4_000)
      screen.unmount()
      screen = mount()
      await screen.waitFor(() => Boolean(button('Bestellung prüfen')), 'reopened checkout has a recoverable receipt', 4_000)
      screen.press(button('Bestellung prüfen')!)
      await screen.waitFor(() => screen.requests.includes(`POST /api/payment/${placed!.orderId}/native`), 'original receipt is checked for payment', 4_000)
      await screen.settle()
      expect(placements).toBe(1)
      const restored = await nativeCheckout(api, host, 'a-shop').read()
      expect(restored).toMatchObject({ placement: null, basket: [], receipt: placed })
      expect((await get(`/orders/track/${placed!.trackingToken}`)).status).toBe(200)
      assertDatabaseCount('orders', 1)
      assertDatabaseCount('order_idempotency', 1)
      expect(screen.mutationErrors).toEqual([])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native courier goes online, accepts an offer, and completes both stops through the router', async () => {
    const { courierId, trackingToken, token } = await courierDeliveryFixture('offline')
    const origin = 'https://tipami.example.invalid'
    const sessionKey = `tipami.session:${origin}`
    const credentials: Record<string, string> = { [sessionKey]: token, 'tipami.visitor': 'nativecouriertest1289' }
    let locationJournal: unknown = null
    let locationAllowed = false
    let offersJournal: unknown = null
    const compiled = await compileNativeBundle({
      screens: { Courier: resolve('resources/native/Courier.stx') },
      initialScreen: 'Courier',
      root: process.cwd(),
      minify: true,
    })
    const screen = mountNativeScreen(compiled.code, 'Courier', {
      appURL: origin,
      apiBase: origin,
      platform: 'android',
      sessionTokenKey: sessionKey,
      secureStorage: credentials,
      capabilities: ['crypto', 'geolocation', 'locationRecordingOwnership', 'locationRecordingIntentIdentity', 'storageCompareAndSet', 'storageSetIfAbsent', 'push'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return credentials[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return crypto.randomUUID()
        if (module === 'Push' && method === 'getPermissionStatus')
          return 'notDetermined'
        if (module === 'Push' && method === 'requestPermission')
          return 'granted'
        if (module === 'Push' && method === 'register')
          return 'compiled-screen-courier-token'
        if (module === 'Storage' && String(args[0]).startsWith('tipami.courier.offers:')) {
          if (method === 'get')
            return offersJournal
          if (method === 'setIfAbsent') {
            expect(offersJournal).toBeNull()
            offersJournal = args[1]
            return true
          }
          if (method === 'compareAndSet') {
            expect(args[1]).toEqual(offersJournal)
            offersJournal = args[2]
            return true
          }
        }
        if (module === 'Storage' && method === 'get')
          return locationJournal
        if (module === 'Storage' && method === 'setIfAbsent') {
          expect(locationJournal).toBeNull()
          locationJournal = args[1]
          return true
        }
        if (module === 'Storage' && method === 'compareAndSet') {
          expect(args[1]).toEqual(locationJournal)
          locationJournal = args[2]
          return true
        }
        if (module === 'Location' && method === 'startRecording') {
          if (!locationAllowed)
            throw Object.assign(new Error('Location is not allowed'), { code: 'PERMISSION_DENIED' })
          return { id: (args[0] as { recordingId: string }).recordingId, active: true }
        }
        if (module === 'Location' && method === 'stopRecording')
          return { id: (args[0] as { expectedId: string }).expectedId, active: false }
      },
      async api(path, init) {
        if (init.method === 'GET' && path === `/api/courier/${courierId}/offer-notifications`)
          return nativeStatus(200, { data: { configured: true } })
        const result = await route.handleRequest(new Request(
          `http://localhost${path.replace(/^\/api(?=\/)/, '')}`,
          { method: init.method, body: init.body, headers: init.headers },
        ))
        return nativeStatus(result.status, await result.json())
      },
    })

    function buttonText(node: NativeNode | string): string {
      if (typeof node === 'string')
        return node
      return node.props.text ?? node.children.map(buttonText).join('')
    }

    async function tap(id: string, title: string) {
      await screen.waitFor(() => {
        const button = screen.byTestID(id)
        return Boolean(button && !button.props.disabled && buttonText(button) === title)
      }, title, 4_000)
      const button = screen.byTestID(id)!
      if (id === 'native-courier-location-toggle')
        expect(button.props.accessibilityLabel).toBe(title)
      screen.press(button)
    }

    try {
      await tap('native-courier-offer-alerts', translateFor('native.courier.alerts_enable', 'en'))
      await screen.waitFor(() => screen.texts().includes(translateFor('native.courier.alerts_enabled', 'en')), 'courier offer notifications enabled')
      assertDatabaseHas('push_devices', { courier_id: courierId, token: 'compiled-screen-courier-token', active: 1 })
      await tap('native-courier-offer-alerts', translateFor('native.courier.alerts_disable', 'en'))
      await screen.waitFor(() => screen.texts().includes(translateFor('native.courier.alerts_intro', 'en')), 'courier offer notifications disabled')
      assertDatabaseHas('push_devices', { courier_id: courierId, active: 0 })
      await tap('native-courier-shift', 'Go online')
      await screen.waitFor(() => screen.texts().includes('Online and accepting offers'), 'online shift')
      await tap('native-courier-accept', 'Accept')
      await screen.waitFor(() => screen.texts().includes('12 Main Street'), 'assigned drop-off')
      await tap('native-courier-location-toggle', 'Share position')
      await screen.waitFor(() => screen.texts().includes('Allow location access to share your position.'), 'Location permission denied')
      locationAllowed = true
      await tap('native-courier-location-toggle', 'Share position')
      await screen.waitFor(() => screen.texts().includes('Stop sharing'), 'Location sharing started')
      locationJournal = (locationJournal as { phase: string }[]).map(entry => ({ ...entry, phase: 'stopped' }))
      const interruption = translateFor('native.courier.location_interrupted', 'en')
      await screen.waitFor(() => screen.texts().includes(interruption) && screen.texts().includes('Share position'),
        'The open screen reports the interrupted recording', 7_500)
      await tap('native-courier-location-toggle', 'Share position')
      await tap('native-courier-location-toggle', 'Stop sharing')
      await screen.waitFor(() => screen.texts().includes('Share position'), 'The courier stopped sharing')
      expect(screen.texts()).not.toContain(interruption)
      await tap('native-courier-advance', 'On my way')
      await tap('native-courier-advance', 'Picked it up')
      await tap('native-courier-advance', 'On my way')
      await tap('native-courier-advance', 'Handed it over')
      await screen.waitFor(() => screen.texts().includes('1 completed delivery'), 'completed courier run', 4_000)

      expect((await get(`/orders/track/${trackingToken}`)).body.data.status).toBe('DELIVERED')
      const console = (await get(`/courier/${courierId}/console`, { authorization: `Bearer ${token}` })).body.data
      expect(console).toMatchObject({ current: null, remaining: [], earnings: { deliveries: 1 } })
      expect(screen.texts()).toContain('€4.50')
      expect(screen.mutationErrors).toEqual([])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native courier recordings replay once after a lost reply and stay with their courier after sign-out', async () => {
    const { headers, courierId, pickup, routeId } = await deliveryWithCourier()
    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    const otherToken = await signIn(['courier'], 'other-native-courier@example.invalid')
    const otherUser = database.connection().query<{ id: number }, []>("SELECT id FROM users WHERE email = 'other-native-courier@example.invalid'").get()!
    database.seed('couriers', [factory.courier({ user_id: otherUser.id })])

    const origin = 'https://tipami.example.invalid'
    const keychain = new Map<string, unknown>()
    const fixes: Array<{ latitude: number, longitude: number, timestamp: number }> = []
    const archived: string[] = []
    let activeRecording = ''
    let appState = 'background'
    let onState = (_state: string) => {}
    let locationAllowed = false
    let online = false
    let loseReply = true
    let otherResolved = false
    const attempts: string[] = []
    let identity = { authorization: headers.authorization, scope: 'session:original' }
    const host = {
      platform: 'android',
      capabilities: { locationRecordingOwnership: true, locationRecordingIntentIdentity: true, storageCompareAndSet: true, storageSetIfAbsent: true },
      crypto: { randomUUID: async () => crypto.randomUUID() },
      storage: {
        get: async (key: string) => keychain.get(key) ?? null,
        setIfAbsent: async (key: string, value: unknown) => {
          if (keychain.has(key))
            return false
          keychain.set(key, value)
          return true
        },
        compareAndSet: async (key: string, before: unknown, value: unknown) => {
          if (!keychain.has(key) || keychain.get(key) !== before)
            return false
          keychain.set(key, value)
          return true
        },
      },
      lifecycle: {
        getState: () => appState,
        onStateChange(callback: typeof onState) {
          onState = callback
          return () => { onState = () => {} }
        },
      },
      location: {
        async startRecording({ recordingId }: { recordingId: string }) {
          if (!locationAllowed)
            throw Object.assign(new Error('Location is not allowed'), { code: 'PERMISSION_DENIED' })
          activeRecording = recordingId
          return { id: recordingId, active: true }
        },
        async stopRecording({ expectedId }: { expectedId: string }) {
          expect(expectedId).toBe(activeRecording)
          activeRecording = ''
          return { id: expectedId, active: false }
        },
        async getRecordingState({ expectedId }: { expectedId: string }) {
          return { id: expectedId, active: expectedId === activeRecording }
        },
        async readRecording({ expectedId }: { expectedId: string }) {
          expect(expectedId).toBeTruthy()
          return [...fixes]
        },
        async acknowledgeRecording({ expectedId }: { expectedId: string }) {
          expect(activeRecording).toBe('')
          archived.push(expectedId)
          return true
        },
      },
    } as unknown as NativeCraft
    const api = {
      origin,
      async bindSession() {
        const bound = identity
        return {
          scope: bound.scope,
          current: async () => identity === bound,
          async send(path: string, method = 'GET', body?: unknown) {
            if (!online)
              throw new Error('Offline')
            const result = await route.handleRequest(new Request('http://localhost' + path.replace(/^\/api/, ''), {
              method,
              headers: { Authorization: bound.authorization, 'Content-Type': 'application/json' },
              body: body === undefined ? undefined : JSON.stringify(body),
            }))
            if (path === '/api/me' && bound.scope === 'session:other')
              otherResolved = true
            if (path.endsWith('/pings')) {
              attempts.push(bound.scope)
              if (loseReply) {
                loseReply = false
                throw new Error('Connection dropped after the server stored the batch')
              }
            }
            return { ok: result.ok, status: result.status, body: await result.json() }
          },
        }
      },
    }
    const journal = nativeCourierLocation(host, origin)
    const stored = database.connection().query<{ recorded_at: string }, [number, number]>(
      'SELECT recorded_at FROM courier_pings WHERE courier_id = ? AND delivery_route_id = ? ORDER BY recorded_at',
    )
    const activate = () => {
      appState = 'active'
      onState(appState)
    }
    await expect(journal.start(courierId, await api.bindSession())).rejects.toThrow('Allow location access to share your position.')
    expect(activeRecording).toBe('')
    locationAllowed = true
    await journal.start(courierId, await api.bindSession())
    const id = activeRecording
    const dispose = runNativeCourierLocation(host, api)
    try {
      const timestamp = Date.now()
      fixes.push({ latitude: 34.07, longitude: -118.42, timestamp })
      expect(stored.all(courierId, routeId)).toHaveLength(0)
      online = true
      activate()
      await waitForNative(() => attempts.length === 1, 'lost reply after upload')
      activate()
      await waitForNative(() => attempts.length === 2, 'retry after lost reply')
      expect(stored.all(courierId, routeId)).toEqual([{ recorded_at: new Date(timestamp).toISOString() }])

      online = false
      fixes.push({ latitude: 34.08, longitude: -118.42, timestamp: timestamp + 1 })
      await stopNativeCourierLocationBeforeSignOut(host, origin)
      expect(activeRecording).toBe('')
      expect(archived).toHaveLength(0)
      identity = { authorization: `Bearer ${otherToken}`, scope: 'session:other' }
      online = true
      activate()
      await waitForNative(() => otherResolved, 'new account resolved')
      expect(archived).toHaveLength(0)

      identity = { authorization: headers.authorization, scope: 'session:relogin' }
      activate()
      await waitForNative(() => archived.includes(id), 'acknowledged the original courier archive')
      expect(attempts).toEqual(['session:original', 'session:original', 'session:relogin'])
      expect(stored.all(courierId, routeId)).toEqual([
        { recorded_at: new Date(timestamp).toISOString() },
        { recorded_at: new Date(timestamp + 1).toISOString() },
      ])

      fixes.length = 0
      await journal.start(courierId, await api.bindSession())
      const interrupted = activeRecording
      expect(interrupted).toBeTruthy()
      fixes.push({ latitude: 34.09, longitude: -118.42, timestamp: timestamp + 2 })
      activeRecording = ''
      await waitForNative(() => archived.includes(interrupted), 'foreground recorder stopped and its saved position was sent', 7_500)
      expect(stored.all(courierId, routeId)).toEqual([
        { recorded_at: new Date(timestamp).toISOString() },
        { recorded_at: new Date(timestamp + 1).toISOString() },
        { recorded_at: new Date(timestamp + 2).toISOString() },
      ])
    }
    finally {
      dispose()
    }
  }, 30_000)

  test('courier vehicle edits apply to the next assignment and preserve active delivery history', async () => {
    const { headers, courierId, courierPath, businessId, pickup, dropoff, routeId } = await deliveryWithCourier('bicycle')
    assertDatabaseHas('delivery_routes', { id: routeId, vehicle_type: 'bicycle' })
    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await post(`/courier/${courierId}/vehicle`, { vehicleType: 'motor_vehicle' }, headers)).status).toBe(200)
    assertDatabaseHas('delivery_routes', { id: routeId, vehicle_type: 'bicycle' })

    expect((await post(pickup + '/complete', {}, headers)).status).toBe(200)
    expect((await post(dropoff + '/start', {}, headers)).status).toBe(200)
    expect((await post(dropoff + '/complete', {}, headers)).status).toBe(200)
    const [nextOrder] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, status: 'SHIPPED', total_amount: 2000,
      order_type: 'DELIVERY', currency: 'eur', delivery_address: '12 Main Street',
      delivery_latitude: 34.02, delivery_longitude: -118.49,
    }])
    const { dispatchReadyDeliveries } = await import('../../app/Actions/Delivery/dispatch')
    await dispatchReadyDeliveries()
    const { offer } = (await get(courierPath, headers)).body.data
    expect((await post(`/delivery-offers/${offer.id}/respond`, { accept: true }, headers)).status).toBe(200)
    const { current } = (await get(courierPath, headers)).body.data
    expect(current.orderId).toBe(nextOrder)
    assertDatabaseHas('delivery_routes', { id: current.routeId, vehicle_type: 'motor_vehicle' })
    assertDatabaseHas('delivery_routes', { id: routeId, vehicle_type: 'bicycle' })
  })

  test('operations releases only an unstarted route and offers the prepared order to a different courier', async () => {
    const { headers, courierId, courierPath, marketId, orderId, pickup, routeId, offerId, trackingPath } = await deliveryWithCourier()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const substitute = { authorization: `Bearer ${await signIn(['courier'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users ORDER BY id DESC LIMIT 1').get()!
    const [substituteId] = database.seed('couriers', [factory.courier({ user_id: userId, name: 'Substitute Courier' })])
    database.seed('courier_markets', [{ courier_id: substituteId, market_id: marketId }])

    const path = `/admin/delivery-assignments/${routeId}/release`
    const reason = 'Courier did not start pickup'
    expect((await get('/admin/courier-coverage', admin)).body.data.assignments).toMatchObject([{ routeId, orderId, marketId }])
    expect((await post(path, { reason })).status).toBe(401)
    expect((await post(path, { reason }, headers)).status).toBe(403)
    expect((await post(path, { reason: '   ' }, admin)).status).toBe(422)

    const [released, duplicate] = await Promise.all([post(path, { reason }, admin), post(path, { reason }, admin)])
    expect([released.status, duplicate.status]).toEqual([200, 200])
    expect((await post(path, { reason: 'Different reason' }, admin)).status).toBe(409)
    assertDatabaseCount('delivery_assignment_releases', 1)
    assertDatabaseCount('delivery_retries', 1)
    assertDatabaseHas('delivery_assignment_releases', { delivery_route_id: routeId, reason, delivery_offer_id: offerId })
    assertDatabaseHas('delivery_routes', { id: routeId, status: 'cancelled', started_at: null })
    assertDatabaseHas('delivery_stops', { delivery_route_id: routeId, type: 'pickup', status: 'skipped' })
    assertDatabaseHas('delivery_stops', { delivery_route_id: routeId, type: 'dropoff', status: 'skipped' })
    assertDatabaseHas('couriers', { id: courierId, status: 'active' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'delivery_fee', party_id: 0, amount_cents: 350 })
    expect((await post(pickup + '/start', {}, headers)).status).toBe(403)
    expect((await post(`/delivery-offers/${offerId}/respond`, { accept: true }, headers)).status).toBe(409)
    expect((await get(courierPath, headers)).body.data).toMatchObject({ current: null, offer: null })
    expect((await get('/admin/courier-coverage', admin)).body.data.assignments).toEqual([])
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ orderId, source: 'assignment', reason, retrying: true }])
    const tracking = await get(trackingPath)
    expect(tracking.body.data).toMatchObject({ status: 'SHIPPED', courier: null, deliveryIssue: 'retrying' })
    expect(JSON.stringify(tracking.body)).not.toContain(reason)

    const { body } = await get(`/courier/${substituteId}/console`, substitute)
    expect((await post(`/delivery-offers/${body.data.offer.id}/respond`, { accept: true }, substitute)).status).toBe(200)
    expect((await get(trackingPath)).body.data).toMatchObject({ status: 'SHIPPED', deliveryIssue: null, courier: { name: 'Substitute Courier' } })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'delivery_fee', party_id: substituteId, amount_cents: 350 })
    assertDatabaseCount('ledger_entries', 2)
    assertDatabaseCount('delivery_routes', 2)
  })

  test('an operator release and courier starting pickup cannot both advance the same route', async () => {
    const { headers, pickup, routeId } = await deliveryWithCourier()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const path = `/admin/delivery-assignments/${routeId}/release`
    const [starting, releasing] = await Promise.all([
      post(pickup + '/start', {}, headers),
      post(path, { reason: 'Courier did not start pickup' }, admin),
    ])
    if (starting.status === 200) {
      expect(releasing.status).toBe(409)
      assertDatabaseHas('delivery_routes', { id: routeId, status: 'active' })
      assertDatabaseCount('delivery_assignment_releases', 0)
    }
    else {
      expect([starting.status, releasing.status]).toEqual([403, 200])
      assertDatabaseHas('delivery_routes', { id: routeId, status: 'cancelled', started_at: null })
      assertDatabaseCount('delivery_assignment_releases', 1)
    }
    expect((await get('/admin/courier-coverage', admin)).body.data.assignments).toEqual([])
  })

  test('without another linked courier the release can be reopened by operations', async () => {
    const { headers, courierPath, pickup, routeId, trackingPath } = await deliveryWithCourier()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    expect((await post(`/admin/delivery-assignments/${routeId}/release`, { reason: 'Vehicle unavailable' }, admin)).status).toBe(200)
    expect((await get(trackingPath)).body.data).toMatchObject({ status: 'SHIPPED', courier: null, deliveryIssue: 'exhausted' })
    expect((await get(courierPath, headers)).body.data.offer).toBeNull()

    const { body } = await get('/admin/delivery-issues', admin)
    const [issue] = body.data
    expect(issue).toMatchObject({ retrying: true, canReopen: true })
    const pickupId = Number(pickup.split('/').at(-1))
    expect((await post(`/admin/delivery-issues/${pickupId}/retry`, { priorRetryId: issue.retryId, confirmation: 'pickup_ready' }, admin)).status).toBe(200)
    expect((await get(courierPath, headers)).body.data.offer).not.toBeNull()
  })

  test('streams changes only to the matching tracking code and closes a revoked subscription', async () => {
    const { headers, courierId, orderId, pickup, trackingPath } = await deliveryWithCourier()
    const { publishTrackingChange } = await import('../../app/Actions/Order/tracking-stream')
    const otherCode = crypto.randomUUID().replace(/-/g, '').slice(0, 24)
    const [otherOrder] = database.seed('orders', [{
      uuid: crypto.randomUUID(), tracking_token: otherCode, order_type: 'DELIVERY',
      status: 'PENDING', total_amount: 1000, currency: 'eur',
    }])
    const eventPath = '/orders/tracking/events'
    expect((await get(eventPath)).status).toBe(404)
    expect((await get(eventPath, { 'x-tracking-code': '123456789123456789123456' })).status).toBe(404)

    async function connect(token: string) {
      const response = await route.handleRequest(new Request(`http://localhost${eventPath}`, {
        headers: { 'x-tracking-code': token },
        signal: AbortSignal.timeout(8000),
      })) as Response
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(response.headers.get('cache-control')).toContain('private, no-store')
      const reader = response.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(': connected\n\n')
      return reader
    }

    async function frame(reader: ReadableStreamDefaultReader<Uint8Array>) {
      const chunk = await reader.read()
      return JSON.parse(new TextDecoder().decode(chunk.value).slice('data: '.length))
    }

    const code = trackingPath.split('/').at(-1)!
    const subscribed = await connect(code)
    const unrelated = await connect(otherCode)
    try {
      expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
      expect(await frame(subscribed)).toMatchObject({ channel: `private-order.${orderId}.tracking`, event: 'order:changed' })

      const position = { latitude: 34.04, longitude: -118.43, heading: 78, accuracy: 20 }
      expect((await post(`/courier/${courierId}/ping`, position, headers)).status).toBe(200)
      const changed = await frame(subscribed)
      expect(changed.event).toBe('order:changed')
      expect(changed.data ?? null).toBeNull()
      expect((await get(trackingPath)).body.data.courier).toMatchObject({
        latitude: position.latitude, longitude: position.longitude, heading: position.heading,
      })

      publishTrackingChange(otherOrder)
      expect(await frame(unrelated)).toMatchObject({ channel: `private-order.${otherOrder}.tracking`, event: 'order:changed' })

      database.connection().query('UPDATE orders SET tracking_token = ? WHERE id = ?').run(
        crypto.randomUUID().replace(/-/g, '').slice(0, 24), orderId,
      )
      publishTrackingChange(orderId)
      expect((await subscribed.read()).done).toBe(true)
      expect((await get(trackingPath)).status).toBe(404)
    }
    finally {
      await Promise.allSettled([subscribed.cancel(), unrelated.cancel()])
    }
  })

  test('retains and deduplicates recorded fixes without moving a live delivery backwards', async () => {
    const { headers, courierId, pickup, trackingPath } = await deliveryWithCourier()
    const positionPath = `/courier/${courierId}`
    const now = Date.now()
    const [oldRoute] = database.seed('delivery_routes', [{
      courier: 'A Courier', courier_id: courierId, vehicle: 'Bike', stops: 2, delivery_time: 20,
      total_distance: 1400, last_active: now - 180_000, status: 'completed',
      started_at: new Date(now - 240_000).toISOString(), completed_at: new Date(now - 180_000).toISOString(),
    }])

    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    const live = { latitude: 34.04, longitude: -118.43, recordedAt: Date.now() + 200 }
    expect((await post(positionPath + '/ping', live, headers)).status).toBe(200)
    const history = { latitude: 34.05, longitude: -118.42, recordedAt: now - 200_000 }
    const beforeLive = { latitude: 34.06, longitude: -118.42, recordedAt: live.recordedAt - 1 }
    const positions = [live, history, null, beforeLive, { latitude: 34.02, longitude: -118.43 }]

    const duplicate = await Promise.all([
      post(positionPath + '/pings', { positions }, headers),
      post(positionPath + '/pings', { positions }, headers),
    ])
    expect(duplicate.map(result => result.body.data)).toEqual([
      { ok: true, accepted: 3, rejected: 2 }, { ok: true, accepted: 3, rejected: 2 },
    ])
    expect((await get(trackingPath)).body.data.courier).toMatchObject({ latitude: 34.04, longitude: -118.43 })
    const connection = database.connection()
    expect(connection.query(
      'SELECT COUNT(*) AS count FROM courier_pings WHERE courier_id = ?',
    ).get(courierId)).toEqual({ count: 3 })
    assertDatabaseHas('courier_pings', { courier_id: courierId, delivery_route_id: oldRoute, recorded_at: new Date(history.recordedAt).toISOString() })
    assertDatabaseHas('courier_pings', { courier_id: courierId, recorded_at: new Date(beforeLive.recordedAt).toISOString() })
    const oversized = Array.from({ length: 501 }, (_, index) => ({ ...history, recordedAt: history.recordedAt - index }))
    expect((await post(positionPath + '/pings', { positions: oversized }, headers)).status).toBe(413)
    expect(connection.query(
      'SELECT COUNT(*) AS count FROM courier_pings WHERE courier_id = ?',
    ).get(courierId)).toEqual({ count: 3 })

    const newLive = { latitude: 34.07, longitude: -118.43, recordedAt: live.recordedAt + 100 }
    const previous = { latitude: 34.08, longitude: -118.43, recordedAt: live.recordedAt + 50 }
    expect((await post(positionPath + '/pings', { positions: [newLive, previous] }, headers)).body.data.accepted).toBe(2)
    expect((await get(trackingPath)).body.data.courier).toMatchObject({ latitude: 34.07, longitude: -118.43 })
  })

  test('shares a courier position only when it is fresh and belongs to the active assignment', async () => {
    const { headers, courierId, pickup, routeId, trackingPath } = await deliveryWithCourier()
    const position = { latitude: 34.04, longitude: -118.43, heading: 78 }
    const path = `/courier/${courierId}/ping`
    const recordedAt = Date.now() + 5000
    expect((await post(path, { ...position, recordedAt }, headers)).status).toBe(200)
    const masked = { assignment: routeId, latitude: null, longitude: null, heading: null, lastPingAt: null, positionValidForMs: 0 }
    expect((await get(trackingPath)).body.data.courier).toMatchObject(masked)

    const connection = database.connection()
    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await get(trackingPath)).body.data.courier).toMatchObject(masked)

    expect((await post(path, { ...position, recordedAt: recordedAt + 100 }, headers)).status).toBe(200)
    const { courier } = (await get(trackingPath)).body.data
    expect(courier).toMatchObject({ ...position, assignment: routeId, lastPingAt: expect.any(String) })
    expect(courier.positionValidForMs).toBeGreaterThan(0)
    expect(courier.positionValidForMs).toBeLessThanOrEqual(120_000)

    const exhaustedFix = new Date(Date.now() - 121_000).toISOString()
    connection.query('UPDATE delivery_routes SET started_at = ? WHERE id = ?').run(exhaustedFix, routeId)
    connection.query('UPDATE courier_pings SET recorded_at = ? WHERE delivery_route_id = ?').run(exhaustedFix, routeId)
    connection.query('UPDATE couriers SET last_ping_at = ? WHERE id = ?').run(exhaustedFix, courierId)
    expect((await get(trackingPath)).body.data.courier).toMatchObject(masked)
  })

  async function roadDelivery(vehicleType: CourierVehicleType, market: string) {
    const order = await deliveryWithCourier(vehicleType)
    const stopId = Number(order.pickup.split('/').at(-1))
    const connection = database.connection()
    connection.query('UPDATE markets SET slug = ? WHERE id = ?').run(market, order.marketId)
    connection.query('UPDATE delivery_stops SET latitude = ?, longitude = ? WHERE id = ?').run(34.019, -118.488, stopId)
    return { ...order, stopId, roadPath: `${order.trackingPath}/route` }
  }

  test('revalidates a buyer tracking link after the private bike router replies', async () => {
    const request = Promise.withResolvers<Request>()
    const finish = Promise.withResolvers<Response>()
    let requests = 0
    const engine = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(incoming) {
      requests++
      request.resolve(incoming)
      return finish.promise
    } })
    const environment = 'TIPAMI_OSRM_NRW_BIKE_URL'
    const before = process.env[environment]
    process.env[environment] = engine.url.origin
    try {
      const { headers, orderId, courierId, pickup, roadPath, stopId, trackingPath } = await roadDelivery('bicycle', 'nordrhein-westfalen')
      expect((await post(`/courier/${courierId}/vehicle`, { vehicleType: 'motor_vehicle' }, headers)).status).toBe(200)
      expect((await get('/orders/track/invalid/route')).status).toBe(404)
      expect((await get(roadPath)).body.data).toBeNull()
      expect(requests).toBe(0)
      expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
      expect((await post(`/courier/${courierId}/ping`, { latitude: 34.017, longitude: -118.490 }, headers)).status).toBe(200)
      expect((await get(trackingPath)).body.data.roadLeg).toBe(stopId)

      const tracked = get(`${roadPath}?lat=0&lon=0`)
      const outbound = await request.promise
      expect(new URL(outbound.url).pathname).toBe('/route/v1/bike/-118.490000,34.017000;-118.488000,34.019000')
      expect(outbound.headers.get('authorization')).toBeNull()
      const duplicate = get(roadPath)
      database.connection().query('UPDATE orders SET tracking_token = ? WHERE id = ?').run('new-token', orderId)
      finish.resolve(Response.json({ code: 'Ok', routes: [{ geometry: {
        type: 'LineString', coordinates: [[-118.49, 34.017], [-118.488, 34.019]],
      } }] }))
      expect((await tracked).status).toBe(404)
      expect((await duplicate).status).toBe(404)
      expect(requests).toBe(1)
      expect((await get('/orders/track/new-token/route')).body.data).toEqual({ leg: stopId, coordinates: [[34.017, -118.49], [34.019, -118.488]] })
      expect((await post(pickup + '/complete', {}, headers)).status).toBe(200)
      expect((await get('/orders/track/new-token/route')).body.data).toBeNull()
      expect(requests).toBe(1)
    }
    finally {
      finish.resolve(new Response(null, { status: 503 }))
      engine.stop(true)
      if (before === undefined)
        delete process.env[environment]
      else
        process.env[environment] = before
    }
  })

  test.skipIf(!process.env.TIPAMI_OSRM_TEST_URL)('returns the actual OSRM road bend through the buyer tracking endpoint', async () => {
    const environment = 'TIPAMI_OSRM_LA_CAR_URL'
    const before = process.env[environment]
    process.env[environment] = process.env.TIPAMI_OSRM_TEST_URL!
    try {
      const { headers, courierId, pickup, roadPath, stopId } = await roadDelivery('motor_vehicle', 'los-angeles')
      expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
      expect((await post(`/courier/${courierId}/ping`, { latitude: 34.017, longitude: -118.490 }, headers)).status).toBe(200)
      const response = await route.handleRequest(new Request(`http://localhost${roadPath}`))
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('private, no-store')
      const { data } = await response.json() as { data: { leg: number, coordinates: number[][] } }
      expect(data.leg).toBe(stopId)
      expect(data.coordinates[0]).toEqual([34.017, -118.49])
      expect(data.coordinates).toContainEqual([34.017, -118.488])
      expect(data.coordinates.at(-1)).toEqual([34.019, -118.488])
    }
    finally {
      if (before === undefined)
        delete process.env[environment]
      else
        process.env[environment] = before
    }
  })

  test('acceptance and pickup hold courier earnings until one completed drop-off', async () => {
    const { headers, courierId, courierPath, statementPath, pickup, dropoff, trackingPath } = await deliveryWithCourier()
    const { recordPayout } = await import('../../app/Actions/Money/statements')

    expect((await get(courierPath, headers)).body.data.earnings.deliveries).toBe(0)
    expect((await get(statementPath, headers)).body.data).toMatchObject({ outstandingCents: 0, pendingCents: 450 })
    expect(await recordPayout('courier', courierId, 450, { currency: 'eur' })).toEqual({ ok: false, reason: 'limit' })

    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await post(pickup + '/complete', {}, headers)).status).toBe(200)
    expect((await get(statementPath, headers)).body.data).toMatchObject({ outstandingCents: 0, pendingCents: 450 })
    expect((await post(dropoff + '/start', {}, headers)).status).toBe(200)

    const [first, retry] = await Promise.all([
      post(dropoff + '/complete', { notes: 'Handed over' }, headers),
      post(dropoff + '/complete', { notes: 'Handed over' }, headers),
    ])
    expect(first.status).toBe(200)
    expect(retry.status).toBe(200)
    expect(retry.body.data.completed_at).toBe(first.body.data.completed_at)
    expect((await get(trackingPath)).body.data).toMatchObject({ status: 'DELIVERED', courier: null, deliveryIssue: null })
    expect((await get(courierPath, headers)).body.data.earnings).toMatchObject({
      deliveries: 1,
      amounts: expect.arrayContaining([{ currency: 'eur', feeCents: 350, tipCents: 100 }]),
    })
    expect((await get(statementPath, headers)).body.data).toMatchObject({ outstandingCents: 450, pendingCents: 0 })
    expect(await recordPayout('courier', courierId, 450, { currency: 'eur' })).toEqual({ ok: true, paidCents: 450, currency: 'eur' })
    expect((await get(statementPath, headers)).body.data).toMatchObject({ outstandingCents: 0, pendingCents: 0, paidOutCents: 450 })
  })

  test('shows entrance and parking pins only on the assigned courier’s drop-off', async () => {
    const { headers, orderId, courierPath, pickup, trackingPath } = await deliveryWithCourier()
    const entrance = { latitude: 34.02012, longitude: -118.49043 }
    const parking = { latitude: 34.0203, longitude: -118.49056 }
    database.connection().query('UPDATE orders SET delivery_pins = ? WHERE id = ?').run(JSON.stringify({
      entrance: [entrance.latitude, entrance.longitude],
      parking: [parking.latitude, parking.longitude],
    }), orderId)

    const beforePickup = await get(courierPath, headers)
    expect((await get(courierPath, { authorization: `Bearer ${await signIn(['courier'])}` })).status).toBe(403)
    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await post(pickup + '/complete', {}, headers)).status).toBe(200)

    const afterPickup = await get(courierPath, headers)
    expect(afterPickup.body.data.current).toMatchObject({ type: 'dropoff', pins: { entrance, parking } })
    expect(beforePickup.body.data.current).toMatchObject({ type: 'pickup', pins: null })
    expect(JSON.stringify((await get(trackingPath)).body)).not.toContain(String(parking.latitude))
  })

  test('a failed pickup closes its paired drop-off and never makes the earnings payable', async () => {
    const { headers, orderId, courierPath, statementPath, pickup, dropoff, trackingPath } = await deliveryWithCourier()
    expect((await get(trackingPath)).body.data.courier).toMatchObject({ name: 'A Courier' })
    expect((await post(pickup + '/fail', { reason: '   ' }, headers)).status).toBe(422)
    expect((await post(pickup + '/fail', { reason: 'a'.repeat(241) }, headers)).status).toBe(422)
    expect((await post(pickup + '/fail', { reason: 'Closed kitchen' }, headers)).status).toBe(200)
    expect((await post(dropoff + '/start', {}, headers)).status).toBe(403)
    expect((await post(dropoff + '/complete', {}, headers)).status).toBe(403)
    expect((await get(courierPath, headers)).body.data).toMatchObject({ current: null, earnings: { deliveries: 0 } })
    expect((await get(statementPath, headers)).body.data).toMatchObject({
      outstandingCents: 0, pendingCents: 0,
      lines: [{ settlement: 'unearned' }, { settlement: 'unearned' }],
    })
    const tracking = await get(trackingPath)
    expect(tracking.body.data).toMatchObject({ courier: null, deliveryIssue: 'pickup', stop: { type: 'pickup', status: 'failed', etaAt: null } })
    expect(JSON.stringify(tracking.body)).not.toContain('Closed kitchen')
    assertDatabaseHas('delivery_stops', { order_id: orderId, type: 'dropoff', status: 'skipped' })

    const { boardFor } = await import('../../app/Actions/Merchant/board')
    const board = await boardFor('a-shop')
    expect(board?.active).toMatchObject([{ id: orderId, dispatchProgress: 'failed' }])
    expect(JSON.stringify(board)).not.toContain('Closed kitchen')
    expect((await get('/admin/delivery-issues', headers)).status).toBe(403)

    const token = await signIn(['admin'])
    const issues = await get('/admin/delivery-issues', { authorization: `Bearer ${token}` })
    expect(issues.status).toBe(200)
    expect(issues.body.data).toMatchObject([{
      orderId, businessName: 'A Shop', courierName: 'A Courier', type: 'pickup', reason: 'Closed kitchen',
    }])
  })

  test('a failed drop-off stays unearned and its failure can be retried', async () => {
    const { headers, courierId, courierPath, statementPath, pickup, dropoff, trackingPath } = await deliveryWithCourier()
    const { recordPayout } = await import('../../app/Actions/Money/statements')

    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await post(pickup + '/complete', {}, headers)).status).toBe(200)
    expect((await post(dropoff + '/start', {}, headers)).status).toBe(200)
    expect((await get(trackingPath)).body.data.courier).toMatchObject({ name: 'A Courier' })
    const failure = await post(dropoff + '/fail', { reason: 'Recipient unavailable' }, headers)
    const retry = await post(dropoff + '/fail', { reason: 'Recipient unavailable' }, headers)

    expect(failure.status).toBe(200)
    const tracking = await get(trackingPath)
    expect(tracking.body.data).toMatchObject({ courier: null, deliveryIssue: 'dropoff', stop: { type: 'dropoff', status: 'failed', etaAt: null } })
    expect(JSON.stringify(tracking.body)).not.toContain('Recipient unavailable')
    expect(retry.status).toBe(200)
    expect(retry.body.data).toMatchObject({ status: 'failed', completed_at: failure.body.data.completed_at })
    expect((await post(dropoff + '/complete', {}, headers)).status).toBe(403)
    expect((await get(courierPath, headers)).body.data).toMatchObject({ current: null, earnings: { deliveries: 0 } })
    expect((await get(statementPath, headers)).body.data).toMatchObject({
      outstandingCents: 0, pendingCents: 0,
      lines: [{ settlement: 'unearned' }, { settlement: 'unearned' }],
    })
    expect(await recordPayout('courier', courierId, 450, { currency: 'eur' })).toEqual({ ok: false, reason: 'limit' })
  })

  test('operations can dispatch another attempt without rewriting the failed stops or paying twice', async () => {
    const { headers, courierId, courierPath, marketId, orderId, pickup, trackingPath } = await deliveryWithCourier()
    expect((await post(pickup + '/fail', { reason: 'Kitchen closed' }, headers)).status).toBe(200)
    expect((await post(`/courier/${courierId}/shift`, { online: false }, headers)).status).toBe(200)
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const pickupId = Number(pickup.split('/').at(-1))
    const path = `/admin/delivery-issues/${pickupId}/retry`
    expect((await post(path, { confirmation: 'pickup_ready' }, headers)).status).toBe(403)
    expect((await post(path, { confirmation: 'replacement_ready' }, admin)).status).toBe(422)

    const attempts = await Promise.all([
      post(path, { confirmation: 'pickup_ready' }, admin),
      post(path, { confirmation: 'pickup_ready' }, admin),
    ])
    expect(attempts.map(result => result.status)).toEqual([200, 200])
    expect(attempts[0]!.body.data.retryId).toBe(attempts[1]!.body.data.retryId)
    expect((await get(trackingPath)).body.data).toMatchObject({ courier: null, deliveryIssue: 'retrying' })
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ stopId: pickupId, retrying: true, canRetry: false }])
    expect((await get(courierPath, headers)).body.data.offer).toBeNull()

    const substitute = { authorization: `Bearer ${await signIn(['courier'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users ORDER BY id DESC LIMIT 1').get()!
    const [substituteId] = database.seed('couriers', [factory.courier({ user_id: userId, name: 'Second Courier', status: 'offline' })])
    database.seed('courier_markets', [{ courier_id: substituteId, market_id: marketId }])
    expect((await post(`/courier/${substituteId}/shift`, { online: true }, substitute)).status).toBe(200)
    const substitutePath = `/courier/${substituteId}/console`
    const statement = `/money/courier/${substituteId}?currency=eur`

    async function acceptAndCollect() {
      const { body } = await get(substitutePath, substitute)
      const offer = `/delivery-offers/${body.data.offer.id}/respond`
      const accepting = await Promise.all([post(offer, { accept: true }, substitute), post(offer, { accept: true }, substitute)])
      expect(accepting.map(result => result.status)).toEqual([200, 200])
      const { body: route } = await get(substitutePath, substitute)
      const pickupPath = `/courier/stops/${route.data.current.stopId}`
      const dropoffPath = `/courier/stops/${route.data.remaining[0].stopId}`
      expect(route.data.current.type).toBe('pickup')
      expect((await post(pickupPath + '/start', {}, substitute)).status).toBe(200)
      expect((await post(pickupPath + '/complete', {}, substitute)).status).toBe(200)
      expect((await get(statement, substitute)).body.data).toMatchObject({ pendingCents: 450, outstandingCents: 0 })
      expect((await post(dropoffPath + '/start', {}, substitute)).status).toBe(200)
      return dropoffPath
    }

    const unsuccessful = await acceptAndCollect()
    expect((await post(unsuccessful + '/fail', { reason: 'Unable to reach customer' }, substitute)).status).toBe(200)
    const failedDropoff = Number(unsuccessful.split('/').at(-1))
    const next = `/admin/delivery-issues/${failedDropoff}/retry`
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ stopId: failedDropoff, canRetry: true }])
    expect((await post(next, { confirmation: 'pickup_ready' }, admin)).status).toBe(422)
    expect((await post(next, { confirmation: 'replacement_ready' }, admin)).status).toBe(200)
    expect((await post(path, { confirmation: 'pickup_ready' }, admin)).body.data.retryId).toBe(attempts[0]!.body.data.retryId)

    const successful = await acceptAndCollect()
    expect((await post(successful + '/complete', {}, substitute)).status).toBe(200)
    expect((await get('/admin/delivery-issues', admin)).body.data).toEqual([])
    expect((await get(trackingPath)).body.data).toMatchObject({ status: 'DELIVERED', deliveryIssue: null, courier: null })
    expect((await get(statement, substitute)).body.data).toMatchObject({ outstandingCents: 450, pendingCents: 0 })
    expect((await get(substitutePath, substitute)).body.data.earnings.deliveries).toBe(1)
    expect((await get(courierPath, headers)).body.data.earnings.deliveries).toBe(0)
    const connection = database.connection()
    expect(connection.query('SELECT COUNT(DISTINCT delivery_route_id) AS runs FROM delivery_stops WHERE order_id = ?').get(orderId)).toEqual({ runs: 3 })
    expect(connection.query('SELECT COUNT(*) AS credits FROM ledger_entries WHERE order_id = ?').get(orderId)).toEqual({ credits: 2 })
    assertDatabaseHas('delivery_stops', { id: pickupId, status: 'failed', notes: 'Kitchen closed' })
    assertDatabaseHas('delivery_stops', { id: failedDropoff, status: 'failed', notes: 'Unable to reach customer' })
  })

  test('operations can cancel a failed delivery once, withdraw its offer and reverse its allocations', async () => {
    const { headers, businessId, courierPath, orderId, pickup, statementPath, trackingPath } = await deliveryWithCourier()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const stopId = Number(pickup.split('/').at(-1))
    const path = `/admin/delivery-issues/${stopId}`
    expect((await post(path + '/cancel', {}, admin)).status).toBe(409)
    expect((await post(pickup + '/fail', { reason: 'Kitchen closed' }, headers)).status).toBe(200)
    expect((await post(path + '/cancel', {}, headers)).status).toBe(403)
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ stopId, canCancel: true }])
    const replay = await post(path + '/retry', { confirmation: 'pickup_ready' }, admin)
    expect(replay.status).toBe(200)
    const { body: console } = await get(courierPath, headers)
    const offerId = Number(console.data.offer.id)

    database.seed('ledger_entries', [
      { party_type: 'business', party_id: businessId, kind: 'order_revenue', amount_cents: 1380 },
      { party_type: 'business', party_id: businessId, kind: 'tax_withheld', amount_cents: -220 },
      { party_type: 'platform', party_id: 0, kind: 'service_fee', amount_cents: 150 },
      { party_type: 'tax', party_id: 0, kind: 'tax_collected', amount_cents: 220 },
    ].map(entry => ({ ...entry, uuid: crypto.randomUUID(), order_id: orderId, currency: 'eur' })))

    const [first, second] = await Promise.all([post(path + '/cancel', {}, admin), post(path + '/cancel', {}, admin)])
    expect(first.status).toBe(200)
    expect(second).toEqual(first)
    expect(first.body.data).toMatchObject({ paymentState: 'none' })
    expect((await post(path + '/retry-refund', {}, admin)).status).toBe(409)
    assertDatabaseHas('delivery_cancellations', { id: first.body.data.id, order_id: orderId, delivery_stop_id: stopId })
    assertDatabaseHas('delivery_offers', { id: offerId, status: 'withdrawn' })
    assertDatabaseHas('delivery_stops', { id: stopId, status: 'failed', notes: 'Kitchen closed' })
    expect((await post(`/delivery-offers/${offerId}/respond`, { accept: true }, headers)).status).toBe(409)
    expect((await get('/admin/delivery-issues', admin)).body.data).toEqual([])
    expect((await get(trackingPath)).body.data).toMatchObject({ status: 'CANCELLED', courier: null, cancellationPayment: 'none' })
    expect((await get(statementPath, headers)).body.data).toMatchObject({
      outstandingCents: 0,
      pendingCents: 0,
      lines: [{ settlement: 'unearned' }, { settlement: 'unearned' }],
    })
    const { statementFor } = await import('../../app/Actions/Money/statements')
    expect(await statementFor('business', businessId, 'eur')).toMatchObject({ outstandingCents: 0, pendingCents: 0 })
    expect(database.connection().query(
      "SELECT amount_cents FROM ledger_entries WHERE order_id = ? AND kind = 'refund' ORDER BY amount_cents",
    ).all(orderId)).toEqual([-1380, -220, -150, 220].map(amount_cents => ({ amount_cents })))
  })

  test('operations can reopen only an exhausted offer round and preserve its history', async () => {
    const { headers, courierPath, marketId, pickup, trackingPath } = await deliveryWithCourier()
    const second = { authorization: `Bearer ${await signIn(['courier'])}` }
    const { id: userId } = database.connection().query<{ id: number }, []>('SELECT id FROM users ORDER BY id DESC LIMIT 1').get()!
    const [secondId] = database.seed('couriers', [factory.courier({ user_id: userId, name: 'Second Courier', status: 'offline' })])
    database.seed('courier_markets', [{ courier_id: secondId, market_id: marketId }])

    expect((await post(pickup + '/fail', { reason: 'Kitchen closed' }, headers)).status).toBe(200)
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const stopId = Number(pickup.split('/').at(-1))
    const path = `/admin/delivery-issues/${stopId}/retry`
    const confirmation = 'pickup_ready'
    const original = await post(path, { confirmation }, admin)
    expect(original.status).toBe(200)
    const { retryId: priorRetryId } = original.body.data
    const reopen = { confirmation, priorRetryId }
    const { body: first } = await get(courierPath, headers)
    expect((await post(path, reopen, admin)).status).toBe(409)
    expect((await post(path, { ...reopen, priorRetryId: String(priorRetryId) }, admin)).status).toBe(422)
    expect((await post(path, { ...reopen, priorRetryId: priorRetryId + 100 }, admin)).status).toBe(409)
    expect((await post(`/delivery-offers/${first.data.offer.id}/respond`, { accept: false }, headers)).status).toBe(200)

    // An untried courier who is off shift still has their chance in this round.
    expect((await post(path, reopen, admin)).status).toBe(409)
    expect((await get(trackingPath)).body.data.deliveryIssue).toBe('retrying')
    expect((await post(`/courier/${secondId}/shift`, { online: true }, second)).status).toBe(200)
    const { body: secondConsole } = await get(`/courier/${secondId}/console`, second)
    const expiredOfferId = secondConsole.data.offer.id
    database.connection().query('UPDATE delivery_offers SET expires_at = 0 WHERE id = ?').run(expiredOfferId)
    expect((await post(path, reopen, admin)).status).toBe(409)

    const { expireDeliveryOffer } = await import('../../app/Actions/Delivery/dispatch')
    await expireDeliveryOffer(expiredOfferId)
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ retryId: priorRetryId, canReopen: true }])
    expect((await get(trackingPath)).body.data).toMatchObject({ deliveryIssue: 'exhausted', courier: null })
    const { boardFor } = await import('../../app/Actions/Merchant/board')
    expect((await boardFor('a-shop'))?.active).toMatchObject([{ dispatchProgress: 'exhausted' }])
    expect((await post(path, reopen, headers)).status).toBe(403)

    const rounds = await Promise.all([post(path, reopen, admin), post(path, reopen, admin)])
    expect(rounds.map(result => result.status)).toEqual([200, 200])
    const { retryId } = rounds[0]!.body.data
    expect(retryId).not.toBe(priorRetryId)
    expect(rounds[1]!.body.data.retryId).toBe(retryId)
    expect((await get('/admin/delivery-issues', admin)).body.data).toMatchObject([{ retryId, canReopen: false }])
    expect((await get(trackingPath)).body.data.deliveryIssue).toBe('retrying')

    const offer = database.connection().query<{ id: number, courier_id: number }, [number]>(
      "SELECT id, courier_id FROM delivery_offers WHERE delivery_retry_id = ? AND status = 'pending'",
    ).all(retryId)
    expect(offer).toHaveLength(1)
    expect((await post(`/delivery-offers/${offer[0]!.id}/respond`, { accept: true }, offer[0]!.courier_id === secondId ? second : headers)).status).toBe(200)
    expect((await post(path, reopen, admin)).body.data.retryId).toBe(retryId)
    expect((await get('/admin/delivery-issues', admin)).body.data).toEqual([])
    assertDatabaseHas('delivery_retries', { id: priorRetryId, delivery_stop_id: stopId, round: 1, delivery_route_id: null })
    assertDatabaseHas('delivery_retries', { id: retryId, delivery_stop_id: stopId, round: 2 })
    assertDatabaseHas('delivery_offers', { id: first.data.offer.id, delivery_retry_id: priorRetryId, status: 'declined' })
    assertDatabaseHas('delivery_offers', { id: expiredOfferId, delivery_retry_id: priorRetryId, status: 'expired' })
  })

  test('reports a published review and gives only operators a private moderation decision', async () => {
    const { businessId } = seedShop({ rating_average: 3, rating_count: 2 })
    const [authorId] = database.seed('customers', [{ name: 'Reviewer', email: 'review-author@example.invalid', avatar: '' }])
    const [reviewId] = database.seed('business_reviews', [
      { uuid: crypto.randomUUID(), business_id: businessId, customer_id: authorId, rating: 1, title: 'An advert', body: 'Unrelated promotion', is_published: 1 },
      { uuid: crypto.randomUUID(), business_id: businessId, customer_id: authorId, rating: 5, title: 'Great food', body: 'Fresh and tasty', is_published: 1 },
    ])
    const responses = await Promise.all(Array.from({ length: 2 }, () => post(
      `/reviews/${reviewId}/flag`, { reason: 'spam', details: 'Promotional text' }, { 'x-visitor': 'reviewflagtipamifixture' },
    )))
    expect(responses.map(response => response.status).sort()).toEqual([201, 409])
    const report = responses.find(response => response.status === 201)!

    const operator = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const queue = '/admin/review-flags'
    const decision = `${queue}/${report.body.data.flagId}/decide`
    expect((await get(queue)).status).toBe(401)
    expect((await get(queue, merchant)).status).toBe(403)
    expect((await post(decision, { decision: 'hide_review' }, merchant)).status).toBe(403)
    expect((await post(decision, { decision: 'invalid' }, operator)).status).toBe(422)

    const response = await route.handleRequest(new Request(`http://localhost${queue}`, { headers: operator }))
    expect(response?.headers.get('cache-control')).toBe('private, no-store')
    expect((await read(response)).body.data).toMatchObject([{ businessName: 'A Shop', reason: 'spam', reviewTitle: 'An advert' }])
    expect((await post(decision, { decision: 'hide_review' }, operator)).body.data.status).toBe('hidden')
    expect((await get(queue, operator)).body.data).toEqual([])
    expect((await get('/businesses/a-shop/reviews')).body.data.reviews.map((review: { title: string }) => review.title)).toEqual(['Great food'])
    assertDatabaseHas('businesses', { id: businessId, rating_average: 5, rating_count: 1 })
  })

  test('gives order support operators private decisions and a read-only historical refund audit', async () => {
    const { businessId } = seedShop()
    const [customerId] = database.seed('customers', [{ name: 'Support buyer', email: 'support-buyer@example.invalid', avatar: '' }])
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'DELIVERED',
      order_type: 'PICKUP', total_amount: 1100, currency: 'EUR', tracking_token: 'order-support-fixture',
    }])
    const [itemId] = database.seed('order_items', [{ order_id: orderId, product_name: 'Soup', price: 500, quantity: 2 }])
    const legacyRefund = crypto.randomUUID()
    const issue = (status: string, resolutionType: string, uuid = crypto.randomUUID()) => ({
      uuid, order_id: orderId, customer_id: customerId, status, category: 'missing_item', resolution_type: resolutionType,
      requested_cents: 550, approved_cents: resolutionType === 'refund' ? 550 : 0,
      affected_items_json: JSON.stringify([{ orderItemId: itemId, quantity: 1 }]),
    })
    const walletRefund = crypto.randomUUID()
    const [pending, recheck, historical, , card, wallet, credit, rejected, failed] = database.seed('order_issues', [
      issue('needs_review', 'pending_review'), issue('refund_uncertain', 'refund'),
      issue('auto_approved', 'refund', legacyRefund), issue('auto_approved', 'refund'),
      { ...issue('refunded', 'refund'), stripe_refund_id: 're_supportConfirmed', resolved_at: '2026-01-01T08:00:00Z' },
      { ...issue('refunded', 'refund', walletRefund), resolved_at: '2026-01-01T09:00:00Z' },
      { ...issue('credit_issued', 'credit'), approved_cents: 550, resolved_at: '2026-01-01T10:00:00Z' },
      { ...issue('rejected', 'rejected'), resolved_at: '2026-01-01T11:00:00Z' },
      { ...issue('refund_failed', 'refund'), stripe_refund_id: 're_supportFailed' },
    ])
    const [grantId] = database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: customerId, amount_cents: 550, currency: 'eur' }])
    const [allocationId] = database.seed('order_wallet_allocations', [{ order_id: orderId, store_credit_id: grantId, amount_cents: 550 }])
    database.seed('order_wallet_restorations', [{ order_issue_id: wallet, order_wallet_allocation_id: allocationId, amount_cents: 550 }])
    database.seed('ledger_entries', [legacyRefund, walletRefund].map(uuid => ({
      uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId,
      amount_cents: -550, currency: 'eur', kind: 'refund', external_reference: `order-issue:${uuid}`,
    })))

    const queue = '/admin/issues'
    const withResolved = `${queue}?includeResolved=1`
    const operator = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    expect((await get(queue)).status).toBe(401)
    expect((await get(queue, merchant)).status).toBe(403)
    expect((await get(withResolved, merchant)).status).toBe(403)
    expect((await get(`${queue}/${pending}/settlement`)).status).toBe(401)
    expect((await get(`${queue}/${pending}/settlement`, merchant)).status).toBe(403)
    expect((await get(`${queue}/${pending}/settlement`, operator)).status).toBe(404)
    expect((await post(`${queue}/${pending}/decide`, { decision: 'approve_refund' }, merchant)).status).toBe(403)
    expect((await post(`${queue}/${recheck}/recheck`, {}, merchant)).status).toBe(403)
    const response = await route.handleRequest(new Request(`http://localhost${queue}`, { headers: operator }))
    expect(response?.headers.get('cache-control')).toBe('private, no-store')
    expect((await read(response)).body.data).toMatchObject([
      { id: pending, businessName: 'A Shop', currency: 'eur', orderClosed: false, connectedPayment: false,
        affectedItems: [{ orderItemId: itemId, name: 'Soup', quantity: 1 }], historicalRefund: false },
      { id: recheck, status: 'refund_uncertain', historicalRefund: false },
      { id: historical, status: 'auto_approved', historicalRefund: true },
      { id: failed, status: 'refund_failed', refundConfirmed: false, recentResolution: false },
    ])
    expect((await get(withResolved, operator)).body.data.slice(4)).toMatchObject([
      { id: rejected, status: 'rejected', refundConfirmed: false, recentResolution: true },
      { id: credit, status: 'credit_issued', refundConfirmed: false, recentResolution: true },
      { id: wallet, status: 'refunded', refundConfirmed: true, walletRestoredCents: 550, historicalRefund: false, recentResolution: true },
      { id: card, status: 'refunded', refundConfirmed: true, walletRestoredCents: 0, historicalRefund: false, recentResolution: true },
    ])
    expect((await post(`${queue}/${historical}/recheck`, {}, operator)).status).toBe(409)
    expect((await post(`${queue}/${historical}/decide`, { decision: 'approve_refund' }, operator)).status).toBe(422)
    expect((await post(`${queue}/${recheck}/recheck`, {}, operator)).status).toBe(202)
    expect((await post(`${queue}/${pending}/decide`, { decision: 'approve_refund' }, operator)).body.data.status).toBe('refund_pending')
    expect((await post(`${queue}/${pending}/decide`, { decision: 'approve_refund' }, operator)).status).toBe(422)
    expect((await get(queue, operator)).body.data.map((row: { status: string }) => row.status))
      .toEqual(['refund_pending', 'refund_processing', 'auto_approved', 'refund_failed'])
    const [accountId] = database.seed('business_connect_accounts', [{
      uuid: crypto.randomUUID(), business_id: businessId, country: 'DE', stripe_account_id: 'acct_supportTest',
    }])
    database.seed('order_connect_payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, business_connect_account_id: accountId, stripe_account_id: 'acct_supportTest',
      currency: 'eur', total_cents: 1100, merchant_cents: 1000, tax_cents: 100, platform_cents: 0, courier_cents: 0,
    }])
    expect((await get(queue, operator)).body.data[0].connectedPayment).toBe(true)
    assertDatabaseCount('ledger_entries', 2)

    // The default list keeps only the latest 20 resolutions across all orders.
    const [otherOrderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'DELIVERED',
      order_type: 'PICKUP', total_amount: 1100, currency: 'EUR', tracking_token: 'other-order-support-fixture',
    }])
    database.seed('order_issues', Array.from({ length: 21 }, () => ({
      ...issue('rejected', 'rejected'), order_id: otherOrderId, resolved_at: '2026-02-01T08:00:00Z',
    })))
    const latest = (await get(withResolved, operator)).body.data
      .filter((row: { recentResolution: boolean }) => row.recentResolution)
    expect(latest).toHaveLength(20)
    expect(latest.every((row: { orderId: number }) => row.orderId === otherOrderId)).toBe(true)

    const lookup = `${withResolved}&orderId=${orderId}`
    expect((await get(lookup)).status).toBe(401)
    expect((await get(lookup, merchant)).status).toBe(403)
    for (const invalid of ['', '0', '1e0', '1.5', '9007199254740992'])
      expect((await get(`${withResolved}&orderId=${invalid}`, operator)).status).toBe(422)
    expect((await get(`${withResolved}&orderId=${otherOrderId + 1000}`, operator)).body.data).toEqual([])
    const exact = await route.handleRequest(new Request(`http://localhost${lookup}`, { headers: operator }))
    expect(exact?.headers.get('cache-control')).toBe('private, no-store')
    expect((await read(exact)).body.data.map((row: { id: number }) => row.id))
      .toEqual([pending, recheck, historical, failed, rejected, credit, wallet, card])
    expect((await get(`${withResolved}&orderId=${otherOrderId}`, operator)).body.data).toHaveLength(21)

    const [cancelledOrderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, customer_id: customerId, status: 'CANCELLED',
      order_type: 'PICKUP', total_amount: 1100, currency: 'EUR', tracking_token: 'cancelled-order-support-fixture',
    }])
    const [superseded] = database.seed('order_issues', [{
      ...issue('refund_superseded', 'refund'), order_id: cancelledOrderId, affected_items_json: '[]', created_at: '2026-01-01 12:00:00',
    }])
    for (const list of [queue, withResolved, `${queue}?orderId=${cancelledOrderId}`, lookup])
      expect((await get(list, operator)).body.data.some((row: { id: number }) => row.id === superseded)).toBe(false)

    const cancelledLookup = `${withResolved}&orderId=${cancelledOrderId}`
    expect((await get(cancelledLookup, operator)).body.data).toMatchObject([{
      id: superseded, orderId: cancelledOrderId, status: 'refund_superseded', orderClosed: true, recentResolution: true,
      refundConfirmed: false, requestedCents: 550, approvedCents: 550, resolvedAt: null,
    }])
    expect((await post(`${queue}/${superseded}/recheck`, {}, operator)).status).toBe(409)
    expect((await post(`${queue}/${superseded}/decide`, { decision: 'approve_refund' }, operator)).status).toBe(422)

    const [earlier] = database.seed('order_issues', [{
      ...issue('rejected', 'rejected'), order_id: cancelledOrderId, affected_items_json: '[]', resolved_at: '2026-01-01T11:00:00.000Z',
    }])
    expect((await get(cancelledLookup, operator)).body.data.map((row: { id: number }) => row.id)).toEqual([superseded, earlier])
  })

  test('shows the failed card portion first and keeps a second refund decision open during settlement review', async () => {
    const { businessId } = seedShop()
    const [customerId] = database.seed('customers', [{ name: 'Support buyer', email: 'settlement-review@example.invalid', avatar: '' }])
    const [orderId, otherOrderId] = database.seed('orders', ['settlement', 'separate-order'].map(tracking_token => ({
      uuid: crypto.randomUUID(), tracking_token, business_id: businessId, customer_id: customerId,
      status: 'DELIVERED', order_type: 'PICKUP', total_amount: 1100, currency: 'EUR',
    })))
    const issue = {
      order_id: orderId, customer_id: customerId, category: 'missing_item', resolution_type: 'pending_review',
      requested_cents: 550, affected_items_json: '[]',
    }
    const [pending, other, settlement] = database.seed('order_issues', [
      { ...issue, uuid: crypto.randomUUID(), status: 'needs_review' },
      { ...issue, uuid: crypto.randomUUID(), status: 'needs_review', order_id: otherOrderId },
      {
        ...issue, uuid: crypto.randomUUID(), status: 'refund_settlement_review', resolution_type: 'refund',
        requested_cents: 700, approved_cents: 550, stripe_refund_id: 're_firstRefund',
      },
    ])
    const [credit] = database.seed('store_credits', [{ uuid: crypto.randomUUID(), customer_id: customerId, amount_cents: 200, currency: 'eur' }])
    const [allocation] = database.seed('order_wallet_allocations', [{ order_id: orderId, store_credit_id: credit, amount_cents: 200 }])
    database.seed('order_wallet_restorations', [{ order_issue_id: settlement, order_wallet_allocation_id: allocation, amount_cents: 200 }])

    const operator = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const queue = '/admin/issues'
    expect((await get(queue, operator)).body.data).toMatchObject([
      { id: settlement, failedCardRefundCents: 350, walletRestoredCents: 200 },
      { id: pending, refundSettlementReviewId: settlement },
      { id: other, refundSettlementReviewId: null },
    ])
    expect((await get(`${queue}?orderId=${orderId}`, operator)).body.data).toHaveLength(2)
    expect((await post(`${queue}/${pending}/decide`, { decision: 'approve_refund' }, operator)).status).toBe(409)
    assertDatabaseHas('order_issues', { id: pending, status: 'needs_review', resolution_type: 'pending_review' })
    assertDatabaseCount('jobs', 0)
    expect((await post(`${queue}/${other}/decide`, { decision: 'approve_refund' }, operator)).status).toBe(200)
    expect((await post(`${queue}/${pending}/decide`, { decision: 'reject' }, operator)).status).toBe(200)
  })

  test('operations can grant and remove market coverage for a linked courier', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const [userId] = database.seed('users', [{ name: 'Courier', email: 'coverage@example.invalid', password: 'x' }])
    const [courierId] = database.seed('couriers', [factory.courier({ user_id: userId })])
    const token = await signIn(['admin'])
    const headers = { authorization: `Bearer ${token}` }
    const path = `/admin/courier-coverage/${courierId}/${marketId}`

    expect((await post(path, { enabled: 'true' }, headers)).status).toBe(422)
    expect((await post(path, { enabled: true }, headers)).status).toBe(200)
    expect((await get('/admin/courier-coverage', headers)).body.data.couriers[0].marketIds).toEqual([marketId])
    expect((await post(path, { enabled: false }, headers)).status).toBe(200)
    expect((await get('/admin/courier-coverage', headers)).body.data.couriers[0].marketIds).toEqual([])
  })

  test('only an administrator can pause new orders and share sign-ups in one market', async () => {
    const { businessId, productId } = shopWithADish({ type: 'farm' })
    const { market_id: marketId } = database.connection()
      .query<{ market_id: number }, [number]>('SELECT market_id FROM businesses WHERE id = ?').get(businessId)!
    const [inactive] = database.seed('markets', [factory.market({ slug: 'future-market', is_active: 0 })])
    const [planId] = database.seed('csa_plans', [factory.csaPlan({ business_id: businessId })])
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const buyer = { 'x-visitor': 'marketorderbuyer123456789' }
    const member = { 'x-visitor': 'marketsharebuyer123456789' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const share = { planId, fulfilment: 'pickup' }
    const path = `/admin/markets/${marketId}/orders`

    const initial = await post('/orders', order, buyer)
    expect(initial.status).toBe(201)
    const membership = await post('/csa/join', share, member)
    expect(membership.status).toBe(201)
    expect((await get('/admin/markets')).status).toBe(401)
    expect((await post(path, { paused: true })).status).toBe(401)
    expect((await get('/admin/markets', demo)).body).toMatchObject({ canManage: false, data: [
      { id: marketId, active: true, ordersPaused: false }, { id: inactive, active: false, ordersPaused: false },
    ] })
    expect((await get('/admin/markets', merchant)).status).toBe(403)
    for (const headers of [demo, merchant])
      expect((await post(path, { paused: true }, headers)).status).toBe(403)
    expect((await post(path, { paused: 'true' }, admin)).status).toBe(422)
    expect((await post(`/admin/markets/${inactive}/orders`, { paused: false }, admin)).status).toBe(409)
    expect((await post(path, { paused: true }, admin)).body.data).toEqual({ ordersPaused: true })
    expect((await get('/admin/markets', admin)).body).toMatchObject({ canManage: true, data: [
      { id: marketId, active: true, ordersPaused: true }, { id: inactive, active: false, ordersPaused: false },
    ] })
    expect((await get('/businesses/a-shop')).body.data.ordersPaused).toBe(true)
    expect((await get('/businesses/a-shop/menu')).body.data.business.ordersPaused).toBe(true)
    expect((await get('/businesses')).body.data).toMatchObject([{ slug: 'a-shop', ordersPaused: true }])
    expect((await get('/businesses?partners_only=1')).body.data).toEqual([])
    expect((await get('/csa/a-shop/plans')).body.data[0].ordersPaused).toBe(true)
    expect((await post('/orders/quote', order, buyer)).body.code).toBe('market_orders_paused')
    expect((await post('/orders', order, buyer)).body.code).toBe('market_orders_paused')
    expect((await post('/csa/join', share, buyer)).status).toBe(422)
    expect((await get('/csa/mine', member)).body.data).toMatchObject([{ status: 'active' }])
    expect((await get(`/orders/track/${initial.body.data.trackingToken}`)).body.data.status).toBe('PENDING')
    assertDatabaseCount('orders', 1)
    assertDatabaseCount('csa_subscriptions', 1)

    const { packCsaBoxes } = await import('../../app/Actions/Csa/boxes')
    expect(await packCsaBoxes(new Date(`${membership.body.data.nextBoxAt}T16:00:00Z`))).toMatchObject({ packed: 1 })
    assertDatabaseHas('csa_boxes', { csa_subscription_id: membership.body.data.subscriptionId, packing_date: membership.body.data.nextBoxAt })

    expect((await post(path, { paused: false }, admin)).body.data).toEqual({ ordersPaused: false })
    expect((await get('/businesses/a-shop/menu')).body.data.business.ordersPaused).toBe(false)
    expect((await get('/businesses?partners_only=1')).body.data).toMatchObject([{ slug: 'a-shop', ordersPaused: false }])
    expect((await post('/orders/quote', order, buyer)).status).toBe(200)
    expect((await post('/orders', order, buyer)).status).toBe(201)
    expect((await post('/csa/join', share, buyer)).status).toBe(201)
  })

  test('an accepted delivery can finish while the market pauses new orders', async () => {
    const { headers, marketId, pickup, dropoff, trackingPath } = await deliveryWithCourier()
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    expect((await post(`/admin/markets/${marketId}/orders`, { paused: true }, admin)).status).toBe(200)
    for (const path of [pickup, dropoff]) {
      expect((await post(`${path}/start`, {}, headers)).status).toBe(200)
      expect((await post(`${path}/complete`, {}, headers)).status).toBe(200)
    }
    expect((await get(trackingPath)).body.data.status).toBe('DELIVERED')
  })

  test('coverage separates available couriers, pending offers, and unstarted deliveries', async () => {
    const { businessId, marketId, courierId, headers, pickup } = await deliveryWithCourier()
    const [availableUser, offeredUser] = database.seed('users', [
      { name: 'Available Courier', email: 'available@example.invalid', password: 'x' },
      { name: 'Offered Courier', email: 'offered@example.invalid', password: 'x' },
    ])
    const [availableId, offeredId] = database.seed('couriers', [
      factory.courier({ user_id: availableUser, name: 'Available Courier' }),
      factory.courier({ user_id: offeredUser, name: 'Offered Courier' }),
    ])
    database.seed('courier_markets', [availableId, offeredId].map(id => ({ courier_id: id, market_id: marketId })))
    const [readyId] = database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, order_type: 'DELIVERY', status: 'SHIPPED', total_amount: 1800,
    }])
    database.seed('delivery_offers', [{
      uuid: crypto.randomUUID(), courier_id: offeredId, order_id: readyId, status: 'pending',
      expires_at: Math.floor(Date.now() / 1000) + 60,
    }])
    database.seed('orders', [{
      uuid: crypto.randomUUID(), business_id: businessId, order_type: 'DELIVERY', status: 'SHIPPED', total_amount: 1800,
    }])
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const coverage = '/admin/courier-coverage'
    const { data } = (await get(coverage, admin)).body
    expect(data.markets).toMatchObject([{ id: marketId, available: 1, offered: 1, assigned: 1, onShift: 3, waiting: 1 }])
    expect(data.couriers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: availableId, capacity: 'available', assignedAt: null }),
      expect.objectContaining({ id: offeredId, capacity: 'offered', assignedAt: null }),
      expect.objectContaining({ id: courierId, capacity: 'on_delivery', assignedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.+Z$/) }),
    ]))

    expect((await post(pickup + '/start', {}, headers)).status).toBe(200)
    expect((await get(coverage, admin)).body.data.couriers).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: courierId, capacity: 'on_delivery', assignedAt: null }),
    ]))
  })

  test('guests and merchants cannot decide a listing claim', async () => {
    seedShop({ is_partner: 0 })
    const { body } = await post('/businesses/a-shop/claim', {
      name: 'A Claimant',
      email: 'claimant@example.invalid',
    })
    const path = `/claims/${body.data.claimId}/approved`
    const token = await signIn(['merchant'])

    expect((await post(path, {})).status).toBe(401)
    expect((await post(path, {}, { authorization: `Bearer ${token}` })).status).toBe(403)
  })

  test('an admin can decide a pending listing claim once', async () => {
    const { businessId } = seedShop({ is_partner: 0 })
    const approve = await post('/businesses/a-shop/claim', {
      name: 'A Claimant',
      email: 'claimant@example.invalid',
    })
    const [otherId] = database.seed('businesses', [factory.business({ slug: 'other-listing', is_partner: 0 })])
    const reject = await post('/businesses/other-listing/claim', {
      name: 'Another Claimant',
      email: 'another@example.invalid',
    })
    const approvePath = `/claims/${approve.body.data.claimId}`
    const rejectPath = `/claims/${reject.body.data.claimId}`
    const headers = { authorization: `Bearer ${await signIn(['admin'])}` }

    expect((await post(`${approvePath}/approved`, {}, headers)).status).toBe(200)
    expect((await post(`${rejectPath}/rejected`, {}, headers)).status).toBe(200)
    expect((await post(`${approvePath}/rejected`, {}, headers)).status).toBe(422)
    assertDatabaseHas('businesses', { id: businessId, is_claimed: 1 })
    assertDatabaseHas('businesses', { id: otherId, is_claimed: 0 })
    assertDatabaseHas('claims', { id: approve.body.data.claimId, status: 'approved' })
    assertDatabaseHas('claims', { id: reject.body.data.claimId, status: 'rejected' })
  })

  test('an administrator can merge duplicates while preserving buyer content, attribution and old URLs', async () => {
    const { marketId } = seedShop()
    const [differentMarket] = database.seed('markets', [factory.market({ slug: 'elsewhere' })])
    const [source, target, last] = database.seed('businesses', [
      factory.business({ slug: 'duplicate', name: 'Garden Cafe', address: '42 Meadow Lane', market_id: marketId, source: 'osm', source_id: 'node/123' }),
      factory.business({ slug: 'canonical', name: 'Garden Café', address: '42 Meadow Lane', market_id: marketId }),
      factory.business({ slug: 'canonical-later', name: 'Garden Café Annex', market_id: marketId }),
      factory.business({ slug: 'distant', name: 'Garden Cafe', market_id: differentMarket }),
    ])
    const [buyer] = database.seed('customers', [{ name: 'Diner', email: 'fan@example.invalid', avatar: '' }])
    const [favorite, existingFavorite] = database.seed('favorites', [
      { business_id: source, customer_id: buyer, note: 'Lunch' },
      { business_id: target, customer_id: buyer, note: 'Dinner' },
    ])
    const [photo] = database.seed('business_photos', [{ business_id: source, url: '/garden.webp', credit: 'Garden Photo' }])
    const [review, unpublished] = database.seed('business_reviews', [
      { business_id: source, customer_id: buyer, rating: 5, body: 'Lovely lunch', helpful_count: 2 },
      { business_id: source, rating: 1, body: 'Moderated review', is_published: 0 },
      { business_id: target, rating: 3, body: 'Good dinner' },
    ])
    const path = '/admin/listings/duplicate/merge'
    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
    const merchant = { authorization: `Bearer ${await signIn(['merchant'])}` }

    expect((await get(path)).status).toBe(401)
    expect((await get(path, merchant)).status).toBe(403)
    expect((await post(path, {}, merchant)).status).toBe(403)
    expect((await get(path, demo)).body.data.canConfirm).toBe(false)
    const preview = (await get(path + '?q=meadow', admin)).body.data
    expect(preview.canConfirm).toBe(true)
    expect(preview.source).toMatchObject({ name: 'Garden Cafe', address: '42 Meadow Lane', source: 'osm' })
    expect(preview.candidates.map((entry: { slug: string }) => entry.slug)).toEqual(['canonical'])
    expect((await get(path + '?q=garden', admin)).body.data.candidates.map((entry: { slug: string }) => entry.slug))
      .toEqual(['canonical', 'canonical-later'])

    const choice = { targetSlug: 'canonical', sourceRevision: preview.source.revision, targetRevision: preview.candidates[0].revision }
    expect((await post(path, choice, demo)).status).toBe(403)
    expect((await post(path, { ...choice, sourceRevision: 'old' }, admin)).status).toBe(409)
    const claim = await post('/businesses/duplicate/claim', { name: 'A Claimant', email: 'claimant@example.invalid' })
    expect(claim.status).toBe(200)
    expect((await post(path, choice, admin)).status).toBe(409)
    assertDatabaseCount('listing_merges', 0)
    expect((await post(`/claims/${claim.body.data.claimId}/rejected`, {}, admin)).status).toBe(200)
    expect(await post(path, choice, admin)).toMatchObject({ status: 200, body: { data: { targetSlug: 'canonical' } } })
    expect((await post(path, choice, admin)).status).toBe(200)
    assertDatabaseCount('listing_merges', 1)
    assertDatabaseHas('listing_merges', { source_business_id: source, target_business_id: target })
    assertDatabaseHas('businesses', { id: source, source: 'osm', source_id: 'node/123' })
    assertDatabaseHas('businesses', { id: target, rating_average: 4, rating_count: 2 })
    assertDatabaseHas('favorites', { id: favorite, business_id: target, note: 'Lunch' })
    assertDatabaseHas('favorites', { id: existingFavorite, business_id: target, note: 'Dinner' })
    assertDatabaseHas('business_photos', { id: photo, business_id: target, credit: 'Garden Photo' })
    assertDatabaseHas('business_reviews', { id: review, business_id: target, helpful_count: 2 })
    assertDatabaseHas('business_reviews', { id: unpublished, business_id: target, is_published: 0 })
    expect((await get('/businesses?q=Garden')).body.data.map((entry: { slug: string }) => entry.slug)).not.toContain('duplicate')
    expect((await get('/admin/listings?q=duplicate', admin)).body.data).toMatchObject([{ slug: 'duplicate', merged: true, hidden: true, mergeEligible: false }])
    expect((await post('/admin/listings/duplicate/restore', {}, admin)).status).toBe(422)
    expect((await get('/admin/listings/duplicate/details', admin)).status).toBe(404)
    expect((await post('/businesses/duplicate/claim', { name: 'Another Claimant', email: 'another@example.invalid' })).status).toBe(422)

    async function expectRedirect(destination: string) {
      const reply = await route.handleRequest(new Request('http://localhost/businesses/duplicate?source=shared'))
      expect(reply?.status).toBe(308)
      expect(reply?.headers.get('location')).toBe(`/api/businesses/${destination}?source=shared`)
    }
    await expectRedirect('canonical')

    const nextPath = '/admin/listings/canonical/merge'
    const next = (await get(nextPath + '?q=annex', admin)).body.data
    expect((await post(nextPath, {
      targetSlug: 'canonical-later',
      sourceRevision: next.source.revision,
      targetRevision: next.candidates[0].revision,
    }, admin)).status).toBe(200)
    assertDatabaseHas('listing_merges', { source_business_id: target, target_business_id: last })
    assertDatabaseHas('business_reviews', { id: review, business_id: last })
    await expectRedirect('canonical-later')
    expect((await post('/admin/listings/canonical-later/hide', {}, admin)).status).toBe(200)
    expect((await get('/businesses/duplicate')).status).toBe(404)
  })

  test('a listing with a menu cannot be merged even if its partner flag was cleared', async () => {
    const { marketId, businessId } = seedShop({ is_partner: 0 })
    database.seed('products', [factory.product({ name: 'Lunch', business_id: businessId })])
    database.seed('businesses', [factory.business({ slug: 'other-listing', name: 'Other Listing', market_id: marketId })])
    const headers = { authorization: `Bearer ${await signIn(['admin'])}` }
    const path = '/admin/listings/a-shop/merge'
    const { source, candidates } = (await get(path + '?q=other', headers)).body.data
    expect((await post(path, {
      targetSlug: candidates[0].slug,
      sourceRevision: source.revision,
      targetRevision: candidates[0].revision,
    }, headers)).status).toBe(422)
    assertDatabaseCount('listing_merges', 0)
  })

  test('a private courier invitation grants the signing-in recipient one off-shift profile in the invited market', async () => {
    const previousSecret = process.env.STACKS_SIGNED_URL_SECRET
    process.env.STACKS_SIGNED_URL_SECRET = 'tipami-test-invitations-signing-key'
    try {
      const { marketId } = seedShop()
      database.seed('roles', [{ name: 'courier', guard_name: 'web', description: 'Courier' }])
      const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
      const demo = { authorization: `Bearer ${await signIn(['demo-operator'])}` }
      const recipient = { authorization: `Bearer ${await signIn(['customer'], 'new-courier@example.invalid')}` }
      const invitations = '/admin/courier-invitations'
      const preview = '/courier-invitation/preview'
      const accept = '/courier-invitation/accept'

      expect((await get(invitations)).status).toBe(401)
      expect((await get(invitations, demo)).status).toBe(403)
      expect((await post(invitations, { email: 'new-courier@example.invalid', marketId }, demo)).status).toBe(403)
      expect((await post(invitations, { email: 'ops@tipami.test', marketId }, admin)).status).toBe(422)
      const invite = await post(invitations, { email: ' New-Courier@Example.Invalid ', marketId }, admin)
      expect(invite.status).toBe(201)
      expect((await post(invitations, { email: 'new-courier@example.invalid', marketId }, admin)).status).toBe(409)
      const link = new URL(invite.body.data.link)
      expect(link.pathname).toBe('/account')
      expect(link.search).toBe('')
      expect(link.hash).not.toContain('@')
      const payload = { challenge: link.hash.slice(1) }
      const list = await get(invitations, admin)
      expect(list.body.data).toMatchObject([{ status: 'pending', email: 'new-courier@example.invalid', marketName: 'Los Angeles' }])
      expect(list.body.data[0].link).toBeUndefined()
      const linkPath = `${invitations}/${list.body.data[0].id}/link`
      expect((await get(linkPath, demo)).status).toBe(403)
      expect((await get(linkPath, admin)).body.data.link).toBe(link.href)
      expect((await post(preview, payload)).status).toBe(401)
      expect((await post(preview, payload, demo)).status).toBe(403)
      expect((await post(accept, payload, demo)).status).toBe(403)
      expect((await post(accept, { challenge: payload.challenge.replace('signature=', 'signature=0') }, recipient)).status).toBe(404)
      expect((await post(preview, payload, recipient)).body.data).toEqual({ market: 'Los Angeles', accepted: false, vehicleType: null })
      expect(await post(accept, payload, recipient)).toMatchObject({ status: 422, body: { code: 'vehicle_required' } })
      expect((await post(accept, { ...payload, vehicleType: 'Bike 0071' }, recipient)).status).toBe(422)
      assertDatabaseCount('couriers', 0)
      assertDatabaseCount('courier_markets', 0)
      assertDatabaseHas('courier_invitations', { id: list.body.data[0].id, status: 'pending', accepted_by_user_id: null })

      expect((await post(accept, { ...payload, vehicleType: 'bicycle' }, recipient)).status).toBe(200)
      expect((await post(accept, { ...payload, vehicleType: 'motor_vehicle' }, recipient)).status).toBe(200)
      expect((await post(preview, payload, recipient)).body.data.accepted).toBe(true)
      assertDatabaseCount('couriers', 1)
      assertDatabaseCount('courier_markets', 1)
      const profile = database.connection().query<{ id: number, user_id: number }, []>('SELECT id,user_id FROM couriers').get()!
      assertDatabaseHas('couriers', { id: profile.id, status: 'offline', vehicle_type: 'bicycle' })
      assertDatabaseHas('courier_markets', { courier_id: profile.id, market_id: marketId })
      assertDatabaseHas('courier_invitations', { id: list.body.data[0].id, status: 'accepted', accepted_by_user_id: profile.user_id })
      const vehiclePath = `/courier/${profile.id}/vehicle`
      const consolePath = `/courier/${profile.id}/console`
      expect((await get(consolePath, recipient)).body.data.courier.vehicleType).toBe('bicycle')
      expect((await post(vehiclePath, { vehicleType: 'motor_vehicle' })).status).toBe(401)
      expect((await post(vehiclePath, { vehicleType: 'motor_vehicle' }, admin)).status).toBe(403)
      expect((await post(vehiclePath, { vehicleType: 'motor_vehicle' }, demo)).status).toBe(403)
      expect((await post(vehiclePath, { vehicleType: null }, recipient)).status).toBe(422)
      expect((await get(consolePath, recipient)).body.data.courier.vehicleType).toBe('bicycle')
      expect(await post(vehiclePath, { vehicleType: 'motor_vehicle' }, recipient))
        .toMatchObject({ status: 200, body: { data: { vehicleType: 'motor_vehicle' } } })
      expect((await get(consolePath, recipient)).body.data.courier.vehicleType).toBe('motor_vehicle')
      expect((await post(`${invitations}/${list.body.data[0].id}/revoke`, {}, admin)).status).toBe(409)

      const next = await post(invitations, { email: 'new-courier@example.invalid', marketId }, admin)
      const pending = (await get(invitations, admin)).body.data[0]
      expect((await post(`${invitations}/${pending.id}/revoke`, {}, admin)).status).toBe(200)
      expect((await post(accept, { challenge: new URL(next.body.data.link).hash.slice(1) }, recipient)).status).toBe(404)
      assertDatabaseHas('courier_invitations', { id: pending.id, status: 'revoked' })

      const expiring = (await post(invitations, { email: 'new-courier@example.invalid', marketId }, admin)).body.data
      database.connection().query('UPDATE courier_invitations SET expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 1000).toISOString(), expiring.id)
      const expired = await post(preview, { challenge: new URL(expiring.link).hash.slice(1) }, recipient)
      expect(expired).toMatchObject({ status: 410, body: { code: 'expired' } })
      expect((await get(`${invitations}/${expiring.id}/link`, admin)).status).toBe(409)
      expect((await get(invitations, admin)).body.data[0].status).toBe('expired')
    }
    finally {
      if (previousSecret === undefined)
        delete process.env.STACKS_SIGNED_URL_SECRET
      else
        process.env.STACKS_SIGNED_URL_SECRET = previousSecret
    }
  })

  test('merchant tables keep historical tabs and cannot retire or replace a code while a bill is open', async () => {
    const [team] = database.seed('teams', [{ name: 'Shop Team', uuid: crypto.randomUUID() }])
    seedShop({ team_id: team, offers_dine_in: 1 })
    const ownerEmail = 'table-owner@example.invalid'
    const owner = { authorization: `Bearer ${await signIn(['merchant'], ownerEmail)}` }
    const other = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const user = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(ownerEmail)!
    database.seed('team_members', [{ team_id: team, user_id: user.id, role: 'owner', status: 'active' }])
    const path = '/manage/a-shop/tables'
    const codesPath = '/manage/a-shop/codes'
    const values = { label: ' Patio  1 ', seats: 4 }
    expect((await get(path)).status).toBe(401)
    expect((await get(path, other)).status).toBe(403)
    expect((await post(path, values, other)).status).toBe(403)
    expect((await post(path, { ...values, seats: 41 }, owner)).status).toBe(422)
    const created = await post(path, values, owner)
    expect(created.status).toBe(201)
    expect((await post(path, { label: 'patio 1', seats: 2 }, owner)).status).toBe(409)
    const id = created.body.data.id
    const tablePath = `${path}/${id}`

    async function row() {
      return (await get(path, owner)).body.data.tables[0]
    }
    async function code() {
      const codes = (await get(codesPath, owner)).body.data
      return new URL(codes[0].url).pathname.split('/').at(-1)
    }
    const first = await row()
    expect(first).toMatchObject({ id, label: 'Patio 1', seats: 4, active: true, hasOpenBill: false })
    expect(first.qrToken).toBeUndefined()
    expect(first.qr_token).toBeUndefined()
    const updated = await post(tablePath, { action: 'save', label: 'Patio 2', seats: 6, revision: first.revision }, owner)
    expect(updated.status).toBe(200)
    expect((await post(tablePath, { action: 'rotate', revision: first.revision }, owner)).body.code).toBe('conflict')

    const oldCode = await code()
    const opened = await get(`/table-sessions/${oldCode}`)
    expect(opened.status).toBe(200)
    expect(opened.body.data.table).toMatchObject({ label: 'Patio 2', seats: 6 })
    for (const action of ['retire', 'rotate']) {
      const blocked = await post(tablePath, { action, revision: (await row()).revision }, owner)
      expect(blocked).toMatchObject({ status: 409, body: { code: 'open_bill' } })
    }
    database.connection().query("UPDATE tabs SET status = 'awaiting_payment' WHERE id = ?").run(opened.body.data.tab.id)
    expect((await post(tablePath, { action: 'rotate', revision: (await row()).revision }, owner)).body.code).toBe('open_bill')
    database.connection().query("UPDATE tabs SET status = 'closed' WHERE id = ?").run(opened.body.data.tab.id)
    expect((await post(tablePath, { action: 'rotate', revision: (await row()).revision }, owner)).status).toBe(200)
    const newCode = await code()
    expect(newCode).not.toBe(oldCode)
    expect((await get(`/table-sessions/${oldCode}`)).status).toBe(404)
    expect((await post(tablePath, { action: 'retire', revision: (await row()).revision }, owner)).status).toBe(200)
    expect((await get(codesPath, owner)).body.data).toEqual([])
    expect((await get(`/table-sessions/${newCode}`)).status).toBe(404)
    assertDatabaseHas('tabs', { id: opened.body.data.tab.id, table_id: id, status: 'closed' })
    expect((await post(tablePath, { action: 'restore', revision: (await row()).revision }, owner)).status).toBe(200)
    expect((await get(`/table-sessions/${newCode}`)).status).toBe(200)
  })

  test('the merchant sees collected shares and live tab balances and can close only a truly empty scan', async () => {
    const [team] = database.seed('teams', [{ name: 'Shop Team', uuid: crypto.randomUUID() }])
    const { businessId, marketId } = seedShop({ team_id: team, offers_dine_in: 1 })
    database.connection().query("UPDATE markets SET currency = 'eur' WHERE id = ?").run(marketId)
    const ownerEmail = 'dine-tabs-owner@example.invalid'
    const owner = { authorization: `Bearer ${await signIn(['merchant'], ownerEmail)}` }
    const other = { authorization: `Bearer ${await signIn(['merchant'])}` }
    const user = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?').get(ownerEmail)!
    database.seed('team_members', [{ team_id: team, user_id: user.id, role: 'owner' }])
    const emptyCode = crypto.randomUUID()
    const [emptyTableId, orderTableId, payTableId, closedTableId] = database.seed('tables', [
      { business_id: businessId, label: 'Window', qr_token: emptyCode, seats: 2 },
      { business_id: businessId, label: 'Garden', qr_token: crypto.randomUUID(), seats: 4 },
      { business_id: businessId, label: 'Patio', qr_token: crypto.randomUUID(), seats: 4 },
      { business_id: businessId, label: 'Bar', qr_token: crypto.randomUUID(), seats: 2 },
    ])
    const [empty, ordering, paying, closed] = database.seed('tabs', [
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: emptyTableId, status: 'open', total_cents: 0, paid_cents: 0 },
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: orderTableId, status: 'open', total_cents: 0, paid_cents: 0 },
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: payTableId, status: 'awaiting_payment', total_cents: 1901, paid_cents: 951 },
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: closedTableId, status: 'closed', total_cents: 2000, paid_cents: 2000 },
    ])
    database.seed('orders', [
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: orderTableId, tab_id: ordering, order_type: 'DINE_IN', status: 'DELIVERED', total_amount: 1490, currency: 'eur' },
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: orderTableId, tab_id: ordering, order_type: 'DINE_IN', status: 'CANCELLED', total_amount: 300, currency: 'usd' },
      { uuid: crypto.randomUUID(), business_id: businessId, table_id: payTableId, tab_id: paying, order_type: 'DINE_IN', status: 'DELIVERED', total_amount: 1901, currency: 'eur' },
    ])
    database.seed('dine_tab_shares', [
      { uuid: crypto.randomUUID(), tab_id: paying, currency: 'eur', amount_cents: 951, share_number: 1, paid_at: 1700000000 },
      { uuid: crypto.randomUUID(), tab_id: paying, currency: 'eur', amount_cents: 950, share_number: 2 },
      { uuid: crypto.randomUUID(), tab_id: closed, currency: 'eur', amount_cents: 2000, share_number: 1, paid_at: 1700000000, stripe_checkout_id: 'cs_test_closed_tab', stripe_payment_id: 'pi_test_closed_tab' },
    ])
    const path = '/manage/a-shop/dine-tabs'
    expect((await get(path)).status).toBe(401)
    expect((await get(path, other)).status).toBe(403)
    expect((await post(`${path}/${empty}/close`, {}, other)).status).toBe(403)
    const { data } = (await get(path, owner)).body
    expect(data).toMatchObject([
      { id: paying, tableName: 'Patio', status: 'awaiting_payment', rounds: 1, totalCents: 1901, paidCents: 951, remainingCents: 950, currency: 'eur', canCloseEmpty: false, hasPayments: false },
      { id: ordering, tableName: 'Garden', status: 'open', rounds: 1, totalCents: 1490, remainingCents: 1490, currency: 'eur', canCloseEmpty: false },
      { id: empty, tableName: 'Window', status: 'open', rounds: 0, remainingCents: 0, currency: 'eur', canCloseEmpty: true },
      { id: closed, tableName: 'Bar', status: 'closed', paidCents: 2000, remainingCents: 0, currency: 'eur', canCloseEmpty: false, hasPayments: true },
    ])
    expect(JSON.stringify(data)).not.toContain(emptyCode)
    for (const id of [ordering, paying, closed])
      expect((await post(`${path}/${id}/close`, {}, owner)).status).toBe(409)
    expect((await post(`${path}/${empty}/close`, {}, owner)).status).toBe(200)
    assertDatabaseHas('tabs', { id: empty, table_id: emptyTableId, status: 'abandoned' })
    expect((await post(`${path}/${empty}/close`, {}, owner)).status).toBe(409)
    const next = await get(`/table-sessions/${emptyCode}`)
    expect(next.body.data.tab.id).not.toBe(empty)
    expect(next.body.data.tab.status).toBe('open')
    expect((await get(path, owner)).body.data.map((tab: { id: number }) => tab.id)).not.toContain(empty)
  })

  test('buyer history includes signed-in and linked guest orders across devices', async () => {
    const { productId } = shopWithADish()
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const guest = { 'x-visitor': 'guestfromfirstbrowser1234' }
    const otherDevice = { 'x-visitor': 'guestfromotherbrowser1234' }
    const placementKey = crypto.randomUUID()
    const guestOrder = await post('/orders', { ...order, placementKey }, guest)
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const stranger = { authorization: `Bearer ${await signIn()}` }

    expect(guestOrder.status).toBe(201)
    expect((await get('/orders/mine', guest)).body.data.map((entry: { id: number }) => entry.id)).toEqual([guestOrder.body.data.orderId])
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect((await post('/account/link', {}, { ...guest, ...stranger })).body.data.linked).toBe(false)
    expect((await get('/orders/mine', guest)).body.data).toEqual([])
    expect(await get(`/orders/attempts/${placementKey}`, guest)).toMatchObject({ status: 404 })
    expect(await get(`/orders/attempts/${placementKey}`, buyer)).toEqual({ status: 200, body: guestOrder.body })
    expect(await post('/orders', { ...order, placementKey }, buyer)).toEqual({ status: 200, body: guestOrder.body })

    const accountOrder = await post('/orders', order, { ...otherDevice, ...buyer })
    expect(accountOrder.status).toBe(201)
    expect((await get('/orders/mine', buyer)).body.data.map((entry: { id: number }) => entry.id))
      .toEqual([accountOrder.body.data.orderId, guestOrder.body.data.orderId])
    expect((await get('/orders/mine', { ...guest, ...stranger })).body.data).toEqual([])
    expect((await get('/orders/mine', otherDevice)).body.data).toEqual([])
  })

  test('buyer history recovers an owned rescue pickup even when the bag sells out', async () => {
    const { businessId } = shopWithADish()
    const [bagId] = database.seed('surplus_bags', [{ uuid: crypto.randomUUID(), business_id: businessId, title: 'Evening Bread Bag',
      original_price_cents: 1200, rescue_price_cents: 400, quantity_total: 1, quantity_remaining: 1, pickup_start: '17:30', pickup_end: '19:00' }])
    const guest = { 'x-visitor': 'rescueorderguest1234567' }
    const stranger = { 'x-visitor': 'rescueorderstranger1234567' }
    const reserved = await post(`/surplus/${bagId}/reserve`, { quantity: 1 }, guest)
    expect(reserved.status).toBe(201)
    const receipt = reserved.body.data.reservation
    database.connection().query('DELETE FROM surplus_reservation_details WHERE reservation_id = ?').run(receipt.id)
    const history = await get('/orders/mine', guest)
    expect(history.body).toMatchObject({ data: [], surplusReservations: [{
      pickupCode: receipt.pickupCode, title: 'Evening Bread Bag', quantity: 1, totalCents: 400, pickupStart: '17:30', pickupEnd: '19:00',
    }] })
    expect((await get('/orders/mine', stranger)).body.surplusReservations).toEqual([])
    expect((await get('/surplus')).body.data).toEqual([])

    const buyer = { authorization: `Bearer ${await signIn()}` }
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect((await get('/orders/mine', buyer)).body.surplusReservations).toEqual([{ ...receipt, pickupDate: null }])
    expect((await get('/orders/mine', guest)).body.surplusReservations).toEqual([])
  })

  test('a rescue reservation retry keeps the original receipt and consumes stock once', async () => {
    const { businessId } = shopWithADish()
    const [marketId] = database.seed('markets', [factory.market({ slug: 'rescue-market', currency: 'eur' })])
    database.connection().query('UPDATE businesses SET market_id = ? WHERE id = ?').run(marketId, businessId)
    const [bagId] = database.seed('surplus_bags', [{
      uuid: crypto.randomUUID(), business_id: businessId, title: 'Evening Bread Bag',
      original_price_cents: 1200, rescue_price_cents: 400, quantity_total: 1, quantity_remaining: 1,
      pickup_start: '17:30', pickup_end: '19:00',
    }])
    const guest = { 'x-visitor': 'rescueretryguest1234567' }
    const stranger = { 'x-visitor': 'rescueretrystranger1234567' }
    const path = `/surplus/${bagId}/reserve`
    const attempt = { quantity: 1, attemptKey: crypto.randomUUID() }
    expect((await post(path, { ...attempt, attemptKey: null }, guest)).status).toBe(422)
    const submissions = await Promise.all([post(path, attempt, guest), post(path, attempt, guest)])
    const [replay, first] = submissions.sort((a, b) => a.status - b.status)
    expect(submissions.map(res => res.status)).toEqual([200, 201])
    expect(replay.body).toEqual(first.body)
    const receipt = first.body.data.reservation
    expect(receipt).toMatchObject({ totalCents: 400, currency: 'eur', pickupStart: '17:30', pickupEnd: '19:00' })

    database.connection().query("UPDATE surplus_bags SET rescue_price_cents = 600, pickup_start = '18:00', pickup_end = '20:00', is_active = 0 WHERE id = ?").run(bagId)
    database.connection().query("UPDATE markets SET currency = 'usd' WHERE id = ?").run(marketId)
    expect(await post(path, attempt, guest)).toEqual({ status: 200, body: first.body })
    expect(await post(path, { ...attempt, quantity: 2 }, guest)).toMatchObject({ status: 409, body: { message: 'This reservation attempt could not be reused.' } })
    expect(await post(path, attempt, stranger)).toMatchObject({ status: 409, body: { message: 'This reservation attempt could not be reused.' } })
    expect((await get('/orders/mine', stranger)).body.surplusReservations).toEqual([])
    expect((await get('/orders/mine', guest)).body.surplusReservations).toEqual([receipt])

    const buyer = { authorization: `Bearer ${await signIn()}` }
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect(await post(path, attempt, buyer)).toEqual({ status: 200, body: first.body })
    expect((await get('/orders/mine', buyer)).body.surplusReservations).toEqual([receipt])
    expect(database.connection().query('SELECT quantity_remaining FROM surplus_bags WHERE id = ?').get(bagId))
      .toEqual({ quantity_remaining: 0 })

    const admin = { authorization: `Bearer ${await signIn(['admin'])}` }
    try {
      expect((await post('/admin/marketplace-config', { features: { rescueBags: false } }, admin)).status).toBe(200)
      expect(await post(path, attempt, buyer)).toEqual({ status: 200, body: first.body })
      expect((await post(path, { ...attempt, attemptKey: crypto.randomUUID() }, buyer)).status).toBe(403)
    }
    finally {
      database.connection().query("DELETE FROM marketplace_settings WHERE key = 'marketplace_config'").run()
      invalidateMarketplaceConfigCache()
    }
  })

  test('only the assigned kitchen can verify and collect a rescue bag once', async () => {
    const [teamId, otherTeamId] = database.seed('teams', [
      { name: 'Rescue Team', uuid: crypto.randomUUID() },
      { name: 'Other Team', uuid: crypto.randomUUID() },
    ])
    const { businessId } = shopWithADish({ team_id: teamId })
    seedShop({ slug: 'other-shop', team_id: otherTeamId })
    const [bagId] = database.seed('surplus_bags', [{
      uuid: crypto.randomUUID(), business_id: businessId, title: 'Rescue Box',
      original_price_cents: 1200, rescue_price_cents: 400, quantity_total: 1, quantity_remaining: 1,
      pickup_start: '17:30', pickup_end: '19:00',
    }])
    const guest = { 'x-visitor': 'rescuecollectguest123456' }
    const [staff, other, customer] = await Promise.all([
      signIn(['kitchen'], 'rescue-kitchen@example.invalid'),
      signIn(['kitchen'], 'rescue-other@example.invalid'),
      signIn(['customer'], 'rescue-customer@example.invalid'),
    ])
    const member = database.connection().query<{ id: number }, [string]>('SELECT id FROM users WHERE email = ?')
    database.seed('team_members', [
      { team_id: teamId, user_id: member.get('rescue-kitchen@example.invalid')!.id, role: 'member', status: 'active' },
      { team_id: otherTeamId, user_id: member.get('rescue-other@example.invalid')!.id, role: 'member', status: 'active' },
      { team_id: teamId, user_id: member.get('rescue-customer@example.invalid')!.id, role: 'member', status: 'active' },
    ])
    const auth = (token: string) => ({ authorization: `Bearer ${token}` })
    const { reservation } = (await post(`/surplus/${bagId}/reserve`, { quantity: 1 }, guest)).body.data
    const code = { pickupCode: reservation.pickupCode.toLowerCase() }
    const verify = '/merchant/a-shop/surplus/pickups/verify'
    const collect = '/merchant/a-shop/surplus/pickups/collect'
    expect((await post(verify, code)).status).toBe(401)
    expect((await post(verify, code, auth(customer))).status).toBe(403)
    expect((await post(verify, code, auth(other))).status).toBe(403)
    expect((await post('/merchant/other-shop/surplus/pickups/verify', code, auth(other))).status).toBe(404)
    expect((await post('/merchant/other-shop/surplus/pickups/collect', { ...code, reservationId: reservation.id }, auth(other))).status).toBe(404)
    const verified = await post(verify, code, auth(staff))
    expect(verified).toEqual({ status: 200, body: { data: {
      id: reservation.id, title: 'Rescue Box', quantity: 1, totalCents: 400, currency: 'usd',
      pickupStart: '17:30', pickupEnd: '19:00', pickupDate: reservation.pickupDate, collectedAt: null,
    } } })
    expect((await post(collect, { ...code, reservationId: reservation.id + 1 }, auth(staff))).status).toBe(404)
    expect((await get('/orders/mine', guest)).body.surplusReservations[0].collectedAt).toBeNull()
    database.connection().query('DELETE FROM surplus_reservation_details WHERE reservation_id = ?').run(reservation.id)
    const collectBody = { ...code, reservationId: reservation.id }
    const collected = await Promise.all([post(collect, collectBody, auth(staff)), post(collect, collectBody, auth(staff))])
    expect(collected.map(res => res.status)).toEqual([200, 200])
    expect(collected[0].body.data.collectedAt).toBeString()
    expect(collected[1]).toEqual(collected[0])
    expect(database.connection().query('SELECT collected_by_user_id FROM surplus_reservation_details WHERE reservation_id = ?').get(reservation.id))
      .toEqual({ collected_by_user_id: member.get('rescue-kitchen@example.invalid')!.id })
    expect((await post(verify, code, auth(staff))).body).toEqual(collected[0].body)
    expect((await get('/orders/mine', guest)).body.surplusReservations[0])
      .toMatchObject({ pickupCode: reservation.pickupCode, collectedAt: collected[0].body.data.collectedAt })

    database.connection().query('UPDATE surplus_bags SET quantity_remaining = 1 WHERE id = ?').run(bagId)
    const next = (await post(`/surplus/${bagId}/reserve`, { quantity: 1 }, guest)).body.data.reservation
    const scanner = '/merchant/a-shop/surplus/reservations/redeem'
    const scanned = await post(scanner, { pickupCode: next.pickupCode }, auth(staff))
    expect(scanned.status).toBe(200)
    expect(database.connection().query('SELECT collected_at, collected_by_user_id FROM surplus_reservation_details WHERE reservation_id = ?').get(next.id))
      .toEqual({ collected_at: scanned.body.data.collectedAt, collected_by_user_id: member.get('rescue-kitchen@example.invalid')!.id })
    const afterScan = await post(collect, { pickupCode: next.pickupCode, reservationId: next.id }, auth(staff))
    expect(afterScan.body.data.collectedAt).toBe(scanned.body.data.collectedAt)
    expect((await post(scanner, { pickupCode: next.pickupCode }, auth(staff))).status).toBe(409)
  })

  test('history offers independent payments only on the buyer’s eligible orders', async () => {
    const { businessId, productId } = shopWithADish()
    const visitor = { 'x-visitor': 'repeatorderbuyer123456' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const stripe = config.payment.stripe!
    const previous = { secretKey: stripe.secretKey, publishableKey: stripe.publishableKey }
    Object.assign(stripe, { secretKey: 'sk_test_order_history', publishableKey: 'pk_test_order_history' })

    try {
      const first = (await post('/orders', order, visitor)).body.data.orderId
      const second = (await post('/orders', order, visitor)).body.data.orderId
      database.seed('payments', [{
        order_id: first, transaction_id: 'pi_first_order', payment_provider: 'stripe', status: 'pending', amount: 1100, method: 'creditCard',
      }])
      const buyerHistory = await get('/orders/mine', visitor)
      expect(buyerHistory.body.data.map(({ id, canPay }: { id: number, canPay: boolean }) => [id, canPay]))
        .toEqual([[second, true], [first, true]])
      expect(JSON.stringify(buyerHistory.body)).not.toContain('pi_first_order')
      expect((await get('/orders/mine', { 'x-visitor': 'repeatorderstranger1234' })).body.data).toEqual([])
      expect((await post(`/payment/${first}/intent`, {}, { 'x-visitor': 'repeatorderstranger1234' })).status).toBe(404)

      database.connection().query('UPDATE payments SET status = ? WHERE order_id = ?').run('succeeded', first)
      database.connection().query('UPDATE orders SET status = ? WHERE id = ?').run('CANCELLED', second)
      expect((await get('/orders/mine', visitor)).body.data.map(({ canPay }: { canPay: boolean }) => canPay)).toEqual([false, false])

      database.connection().query('UPDATE businesses SET offers_dine_in = 1 WHERE id = ?').run(businessId)
      const code = crypto.randomUUID().replaceAll('-', '')
      database.seed('tables', [{ uuid: crypto.randomUUID(), business_id: businessId, label: 'Table 3', seats: 3, qr_token: code, is_active: 1 }])
      const { id: tabId } = (await get(`/table-sessions/${code}`)).body.data.tab
      const round = { ...order, fulfilment: 'dine_in', tableCode: code, tabId }
      const firstRequest = { ...round, placementKey: crypto.randomUUID() }
      const firstRound = (await post('/orders', firstRequest, visitor)).body.data.orderId
      expect(await post('/orders', firstRequest, visitor)).toMatchObject({ status: 200, body: { data: { orderId: firstRound } } })
      const secondRound = (await post('/orders', { ...round, placementKey: crypto.randomUUID() }, visitor)).body.data.orderId
      const tab = (await get(`/table-sessions/${code}`)).body.data
      expect(tab.rounds.map(({ orderId }: { orderId: number }) => orderId)).toEqual([firstRound, secondRound])
      expect((await get('/orders/mine', visitor)).body.data.slice(0, 2)).toMatchObject([
        { id: secondRound, canPay: false }, { id: firstRound, canPay: false },
      ])
    }
    finally {
      Object.assign(stripe, previous)
    }
  })

  test('native browser payment grants authorize one order without sharing the buyer session', async () => {
    const { productId } = shopWithADish()
    const buyer = { 'x-visitor': 'nativepaymentbuyer1234' }
    const stranger = { 'x-visitor': 'nativepaymentother1234' }
    const order = { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }
    const originalStripe = config.payment.stripe
    const originalKey = config.app.key
    config.payment.stripe = { ...originalStripe, secretKey: 'sk_test_nativefixture', publishableKey: 'pk_test_nativefixture' }
    config.app.key = 'native-payment-test-signing-key'
    try {
      const first = (await post('/orders', order, buyer)).body.data.orderId
      const second = (await post('/orders', order, buyer)).body.data.orderId
      const path = `/payment/${first}/native`
      expect(await post(path, {}, stranger)).toMatchObject({ status: 404 })
      const issued = await post(path, {}, buyer)
      expect(issued).toMatchObject({ status: 200, body: { data: { state: 'payment' } } })
      const token: string = issued.body.data.path.split('#')[1]
      expect(token).toBeTruthy()
      expect(Buffer.from(token.split('.')[0]!, 'base64url').toString()).not.toContain(buyer['x-visitor'])

      // Drop the provider keys so we can observe authorization without a Stripe request.
      config.payment.stripe = { ...originalStripe, secretKey: '', publishableKey: '' }
      expect(await post('/payment/native/intent', { token })).toMatchObject({
        status: 200, body: { data: { configured: false, reason: 'No payment provider is configured.' } },
      })
      expect(await post('/payment/native/intent', { token: 'wrong' + token })).toMatchObject({ status: 404 })
      const transactionId = 'pi_nativesecond'
      database.seed('payments', [{ order_id: second, transaction_id: transactionId, payment_provider: 'stripe', status: 'pending', amount: 1100, method: 'creditCard' }])
      expect(await post('/payment/native/confirm', { token, transactionId })).toMatchObject({ status: 404 })

      const demo = (await post('/orders', order, buyer)).body.data.orderId
      expect(await post(`/payment/${demo}/native`, {}, buyer)).toMatchObject({ status: 200, body: { data: { state: 'complete' } } })
    }
    finally {
      config.payment.stripe = originalStripe
      config.app.key = originalKey
    }
  })

  test('payment follows the buyer across sign-in and uses the same private boundary for confirmation', async () => {
    const { productId } = shopWithADish()
    const guest = { 'x-visitor': 'paymentguestbrowser1234' }
    const secondBrowser = { 'x-visitor': 'paymentotherbrowser1234' }
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const stranger = { authorization: `Bearer ${await signIn()}` }
    const order = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }, guest)
    expect(order.status).toBe(201)
    const { orderId } = order.body.data
    const transactionId = 'pi_closed_test'
    database.seed('payments', [{
      order_id: orderId, transaction_id: transactionId, payment_provider: 'stripe', status: 'refunded', amount: 1500, method: 'creditCard',
    }])
    const intent = `/payment/${orderId}/intent`
    const confirm = '/payment/confirm'

    for (const headers of [{}, secondBrowser, stranger]) {
      expect(await post(intent, {}, headers)).toMatchObject({ status: 404, body: { message: 'No such payment.' } })
      expect(await post(confirm, { transactionId }, headers)).toMatchObject({ status: 404, body: { message: 'No such payment.' } })
    }

    expect((await post(intent, {}, guest)).body.data).toMatchObject({ configured: false, publishableKey: '' })
    expect((await post(confirm, { transactionId }, guest)).status).toBe(409)
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect((await post(intent, {}, guest)).status).toBe(404)
    expect((await post(confirm, { transactionId }, guest)).status).toBe(404)
    expect((await post(intent, {}, buyer)).body.data).toMatchObject({ configured: false, publishableKey: '' })
    expect((await post(confirm, { transactionId }, buyer)).status).toBe(409)
    assertDatabaseHas('payments', { order_id: orderId, status: 'refunded', transaction_id: transactionId })
  })

  test('public directory and private saved lists preserve each listing’s market currency and price tier', async () => {
    const [euroMarket, dollarMarket] = database.seed('markets', [
      factory.market({ slug: 'menu-eur', currency: 'eur' }),
      factory.market({ slug: 'menu-usd', currency: 'usd' }),
    ])
    database.seed('businesses', [
      factory.business({ name: 'Euro Kitchen', slug: 'euro-kitchen', market_id: euroMarket, price_tier: 3 }),
      factory.business({ name: 'Dollar Kitchen', slug: 'dollar-kitchen', market_id: dollarMarket, price_tier: 1 }),
    ])
    const german = { 'accept-language': 'de', 'x-visitor': 'menucurrencyfixtureguest' }
    const expected = [
      { slug: 'dollar-kitchen', currency: 'usd', priceTier: 1 },
      { slug: 'euro-kitchen', currency: 'eur', priceTier: 3 },
    ]
    expect((await get('/businesses?sort=name', german)).body.data).toMatchObject(expected)
    for (const { slug } of [...expected].reverse())
      expect((await post(`/businesses/${slug}/save`, { saved: true }, german)).status).toBe(200)
    const list = await route.handleRequest(new Request('http://localhost/saved', { headers: german }))
    expect(list?.headers.get('cache-control')).toBe('private, no-store')
    expect((await read(list)).body.data).toMatchObject(expected)
    expect((await get('/saved', { 'x-visitor': 'anothercurrencyfixtureguest' })).body.data).toEqual([])
  })

  test('saved places follow an account and merging guest lists does not duplicate them', async () => {
    seedShop()
    const guest = { 'x-visitor': 'guestfavoritesbrowser1234' }
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const other = { authorization: `Bearer ${await signIn()}` }
    const favorite = '/businesses/a-shop/save'

    expect((await post(favorite, { saved: true }, guest)).body.data.saved).toBe(true)
    expect((await post(favorite, { saved: true }, buyer)).body.data.saved).toBe(true)
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)

    const saved = await get('/saved', buyer)
    expect(saved.body.data.map((place: { slug: string }) => place.slug)).toEqual(['a-shop'])
    expect((await get('/account', buyer)).body.data.carries.saved).toBe(1)
    expect((await get('/saved', guest)).body.data).toEqual([])
    expect((await get('/saved', { ...guest, ...other })).body.data).toEqual([])

    expect((await post(favorite, { saved: false }, buyer)).body.data.saved).toBe(false)
    expect((await post(favorite, { saved: false }, buyer)).body.data.saved).toBe(false)
    expect((await get('/saved', buyer)).body.data).toEqual([])
  })

  test('a registry point is buyer-bound and survives saving and signing in on another browser', async () => {
    const { productId } = shopWithADish({
      offers_delivery: 1, delivery_radius_meters: 8000, latitude: 34.0195, longitude: -118.4912,
    })
    database.connection().exec("UPDATE markets SET slug = 'los-angeles'")
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const anotherBuyer = { authorization: `Bearer ${await signIn()}` }
    const originalBrowser = { ...buyer, 'x-visitor': 'deliveryaddressbrowser1234' }
    const freshBrowser = { ...buyer, 'x-visitor': 'freshaddressbrowser5678' }
    const originalKey = config.app.key
    config.app.key ||= 'test-key-for-delivery-address-confirmation'
    const registry = spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
      features: [{
        attributes: {
          FullName: '7th St', NumberSuffix: '1453', ZipCode: '90401', PostComm1: 'Santa Monica',
        },
        geometry: { x: -118.490813, y: 34.017782 },
      }],
    }))

    try {
      const confirmation = await post('/addresses/confirm', {
        businessSlug: 'a-shop', line: '1453 7th Street', city: 'Santa Monica', postalCode: '90401',
      }, originalBrowser)
      expect(confirmation.status).toBe(200)
      const { confirmationToken } = confirmation.body.data
      const order = { businessSlug: 'a-shop', fulfilment: 'delivery', lines: [{ productId, quantity: 1 }] }
      const point = { ...order, deliveryAddressToken: confirmationToken }
      expect((await post('/orders/quote', point, anotherBuyer)).body.code).toBe('address_unconfirmed')
      expect((await post('/orders/quote', {
        ...point, deliveryAddressToken: `X${confirmationToken.slice(1)}`,
      }, buyer)).body.code).toBe('address_unconfirmed')
      const quote = await post('/orders/quote', point, buyer)
      expect(quote.status).toBe(200)

      const saved = await post('/addresses', { confirmationToken, label: 'Delivery test' }, originalBrowser)
      expect(saved.status).toBe(201)
      expect((await get('/addresses', freshBrowser)).body.data[0]).toMatchObject({
        id: saved.body.data.id, verifiedMarket: 'los-angeles', latitude: 34.017782, longitude: -118.490813,
      })
      const deliveryAddressId = saved.body.data.id
      expect((await post('/orders', { ...order, deliveryAddressId }, anotherBuyer)).body.code).toBe('address_unconfirmed')
      const placed = await post('/orders', {
        ...order, deliveryAddressId, deliveryAddress: 'Different Street', deliveryLatitude: 0, deliveryLongitude: 90,
      }, freshBrowser)
      expect(placed.status).toBe(201)
      expect(placed.body.data.pricing).toEqual(quote.body.data)
      assertDatabaseHas('orders', {
        id: placed.body.data.orderId, delivery_address: '1453 7th St, Santa Monica, 90401',
        delivery_latitude: 34.017782, delivery_longitude: -118.490813,
      })
      expect(registry).toHaveBeenCalledTimes(1)
    }
    finally {
      registry.mockRestore()
      config.app.key = originalKey
    }
  })

  test('Ventura rooftop addresses use the same verified location for food orders and farm shares', async () => {
    const { productId, businessId } = shopWithADish({
      type: 'farm', offers_delivery: 1, delivery_radius_meters: 8000, latitude: 34.28, longitude: -118.87,
    })
    database.connection().exec("UPDATE markets SET slug = 'los-angeles'")
    const [planId] = database.seed('csa_plans', [factory.csaPlan({
      business_id: businessId, offers_delivery: 1,
    })])
    const buyer = { 'x-visitor': 'venturaorderbuyer1234567' }
    const originalKey = config.app.key
    config.app.key ||= 'test-key-for-ventura-address-confirmation'
    const registry = spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      expect(String(input)).toStartWith('https://rpgis.isd.lacounty.gov/')
      return Response.json({ features: [] })
    })

    try {
      const confirm = (line: string, city: string, postalCode: string) =>
        post('/addresses/confirm', { businessSlug: 'a-shop', line, city, postalCode }, buyer)
      const near = await confirm('699 Moorpark Ave.', 'moorpark', '93021')
      const far = await confirm('401 S Ventura St', 'Ojai', '93023')
      expect(near.status).toBe(200)
      expect(near.body.data.latitude).toBeCloseTo(34.286323, 4)
      expect(near.body.data.longitude).toBeCloseTo(-118.882636, 4)
      expect(far.status).toBe(200)
      expect(registry).not.toHaveBeenCalled()
      expect((await confirm('323 Science Drive', 'Moorpark', '93021')).status).toBe(422)
      expect((await confirm('699 Moorpark Ave', 'Ojai', '93021')).status).toBe(422)

      const base = { businessSlug: 'a-shop', fulfilment: 'delivery', lines: [{ productId, quantity: 1 }] }
      const quote = await post('/orders/quote', { ...base, deliveryAddressToken: near.body.data.confirmationToken }, buyer)
      expect(quote.status).toBe(200)
      const order = await post('/orders', { ...base, deliveryAddressToken: near.body.data.confirmationToken }, buyer)
      expect(order.status).toBe(201)
      const subscription = await post('/csa/join', {
        planId, fulfilment: 'delivery', deliveryAddressToken: near.body.data.confirmationToken,
      }, buyer)
      expect(subscription.status).toBe(201)
      const deliveredTo = {
        delivery_address: '699 Moorpark Avenue, Moorpark, 93021',
        delivery_latitude: near.body.data.latitude,
        delivery_longitude: near.body.data.longitude,
      }
      assertDatabaseHas('orders', { id: order.body.data.orderId, ...deliveredTo })
      assertDatabaseHas('csa_subscriptions', { id: subscription.body.data.subscriptionId, ...deliveredTo })
      expect((await post('/orders/quote', { ...base, deliveryAddressToken: far.body.data.confirmationToken }, buyer)).body.code)
        .toBe('address_outside_delivery')
      expect((await post('/csa/join', {
        planId, fulfilment: 'delivery', deliveryAddressToken: far.body.data.confirmationToken,
      }, buyer)).status).toBe(422)
      assertDatabaseCount('orders', 1)
      assertDatabaseCount('csa_subscriptions', 1)
    }
    finally {
      registry.mockRestore()
      config.app.key = originalKey
    }
  })

  test('delivery addresses follow the buyer and stay private after linking a browser', async () => {
    const guest = { 'x-visitor': 'guestaddressesbrowser1234' }
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const other = { authorization: `Bearer ${await signIn()}` }

    const first = await post('/addresses', {
      label: 'First', line: '100 Demo Street', latitude: 34.0195, longitude: -118.4912,
    }, guest)
    expect(first.status).toBe(201)
    expect((await get('/addresses', guest)).body.data[0]).toMatchObject({ line: '100 Demo Street', isDefault: true, latitude: null, longitude: null })
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect((await get('/addresses', guest)).body.data).toEqual([])
    expect((await get('/addresses', { ...guest, ...other })).body.data).toEqual([])

    const second = await post('/addresses', { label: 'Second', line: '200 Demo Street' }, buyer)
    expect(second.status).toBe(201)
    expect((await get('/addresses', buyer)).body.data.map((address: { isDefault: boolean }) => address.isDefault)).toEqual([true, false])

    const removeFirst = `/addresses/${first.body.data.id}/remove`
    expect((await post(removeFirst, {}, guest)).status).toBe(404)
    expect((await post(removeFirst, {}, other)).status).toBe(404)
    expect((await post(removeFirst, {}, buyer)).status).toBe(200)

    const next = await post('/addresses', { line: '300 Demo Street' }, buyer)
    expect(next.status).toBe(201)
    expect((await get('/addresses', buyer)).body.data[0]).toMatchObject({ line: '200 Demo Street', isDefault: true })

    const newGuest = await post('/addresses', { line: '400 Demo Street' }, guest)
    expect(newGuest.status).toBe(201)
    expect((await get('/addresses', guest)).body.data).toHaveLength(1)
    expect((await get('/addresses', buyer)).body.data).toHaveLength(2)
  })

  test('a browser linked before credential retirement starts a new guest profile', async () => {
    const token = 'legacylinkedbrowser123456'
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const { body } = await get('/account', buyer)
    const [legacyCustomer] = database.seed('customers', [{
      uuid: crypto.randomUUID(),
      name: 'Previous guest',
      email: `visitor-${token}@demo.tipami.invalid`,
      user_id: body.data.user.id,
      avatar: '',
    }])
    database.seed('addresses', [{
      line: '100 Legacy Avenue', customer_id: legacyCustomer, is_default: 1, latitude: 34.0195, longitude: -118.4912,
    }])

    const guest = { 'x-visitor': token }
    expect((await get('/addresses', guest)).body.data).toEqual([])
    expect((await post('/addresses', { line: '200 Guest Avenue' }, guest)).status).toBe(201)
    expect((await get('/addresses', guest)).body.data[0]).toMatchObject({ line: '200 Guest Avenue' })
    expect((await get('/addresses', buyer)).body.data[0])
      .toMatchObject({ line: '100 Legacy Avenue', verifiedMarket: null, latitude: null, longitude: null })
  })

  test('a farm membership stays accessible to the account after its guest credential is retired', async () => {
    const { businessId } = seedShop({ type: 'farm' })
    const [planId] = database.seed('csa_plans', [{
      name: 'Weekly share',
      business_id: businessId,
      price_cents: 2500,
      is_active: 1,
    }])
    const guest = { 'x-visitor': 'guestcsamemberbrowser1234' }
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const membership = await post('/csa/join', { planId, name: 'A buyer' }, guest)

    expect(membership.status).toBe(201)
    expect((await post('/account/link', {}, { ...guest, ...buyer })).body.data.linked).toBe(true)
    expect((await get('/csa/mine', guest)).body.data).toEqual([])
    expect((await get('/csa/mine', buyer)).body.data[0]).toMatchObject({ planName: 'Weekly share', status: 'active' })
    expect((await post('/csa/join', { planId }, buyer)).status).toBe(422)

    const action = `/csa/${membership.body.data.subscriptionId}/pause`
    expect((await post(action, { until: '2040-12-18' }, guest)).status).toBe(422)
    expect((await post(action, { until: '2040-12-18' }, buyer)).body.data.status).toBe('paused')
  })

  test('a completed account order verifies a review on another device', async () => {
    const { productId } = shopWithADish()
    const buyer = { authorization: `Bearer ${await signIn()}` }
    const order = await post('/orders', {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 1 }],
    }, buyer)

    expect(order.status).toBe(201)
    database.connection().query("UPDATE orders SET status = 'DELIVERED' WHERE id = ?").run(order.body.data.orderId)

    const path = '/businesses/a-shop/reviews'
    const review = { rating: 5, authorName: 'A User', body: 'My pickup order was ready and the food was fresh.' }
    const posted = await post(path, review, { 'x-visitor': 'guestfromotherbrowser1234', ...buyer })

    expect(posted.body.data).toMatchObject({ verified: true })
    expect((await get(path, buyer)).body.data.reviews[0]).toMatchObject({ verified: true, mine: true })
    expect((await get(path)).body.data.reviews[0]).toMatchObject({ verified: true, mine: false })
    expect((await post(path, review, buyer)).status).toBe(422)
  })

  test('a made-up token is nobody', async () => {
    const { status } = await get('/admin/guards', { authorization: 'Bearer not-a-real-token' })

    expect(status).toBe(401)
  })

  test('managing a business you have no part in is refused', async () => {
    // The permission is not enough on its own: `canActOnBusiness` also checks
    // the team, which is what stops one restaurant editing another's menu.
    seedShop()
    const token = await signIn(['merchant'])

    expect((await get('/manage/a-shop', { authorization: `Bearer ${token}` })).status).toBe(403)
  })
})

describe('the open endpoints stay open', () => {
  test('anyone may read a farm\'s shares', async () => {
    const { businessId } = seedShop({ type: 'farm' })
    database.seed('csa_plans', [factory.csaPlan({ business_id: businessId })])

    const { status, body } = await get('/csa/a-shop/plans')

    expect(status).toBe(200)
    expect(body.data.length).toBe(1)
  })

  test('anyone may read a business\'s reviews', async () => {
    // The reviews come back with the summary beside them rather than as a
    // bare list, so a page can draw the stars without a second request.
    seedShop()

    const { status, body } = await get('/businesses/a-shop/reviews')

    expect(status).toBe(200)
    expect(Array.isArray(body.data.reviews)).toBe(true)
    expect(body.data.stats.count).toBe(0)
    expect(body.data.stats.distribution.length).toBe(5)
  })

  test('no public route hands out the seeded accounts', async () => {
    // The sign-in page used to list every seeded account beside their shared
    // password, served from here. That is a development convenience, and it
    // now lives in the debug bar, which production never loads. This keeps the
    // public API from growing the endpoint back.
    const { status } = await get('/demo-accounts')

    expect(status).toBe(404)
  })
})

describe('native CSRF token exchange', () => {
  test('seeds the first request and returns the same cookie to a client with a cookie jar', async () => {
    const request = () => new Request('https://localhost/csrf', { headers: { accept: 'application/json' } })
    const first = await route.handleRequest(request())
    const cookie = first.headers.get('set-cookie')?.split(';')[0] ?? ''

    expect(first.status).toBe(204)
    expect(first.headers.get('cache-control')).toBe('private, no-store')
    expect(cookie).toMatch(/^X-CSRF-Token=[a-f0-9]{64}$/)
    expect(first.headers.get('set-cookie')).toContain('; Secure')

    const { productId } = shopWithADish()
    const menu = await route.handleRequest(new Request('https://localhost/businesses/a-shop/menu', {
      headers: { accept: 'application/json' },
    }))
    const menuCookie = menu.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(menu.status).toBe(200)
    expect(menuCookie).toMatch(/^X-CSRF-Token=[a-f0-9]{64}$/)

    const seeded = request()
    seeded.headers.set('cookie', menuCookie)
    const second = await route.handleRequest(seeded)
    const resumedCookie = second.headers.get('set-cookie')?.split(';')[0] ?? ''

    expect(second.status).toBe(204)
    expect(resumedCookie).toBe(menuCookie)
    expect(await second.text()).toBe('')

    const quote = await post('/orders/quote', {
      businessSlug: 'a-shop',
      fulfilment: 'pickup',
      lines: [{ productId, quantity: 2 }],
    }, { 'cookie': resumedCookie, 'x-csrf-token': resumedCookie.slice('X-CSRF-Token='.length) })

    expect(quote).toMatchObject({ status: 200, body: { data: { subtotalCents: 2000 } } })
  })

  test('marks the cookie Secure when the HTTPS storefront forwards through an HTTP listener', async () => {
    const originalOrigin = config.app.url
    try {
      config.app.url = 'https://tipami.example.invalid'
      const result = await route.handleRequest(new Request('http://localhost/csrf'))

      expect(result.status).toBe(204)
      expect(result.headers.get('set-cookie')).toMatch(/; Secure$/)
    }
    finally {
      config.app.url = originalOrigin
    }
  })
})

describe('a POST from somewhere else', () => {
  /*
   * Without this, any site a customer happens to have open can place orders,
   * cancel memberships and hide listings in their name - the browser attaches
   * their cookies either way, and the only thing a cross-origin page cannot do
   * is read this origin's cookie to echo it back in a header.
   */
  test('is refused without the token, even on an open endpoint', async () => {
    const { status, body } = await postWithoutCsrf('/subscribe', { email: 'someone@example.invalid' })

    expect(status).toBe(403)
    expect(String(body.message)).toMatch(/CSRF/i)
  })

  test('is refused when the header does not match the cookie', async () => {
    // A header alone proves nothing: the point is that it equals a cookie only
    // a page on this origin could have read.
    const response = await route.handleRequest(new Request('http://localhost/subscribe', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': 'one-value',
        'cookie': 'X-CSRF-Token=a-different-value',
      },
      body: JSON.stringify({ email: 'someone@example.invalid' }),
    }))

    expect(Number(response?.status)).toBe(403)
  })

  test('and writes nothing when it is refused', async () => {
    await postWithoutCsrf('/subscribe', { email: 'someone@example.invalid' })

    const rows = database.connection().query<{ n: number }, []>('SELECT COUNT(*) n FROM subscribers').get()

    expect(rows!.n).toBe(0)
  })
})

describe('routes that do not exist', () => {
  test('are a 404 rather than a crash', async () => {
    const { status } = await get('/not-a-route-at-all')

    expect(status).toBe(404)
  })
})
