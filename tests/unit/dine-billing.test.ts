import { describe, expect, test } from 'bun:test'
import { freezeDineBill, tableBill } from '../../app/Actions/Dine/bill'
import { beginDinePayment, dinePaymentStatus, recordDinePayment } from '../../app/Actions/Dine/billing'
import type { DinePaymentProvider } from '../../app/Actions/Dine/billing'
import { advanceOrder } from '../../app/Actions/Merchant/board'
import { sessionForToken } from '../../app/Actions/Dine/tables'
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
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'tip', party_type: 'business', party_id: businessId, amount_cents: 200 })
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
