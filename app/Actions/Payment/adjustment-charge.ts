import type { Stripe } from '@stacksjs/payments'
import { sandboxKeys } from './sandbox'

/**
 * The payment provider, as a change to an order needs it.
 *
 * Three things an order's own checkout never does: charge a second, smaller
 * amount for the same order; change the amount of a payment nobody has made
 * yet; and give one of those second charges back. Kept apart from the
 * checkout's provider so that file goes on saying one thing: an order has one
 * payment, and this is how it is taken.
 *
 * Sandbox only, like every payment here. The same guard refuses a live key.
 */

export type AdjustmentIntent = Pick<Stripe.PaymentIntent, 'id' | 'livemode' | 'amount' | 'amount_received' | 'currency' | 'metadata' | 'status' | 'client_secret'>
  & Partial<Pick<Stripe.PaymentIntent, 'transfer_data' | 'application_fee_amount'>>

export type AdjustmentRefund = Pick<Stripe.Refund, 'id' | 'amount' | 'currency' | 'status'>

export interface AdjustmentChargeRequest {
  uuid: string
  amountCents: number
  currency: string
  orderId: number
  orderUuid: string
}

export interface AdjustmentProvider {
  publishableKey: string
  /** A new payment for exactly what the change adds. Asking again returns the same one. */
  charge: (adjustment: AdjustmentChargeRequest) => Promise<AdjustmentIntent>
  retrieve: (id: string) => Promise<AdjustmentIntent>
  /**
   * Move the amount of the order's own payment, which nobody has paid yet.
   * `feeCents` is the platform's part of a destination charge, when it is one.
   */
  amend: (intentId: string, amountCents: number, feeCents?: number) => Promise<AdjustmentIntent>
  /** Give a change's charge back in full. Asking again returns the same refund. */
  refund: (intentId: string, amountCents: number, adjustmentUuid: string) => Promise<AdjustmentRefund>
}

export async function stripeAdjustments(): Promise<AdjustmentProvider | { reason: string }> {
  const keys = sandboxKeys()
  if ('reason' in keys)
    return keys

  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
  return {
    publishableKey: keys.publishable,
    charge: adjustment => stripe.paymentIntents.create({
      amount: adjustment.amountCents,
      currency: adjustment.currency.toLowerCase(),
      // Named for the change, so nothing that reconciles an order's own
      // payment can take this one for it, and the other way round.
      metadata: { orderId: String(adjustment.orderId), orderUuid: adjustment.orderUuid, orderAdjustment: adjustment.uuid },
      automatic_payment_methods: { enabled: true },
    }, { idempotencyKey: stacksIdempotencyKey('tipami.order.adjustment', adjustment.uuid) }),
    retrieve: id => stripe.paymentIntents.retrieve(id),
    amend: (intentId, amountCents, feeCents) => stripe.paymentIntents.update(intentId, {
      amount: amountCents,
      ...(feeCents === undefined ? {} : { application_fee_amount: feeCents }),
    }),
    refund: (intentId, amountCents, adjustmentUuid) => stripe.refunds.create(
      { payment_intent: intentId, amount: amountCents, metadata: { tipamiOrderAdjustment: adjustmentUuid } },
      { idempotencyKey: stacksIdempotencyKey('tipami.order.adjustment.refund', adjustmentUuid, intentId, String(amountCents)) },
    ),
  }
}
