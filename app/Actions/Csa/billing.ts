import type { Stripe } from '@stacksjs/payments'
import process from 'node:process'
import { config } from '@stacksjs/config'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { deliveryAddressLine } from '../Customer/delivery-destination'
import { t } from '../Locale/translate'
import { sandboxKeys } from '../Payment/checkout'
import { customerIdsForBuyer } from '../Visitor/identity'
import { nextPackingDay } from './calendar'
import type { JoinInput } from './membership'
import { prepareEnrollment } from './membership'

const checkoutLifetime = 2 * 60 * 60
const recurring = {
  weekly: { interval: 'week', interval_count: 1 },
  biweekly: { interval: 'week', interval_count: 2 },
  monthly: { interval: 'month', interval_count: 1 },
} as const

export function shareBillingConfigured(): boolean {
  return config.payment.driver === 'stripe' && !('reason' in sandboxKeys())
    && /^whsec_[a-z0-9]+$/i.test(process.env.STRIPE_CSA_WEBHOOK_SECRET ?? '')
}

async function reserveEnrollment(input: JoinInput, now: number) {
  return await db.transaction(async () => {
    const prepared = await prepareEnrollment(input)
    if ('reason' in prepared)
      return { reason: prepared.reason }

    const { plan, farm, delivery, customerId, customerIds } = prepared
    const pending = await db.selectFrom('csa_enrollments').selectAll()
      .where('csa_plan_id', '=', plan.id).where('customer_id', 'in', customerIds).where('status', '=', 'pending')
      .orderBy('id', 'asc').executeTakeFirst()
    if (pending && (pending.stripe_checkout_id || pending.expires_at > now))
      return { enrollment: pending, slug: farm.slug }

    // A session ID must be saved before its checkout URL can be returned to a buyer.
    if (pending)
      await db.updateTable('csa_enrollments').set({ status: 'expired' }).where('id', '=', pending.id).execute()

    const currency = farm.currency.toUpperCase()
    const amountCents = Number(plan.price_cents)
    if (!/^[A-Z]{3}$/.test(currency) || !Number.isSafeInteger(amountCents) || amountCents < 1 || !(plan.cadence in recurring))
      return { reason: t('shares.request_failed') }

    const enrollment = await db.insertInto('csa_enrollments').values({
      uuid: crypto.randomUUID(),
      csa_plan_id: plan.id,
      customer_id: customerId,
      status: 'pending',
      plan_name: plan.name,
      cadence: plan.cadence,
      amount_cents: amountCents,
      currency,
      fulfilment: input.fulfilment,
      delivery_address: delivery ? deliveryAddressLine(delivery) : null,
      delivery_latitude: delivery?.latitude ?? null,
      delivery_longitude: delivery?.longitude ?? null,
      note: String(input.note ?? '').slice(0, 500),
      expires_at: now + checkoutLifetime,
    }).returningAll().executeTakeFirstOrThrow()
    return { enrollment, slug: farm.slug }
  }, sqliteWriteOptions())
}

export async function beginShareCheckout(input: JoinInput, locale: string) {
  if (!shareBillingConfigured())
    return { status: 503, reason: t('shares.request_failed') }

  const baseUrl = String(config.app.url)
  const origin = new URL(/^https?:\/\//.test(baseUrl) ? baseUrl : `https://${baseUrl}`).origin
  const path = locale === 'en' ? '' : `/${encodeURIComponent(locale)}`
  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const reserved = await reserveEnrollment(input, Math.floor(Date.now() / 1000))
      if (!reserved.enrollment)
        return { status: 422, reason: reserved.reason }
      const { enrollment } = reserved
      const reference = String(enrollment.uuid)
      const session = enrollment.stripe_checkout_id
        ? await stripe.checkout.sessions.retrieve(enrollment.stripe_checkout_id)
        : await stripe.checkout.sessions.create({
            mode: 'subscription',
            client_reference_id: reference,
            metadata: { tipamiCsaEnrollment: reference },
            subscription_data: { metadata: { tipamiCsaEnrollment: reference } },
            expires_at: enrollment.expires_at,
            success_url: `${origin}${path}/shares?checkout={CHECKOUT_SESSION_ID}`,
            cancel_url: `${origin}${path}/places/${encodeURIComponent(reserved.slug)}`,
            line_items: [{
              quantity: 1,
              price_data: {
                product_data: { name: enrollment.plan_name },
                currency: enrollment.currency.toLowerCase(),
                unit_amount: enrollment.amount_cents,
                recurring: recurring[enrollment.cadence],
              },
            }],
          }, { idempotencyKey: stacksIdempotencyKey('tipami.csa.enrollment', reference) })

      if (session.livemode || session.mode !== 'subscription' || session.client_reference_id !== reference)
        break
      if (session.status === 'expired') {
        await db.updateTable('csa_enrollments').set({ status: 'expired' })
          .where('id', '=', enrollment.id).where('status', '=', 'pending').execute()
        continue
      }
      if (session.status === 'complete')
        return { status: 200, checkoutUrl: `${origin}${path}/shares?checkout=${encodeURIComponent(session.id)}` }
      if (session.status !== 'open' || !session.url)
        break

      const saved = await db.updateTable('csa_enrollments').set({ stripe_checkout_id: session.id })
        .where('id', '=', enrollment.id).where('status', '=', 'pending').returning('id').executeTakeFirst()
      if (saved)
        return { status: 201, checkoutUrl: session.url }
    }
  }
  catch {
    return { status: 502, reason: t('shares.request_failed') }
  }

  return { status: 409, reason: t('shares.request_failed') }
}

export async function shareCheckoutStatus(checkoutId: string, visitorToken: string, userId: number | null) {
  if (!/^cs_test_[a-z0-9_]{1,230}$/i.test(checkoutId))
    return null
  const customerIds = await customerIdsForBuyer(visitorToken, userId)
  if (!customerIds.length)
    return null

  return await db.selectFrom('csa_enrollments').select('status')
    .where('stripe_checkout_id', '=', checkoutId).where('customer_id', 'in', customerIds).executeTakeFirst() ?? null
}

/** Use the billed subscription line for the period and the invoice payments for proof of collection. */
export function paidShareInvoice(invoice: Stripe.Invoice, subscriptionId: string, amountCents: number, currency: string) {
  const subscription = invoice.parent?.subscription_details?.subscription
  const billedSubscription = typeof subscription === 'string' ? subscription : subscription?.id
  const paidAt = invoice.status_transitions.paid_at
  if (invoice.livemode || invoice.status !== 'paid' || billedSubscription !== subscriptionId
    || !subscriptionId.startsWith('sub_') || !invoice.id.startsWith('in_')
    || !Number.isSafeInteger(amountCents) || amountCents <= 0 || !paidAt
    || (invoice.billing_reason !== 'subscription_create' && invoice.billing_reason !== 'subscription_cycle')
    || invoice.currency !== currency.toLowerCase() || invoice.amount_paid !== amountCents || invoice.total !== amountCents)
    return null

  const line = invoice.lines.data[0]
  if (invoice.lines.has_more || invoice.lines.data.length !== 1 || !line
    || line.parent?.type !== 'subscription_item_details' || line.parent.subscription_item_details?.proration !== false
    || line.quantity !== 1 || line.amount !== amountCents || line.currency !== invoice.currency
    || line.period.start <= 0 || line.period.end <= line.period.start)
    return null

  const payments = invoice.payments
  if (!payments || payments.has_more)
    return null

  const collected = payments.data
    .filter(entry => entry.status === 'paid' && entry.payment.type === 'payment_intent' && entry.payment.payment_intent)
    .reduce((total, entry) => total + (entry.amount_paid ?? 0), 0)
  if (collected !== amountCents)
    return null

  return {
    stripeInvoiceId: invoice.id,
    amountCents,
    currency: currency.toUpperCase(),
    periodStart: line.period.start,
    periodEnd: line.period.end,
    paidAt,
  }
}

function subscriptionReference(subscription: string | Stripe.Subscription | null | undefined): string | undefined {
  return typeof subscription === 'string' ? subscription : subscription?.id
}

async function collectShareInvoice(invoice: Stripe.Invoice): Promise<void> {
  const invoiceSubscription = invoice.parent?.subscription_details
  const reference = invoiceSubscription?.metadata?.tipamiCsaEnrollment
  const subscriptionId = subscriptionReference(invoiceSubscription?.subscription)
  if (!reference || !subscriptionId)
    return

  const enrollment = await db.selectFrom('csa_enrollments').where('uuid', '=', reference).selectAll().executeTakeFirst()
  if (!enrollment || enrollment.status === 'expired' || !enrollment.stripe_checkout_id)
    return
  const paid = paidShareInvoice(invoice, subscriptionId, enrollment.amount_cents, enrollment.currency)
  if (!paid)
    return

  // The invoice names the enrollment, but the buyer's Checkout Session must
  // establish which Stripe subscription can earn boxes for this enrollment.
  if (enrollment.status === 'pending') {
    const { stripe } = await import('@stacksjs/payments')
    const session = await stripe.checkout.sessions.retrieve(enrollment.stripe_checkout_id)
    if (session.livemode || session.mode !== 'subscription' || session.client_reference_id !== reference
      || subscriptionReference(session.subscription) !== subscriptionId)
      return
    if (session.status !== 'complete' || session.payment_status !== 'paid' || invoice.billing_reason !== 'subscription_create')
      throw new Error('Stripe Checkout has not confirmed the first farm-share payment.')
  }

  await db.transaction(async () => {
    const current = await db.selectFrom('csa_enrollments').where('id', '=', enrollment.id).selectAll().executeTakeFirst()
    if (!current || current.status === 'expired' || current.stripe_checkout_id !== enrollment.stripe_checkout_id)
      return

    let membershipId = current.csa_subscription_id
    if (current.status === 'completed') {
      if (!membershipId || current.stripe_subscription_id !== subscriptionId)
        return
    }
    else {
      const schedule = await db.selectFrom('csa_plans')
        .innerJoin('businesses', 'businesses.id', '=', 'csa_plans.business_id')
        .innerJoin('markets', 'markets.id', '=', 'businesses.market_id')
        .select(['csa_plans.day_of_week', 'markets.timezone'])
        .where('csa_plans.id', '=', current.csa_plan_id).executeTakeFirst()
      if (!schedule || typeof schedule.timezone !== 'string' || schedule.day_of_week == null)
        throw new Error('A paid farm-share enrollment has no packing schedule.')

      const membership = await db.insertInto('csa_subscriptions').values({
        uuid: crypto.randomUUID(), csa_plan_id: current.csa_plan_id, customer_id: current.customer_id,
        status: 'active', fulfilment: current.fulfilment,
        delivery_address: current.delivery_address ?? '',
        delivery_latitude: current.delivery_latitude, delivery_longitude: current.delivery_longitude,
        next_box_at: nextPackingDay(Number(schedule.day_of_week), new Date(paid.paidAt * 1000), schedule.timezone),
        paused_until: '', boxes_delivered: 0, note: current.note ?? '',
      }).returning('id').executeTakeFirstOrThrow()
      membershipId = Number(membership.id)
      await db.updateTable('csa_enrollments').set({
        csa_subscription_id: membershipId, stripe_subscription_id: subscriptionId, status: 'completed',
      }).where('id', '=', current.id).execute()
    }

    const recorded = await db.selectFrom('csa_invoices').where('csa_subscription_id', '=', membershipId)
      .where('period_start', '=', paid.periodStart).select('id').executeTakeFirst()
    if (!recorded) {
      await db.insertInto('csa_invoices').values({
        uuid: crypto.randomUUID(), csa_subscription_id: membershipId,
        stripe_invoice_id: paid.stripeInvoiceId, amount_cents: paid.amountCents,
        currency: paid.currency, period_start: paid.periodStart, period_end: paid.periodEnd, paid_at: paid.paidAt,
      }).execute()
    }
  }, sqliteWriteOptions())
}

export async function receiveShareBillingWebhook(request: Request): Promise<Response> {
  const secret = process.env.STRIPE_CSA_WEBHOOK_SECRET
  if (!shareBillingConfigured() || !secret)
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

  if (event.livemode)
    return Response.json({ ok: true })

  if (event.type === 'customer.subscription.deleted') {
    const { id, metadata, status } = event.data.object
    if (status === 'canceled' && metadata.tipamiCsaEnrollment) {
      await db.transaction(async () => {
        const enrollment = await db.selectFrom('csa_enrollments').selectAll()
          .where('uuid', '=', metadata.tipamiCsaEnrollment!).where('stripe_subscription_id', '=', id).executeTakeFirst()
        if (enrollment?.csa_subscription_id) {
          await db.updateTable('csa_subscriptions').set({ status: 'cancelled', paused_until: '' })
            .where('id', '=', enrollment.csa_subscription_id).execute()
        }
      }, sqliteWriteOptions())
    }
  }
  else if (event.type === 'invoice.paid' && event.data.object.parent?.subscription_details?.metadata?.tipamiCsaEnrollment) {
    // The event snapshot does not expand the invoice's payments.
    const invoice = await stripe.invoices.retrieve(event.data.object.id, { expand: ['payments'] })
    await collectShareInvoice(invoice)
  }
  return Response.json({ ok: true })
}
