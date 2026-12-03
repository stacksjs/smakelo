import { db } from '@stacksjs/database/runtime'
import { settleOrderPaymentEvent } from './checkout'

interface CapturedDestinationPayment {
  orderId: number
  businessName: string
  amountCents: number
  currency: 'usd' | 'eur'
}

// Legacy destination allocations have both tender columns unset.
const capturedDestinationPayments = `
  FROM payments p
  JOIN orders o ON o.id = p.order_id
  JOIN businesses b ON b.id = o.business_id
  JOIN order_connect_payments destination ON destination.order_id = o.id
  WHERE p.payment_provider = 'stripe' AND p.provider_captured_at IS NOT NULL
    AND p.transaction_id IS NOT NULL AND o.status IN ('PENDING', 'PROCESSING', 'SHIPPED')
    AND COALESCE(o.checkout_wallet_cents, 0) = 0
    AND ((destination.wallet_credit_cents = 0 AND destination.cash_cents = destination.total_cents)
      OR (destination.wallet_credit_cents IS NULL AND destination.cash_cents IS NULL))
`

export async function pendingDestinationSettlements(): Promise<CapturedDestinationPayment[]> {
  return await db.unsafe(`
    SELECT o.id AS orderId, b.name AS businessName, p.amount AS amountCents, destination.currency AS currency
    ${capturedDestinationPayments} AND p.status = 'processing'
    ORDER BY p.provider_captured_at, o.id
  `).execute() as unknown as CapturedDestinationPayment[]
}

async function capturedDestinationPayment(orderId: number) {
  const [payment] = await db.unsafe(`
    SELECT o.uuid AS orderUuid, destination.uuid AS planUuid, p.transaction_id AS intentId, p.status AS status
    ${capturedDestinationPayments} AND o.id = ? AND p.status IN ('processing', 'succeeded', 'completed')
  `, [orderId]).execute() as Array<{ orderUuid: string, planUuid: string, intentId: string, status: string }>
  return payment
}

/** Reconcile the saved charge through the same verified path as Stripe's webhook. */
export async function recheckDestinationSettlement(
  orderId: number,
  settle = settleOrderPaymentEvent,
): Promise<'pending' | 'settled' | null> {
  const payment = await capturedDestinationPayment(orderId)
  if (!payment)
    return null
  if (payment.status !== 'processing')
    return 'settled'

  await settle(payment.intentId, {
    orderId: String(orderId),
    orderUuid: payment.orderUuid,
    tipamiConnectOrder: payment.planUuid,
  })
  const current = await capturedDestinationPayment(orderId)
  return current ? (current.status === 'processing' ? 'pending' : 'settled') : null
}
