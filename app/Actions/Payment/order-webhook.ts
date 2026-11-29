import type { Stripe } from '@stacksjs/payments'
import { settleConnectOrderEvent } from './checkout'
import { orderStripeWebhookSecret } from './order-connect'

export async function receiveOrderPaymentWebhook(request: Request, settle = settleConnectOrderEvent): Promise<Response> {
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

  try {
    let reconciled = true
    if (event.type === 'payment_intent.succeeded' || event.type === 'payment_intent.canceled') {
      const intent = event.data.object
      reconciled = await settle(intent.id, intent.metadata)
    }
    else if (event.type === 'charge.updated') {
      const charge = event.data.object
      const intentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id
      if (intentId)
        reconciled = await settle(intentId, charge.metadata)
    }
    return Response.json({ ok: reconciled }, { status: reconciled ? 200 : 503 })
  }
  catch {
    return Response.json({ ok: false }, { status: 503 })
  }
}
