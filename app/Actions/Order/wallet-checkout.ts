import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { settleOrderPaymentEvent } from '../Payment/checkout'
import { unconfirmedOrderPayment } from '../Payment/order-payment-state'
import { recordOrderCancellation } from './cancel'
import { publishTrackingChange } from './tracking-stream'

export const walletCheckoutSeconds = 30 * 60

export async function enqueueWalletCheckoutExpiry(orderId: number): Promise<void> {
  await storeJob('ExpireWalletCheckout', {
    queue: 'delivery-refunds',
    payload: { orderId },
    // The queue stores whole Unix seconds, so let the millisecond deadline arrive first.
    delay: walletCheckoutSeconds + 1,
    maxTries: 8,
    backoff: [5, 15, 60, 300, 900, 1800],
  })
}

async function expiredCheckout(orderId: number, now: number) {
  const [order] = await db.unsafe(`
    SELECT orders.id, orders.uuid
    FROM orders
    WHERE orders.id = ? AND orders.status = 'PENDING'
      AND orders.checkout_wallet_cents > 0 AND orders.checkout_wallet_expires_at <= ?
      AND (${unconfirmedOrderPayment})
  `, [orderId, now]).execute() as Array<{ id: number, uuid: string }>
  return order
}

async function checkoutIntent(orderId: number) {
  return await db.selectFrom('payments').where('order_id', '=', orderId)
    .where('payment_provider', '=', 'stripe').select('transaction_id').executeTakeFirst()
}

/** Check Stripe before closing an abandoned basket that already opened payment. */
export async function expireWalletCheckout(orderId: number, now = Date.now(), settle = settleOrderPaymentEvent): Promise<boolean> {
  const order = await expiredCheckout(orderId, now)
  if (!order)
    return false

  const payment = await checkoutIntent(order.id)
  if (payment && (typeof payment.transaction_id !== 'string' || !/^pi_[a-z0-9]+$/i.test(payment.transaction_id)
    || !await settle(payment.transaction_id, { orderId: String(order.id), orderUuid: order.uuid })))
    throw new Error('Could not verify the payment before expiring the wallet checkout.')

  const cancelled = await db.transaction(async () => {
    if (!await expiredCheckout(order.id, now))
      return false
    if ((await checkoutIntent(order.id))?.transaction_id !== payment?.transaction_id)
      throw new Error('The Stripe intent changed while expiring the wallet checkout.')
    await recordOrderCancellation(order.id, null, null, 'checkout')
    return true
  }, sqliteWriteOptions())
  if (cancelled)
    await publishTrackingChange(orderId)
  return cancelled
}
