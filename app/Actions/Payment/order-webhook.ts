import type { Stripe } from '@stacksjs/payments'
import { settleAdjustmentEvent } from '../Order/adjustments'
import { recordSupportRefundFailure } from '../Order/issue-refund'
import { recordCancellationRefundFailure } from '../Order/refund'
import { settleOrderPaymentEvent } from './checkout'
import { orderStripeWebhookSecret } from './order-connect'

export async function receiveOrderPaymentWebhook(
  request: Request,
  settle = settleOrderPaymentEvent,
  settleChange = settleAdjustmentEvent,
): Promise<Response> {
  const secret = orderStripeWebhookSecret()
  if (!secret)
    return Response.json({ ok: false }, { status: 503 })

  const signature = request.headers.get('stripe-signature')
  if (!signature)
    return Response.json({ ok: false }, { status: 400 })

  const { stripe } = await import('@stacksjs/payments')
  let event: Stripe.Event
  try {
    event = await stripe.webhooks.constructEventAsync(await request.text(), signature, secret)
  }
  catch {
    return Response.json({ ok: false }, { status: 400 })
  }

  if (event.livemode !== false || event.account)
    return Response.json({ ok: true })

  /*
   * Two kinds of payment arrive here, and each is settled as what it says it
   * is. A change made to an order after it was paid is charged on its own and
   * names that change in its metadata; an order's own payment never does. One
   * must not be mistaken for the other: the first would be checked against the
   * wrong amount, and the second would apply a change nobody paid for.
   */
  const settleEvent = (intentId: string, metadata: Stripe.Metadata) => metadata.orderAdjustment
    ? settleChange(intentId, metadata)
    : settle(intentId, metadata)

  try {
    let reconciled = true
    if (event.type === 'payment_intent.succeeded' || event.type === 'payment_intent.canceled') {
      const intent = event.data.object
      // A cancelled charge for a change was never paid, so there is nothing to apply.
      reconciled = event.type === 'payment_intent.canceled' && intent.metadata.orderAdjustment
        ? true
        : await settleEvent(intent.id, intent.metadata)
    }
    else if (event.type === 'charge.updated') {
      const charge = event.data.object
      const intentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id
      if (intentId && !charge.metadata.orderAdjustment)
        reconciled = await settle(intentId, charge.metadata)
    }
    else if (event.type === 'refund.failed') {
      reconciled = await recordSupportRefundFailure(event.data.object) && await recordCancellationRefundFailure(event.data.object)
    }
    return Response.json({ ok: reconciled }, { status: reconciled ? 200 : 503 })
  }
  catch {
    return Response.json({ ok: false }, { status: 503 })
  }
}
