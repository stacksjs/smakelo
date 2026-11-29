import { describe, expect, test } from 'bun:test'
import { freezeDineBill, tableBill } from '../../app/Actions/Dine/bill'
import { beginDinePayment, dinePaymentStatus, recordDinePayment } from '../../app/Actions/Dine/billing'
import type { DinePaymentProvider } from '../../app/Actions/Dine/billing'
import type { DineRefundProvider } from '../../app/Actions/Dine/refunds'
import { allocateDineRefund } from '../../app/Actions/Dine/refund-allocation'
import { marketplaceDineRefunds, recheckDineRefund, reconcileDineShareRefund, recordDineRefundEvent, requestDineRefund, restaurantDinePayments } from '../../app/Actions/Dine/refunds'
import { advanceOrder } from '../../app/Actions/Merchant/board'
import { sessionForToken } from '../../app/Actions/Dine/tables'
import { outstandingBalances, recordPayout, statementFor } from '../../app/Actions/Money/statements'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()
const buyer = { visitorToken: 'dinetestfixturebuyer001', userId: null }
const otherBuyer = { visitorToken: 'dinetestfixturebuyer002', userId: null }

async function seedTable(roundStatus = 'DELIVERED') {
  const [marketId] = database.seed('markets', [factory.market()])
  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'bills-test-kitchen', market_id: marketId, is_partner: 1, offers_dine_in: 1,
  })])
  const code = crypto.randomUUID().replaceAll('-', '')
  const otherCode = crypto.randomUUID().replaceAll('-', '')
  database.seed('tables', [
    { business_id: businessId, label: '1', seats: 2, qr_token: code, is_active: 1 },
    { business_id: businessId, label: '2', seats: 2, qr_token: otherCode, is_active: 1 },
  ])
  const session = (await sessionForToken(code))!
  const tabId = session.tab.id
  const [orderId] = database.seed('orders', [{
    business_id: businessId, table_id: session.table.id, tab_id: tabId, order_type: 'DINE_IN',
    status: roundStatus, currency: 'usd', total_amount: 2001, subtotal_cents: 2001,
  }])
  return { code, otherCode, tabId, orderId, businessId }
}

type Checkout = Parameters<typeof recordDinePayment>[0]

function stripeFixture() {
  let created = 0
  let session: Checkout
  const provider: DinePaymentProvider = {
    async create(share) {
      created++
      return session = {
        id: `cs_test_tab${share.share_number}`,
        client_reference_id: share.uuid,
        metadata: { tipamiDineAttempt: share.checkout_attempt! },
        livemode: false,
        mode: 'payment',
        status: 'open',
        payment_status: 'unpaid',
        amount_total: share.amount_cents,
        currency: share.currency,
        payment_intent: null,
        url: 'https://checkout.stripe.com/test',
      }
    },
    async retrieve() { return session },
  }
  return {
    load: async () => provider,
    created: () => created,
    paid(): Checkout {
      const paymentIntent = {
        id: `pi_${session.id}`, amount: session.amount_total, amount_received: session.amount_total,
        currency: session.currency, status: 'succeeded', livemode: false,
      } as Checkout['payment_intent']

      return session = { ...session, status: 'complete', payment_status: 'paid', payment_intent: paymentIntent }
    },
  }
}

function originalLedger(orderId: number, businessId: number, cents = 2001) {
  database.seed('ledger_entries', [
    { party_type: 'business', party_id: businessId, kind: 'order_revenue', amount_cents: cents - 100 },
    { party_type: 'business', party_id: businessId, kind: 'tax_withheld', amount_cents: -200 },
    { party_type: 'platform', party_id: 0, kind: 'service_fee', amount_cents: 50 },
    { party_type: 'tax', party_id: 0, kind: 'tax_collected', amount_cents: 200 },
    { party_type: 'courier', party_id: 0, kind: 'tip', amount_cents: 50 },
  ].map(row => ({
    ...row, uuid: crypto.randomUUID(), order_id: orderId, currency: 'usd', description: row.kind, external_reference: '',
  })))
}

async function payTwoShares(code: string, tabId: number) {
  const checkouts: Checkout[] = []
  for (const [index, diner] of [buyer, otherBuyer].entries()) {
    const stripe = stripeFixture()
    await beginDinePayment(code, tabId, index + 1, diner, 'en', stripe.load)
    const checkout = stripe.paid()
    await recordDinePayment(checkout)
    checkouts.push(checkout)
  }
  return checkouts
}

type ProviderRefund = Awaited<ReturnType<DineRefundProvider['create']>>

function refundFixture(checkout: Checkout) {
  let created = 0
  let saved: ProviderRefund | undefined
  const provider: DineRefundProvider = {
    async checkout() { return checkout },
    async refunds() { return saved ? [saved] : [] },
    async create(paymentId, amount, reference) {
      created++
      return saved = {
        id: 're_share', amount, currency: 'usd', payment_intent: paymentId, status: 'pending',
        metadata: { tipamiDineRefund: reference },
      }
    },
  }
  return {
    provider,
    load: async () => provider,
    created: () => created,
    result: () => saved!,
    finish() { saved!.status = 'succeeded' },
  }
}

describe('dine-in bill settlement', () => {
  test('only the right table can freeze the bill after service', async () => {
    const { code, otherCode, tabId, orderId } = await seedTable('SHIPPED')
    expect(await freezeDineBill(otherCode, tabId)).toEqual({ ok: false, reason: 'table_not_found' })
    expect(await freezeDineBill(code, tabId)).toEqual({ ok: false, reason: 'rounds_unserved' })
    assertDatabaseCount('dine_tab_shares', 0)
    expect((await advanceOrder(orderId, 'DELIVERED')).ok).toBe(true)

    const attempts = await Promise.all([freezeDineBill(code, tabId), freezeDineBill(code, tabId)])
    expect(attempts[0]).toEqual(attempts[1])
    expect(attempts[0]).toMatchObject({ ok: true, bill: { totalCents: 2001, paidCents: 0 } })
    expect(await tableBill(otherCode, tabId)).toBeNull()
    expect((await sessionForToken(code))?.tab).toMatchObject({ id: tabId, status: 'awaiting_payment' })
    assertDatabaseCount('dine_tab_shares', 1)
  })

  test('a second buyer cannot claim the same active Stripe checkout', async () => {
    const { code, tabId } = await seedTable()
    await freezeDineBill(code, tabId)
    const stripe = stripeFixture()

    const first = await beginDinePayment(code, tabId, 1, buyer, 'en', stripe.load)
    expect(first).toEqual({ status: 201, checkoutUrl: 'https://checkout.stripe.com/test' })
    expect(await beginDinePayment(code, tabId, 1, buyer, 'en', stripe.load)).toEqual(first)
    expect(await beginDinePayment(code, tabId, 1, otherBuyer, 'en', stripe.load)).toEqual({
      status: 409, reason: 'share_claimed',
    })
    expect(stripe.created()).toBe(1)
  })

  test('only exact sandbox payment proof closes the tab and replay cannot charge twice', async () => {
    const { code, tabId } = await seedTable()
    await freezeDineBill(code, tabId)
    const stripe = stripeFixture()
    await beginDinePayment(code, tabId, 1, buyer, 'en', stripe.load)
    const paid = stripe.paid()
    expect(await recordDinePayment({ ...paid, livemode: true })).toBeNull()
    expect(await recordDinePayment({ ...paid, amount_total: 2000 })).toBeNull()
    expect(await recordDinePayment({ ...paid, metadata: { tipamiDineAttempt: 'another-attempt' } })).toBeNull()
    assertDatabaseHas('tabs', { id: tabId, paid_cents: 0, status: 'awaiting_payment' })

    const confirmations = await Promise.all([recordDinePayment(paid), recordDinePayment(paid)])
    expect(confirmations[0]).toEqual(confirmations[1])
    expect(confirmations[0]).toMatchObject({ totalCents: 2001, paidCents: 2001, shares: [{ paid: true }] })
    assertDatabaseHas('tabs', { id: tabId, paid_cents: 2001, status: 'closed' })
    expect((await sessionForToken(code))?.tab.id).not.toBe(tabId)
  })

  test('a paid share leaves the remainder owing until the last diner pays', async () => {
    const { code, tabId, orderId, businessId } = await seedTable()
    database.seed('ledger_entries', [{
      uuid: crypto.randomUUID(), order_id: orderId, party_type: 'courier', party_id: 0,
      kind: 'tip', amount_cents: 200, currency: 'usd', description: 'Tip', external_reference: '',
    }])
    const bill = await freezeDineBill(code, tabId, { mode: 'even', diners: 2 })
    expect(bill).toMatchObject({ ok: true, bill: { shares: [{amountCents:1001}, {amountCents:1000}] } })
    const first = stripeFixture()
    const second = stripeFixture()
    await beginDinePayment(code, tabId, 1, buyer, 'en', first.load)
    await beginDinePayment(code, tabId, 2, otherBuyer, 'en', second.load)
    await recordDinePayment(first.paid())
    assertDatabaseHas('tabs', { id: tabId, paid_cents: 1001, status: 'awaiting_payment' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'tip', party_type: 'courier', party_id: 0 })
    expect(await dinePaymentStatus('cs_test_tab1', otherBuyer)).toBeNull()
    expect(await dinePaymentStatus('cs_test_tab1', buyer)).toMatchObject({ status: 'paid', reviewPath: null })

    await recordDinePayment(second.paid())
    await recordDinePayment(second.paid())
    assertDatabaseHas('tabs', { id: tabId, paid_cents: 2001, status: 'closed' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'tip', party_type: 'business', party_id: businessId, amount_cents: 200, description_key: 'dine_staff_tip' })
    assertDatabaseCount('ledger_entries', 1)
    expect(await dinePaymentStatus('cs_test_tab1', buyer)).toMatchObject({ status: 'paid', reviewPath: '/places/bills-test-kitchen#reviews' })
  })

  test('allocates a served round including tax, fees and tip to the assigned dishes', async () => {
    const { code, tabId, orderId, businessId } = await seedTable()
    const [productId] = database.seed('products', [factory.product({ business_id: businessId })])
    const [main, sides] = database.seed('order_items', [
      { order_id: orderId, product_id: productId, quantity: 1, price: 1000 },
      { order_id: orderId, product_id: productId, quantity: 2, price: 250 },
    ])

    expect(await freezeDineBill(code, tabId, {
      mode: 'by_item', diners: 2, assignments: [{ itemId: main, diner: 1 }, { itemId: main, diner: 2 }],
    })).toEqual({ ok: false, reason: 'invalid_split' })
    expect(await freezeDineBill(code, tabId, {
      mode: 'by_item', diners: 2, assignments: [{ itemId: main, diner: 1 }, { itemId: sides, diner: 2 }],
    })).toMatchObject({ ok: true, bill: { totalCents: 2001, shares: [
      { amountCents: 1334, itemIds: [main] }, { amountCents: 667, itemIds: [sides] },
    ] } })
  })

})

describe('dine-in share refunds', () => {
  test('reconciles one delayed refund once while the other receipt and settled bill stay paid', async () => {
    const { code, tabId, orderId, businessId } = await seedTable()
    originalLedger(orderId, businessId)
    await freezeDineBill(code, tabId, { mode: 'even', diners: 2 })
    const [payment] = await payTwoShares(code, tabId)
    const stripe = refundFixture(payment!)
    const [userId] = database.seed('users', [{ name: 'Restaurant manager', email: 'manager@example.invalid', password: 'x' }])
    const [second, first] = await restaurantDinePayments('bills-test-kitchen', tabId)
    expect(first).toMatchObject({ amountCents: 1001, refundState: null, shareNumber: 1 })
    expect(second).toMatchObject({ amountCents: 1000, refundState: null, shareNumber: 2 })

    const id = Number(first!.id)
    expect(await requestDineRefund('another-restaurant', id, userId!)).toBeNull()
    const requests = await Promise.all([
      requestDineRefund('bills-test-kitchen', id, userId!),
      requestDineRefund('bills-test-kitchen', id, userId!),
    ])
    expect(requests).toEqual(['pending', 'pending'])
    assertDatabaseCount('dine_share_refunds', 1)
    assertDatabaseCount('jobs', 1)
    assertDatabaseHas('jobs', { queue: 'dine-refunds' })
    const { id: refundId } = database.connection().query<{ id: number }, []>('SELECT id FROM dine_share_refunds').get()!
    expect(await marketplaceDineRefunds()).toMatchObject([{ id: refundId, amountCents: 1001, state: 'pending' }])
    expect(await dinePaymentStatus(payment!.id, buyer)).toMatchObject({ refund: { status: 'pending' } })

    await reconcileDineShareRefund(refundId, 0, 0, false, stripe.load)
    assertDatabaseHas('dine_share_refunds', { id: refundId, state: 'pending', stripe_refund_id: 're_share', check_number: 1 })
    assertDatabaseCount('ledger_entries', 5)
    stripe.finish()

    await Promise.all([
      reconcileDineShareRefund(refundId, 1, 1, false, stripe.load),
      reconcileDineShareRefund(refundId, 1, 1, false, stripe.load),
    ])
    expect(stripe.created()).toBe(1)
    expect(await requestDineRefund('bills-test-kitchen', id, userId!)).toBe('refunded')
    expect(await recheckDineRefund(refundId)).toBe(false)
    expect(await marketplaceDineRefunds()).toEqual([])
    expect(await dinePaymentStatus(payment!.id, buyer)).toMatchObject({
      status: 'paid', refund: { status: 'refunded' }, bill: { totalCents: 2001, paidCents: 2001 },
    })
    expect(await dinePaymentStatus(payment!.id, otherBuyer)).toBeNull()
    expect(await dinePaymentStatus('cs_test_tab2', otherBuyer)).toMatchObject({ status: 'paid', refund: null })
    assertDatabaseHas('tabs', { id: tabId, status: 'closed', paid_cents: 2001 })
    assertDatabaseHas('orders', { id: orderId, status: 'DELIVERED' })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'refund', amount_cents: -876, description_key: 'dine_share_refund' })
    expect(database.connection().query(
      "SELECT party_type, amount_cents FROM ledger_entries WHERE kind = 'refund' ORDER BY party_type",
    ).all()).toEqual([
      { party_type: 'business', amount_cents: -876 },
      { party_type: 'platform', amount_cents: -25 },
      { party_type: 'tax', amount_cents: -100 },
    ])

    const succeeded = { ...stripe.result() }
    await recordDineRefundEvent({ ...succeeded, status: 'failed', payment_intent: 'pi_another_share' })
    expect(await dinePaymentStatus(payment!.id, buyer)).toMatchObject({ refund: { status: 'refunded' } })
    const failed = { ...succeeded, status: 'failed' }
    await Promise.all([recordDineRefundEvent(failed), recordDineRefundEvent(failed)])
    await recordDineRefundEvent(succeeded)
    expect(await marketplaceDineRefunds()).toMatchObject([{ state: 'review', reason: 'failed' }])
    expect(await recheckDineRefund(refundId)).toBe(false)
    expect(await dinePaymentStatus(payment!.id, buyer)).toMatchObject({ refund: { status: 'failed' } })
    expect(await dinePaymentStatus('cs_test_tab2', otherBuyer)).toMatchObject({ status: 'paid', refund: null })
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'refund', amount_cents: 876, description_key: 'dine_refund_failed' })
    expect(database.connection().query(
      "SELECT COUNT(*) AS entries, SUM(amount_cents) AS cents FROM ledger_entries WHERE kind = 'refund'",
    ).get()).toEqual({ entries: 6, cents: 0 })
  })

  test('uses the original item assignments across rounds for both diner allocations', async () => {
    const { code, tabId, orderId, businessId } = await seedTable()
    const [otherRound] = database.seed('orders', [{
      business_id: businessId, tab_id: tabId, order_type: 'DINE_IN', status: 'DELIVERED', currency: 'usd',
      total_amount: 555, subtotal_cents: 555,
    }])
    const [productId] = database.seed('products', [factory.product({ business_id: businessId })])
    const [main, sides] = database.seed('order_items', [
      { order_id: orderId, product_id: productId, quantity: 1, price: 1500 },
      { order_id: otherRound, product_id: productId, quantity: 1, price: 400 },
    ])
    originalLedger(orderId, businessId)
    originalLedger(otherRound!, businessId, 555)
    await freezeDineBill(code, tabId, {
      mode: 'by_item', diners: 2, assignments: [{ itemId: main!, diner: 1 }, { itemId: sides!, diner: 2 }],
    })
    await payTwoShares(code, tabId)
    const [first, second] = await Promise.all([
      allocateDineRefund(tabId, businessId!, 1), allocateDineRefund(tabId, businessId!, 2),
    ])
    expect(first?.map(row => row.orderId)).toEqual([orderId, orderId, orderId])
    expect(second?.map(row => row.orderId)).toEqual([otherRound, otherRound, otherRound])
    expect(first?.reduce((sum, row) => sum + row.cents, 0)).toBe(2001)
    expect(second?.reduce((sum, row) => sum + row.cents, 0)).toBe(555)
  })

  test('a mismatched Stripe payment goes to review without creating a refund', async () => {
    const { code, tabId, orderId, businessId } = await seedTable()
    originalLedger(orderId, businessId)
    await freezeDineBill(code, tabId, { mode: 'even', diners: 2 })
    const [payment, unrelatedPayment] = await payTwoShares(code, tabId)
    const [userId] = database.seed('users', [{ name: 'Restaurant manager', email: 'manager@example.invalid', password: 'x' }])
    const [, first] = await restaurantDinePayments('bills-test-kitchen')
    await requestDineRefund('bills-test-kitchen', Number(first!.id), userId!)
    const [refund] = await marketplaceDineRefunds()
    const stripe = refundFixture(unrelatedPayment!)
    const refundId = Number(refund!.id)
    await reconcileDineShareRefund(refundId, 0, 0, false, stripe.load)
    expect(await marketplaceDineRefunds()).toMatchObject([{ state: 'review', reason: 'payment' }])
    expect(stripe.created()).toBe(0)
    assertDatabaseCount('ledger_entries', 5)

    expect(await recheckDineRefund(refundId)).toBe(true)
    expect(await recheckDineRefund(refundId)).toBe(true)
    assertDatabaseCount('jobs', 2)
    const checked = refundFixture(payment!)
    await reconcileDineShareRefund(refundId, 2, 0, true, checked.load)
    expect(await marketplaceDineRefunds()).toMatchObject([{ state: 'review', reason: 'confirmation' }])
    expect(checked.created()).toBe(0)
  })
})

describe('dine-in payout eligibility', () => {
  test('holds all order credits until the complete split is verified, including in Marketplace balances', async () => {
    const { code, tabId, orderId, businessId } = await seedTable()
    originalLedger(orderId, businessId)
    const statement = () => statementFor('business', businessId!, 'usd')
    const payout = () => recordPayout('business', businessId!, 100, { currency: 'usd' })
    expect(await statement()).toMatchObject({
      outstandingCents: 0, pendingCents: 1701, lines: expect.arrayContaining([expect.objectContaining({ settlement: 'pending' })]),
    })
    expect(await payout()).toEqual({ ok: false, reason: 'limit' })

    await freezeDineBill(code, tabId, { mode: 'even', diners: 2 })
    const first = stripeFixture()
    await beginDinePayment(code, tabId, 1, buyer, 'en', first.load)
    await recordDinePayment(first.paid())
    expect(await statement()).toMatchObject({ outstandingCents: 0, pendingCents: 1701 })
    expect(await outstandingBalances()).toEqual(expect.arrayContaining([
      expect.objectContaining({ partyType: 'business', partyId: businessId, currency: 'usd', balanceCents: 0, pendingCents: 1701 }),
      expect.objectContaining({ partyType: 'platform', currency: 'usd', balanceCents: 0, pendingCents: 50 }),
      expect.objectContaining({ partyType: 'tax', currency: 'usd', balanceCents: 0, pendingCents: 200 }),
    ]))
    expect(await payout()).toEqual({ ok: false, reason: 'limit' })

    const second = stripeFixture()
    await beginDinePayment(code, tabId, 2, otherBuyer, 'en', second.load)
    await recordDinePayment(second.paid())
    expect(await statement()).toMatchObject({ outstandingCents: 1751, pendingCents: 0 })
    expect(await payout()).toEqual({ ok: true, paidCents: 100, currency: 'usd' })
    expect(await statement()).toMatchObject({ outstandingCents: 1651, pendingCents: 0 })
  })

  test('a legacy closed tab must have a verified payment and cancelled unpaid rounds are unearned', async () => {
    const { tabId, orderId, businessId } = await seedTable()
    originalLedger(orderId, businessId)
    database.connection().query("UPDATE tabs SET status = 'closed', total_cents = 2001 WHERE id = ?").run(tabId)
    const statement = () => statementFor('business', businessId!, 'usd')
    expect(await statement()).toMatchObject({ outstandingCents: 0, pendingCents: 1701 })

    const [paymentId] = database.seed('payments', [{
      order_id: orderId, amount: 2000, currency: 'usd', status: 'succeeded',
      payment_provider: 'stripe', transaction_id: 'pi_legacy_payment', method: 'creditCard',
    }])
    expect(await statement()).toMatchObject({ outstandingCents: 0, pendingCents: 1701 })
    database.connection().query('UPDATE payments SET amount = 2001 WHERE id = ?').run(paymentId!)
    expect(await statement()).toMatchObject({ outstandingCents: 1701, pendingCents: 0 })

    database.connection().query('DELETE FROM payments WHERE id = ?').run(paymentId!)
    database.connection().query("UPDATE orders SET status = 'CANCELLED' WHERE id = ?").run(orderId)
    const cancelled = await statement()
    expect(cancelled).toMatchObject({ outstandingCents: 0, pendingCents: 0 })
    expect(cancelled?.lines.map(line => line.settlement)).toEqual(['unearned', 'unearned'])
  })
})
