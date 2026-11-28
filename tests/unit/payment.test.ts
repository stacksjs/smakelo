import { describe, expect, test } from 'bun:test'
import type { DeliveryRefundProvider } from '../../app/Actions/Delivery/refund'
import type { CheckoutProvider } from '../../app/Actions/Payment/checkout'
import { retryCancellationPayment } from '../../app/Actions/Delivery/cancel'
import { reconcileDeliveryCancellation } from '../../app/Actions/Delivery/refund'
import { assessKeys, confirmPayment, preparePayment } from '../../app/Actions/Payment/checkout'
import { assertDatabaseHas, refreshDatabase } from '../support/database'

const database = refreshDatabase()

/*
 * Smakelo must never take a real payment.
 *
 * The businesses that can be ordered from are invented, so a live key would
 * mean charging a real card on behalf of a restaurant that does not exist.
 * Every other part of the checkout would work fine against a live account,
 * which is exactly why this check is worth a test of its own.
 */
describe('assessKeys', () => {
  test('accepts a matched pair of test keys', () => {
    const result = assessKeys('sk_test_abc123', 'pk_test_abc123')

    expect('reason' in result).toBe(false)
  })

  test('refuses a live secret key', () => {
    const result = assessKeys('sk_live_abc123', 'pk_test_abc123')

    expect('reason' in result).toBe(true)
    expect((result as { reason: string }).reason).toContain('refuses live Stripe keys')
  })

  test('refuses a live publishable key even when the secret is a test key', () => {
    // The publishable key is the one the browser sees. A live one here would
    // mount a real card form against a test intent, which fails confusingly
    // rather than safely.
    const result = assessKeys('sk_test_abc123', 'pk_live_abc123')

    expect('reason' in result).toBe(true)
  })

  test('refuses anything that is not recognisably a Stripe test key', () => {
    for (const pair of [['whatever', 'pk_test_abc'], ['sk_test_abc', 'whatever'], ['sk_', 'pk_']])
      expect('reason' in assessKeys(pair[0] as string, pair[1] as string)).toBe(true)
  })

  test('says so plainly when nothing is configured', () => {
    const result = assessKeys('', '')

    expect((result as { reason: string }).reason).toBe('No payment provider is configured.')
  })
})


describe('recording the buyer’s sandbox payment', () => {
  function checkout() {
    const buyer = { visitorToken: 'paymentguestbrowser1000', userId: null }
    const [customerId] = database.seed('customers', [{
      name: 'Guest', email: `visitor-${buyer.visitorToken}@demo.smakelo.invalid`, avatar: '',
    }])
    const uuid = crypto.randomUUID()
    const [orderId] = database.seed('orders', [{
      uuid, order_type: 'PICKUP', status: 'PENDING', total_amount: 1380, currency: 'EUR', customer_id: customerId,
    }])
    const intent: Awaited<ReturnType<CheckoutProvider['retrieve']>> = {
      id: 'pi_checkout_test', livemode: false, amount: 1380, amount_received: 0, currency: 'eur',
      metadata: { orderId: String(orderId), orderUuid: uuid }, status: 'requires_payment_method', client_secret: 'checkout-test-secret',
    }
    return { orderId: orderId!, buyer, intent }
  }

  test('reuses one stored intent and keeps settled status on a later checkout request', async () => {
    const { orderId, buyer, intent } = checkout()
    let created = 0
    let retrieved = 0
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_checkout',
      create: async () => { created++; return { ...intent } },
      retrieve: async () => { retrieved++; return { ...intent } },
    }
    const load = async () => provider
    const starting = await Promise.all([preparePayment(orderId, buyer, load), preparePayment(orderId, buyer, load)])
    expect(starting).toMatchObject([
      { configured: true, clientSecret: intent.client_secret },
      { configured: true, clientSecret: intent.client_secret },
    ])
    expect(database.connection().query('SELECT COUNT(*) AS count FROM payments').get()).toEqual({ count: 1 })
    const previousCreations = created
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true, clientSecret: intent.client_secret })
    expect(created).toBe(previousCreations)
    expect(retrieved).toBeGreaterThan(0)

    intent.status = 'succeeded'
    intent.amount_received = intent.amount
    expect(await confirmPayment(intent.id, buyer, load)).toEqual({ ok: true })
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: false, paid: true, publishableKey: '' })

    intent.status = 'requires_payment_method'
    const stale = await preparePayment(orderId, buyer, load)
    expect(stale?.clientSecret).toBeUndefined()
    expect(created).toBe(previousCreations)
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intent.id, amount: 1380, status: 'succeeded' })
  })

  test('rejects another order or a different amount, currency or live payment', async () => {
    const { orderId, buyer, intent } = checkout()
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_checkout',
      create: async () => ({ ...intent }),
      retrieve: async () => ({ ...intent }),
    }
    const load = async () => provider
    expect(await preparePayment(orderId, buyer, load)).toMatchObject({ configured: true })

    intent.status = 'succeeded'
    intent.amount_received = intent.amount
    const settled = { ...intent, metadata: { ...intent.metadata } }
    for (const changes of [
      { metadata: { orderId: '9', orderUuid: settled.metadata.orderUuid! } },
      { metadata: { orderId: settled.metadata.orderId!, orderUuid: 'other-order' } },
      { currency: 'usd' },
      { amount_received: settled.amount - 1 },
      { amount: settled.amount + 1, amount_received: settled.amount + 1 },
      { livemode: true },
    ]) {
      Object.assign(intent, settled, changes)
      expect(await confirmPayment(intent.id, buyer, load)).toMatchObject({ ok: false, status: 422 })
      expect((await preparePayment(orderId, buyer, load))?.clientSecret).toBeUndefined()
    }
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intent.id, status: 'pending' })
  })

  test('retains the provider reference without opening checkout when the order closes', async () => {
    const { orderId, buyer, intent } = checkout()
    const provider: CheckoutProvider = {
      publishableKey: 'pk_test_checkout',
      create: async () => {
        database.connection().query("UPDATE orders SET status = 'CANCELLED' WHERE id = ?").run(orderId)
        database.seed('delivery_cancellations', [{ uuid: crypto.randomUUID(), order_id: orderId, payment_state: 'none' }])
        return { ...intent }
      },
      retrieve: async () => { throw new Error('A closed checkout should not reach Stripe') },
    }
    const load = async () => provider
    const setup = await preparePayment(orderId, buyer, load)
    expect(setup).toMatchObject({ configured: false, reason: 'This order is closed for payment.' })
    expect(setup?.clientSecret).toBeUndefined()
    expect(await confirmPayment(intent.id, buyer, load)).toMatchObject({ ok: false, status: 409 })
    assertDatabaseHas('payments', { order_id: orderId, transaction_id: intent.id, status: 'pending' })
    assertDatabaseHas('delivery_cancellations', { order_id: orderId, payment_state: 'pending' })
    assertDatabaseHas('jobs', { queue: 'delivery-refunds' })
  })

  function cancelledCheckout() {
    const { orderId, intent } = checkout()
    database.connection().query("UPDATE orders SET status = 'CANCELLED' WHERE id = ?").run(orderId)
    const [stopId] = database.seed('delivery_stops', [{ order_id: orderId, type: 'pickup', status: 'failed', address: '12 Main Street' }])
    const [id] = database.seed('delivery_cancellations', [{
      uuid: crypto.randomUUID(), order_id: orderId, delivery_stop_id: stopId, payment_state: 'pending',
    }])
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: orderId, amount: intent.amount, transaction_id: intent.id,
      currency: 'EUR', payment_provider: 'stripe', method: 'creditCard', status: 'pending',
    }])
    const providerIntent: Awaited<ReturnType<DeliveryRefundProvider['intent']>> = {
      ...intent, transfer_data: null, latest_charge: null, application_fee_amount: null,
    }
    return { cancellationId: id!, orderId, stopId: stopId!, intent: providerIntent }
  }

  test('keeps an uncaptured payment out of the refund ledger after Stripe cancels the intent', async () => {
    const { cancellationId, orderId, intent } = cancelledCheckout()
    const provider: DeliveryRefundProvider = {
      intent: async () => intent,
      cancel: async id => ({ ...intent, id, status: 'canceled' }),
      refunds: async () => { throw new Error('An uncaptured intent has no refunds') },
      refund: async () => { throw new Error('An uncaptured intent cannot be refunded') },
    }
    await reconcileDeliveryCancellation(cancellationId, 0, async () => provider)
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'none' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'failed', refund_amount: 0 })
  })

  test('waits for Stripe to confirm the full refund and requires review if it fails', async () => {
    const { cancellationId, orderId, stopId, intent } = cancelledCheckout()
    intent.status = 'succeeded'
    intent.amount_received = intent.amount

    type Refund = Awaited<ReturnType<DeliveryRefundProvider['refund']>>
    const refunds: Refund[] = [{ id: 're_prior', currency: 'eur', amount: 100, status: 'succeeded', metadata: {} }]
    const requests: Array<{ amount: number, failed: string[] }> = []
    const provider: DeliveryRefundProvider = {
      intent: async () => intent,
      cancel: async () => { throw new Error('A captured intent needs a refund') },
      refunds: async () => refunds,
      refund: async (_intent, amount, cancellationUuid, failed) => {
        requests.push({ amount, failed })
        const refund: Refund = {
          id: `re_${requests.length}`, amount, currency: 'eur', status: 'pending', metadata: { smakeloCancellationId: cancellationUuid },
        }
        refunds.push(refund)
        return refund
      },
    }
    const load = async () => provider
    await reconcileDeliveryCancellation(cancellationId, 0, load)
    await reconcileDeliveryCancellation(cancellationId, 1, load)
    expect(requests).toEqual([{ amount: 1280, failed: [] }])
    assertDatabaseHas('jobs', { queue: 'delivery-refunds' })
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'pending' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'pending' })

    refunds[1]!.status = 'failed'
    await reconcileDeliveryCancellation(cancellationId, 2, load)
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'review' })
    expect(requests).toHaveLength(1)
    expect(await retryCancellationPayment(stopId)).toBe(true)
    await reconcileDeliveryCancellation(cancellationId, 0, load)
    expect(requests).toEqual([{ amount: 1280, failed: [] }, { amount: 1280, failed: ['re_1'] }])

    refunds[2]!.status = 'succeeded'
    await reconcileDeliveryCancellation(cancellationId, 1, load)
    await reconcileDeliveryCancellation(cancellationId, 1, load)
    expect(requests).toHaveLength(2)
    assertDatabaseHas('delivery_cancellations', { id: cancellationId, payment_state: 'refunded' })
    assertDatabaseHas('payments', { order_id: orderId, status: 'refunded', refund_amount: 1380 })
    expect(await retryCancellationPayment(stopId)).toBe(false)
  })
})
