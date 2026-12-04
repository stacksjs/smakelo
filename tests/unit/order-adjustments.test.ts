import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { route } from '@stacksjs/router'
import type { OrderRefundProvider } from '../../app/Actions/Order/refund'
import type { AdjustmentIntent, AdjustmentProvider } from '../../app/Actions/Payment/adjustment-charge'
import type { CheckoutProvider } from '../../app/Actions/Payment/checkout'
import { confirmAdjustment, listAdjustments, nativeAdjustmentGrant, payAdjustment, quoteAdjustment, requestAdjustment, settleAdjustment, settleAdjustmentEvent } from '../../app/Actions/Order/adjustments'
import { trackOrder } from '../../app/Actions/Order/api'
import { recordOrderCancellation } from '../../app/Actions/Order/cancel'
import { placeOrder, previewOrder } from '../../app/Actions/Order/place'
import { PRIORITY_FEE_CENTS } from '../../app/Actions/Order/pricing'
import { reconcileOrderCancellation } from '../../app/Actions/Order/refund'
import { preparePayment, settleOrderPaymentEvent } from '../../app/Actions/Payment/checkout'
import { orderConnectPayment } from '../../app/Actions/Payment/order-connect'
import { receiveOrderPaymentWebhook } from '../../app/Actions/Payment/order-webhook'
import { readNativePayment, signNativePayment } from '../../app/Actions/Payment/native-handoff'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/**
 * Changing an order after it was placed.
 *
 * The code under test moves money that has already been agreed, and in half of
 * these cases already paid. So nearly every test ends on the same three
 * questions, asked by `whole`: do the order's own figures still add up to its
 * total, does the ledger still account for every cent of that total, and does
 * the destination allocation, where there is one, still say the same. A change
 * that leaves any of the three disagreeing has charged somebody for something
 * nobody is owed, or the other way round.
 *
 * The rest are the refusals: who may change an order (its buyer, and nobody
 * holding only the tracking link), until when, and what happens to a charge
 * whose change can no longer be made.
 */

const database = refreshDatabase()

const buyer = { visitorToken: 'orderchangebuyer1234567', userId: null }
const stranger = { visitorToken: 'someotherbrowser1234567', userId: null }

interface Shop {
  marketId: number
  marketSlug: string
  businessId: number
  dishId: number
  sideId: number
  customerId: number
  nearId: number
  farId: number
  beyondId: number
}

function shop(options: { tax?: 'exclusive' | 'inclusive', connect?: boolean, merchantDelivery?: boolean } = {}): Shop {
  const inclusive = options.tax === 'inclusive'
  const marketSlug = `market-${Math.random().toString(36).slice(2, 8)}`
  const [marketId] = database.seed('markets', [{
    name: 'A Market', slug: marketSlug, city: 'A City', country_code: inclusive ? 'DE' : 'US', currency: inclusive ? 'eur' : 'usd',
    tax_mode: inclusive ? 'inclusive' : 'exclusive', default_tax_rate: inclusive ? 19 : 9.5,
    timezone: 'America/Los_Angeles', locale: 'en', center_latitude: 34.0195, center_longitude: -118.4912, is_active: 1,
  }])
  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_pickup: 1, offers_delivery: 1, offers_dine_in: 0,
    self_delivery: options.merchantDelivery ? 1 : 0,
    market_id: marketId, latitude: 34.0195, longitude: -118.4912, delivery_radius_meters: 8000, prep_time_minutes: 20,
  })])
  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
  const [dishId, sideId] = database.seed('products', [
    factory.product({ name: 'A Dish', price: 1000, business_id: businessId, category_id: categoryId }),
    factory.product({ name: 'A Side', price: 400, business_id: businessId, category_id: categoryId }),
  ])
  const [customerId] = database.seed('customers', [{
    name: 'Buyer', email: `visitor-${buyer.visitorToken}@demo.tipami.invalid`, avatar: '',
  }])
  const address = (line: string, latitude: number) => ({
    customer_id: customerId, line, city: 'Santa Monica', postal_code: '90401', latitude, longitude: -118.4912, verified_market: marketSlug,
  })
  const [nearId, farId, beyondId] = database.seed('addresses', [
    address('10 Near Avenue', 34.0245), address('20 Far Avenue', 34.0595), address('30 Beyond Avenue', 34.1395),
  ])
  const [associationId] = options.connect
    ? database.seed('business_connect_accounts', [{
      uuid: crypto.randomUUID(), business_id: businessId, country: inclusive ? 'DE' : 'US', stripe_account_id: 'acct_changes',
    }])
    : []

  return { marketId: marketId!, marketSlug, businessId: businessId!, dishId: dishId!, sideId: sideId!, customerId: customerId!, nearId: nearId!, farId: farId!, beyondId: beyondId!, associationId }
}

async function place(fixture: Shop, overrides: Record<string, unknown> = {}) {
  const placed = await placeOrder({
    ...buyer, businessSlug: 'a-shop', fulfilment: 'delivery', deliveryAddressId: fixture.nearId, tipCents: 300,
    lines: [{ productId: fixture.dishId, quantity: 2 }], ...overrides,
  } as never, undefined, fixture.associationId
    ? async (businessId, associationId, stripeAccountId) => businessId === fixture.businessId
      && associationId === fixture.associationId && stripeAccountId === 'acct_changes'
    : undefined)
  if (!placed.ok)
    throw new Error(placed.reason)
  return placed
}

function orderRow(orderId: number): Record<string, any> {
  return database.connection().query('SELECT * FROM orders WHERE id = ?').get(orderId) as Record<string, any>
}

function ledger(orderId: number): Array<{ party_type: string, party_id: number, kind: string, amount_cents: number, description_key: string }> {
  return database.connection()
    .query('SELECT party_type, party_id, kind, amount_cents, description_key FROM ledger_entries WHERE order_id = ? ORDER BY id')
    .all(orderId) as never
}

/** The three agreements: the order with itself, the ledger with the order, the allocation with both. */
async function whole(orderId: number): Promise<Record<string, any>> {
  const order = orderRow(orderId)
  const { tax_mode: taxMode } = database.connection()
    .query('SELECT markets.tax_mode FROM markets JOIN businesses ON businesses.market_id = markets.id WHERE businesses.id = ?')
    .get(order.business_id) as { tax_mode: string }
  const rows = ledger(orderId)

  expect(order.subtotal_cents - order.discount_amount + order.delivery_fee + order.service_fee_cents
    + (taxMode === 'inclusive' ? 0 : order.tax_amount) + order.tip_amount + order.store_tip_cents).toBe(order.total_amount)
  expect(rows.reduce((sum, row) => sum + row.amount_cents, 0)).toBe(order.total_amount)
  const deliveryParty = order.merchant_delivery === 1 ? 'business' : 'courier'
  const deliveryRows = rows.filter(row => row.kind === 'delivery_fee' || row.kind === 'tip')
  expect(deliveryRows.reduce((sum, row) => sum + row.amount_cents, 0)).toBe(order.delivery_fee + order.tip_amount)
  expect(deliveryRows.every(row => row.party_type === deliveryParty)).toBe(true)

  const plan = await orderConnectPayment(orderId)
  if (plan && !plan.stripe_charge_id) {
    expect(plan.total_cents).toBe(order.total_amount)
    expect(plan.merchant_cents + plan.platform_cents + plan.courier_cents + plan.tax_cents).toBe(order.total_amount)
    expect(plan.courier_cents).toBe(deliveryParty === 'courier' ? order.delivery_fee + order.tip_amount : 0)
    expect(plan.merchant_cents).toBe(rows.filter(row => row.party_type === 'business').reduce((sum, row) => sum + row.amount_cents, 0))
  }
  return order
}

/** The order's own payment, as the checkout would have recorded it. */
function payment(orderId: number, status: 'pending' | 'succeeded' | 'processing'): string {
  const order = orderRow(orderId)
  const transactionId = `pi_order${orderId}`
  database.seed('payments', [{
    uuid: crypto.randomUUID(), order_id: orderId, customer_id: order.customer_id, amount: order.total_amount, currency: order.currency,
    method: 'creditCard', status, payment_provider: 'stripe', transaction_id: transactionId, reference_number: '',
  }])
  return transactionId
}

function provider() {
  const intents = new Map<string, AdjustmentIntent>()
  const calls = { charge: 0, amend: [] as Array<[string, number, number | undefined]>, refund: [] as Array<[string, number, string]> }
  const state = { failAmend: false, failRefund: false }
  const fake: AdjustmentProvider = {
    publishableKey: 'pk_test_changes',
    charge: async (adjustment) => {
      calls.charge += 1
      const id = `pi_change${adjustment.uuid.replace(/-/g, '').slice(0, 12)}`
      if (!intents.has(id)) {
        intents.set(id, {
          id, livemode: false, amount: adjustment.amountCents, amount_received: 0, currency: adjustment.currency.toLowerCase(),
          metadata: { orderId: String(adjustment.orderId), orderUuid: adjustment.orderUuid, orderAdjustment: adjustment.uuid },
          status: 'requires_payment_method', client_secret: `${id}_secret`,
        })
      }
      return { ...intents.get(id)! }
    },
    retrieve: async id => ({ ...intents.get(id)! }),
    amend: async (id, amount, fee) => {
      calls.amend.push([id, amount, fee])
      if (state.failAmend)
        throw new Error('This PaymentIntent has already succeeded.')
      const intent = intents.get(id)!
      intent.amount = amount
      if (fee !== undefined)
        intent.application_fee_amount = fee
      return { ...intent }
    },
    refund: async (id, amount, uuid) => {
      calls.refund.push([id, amount, uuid])
      if (state.failRefund)
        throw new Error('The refund could not be created.')
      return { id: `re_${calls.refund.length}`, amount, currency: 'usd', status: 'succeeded' }
    },
  }
  const pay = (id: string) => {
    const intent = intents.get(id)!
    intent.status = 'succeeded'
    intent.amount_received = intent.amount
  }
  return { fake, load: async () => fake, intents, calls, state, pay }
}

function adjustments(orderId: number): Array<Record<string, any>> {
  return database.connection().query('SELECT * FROM order_adjustments WHERE order_id = ? ORDER BY id').all(orderId) as never
}

const originalStripe = config.payment.stripe
beforeEach(() => {
  config.payment.stripe = { ...originalStripe, secretKey: 'sk_test_changes', publishableKey: 'pk_test_changes' }
})
afterEach(() => {
  config.payment.stripe = originalStripe
  delete process.env.TIPAMI_STRIPE_CONNECT_ENABLED
  delete process.env.STRIPE_ORDER_WEBHOOK_SECRET
})

function connect() {
  process.env.TIPAMI_STRIPE_CONNECT_ENABLED = 'true'
  process.env.STRIPE_ORDER_WEBHOOK_SECRET = 'whsec_testorderchangesfixture'
}

describe('an order nobody has paid for yet is simply changed', () => {
  for (const tax of ['exclusive', 'inclusive'] as const) {
    test(`a larger tip, where tax is ${tax}: the courier's, untaxed, and every cent accounted for`, async () => {
      const fixture = shop({ tax })
      const placed = await place(fixture)
      const before = await whole(placed.orderId)

      const quoted = await quoteAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 250 }) as any
      expect(quoted.quote).toMatchObject({ kind: 'tip', amountCents: 250, needsPayment: false })
      assertDatabaseCount('order_adjustments', 0)

      const result = await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 250 }, provider().load) as any
      expect(result).toMatchObject({ ok: true, adjustment: { kind: 'tip', amountCents: 250, status: 'applied', needsPayment: false } })

      const after = await whole(placed.orderId)
      expect(after.tip_amount).toBe(550)
      expect(after.total_amount).toBe(before.total_amount + 250)
      expect(after.tax_amount).toBe(before.tax_amount)
      expect(ledger(placed.orderId).filter(row => row.kind === 'tip').map(row => [row.party_type, row.party_id, row.amount_cents]))
        .toEqual([['courier', 0, 300], ['courier', 0, 250]])
      expect(adjustments(placed.orderId)).toMatchObject([{ kind: 'tip', amount_cents: 250, status: 'applied', payment_reference: '' }])
    })

    test(`priority, where tax is ${tax}: the fee is the courier's and the tax follows pricing`, async () => {
      const fixture = shop({ tax })
      const placed = await place(fixture)
      const before = await whole(placed.orderId)

      const result = await requestAdjustment(placed.trackingToken, buyer, { kind: 'priority' }, provider().load) as any
      const after = await whole(placed.orderId)

      expect(result.quote.arrival.latest > result.quote.arrival.earliest).toBe(true)
      expect(after).toMatchObject({ delivery_speed: 'priority', priority_fee_cents: PRIORITY_FEE_CENTS, delivery_fee: before.delivery_fee + PRIORITY_FEE_CENTS })
      expect(after.estimated_delivery_time).toBe('28')
      expect(result.adjustment.amountCents).toBe(after.total_amount - before.total_amount)
      // Taxed as pricing taxes a delivery fee: added on top here, carved out of the price there.
      expect(after.total_amount - before.total_amount).toBe(tax === 'inclusive' ? PRIORITY_FEE_CENTS : PRIORITY_FEE_CENTS + (after.tax_amount - before.tax_amount))
      expect(after.tax_amount).toBeGreaterThan(before.tax_amount)
    })
  }

  test('something added is priced from the menu, joins the order, and moves everything derived from the food', async () => {
    const fixture = shop()
    const [couponId] = database.seed('coupons', [{
      uuid: crypto.randomUUID(), business_id: fixture.businessId, code: 'ASHOP10', status: 'Active', is_active: 1,
      discount_type: 'percentage', discount_value: 10, usage_count: 0,
    }])
    const placed = await place(fixture, { promoCode: 'ASHOP10' })
    const before = await whole(placed.orderId)
    expect(before).toMatchObject({ subtotal_cents: 2000, discount_amount: 200, coupon_id: couponId })

    const result = await requestAdjustment(placed.trackingToken, buyer, {
      // A request that names its own price is told what the menu says.
      kind: 'items', lines: [{ productId: fixture.sideId, quantity: 2, priceCents: 1, notes: 'no salt' }],
    }, provider().load) as any
    const after = await whole(placed.orderId)

    expect(result.ok).toBe(true)
    expect(after).toMatchObject({ subtotal_cents: 2800, discount_amount: 280, service_fee_cents: 252 })
    expect(result.adjustment.amountCents).toBe(after.total_amount - before.total_amount)
    expect(database.connection().query('SELECT product_name, quantity, price, special_instructions FROM order_items WHERE order_id = ? ORDER BY id').all(placed.orderId))
      .toEqual([
        { product_name: 'A Dish', quantity: 2, price: 1000, special_instructions: '' },
        { product_name: 'A Side', quantity: 2, price: 400, special_instructions: 'no salt' },
      ])
    // The code was counted when the order was placed, and adding to the order is not using it again.
    assertDatabaseHas('coupons', { id: couponId, usage_count: 1 })
    expect(ledger(placed.orderId).filter(row => row.description_key === 'food_and_drink').map(row => row.amount_cents)).toEqual([1800, 720])
  })

  test('adding food keeps the recorded stamp reward while repricing a stacked percentage promo', async () => {
    const fixture = shop()
    await db.updateTable('businesses').set({ loyalty_target_stamps: 3, loyalty_reward_cents: 600 })
      .where('id', '=', fixture.businessId).execute()
    const [cardId] = database.seed('loyalty_cards', [{ uuid: crypto.randomUUID(), business_id: fixture.businessId, customer_id: fixture.customerId, stamps: 3 }])
    const [couponId] = database.seed('coupons', [{
      uuid: crypto.randomUUID(), business_id: fixture.businessId, code: 'ASHOP10', status: 'Active', is_active: 1,
      discount_type: 'percentage', discount_value: 10, usage_count: 0,
    }])
    const request = {
      ...buyer, businessSlug: 'a-shop', fulfilment: 'delivery' as const, deliveryAddressId: fixture.nearId, tipCents: 300,
      lines: [{ productId: fixture.dishId, quantity: 2 }], promoCode: 'ASHOP10', useLoyaltyReward: true,
    }
    const quote = await previewOrder(request)
    expect(quote).toMatchObject({ ok: true, pricing: { discountCents: 800, loyaltyRewardAppliedCents: 600 } })
    if (!quote.ok)
      throw new Error('The reward and promo can be combined')
    const placed = await place(fixture, { ...request, placementKey: crypto.randomUUID(), expectedTotalCents: quote.pricing.totalCents })
    const changed = await requestAdjustment(placed.trackingToken, buyer, { kind: 'items', lines: [{ productId: fixture.sideId, quantity: 2 }] }, provider().load)
    expect(changed).toMatchObject({ ok: true })
    expect(await whole(placed.orderId)).toMatchObject({ subtotal_cents: 2800, discount_amount: 880, coupon_id: couponId })
    assertDatabaseHas('order_loyalty_redemptions', { order_id: placed.orderId, discount_cents: 600, stamps_spent: 3 })
    assertDatabaseHas('loyalty_cards', { id: cardId, stamps: 0, lifetime_redemptions: 1 })
    assertDatabaseHas('coupons', { id: couponId, usage_count: 1 })
  })

  test('what cannot be ordered cannot be added', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const [otherId] = database.seed('businesses', [factory.business({ slug: 'other-shop', name: 'Other Shop', is_partner: 1 })])
    const [foreignId] = database.seed('products', [factory.product({ name: 'Elsewhere', price: 100, business_id: otherId })])
    database.connection().query('UPDATE products SET is_available = 0 WHERE id = ?').run(fixture.sideId)

    for (const lines of [[{ productId: foreignId, quantity: 1 }], [{ productId: fixture.sideId, quantity: 1 }], [{ productId: 999_999, quantity: 1 }], []]) {
      const result = await requestAdjustment(placed.trackingToken, buyer, { kind: 'items', lines }, provider().load)
      expect(result).toMatchObject({ ok: false, status: 422 })
    }
    assertDatabaseCount('order_adjustments', 0)
    expect((await whole(placed.orderId)).subtotal_cents).toBe(2000)
  })

  test('another address is a confirmed one, in range, and the fee follows the distance both ways', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const before = await whole(placed.orderId)

    const further = await requestAdjustment(placed.trackingToken, buyer, { kind: 'address', deliveryAddressId: fixture.farId }, provider().load) as any
    const far = await whole(placed.orderId)
    expect(further.adjustment.amountCents).toBeGreaterThan(0)
    expect(far).toMatchObject({ delivery_address: '20 Far Avenue, Santa Monica, 90401', delivery_latitude: 34.0595 })
    expect(far.delivery_fee).toBeGreaterThan(before.delivery_fee)
    expect(far.total_amount - before.total_amount).toBe(further.adjustment.amountCents)

    const back = await requestAdjustment(placed.trackingToken, buyer, { kind: 'address', deliveryAddressId: fixture.nearId }, provider().load) as any
    const near = await whole(placed.orderId)
    // Cheaper, and nobody has paid: the total simply goes back down.
    expect(back.quote.amountCents).toBe(before.total_amount - far.total_amount)
    expect(near.total_amount).toBe(before.total_amount)
    expect(near.delivery_fee).toBe(before.delivery_fee)

    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'address', deliveryAddressId: fixture.beyondId }, provider().load))
      .toMatchObject({ ok: false, status: 422 })
    // A point the request invents is not an address anybody confirmed.
    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'address', address: { line: 'x', city: 'y', postalCode: '1', latitude: 34.02, longitude: -118.49 } }, provider().load))
      .toMatchObject({ ok: false, status: 422 })
    expect((await whole(placed.orderId)).delivery_address).toBe('10 Near Avenue, Santa Monica, 90401')
  })

  test('a courier who has already accepted is who the larger tip is owed to', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    database.connection().query("UPDATE ledger_entries SET party_id = 7 WHERE order_id = ? AND party_type = 'courier'").run(placed.orderId)

    await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 100 }, provider().load)

    expect(ledger(placed.orderId).filter(row => row.kind === 'tip').map(row => [row.party_id, row.amount_cents])).toEqual([[7, 300], [7, 100]])
    await whole(placed.orderId)
  })
})

describe('an unpaid order whose payment is already being set up', () => {
  test('sets up the new amount when the order changes while Stripe is creating the first intent', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const initialTotal = (await whole(placed.orderId)).total_amount
    const changes = provider()
    const checkout: CheckoutProvider = {
      publishableKey: 'pk_test_changes',
      create: async (order) => {
        if (order.total_amount === initialTotal) {
          expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 200 }, changes.load))
            .toMatchObject({ ok: true })
        }
        return {
          id: order.total_amount === initialTotal ? 'pi_stale' : 'pi_updated',
          livemode: false, amount: order.total_amount, amount_received: 0, currency: 'usd',
          metadata: { orderId: String(order.id), orderUuid: order.uuid },
          status: 'requires_payment_method', client_secret: `checkout-${order.total_amount}`,
        }
      },
      retrieve: async () => { throw new Error('Stale intent should never be attached to checkout') },
    }
    const load = async () => checkout

    expect(await preparePayment(placed.orderId, buyer, load)).toMatchObject({ configured: false })
    assertDatabaseCount('payments', 0)
    expect(await preparePayment(placed.orderId, buyer, load))
      .toMatchObject({ configured: true, amountCents: initialTotal + 200 })
    assertDatabaseHas('payments', { order_id: placed.orderId, transaction_id: 'pi_updated', amount: initialTotal + 200 })
  })

  test('has the payment moved to the new total before anything is written, and the checkout still recognises it', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const before = await whole(placed.orderId)
    const intentId = payment(placed.orderId, 'pending')
    const changes = provider()
    changes.intents.set(intentId, {
      id: intentId, livemode: false, amount: before.total_amount, amount_received: 0, currency: 'usd',
      metadata: { orderId: String(placed.orderId), orderUuid: before.uuid }, status: 'requires_payment_method', client_secret: 'order-secret',
    })

    const result = await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 200 }, changes.load) as any
    const after = await whole(placed.orderId)

    expect(result).toMatchObject({ ok: true, adjustment: { status: 'applied' } })
    expect(changes.calls.amend).toEqual([[intentId, before.total_amount + 200, undefined]])
    assertDatabaseHas('payments', { order_id: placed.orderId, transaction_id: intentId, amount: after.total_amount, status: 'pending' })

    const checkout: CheckoutProvider = {
      publishableKey: 'pk_test_changes',
      create: async () => { throw new Error('a second intent must not be created') },
      retrieve: async id => ({ ...changes.intents.get(id)! }),
    }
    expect(await preparePayment(placed.orderId, buyer as never, async () => checkout))
      .toMatchObject({ configured: true, clientSecret: 'order-secret', amountCents: after.total_amount })
  })

  test('is left exactly as it was when the provider will not move the payment', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const before = await whole(placed.orderId)
    const intentId = payment(placed.orderId, 'pending')
    const changes = provider()
    changes.intents.set(intentId, {
      id: intentId, livemode: false, amount: before.total_amount, amount_received: 0, currency: 'usd',
      metadata: { orderId: String(placed.orderId), orderUuid: before.uuid }, status: 'requires_payment_method', client_secret: 'order-secret',
    })
    changes.state.failAmend = true

    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 200 }, changes.load)).toMatchObject({ ok: false, status: 409 })
    expect((await whole(placed.orderId)).total_amount).toBe(before.total_amount)
    assertDatabaseCount('order_adjustments', 0)
    assertDatabaseHas('payments', { order_id: placed.orderId, amount: before.total_amount })

    // A payment that went through meanwhile comes back as something other than unpaid: put back, and refused.
    changes.state.failAmend = false
    changes.intents.get(intentId)!.status = 'processing'
    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 200 }, changes.load)).toMatchObject({ ok: false, status: 409 })
    expect(changes.intents.get(intentId)!.amount).toBe(before.total_amount)
    expect((await whole(placed.orderId)).total_amount).toBe(before.total_amount)
  })

  test('with a destination allocation moves the allocation and the platform\'s part of the charge with it', async () => {
    connect()
    const fixture = shop({ connect: true })
    const placed = await place(fixture)
    const before = await whole(placed.orderId)
    const plan = (await orderConnectPayment(placed.orderId))!
    const intentId = payment(placed.orderId, 'pending')
    const changes = provider()
    changes.intents.set(intentId, {
      id: intentId, livemode: false, amount: before.total_amount, amount_received: 0, currency: 'usd',
      metadata: { orderId: String(placed.orderId), orderUuid: before.uuid, tipamiConnectOrder: plan.uuid! },
      transfer_data: { destination: 'acct_changes', amount: null } as never,
      application_fee_amount: plan.platform_cents + plan.courier_cents + plan.tax_cents,
      status: 'requires_payment_method', client_secret: 'order-secret',
    })

    await requestAdjustment(placed.trackingToken, buyer, { kind: 'items', lines: [{ productId: fixture.sideId, quantity: 1 }] }, changes.load)
    const after = await whole(placed.orderId)
    const moved = (await orderConnectPayment(placed.orderId))!

    expect(moved).toMatchObject({
      merchant_cents: plan.merchant_cents + 400,
      cash_cents: after.total_amount,
      wallet_credit_cents: 0,
    })
    expect(changes.calls.amend).toEqual([[intentId, after.total_amount, moved.platform_cents + moved.courier_cents + moved.tax_cents]])

    const checkout: CheckoutProvider = {
      publishableKey: 'pk_test_changes',
      create: async () => { throw new Error('a second intent must not be created') },
      retrieve: async id => ({ ...changes.intents.get(id)! }),
      destinationReady: async () => true,
    }
    expect(await preparePayment(placed.orderId, buyer as never, async () => checkout)).toMatchObject({ configured: true, amountCents: after.total_amount })
  })

  test('that was never started gets a payment for the new total under a key of its own', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 200 }, provider().load)
    const after = await whole(placed.orderId)

    const created: Array<{ total: number, revision: number | undefined }> = []
    const checkout: CheckoutProvider = {
      publishableKey: 'pk_test_changes',
      create: async (order) => {
        created.push({ total: order.total_amount, revision: order.revision })
        return {
          id: 'pi_fresh', livemode: false, amount: order.total_amount, amount_received: 0, currency: 'usd',
          metadata: { orderId: String(order.id), orderUuid: order.uuid }, status: 'requires_payment_method', client_secret: 'fresh-secret',
        }
      },
      retrieve: async () => { throw new Error('nothing to retrieve yet') },
    }

    expect(await preparePayment(placed.orderId, buyer as never, async () => checkout)).toMatchObject({ configured: true, amountCents: after.total_amount })
    expect(created).toEqual([{ total: after.total_amount, revision: 1 }])
  })
})

describe('an order that has been paid is charged the difference before anything changes', () => {
  test('a tip: pending, paid, checked with the provider, then applied once however often that is said', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const before = await whole(placed.orderId)
    payment(placed.orderId, 'succeeded')
    const changes = provider()

    const requested = await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 500 }, changes.load) as any
    expect(requested).toMatchObject({ ok: true, adjustment: { status: 'pending', amountCents: 500, needsPayment: true }, quote: { needsPayment: true } })
    expect((await whole(placed.orderId)).total_amount).toBe(before.total_amount)
    const id = requested.adjustment.id

    const setup = await payAdjustment(placed.trackingToken, buyer, id, changes.load)
    expect(setup).toMatchObject({ configured: true, publishableKey: 'pk_test_changes', amountCents: 500, currency: 'usd' })
    const [intentId] = [...changes.intents.keys()]
    expect(adjustments(placed.orderId)).toMatchObject([{ status: 'pending', payment_reference: intentId }])
    // Asked for again, it is the same charge.
    expect((await payAdjustment(placed.trackingToken, buyer, id, changes.load))?.clientSecret).toBe(setup!.clientSecret)
    expect(changes.calls.charge).toBe(1)

    // The page says it paid. The provider says it has not.
    expect(await confirmAdjustment(placed.trackingToken, buyer, id, changes.load)).toMatchObject({ ok: false, status: 422 })
    expect((await whole(placed.orderId)).tip_amount).toBe(300)

    changes.pay(intentId!)
    expect(await Promise.all([
      confirmAdjustment(placed.trackingToken, buyer, id, changes.load),
      settleAdjustmentEvent(intentId!, changes.intents.get(intentId!)!.metadata, changes.load),
    ])).toEqual([{ ok: true }, true])
    expect(await settleAdjustment(id, changes.load)).toEqual({ ok: true })
    expect(await payAdjustment(placed.trackingToken, buyer, id, changes.load)).toMatchObject({ configured: false, paid: true })

    const after = await whole(placed.orderId)
    expect(after).toMatchObject({ tip_amount: 800, total_amount: before.total_amount + 500 })
    expect((await trackOrder(placed.trackingToken, buyer))!.pendingChanges).toEqual([])
    expect(ledger(placed.orderId).filter(row => row.kind === 'tip').map(row => row.amount_cents)).toEqual([300, 500])
    expect(adjustments(placed.orderId)).toMatchObject([{ status: 'applied', amount_cents: 500, payment_reference: intentId }])
    expect(changes.calls.refund).toEqual([])
  })

  test('the app pays for a change through a link signed for that change alone, for its buyer only', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    payment(placed.orderId, 'succeeded')
    const changes = provider()
    const requested = await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 500 }, changes.load) as any
    const id = requested.adjustment.id

    expect(await nativeAdjustmentGrant(placed.trackingToken, stranger, id)).toBe(null)
    expect(await nativeAdjustmentGrant(placed.trackingToken, buyer, 'not-a-change')).toBe(null)
    const issued = await nativeAdjustmentGrant(placed.trackingToken, buyer, id)
    expect(issued).toMatchObject({ state: 'payment', grant: { orderId: placed.orderId, trackingToken: placed.trackingToken, changeId: id } })

    // The link survives being signed and read back, change and all.
    const grant = readNativePayment(signNativePayment((issued as any).grant))!
    expect(grant).toMatchObject({ orderId: placed.orderId, changeId: id, trackingToken: placed.trackingToken })
    const setup = await payAdjustment(placed.trackingToken, grant, id, changes.load)
    expect(setup).toMatchObject({ configured: true, amountCents: 500 })
    // A link for some other order pays for nothing here.
    expect(await payAdjustment(placed.trackingToken, { ...grant, orderId: grant.orderId + 1 }, id, changes.load)).toBe(null)

    changes.pay([...changes.intents.keys()][0]!)
    expect(await confirmAdjustment(placed.trackingToken, grant, id, changes.load)).toEqual({ ok: true })
    expect((await whole(placed.orderId)).tip_amount).toBe(800)
    expect(await nativeAdjustmentGrant(placed.trackingToken, buyer, id)).toEqual({ state: 'complete' })
  })

  test('the order\'s own payment is still the payment for what it paid for', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const before = await whole(placed.orderId)
    const orderIntent = payment(placed.orderId, 'succeeded')
    const changes = provider()
    const requested = await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 500 }, changes.load) as any
    await payAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)
    const [changeIntent] = [...changes.intents.keys()]
    changes.pay(changeIntent!)
    await confirmAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)

    const checkout: CheckoutProvider = {
      publishableKey: 'pk_test_changes',
      create: async () => { throw new Error('a paid order needs no new intent') },
      retrieve: async () => ({
        id: orderIntent, livemode: false, amount: before.total_amount, amount_received: before.total_amount, currency: 'usd',
        metadata: { orderId: String(placed.orderId), orderUuid: before.uuid }, status: 'succeeded', client_secret: 'order-secret',
      }),
    }
    // Paid, for its own amount, and not "does not match this order" because the order grew.
    expect(await preparePayment(placed.orderId, buyer as never, async () => checkout)).toMatchObject({ paid: true, amountCents: before.total_amount })

    // An event about the change's charge is none of the order payment's business, and the other way round.
    expect(await settleOrderPaymentEvent(changeIntent!, changes.intents.get(changeIntent!)!.metadata as never, async () => checkout)).toBe(true)
    expect(await settleAdjustmentEvent(orderIntent, { orderId: String(placed.orderId), orderUuid: before.uuid }, changes.load)).toBe(true)
    expect((await whole(placed.orderId)).tip_amount).toBe(800)
  })

  test('priority and something added, each for exactly what pricing says they add', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const before = await whole(placed.orderId)
    payment(placed.orderId, 'succeeded')
    const changes = provider()

    for (const body of [{ kind: 'priority' }, { kind: 'items', lines: [{ productId: fixture.sideId, quantity: 1 }] }]) {
      const requested = await requestAdjustment(placed.trackingToken, buyer, body, changes.load) as any
      expect(requested.adjustment.status).toBe('pending')
      await payAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)
      const intentId = [...changes.intents.keys()].at(-1)!
      expect(changes.intents.get(intentId)!.amount).toBe(requested.quote.amountCents)
      changes.pay(intentId)
      expect(await confirmAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)).toEqual({ ok: true })
    }

    const after = await whole(placed.orderId)
    expect(after).toMatchObject({ delivery_speed: 'priority', subtotal_cents: 2400 })
    expect(after.total_amount - before.total_amount).toBe(adjustments(placed.orderId).reduce((sum, row) => sum + row.amount_cents, 0))
  })

  test('a cheaper address is refused, since part of a payment is not given back by an edit', async () => {
    const fixture = shop()
    const placed = await place(fixture, { deliveryAddressId: fixture.farId })
    const before = await whole(placed.orderId)
    payment(placed.orderId, 'succeeded')

    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'address', deliveryAddressId: fixture.nearId }, provider().load))
      .toMatchObject({ ok: false, status: 409 })
    expect((await whole(placed.orderId))).toMatchObject({ total_amount: before.total_amount, delivery_address: before.delivery_address })
    assertDatabaseCount('order_adjustments', 0)
  })

  test('a charge that is not this change\'s, for this amount, in the sandbox, applies nothing', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    payment(placed.orderId, 'succeeded')
    const changes = provider()
    const requested = await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 500 }, changes.load) as any
    await payAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)
    const [intentId] = [...changes.intents.keys()]
    changes.pay(intentId!)
    const good = { ...changes.intents.get(intentId!)!, metadata: { ...changes.intents.get(intentId!)!.metadata } }

    for (const wrong of [
      { amount: 400, amount_received: 400 },
      { amount_received: 499 },
      { currency: 'eur' },
      { livemode: true },
      { metadata: { ...good.metadata, orderAdjustment: crypto.randomUUID() } },
      { metadata: { ...good.metadata, orderId: '999' } },
      { transfer_data: { destination: 'acct_somebody' } },
      { application_fee_amount: 10 },
    ]) {
      changes.intents.set(intentId!, { ...good, ...wrong } as never)
      expect(await confirmAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)).toMatchObject({ ok: false, status: 422 })
    }
    expect((await whole(placed.orderId)).tip_amount).toBe(300)
    expect(adjustments(placed.orderId)[0]!.status).toBe('pending')

    changes.intents.set(intentId!, good)
    expect(await confirmAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)).toEqual({ ok: true })
  })

  test('a charge paid for a change that can no longer be made is given back, and nothing changes', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const before = await whole(placed.orderId)
    payment(placed.orderId, 'succeeded')
    const changes = provider()
    const requested = await requestAdjustment(placed.trackingToken, buyer, { kind: 'items', lines: [{ productId: fixture.sideId, quantity: 1 }] }, changes.load) as any
    await payAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)
    const [intentId] = [...changes.intents.keys()]

    // The kitchen started while the card number was being typed.
    database.connection().query("UPDATE orders SET status = 'PROCESSING' WHERE id = ?").run(placed.orderId)
    changes.pay(intentId!)
    changes.state.failRefund = true
    // Not said to be refunded until it is, and answered in a way the webhook retries on.
    expect(await confirmAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)).toMatchObject({ ok: false, status: 502 })
    expect(await settleAdjustmentEvent(intentId!, changes.intents.get(intentId!)!.metadata, changes.load)).toBe(false)
    // Paid, not applied, not yet given back: it stays that way until a refund is in hand.
    expect(adjustments(placed.orderId)).toMatchObject([{ status: 'paid' }])

    changes.state.failRefund = false
    expect(await settleAdjustmentEvent(intentId!, changes.intents.get(intentId!)!.metadata, changes.load)).toBe(true)
    expect(changes.calls.refund.at(-1)).toEqual([intentId!, requested.adjustment.amountCents, requested.adjustment.id])
    expect(adjustments(placed.orderId)).toMatchObject([{ status: 'void' }])
    expect(JSON.parse(adjustments(placed.orderId)[0]!.payload).refund).toMatchObject({ cents: requested.adjustment.amountCents })
    expect((await whole(placed.orderId))).toMatchObject({ total_amount: before.total_amount, subtotal_cents: 2000 })
    expect(await payAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)).toMatchObject({ configured: false })
  })

  test('a price that moved after the buyer was shown one is shown again, not charged', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const before = await whole(placed.orderId)
    const body = { kind: 'items', lines: [{ productId: fixture.sideId, quantity: 1 }] }
    const quoted = await quoteAdjustment(placed.trackingToken, buyer, body) as any

    database.connection().query('UPDATE products SET price = 450 WHERE id = ?').run(fixture.sideId)
    expect(await requestAdjustment(placed.trackingToken, buyer, { ...body, expectedCents: quoted.quote.amountCents }, provider().load))
      .toMatchObject({ ok: false, status: 409 })
    assertDatabaseCount('order_adjustments', 0)
    expect((await whole(placed.orderId)).total_amount).toBe(before.total_amount)

    const again = await quoteAdjustment(placed.trackingToken, buyer, body) as any
    expect(again.quote.amountCents).toBeGreaterThan(quoted.quote.amountCents)
    expect(await requestAdjustment(placed.trackingToken, buyer, { ...body, expectedCents: again.quote.amountCents }, provider().load))
      .toMatchObject({ ok: true, adjustment: { amountCents: again.quote.amountCents } })
    await whole(placed.orderId)
  })

  test('a menu that moved between the quote and the payment is not charged at the old price', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    payment(placed.orderId, 'succeeded')
    const changes = provider()
    const requested = await requestAdjustment(placed.trackingToken, buyer, { kind: 'items', lines: [{ productId: fixture.sideId, quantity: 1 }] }, changes.load) as any
    await payAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)
    const [intentId] = [...changes.intents.keys()]
    database.connection().query('UPDATE products SET price = 450 WHERE id = ?').run(fixture.sideId)
    changes.pay(intentId!)

    expect(await confirmAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)).toMatchObject({ ok: false, status: 409 })
    expect(changes.calls.refund.length).toBe(1)
    expect((await whole(placed.orderId)).subtotal_cents).toBe(2000)
  })
})

describe('an order paid to a restaurant\'s own Stripe account', () => {
  async function paidConnect(tax: 'exclusive' | 'inclusive') {
    connect()
    const fixture = shop({ tax, connect: true })
    const placed = await place(fixture)
    payment(placed.orderId, 'succeeded')
    database.connection().query("UPDATE order_connect_payments SET stripe_charge_id = 'ch_paid', stripe_transfer_id = 'tr_paid' WHERE order_id = ?").run(placed.orderId)
    return { fixture, placed, plan: (await orderConnectPayment(placed.orderId))! }
  }

  test('takes a tip and priority as the platform\'s own charge, and leaves the restaurant\'s share where it was sent', async () => {
    const { placed, plan } = await paidConnect('exclusive')
    const changes = provider()

    for (const body of [{ kind: 'tip', tipCents: 400 }, { kind: 'priority' }]) {
      const requested = await requestAdjustment(placed.trackingToken, buyer, body, changes.load) as any
      await payAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)
      const intentId = [...changes.intents.keys()].at(-1)!
      // No destination and no application fee: the courier's money is held here like the rest of it.
      expect(changes.intents.get(intentId)).not.toHaveProperty('transfer_data')
      changes.pay(intentId)
      expect(await confirmAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)).toEqual({ ok: true })
    }

    const order = orderRow(placed.orderId)
    expect(order).toMatchObject({ tip_amount: 700, delivery_speed: 'priority' })
    expect(ledger(placed.orderId).reduce((sum, row) => sum + row.amount_cents, 0)).toBe(order.total_amount)
    expect(await orderConnectPayment(placed.orderId)).toEqual(plan)
    const business = ledger(placed.orderId).filter(row => row.party_type === 'business').reduce((sum, row) => sum + row.amount_cents, 0)
    expect(business).toBe(plan.merchant_cents)
  })

  test('cannot have food added, which would be the restaurant\'s money with no transfer to carry it', async () => {
    const { fixture, placed } = await paidConnect('exclusive')

    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'items', lines: [{ productId: fixture.sideId, quantity: 1 }] }, provider().load))
      .toMatchObject({ ok: false, status: 409 })
    expect((await trackOrder(placed.trackingToken, buyer))!.changes).toEqual({ tip: true, priority: true, items: false, address: true })
  })

  test('where tax sits inside the price, cannot take a change that would move the tax carved out of the restaurant', async () => {
    const { placed } = await paidConnect('inclusive')

    expect((await trackOrder(placed.trackingToken, buyer))!.changes).toEqual({ tip: true, priority: false, items: false, address: false })
    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'priority' }, provider().load)).toMatchObject({ ok: false, status: 409 })
    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 100 }, provider().load)).toMatchObject({ ok: true })
  })
})

describe('who may change an order, and until when', () => {
  test('its buyer, and nobody who only holds the tracking link', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const changes = provider()
    payment(placed.orderId, 'succeeded')
    const requested = await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 500 }, changes.load) as any

    expect(await quoteAdjustment(placed.trackingToken, stranger, { kind: 'tip', tipCents: 500 })).toMatchObject({ ok: false, status: 404 })
    expect(await requestAdjustment(placed.trackingToken, stranger, { kind: 'tip', tipCents: 500 }, changes.load)).toMatchObject({ ok: false, status: 404 })
    expect(await payAdjustment(placed.trackingToken, stranger, requested.adjustment.id, changes.load)).toBe(null)
    expect(await confirmAdjustment(placed.trackingToken, stranger, requested.adjustment.id, changes.load)).toMatchObject({ ok: false, status: 404 })
    expect(await listAdjustments(placed.trackingToken, stranger)).toBe(null)
    expect(await requestAdjustment('deadbeefdeadbeefdeadbeef', buyer, { kind: 'tip', tipCents: 500 }, changes.load)).toMatchObject({ ok: false, status: 404 })

    expect((await trackOrder(placed.trackingToken))!.changes).toEqual({ tip: false, priority: false, items: false, address: false })
    expect((await trackOrder(placed.trackingToken, stranger))!.changes).toEqual({ tip: false, priority: false, items: false, address: false })
    expect((await trackOrder(placed.trackingToken, buyer))!.changes).toEqual({ tip: true, priority: true, items: true, address: true })
    expect((await trackOrder(placed.trackingToken, buyer))!.pendingChanges).toEqual([{ id: requested.adjustment.id, kind: 'tip', amountCents: 500 }])
    expect((await trackOrder(placed.trackingToken, stranger))!.pendingChanges).toEqual([])
    expect(await listAdjustments(placed.trackingToken, buyer)).toMatchObject({
      paid: true, tipCents: 300, subtotalCents: 2000, market: fixture.marketSlug,
      adjustments: [{ id: requested.adjustment.id, status: 'pending', needsPayment: true }],
    })
    expect(changes.calls.charge).toBe(0)
  })

  test('an unpaid adjustment cannot start or resume payment once its change expires', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    payment(placed.orderId, 'succeeded')
    const changes = provider()
    const body = { kind: 'items', lines: [{ productId: fixture.sideId, quantity: 1 }] }
    const first = await requestAdjustment(placed.trackingToken, buyer, body, changes.load)
    const second = await requestAdjustment(placed.trackingToken, buyer, body, changes.load)
    if (!first.ok || !second.ok)
      throw new Error('The kitchen should accept both requests before starting the order')
    await payAdjustment(placed.trackingToken, buyer, first.adjustment.id, changes.load)
    database.connection().query("UPDATE orders SET status = 'PROCESSING' WHERE id = ?").run(placed.orderId)

    expect((await trackOrder(placed.trackingToken, buyer))!.pendingChanges).toEqual([])
    for (const { adjustment } of [first, second]) {
      expect(await payAdjustment(placed.trackingToken, buyer, adjustment.id, changes.load)).toMatchObject({ configured: false })
    }
    expect(changes.calls.charge).toBe(1)
  })

  test('a tip within sensible bounds, until two hours after it was handed over', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const load = provider().load

    for (const tipCents of [0, 49, 50_001, -100, Number.NaN])
      expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents }, load)).toMatchObject({ ok: false, status: 422 })

    const delivered = new Date('2026-11-29T20:00:00Z')
    database.connection().query("UPDATE orders SET status = 'DELIVERED', delivered_at = ? WHERE id = ?").run(delivered.toISOString(), placed.orderId)
    const later = (minutes: number) => new Date(delivered.valueOf() + minutes * 60_000)

    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 100 }, load, later(119))).toMatchObject({ ok: true })
    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 100 }, load, later(121))).toMatchObject({ ok: false, status: 409 })
    expect((await whole(placed.orderId)).tip_amount).toBe(400)
  })

  test('a tip whose charge was paid is honoured even if the two hours ran out at the card form', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    payment(placed.orderId, 'succeeded')
    const delivered = new Date('2026-11-29T20:00:00Z')
    database.connection().query("UPDATE orders SET status = 'DELIVERED', delivered_at = ? WHERE id = ?").run(delivered.toISOString(), placed.orderId)
    const changes = provider()
    const at = (minutes: number) => new Date(delivered.valueOf() + minutes * 60_000)

    const requested = await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 500 }, changes.load, at(118)) as any
    await payAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load, at(119))
    const [intentId] = [...changes.intents.keys()]
    changes.pay(intentId!)

    expect(await confirmAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load, at(125))).toEqual({ ok: true })
    expect(changes.calls.refund).toEqual([])
    expect((await whole(placed.orderId)).tip_amount).toBe(800)
  })

  test('priority only for a standard delivery made now that has not left the restaurant', async () => {
    const fixture = shop()
    const load = provider().load
    const refused = async (token: string) => expect(await requestAdjustment(token, buyer, { kind: 'priority' }, load)).toMatchObject({ ok: false, status: 409 })

    const already = await place(fixture, { deliverySpeed: 'priority' })
    await refused(already.trackingToken)

    const pickup = await place(fixture, { fulfilment: 'pickup', deliveryAddressId: undefined, tipCents: 0 })
    await refused(pickup.trackingToken)
    expect((await trackOrder(pickup.trackingToken, buyer))!.changes).toEqual({ tip: false, priority: false, items: true, address: false })

    const leaving = await place(fixture)
    database.connection().query("UPDATE orders SET status = 'OUT_FOR_DELIVERY' WHERE id = ?").run(leaving.orderId)
    await refused(leaving.trackingToken)
    expect((await trackOrder(leaving.trackingToken, buyer))!.changes).toEqual({ tip: true, priority: false, items: false, address: false })

    const scheduled = await place(fixture)
    database.connection().query('UPDATE orders SET scheduled_for = ? WHERE id = ?').run('2026-12-01T20:00:00.000Z', scheduled.orderId)
    await refused(scheduled.trackingToken)
  })

  test('food only while the kitchen has not started, and an address only until a courier is offered the delivery', async () => {
    const fixture = shop()
    const load = provider().load

    const cooking = await place(fixture)
    database.connection().query("UPDATE orders SET status = 'PROCESSING' WHERE id = ?").run(cooking.orderId)
    expect(await requestAdjustment(cooking.trackingToken, buyer, { kind: 'items', lines: [{ productId: fixture.sideId, quantity: 1 }] }, load))
      .toMatchObject({ ok: false, status: 409 })
    expect(await requestAdjustment(cooking.trackingToken, buyer, { kind: 'address', deliveryAddressId: fixture.farId }, load)).toMatchObject({ ok: true })

    const offered = await place(fixture)
    const [courierId] = database.seed('couriers', [factory.courier()])
    database.seed('delivery_offers', [{ uuid: crypto.randomUUID(), order_id: offered.orderId, courier_id: courierId, status: 'pending', expires_at: 4_000_000_000 }])
    expect(await requestAdjustment(offered.trackingToken, buyer, { kind: 'address', deliveryAddressId: fixture.farId }, load)).toMatchObject({ ok: false, status: 409 })
    expect((await trackOrder(offered.trackingToken, buyer))!.changes.address).toBe(false)
  })

  test('nothing once it is cancelled, while its payment is in flight or in doubt, or when a table\'s bill pays for it', async () => {
    const fixture = shop()
    const load = provider().load
    const none = { tip: false, priority: false, items: false, address: false }

    const cancelled = await place(fixture)
    database.connection().query("UPDATE orders SET status = 'CANCELLED' WHERE id = ?").run(cancelled.orderId)
    const inFlight = await place(fixture)
    payment(inFlight.orderId, 'processing')
    const table = await place(fixture)
    database.connection().query('PRAGMA foreign_keys = OFF')
    database.connection().query('UPDATE orders SET tab_id = 1 WHERE id = ?').run(table.orderId)
    database.connection().query('PRAGMA foreign_keys = ON')

    for (const order of [cancelled, inFlight, table]) {
      expect((await trackOrder(order.trackingToken, buyer))!.changes).toEqual(none)
      expect(await requestAdjustment(order.trackingToken, buyer, { kind: 'tip', tipCents: 100 }, load)).toMatchObject({ ok: false, status: 409 })
    }
    expect(await requestAdjustment(cancelled.trackingToken, buyer, { kind: 'nonsense' }, load)).toMatchObject({ ok: false, status: 422 })
  })

  test('nothing when pricing it again does not give what was written, so a change is never charged for somebody else\'s drift', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    database.connection().query('UPDATE markets SET default_tax_rate = 12 WHERE id = ?').run(fixture.marketId)

    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 100 }, provider().load)).toMatchObject({ ok: false, status: 409 })
    expect((await orderRow(placed.orderId)).tip_amount).toBe(300)
  })
})

describe('over HTTP', () => {
  beforeAll(async () => {
    await import('../../routes/api')
  })

  const CSRF = 'test-csrf-token-0123456789abcdef'

  async function call(method: 'GET' | 'POST', path: string, visitor: string, body?: unknown, csrf = true) {
    const response = await route.handleRequest(new Request(`http://localhost${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-visitor': visitor,
        ...(csrf ? { 'x-csrf-token': CSRF, 'cookie': `X-CSRF-Token=${CSRF}` } : {}),
      },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    }))
    return { status: response.status, body: await response.json().catch(() => null) as any, cache: response.headers.get('cache-control') }
  }

  test('each path reaches its handler for the buyer, and is a 404 for anybody else holding the link', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const before = await whole(placed.orderId)
    const base = `/orders/track/${placed.trackingToken}/adjustments`
    const tip = { kind: 'tip', tipCents: 200 }

    for (const [method, path, body] of [
      ['GET', base, undefined], ['POST', `${base}/quote`, tip], ['POST', base, tip],
      ['POST', `${base}/${crypto.randomUUID()}/pay`, undefined], ['POST', `${base}/${crypto.randomUUID()}/confirm`, undefined],
    ] as const)
      expect((await call(method, path, stranger.visitorToken, body)).status).toBe(404)
    assertDatabaseCount('order_adjustments', 0)

    const listed = await call('GET', base, buyer.visitorToken)
    expect(listed).toMatchObject({ status: 200, cache: 'private, no-store', body: { data: { paid: false, tipCents: 300, changes: { tip: true } } } })

    const quoted = await call('POST', `${base}/quote`, buyer.visitorToken, tip)
    expect(quoted).toMatchObject({ status: 200, body: { data: { kind: 'tip', amountCents: 200, needsPayment: false } } })
    assertDatabaseCount('order_adjustments', 0)

    // A write without the CSRF pair is refused before it is read.
    expect((await call('POST', base, buyer.visitorToken, tip, false)).status).toBe(403)

    const made = await call('POST', base, buyer.visitorToken, { ...tip, expectedCents: 200 })
    expect(made).toMatchObject({ status: 201, body: { data: { adjustment: { kind: 'tip', amountCents: 200, status: 'applied', needsPayment: false } } } })
    expect((await whole(placed.orderId)).total_amount).toBe(before.total_amount + 200)

    // Applied without a charge: there is nothing to pay, and confirming it again changes nothing.
    const id = made.body.data.adjustment.id
    expect(await call('POST', `${base}/${id}/pay`, buyer.visitorToken)).toMatchObject({ status: 200, body: { data: { configured: false, paid: true, amountCents: 200 } } })
    expect(await call('POST', `${base}/${id}/confirm`, buyer.visitorToken)).toMatchObject({ status: 200, body: { data: { ok: true } } })
    expect((await call('POST', base, buyer.visitorToken, { kind: 'tip', tipCents: 10 })).status).toBe(422)
    expect((await whole(placed.orderId)).tip_amount).toBe(500)

    // The tracking snapshot says what can still be changed, and only to the buyer.
    const track = `/orders/track/${placed.trackingToken}`
    expect((await call('GET', track, buyer.visitorToken)).body.data.changes).toEqual({ tip: true, priority: true, items: true, address: true })
    expect((await call('GET', track, stranger.visitorToken)).body.data.changes).toEqual({ tip: false, priority: false, items: false, address: false })

    payment(placed.orderId, 'succeeded')
    const pending = await call('POST', base, buyer.visitorToken, tip)
    expect(pending.status).toBe(201)
    const changeId = pending.body.data.adjustment.id
    expect(await call('GET', track, buyer.visitorToken)).toMatchObject({ status: 200, cache: 'private, no-store', body: { data: {
      pendingChanges: [{ id: changeId, kind: 'tip', amountCents: 200 }],
    } } })
    expect(await call('GET', track, stranger.visitorToken)).toMatchObject({ status: 200, body: { data: { pendingChanges: [] } } })
    expect((await call('POST', `${base}/${changeId}/native`, stranger.visitorToken)).status).toBe(404)
  })
})

describe('the payment webhook', () => {
  test('settles a change\'s charge as a change and an order\'s as an order, and never one as the other', async () => {
    connect()
    const { stripe } = await import('@stacksjs/payments')
    const seen: string[] = []
    const answers = { order: true, change: true }
    const deliver = async (type: string, object: Record<string, unknown>) => {
      const payload = JSON.stringify({ id: 'evt_change', type, livemode: false, data: { object } })
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: 'whsec_testorderchangesfixture' })
      const request = new Request('https://tipami.example.invalid/api/payment/order-webhook', { method: 'POST', body: payload, headers: { 'stripe-signature': signature } })
      return (await receiveOrderPaymentWebhook(
        request,
        async (intent) => { seen.push(`order:${intent}`); return answers.order },
        async (intent) => { seen.push(`change:${intent}`); return answers.change },
      )).status
    }
    const change = { orderId: '1', orderUuid: 'u', orderAdjustment: crypto.randomUUID() }

    expect(await deliver('payment_intent.succeeded', { id: 'pi_change1', metadata: change })).toBe(200)
    expect(await deliver('payment_intent.succeeded', { id: 'pi_order1', metadata: { orderId: '1', orderUuid: 'u' } })).toBe(200)
    // A change that could not be settled yet is asked about again.
    answers.change = false
    expect(await deliver('payment_intent.succeeded', { id: 'pi_change2', metadata: change })).toBe(503)
    // Never paid, so nothing to apply; and a charge update is the order payment's concern only.
    expect(await deliver('payment_intent.canceled', { id: 'pi_change3', metadata: change })).toBe(200)
    expect(await deliver('charge.updated', { id: 'ch_1', payment_intent: 'pi_change4', metadata: change })).toBe(200)

    expect(seen).toEqual(['change:pi_change1', 'order:pi_order1', 'change:pi_change2'])
  })
})

describe('cancelling an order that was changed', () => {
  test('reverses a merchant delivery fee and the full adjusted tip', async () => {
    connect()
    const fixture = shop({ connect: true, tax: 'inclusive', merchantDelivery: true })
    const placed = await place(fixture)
    const before = await orderConnectPayment(placed.orderId)
    expect(before).toMatchObject({ courier_cents: 0 })

    const changes = provider()
    expect(await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 200 }, changes.load)).toMatchObject({ ok: true })
    const order = await whole(placed.orderId)
    expect(order.tip_amount).toBe(500)
    expect(await orderConnectPayment(placed.orderId)).toMatchObject({ courier_cents: 0, merchant_cents: before!.merchant_cents + 200 })

    await db.transaction(async () => await recordOrderCancellation(placed.orderId, null), sqliteWriteOptions())
    const rows = ledger(placed.orderId)
    for (const party of ['business', 'platform', 'tax'])
      expect(rows.filter(row => row.party_type === party).reduce((sum, row) => sum + row.amount_cents, 0)).toBe(0)
  })

  test('reverses the ledger for the change too, and gives back each charge as the separate payment it was', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const unpaid = provider()
    // One change before paying, one after: the first is inside the order's own payment, the second is its own charge.
    await requestAdjustment(placed.trackingToken, buyer, { kind: 'items', lines: [{ productId: fixture.sideId, quantity: 1 }] }, unpaid.load)
    const paidTotal = (await whole(placed.orderId)).total_amount
    const orderIntent = payment(placed.orderId, 'succeeded')

    const changes = provider()
    const requested = await requestAdjustment(placed.trackingToken, buyer, { kind: 'tip', tipCents: 500 }, changes.load) as any
    await payAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)
    const [changeIntent] = [...changes.intents.keys()]
    changes.pay(changeIntent!)
    await confirmAdjustment(placed.trackingToken, buyer, requested.adjustment.id, changes.load)
    const order = await whole(placed.orderId)
    expect(order.total_amount).toBe(paidTotal + 500)

    const cancellation = await db.transaction(async () => await recordOrderCancellation(placed.orderId, null), sqliteWriteOptions())
    const rows = ledger(placed.orderId)
    // The restaurant, the platform and the tax are all back to nothing, added side included.
    for (const party of ['business', 'platform', 'tax'])
      expect(rows.filter(row => row.party_type === party).reduce((sum, row) => sum + row.amount_cents, 0)).toBe(0)

    const refunds: Array<[string, number]> = []
    const refunding: OrderRefundProvider = {
      intent: async id => id === orderIntent
        ? { id, amount: paidTotal, amount_received: paidTotal, currency: 'usd', livemode: false, metadata: { orderId: String(placed.orderId), orderUuid: order.uuid }, status: 'succeeded', transfer_data: null, latest_charge: null, application_fee_amount: null }
        : { ...changes.intents.get(id)!, transfer_data: null, latest_charge: null, application_fee_amount: null } as never,
      cancel: async () => { throw new Error('nothing to cancel: both charges were paid') },
      refunds: async () => [],
      refund: async (intent, amount) => {
        refunds.push([intent.id, amount])
        return { id: `re_${refunds.length}`, amount, currency: 'usd', status: 'succeeded', metadata: {} }
      },
    }
    await reconcileOrderCancellation(cancellation.id, 0, async () => refunding)

    expect(refunds).toEqual([[orderIntent, paidTotal], [changeIntent!, 500]])
    assertDatabaseHas('payments', { order_id: placed.orderId, status: 'refunded', refund_amount: paidTotal })
    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'refunded' })
    expect(JSON.parse(adjustments(placed.orderId)[1]!.payload).refund).toMatchObject({ cents: 500 })

    // Reconciled again, nothing is asked for twice.
    database.connection().query("UPDATE delivery_cancellations SET payment_state = 'pending' WHERE id = ?").run(cancellation.id)
    database.connection().query("UPDATE payments SET status = 'succeeded' WHERE order_id = ?").run(placed.orderId)
    refunding.refunds = async id => [{ id: 're_done', amount: id === orderIntent ? paidTotal : 500, currency: 'usd', status: 'succeeded', metadata: {} }]
    await reconcileOrderCancellation(cancellation.id, 1, async () => refunding)
    expect(refunds.length).toBe(2)
  })

  test('a charge of the order\'s own that carries a change\'s name, or a change\'s that does not, is left for a person', async () => {
    const fixture = shop()
    const placed = await place(fixture)
    const order = orderRow(placed.orderId)
    const orderIntent = payment(placed.orderId, 'succeeded')
    const cancellation = await db.transaction(async () => await recordOrderCancellation(placed.orderId, null), sqliteWriteOptions())

    const refunding: OrderRefundProvider = {
      intent: async id => ({ id, amount: order.total_amount, amount_received: order.total_amount, currency: 'usd', livemode: false, metadata: { orderId: String(placed.orderId), orderUuid: order.uuid, orderAdjustment: crypto.randomUUID() }, status: 'succeeded', transfer_data: null, latest_charge: null, application_fee_amount: null }),
      cancel: async () => { throw new Error('not reached') },
      refunds: async () => [],
      refund: async () => { throw new Error('a charge that is not what it claims to be is not refunded blindly') },
    }
    await reconcileOrderCancellation(cancellation.id, 0, async () => refunding)

    assertDatabaseHas('delivery_cancellations', { id: cancellation.id, payment_state: 'review' })
    assertDatabaseHas('payments', { transaction_id: orderIntent, status: 'succeeded' })
  })
})
