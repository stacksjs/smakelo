import { describe, expect, test } from 'bun:test'
import { decideAdminOrderIssue, listOrderIssues, openAdminOrderIssues, reportOrderIssue } from '../../app/Actions/Order/issues'
import { buyerKitchenThread, merchantKitchenThread, sendBuyerKitchenMessage, sendMerchantKitchenMessage } from '../../app/Actions/Order/merchant-messages'
import { buildReorderCart, recentReorderShortcuts } from '../../app/Actions/Order/reorder'
import { orderSubstitutionsFor, proposeSubstitution, respondToSubstitution } from '../../app/Actions/Order/substitutions'
import { prepareNativePaymentSheet } from '../../app/Actions/Payment/native-wallet'
import { customerForVisitor } from '../../app/Actions/Visitor/identity'
import { assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

async function seedBuyerOrder(opts: {
  status?: string
  orderType?: 'DELIVERY' | 'PICKUP'
  subtotalCents?: number
  taxCents?: number
  deliveryFee?: number
  serviceFee?: number
  tipAmount?: number
  secondItemQuantity?: number
  discountCents?: number
  taxInclusive?: boolean
} = {}) {
  const visitorToken = `visitor${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
  const [marketId] = database.seed('markets', [factory.market({ slug: `sm-${Math.random().toString(36).slice(2, 6)}` })])
  const customerId = await customerForVisitor(visitorToken, 'Test Diner')
  if (!customerId)
    throw new Error('Failed to create test customer')
  const slug = `cafe-${Math.random().toString(36).slice(2, 8)}`
  const [businessId] = database.seed('businesses', [factory.business({
    slug,
    name: 'Neighborhood Kitchen',
    is_partner: 1,
    offers_delivery: 1,
    market_id: marketId,
  })])
  const [categoryId] = database.seed('categories', [{
    uuid: crypto.randomUUID(),
    business_id: businessId,
    name: 'Mains',
    slug: `mains-${Math.random().toString(36).slice(2, 6)}`,
    display_order: 1,
  }])
  const [prodA, prodB, prodOut] = database.seed('products', [
    factory.product({
      business_id: businessId,
      category_id: categoryId,
      name: 'Spicy Ramen',
      price: 1600,
      is_available: 1,
    }),
    factory.product({
      business_id: businessId,
      category_id: categoryId,
      name: 'Miso Soup',
      price: 1100,
      is_available: 1,
    }),
    factory.product({
      business_id: businessId,
      category_id: categoryId,
      name: 'Sold Out Special',
      price: 1400,
      is_available: 0,
    }),
  ])

  const subtotal = opts.subtotalCents ?? 3000
  const tax = opts.taxCents ?? 270
  const deliveryFee = opts.deliveryFee ?? 400
  const serviceFee = opts.serviceFee ?? 100
  const tipAmount = opts.tipAmount ?? 300
  const discount = opts.discountCents ?? 0
  const total = subtotal - discount + (opts.taxInclusive ? 0 : tax) + deliveryFee + serviceFee + tipAmount
  const trackingToken = crypto.randomUUID().replace(/-/g, '').slice(0, 24)
  const orderUuid = crypto.randomUUID()

  const [orderId] = database.seed('orders', [{
    uuid: orderUuid,
    business_id: businessId,
    customer_id: customerId,
    status: opts.status ?? 'DELIVERED',
    order_type: opts.orderType ?? 'DELIVERY',
    subtotal_cents: subtotal,
    tax_amount: tax,
    delivery_fee: deliveryFee,
    service_fee_cents: serviceFee,
    tip_amount: tipAmount,
    total_amount: total,
    discount_amount: discount,
    currency: 'usd',
    tracking_token: trackingToken,
    delivery_address: '120 Ocean Ave',
  }])

  const [itemA, itemOut] = database.seed('order_items', [
    {
      order_id: orderId,
      product_id: prodA,
      product_name: 'Spicy Ramen',
      price: 1600,
      quantity: 1,
      special_instructions: 'Extra scallions',
    },
    {
      order_id: orderId,
      product_id: prodOut,
      product_name: 'Sold Out Special',
      price: 1400,
      quantity: opts.secondItemQuantity ?? 1,
      special_instructions: '',
    },
  ])

  return {
    visitorToken,
    buyer: { visitorToken, userId: null },
    customerId: customerId!,
    businessId: businessId!,
    slug,
    orderId: orderId!,
    orderUuid,
    trackingToken,
    prodA: prodA!,
    prodB: prodB!,
    itemA: itemA!,
    itemOut: itemOut!,
  }
}

describe('one-tap reorder', () => {
  test('reconstructs available lines and flags unavailable items cleanly', async () => {
    const seeded = await seedBuyerOrder()
    const result = await buildReorderCart(seeded.orderId, seeded.buyer)

    expect(result.ok).toBe(true)
    if (!result.ok)
      return

    expect(result.businessSlug).toBe(seeded.slug)
    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.name).toBe('Spicy Ramen')
    expect(result.lines[0]?.notes).toBe('Extra scallions')
    expect(result.unavailableItems).toHaveLength(1)
    expect(result.unavailableItems[0]?.name).toBe('Sold Out Special')
    expect(result.estimatedSubtotalCents).toBe(1600)
  })

  test('lists recent delivered orders for quick reorder shortcuts', async () => {
    const seeded = await seedBuyerOrder({ status: 'DELIVERED' })
    const shortcuts = await recentReorderShortcuts(seeded.buyer)

    expect(shortcuts).toHaveLength(1)
    expect(shortcuts[0]?.orderId).toBe(seeded.orderId)
    expect(shortcuts[0]?.itemSummary).toContain('Spicy Ramen')
  })

  test('blocks another buyer from reordering an order they do not own', async () => {
    const seeded = await seedBuyerOrder()
    const res = await buildReorderCart(seeded.orderId, { visitorToken: 'someone-else', userId: null })
    expect(res.ok).toBe(false)
    if (!res.ok)
      expect(res.status).toBe(403)
  })
})

describe('self-serve partial refunds and issue resolution', () => {
  test('auto-approves a missing item partial refund with proportional tax and merchant fault ledger entry', async () => {
    const seeded = await seedBuyerOrder({ status: 'DELIVERED', subtotalCents: 3000, taxCents: 300 })

    const res = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: seeded.itemA, quantity: 1 }],
      description: 'Ramen was missing from the bag.',
    })

    expect(res.ok).toBe(true)
    if (!res.ok)
      return

    expect(res.issue.faultParty).toBe('merchant')
    expect(res.issue.resolutionType).toBe('refund')
    expect(res.issue.status).toBe('auto_approved')
    expect(res.issue.refundConfirmed).toBe(false)
    expect(res.issue.taxRefundCents).toBe(137) // 1600 / 3500 taxable cents * 300
    expect(res.issue.approvedCents).toBe(1737)

    assertDatabaseHas('ledger_entries', {
      order_id: seeded.orderId,
      party_type: 'business',
      kind: 'refund',
      amount_cents: -1737,
    })

    const listed = await listOrderIssues(seeded.trackingToken, seeded.buyer)
    expect(listed.ok).toBe(true)
    if (listed.ok)
      expect(listed.issues).toHaveLength(1)
  })

  test('lists reportable lines for the buyer and credits the selected quantities across lines', async () => {
    const seeded = await seedBuyerOrder({ subtotalCents: 5800, taxCents: 0, secondItemQuantity: 3 })

    const denied = await listOrderIssues(seeded.trackingToken, { visitorToken: 'another-buyer', userId: null })
    expect(denied).toMatchObject({ ok: false, status: 403 })
    const listed = await listOrderIssues(seeded.trackingToken, seeded.buyer)
    expect(listed).toMatchObject({
      ok: true,
      canReport: true,
      reorderOrderId: seeded.orderId,
      reportableItems: [
        { id: seeded.itemA, name: 'Spicy Ramen', quantity: 1 },
        { id: seeded.itemOut, name: 'Sold Out Special', quantity: 3 },
      ],
    })

    const result = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: seeded.itemOut, quantity: 2 }, { orderItemId: seeded.itemA, quantity: 1 }],
      preferCredit: true,
    })
    expect(result).toMatchObject({ ok: true, issue: { status: 'credit_issued', approvedCents: 4400 } })
  })

  test('rejects malformed, duplicate, and foreign line selections without creating a claim', async () => {
    const seeded = await seedBuyerOrder({ secondItemQuantity: 3 })
    const other = await seedBuyerOrder()
    const invalidSelections = [
      [{ orderItemId: seeded.itemOut, quantity: 1.5 }],
      [{ orderItemId: seeded.itemOut, quantity: 4 }],
      [{ orderItemId: seeded.itemOut, quantity: 0 }],
      [{ orderItemId: seeded.itemOut, quantity: 1 }, { orderItemId: seeded.itemOut, quantity: 1 }],
      [{ orderItemId: seeded.itemOut, quantity: 1 }, { orderItemId: other.itemA, quantity: 1 }],
    ]
    for (const affectedItems of invalidSelections) {
      const result = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
        category: 'wrong_item',
        affectedItems,
        preferCredit: true,
      })
      expect(result).toMatchObject({ ok: false, status: 422 })
    }
    expect(await listOrderIssues(seeded.trackingToken, seeded.buyer)).toMatchObject({ ok: true, issues: [] })
  })

  test('reserves each ordered unit at most once when competing reports arrive together', async () => {
    const seeded = await seedBuyerOrder({ subtotalCents: 5800, taxCents: 0, secondItemQuantity: 3 })
    const report = (quantity: number) => reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: seeded.itemOut, quantity }],
      preferCredit: true,
    })

    const competing = await Promise.all([report(2), report(2)])
    expect(competing.filter(result => result.ok)).toHaveLength(1)
    expect(competing.find(result => !result.ok)).toMatchObject({ status: 409 })
    expect(await report(1)).toMatchObject({ ok: true, issue: { approvedCents: 1400 } })
    expect(await report(1)).toMatchObject({ ok: false, status: 409 })
  })

  test('allocates the discount and inclusive tax once across sequential damaged-item reports', async () => {
    const seeded = await seedBuyerOrder({ taxInclusive: true, taxCents: 479, discountCents: 500 })
    const report = (orderItemId: number) => reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'damaged_in_transit',
      affectedItems: [{ orderItemId, quantity: 1 }],
      preferCredit: true,
    })

    const first = await report(seeded.itemA)
    expect(first).toMatchObject({ ok: true, issue: { approvedCents: 1733, feeRefundCents: 400, taxRefundCents: 277 } })
    const second = await report(seeded.itemOut)
    expect(second).toMatchObject({ ok: true, issue: { approvedCents: 1167, feeRefundCents: 0, taxRefundCents: 186 } })
  })

  test('issues instant store credit when buyer prefers credit', async () => {
    const seeded = await seedBuyerOrder({ status: 'DELIVERED', subtotalCents: 3000, taxCents: 0 })

    const res = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'cold_or_late',
      preferCredit: true,
    })

    expect(res.ok).toBe(true)
    if (!res.ok)
      return

    expect(res.issue.resolutionType).toBe('credit')
    expect(res.issue.status).toBe('credit_issued')
    expect(res.issue.approvedCents).toBe(750) // 25% of 3000

    assertDatabaseHas('store_credits', {
      customer_id: seeded.customerId,
      order_id: seeded.orderId,
      amount_cents: 750,
    })

    expect(await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'cold_or_late',
      preferCredit: true,
    })).toMatchObject({ ok: false, status: 409 })

    const rest = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: seeded.itemA }, { orderItemId: seeded.itemOut }],
      preferCredit: true,
    })
    expect(rest).toMatchObject({ ok: true, issue: { status: 'credit_issued', approvedCents: 2250 } })
    if (rest.ok) {
      const row = database.connection().query('SELECT affected_items_json FROM order_issues WHERE id = ?')
        .get(rest.issue.id) as { affected_items_json: string }
      expect(JSON.parse(row.affected_items_json)).toEqual([
        { orderItemId: seeded.itemA, quantity: 1, cents: 1200 },
        { orderItemId: seeded.itemOut, quantity: 1, cents: 1050 },
      ])
    }
  })

  test('routes high-velocity repeat claims to manual review and allows admin resolution', async () => {
    const seeded = await seedBuyerOrder({ status: 'DELIVERED', subtotalCents: 3000, taxCents: 0 })

    // Seed 3 prior claims in the last 30 days to trigger risk score >= 55
    for (let i = 0; i < 3; i++) {
      database.seed('order_issues', [{
        uuid: crypto.randomUUID(),
        order_id: seeded.orderId,
        customer_id: seeded.customerId,
        category: 'cold_or_late',
        requested_cents: 100,
        approved_cents: 100,
        status: 'credit_issued',
        resolution_type: 'credit',
        fault_party: 'platform',
        created_at: new Date().toISOString(),
      }])
    }

    const flagged = await reportOrderIssue(seeded.trackingToken, seeded.buyer, {
      category: 'missing_item',
      affectedItems: [{ orderItemId: seeded.itemA, quantity: 1 }],
    })

    expect(flagged.ok).toBe(true)
    if (!flagged.ok)
      return

    expect(flagged.issue.resolutionType).toBe('pending_review')
    expect(flagged.issue.status).toBe('needs_review')
    expect(flagged.issue.approvedCents).toBe(0)

    const pending = await openAdminOrderIssues()
    expect(pending.some(i => i.id === flagged.issue.id)).toBe(true)

    expect(await decideAdminOrderIssue(flagged.issue.id, 'approve')).toMatchObject({ ok: false })
    assertDatabaseHas('order_issues', { id: flagged.issue.id, status: 'needs_review' })

    const resolved = await decideAdminOrderIssue(flagged.issue.id, 'approve_credit')
    expect(resolved.ok).toBe(true)
    if (resolved.ok) {
      expect(resolved.issue.status).toBe('credit_issued')
      expect(resolved.issue.approvedCents).toBe(1600)
    }
  })
})

describe('kitchen out-of-stock substitutions', () => {
  test('proposes a cheaper replacement and issues instant wallet credit for the difference on accept', async () => {
    const seeded = await seedBuyerOrder({ status: 'PROCESSING' })

    const proposed = await proposeSubstitution({
      businessSlug: seeded.slug,
      orderId: seeded.orderId,
      orderItemId: seeded.itemA,
      replacementProductId: seeded.prodB,
      note: 'Out of spicy broth, can swap to Miso Soup',
    })

    expect(proposed.ok).toBe(true)
    if (!proposed.ok)
      return

    expect(proposed.substitution.deltaCents).toBe(-500)
    expect(proposed.substitution.status).toBe('proposed')

    const accepted = await respondToSubstitution(seeded.trackingToken, seeded.buyer, proposed.substitution.uuid, true)
    expect(accepted.ok).toBe(true)
    if (!accepted.ok)
      return

    expect(accepted.substitution.status).toBe('accepted')
    expect(accepted.creditIssuedCents).toBe(500)

    assertDatabaseHas('order_items', { id: seeded.itemA, product_id: seeded.prodB, product_name: 'Miso Soup' })
    assertDatabaseHas('store_credits', { customer_id: seeded.customerId, amount_cents: 500 })

    const list = await orderSubstitutionsFor(seeded.orderId)
    expect(list).toHaveLength(1)
  })

  test('supports single-item 86 removal without cancelling the entire order', async () => {
    const seeded = await seedBuyerOrder({ status: 'PENDING' })

    const proposed = await proposeSubstitution({
      businessSlug: seeded.slug,
      orderId: seeded.orderId,
      orderItemId: seeded.itemA,
      replacementProductId: null,
      note: 'Sold out for tonight',
    })

    expect(proposed.ok).toBe(true)
    if (!proposed.ok)
      return

    const accepted = await respondToSubstitution(seeded.trackingToken, seeded.buyer, proposed.substitution.uuid, true)
    expect(accepted.ok).toBe(true)
    if (!accepted.ok)
      return

    expect(accepted.substitution.status).toBe('removed')
    expect(accepted.creditIssuedCents).toBe(1600)
  })
})

describe('buyer-to-kitchen live messaging', () => {
  test('exchanges messages between buyer and kitchen while order is active', async () => {
    const seeded = await seedBuyerOrder({ status: 'PROCESSING' })

    const sent = await sendBuyerKitchenMessage(seeded.trackingToken, seeded.buyer, 'Please keep peanuts off the side salad.')
    expect(sent.ok).toBe(true)
    if (sent.ok)
      expect(sent.data.messages).toHaveLength(1)

    const reply = await sendMerchantKitchenMessage(seeded.slug, seeded.orderId, 'Got it, peanut-free prep noted!')
    expect(reply.ok).toBe(true)
    if (reply.ok)
      expect(reply.data.messages).toHaveLength(2)

    const buyerView = await buyerKitchenThread(seeded.trackingToken, seeded.buyer)
    const merchantView = await merchantKitchenThread(seeded.slug, seeded.orderId)
    expect(buyerView.ok).toBe(true)
    expect(merchantView.ok).toBe(true)
    if (buyerView.ok)
      expect(buyerView.data.messages[1]?.sender).toBe('merchant')
  })
})

describe('native Apple Pay and Google Pay payment sheet', () => {
  test('builds an itemized native PaymentSheet payload using sandbox checkout provider', async () => {
    const seeded = await seedBuyerOrder({ status: 'PENDING' })

    const mockProvider = async () => ({
      publishableKey: 'pk_test_tipami_native',
      create: async (order: { id: number, uuid: string, total_amount: number, currency: string }) => ({
        id: 'pi_test_native_123',
        livemode: false,
        amount: order.total_amount,
        amount_received: 0,
        currency: order.currency.toLowerCase(),
        metadata: { orderId: String(order.id), orderUuid: order.uuid },
        status: 'requires_payment_method' as const,
        client_secret: 'pi_test_native_123_secret_abc',
      }),
      retrieve: async () => ({
        id: 'pi_test_native_123',
        livemode: false,
        amount: 4070,
        amount_received: 0,
        currency: 'usd',
        metadata: { orderId: String(seeded.orderId), orderUuid: seeded.orderUuid },
        status: 'requires_payment_method' as const,
        client_secret: 'pi_test_native_123_secret_abc',
      }),
    })

    const res = await prepareNativePaymentSheet(seeded.orderId, seeded.buyer, mockProvider)
    expect(res.ok).toBe(true)
    if (!res.ok)
      return

    expect(res.sheet.clientSecret).toBe('pi_test_native_123_secret_abc')
    expect(res.sheet.publishableKey).toBe('pk_test_tipami_native')
    expect(res.sheet.countryCode).toBe('US')
    expect(res.sheet.currencyCode).toBe('USD')
    expect(res.sheet.lineItems.some(l => l.label.includes('100% to courier'))).toBe(true)
  })
})
