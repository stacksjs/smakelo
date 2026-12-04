import { describe, expect, test } from 'bun:test'
import { config } from '@stacksjs/config'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { createOrder, ordersForBuyer, quoteOrder, trackOrder, updateTrackedDelivery } from '../../app/Actions/Order/api'
import { recordOrderCancellation } from '../../app/Actions/Order/cancel'
import { expireWalletCheckout } from '../../app/Actions/Order/wallet-checkout'
import { PRIORITY_FEE_CENTS } from '../../app/Actions/Order/pricing'
import { placeOrder, previewOrder } from '../../app/Actions/Order/place'
import { businessBySlug } from '../../app/Actions/Business/search'
import { menuFor } from '../../app/Actions/Order/menu'
import { orderSchedule } from '../../app/Actions/Order/order-times'
import { updateHours } from '../../app/Actions/Merchant/hours'
import { advanceOrder, boardFor } from '../../app/Actions/Merchant/board'
import { updateFulfilment } from '../../app/Actions/Merchant/manage'
import { checkoutPromos, updateManagedPromo } from '../../app/Actions/Merchant/promos'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/**
 * Placing an order.
 *
 * The most consequential code here and, until now, the least covered: it
 * decides what somebody is charged and writes the rows that say who is owed
 * what. `pricing.test.ts` covers the arithmetic on values handed to it. This
 * covers the half that talks to the database - which prices it reads, which
 * orders it refuses, and what it leaves behind afterwards.
 *
 * The refusals are the security model, not error handling. A checkout that
 * takes a price from the request can be told zero, and every one of these
 * would otherwise be a way to pay less than the menu says: an item belonging
 * to another business, an option from another item's group, a required choice
 * skipped, an unavailable dish. None of them look like an attack in the
 * request - they look like ordinary orders, and each returns food for the
 * wrong money.
 *
 * The last group is the ledger, which is the part nobody sees until an audit.
 */

const database = refreshDatabase()

interface Fixture {
  businessId: number
  productId: number
  marketId: number
}

function seedMarket(overrides: Record<string, unknown> = {}): number {
  const [id] = database.seed('markets', [{
    name: 'Los Angeles',
    slug: `los-angeles-${Math.random().toString(36).slice(2, 8)}`,
    city: 'Los Angeles',
    country_code: 'US',
    currency: 'usd',
    tax_mode: 'exclusive',
    default_tax_rate: 0,
    timezone: 'America/Los_Angeles',
    locale: 'en',
    center_latitude: 34.0195,
    center_longitude: -118.4912,
    is_active: 1,
    ...overrides,
  }])

  return id
}

/** A partner that takes pickup orders, with one $10 dish on the menu. */
function seedShop(business: Record<string, unknown> = {}, product: Record<string, unknown> = {}): Fixture {
  const marketId = seedMarket()

  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'a-shop',
    name: 'A Shop',
    is_partner: 1,
    offers_pickup: 1,
    offers_delivery: 0,
    offers_dine_in: 0,
    market_id: marketId,
    latitude: 34.0195,
    longitude: -118.4912,
    ...business,
  })])

  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])

  const [productId] = database.seed('products', [factory.product({
    name: 'A Dish',
    price: 1000,
    business_id: businessId,
    category_id: categoryId,
    ...product,
  })])

  return { businessId, productId, marketId }
}

function order(overrides: Record<string, unknown> = {}, lines?: Array<Record<string, unknown>>): any {
  return {
    businessSlug: 'a-shop',
    fulfilment: 'pickup',
    lines: lines ?? [{ productId: 0, quantity: 1 }],
    ...overrides,
  }
}

function confirmedDelivery(businessId: number, latitude = 34.0245, longitude = -118.4912) {
  const visitorToken = 'deliverytestbrowser1234'
  const market = database.connection().query<{ slug: string }, [number]>(`
    SELECT markets.slug FROM markets JOIN businesses ON businesses.market_id = markets.id
    WHERE businesses.id = ?
  `).get(businessId)!
  const [customerId] = database.seed('customers', [{
    name: 'Buyer', email: `visitor-${visitorToken}@demo.tipami.invalid`, avatar: '',
  }])
  const [deliveryAddressId] = database.seed('addresses', [{
    customer_id: customerId, line: '10 Sample Avenue', city: 'Santa Monica', postal_code: '90401',
    latitude, longitude, verified_market: market.slug,
  }])
  return { fulfilment: 'delivery', visitorToken, deliveryAddressId }
}

test('a checkout quote includes only its buyer’s available credit in the restaurant currency', async () => {
  const { businessId, productId } = seedShop()
  const visitorToken = 'wallet-quote-buyer'.replaceAll('-', '')
  const [customerId] = database.seed('customers', [{
    name: 'Buyer', email: `visitor-${visitorToken}@demo.tipami.invalid`, avatar: '',
  }])
  database.seed('store_credits', [
    { uuid: crypto.randomUUID(), customer_id: customerId, currency: 'usd', amount_cents: 350 },
    { uuid: crypto.randomUUID(), customer_id: customerId, currency: 'usd', business_id: businessId, amount_cents: 150 },
    { uuid: crypto.randomUUID(), customer_id: customerId, currency: 'eur', amount_cents: 900 },
  ])
  const lines = [{ productId, quantity: 1 }]
  const own = await previewOrder(order({ visitorToken }, lines))
  const guest = await previewOrder(order({ visitorToken: 'anotherwalletquotevisitor' }, lines))
  expect(own).toMatchObject({ ok: true, pricing: { walletCreditAvailableCents: 500 } })
  expect(guest).toMatchObject({ ok: true })
  if (!own.ok || !guest.ok)
    throw new Error('Both guests can quote the same basket')
  expect(guest.pricing.walletCreditAvailableCents).toBeUndefined()
  expect(own.pricing.totalCents).toBe(guest.pricing.totalCents)
  assertDatabaseCount('order_wallet_allocations', 0)
})

test('checkout records the real loyalty discount with its stamp debit, and cancellation restores the stamps once', async () => {
  const { businessId, productId } = seedShop({ loyalty_target_stamps: 3, loyalty_reward_percent: 50 })
  const visitorToken = 'loyaltycheckoutvisitor123'
  const [customerId] = database.seed('customers', [{ name: 'Buyer', email: `visitor-${visitorToken}@demo.tipami.invalid`, avatar: '' }])
  const [cardId] = database.seed('loyalty_cards', [{ uuid: crypto.randomUUID(), customer_id: customerId, business_id: businessId, stamps: 3 }])
  const basket = order({ visitorToken, useLoyaltyReward: true }, [{ productId, quantity: 1 }])
  expect(await quoteOrder({ ...basket, visitorToken: 'anothercheckoutvisitor123' })).toMatchObject({ ok: false, code: 'loyalty_reward_unavailable' })
  const quote = await quoteOrder(basket)
  expect(quote).toMatchObject({ ok: true, pricing: { subtotalCents: 1000, discountCents: 500, loyaltyRewardAppliedCents: 500 } })
  assertDatabaseHas('loyalty_cards', { id: cardId, stamps: 3 })
  if (!quote.ok)
    throw new Error('An eligible buyer can quote the reward')

  const placementKey = crypto.randomUUID()
  expect(await createOrder({ ...basket, placementKey, expectedTotalCents: 1 })).toMatchObject({ ok: false, code: 'order_total_changed' })
  assertDatabaseHas('loyalty_cards', { id: cardId, stamps: 3 })
  const request = { ...basket, placementKey, expectedTotalCents: quote.pricing.totalCents }
  const competingRequests = [request, { ...request, placementKey: crypto.randomUUID() }]
  const results = await Promise.all(competingRequests.map(candidate => createOrder(candidate)))
  const winner = results.findIndex(result => result.ok)
  const placed = results[winner]
  expect(placed).toMatchObject({ ok: true, pricing: { discountCents: 500, totalCents: quote.pricing.totalCents } })
  expect(results.find(result => !result.ok)).toMatchObject({ ok: false, code: 'loyalty_reward_unavailable' })
  if (!placed?.ok)
    throw new Error('The reviewed reward can be placed')
  const winningRequest = competingRequests[winner]
  expect(await createOrder(winningRequest)).toMatchObject({ ok: true, orderId: placed.orderId, replayed: true })
  expect(await createOrder({ ...winningRequest, useLoyaltyReward: false })).toMatchObject({ ok: false, code: 'order_attempt_conflict' })
  assertDatabaseHas('orders', { id: placed.orderId, discount_amount: 500 })
  assertDatabaseHas('loyalty_cards', { id: cardId, stamps: 0, lifetime_redemptions: 1 })
  assertDatabaseHas('order_loyalty_redemptions', { order_id: placed.orderId, loyalty_card_id: cardId, discount_cents: 500, stamps_spent: 3 })
  assertDatabaseCount('store_credits', 0)

  for (let attempt = 0; attempt < 2; attempt++)
    await db.transaction(() => recordOrderCancellation(placed.orderId, null), sqliteWriteOptions())
  assertDatabaseHas('loyalty_cards', { id: cardId, stamps: 3, lifetime_redemptions: 0 })
})

test('a full stamp reward lets the kitchen receive a free pickup without card payment', async () => {
  const { businessId, productId } = seedShop({ loyalty_target_stamps: 3, loyalty_reward_percent: 100 })
  const visitorToken = 'loyaltyfreepickupvisitor'
  const [customerId] = database.seed('customers', [{ name: 'Buyer', email: `visitor-${visitorToken}@demo.tipami.invalid`, avatar: '' }])
  database.seed('loyalty_cards', [{ uuid: crypto.randomUUID(), customer_id: customerId, business_id: businessId, stamps: 3 }])
  const originalStripe = config.payment.stripe
  config.payment.stripe = { ...originalStripe, secretKey: 'sk_test_full_loyalty', publishableKey: 'pk_test_full_loyalty' }
  try {
    const basket = order({ visitorToken, useLoyaltyReward: true }, [{ productId, quantity: 1 }])
    const placed = await createOrder({ ...basket, placementKey: crypto.randomUUID(), expectedTotalCents: 0 })
    expect(placed).toMatchObject({ ok: true, pricing: { totalCents: 0, loyaltyRewardAppliedCents: 1000 } })
    if (!placed.ok)
      throw new Error('The full reward covers the food')
    assertDatabaseHas('orders', { id: placed.orderId, requires_checkout_payment: 0, total_amount: 0 })
    assertDatabaseCount('payments', 0)
  }
  finally {
    config.payment.stripe = originalStripe
  }
})

test('a wallet quote separates the full order price from the selected tender without reserving credit', async () => {
  const { businessId, productId } = seedShop()
  const visitorToken = 'walletquoteselection1234'
  const [customerId] = database.seed('customers', [{ name: 'Buyer', email: `visitor-${visitorToken}@demo.tipami.invalid`, avatar: '' }])
  database.seed('store_credits', [
    { uuid: crypto.randomUUID(), customer_id: customerId, business_id: businessId, currency: 'usd', amount_cents: 1800 },
    { uuid: crypto.randomUUID(), customer_id: customerId, business_id: businessId, currency: 'eur', amount_cents: 900 },
  ])
  const basket = order({ visitorToken }, [{ productId, quantity: 1 }])
  const original = await quoteOrder(basket)
  if (!original.ok)
    throw new Error('The original basket can be quoted')
  const gross = original.pricing.totalCents

  expect(original.pricing.walletCreditUsableCents).toBe(0)
  expect(await quoteOrder({ ...basket, walletCreditCents: 500 })).toMatchObject({
    ok: false, code: 'wallet_checkout_unavailable',
  })
  expect(await createOrder({
    ...basket, walletCreditCents: 500, placementKey: crypto.randomUUID(), expectedTotalCents: gross,
  })).toMatchObject({ ok: false, code: 'wallet_checkout_unavailable' })

  const originalStripe = config.payment.stripe
  config.payment.stripe = { ...originalStripe, secretKey: 'sk_test_quote_fixture', publishableKey: 'pk_test_quote_fixture' }
  try {
    const payableQuote = await quoteOrder(basket)
    expect(payableQuote).toMatchObject({ ok: true, pricing: { walletCreditUsableCents: gross } })
    expect(await quoteOrder({ ...basket, walletCreditCents: 0 })).toEqual(payableQuote)
    expect(await quoteOrder({ ...basket, walletCreditCents: 500 })).toMatchObject({
      ok: true,
      pricing: { totalCents: gross, walletCreditAvailableCents: 1800, walletCreditAppliedCents: 500, cashDueCents: gross - 500 },
    })
    expect(await quoteOrder({ ...basket, walletCreditCents: gross + 1 })).toMatchObject({ ok: false, code: 'wallet_credit_amount' })
    expect(await quoteOrder({ ...basket, walletCreditCents: 500, visitorToken: 'someothercheckoutbuyer' })).toMatchObject({
      ok: false, code: 'wallet_credit_amount',
    })
    expect(await quoteOrder({ ...basket, walletCreditCents: '500' })).toMatchObject({ ok: false, code: 'wallet_credit_amount' })
    expect(await quoteOrder({ ...basket, fulfilment: 'dine_in', walletCreditCents: 500 })).toMatchObject({
      ok: false, code: 'wallet_checkout_unavailable',
    })
    expect(await quoteOrder({ ...basket, walletCreditCents: gross - 49 })).toMatchObject({
      ok: false, code: 'wallet_card_minimum',
    })
    expect(await quoteOrder({ ...basket, walletCreditCents: gross - 50 })).toMatchObject({
      ok: true, pricing: { cashDueCents: 50 },
    })
    expect(await quoteOrder({ ...basket, walletCreditCents: gross })).toMatchObject({
      ok: true, pricing: { totalCents: gross, walletCreditAppliedCents: gross, cashDueCents: 0 },
    })
    const [grant] = database.connection().query<{ id: number }, []>("SELECT id FROM store_credits WHERE currency = 'usd'").all()
    database.connection().query('UPDATE store_credits SET amount_cents = ? WHERE id = ?').run(gross - 20, grant!.id)
    expect(await quoteOrder(basket)).toMatchObject({
      ok: true, pricing: { walletCreditAvailableCents: gross - 20, walletCreditUsableCents: gross - 50 },
    })
  }
  finally {
    config.payment.stripe = originalStripe
  }
  assertDatabaseCount('orders', 0)
  assertDatabaseCount('order_wallet_allocations', 0)
})

test('wallet placements reserve the reviewed amount once and replay the original tender', async () => {
  const { businessId, productId } = seedShop()
  const visitorToken = 'walletplacementvisitor123'
  const [customerId] = database.seed('customers', [{ name: 'Buyer', email: `visitor-${visitorToken}@demo.tipami.invalid`, avatar: '' }])
  const [creditId] = database.seed('store_credits', [{
    uuid: crypto.randomUUID(), customer_id: customerId, business_id: businessId, currency: 'usd', amount_cents: 800,
  }])
  const basket = order({ visitorToken }, [{ productId, quantity: 1 }])
  const originalStripe = config.payment.stripe
  config.payment.stripe = { ...originalStripe, secretKey: 'sk_test_wallet_placement', publishableKey: 'pk_test_wallet_placement' }
  try {
    const quote = await quoteOrder({ ...basket, walletCreditCents: 500 })
    if (!quote.ok)
      throw new Error(quote.reason)
    const total = quote.pricing.totalCents
    const first = { ...basket, walletCreditCents: 500, placementKey: crypto.randomUUID(), expectedTotalCents: total }
    const second = { ...first, placementKey: crypto.randomUUID() }
    const placements = await Promise.all([createOrder(first), createOrder(second)])
    const created = placements.find(placement => placement.ok)
    expect(placements.filter(placement => placement.ok)).toHaveLength(1)
    expect(placements.find(placement => !placement.ok)).toMatchObject({ code: 'wallet_credit_amount' })
    if (!created?.ok)
      throw new Error('One reviewed order should be placed')
    expect(created.pricing).toMatchObject({ totalCents: total, walletCreditAppliedCents: 500, cashDueCents: total - 500 })
    assertDatabaseHas('orders', { id: created.orderId, total_amount: total, checkout_wallet_cents: 500 })
    assertDatabaseHas('order_wallet_allocations', { order_id: created.orderId, store_credit_id: creditId, amount_cents: 500, captured_at: null })
    const successful = placements[0]?.ok ? first : second
    expect(await createOrder(successful)).toMatchObject({ ...created, replayed: true })
    const availableStripe = config.payment.stripe
    config.payment.stripe = { ...availableStripe, secretKey: '', publishableKey: '' }
    expect(await createOrder(successful)).toMatchObject({ ...created, replayed: true })
    config.payment.stripe = availableStripe
    expect(await createOrder({ ...successful, walletCreditCents: 300 })).toMatchObject({ ok: false, code: 'order_attempt_conflict' })
    assertDatabaseCount('orders', 1)
    assertDatabaseCount('order_idempotency', 1)
    assertDatabaseCount('order_wallet_allocations', 1)
    assertDatabaseHas('ledger_entries', { order_id: created.orderId, kind: 'adjustment', party_type: 'platform', amount_cents: -500 })
    const expiresAt = Date.parse(created.walletPaymentExpiresAt ?? '')
    expect(expiresAt).toBeGreaterThan(Date.now())
    const scheduled = database.connection().query<{ available_at: number }, []>("SELECT available_at FROM jobs WHERE payload LIKE '%ExpireWalletCheckout%'").get()
    expect(Number(scheduled?.available_at) * 1000).toBeGreaterThanOrEqual(expiresAt)
    expect(await expireWalletCheckout(created.orderId, expiresAt - 1)).toBe(false)
    expect(await expireWalletCheckout(created.orderId, expiresAt)).toBe(true)
    expect(await expireWalletCheckout(created.orderId, expiresAt)).toBe(false)
    assertDatabaseHas('delivery_cancellations', { order_id: created.orderId, source: 'checkout', payment_state: 'none' })
    assertDatabaseHas('ledger_entries', { order_id: created.orderId, kind: 'refund', party_type: 'platform', amount_cents: 500 })
    expect(await quoteOrder({ ...basket, walletCreditCents: 800 })).toMatchObject({ ok: true, pricing: { walletCreditAvailableCents: 800 } })
  }
  finally {
    config.payment.stripe = originalStripe
  }
})

describe('who may be ordered from', () => {
  test('a business nobody has heard of', async () => {
    const result = await placeOrder(order({ businessSlug: 'nowhere' }))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/not listed/)
  })

  test('a listing that has been taken down', async () => {
    // Curation that stops at the search page is not curation: a business
    // removed from search must not still be reachable by its slug.
    const { productId } = seedShop({ deleted_at: '2026-01-01 00:00:00' })
    const result = await placeOrder(order({}, [{ productId, quantity: 1 }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/not listed/)
  })

  test('a real business that never agreed to sell anything', async () => {
    // The listing half of the app is copied from open data. Nobody there has
    // agreed to take an order, and this is the last place that can be enforced
    // rather than assumed by a hidden button.
    const { productId } = seedShop({ is_partner: 0 })
    const result = await placeOrder(order({}, [{ productId, quantity: 1 }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/does not take orders/)
  })

  test('a way of getting the food they do not offer', async () => {
    const { productId } = seedShop({ offers_delivery: 0 })
    const result = await placeOrder(order({ fulfilment: 'delivery' }, [{ productId, quantity: 1 }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/does not offer delivery/)
  })

  test('an order with nothing in it', async () => {
    seedShop()
    const result = await placeOrder(order({}, []))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/at least one item/)
  })
})

describe('what may be ordered', () => {
  test('an item that is not on this menu', async () => {
    // Otherwise somebody orders a farm box at a coffee shop's prices. The
    // request names an id; nothing about that id says which business it is on
    // unless this checks.
    seedShop()
    const [otherBusinessId] = database.seed('businesses', [factory.business({ slug: 'elsewhere', is_partner: 1 })])
    const [theirProduct] = database.seed('products', [factory.product({ name: 'Theirs', price: 1, business_id: otherBusinessId })])

    const result = await placeOrder(order({}, [{ productId: theirProduct, quantity: 1 }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/different business/)
  })

  test('an item that does not exist', async () => {
    seedShop()
    const result = await placeOrder(order({}, [{ productId: 999_999, quantity: 1 }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/no longer on the menu/)
  })

  test('a dish the kitchen has run out of', async () => {
    const { productId } = seedShop({}, { is_available: 0 })
    const result = await placeOrder(order({}, [{ productId, quantity: 1 }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/not available right now/)
  })
})

describe('the options on an item', () => {
  function seedSized(overrides: Record<string, unknown> = {}): { productId: number, regular: number, large: number, groupId: number } {
    const { productId } = seedShop()
    const [groupId] = database.seed('modifier_groups', [{
      name: 'Size',
      min_selections: 1,
      max_selections: 1,
      product_id: productId,
      position: 1,
      ...overrides,
    }])

    const [regular, large] = database.seed('modifiers', [
      { name: 'Regular', price_delta_cents: 0, is_default: 1, is_available: 1, modifier_group_id: groupId, position: 1 },
      { name: 'Large', price_delta_cents: 500, is_default: 0, is_available: 1, modifier_group_id: groupId, position: 2 },
    ])

    return { productId, regular, large, groupId }
  }

  test('an option from another item is refused', async () => {
    // The ids are just numbers in a request. Without this an option belonging
    // to a cheap item can be attached to an expensive one, or a discount
    // option lifted from somewhere else entirely.
    const { productId } = seedSized()
    const [otherBusiness] = database.seed('businesses', [factory.business({ slug: 'somewhere-else', is_partner: 1 })])
    const [otherProduct] = database.seed('products', [factory.product({ name: 'Other', business_id: otherBusiness, price: 500 })])
    const [otherGroup] = database.seed('modifier_groups', [{ name: 'Elsewhere', min_selections: 0, max_selections: 1, product_id: otherProduct, position: 1 }])
    const [otherOption] = database.seed('modifiers', [{ name: 'Free', price_delta_cents: -500, is_default: 0, is_available: 1, modifier_group_id: otherGroup, position: 1 }])

    const result = await placeOrder(order({}, [{ productId, quantity: 1, modifierIds: [otherOption] }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/does not belong to that item/)
  })

  test('an option that is not available is refused', async () => {
    const { productId, groupId } = seedSized()
    const [soldOut] = database.seed('modifiers', [{ name: 'Truffle', price_delta_cents: 900, is_default: 0, is_available: 0, modifier_group_id: groupId, position: 3 }])

    const result = await placeOrder(order({}, [{ productId, quantity: 1, modifierIds: [soldOut] }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/not available/)
  })

  test('a required choice cannot be skipped', async () => {
    // The drawer enforces this while somebody is choosing. A request does not
    // come from the drawer.
    const { productId } = seedSized()

    const result = await placeOrder(order({}, [{ productId, quantity: 1, modifierIds: [] }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/needs a choice for "Size"/)
  })

  test('more choices than the group allows is refused', async () => {
    const { productId, regular, large } = seedSized()

    const result = await placeOrder(order({}, [{ productId, quantity: 1, modifierIds: [regular, large] }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/Too many choices for "Size"/)
  })

  test('a valid choice goes through and is charged for', async () => {
    const { productId, large } = seedSized()

    const result = await placeOrder(order({}, [{ productId, quantity: 1, modifierIds: [large] }]))

    expect(result.ok).toBe(true)
    // $10 dish, $5 option.
    expect((result as any).pricing.subtotalCents).toBe(1500)
  })
})

describe('where the price comes from', () => {
  test('the menu, never the request', async () => {
    // The whole security model of a checkout in one test. A client that can
    // name a price can name zero, and no validation elsewhere recovers from
    // trusting it.
    const { productId } = seedShop({}, { price: 1000 })

    const result = await placeOrder(order({}, [
      { productId, quantity: 1, price: 1, unitPriceCents: 1, priceCents: 1, total: 1 } as any,
    ]))

    expect(result.ok).toBe(true)
    expect((result as any).pricing.subtotalCents).toBe(1000)
  })

  test('a quantity is clamped to something a kitchen could cook', async () => {
    const { productId } = seedShop()

    const many = await placeOrder(order({}, [{ productId, quantity: 10_000 }]))
    expect((many as any).pricing.subtotalCents).toBe(50 * 1000)

    const none = await placeOrder(order({}, [{ productId, quantity: 0 }]))
    expect((none as any).pricing.subtotalCents).toBe(1000)

    const negative = await placeOrder(order({}, [{ productId, quantity: -5 }]))
    expect((negative as any).pricing.subtotalCents).toBe(1000)
  })
})

describe('delivery', () => {
  test('further than they will go is refused', async () => {
    const { businessId, productId } = seedShop({
      offers_delivery: 1,
      delivery_radius_meters: 2000,
      latitude: 34.0195,
      longitude: -118.4912,
    })

    const result = await placeOrder(order(confirmedDelivery(businessId, 34.1195), [{ productId, quantity: 1 }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/does not deliver to this address/)
  })

  test('within range is accepted', async () => {
    const { businessId, productId } = seedShop({ offers_delivery: 1, delivery_radius_meters: 8000 })
    const result = await placeOrder(order(confirmedDelivery(businessId), [{ productId, quantity: 1 }]))

    expect(result.ok).toBe(true)
  })

  test('under the minimum order is refused', async () => {
    const { businessId, productId } = seedShop({
      offers_delivery: 1,
      delivery_radius_meters: 8000,
      minimum_order_cents: 2500,
    })

    const result = await placeOrder(order(confirmedDelivery(businessId), [{ productId, quantity: 1 }]))

    expect(result.ok).toBe(false)
    expect((result as any).reason).toMatch(/starts at \$25\.00/)
  })
})

describe('what an accepted order leaves behind', () => {
  test('a ledger write failure rolls back the order and its lines', async () => {
    const { productId } = seedShop()
    const connection = database.connection()

    connection.exec(`
      CREATE TRIGGER reject_ledger_insert BEFORE INSERT ON ledger_entries
      BEGIN
        SELECT RAISE(ABORT, 'ledger writes unavailable');
      END
    `)

    try {
      await expect(placeOrder(order({}, [{ productId, quantity: 1 }]))).rejects.toThrow('ledger writes unavailable')
      assertDatabaseCount('orders', 0)
      assertDatabaseCount('order_items', 0)
      assertDatabaseCount('ledger_entries', 0)
    }
    finally {
      connection.exec('DROP TRIGGER reject_ledger_insert')
    }
  })

  test('the order itself, with what was actually charged', async () => {
    const { productId } = seedShop()

    const result = await placeOrder(order({ notes: 'Ring the bell' }, [{ productId, quantity: 2 }])) as any

    expect(result.ok).toBe(true)
    assertDatabaseCount('orders', 1)
    assertDatabaseHas('orders', {
      status: 'PENDING',
      order_type: 'PICKUP',
      subtotal_cents: 2000,
      total_amount: result.pricing.totalCents,
      tracking_token: result.trackingToken,
      special_instructions: 'Ring the bell',
    })
  })

  test('keeps the checkout market and buyer receipt timezone if the listing changes markets', async () => {
    const { businessId, productId, marketId } = seedShop()
    const visitorToken = 'buyerordersmarket1234'
    const placed = await placeOrder(order({ visitorToken }, [{ productId, quantity: 1 }]))
    expect(placed.ok).toBe(true)
    if (!placed.ok)
      return

    const otherMarket = seedMarket({ currency: 'eur', timezone: 'Europe/Berlin' })
    database.connection().query('UPDATE businesses SET market_id = ? WHERE id = ?').run(otherMarket, businessId)
    assertDatabaseHas('orders', { id: placed.orderId, market_id: marketId, currency: 'usd' })
    expect(await trackOrder(placed.trackingToken)).toMatchObject({ timeZone: 'America/Los_Angeles', currency: 'usd' })
    expect(await ordersForBuyer(visitorToken, null)).toMatchObject([
      { id: placed.orderId, timeZone: 'America/Los_Angeles', currency: 'usd' },
    ])
  })

  test('a line per item, priced with its options folded in', async () => {
    const { productId } = seedShop()
    const [groupId] = database.seed('modifier_groups', [{ name: 'Extras', min_selections: 0, max_selections: 2, product_id: productId, position: 1 }])
    const [olives] = database.seed('modifiers', [{ name: 'Olives', price_delta_cents: 150, is_default: 0, is_available: 1, modifier_group_id: groupId, position: 1 }])

    await placeOrder(order({}, [{ productId, quantity: 2, modifierIds: [olives], notes: 'No ice' }]))

    // The unit price carries the option, and the quantity stays separate.
    assertDatabaseHas('order_items', { product_id: productId, quantity: 2, price: 1150, special_instructions: 'No ice' })
  })

  test('the options copied onto the line, not referenced', async () => {
    // The menu changes: guacamole goes up, an option is renamed, a group is
    // deleted. None of that may retroactively rewrite what somebody was
    // charged, so the name and the price are copied at the moment of ordering.
    const { productId } = seedShop()
    const [groupId] = database.seed('modifier_groups', [{ name: 'Extras', min_selections: 0, max_selections: 2, product_id: productId, position: 1 }])
    const [olives] = database.seed('modifiers', [{ name: 'Olives', price_delta_cents: 150, is_default: 0, is_available: 1, modifier_group_id: groupId, position: 1 }])

    await placeOrder(order({}, [{ productId, quantity: 1, modifierIds: [olives] }]))

    assertDatabaseHas('order_item_modifiers', {
      modifier_id: olives,
      group_name: 'Extras',
      name: 'Olives',
      price_delta_cents: 150,
      quantity: 1,
    })
  })

  test('a tracking token that finds the order again', async () => {
    const { productId } = seedShop()

    const result = await placeOrder(order({}, [{ productId, quantity: 1 }])) as any

    expect(result.trackingToken).toMatch(/^[0-9a-f]{24}$/)
    assertDatabaseHas('orders', { id: result.orderId, tracking_token: result.trackingToken })
  })

  test('nothing at all when the order is refused', async () => {
    // A refusal that half-writes an order leaves a kitchen with a ticket for
    // food nobody is paying for.
    const { productId } = seedShop({ is_partner: 0 })

    await placeOrder(order({}, [{ productId, quantity: 1 }]))

    assertDatabaseCount('orders', 0)
    assertDatabaseCount('order_items', 0)
    assertDatabaseCount('ledger_entries', 0)
  })
})

describe('the ledger', () => {
  test('describes every cent the customer was charged', async () => {
    // The invariant. Ledger rows once summed to less than the total, and the
    // difference had no owner - the exact shape of an accounting error nobody
    // notices until an audit.
    const { businessId, productId } = seedShop({ offers_delivery: 1, delivery_radius_meters: 8000, market_id: seedMarket({ default_tax_rate: 9.5 }) })

    const result = await placeOrder(order({
      ...confirmedDelivery(businessId),
      tipCents: 300,
    }, [{ productId, quantity: 2 }])) as any

    expect(result.ok).toBe(true)

    const rows = database
      .connection()
      .query<{ amount_cents: number }, [number]>('SELECT amount_cents FROM ledger_entries WHERE order_id = ?')
      .all(result.orderId)

    const ledgered = rows.reduce((sum, row) => sum + row.amount_cents, 0)

    expect(ledgered).toBe(result.pricing.totalCents)
  })

  test('names who is owed what', async () => {
    const { businessId, productId } = seedShop({ offers_delivery: 1, delivery_radius_meters: 8000 })

    const result = await placeOrder(order({
      ...confirmedDelivery(businessId),
      tipCents: 300,
    }, [{ productId, quantity: 1 }])) as any

    assertDatabaseHas('ledger_entries', { order_id: result.orderId, party_type: 'business', kind: 'order_revenue', amount_cents: 1000, description_key: 'food_and_drink' })
    assertDatabaseHas('ledger_entries', { order_id: result.orderId, party_type: 'platform', kind: 'service_fee', description_key: 'service_fee' })
    // The courier is not known yet, so their rows wait under party id 0.
    assertDatabaseHas('ledger_entries', { order_id: result.orderId, party_type: 'courier', kind: 'tip', party_id: 0, amount_cents: 300, description_key: 'tip' })
  })

  test('keeps merchant delivery charges and fulfillment with the team that took the order', async () => {
    const { businessId, productId } = seedShop({ offers_delivery: 1, self_delivery: 1, delivery_radius_meters: 8000 })
    const input = order({ ...confirmedDelivery(businessId), tipCents: 300 }, [{ productId, quantity: 1 }])
    const result = await placeOrder(input)
    if (!result.ok)
      throw new Error(result.reason)

    const deliveryCents = result.pricing.deliveryFeeCents
    expect(deliveryCents).toBeGreaterThan(0)
    expect(result.pricing.split).toMatchObject({ businessCents: 1300 + deliveryCents, courierCents: 0 })
    assertDatabaseHas('ledger_entries', { order_id: result.orderId, party_type: 'business', party_id: businessId, kind: 'delivery_fee', amount_cents: deliveryCents })
    assertDatabaseHas('ledger_entries', { order_id: result.orderId, party_type: 'business', party_id: businessId, kind: 'tip', amount_cents: 300 })

    for (const status of ['PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY'])
      expect(await advanceOrder(result.orderId, status)).toEqual({ ok: true, status })

    expect(await updateFulfilment('a-shop', { selfDelivery: false })).toEqual({ ok: true })
    const next = await placeOrder(input)
    if (!next.ok)
      throw new Error(next.reason)
    expect(next.pricing.totalCents).toBe(result.pricing.totalCents)
    assertDatabaseHas('ledger_entries', { order_id: next.orderId, party_type: 'courier', party_id: 0, kind: 'delivery_fee', amount_cents: deliveryCents })

    const board = await boardFor('a-shop')
    expect(board?.active).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: result.orderId, selfDelivery: true }),
      expect.objectContaining({ id: next.orderId, selfDelivery: false }),
    ]))
    expect(await advanceOrder(result.orderId, 'DELIVERED')).toEqual({ ok: true, status: 'DELIVERED' })
    assertDatabaseCount('delivery_offers', 0)

    expect(await advanceOrder(next.orderId, 'PROCESSING')).toMatchObject({ ok: true })
    expect(await advanceOrder(next.orderId, 'SHIPPED')).toMatchObject({ ok: true })
    expect(await updateFulfilment('a-shop', { selfDelivery: true })).toEqual({ ok: true })
    expect(await advanceOrder(next.orderId, 'OUT_FOR_DELIVERY')).toMatchObject({ ok: false })
    expect((await boardFor('a-shop'))?.active).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: next.orderId, selfDelivery: false, dispatchProgress: 'uncovered' }),
    ]))
  })

  test('holds the tax rather than giving it to anybody', async () => {
    // California makes the marketplace the facilitator: the platform collects
    // it and remits it, so it is on the ledger and owned by nobody.
    //
    // 110 rather than 100 because tax is charged on the fees a customer pays
    // to receive the food as well as on the food - $10 of dish plus the $1
    // service fee, at 10%. Not on the tip, which is a gift rather than a
    // purchase.
    const { productId } = seedShop({ market_id: seedMarket({ default_tax_rate: 10 }) })

    const result = await placeOrder(order({ tipCents: 500 }, [{ productId, quantity: 1 }])) as any

    expect(result.pricing.taxCents).toBe(110)
    assertDatabaseHas('ledger_entries', { order_id: result.orderId, party_type: 'tax', kind: 'tax_collected', amount_cents: 110, description_key: 'party_tax' })
  })

  test('carves the tax out of the merchant on an inclusive market', async () => {
    // In Germany the tax is already inside the menu price, so adding a
    // tax_collected row without taking it back off the business would pay the
    // merchant money the tax office is owed.
    const { productId } = seedShop({
      market_id: seedMarket({ currency: 'eur', tax_mode: 'inclusive', default_tax_rate: 19 }),
    })

    const result = await placeOrder(order({}, [{ productId, quantity: 1 }])) as any

    assertDatabaseHas('ledger_entries', { order_id: result.orderId, party_type: 'business', kind: 'tax_withheld', description_key: 'tax_inside' })

    const withheld = database
      .connection()
      .query<{ amount_cents: number }, [number]>("SELECT amount_cents FROM ledger_entries WHERE order_id = ? AND kind = 'tax_withheld'")
      .get(result.orderId)

    expect(withheld!.amount_cents).toBeLessThan(0)
  })

  test('is written in the market\'s own currency', async () => {
    const { productId } = seedShop({ market_id: seedMarket({ currency: 'eur' }) })

    const result = await placeOrder(order({}, [{ productId, quantity: 1 }])) as any

    assertDatabaseHas('ledger_entries', { order_id: result.orderId, party_type: 'business', currency: 'eur' })
  })
})


describe('orders at a recorded business schedule', () => {
  test('rechecks the time when a quoted delivery crosses the closing boundary', async () => {
    const { businessId, productId } = seedShop({ offers_delivery: 1, delivery_radius_meters: 3000 })
    // A legacy merchant edit stored both sides as wall-clock minutes.
    database.seed('business_hours', [{ uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 4, opens_at: 1080, closes_at: 120, is_closed: 0 }])
    const input = order(confirmedDelivery(businessId), [{ productId, quantity: 1 }])

    expect(await previewOrder(input, new Date('2026-03-06T09:59:59Z'))).toMatchObject({ ok: true })
    expect(await placeOrder(input, new Date('2026-03-06T10:00:00Z'))).toMatchObject({ ok: false, code: 'order_closed' })
    assertDatabaseCount('orders', 0)

    const scheduledFor = '2026-03-13T01:30:00.000Z'
    const scheduled = { ...input, scheduledFor }
    const at = new Date('2026-03-06T10:00:00Z')
    const quote = await previewOrder(scheduled, at)
    const placed = await placeOrder(scheduled, at)
    expect(placed).toMatchObject({ ok: true, pricing: quote.ok && quote.pricing, scheduledFor })
    assertDatabaseHas('orders', { scheduled_for: scheduledFor, order_type: 'DELIVERY' })
  })

  test('a Los Angeles dish has the same opening and closing boundaries on the menu, quote and order', async () => {
    const { businessId, productId } = seedShop({ offers_delivery: 1, delivery_radius_meters: 3000 })
    database.seed('menu_availabilities', [{
      business_id: businessId, product_id: productId, windows: JSON.stringify([{ dayOfWeek: 4, opensAt: 660, closesAt: 720 }]),
    }])
    database.seed('business_hours', [{
      uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 4, opens_at: 480, closes_at: 1320, is_closed: 0,
    }])
    const input = order({}, [{ productId, quantity: 1 }])
    const times = [
      ['2026-03-05T18:59:00Z', false],
      ['2026-03-05T19:00:00Z', true],
      ['2026-03-05T20:00:00Z', false],
    ] as const

    for (const [time, available] of times) {
      const now = new Date(time)
      expect((await menuFor('a-shop', now))?.sections[0]?.items[0]?.availableAtMenuTime).toBe(available)
      expect((await businessBySlug('a-shop', now))?.menu[0]?.items[0]?.availableAtMenuTime).toBe(available)
      expect((await previewOrder(input, now)).ok).toBe(available)
      expect((await placeOrder(input, now)).ok).toBe(available)
    }

    const delivery = { ...input, ...confirmedDelivery(businessId), scheduledFor: '2026-03-05T19:30:00.000Z' }
    const before = new Date('2026-03-05T18:00:00Z')
    expect(await placeOrder(delivery, before)).toMatchObject({ ok: true, scheduledFor: delivery.scheduledFor })
    expect(await placeOrder({ ...delivery, scheduledFor: '2026-03-05T20:00:00.000Z' }, before))
      .toMatchObject({ ok: false, code: 'menu_item_time_unavailable' })
  })

  test('an overnight Berlin menu accepts both real occurrences of a repeated local time', async () => {
    const { businessId, productId } = seedShop({ market_id: seedMarket({ timezone: 'Europe/Berlin', currency: 'eur' }) })
    const { category_id } = database.connection().query<{ category_id: number }, [number]>('SELECT category_id FROM products WHERE id = ?').get(productId)!
    database.seed('business_hours', [{
      uuid: crypto.randomUUID(), business_id: businessId, day_of_week: 6, opens_at: 1320, closes_at: 1620, is_closed: 0,
    }])
    database.seed('menu_availabilities', [
      { business_id: businessId, category_id, windows: JSON.stringify([{ dayOfWeek: 6, opensAt: 1320, closesAt: 1590 }]) },
      { business_id: businessId, product_id: productId, windows: JSON.stringify([{ dayOfWeek: 0, opensAt: 120, closesAt: 165 }]) },
    ])
    const now = new Date('2026-10-24T18:00:00Z')
    const input = order({}, [{ productId, quantity: 1 }])
    for (const scheduledFor of ['2026-10-25T00:15:00.000Z', '2026-10-25T01:15:00.000Z']) {
      expect((await menuFor('a-shop', new Date(scheduledFor)))?.sections[0]?.items[0]?.availableAtMenuTime).toBe(true)
      expect(await placeOrder({ ...input, scheduledFor }, now)).toMatchObject({ ok: true, scheduledFor, timeZone: 'Europe/Berlin' })
    }
    const after = '2026-10-25T01:30:00.000Z'
    expect((await menuFor('a-shop', new Date(after)))?.sections[0]?.items[0]?.availableAtMenuTime).toBe(false)
    expect(await placeOrder({ ...input, scheduledFor: after }, now)).toMatchObject({ ok: false, code: 'menu_item_time_unavailable' })

    const spring = '2026-03-29T01:15:00.000Z'
    expect((await menuFor('a-shop', new Date(spring)))?.sections[0]?.items[0]?.availableAtMenuTime).toBe(false)
    expect(await placeOrder({ ...input, scheduledFor: spring }, new Date('2026-03-28T18:00:00Z')))
      .toMatchObject({ ok: false, code: 'order_time_unavailable' })
  })

  test('the published lunch and dinner shifts govern immediate and advance buyer orders', async () => {
    const { businessId, productId } = seedShop()
    const original = await updateHours('a-shop', { dayOfWeek: 4, opensAt: 660, closesAt: 840, isClosed: false })
    expect(original).toHaveProperty('day')
    if ('reason' in original)
      throw new Error(original.reason)
    expect(await updateHours('a-shop', {
      dayOfWeek: 4, revision: original.day.revision, isClosed: false,
      intervals: [{ opensAt: 660, closesAt: 840 }, { opensAt: 1020, closesAt: 1320 }],
    })).toMatchObject({ day: { isClosed: false } })

    const input = order({}, [{ productId, quantity: 1 }])
    const lunch = new Date('2026-03-05T19:00:00Z')
    const gap = new Date('2026-03-05T23:00:00Z')
    const dinner = new Date('2026-03-06T01:30:00Z')
    for (const when of [lunch, dinner]) {
      expect((await businessBySlug('a-shop', when))?.status.state).toBe('open')
      expect(await placeOrder(input, when)).toMatchObject({ ok: true })
    }

    expect((await businessBySlug('a-shop', gap))?.status.state).toBe('closed')
    expect(await previewOrder(input, gap)).toMatchObject({ ok: false, code: 'order_closed' })
    expect(await placeOrder(input, gap)).toMatchObject({ ok: false, code: 'order_closed' })
    expect(await placeOrder({ ...input, scheduledFor: '2026-03-05T23:45:00.000Z' }, gap))
      .toMatchObject({ ok: false, code: 'order_time_unavailable' })
    expect(await placeOrder({ ...input, scheduledFor: dinner.toISOString() }, gap))
      .toMatchObject({ ok: true, scheduledFor: dinner.toISOString() })
    assertDatabaseHas('orders', { business_id: businessId, scheduled_for: dinner.toISOString() })
    assertDatabaseCount('orders', 3)
  })

  test('reads new overnight edits identically for the listing and checkout', async () => {
    const { businessId, productId } = seedShop()
    expect(await updateHours('a-shop', { dayOfWeek: 4, opensAt: 1080, closesAt: 120, isClosed: false })).toMatchObject({ day: { isClosed: false } })
    const overnight = new Date('2026-03-06T09:00:00Z')
    const recorded = await orderSchedule(businessId, 'America/Los_Angeles', 20)
    const listing = await businessBySlug('a-shop', overnight)
    expect(listing?.hours).toEqual(recorded.hours)
    expect(listing?.status.state).toBe('open')
    expect(recorded.hours[0]).toMatchObject({ opensAt: 1080, closesAt: 1560 })
    const request = order({}, [{ productId, quantity: 1 }])
    expect(await previewOrder(request, overnight)).toMatchObject({ ok: true })
  })
})

describe('what the buyer tells the courier', () => {
  function deliveryShop() {
    return seedShop({ offers_delivery: 1, delivery_radius_meters: 8000, market_id: seedMarket({ default_tax_rate: 9.5 }) })
  }

  test('is saved with the order, apart from the note to the kitchen', async () => {
    const { businessId, productId } = deliveryShop()
    const result = await placeOrder(order({
      ...confirmedDelivery(businessId),
      notes: 'No onions',
      dropoffOption: 'hand',
      deliveryInstructions: 'Back house, gate code 2450',
      contactPhone: '+1 310 555 0142',
      giftMessage: 'Happy birthday, Max',
      giftRecipient: 'Max Ortega',
    }, [{ productId, quantity: 1 }])) as any

    expect(result.ok).toBe(true)
    assertDatabaseHas('orders', {
      id: result.orderId,
      special_instructions: 'No onions',
      dropoff_option: 'hand',
      delivery_instructions: 'Back house, gate code 2450',
      contact_phone: '+1 310 555 0142',
      delivery_speed: 'standard',
      priority_fee_cents: 0,
      gift_message: 'Happy birthday, Max',
      gift_recipient: 'Max Ortega',
    })
  })

  test('means nothing on an order nobody carries', async () => {
    const { productId } = seedShop()
    const result = await placeOrder(order({
      dropoffOption: 'hand', deliveryInstructions: 'Ring twice', contactPhone: '+1 310 555 0142', deliverySpeed: 'priority', giftRecipient: 'Max',
    }, [{ productId, quantity: 1 }])) as any

    expect(result.ok).toBe(true)
    expect(result.pricing.priorityFeeCents).toBe(0)
    assertDatabaseHas('orders', {
      id: result.orderId, dropoff_option: 'door', delivery_instructions: '', contact_phone: '', delivery_speed: 'standard', priority_fee_cents: 0, gift_recipient: '',
    })
  })

  test('priority is quoted, charged and ledgered to the courier', async () => {
    const { businessId, productId } = deliveryShop()
    const delivery = confirmedDelivery(businessId)
    const standard = await previewOrder(order(delivery, [{ productId, quantity: 2 }])) as any
    const quoted = await previewOrder(order({ ...delivery, deliverySpeed: 'priority' }, [{ productId, quantity: 2 }])) as any
    const result = await placeOrder(order({ ...delivery, deliverySpeed: 'priority' }, [{ productId, quantity: 2 }])) as any

    expect(quoted.pricing.priorityFeeCents).toBe(PRIORITY_FEE_CENTS)
    expect(quoted.pricing.deliveryFeeCents).toBe(standard.pricing.deliveryFeeCents + PRIORITY_FEE_CENTS)
    expect(result.pricing).toEqual(quoted.pricing)
    assertDatabaseHas('orders', {
      id: result.orderId, delivery_speed: 'priority', priority_fee_cents: PRIORITY_FEE_CENTS, delivery_fee: quoted.pricing.deliveryFeeCents,
    })

    const rows = database.connection()
      .query<{ party_type: string, kind: string, amount_cents: number }, [number]>('SELECT party_type, kind, amount_cents FROM ledger_entries WHERE order_id = ?')
      .all(result.orderId)

    expect(rows.find(row => row.kind === 'delivery_fee')).toMatchObject({ party_type: 'courier', amount_cents: quoted.pricing.deliveryFeeCents })
    expect(rows.reduce((sum, row) => sum + row.amount_cents, 0)).toBe(result.pricing.totalCents)
  })

  test('a forwarded tracking link shows where the order is, not the gate code', async () => {
    const { businessId, productId } = deliveryShop()
    const delivery = confirmedDelivery(businessId)
    const result = await placeOrder(order({
      ...delivery, deliveryInstructions: 'Gate code 2450', contactPhone: '+1 310 555 0142',
    }, [{ productId, quantity: 2 }])) as any

    const stranger = await trackOrder(result.trackingToken)
    const otherBrowser = await trackOrder(result.trackingToken, { visitorToken: 'someotherbrowser1234567', userId: null })
    const buyer = await trackOrder(result.trackingToken, { visitorToken: delivery.visitorToken, userId: null })

    for (const seen of [stranger, otherBrowser]) {
      expect(seen!.delivery).toEqual({ dropoffOption: 'door', instructions: '', phone: '', editable: false })
      expect(seen!.items).toEqual([{ name: 'A Dish', quantity: 2 }])
    }
    expect(buyer!.delivery).toEqual({ dropoffOption: 'door', instructions: 'Gate code 2450', phone: '+1 310 555 0142', editable: true })
    expect(Date.parse(buyer!.arrival!.latest)).toBeGreaterThan(Date.parse(buyer!.arrival!.earliest))
  })

  test('the buyer can correct it until it is handed over, and nobody else can', async () => {
    const { businessId, productId } = deliveryShop()
    const delivery = confirmedDelivery(businessId)
    const buyer = { visitorToken: delivery.visitorToken, userId: null }
    const result = await placeOrder(order(delivery, [{ productId, quantity: 1 }])) as any
    const change = { dropoffOption: 'hand', deliveryInstructions: '  Side door, the bell is broken  ', contactPhone: 'call me' }

    const refused = await updateTrackedDelivery(result.trackingToken, { visitorToken: 'someotherbrowser1234567', userId: null }, change)
    expect(refused).toMatchObject({ ok: false, status: 409 })
    assertDatabaseHas('orders', { id: result.orderId, dropoff_option: 'door', delivery_instructions: '' })

    const saved = await updateTrackedDelivery(result.trackingToken, buyer, change) as any
    expect(saved.ok).toBe(true)
    // A phone number that could not be one is dropped, not stored as text.
    expect(saved.data.delivery).toEqual({ dropoffOption: 'hand', instructions: 'Side door, the bell is broken', phone: '', editable: true })
    assertDatabaseHas('orders', { id: result.orderId, dropoff_option: 'hand', delivery_instructions: 'Side door, the bell is broken', contact_phone: '' })

    database.connection().query("UPDATE orders SET status = 'DELIVERED' WHERE id = ?").run(result.orderId)
    expect(await updateTrackedDelivery(result.trackingToken, buyer, { deliveryInstructions: 'Too late' })).toMatchObject({ ok: false, status: 409 })
    assertDatabaseHas('orders', { id: result.orderId, delivery_instructions: 'Side door, the bell is broken' })
    expect(await updateTrackedDelivery('deadbeefdeadbeefdeadbeef', buyer, change)).toMatchObject({ ok: false, status: 404 })
  })

  test('a pickup order has nothing for a courier to be told', async () => {
    const { productId } = seedShop()
    const result = await placeOrder(order({ visitorToken: 'pickupbuyerbrowser12345' }, [{ productId, quantity: 1 }])) as any
    const buyer = { visitorToken: 'pickupbuyerbrowser12345', userId: null }

    expect((await trackOrder(result.trackingToken, buyer))!.delivery).toBe(null)
    expect(await updateTrackedDelivery(result.trackingToken, buyer, { deliveryInstructions: 'x' })).toMatchObject({ ok: false, status: 409 })
  })
})

describe('the dishes a place sells most', () => {
  test('are counted from its own orders, and a new menu has none', async () => {
    const { businessId, productId } = seedShop()
    const { category_id: categoryId } = database.connection().query<{ category_id: number }, [number]>('SELECT category_id FROM products WHERE id = ?').get(productId)!
    const [quietId] = database.seed('products', [factory.product({ name: 'A Quiet Dish', price: 700, business_id: businessId, category_id: categoryId })])

    const before = (await menuFor('a-shop'))!.sections.flatMap(section => section.items)
    expect(before.some(item => item.popular)).toBe(false)

    await placeOrder(order({}, [{ productId, quantity: 2 }, { productId: quietId, quantity: 1 }]))

    const after = (await menuFor('a-shop'))!.sections.flatMap(section => section.items)
    expect(after.find(item => item.id === productId)!.popular).toBe(true)
    // One sale is an order, not a pattern.
    expect(after.find(item => item.id === quietId)!.popular).toBe(false)
  })
})

describe('a promo code', () => {
  function shopWithCode(coupon: Record<string, unknown> = {}, market: Record<string, unknown> = {}) {
    const shop = seedShop({ market_id: seedMarket({ default_tax_rate: 9.5, ...market }) })
    const [couponId] = database.seed('coupons', [{
      uuid: crypto.randomUUID(), business_id: shop.businessId, code: 'ASHOP10', status: 'Active', is_active: 1,
      discount_type: 'percentage', discount_value: 10, usage_count: 0, ...coupon,
    }])
    return { ...shop, couponId }
  }

  test('comes off the food, is saved with the order, and is counted once', async () => {
    const { productId, couponId } = shopWithCode()
    const quoted = await previewOrder(order({ promoCode: ' ashop10 ' }, [{ productId, quantity: 2 }])) as any
    const result = await placeOrder(order({ promoCode: 'ashop10' }, [{ productId, quantity: 2 }])) as any

    expect(quoted.pricing).toMatchObject({ subtotalCents: 2000, discountCents: 200, serviceFeeCents: 180 })
    expect(result.pricing).toEqual(quoted.pricing)
    assertDatabaseHas('orders', { id: result.orderId, subtotal_cents: 2000, discount_amount: 200, coupon_id: couponId, total_amount: quoted.pricing.totalCents })
    // A quote looks; only an order counts.
    assertDatabaseHas('coupons', { id: couponId, usage_count: 1 })

    const rows = database.connection()
      .query<{ party_type: string, kind: string, amount_cents: number }, [number]>('SELECT party_type, kind, amount_cents FROM ledger_entries WHERE order_id = ?')
      .all(result.orderId)
    expect(rows.find(row => row.kind === 'order_revenue')).toMatchObject({ party_type: 'business', amount_cents: 1800 })
    expect(rows.reduce((sum, row) => sum + row.amount_cents, 0)).toBe(result.pricing.totalCents)
  })

  test('is listed at checkout only when the restaurant says so and it works today', async () => {
    const { businessId, couponId } = shopWithCode({ min_order_amount: 1500, end_date: '2099-12-31' })
    const [otherId] = database.seed('businesses', [factory.business({ slug: 'other-shop', name: 'Other Shop', is_partner: 1 })])
    const listed = { status: 'Active', is_active: 1, discount_type: 'percentage', discount_value: 10, show_at_checkout: 1 }
    database.seed('coupons', [
      { ...listed, uuid: crypto.randomUUID(), business_id: otherId, code: 'OTHER10' },
      { ...listed, uuid: crypto.randomUUID(), business_id: businessId, code: 'OFF10', is_active: 0 },
      { ...listed, uuid: crypto.randomUUID(), business_id: businessId, code: 'OLD10', end_date: '2020-01-01' },
      { ...listed, uuid: crypto.randomUUID(), business_id: businessId, code: 'SOON10', start_date: '2099-01-01' },
      { ...listed, uuid: crypto.randomUUID(), business_id: businessId, code: 'GONE10', usage_limit: 2, usage_count: 2 },
    ])

    // A code the restaurant hands out itself is not shown to everyone.
    expect(await checkoutPromos('a-shop')).toEqual([])
    const update = await updateManagedPromo('a-shop', couponId, { showAtCheckout: true })
    expect(update).toMatchObject({ ok: true, data: { code: 'ASHOP10', showAtCheckout: true, active: true } })
    expect(await checkoutPromos('a-shop')).toEqual([
      { id: couponId, code: 'ASHOP10', type: 'percentage', value: 10, minimumCents: 1500, maxCents: null, endsOn: '2099-12-31' },
    ])
    expect(await checkoutPromos('no-such-shop')).toBeNull()
    expect(await updateManagedPromo('a-shop', couponId, {})).toMatchObject({ ok: false, status: 422 })
  })

  for (const [timezone, currency, day, opens, closes] of [
    ['Europe/Berlin', 'eur', '2026-03-29', '2026-03-28T23:00:00.000Z', '2026-03-29T22:00:00.000Z'],
    ['America/Los_Angeles', 'usd', '2026-03-08', '2026-03-08T08:00:00.000Z', '2026-03-09T07:00:00.000Z'],
  ]) {
    test(`lists and accepts a date-only offer through the last local minute in ${timezone}`, async () => {
      const { productId, couponId } = shopWithCode({ start_date: day, end_date: day, show_at_checkout: 1 }, { timezone, currency })
      const input = order({ promoCode: 'ASHOP10' }, [{ productId, quantity: 1 }])
      for (const now of [new Date(opens), new Date(Date.parse(closes) - 1)]) {
        expect(await checkoutPromos('a-shop', now)).toMatchObject([{ code: 'ASHOP10', endsOn: day }])
        expect(await previewOrder(input, now)).toMatchObject({ ok: true, pricing: { discountCents: 100 } })
      }
      for (const now of [new Date(Date.parse(opens) - 1), new Date(closes)]) {
        expect(await checkoutPromos('a-shop', now)).toEqual([])
        expect(await previewOrder(input, now)).toMatchObject({ ok: false, code: 'promo_invalid' })
      }
      expect(await placeOrder(input, new Date(Date.parse(closes) - 1))).toMatchObject({ ok: true, pricing: { discountCents: 100 } })
      expect(await placeOrder(input, new Date(closes))).toMatchObject({ ok: false, code: 'promo_invalid' })
      assertDatabaseHas('coupons', { id: couponId, usage_count: 1 })
    })
  }

  test('keeps a promo with an explicit deadline tied to that instant', async () => {
    const deadline = '2026-03-29T22:30:00.000Z'
    const { productId } = shopWithCode({ end_date: deadline, show_at_checkout: 1 }, { timezone: 'Europe/Berlin' })
    const input = order({ promoCode: 'ASHOP10' }, [{ productId, quantity: 1 }])
    expect(await checkoutPromos('a-shop', new Date(deadline))).toMatchObject([{ code: 'ASHOP10', endsOn: '2026-03-30' }])
    expect(await previewOrder(input, new Date(deadline))).toMatchObject({ ok: true, pricing: { discountCents: 100 } })
    const after = new Date(Date.parse(deadline) + 1)
    expect(await checkoutPromos('a-shop', after)).toEqual([])
    expect(await previewOrder(input, after)).toMatchObject({ ok: false, code: 'promo_invalid' })
  })

  test('from another restaurant, switched off, out of date or under its minimum is refused, and nothing is ordered', async () => {
    const { productId, businessId } = shopWithCode({ min_order_amount: 5000 })
    const [otherId] = database.seed('businesses', [factory.business({ slug: 'other-shop', name: 'Other Shop', is_partner: 1 })])
    database.seed('coupons', [
      { uuid: crypto.randomUUID(), business_id: otherId, code: 'OTHER10', status: 'Active', is_active: 1, discount_type: 'percentage', discount_value: 10 },
      { uuid: crypto.randomUUID(), business_id: businessId, code: 'OFF10', status: 'Active', is_active: 0, discount_type: 'percentage', discount_value: 10 },
      { uuid: crypto.randomUUID(), business_id: businessId, code: 'OLD10', status: 'Active', is_active: 1, discount_type: 'percentage', discount_value: 10, end_date: '2020-01-01T00:00:00.000Z' },
      { uuid: crypto.randomUUID(), business_id: null, code: 'NOBODY10', status: 'Active', is_active: 1, discount_type: 'percentage', discount_value: 10 },
    ])

    for (const [promoCode, reason] of [['OTHER10', /does not work/], ['OFF10', /does not work/], ['OLD10', /not valid right now/], ['NOBODY10', /does not work/], ['NEVER', /does not work/], ['ASHOP10', /at least 50\.00/]] as const) {
      const result = await placeOrder(order({ promoCode }, [{ productId, quantity: 1 }])) as any

      expect(result).toMatchObject({ ok: false, code: 'promo_invalid' })
      expect(result.reason).toMatch(reason)
    }
    assertDatabaseCount('orders', 0)
  })

  test('with one use left is not given to two orders', async () => {
    const { productId, couponId } = shopWithCode({ usage_limit: 1 })

    const first = await placeOrder(order({ promoCode: 'ASHOP10' }, [{ productId, quantity: 1 }])) as any
    const second = await placeOrder(order({ promoCode: 'ASHOP10' }, [{ productId, quantity: 1 }])) as any

    expect(first.ok).toBe(true)
    expect(second).toMatchObject({ ok: false, code: 'promo_invalid' })
    expect(second.reason).toMatch(/as often as it allows/)
    assertDatabaseHas('coupons', { id: couponId, usage_count: 1 })
    assertDatabaseCount('orders', 1)
  })
})

describe('a tip for the kitchen', () => {
  test('is the business\'s own line on the ledger, and survives as its own figure on the order', async () => {
    const { businessId, productId } = seedShop({ market_id: seedMarket({ default_tax_rate: 9.5 }) })
    const result = await placeOrder(order({ storeTipCents: 200 }, [{ productId, quantity: 1 }])) as any

    expect(result.pricing.storeTipCents).toBe(200)
    assertDatabaseHas('orders', { id: result.orderId, store_tip_cents: 200, tip_amount: 0 })

    const rows = database.connection()
      .query<{ party_type: string, party_id: number, kind: string, amount_cents: number, description_key: string }, [number]>('SELECT party_type, party_id, kind, amount_cents, description_key FROM ledger_entries WHERE order_id = ?')
      .all(result.orderId)
    expect(rows.filter(row => row.kind === 'order_revenue').map(row => [row.party_id, row.amount_cents, row.description_key]))
      .toEqual([[businessId, 1000, 'food_and_drink'], [businessId, 200, 'kitchen_tip']])
    expect(rows.reduce((sum, row) => sum + row.amount_cents, 0)).toBe(result.pricing.totalCents)
  })
})

describe('the pins a buyer places for the courier', () => {
  test('guide the courier to the door, and decide nothing about the fee', async () => {
    const { businessId, productId } = seedShop({ offers_delivery: 1, delivery_radius_meters: 8000, market_id: seedMarket({ default_tax_rate: 9.5 }) })
    const delivery = confirmedDelivery(businessId)
    const plain = await previewOrder(order(delivery, [{ productId, quantity: 1 }])) as any
    const pins = {
      // About thirty metres from the verified point.
      dropoff: { latitude: 34.02477, longitude: -118.4912 },
      entrance: { latitude: 34.0246, longitude: -118.49105 },
      // Two kilometres away: not a pin for this address, whatever it says.
      parking: { latitude: 34.0445, longitude: -118.4912 },
    }
    const result = await placeOrder(order({ ...delivery, pins, paymentPreference: 'wallet' }, [{ productId, quantity: 1 }])) as any

    expect(result.ok).toBe(true)
    expect(result.pricing).toEqual(plain.pricing)

    const saved = database.connection()
      .query<Record<string, unknown>, [number]>('SELECT delivery_latitude, dropoff_pin_latitude, dropoff_pin_longitude, delivery_pins, payment_preference FROM orders WHERE id = ?')
      .get(result.orderId)!
    expect(saved.delivery_latitude).toBe(34.0245)
    expect(saved.dropoff_pin_latitude).toBe(34.02477)
    expect(saved.dropoff_pin_longitude).toBe(-118.4912)
    expect(JSON.parse(String(saved.delivery_pins))).toEqual({ entrance: [34.0246, -118.49105] })
    expect(saved.payment_preference).toBe('wallet')
  })

  test('mean nothing without a verified address to be near', async () => {
    const { productId } = seedShop()
    const result = await placeOrder(order({ pins: { dropoff: { latitude: 34.0245, longitude: -118.4912 } } }, [{ productId, quantity: 1 }])) as any

    assertDatabaseHas('orders', { id: result.orderId, dropoff_pin_latitude: null, delivery_pins: '{}', payment_preference: 'card' })
  })
})
