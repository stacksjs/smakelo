import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { offerReadyDeliveries } from './dispatch'
import { currentFailedStop, orderHasNoOpenStops } from './issues'

export type CancellationPaymentState = 'none' | 'pending' | 'refunded' | 'review'

type Cancellation = { id: number, payment_state: CancellationPaymentState }

export async function enqueueCancellationPayment(cancellationId: number, attempt = 0, delay = 0): Promise<void> {
  await storeJob('ReconcileDeliveryCancellation', {
    queue: 'delivery-refunds',
    payload: { cancellationId, attempt },
    delay,
    maxTries: 5,
    backoff: [5, 15, 60, 300],
  })
}

async function findCancellation(column: 'order_id' | 'delivery_stop_id', value: number): Promise<Cancellation | undefined> {
  return await db.selectFrom('delivery_cancellations').where(column, '=', value)
    .select(['id', 'payment_state']).executeTakeFirst() as Cancellation | undefined
}

/** Called in the transaction that just recorded a late Stripe intent. */
export async function reconcileLateCancellationPayment(orderId: number): Promise<void> {
  const cancellation = await findCancellation('order_id', orderId)
  if (!cancellation || cancellation.payment_state === 'pending' || cancellation.payment_state === 'review')
    return

  await db.updateTable('delivery_cancellations').set({ payment_state: 'pending' })
    .where('id', '=', cancellation.id).execute()
  await enqueueCancellationPayment(cancellation.id)
}

export async function cancelFailedDelivery(stopId: number, userId: number): Promise<Cancellation | undefined> {
  return await db.transaction(async () => {
    const existing = await findCancellation('delivery_stop_id', stopId)
    if (existing)
      return existing

    const [failed] = await db.unsafe(`
      SELECT orders.id AS order_id
      FROM delivery_stops AS failed
      JOIN orders ON orders.id = failed.order_id
      JOIN businesses ON businesses.id = orders.business_id
      WHERE failed.id = ? AND ${currentFailedStop} AND ${orderHasNoOpenStops}
        AND orders.order_type = 'DELIVERY' AND orders.status IN ('SHIPPED', 'OUT_FOR_DELIVERY')
        AND businesses.self_delivery = 0
    `, [stopId]).execute() as Array<{ order_id: number }>
    if (!failed)
      return

    const orderId = failed.order_id
    const payment = await db.selectFrom('payments').where('order_id', '=', orderId).select('id').executeTakeFirst()
    const paymentState = payment ? 'pending' : 'none'
    const cancellation = await db.insertInto('delivery_cancellations').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      delivery_stop_id: stopId,
      user_id: userId,
      payment_state: paymentState,
    }).returning('id').executeTakeFirstOrThrow()
    const id = Number(cancellation.id)

    await db.updateTable('orders').set({ status: 'CANCELLED', updated_at: new Date().toISOString() })
      .where('id', '=', orderId).execute()
    await db.updateTable('delivery_offers').set({ status: 'withdrawn', updated_at: new Date().toISOString() })
      .where('order_id', '=', orderId).where('status', '=', 'pending').execute()

    // Courier fees and tips become unearned when the order closes. Reverse
    // the seller, platform and tax credits that were available in the ledger.
    const amounts = await db.selectFrom('ledger_entries')
      .where('order_id', '=', orderId)
      .where('kind', 'in', ['order_revenue', 'service_fee', 'tax_collected', 'tax_withheld'])
      .where('party_type', 'in', ['business', 'platform', 'tax'])
      .select(['id', 'party_type', 'party_id', 'amount_cents', 'currency'])
      .execute() as Array<{ id: number, party_type: 'business' | 'platform' | 'tax', party_id: number, amount_cents: number, currency: string }>

    if (amounts.length) {
      await db.insertInto('ledger_entries').values(amounts.map(row => ({
        uuid: crypto.randomUUID(),
        order_id: orderId,
        party_type: row.party_type,
        party_id: row.party_id,
        kind: 'refund',
        amount_cents: -row.amount_cents,
        currency: row.currency,
        description: 'Order cancellation',
        external_reference: `delivery-cancellation:${id}:entry:${row.id}`,
      }))).execute()
    }

    if (payment)
      await enqueueCancellationPayment(id)

    await offerReadyDeliveries()

    return { id, payment_state: paymentState }
  }, sqliteWriteOptions())
}

export async function retryCancellationPayment(stopId: number): Promise<boolean> {
  return await db.transaction(async () => {
    const cancellation = await findCancellation('delivery_stop_id', stopId)
    if (!cancellation || !['review', 'pending'].includes(cancellation.payment_state))
      return false
    if (cancellation.payment_state === 'pending')
      return true

    await db.updateTable('delivery_cancellations').set({ payment_state: 'pending' })
      .where('id', '=', cancellation.id).execute()
    await enqueueCancellationPayment(cancellation.id)
    return true
  }, sqliteWriteOptions())
}
