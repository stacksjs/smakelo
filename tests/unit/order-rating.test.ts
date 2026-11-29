import { beforeAll, describe, expect, test } from 'bun:test'
import { route } from '@stacksjs/router'
import { ordersForBuyer, trackOrder } from '../../app/Actions/Order/api'
import { placeOrder } from '../../app/Actions/Order/place'
import { orderRating, pendingRatePath, rateOrder } from '../../app/Actions/Review/order-rating'
import { allowedTags, COURIER_TAGS, courierTagsFor, STORE_TAGS, storedTags, storeTagsFor } from '../../app/Actions/Review/rating-tags'
import { reviewsFor, submitReview } from '../../app/Actions/Review/write'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/**
 * Rating an order.
 *
 * One request writes to three places - the restaurant's review, the courier's
 * rating, the dishes - so what matters here is the edges: who is allowed to
 * say anything at all, that it can be said once, that a refusal leaves nothing
 * half-written, and that the words stored are only ever ones from the list.
 *
 * The buyer is a browser token throughout, the same identity a guest checkout
 * has. The stranger is anybody else holding the tracking code, which is what a
 * forwarded link is.
 */

const database = refreshDatabase({ auth: true })

beforeAll(async () => {
  await import('../../routes/api')
})

const BUYER = 'ratingbuyerbrowser123456'
const STRANGER = 'ratingotherbrowser123456'
const buyer = { visitorToken: BUYER, userId: null }
const stranger = { visitorToken: STRANGER, userId: null }

interface Delivered {
  token: string
  orderId: number
  businessId: number
  itemIds: number[]
  courierId: number | null
}

function seedShop(business: Record<string, unknown> = {}): { businessId: number, productIds: number[] } {
  const [marketId] = database.seed('markets', [factory.market()])
  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_pickup: 1, market_id: marketId, ...business,
  })])
  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: `mains-${businessId}`, display_order: 1, is_active: 1 }])
  const productIds = database.seed('products', [
    factory.product({ name: 'A Dish', price: 1000, business_id: businessId, category_id: categoryId }),
    factory.product({ name: 'A Side', price: 300, business_id: businessId, category_id: categoryId }),
  ])

  return { businessId, productIds }
}

/** An order that has arrived. Delivered by a courier unless `carried` says otherwise. */
async function delivered(options: { carried?: boolean, status?: string, business?: Record<string, unknown>, visitorToken?: string } = {}): Promise<Delivered> {
  const { businessId, productIds } = seedShop(options.business)
  const placed = await placeOrder({
    businessSlug: String(options.business?.slug ?? 'a-shop'),
    fulfilment: 'pickup',
    visitorToken: options.visitorToken ?? BUYER,
    lines: [{ productId: productIds[0]!, quantity: 2 }, { productId: productIds[1]!, quantity: 1 }],
  }) as any

  expect(placed.ok).toBe(true)

  const carried = options.carried !== false
  const connection = database.connection()
  connection.query('UPDATE orders SET status = ?, order_type = ?, delivered_at = ?, tip_amount = 300 WHERE id = ?')
    .run(options.status ?? 'DELIVERED', carried ? 'DELIVERY' : 'PICKUP', '2026-11-29 20:27:00', placed.orderId)

  let courierId: number | null = null
  if (carried) {
    courierId = database.seed('couriers', [factory.courier({ name: 'Pedro Pablo' })])[0]!
    const [routeId] = database.seed('delivery_routes', [{
      courier: 'Pedro Pablo', courier_id: courierId, vehicle: 'Bike', stops: 2, delivery_time: 20, total_distance: 1400, last_active: 0, status: 'completed',
    }])
    database.seed('delivery_stops', [{
      uuid: crypto.randomUUID(), delivery_route_id: routeId, order_id: placed.orderId, sequence: 2, status: 'completed', type: 'dropoff',
      address: '10 Sample Avenue', recipient_name: 'Customer', recipient_phone: '',
    }])
  }

  const itemIds = connection.query<{ id: number }, [number]>('SELECT id FROM order_items WHERE order_id = ? ORDER BY id').all(placed.orderId).map(row => row.id)

  return { token: placed.trackingToken, orderId: placed.orderId, businessId, itemIds, courierId }
}

function row<T = any>(sql: string, ...values: unknown[]): T {
  return database.connection().query(sql).get(...values as []) as T
}

describe('the words a rating can use', () => {
  test('praise and complaints are different lists, chosen by what was already said', () => {
    expect(storeTagsFor(5)).toBe(STORE_TAGS.high)
    expect(storeTagsFor(4)).toBe(STORE_TAGS.high)
    expect(storeTagsFor(3)).toBe(STORE_TAGS.low)
    expect(storeTagsFor(0)).toEqual([])
    expect(courierTagsFor('up')).toBe(COURIER_TAGS.up)
    expect(courierTagsFor('sideways')).toEqual([])
  })

  test('only words from the list survive, once each, in the list\'s own order', () => {
    expect(allowedTags(['well_packed', 'cold', 'fresh', 'fresh', '<script>', 7], STORE_TAGS.high)).toEqual(['fresh', 'well_packed'])
    expect(allowedTags('fresh', STORE_TAGS.high)).toEqual([])
    expect(storedTags('["fresh","retired_tag"]')).toEqual(['fresh'])
    expect(storedTags('not json')).toEqual([])
    expect(storedTags(null)).toEqual([])
  })
})

describe('who may rate an order', () => {
  test('the buyer is told what there is to rate', async () => {
    const order = await delivered()
    const result = await orderRating(order.token, buyer) as any

    expect(result.ok).toBe(true)
    expect(result.data).toMatchObject({
      status: 'DELIVERED',
      orderType: 'DELIVERY',
      deliveredAt: '2026-11-29T20:27:00.000Z',
      business: { name: 'A Shop', slug: 'a-shop' },
      courier: { name: 'Pedro Pablo' },
      tipCents: 300,
      rated: null,
      tags: { courier: COURIER_TAGS, store: STORE_TAGS },
    })
    expect(result.data.items.map((item: any) => [item.id, item.name, item.quantity, item.rating]))
      .toEqual([[order.itemIds[0], 'A Dish', 2, 0], [order.itemIds[1], 'A Side', 1, 0]])
    expect(result.data.items[0].iconClass).toMatch(/^i-hugeicons-/)
    expect(result.data.beforeDiscountsCents).toBe(result.data.totalCents)
  })

  test('somebody holding only the tracking code is refused, and can write nothing', async () => {
    const order = await delivered()

    expect(await orderRating(order.token, stranger)).toMatchObject({ ok: false, status: 403 })
    expect(await rateOrder(order.token, stranger, { stars: 1, body: 'This was not my order at all, honestly.' })).toMatchObject({ ok: false, status: 403 })
    expect(await rateOrder(order.token, { visitorToken: '', userId: null }, { stars: 1 })).toMatchObject({ ok: false, status: 403 })
    assertDatabaseCount('business_reviews', 0)
    assertDatabaseHas('orders', { id: order.orderId, rated_at: null })
  })

  test('an order that has not arrived cannot be rated', async () => {
    const order = await delivered({ status: 'OUT_FOR_DELIVERY' })

    expect(await orderRating(order.token, buyer)).toMatchObject({ ok: false, status: 409 })
    expect(await rateOrder(order.token, buyer, { stars: 5 })).toMatchObject({ ok: false, status: 409 })
    assertDatabaseCount('business_reviews', 0)
  })

  test('nor one from a real place that never agreed to be reviewed, nor a code nobody has', async () => {
    const order = await delivered()
    database.connection().query('UPDATE businesses SET is_partner = 0 WHERE id = ?').run(order.businessId)

    expect(await rateOrder(order.token, buyer, { stars: 5 })).toMatchObject({ ok: false, status: 409 })
    expect(await orderRating('deadbeefdeadbeefdeadbeef', buyer)).toMatchObject({ ok: false, status: 404 })
    expect(await rateOrder('', buyer, { stars: 5 })).toMatchObject({ ok: false, status: 404 })
    assertDatabaseCount('business_reviews', 0)
  })
})

describe('what a rating leaves behind', () => {
  test('a review for the restaurant, a thumb for the courier and one for each dish, together', async () => {
    const order = await delivered()
    const result = await rateOrder(order.token, buyer, {
      stars: 5,
      storeTags: ['well_packed', 'fresh'],
      body: '  The mole was worth every minute of the wait.  ',
      courier: { thumbs: 'up', tags: ['careful', 'efficient'] },
      items: [{ id: order.itemIds[0], rating: 1 }, { id: order.itemIds[1], rating: -1 }],
    }) as any

    expect(result.ok).toBe(true)
    expect(result.data.rated).toMatchObject({
      stars: 5,
      storeTags: ['fresh', 'well_packed'],
      body: 'The mole was worth every minute of the wait.',
      courier: { thumbs: 'up', tags: ['efficient', 'careful'] },
    })
    expect(result.data.items.map((item: any) => item.rating)).toEqual([1, -1])

    assertDatabaseHas('business_reviews', {
      business_id: order.businessId, order_id: order.orderId, rating: 5, is_published: 1,
      body: 'The mole was worth every minute of the wait.', tags: '["fresh","well_packed"]',
    })
    assertDatabaseHas('courier_ratings', { order_id: order.orderId, courier_id: order.courierId, thumbs: 'up', tags: '["efficient","careful"]' })
    assertDatabaseHas('order_items', { id: order.itemIds[0], rating: 1 })
    assertDatabaseHas('order_items', { id: order.itemIds[1], rating: -1 })
    expect(row<{ rated_at: string | null }>('SELECT rated_at FROM orders WHERE id = ?', order.orderId).rated_at).not.toBe(null)
    // The average is worked out again from the rows, as for any review.
    assertDatabaseHas('businesses', { id: order.businessId, rating_average: 5, rating_count: 1 })
  })

  test('stars and a few words are enough: the text is optional', async () => {
    const order = await delivered()
    const result = await rateOrder(order.token, buyer, { stars: 2, storeTags: ['cold'] }) as any

    expect(result.ok).toBe(true)
    assertDatabaseHas('business_reviews', { order_id: order.orderId, rating: 2, body: '', tags: '["cold"]' })
    assertDatabaseCount('courier_ratings', 0)
    assertDatabaseHas('businesses', { id: order.businessId, rating_average: 2, rating_count: 1 })
  })

  test('an order is rated once', async () => {
    const order = await delivered()

    expect((await rateOrder(order.token, buyer, { stars: 4, courier: { thumbs: 'up', tags: [] } }) as any).ok).toBe(true)
    expect(await rateOrder(order.token, buyer, { stars: 1, courier: { thumbs: 'down', tags: ['late'] } })).toMatchObject({ ok: false, status: 409 })

    assertDatabaseCount('business_reviews', 1)
    assertDatabaseCount('courier_ratings', 1)
    assertDatabaseHas('business_reviews', { order_id: order.orderId, rating: 4 })
    assertDatabaseHas('courier_ratings', { order_id: order.orderId, thumbs: 'up' })
    // And the page now shows what was said.
    expect((await orderRating(order.token, buyer) as any).data.rated).toMatchObject({ stars: 4, courier: { thumbs: 'up', tags: [] } })
  })

  test('two requests at once do not both rate', async () => {
    const order = await delivered()
    const results = await Promise.all([
      rateOrder(order.token, buyer, { stars: 5 }),
      rateOrder(order.token, buyer, { stars: 1 }),
    ])

    expect(results.filter(result => result.ok).length).toBe(1)
    assertDatabaseCount('business_reviews', 1)
  })
})

describe('what a rating refuses', () => {
  test('no stars, and nothing is written', async () => {
    const order = await delivered()

    for (const stars of [undefined, 0, 6, 'five']) {
      const result = await rateOrder(order.token, buyer, { stars, courier: { thumbs: 'up', tags: [] }, items: [{ id: order.itemIds[0], rating: 1 }] }) as any
      expect(result).toMatchObject({ ok: false, status: 422 })
    }
    assertDatabaseCount('business_reviews', 0)
    assertDatabaseCount('courier_ratings', 0)
    assertDatabaseHas('order_items', { id: order.itemIds[0], rating: null })
    assertDatabaseHas('orders', { id: order.orderId, rated_at: null })
  })

  test('a few stray characters as a review, and the order can still be rated properly afterwards', async () => {
    const order = await delivered()
    const short = await rateOrder(order.token, buyer, { stars: 5, body: 'ok', courier: { thumbs: 'up', tags: [] } }) as any

    expect(short).toMatchObject({ ok: false, status: 422 })
    expect(short.reason).toMatch(/twenty characters/)
    // Rolled back whole: the claim on the order went with the review.
    assertDatabaseHas('orders', { id: order.orderId, rated_at: null })
    assertDatabaseCount('courier_ratings', 0)

    expect((await rateOrder(order.token, buyer, { stars: 5, body: '' }) as any).ok).toBe(true)
  })

  test('words from the wrong list, words that do not exist, and dishes from another order', async () => {
    const other = await delivered({ business: { slug: 'other-shop', name: 'Other Shop' }, visitorToken: 'someoneelsesbrowser12345' })
    const order = await delivered()

    const result = await rateOrder(order.token, buyer, {
      stars: 5,
      // A complaint cannot be filed under five stars, nor a made-up word under anything.
      storeTags: ['cold', 'fresh', 'best_ever', '<b>fresh</b>'],
      courier: { thumbs: 'down', tags: ['efficient', 'late', 'rude'] },
      items: [{ id: other.itemIds[0], rating: -1 }, { id: order.itemIds[0], rating: 7 }, { id: order.itemIds[1], rating: 1 }],
    }) as any

    expect(result.ok).toBe(true)
    assertDatabaseHas('business_reviews', { order_id: order.orderId, tags: '["fresh"]' })
    assertDatabaseHas('courier_ratings', { order_id: order.orderId, thumbs: 'down', tags: '["late"]' })
    assertDatabaseHas('order_items', { id: other.itemIds[0], rating: null })
    assertDatabaseHas('order_items', { id: order.itemIds[0], rating: null })
    assertDatabaseHas('order_items', { id: order.itemIds[1], rating: 1 })
  })

  test('a thumb for a courier, on an order nobody carried', async () => {
    const order = await delivered({ carried: false })

    expect((await orderRating(order.token, buyer) as any).data.courier).toBe(null)
    expect((await rateOrder(order.token, buyer, { stars: 4, courier: { thumbs: 'down', tags: ['late'] } }) as any).ok).toBe(true)
    assertDatabaseCount('courier_ratings', 0)
  })
})

describe('a rating is the restaurant\'s review', () => {
  test('somebody who reviewed the place before has that review brought up to date, not a second one', async () => {
    const order = await delivered()
    const written = await submitReview({
      businessSlug: 'a-shop', visitorToken: BUYER, authorName: 'Buyer', rating: 3, title: 'Fine', body: 'It was fine the first time I went there.',
    })
    expect(written.ok).toBe(true)

    const result = await rateOrder(order.token, buyer, { stars: 5, storeTags: ['great_value'] }) as any

    expect(result.ok).toBe(true)
    assertDatabaseCount('business_reviews', 1)
    // The new stars and words, and the sentence written earlier is kept.
    assertDatabaseHas('business_reviews', { id: written.reviewId, order_id: order.orderId, rating: 5, title: 'Fine', body: 'It was fine the first time I went there.', tags: '["great_value"]' })
    assertDatabaseHas('businesses', { id: order.businessId, rating_average: 5, rating_count: 1 })
  })

  test('its words are shown under it on the place page, in the reader\'s language', async () => {
    const order = await delivered()
    await rateOrder(order.token, buyer, { stars: 5, storeTags: ['well_packed', 'fresh'] })

    const [review] = await reviewsFor(order.businessId, STRANGER) as any[]

    expect(review).toMatchObject({ rating: 5, verified: true, body: '', tagLabels: ['Fresh ingredients', 'Well packed'] })
  })
})

describe('where a buyer is sent to rate', () => {
  test('the tracking page and the order history offer it to the buyer until it is done, and never to anybody else', async () => {
    const order = await delivered()
    const path = `/rate?code=${order.token}`

    expect((await trackOrder(order.token, buyer))!.ratePath).toBe(path)
    expect((await trackOrder(order.token, stranger))!.ratePath).toBe(null)
    expect((await trackOrder(order.token))!.ratePath).toBe(null)
    // The public review path is unchanged: it is what the receipt's QR code holds.
    expect((await trackOrder(order.token))!.reviewPath).toBe('/places/a-shop#reviews')
    expect((await ordersForBuyer(BUYER, null))[0]).toMatchObject({ id: order.orderId, ratePath: path })
    expect(await pendingRatePath(order.businessId, buyer)).toBe(path)
    expect(await pendingRatePath(order.businessId, stranger)).toBe(null)

    await rateOrder(order.token, buyer, { stars: 5 })

    expect((await trackOrder(order.token, buyer))!.ratePath).toBe(null)
    expect((await ordersForBuyer(BUYER, null))[0]!.ratePath).toBe(null)
    expect(await pendingRatePath(order.businessId, buyer)).toBe(null)
  })

  test('an order still on its way is not offered', async () => {
    const order = await delivered({ status: 'PROCESSING' })

    expect((await trackOrder(order.token, buyer))!.ratePath).toBe(null)
    expect((await ordersForBuyer(BUYER, null))[0]!.ratePath).toBe(null)
    expect(await pendingRatePath(order.businessId, buyer)).toBe(null)
  })
})

describe('over HTTP', () => {
  const CSRF = 'test-csrf-token-0123456789abcdef'

  async function call(method: 'GET' | 'POST', path: string, visitor: string, body?: unknown): Promise<{ status: number, body: any }> {
    const response = await route.handleRequest(new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-csrf-token': CSRF, 'cookie': `X-CSRF-Token=${CSRF}`, 'x-visitor': visitor },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))

    return { status: Number(response.status), body: await response.json().catch(() => null) }
  }

  test('the buyer reads and rates, a stranger is refused, and a second rating conflicts', async () => {
    const order = await delivered()
    const path = `/orders/track/${order.token}/rating`

    expect((await call('GET', path, STRANGER)).status).toBe(403)
    expect((await call('POST', path, STRANGER, { stars: 5 })).status).toBe(403)

    const read = await call('GET', path, BUYER)
    expect(read.status).toBe(200)
    expect(read.body.data).toMatchObject({ business: { slug: 'a-shop' }, courier: { name: 'Pedro Pablo' }, rated: null })

    expect((await call('POST', path, BUYER, {})).status).toBe(422)

    const rated = await call('POST', path, BUYER, { stars: 4, storeTags: ['fresh'], courier: { thumbs: 'up', tags: ['friendly'] } })
    expect(rated.status).toBe(201)
    expect(rated.body.data.rated).toMatchObject({ stars: 4, storeTags: ['fresh'], courier: { thumbs: 'up', tags: ['friendly'] } })

    expect((await call('POST', path, BUYER, { stars: 1 })).status).toBe(409)
    expect((await call('GET', '/orders/track/deadbeefdeadbeefdeadbeef/rating', BUYER)).status).toBe(404)
  })

  test('the place page sends a buyer with an order to rate towards it', async () => {
    const order = await delivered()

    expect((await call('GET', '/businesses/a-shop/reviews', BUYER)).body.data.ratePath).toBe(`/rate?code=${order.token}`)
    expect((await call('GET', '/businesses/a-shop/reviews', STRANGER)).body.data.ratePath).toBe(null)
  })
})
