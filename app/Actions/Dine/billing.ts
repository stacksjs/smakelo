import type { Stripe } from '@stacksjs/payments'
import process from 'node:process'
import { config } from '@stacksjs/config'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { ledgerDescription } from '../Money/entry-description'
import { sandboxKeys } from '../Payment/checkout'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'
import { dineBill } from './bill'
import { tableTabForCode } from './tables'

type Buyer = { visitorToken: string, userId: number | null }
type Share = NonNullable<Awaited<ReturnType<typeof findShare>>>
type Checkout = Pick<Stripe.Checkout.Session, 'id' | 'client_reference_id' | 'metadata' | 'livemode' | 'mode' | 'status' | 'payment_status' | 'amount_total' | 'currency' | 'payment_intent' | 'url'>

export interface DinePaymentProvider {
  create: (share: Share) => Promise<Checkout>
  retrieve: (checkoutId: string) => Promise<Checkout>
}

const checkoutLifetime = 45 * 60

export function dineBillingConfigured(): boolean {
  return config.payment.driver === 'stripe' && !('reason' in sandboxKeys())
    && /^whsec_[a-z0-9]+$/i.test(process.env.STRIPE_DINE_WEBHOOK_SECRET ?? '')
}

async function loadDineProvider(): Promise<DinePaymentProvider | null> {
  if (!dineBillingConfigured())
    return null

  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
  const appUrl = String(config.app.url)
  const origin = new URL(/^https?:\/\//.test(appUrl) ? appUrl : `https://${appUrl}`).origin

  return {
    create(share) {
      const locale = share.checkout_locale ?? 'en'
      const path = locale === 'en' ? '' : `/${encodeURIComponent(locale)}`
      const page = `${origin}${path}/t`
      return stripe.checkout.sessions.create({
        mode: 'payment',
        allowed_payment_method_types: ['card'],
        adaptive_pricing: { enabled: false },
        client_reference_id: share.uuid!,
        metadata: { tipamiDineAttempt: share.checkout_attempt! },
        expires_at: share.checkout_expires_at!,
        success_url: `${page}?checkout={CHECKOUT_SESSION_ID}`,
        cancel_url: `${page}?checkoutAttempt=${encodeURIComponent(share.checkout_attempt!)}`,
        line_items: [{
          quantity: 1,
          price_data: {
            product_data: { name: locale === 'de' ? 'Restaurantrechnung' : locale === 'nl' ? 'Restaurantrekening' : 'Restaurant check' },
            currency: share.currency,
            unit_amount: share.amount_cents,
          },
        }],
      }, { idempotencyKey: stacksIdempotencyKey('tipami.dine.share', share.uuid!, share.checkout_attempt!) })
    },
    retrieve: checkoutId => stripe.checkout.sessions.retrieve(checkoutId, { expand: ['payment_intent'] }),
  }
}

function findShare(tabId: number, number: number) {
  return db.selectFrom('dine_tab_shares').where('tab_id', '=', tabId).where('share_number', '=', number)
    .selectAll().executeTakeFirst()
}

async function reserveShare(tableCode: string, tabId: number, number: number, buyer: Buyer, locale: string, now: number) {
  return await db.transaction(async () => {
    if (!await tableTabForCode(tableCode, tabId, ['awaiting_payment', 'closed']))
      return { reason: 'table_not_found' } as const

    const current = await findShare(tabId, number)
    if (!current)
      return { reason: 'share_unavailable' } as const
    if (current.paid_at)
      return { reason: 'share_paid' } as const

    const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
    if (current.stripe_checkout_id || (current.checkout_attempt && Number(current.checkout_expires_at) > now)) {
      const owned = current.customer_id !== null && customerIds.includes(current.customer_id)
      return { share: current, owned } as const
    }

    const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId)
    if (!customerId)
      return { reason: 'share_unavailable' } as const

    const share = await db.updateTable('dine_tab_shares').set({
      customer_id: customerId,
      checkout_locale: locale === 'de' || locale === 'nl' ? locale : 'en',
      checkout_attempt: crypto.randomUUID(),
      checkout_expires_at: now + checkoutLifetime,
    }).where('id', '=', current.id).returningAll().executeTakeFirstOrThrow()

    return { share, owned: true } as const
  }, sqliteWriteOptions())
}

function sessionMatches(session: Checkout, share: Share): boolean {
  return session.id.startsWith('cs_test_') && session.livemode === false && session.mode === 'payment'
    && session.client_reference_id === share.uuid && Boolean(share.checkout_attempt)
    && session.metadata?.tipamiDineAttempt === share.checkout_attempt
    && session.amount_total === share.amount_cents && session.currency === share.currency
}

function settledSandboxPayment(session: Checkout) {
  const payment = session.payment_intent
  if (session.status !== 'complete' || session.payment_status !== 'paid' || !payment || typeof payment === 'string'
    || payment.livemode !== false || !payment.id.startsWith('pi_') || payment.status !== 'succeeded'
    || payment.amount !== session.amount_total || payment.amount_received !== session.amount_total
    || payment.currency !== session.currency)
    return null
  return payment
}

export function verifiedDineRefundPayment(session: Checkout, share: Share): string | null {
  if (session.id !== share.stripe_checkout_id || !sessionMatches(session, share))
    return null

  const payment = settledSandboxPayment(session)
  return payment && payment.id === share.stripe_payment_id && !payment.transfer_data ? payment.id : null
}

export async function beginDinePayment(
  tableCode: string,
  tabId: number,
  number: number,
  buyer: Buyer,
  locale: string,
  providerLoader = loadDineProvider,
) {
  const provider = await providerLoader()
  if (!provider)
    return { status: 503, reason: 'billing_unavailable' } as const

  try {
    for (let reservation = 0; reservation < 2; reservation++) {
      const reserved = await reserveShare(tableCode, tabId, number, buyer, locale, Math.floor(Date.now() / 1000))
      if ('reason' in reserved) {
        const status = reserved.reason === 'table_not_found' || reserved.reason === 'share_unavailable' ? 404 : 409
        return { status, reason: reserved.reason } as const
      }

      const { share, owned } = reserved
      if (!share.stripe_checkout_id && !owned)
        return { status: 409, reason: 'share_claimed' } as const
      const session = share.stripe_checkout_id
        ? await provider.retrieve(share.stripe_checkout_id)
        : await provider.create(share)

      if (!sessionMatches(session, share))
        break

      if (session.status === 'expired') {
        await db.updateTable('dine_tab_shares').set({
          stripe_checkout_id: null,
          checkout_attempt: null,
          checkout_expires_at: null,
          customer_id: null,
        }).where('id', '=', share.id).where('checkout_attempt', '=', share.checkout_attempt!)
          .where('paid_at', 'is', null).execute()
        continue
      }

      if (session.status === 'complete') {
        const bill = await recordDinePayment(session)
        return { status: 409, reason: bill ? 'share_paid' : 'payment_pending' } as const
      }

      if (!owned)
        return { status: 409, reason: 'share_claimed' } as const

      if (session.status !== 'open' || !session.url)
        break
      const saved = await db.updateTable('dine_tab_shares').set({ stripe_checkout_id: session.id })
        .where('id', '=', share.id).where('checkout_attempt', '=', share.checkout_attempt!)
        .where('paid_at', 'is', null).returning('id').executeTakeFirst()
      if (saved)
        return { status: 201, checkoutUrl: session.url } as const
    }
  }
  catch {
    return { status: 502, reason: 'provider_unavailable' } as const
  }
  return { status: 502, reason: 'provider_unavailable' } as const
}

export async function recordDinePayment(session: Checkout) {
  const payment = settledSandboxPayment(session)
  if (!session.id.startsWith('cs_test_') || !payment)
    return null

  return await db.transaction(async () => {
    const share = await db.selectFrom('dine_tab_shares').where('stripe_checkout_id', '=', session.id)
      .selectAll().executeTakeFirst()
    if (!share || !sessionMatches(session, share))
      return null
    const bill = await dineBill(share.tab_id)
    if (!bill)
      return null
    if (share.paid_at)
      return share.stripe_payment_id === payment.id ? bill : null

    await db.updateTable('dine_tab_shares').set({
      stripe_payment_id: payment.id,
      paid_at: Math.floor(Date.now() / 1000),
    }).where('id', '=', share.id).execute()

    const paidCents = bill.paidCents + share.amount_cents
    if (paidCents > bill.totalCents)
      throw new RangeError('Verified table payments exceed the frozen tab total.')
    const closed = paidCents === bill.totalCents
    await db.updateTable('tabs').set({
      paid_cents: paidCents,
      ...(closed ? { status: 'closed', closed_at: new Date().toISOString() } as const : {}),
    }).where('id', '=', share.tab_id).where('status', '=', 'awaiting_payment').execute()

    if (closed) {
      const orders = await db.selectFrom('orders').where('tab_id', '=', share.tab_id)
        .where('status', '=', 'DELIVERED').select(['id', 'business_id']).execute()
      // A dine-in round's tip belongs to restaurant staff once their tab settles.
      await db.updateTable('ledger_entries').set({
        party_type: 'business',
        party_id: Number(orders[0]!.business_id),
        ...ledgerDescription('dine_staff_tip'),
      }).where('order_id', 'in', orders.map(order => order.id))
        .where('party_type', '=', 'courier').where('party_id', '=', 0).where('kind', '=', 'tip').execute()
    }
    return await dineBill(share.tab_id)
  }, sqliteWriteOptions())
}

export async function receiveDinePaymentWebhook(request: Request): Promise<Response> {
  const secret = process.env.STRIPE_DINE_WEBHOOK_SECRET
  const provider = await loadDineProvider()
  if (!provider || !secret)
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

  if ((event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded')
    && event.data.object.metadata?.tipamiDineAttempt) {
    const session = await provider.retrieve(event.data.object.id)
    await recordDinePayment(session)
  }
  if (event.type === 'refund.created' || event.type === 'refund.updated' || event.type === 'refund.failed') {
    const { recordDineRefundEvent } = await import('./refunds')
    await recordDineRefundEvent(event.data.object)
  }
  return Response.json({ ok: true })
}

/** A receipt is bound to the browser or signed-in account that claimed the share. */
export async function dinePaymentStatus(reference: string, buyer: Buyer) {
  const column = /^cs_test_[a-z0-9]+$/i.test(reference) ? 'stripe_checkout_id' : 'checkout_attempt'
  if (column === 'checkout_attempt' && !/^[0-9a-f-]{36}$/i.test(reference))
    return null

  const ids = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!ids.length)
    return null

  const share = await db.selectFrom('dine_tab_shares').where(column, '=', reference)
    .where('customer_id', 'in', ids).selectAll().executeTakeFirst()
  if (!share)
    return null

  const context = await db.selectFrom('tabs')
    .innerJoin('tables', 'tables.id', '=', 'tabs.table_id')
    .innerJoin('businesses', 'businesses.id', '=', 'tabs.business_id')
    .where('tabs.id', '=', share.tab_id)
    .select(['tables.qr_token', 'tables.is_active', 'businesses.name', 'businesses.slug', 'businesses.is_partner'])
    .executeTakeFirst()
  const bill = await dineBill(share.tab_id)
  if (!bill || !context)
    return null

  const status = share.paid_at ? 'paid' : column === 'checkout_attempt' ? 'returned' : 'pending'
  const refund = share.paid_at ? await db.selectFrom('dine_share_refunds').where('dine_tab_share_id', '=', share.id)
    .select(['state', 'review_reason']).executeTakeFirst() : null
  const settled = bill.paidCents === bill.totalCents
  const qrToken = typeof context.qr_token === 'string' ? context.qr_token : ''
  const slug = typeof context.slug === 'string' ? context.slug : ''
  return {
    status,
    refund: refund ? { status: refund.review_reason === 'failed' ? 'failed' as const : refund.state } : null,
    bill,
    name: String(context.name ?? ''),
    amountCents: share.amount_cents,
    shareNumber: share.share_number,
    tablePath: !settled && context.is_active && qrToken ? `/t/${encodeURIComponent(qrToken)}` : null,
    reviewPath: settled && status === 'paid' && context.is_partner && slug ? `/places/${encodeURIComponent(slug)}#reviews` : null,
  }
}
