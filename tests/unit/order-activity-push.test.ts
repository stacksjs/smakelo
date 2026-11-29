import type { ActivitySender, OrderActivityUpdate } from '../../app/Actions/Order/activity-push'
import { beforeAll, describe, expect, test } from 'bun:test'
import { route } from '@stacksjs/router'
import { orderActivityUpdate, pushOrderActivity, registerActivityToken } from '../../app/Actions/Order/activity-push'
import { placeOrder } from '../../app/Actions/Order/place'
import { orderActivity, orderActivityId, trackingLink } from '../../resources/lib/order-activity-state'
import { orderProgress } from '../../resources/lib/order-progress'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/*
 * An order's Live Activity, kept current by the server.
 *
 * The phone leaves a token; the server tells that token where the order is
 * whenever it changes. What is covered here is everything short of Apple:
 * which tokens are kept, what each is told and in which language, and what
 * is forgotten when an order ends or a phone stops answering. The sender is
 * handed in, so these tests hand in one that writes down what it was given.
 */

const database = refreshDatabase()

beforeAll(async () => {
  await import('../../routes/api')
})

const CSRF = 'test-csrf-token-0123456789abcdef'
const phone = 'ab'.repeat(80)
const tablet = 'cd'.repeat(80)

async function post(path: string, body: unknown): Promise<{ status: number, body: any }> {
  const response = await route.handleRequest(new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': CSRF, 'cookie': `X-CSRF-Token=${CSRF}` },
    body: JSON.stringify(body),
  }))
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

/** A pickup order from a partner with one dish, and the code that tracks it. */
async function order(): Promise<{ orderId: number, code: string }> {
  const [marketId] = database.seed('markets', [{
    name: 'Los Angeles', slug: `los-angeles-${Math.random().toString(36).slice(2, 8)}`, city: 'Los Angeles', country_code: 'US',
    currency: 'usd', tax_mode: 'exclusive', default_tax_rate: 0, timezone: 'America/Los_Angeles', locale: 'en',
    center_latitude: 34.0195, center_longitude: -118.4912, is_active: 1,
  }])
  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_pickup: 1, offers_delivery: 0, offers_dine_in: 0,
    market_id: marketId, latitude: 34.0195, longitude: -118.4912,
  })])
  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
  const [productId] = database.seed('products', [factory.product({ name: 'A Dish', price: 1000, business_id: businessId, category_id: categoryId })])

  const placed = await placeOrder({ businessSlug: 'a-shop', fulfilment: 'pickup', lines: [{ productId, quantity: 1 }] }) as any
  expect(placed.ok).toBe(true)
  return { orderId: placed.orderId, code: placed.trackingToken }
}

function setStatus(orderId: number, status: string): void {
  database.connection().query('UPDATE orders SET status = ? WHERE id = ?').run(status, orderId)
}

/** A sender that delivers nothing and remembers everything. */
function recorder(gone: string[] = []) {
  const sent: Array<{ pushToken: string, update: OrderActivityUpdate }> = []
  const send: ActivitySender = async (token, update) => {
    sent.push({ token, update })
    return { gone: gone.includes(token) }
  }
  return { sent, send }
}

describe('leaving an activity token', () => {
  test('the tracking code says which order, and the token is kept with the language being read', async () => {
    const { orderId, code } = await order()

    expect(await post(`/orders/track/${code}/activity`, { pushToken: phone.toUpperCase(), locale: 'de-DE' })).toMatchObject({ status: 200, body: { data: { ok: true } } })

    assertDatabaseHas('order_activity_tokens', { order_id: orderId, token: phone, locale: 'de' })
  })

  test('sending the same token again keeps one row and takes the new language', async () => {
    const { orderId, code } = await order()

    await registerActivityToken(code, { pushToken: phone, locale: 'en' })
    await registerActivityToken(code, { pushToken: phone, locale: 'nl' })

    assertDatabaseCount('order_activity_tokens', 1)
    assertDatabaseHas('order_activity_tokens', { order_id: orderId, token: phone, locale: 'nl' })
  })

  test('a replaced token joins the old one, and only the newest few are kept', async () => {
    const { orderId, code } = await order()
    const tokens = ['1', '2', '3', '4', '5', '6'].map(digit => `${digit}a`.repeat(40))

    for (const token of tokens)
      expect(await registerActivityToken(code, { pushToken: token })).toEqual({ ok: true })

    const kept = database.connection().query<{ pushToken: string }, [number]>('SELECT token FROM order_activity_tokens WHERE order_id = ? ORDER BY id').all(orderId)
    expect(kept.map(row => row.token)).toEqual(tokens.slice(2))
  })

  test('what is not a token, or not an order, is refused and nothing is written', async () => {
    const { code } = await order()

    expect((await post(`/orders/track/${code}/activity`, { pushToken: 'not-a-token' })).status).toBe(422)
    expect((await post(`/orders/track/${code}/activity`, { pushToken: 'abc' })).status).toBe(422)
    expect((await post(`/orders/track/${code}/activity`, { pushToken: `${'a'.repeat(64)}b` })).status).toBe(422)
    expect((await post(`/orders/track/${code}/activity`, { pushToken: 'ab'.repeat(201) })).status).toBe(422)
    expect((await post(`/orders/track/${code}/activity`, {})).status).toBe(422)
    // The path's own `{token}` is the tracking code and must never be read as the push token.
    expect((await post(`/orders/track/${code}/activity`, { token: phone })).status).toBe(422)
    expect((await post('/orders/track/deadbeefdeadbeefdeadbeef/activity', { pushToken: phone })).status).toBe(404)
    expect((await post('/orders/track/nonsense/activity', { pushToken: phone })).status).toBe(404)
    assertDatabaseCount('order_activity_tokens', 0)
  })

  test('an unknown language falls back, so the lock screen is never left without words', async () => {
    const { orderId, code } = await order()

    await registerActivityToken(code, { pushToken: phone, locale: 'fr' })

    assertDatabaseHas('order_activity_tokens', { order_id: orderId, locale: 'en' })
  })

  test('an order that has ended keeps no tokens and takes no new ones', async () => {
    const { orderId, code } = await order()
    await registerActivityToken(code, { pushToken: phone })
    setStatus(orderId, 'DELIVERED')

    expect(await registerActivityToken(code, { pushToken: tablet })).toMatchObject({ ok: false, status: 409 })
    assertDatabaseCount('order_activity_tokens', 0)
  })
})

describe('telling the lock screen where the order is', () => {
  test('a status change is sent to every phone following the order, each in its own language', async () => {
    const { orderId, code } = await order()
    await registerActivityToken(code, { pushToken: phone, locale: 'en' })
    await registerActivityToken(code, { pushToken: tablet, locale: 'de' })
    setStatus(orderId, 'PROCESSING')
    const { sent, send } = recorder()

    expect(await pushOrderActivity(orderId, send)).toEqual({ sent: 2, removed: 0, ended: false })

    expect(sent.map(entry => entry.token)).toEqual([phone, tablet])
    const [english, german] = sent.map(entry => entry.update)
    expect(english).toMatchObject({ event: 'update', dismissAt: null })
    expect(english!.state).toMatchObject({
      status: 'Preparing your order…',
      steps: 4,
      step: 2,
      stepProgress: 0.5,
      staleStatus: 'Open Tipami for the latest',
      actions: [{ label: 'View order', deepLink: `tipami://track?code=${code}` }],
    })
    expect(english!.state.detail).toMatch(/^Ready \d/)
    expect(english!.state.trailingText).toMatch(/min$/)
    expect(english!.staleAt).toBeGreaterThan(english!.at)
    expect(german!.state).toMatchObject({ status: 'Deine Bestellung wird zubereitet…', staleStatus: 'Öffne Tipami für den aktuellen Stand', actions: [{ label: 'Bestellung ansehen' }] })
    expect(german!.state.detail).toMatch(/^Fertig \d/)
    // German clock, not an English one with German words around it.
    expect(german!.state.detail).not.toMatch(/AM|PM/)
  })

  test('the lock screen says what the page would: the same activity, built from the same reading', async () => {
    const { orderId, code } = await order()
    setStatus(orderId, 'PROCESSING')
    const now = Date.now()
    const tracked = {
      status: 'PROCESSING', orderType: 'PICKUP', timeZone: 'America/Los_Angeles',
      arrival: { earliest: new Date(now + 20 * 60_000).toISOString(), latest: new Date(now + 30 * 60_000).toISOString() },
      deliveryIssue: null, stop: null, business: { name: 'A Shop', slug: 'a-shop' }, delivery: null,
    }
    const say = (_key: string, english: string) => english
    const page = orderActivity(tracked, orderProgress(tracked, say, now, 'en'), code, say, now)!

    const update = orderActivityUpdate(tracked, code, 'en', now)!

    expect(page.activityId).toBe(orderActivityId(code))
    expect(update.state).toEqual({
      status: page.status!, detail: page.detail!, staleStatus: page.staleStatus!,
      steps: page.steps, step: page.step, stepProgress: 0.5, trailingText: page.trailingText!, actions: page.actions!,
    })
    expect(update.staleAt).toBe(page.staleAt!)
  })

  test('a delivery still on its way keeps the button that corrects the door, until the courier is there', () => {
    const now = Date.now()
    const delivery = {
      status: 'OUT_FOR_DELIVERY', orderType: 'DELIVERY', timeZone: 'America/Los_Angeles',
      arrival: { earliest: new Date(now + 5 * 60_000).toISOString(), latest: new Date(now + 15 * 60_000).toISOString() },
      deliveryIssue: null, stop: { type: 'dropoff', status: 'en_route' }, business: { name: 'A Shop', slug: 'a-shop' },
      delivery: { dropoffOption: 'door', instructions: '', phone: '', editable: false },
    }

    expect(orderActivityUpdate(delivery, 'c0de', 'en', now)!.state.actions).toEqual([
      { label: 'View order', deepLink: trackingLink('c0de') },
      { label: 'Instructions', deepLink: trackingLink('c0de', 'edit') },
    ])

    const atTheDoor = orderActivityUpdate({ ...delivery, stop: { type: 'dropoff', status: 'arrived' } }, 'c0de', 'en', now)!
    expect(atTheDoor.state.status).toBe('Your courier is here.')
    expect(atTheDoor.state.actions).toEqual([{ label: 'View order', deepLink: trackingLink('c0de') }])
  })

  test('around the corner the pushed state carries the accent and the courier\'s buttons, and nothing it lacks', () => {
    const now = Date.now()
    const near = {
      status: 'OUT_FOR_DELIVERY', orderType: 'DELIVERY', timeZone: 'America/Los_Angeles',
      arrival: { earliest: new Date(now + 2 * 60_000).toISOString(), latest: new Date(now + 9 * 60_000).toISOString() },
      deliveryIssue: null, stop: { type: 'dropoff', status: 'en_route', nearby: true }, business: { name: 'A Shop', slug: 'a-shop' },
      delivery: { dropoffOption: 'door', instructions: '', phone: '', editable: false },
      handoff: { courier: { name: 'Rosa M.', phone: '' }, deliveredAt: null },
      placedAt: new Date(now - 20 * 60_000).toISOString(), estimatedMinutes: 40,
    }

    expect(orderActivityUpdate(near, 'c0de', 'de', now)!.state).toEqual({
      status: 'Gleich da!',
      detail: 'Kommt jetzt an',
      detailAccent: 'Pünktlich',
      detailAccentTone: 'positive',
      staleStatus: 'Öffne Tipami für den aktuellen Stand',
      steps: 5,
      step: 4,
      stepProgress: 0.5,
      trailingText: 'Jetzt',
      actions: [
        { label: 'Anrufen', deepLink: trackingLink('c0de', 'call') },
        { label: 'Nachricht', deepLink: trackingLink('c0de', 'message') },
      ],
    })

    const delivered = orderActivityUpdate({ ...near, status: 'DELIVERED', rateable: true, handoff: { courier: null, deliveredAt: new Date(now - 5 * 60_000).toISOString() } }, 'c0de', 'en', now)!
    expect(delivered).toMatchObject({ event: 'end', dismissAt: now + 25 * 60_000 })
    expect(delivered.state.status).toMatch(/^Order delivered at \d{1,2}:\d\d [AP]M$/)
    expect(delivered.state).toMatchObject({ detail: 'Tap to rate A Shop', rating: { max: 5 }, trailingText: 'Delivered', step: 5 })
    expect(delivered.state).not.toHaveProperty('actions')
    expect(delivered.state).not.toHaveProperty('detailAccent')

    // Seen long after: the end still goes out, and Apple is told to clear it now.
    const stale = orderActivityUpdate({ ...near, status: 'DELIVERED', handoff: { courier: null, deliveredAt: new Date(now - 3 * 3_600_000).toISOString() } }, 'c0de', 'en', now)!
    expect(stale.dismissAt).toBe(now)
  })

  test('a delivered order ends the activity, full, and is forgotten', async () => {
    const { orderId, code } = await order()
    await registerActivityToken(code, { pushToken: phone, locale: 'nl' })
    setStatus(orderId, 'DELIVERED')
    const { sent, send } = recorder()
    const now = Date.now()

    expect(await pushOrderActivity(orderId, send, now)).toEqual({ sent: 1, removed: 1, ended: true })

    expect(sent[0]!.update).toEqual({
      event: 'end',
      // In the buyer's language, every segment, and stars asking to be tapped.
      state: { status: 'Afgehaald', detail: 'Tik om A Shop te beoordelen', steps: 4, step: 4, stepProgress: 1, trailingText: 'Afgehaald', rating: { max: 5 } },
      staleAt: null,
      // Half an hour, counted from now: this order records no moment of arrival.
      dismissAt: now + 30 * 60_000,
      at: now,
      urgent: true,
    })
    assertDatabaseCount('order_activity_tokens', 0)
    // Nothing left to tell: a later change to the same order sends nothing.
    expect(await pushOrderActivity(orderId, send)).toEqual({ sent: 0, removed: 0, ended: false })
    expect(sent.length).toBe(1)
  })

  test('a phone is not told the same thing twice, and only a new stage is urgent', async () => {
    const { orderId, code } = await order()
    await registerActivityToken(code, { pushToken: phone })
    setStatus(orderId, 'PROCESSING')
    const { sent, send } = recorder()
    const now = Date.now()

    // The first word to a phone is news.
    expect(await pushOrderActivity(orderId, send, now)).toMatchObject({ sent: 1 })
    expect(sent[0]!.update.urgent).toBe(true)

    // Nothing changed: a courier's position moved the order, not the lock screen.
    expect(await pushOrderActivity(orderId, send, now)).toMatchObject({ sent: 0 })
    expect(sent.length).toBe(1)

    // Ten minutes on the same stage: the minutes moved, which can wait for the phone to wake.
    expect(await pushOrderActivity(orderId, send, now + 10 * 60_000)).toMatchObject({ sent: 1 })
    expect(sent[1]!.update).toMatchObject({ event: 'update', urgent: false })
    expect(sent[1]!.update.state.status).toBe(sent[0]!.update.state.status)

    // The next stage is worth lighting the screen for.
    setStatus(orderId, 'SHIPPED')
    expect(await pushOrderActivity(orderId, send, now + 10 * 60_000)).toMatchObject({ sent: 1 })
    expect(sent[2]!.update).toMatchObject({ urgent: true, state: { status: 'Ready for pickup', step: 3 } })
  })

  test('a state that never left the building is owed again', async () => {
    const { orderId, code } = await order()
    await registerActivityToken(code, { pushToken: phone })
    setStatus(orderId, 'PROCESSING')
    const now = Date.now()
    let calls = 0
    const offline: ActivitySender = async () => {
      calls += 1
      return { gone: false, delivered: false }
    }

    await pushOrderActivity(orderId, offline, now)
    await pushOrderActivity(orderId, offline, now)

    // No credentials, or Apple away: the same state is tried again, and still as news.
    expect(calls).toBe(2)
    assertDatabaseHas('order_activity_tokens', { order_id: orderId, last_state: null })
  })

  test('a change queues one push for an order somebody follows, and none for one nobody does', async () => {
    const { queueActivityPush } = await import('../../app/Actions/Order/tracking-stream')
    const { orderId, code } = await order()
    const before = database.connection().query('SELECT COUNT(*) AS n FROM jobs').get() as { n: number }
    const now = Date.now()

    expect(await queueActivityPush(orderId, now)).toBe(false)
    await registerActivityToken(code, { pushToken: phone })
    expect(await queueActivityPush(orderId, now)).toBe(true)
    // A burst of changes while that one waits is covered by it.
    expect(await queueActivityPush(orderId, now + 500)).toBe(false)
    expect(await queueActivityPush(orderId, now + 2500)).toBe(true)

    const after = database.connection().query('SELECT COUNT(*) AS n FROM jobs').get() as { n: number }
    expect(after.n - before.n).toBe(2)
    const queued = database.connection().query('SELECT queue, payload FROM jobs ORDER BY id DESC LIMIT 1').get() as { queue: string, payload: string }
    expect(queued.queue).toBe('order-activity')
    expect(queued.payload).toContain('PushOrderActivity')
    expect(queued.payload).toContain(String(orderId))
  })

  test('a cancelled order ends it too, with no segment claimed', async () => {
    const { orderId, code } = await order()
    await registerActivityToken(code, { pushToken: phone })
    setStatus(orderId, 'CANCELLED')
    const { sent, send } = recorder()

    await pushOrderActivity(orderId, send)

    expect(sent[0]!.update).toMatchObject({ event: 'end', state: { status: 'Order cancelled', steps: 4, step: 0 } })
    assertDatabaseCount('order_activity_tokens', 0)
  })

  test('a phone Apple no longer knows is forgotten, and the others are still told', async () => {
    const { orderId, code } = await order()
    await registerActivityToken(code, { pushToken: phone })
    await registerActivityToken(code, { pushToken: tablet })
    const { sent, send } = recorder([phone])

    expect(await pushOrderActivity(orderId, send)).toEqual({ sent: 2, removed: 1, ended: false })

    expect(sent.length).toBe(2)
    assertDatabaseCount('order_activity_tokens', 1)
    assertDatabaseHas('order_activity_tokens', { order_id: orderId, token: tablet })
  })

  test('a sender that fails for one phone does not stop the next, or lose its token', async () => {
    const { orderId, code } = await order()
    await registerActivityToken(code, { pushToken: phone })
    await registerActivityToken(code, { pushToken: tablet })
    const reached: string[] = []

    const outcome = await pushOrderActivity(orderId, async (token) => {
      if (token === phone)
        throw new Error('network')
      reached.push(token)
      return { gone: false }
    })

    expect(outcome).toEqual({ sent: 1, removed: 0, ended: false })
    expect(reached).toEqual([tablet])
    assertDatabaseCount('order_activity_tokens', 2)
  })

  test('an order nobody follows sends nothing', async () => {
    const { orderId } = await order()
    const { sent, send } = recorder()

    expect(await pushOrderActivity(orderId, send)).toEqual({ sent: 0, removed: 0, ended: false })
    expect(sent).toEqual([])
  })
})
