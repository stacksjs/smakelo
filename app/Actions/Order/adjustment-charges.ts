import { db } from '@stacksjs/database/runtime'

/**
 * What an order's changes were charged, apart from the order's own payment.
 *
 * An order is paid for once. A change made after that (a larger tip, a switch
 * to priority) is its own charge, so the order's total is no longer what its
 * payment says: it is that payment plus every change charged separately. The
 * code that takes, checks and refunds the order's own payment compares it to
 * the order, and has to compare it to the part of the order it paid for.
 *
 * A change applied while the order was still unpaid has no charge of its own
 * (`payment_reference` is empty): it moved the total the one payment is for.
 */

export interface AdjustmentChargeRow {
  id: number
  uuid: string
  amount_cents: number
  payment_reference: string
  payload: string
}

/** The applied changes that were paid for with their own charge, oldest first. */
export async function adjustmentCharges(orderId: number): Promise<AdjustmentChargeRow[]> {
  return await db.selectFrom('order_adjustments')
    .where('order_id', '=', orderId)
    .where('status', '=', 'applied')
    .where('payment_reference', '!=', '')
    .select(['id', 'uuid', 'amount_cents', 'payment_reference', 'payload'])
    .orderBy('id')
    .execute() as unknown as AdjustmentChargeRow[]
}

/** How much of an order's total was charged separately from its own payment. */
export async function separatelyChargedCents(orderId: number): Promise<number> {
  return (await adjustmentCharges(orderId)).reduce((sum, charge) => sum + Number(charge.amount_cents), 0)
}

/** The order's own cash charge, over a query whose order row is named `orders`. */
export const originalOrderCashCents = `
  orders.total_amount - orders.checkout_wallet_cents - COALESCE((
    SELECT SUM(change.amount_cents) FROM order_adjustments AS change
    WHERE change.order_id = orders.id AND change.status = 'applied' AND change.payment_reference <> ''
  ), 0)
`

/**
 * How many times an unpaid order's total was changed.
 *
 * A payment intent is created under a key that names the order, so asking
 * twice returns the same intent. Once the total has moved, the same key with a
 * new amount is a request Stripe refuses, and an intent made for the old
 * amount must not be the one that gets paid. The count goes into the key, so
 * each total has its own.
 */
export async function unpaidRevision(orderId: number): Promise<number> {
  const rows = await db.selectFrom('order_adjustments')
    .where('order_id', '=', orderId)
    .where('status', '=', 'applied')
    .where('payment_reference', '=', '')
    .select(['id'])
    .execute()
  return rows.length
}
