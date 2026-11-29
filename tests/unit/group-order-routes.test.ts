import { beforeAll, describe, expect, test } from 'bun:test'
import { route } from '@stacksjs/router'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/**
 * Group orders over HTTP.
 *
 * The rules are tested where they live, in group-order.test.ts. This is the
 * part only real requests can show: that the routes exist, that who is asking
 * is taken from the `x-visitor` header and never from the body, and that
 * checking a group out is the ordinary `POST /orders` with the group named.
 */

const database = refreshDatabase({ auth: true })

beforeAll(async () => {
  await import('../../routes/api')
})

const CSRF = 'group-order-routes-csrf'
const HOST = { 'x-visitor': 'grouproutehost0000000001' }
const ANA = { 'x-visitor': 'grouprouteana00000000001' }

async function read(response: Response): Promise<{ status: number, body: any }> {
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function get(path: string, headers: Record<string, string> = {}) {
  return read(await route.handleRequest(new Request(`http://localhost${path}`, { headers })))
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return read(await route.handleRequest(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': CSRF, 'cookie': `X-CSRF-Token=${CSRF}`, ...headers },
    body: JSON.stringify(body ?? {}),
  })))
}

function shop() {
  const [marketId] = database.seed('markets', [factory.market({ slug: 'los-angeles', currency: 'usd', default_tax_rate: 0, is_active: 1 })])
  const [businessId] = database.seed('businesses', [factory.business({ slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_pickup: 1, market_id: marketId })])
  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
  const [dish, side] = database.seed('products', [
    factory.product({ name: 'A Dish', price: 1000, business_id: businessId, category_id: categoryId }),
    factory.product({ name: 'A Side', price: 400, business_id: businessId, category_id: categoryId }),
  ])
  return { dish: dish!, side: side! }
}

describe('a group order, request by request', () => {
  test('is started, filled by two browsers, read, locked and checked out by its host', async () => {
    const { dish, side } = shop()

    const started = await post('/groups', { businessSlug: 'a-shop', name: 'Chris' }, HOST)
    expect(started.status).toBe(201)
    const code = started.body.data.code as string
    expect(started.body.data).toMatchObject({ isHost: true, status: 'open' })

    expect((await post(`/groups/${code}/lines`, { name: 'Chris', lines: [{ productId: dish, quantity: 1 }] }, HOST)).status).toBe(200)
    const ana = await post(`/groups/${code}/lines`, { name: 'Ana', lines: [{ productId: side, quantity: 2 }] }, ANA)
    expect(ana.body.data).toMatchObject({ isHost: false, myName: 'Ana', lineCount: 2, subtotalCents: 1800 })

    // The slug is part of the question, and a private answer is not cached.
    expect((await get(`/groups/${code}?business=another-place`, ANA)).status).toBe(404)
    const seen = await route.handleRequest(new Request(`http://localhost/groups/${code}?business=a-shop`, { headers: ANA }))
    expect(seen.status).toBe(200)
    expect(seen.headers.get('cache-control')).toContain('no-store')

    // Who is asking comes from the header. A body claiming to be the host is just a body.
    expect((await post(`/groups/${code}/status`, { status: 'locked', visitorToken: HOST['x-visitor'] }, ANA)).status).toBe(403)
    expect((await post(`/groups/${code}/status`, { status: 'sideways' }, HOST)).status).toBe(422)
    expect((await post(`/groups/${code}/status`, { status: 'locked' }, HOST)).body.data.status).toBe('locked')
    expect((await post(`/groups/${code}/name`, { name: 'Ana M.' }, ANA)).status).toBe(409)

    const guestCheckout = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [], groupCode: code }, ANA)
    expect(guestCheckout).toMatchObject({ status: 422, body: { code: 'group_unavailable' } })

    const quote = await post('/orders/quote', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [], groupCode: code }, HOST)
    expect(quote.body.data.subtotalCents).toBe(1800)

    const placed = await post('/orders', { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId: side, quantity: 40 }], groupCode: code }, HOST)
    expect(placed.status).toBe(201)
    expect(placed.body.data.pricing.subtotalCents).toBe(1800)
    assertDatabaseCount('orders', 1)
    assertDatabaseHas('group_orders', { code, status: 'ordered' })

    expect((await get(`/groups/${code}?business=a-shop`, HOST)).body.data).toMatchObject({ status: 'ordered', trackingToken: placed.body.data.trackingToken })
    expect((await get(`/groups/${code}?business=a-shop`, ANA)).body.data.trackingToken).toBe(null)
  })

  test('a host takes a guest\'s line out, and a browser with no identity starts nothing', async () => {
    const { dish } = shop()
    const code = (await post('/groups', { businessSlug: 'a-shop', name: 'Chris' }, HOST)).body.data.code as string
    const ana = await post(`/groups/${code}/lines`, { name: 'Ana', lines: [{ productId: dish, quantity: 1 }] }, ANA)
    const lineId = ana.body.data.members[0].lines[0].id

    expect((await post(`/groups/${code}/lines/${lineId}/remove`, {}, HOST)).body.data.lineCount).toBe(0)
    expect((await post('/groups', { businessSlug: 'a-shop', name: 'Nobody' })).status).toBe(401)
    assertDatabaseCount('group_orders', 1)
  })
})
