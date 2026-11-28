import type { Stripe } from '@stacksjs/payments'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { paymentNotice } from '../Payment/checkout'
import { enqueueCancellationPayment } from './cancel'

type RefundIntent = Pick<Stripe.PaymentIntent, 'id' | 'amount' | 'amount_received' | 'currency' | 'livemode'
  | 'metadata' | 'status' | 'transfer_data' | 'latest_charge' | 'application_fee_amount'>
type Refund = Pick<Stripe.Refund, 'id' | 'amount' | 'currency' | 'status' | 'metadata'>
type PaymentRow = { id: number, transaction_id: string | null, payment_provider: string | null, amount: number, currency: string }
type CancellationOrder = { id: number, uuid: string, order_id: number, order_uuid: string, currency: string, total_amount: number }
type PaymentOutcome = { state: 'review' | 'pending' } | { state: 'resolved', refundedCents: number }

export interface DeliveryRefundProvider {
  intent: (id: string) => Promise<RefundIntent>
  cancel: (id: string, cancellationId: string) => Promise<RefundIntent>
  refunds: (id: string) => Promise<Refund[]>
  refund: (intent: RefundIntent, amount: number, cancellationId: string, failedRefunds: string[]) => Promise<Refund>
}

async function stripeRefundProvider(): Promise<DeliveryRefundProvider | null> {
  if (!paymentNotice().sandbox)
    return null

  const { stripe, stacksIdempotencyKey, connectRefundParams } = await import('@stacksjs/payments')
  return {
    intent: id => stripe.paymentIntents.retrieve(id, { expand: ['latest_charge'] }),
    cancel: (id, cancellationId) => stripe.paymentIntents.cancel(id, {}, {
      idempotencyKey: stacksIdempotencyKey('smakelo.delivery.cancel', cancellationId, id),
    }),
    refunds: async (id) => {
      const refunds: Refund[] = []
      for await (const refund of stripe.refunds.list({ payment_intent: id, limit: 100 }))
        refunds.push(refund)
      return refunds
    },
    refund: (intent, amount, cancellationId, failedRefunds) => stripe.refunds.create(
      connectRefundParams(intent, { amount, metadata: { smakeloCancellationId: cancellationId } }),
      { idempotencyKey: stacksIdempotencyKey('smakelo.delivery.refund', cancellationId, intent.id, String(amount), failedRefunds.join(',')) },
    ),
  }
}

async function reconcilePayment(
  payment: PaymentRow,
  order: CancellationOrder,
  provider: DeliveryRefundProvider,
  recheck: boolean,
): Promise<PaymentOutcome> {
  if (payment.payment_provider !== 'stripe' || !payment.transaction_id || payment.amount !== order.total_amount
    || payment.currency.toLowerCase() !== order.currency.toLowerCase())
    return { state: 'review' }

  const intent = await provider.intent(payment.transaction_id)
  if (intent.livemode !== false || intent.id !== payment.transaction_id || intent.metadata.orderId !== String(order.order_id)
    || intent.metadata.orderUuid !== order.order_uuid || intent.amount !== payment.amount
    || intent.currency !== payment.currency.toLowerCase())
    return { state: 'review' }

  if (intent.status === 'processing')
    return { state: 'pending' }

  if (intent.status !== 'succeeded') {
    if (intent.amount_received !== 0)
      return { state: 'review' }

    const cancelled = intent.status === 'canceled' ? intent : await provider.cancel(intent.id, order.uuid)
    return cancelled.status === 'canceled' && cancelled.amount_received === 0
      ? { state: 'resolved', refundedCents: 0 }
      : { state: 'pending' }
  }

  if (intent.amount_received !== payment.amount || !Number.isSafeInteger(payment.amount) || payment.amount < 1)
    return { state: 'review' }

  const refunds = await provider.refunds(intent.id)
  if (refunds.some(refund => refund.currency !== intent.currency || !Number.isSafeInteger(refund.amount) || refund.amount < 1))
    return { state: 'review' }
  if (refunds.some(refund => refund.status === 'requires_action'))
    return { state: 'review' }
  if (refunds.some(refund => refund.status === 'pending' || !refund.status))
    return { state: 'pending' }

  const refunded = refunds.filter(refund => refund.status === 'succeeded').reduce((sum, refund) => sum + refund.amount, 0)
  const remaining = intent.amount_received - refunded
  if (remaining < 0)
    return { state: 'review' }
  if (remaining === 0)
    return { state: 'resolved', refundedCents: refunded }

  // A failed refund can be attempted again after operations has reviewed it.
  // Its id gives the new request a stable key, including across worker retries.
  const failed = refunds
    .filter(refund => (refund.status === 'failed' || refund.status === 'canceled') && refund.metadata?.smakeloCancellationId === order.uuid)
    .map(refund => refund.id)
    .sort()
  if (recheck && failed.length)
    return { state: 'review' }

  const refund = await provider.refund(intent, remaining, order.uuid, failed)
  if (refund.amount !== remaining || refund.currency !== intent.currency)
    return { state: 'review' }
  if (refund.status === 'succeeded')
    return { state: 'resolved', refundedCents: refunded + refund.amount }
  return refund.status === 'pending' ? { state: 'pending' } : { state: 'review' }
}

const recheckDelays = [15, 30, 60, 300, 900, 1800, 3600, 3600]

export async function reconcileDeliveryCancellation(
  cancellationId: number,
  attempt: number,
  loadProvider = stripeRefundProvider,
): Promise<void> {
  const [order] = await db.unsafe(`
    SELECT cancellation.id, cancellation.uuid, orders.id AS order_id, orders.uuid AS order_uuid,
      orders.currency, orders.total_amount
    FROM delivery_cancellations AS cancellation
    JOIN orders ON orders.id = cancellation.order_id
    WHERE cancellation.id = ? AND cancellation.payment_state = 'pending' AND orders.status IN ('CANCELLED', 'REFUNDED')
  `, [cancellationId]).execute() as CancellationOrder[]
  if (!order)
    return

  const payments = await db.selectFrom('payments')
    .where('order_id', '=', order.order_id)
    .select(['id', 'transaction_id', 'payment_provider', 'amount', 'currency'])
    .orderBy('id').execute() as PaymentRow[]

  const outcomes: Array<{ paymentId: number, outcome: PaymentOutcome }> = []
  const provider = payments.length ? await loadProvider() : null
  for (const payment of payments) {
    let outcome: PaymentOutcome
    try {
      outcome = provider ? await reconcilePayment(payment, order, provider, attempt > 0) : { state: 'review' }
    }
    catch {
      outcome = { state: 'pending' }
    }
    outcomes.push({ paymentId: payment.id, outcome })
  }

  await db.transaction(async () => {
    const current = await db.selectFrom('delivery_cancellations').where('id', '=', cancellationId)
      .select('payment_state').executeTakeFirst()
    if (current?.payment_state !== 'pending')
      return

    for (const { paymentId, outcome } of outcomes) {
      if (outcome.state === 'resolved') {
        await db.updateTable('payments').set({
          status: outcome.refundedCents ? 'refunded' : 'failed',
          refund_amount: outcome.refundedCents,
          updated_at: new Date().toISOString(),
        }).where('id', '=', paymentId).execute()
      }
    }

    const recorded = await db.selectFrom('payments').where('order_id', '=', order.order_id).select('id').execute()
    if (recorded.some(row => !outcomes.some(result => result.paymentId === row.id))) {
      await enqueueCancellationPayment(cancellationId)
      return
    }

    const waiting = outcomes.some(row => row.outcome.state === 'pending')
    const delay = recheckDelays[attempt]
    if (waiting && delay !== undefined) {
      await enqueueCancellationPayment(cancellationId, attempt + 1, delay)
      return
    }

    const review = waiting || outcomes.some(row => row.outcome.state === 'review')
    const refunded = outcomes.some(row => row.outcome.state === 'resolved' && row.outcome.refundedCents > 0)
    await db.updateTable('delivery_cancellations')
      .set({ payment_state: review ? 'review' : refunded ? 'refunded' : 'none', updated_at: new Date().toISOString() })
      .where('id', '=', cancellationId).execute()
  }, sqliteWriteOptions())
}
