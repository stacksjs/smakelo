import type { Stripe } from '@stacksjs/payments'
import { config } from '@stacksjs/config'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { reconcileLateCancellationPayment } from '../Order/cancel'
import { customerIdsForBuyer } from '../Visitor/identity'

/**
 * Taking the money.
 *
 * Sandbox only, always. Tipami will never process a real payment: the
 * businesses that can be ordered from are invented, so a live key here would
 * charge a real card on behalf of a restaurant that does not exist. The guard
 * below refuses a live secret key outright rather than trusting configuration
 * to stay right.
 *
 * The intent is created through `@stacksjs/payments`, which wraps the Stripe
 * SDK with the framework's lazy client and idempotency helpers, so this file
 * says what Tipami wants and nothing about how Stripe is reached.
 */

export interface PaymentSetup {
  /** Whether a payment can be attempted at all. */
  configured: boolean
  publishableKey: string
  clientSecret?: string
  paid?: boolean
  /** Cents, for the sandbox badge to state what would be charged. */
  amountCents?: number
  currency?: string
  reason?: string
}

/**
 * A test key, and only a test key.
 *
 * Pure and exported so it can be tested directly. This is the one rule in the
 * app that must never quietly stop working: everything else in this file would
 * work perfectly well against a live Stripe account, and the only thing
 * standing between demonstrating a checkout and charging a stranger for food
 * from a restaurant that does not exist is this string comparison.
 */
export function assessKeys(secret: string, publishable: string): { secret: string, publishable: string } | { reason: string } {
  if (!secret || !publishable)
    return { reason: 'No payment provider is configured.' }

  if (secret.startsWith('sk_live_') || publishable.startsWith('pk_live_'))
    return { reason: 'Tipami refuses live Stripe keys. This is a demonstration and must never take a real payment.' }

  if (!secret.startsWith('sk_test_') || !publishable.startsWith('pk_test_'))
    return { reason: 'Those do not look like Stripe test keys.' }

  return { secret, publishable }
}

export function sandboxKeys(): { secret: string, publishable: string } | { reason: string } {
  const payment = config.payment as Record<string, any> | undefined

  return assessKeys(
    String(payment?.stripe?.secretKey ?? ''),
    String(payment?.stripe?.publishableKey ?? ''),
  )
}

type Buyer = { visitorToken: string, userId: number | null }
type CheckoutOrder = { id: number, uuid: string, customer_id: number, total_amount: number, currency: string, status: string, tab_id: number | null }
type CheckoutIntent = Pick<Stripe.PaymentIntent, 'id' | 'livemode' | 'amount' | 'amount_received' | 'currency' | 'metadata' | 'status' | 'client_secret'>
type CheckoutPayment = { transaction_id: string | null, status: string, amount: number, currency: string }
type Confirmation = { ok: true } | { ok: false, status: 404 | 409 | 422 | 502, reason: string }

export interface CheckoutProvider {
  publishableKey: string
  create: (order: CheckoutOrder) => Promise<CheckoutIntent>
  retrieve: (id: string) => Promise<CheckoutIntent>
}

async function stripeSandbox(): Promise<CheckoutProvider | { reason: string }> {
  const keys = sandboxKeys()
  if ('reason' in keys)
    return keys

  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
  return {
    publishableKey: keys.publishable,
    create: order => stripe.paymentIntents.create({
      amount: order.total_amount,
      currency: order.currency.toLowerCase(),
      metadata: { orderId: String(order.id), orderUuid: order.uuid },
      automatic_payment_methods: { enabled: true },
    }, { idempotencyKey: stacksIdempotencyKey('smakelo.order.intent', order.uuid) }),
    retrieve: id => stripe.paymentIntents.retrieve(id),
  }
}

async function buyerOrder(orderId: number, buyer: Buyer): Promise<CheckoutOrder | undefined> {
  if (!Number.isSafeInteger(orderId) || orderId < 1)
    return

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return

  return await db.selectFrom('orders')
    .where('id', '=', orderId)
    .where('customer_id', 'in', customerIds)
    .select(['id', 'uuid', 'customer_id', 'total_amount', 'currency', 'status', 'tab_id'])
    .executeTakeFirst() as CheckoutOrder | undefined
}

function intentMatches(intent: CheckoutIntent, order: CheckoutOrder): boolean {
  return intent.livemode === false && intent.metadata.orderId === String(order.id) && intent.metadata.orderUuid === order.uuid
    && intent.currency === order.currency.toLowerCase() && intent.amount === order.total_amount
    && (intent.status !== 'succeeded' || intent.amount_received === order.total_amount)
}

function refunded(status: string): boolean {
  return status === 'refunded' || status === 'partiallyRefunded'
}

function unavailable(reason: string, order: CheckoutOrder): PaymentSetup {
  return { configured: false, publishableKey: '', reason, amountCents: order.total_amount, currency: order.currency }
}

/** Reuse the stored Stripe intent when a buyer returns to their checkout. */
export async function preparePayment(
  orderId: number,
  buyer: Buyer,
  loadProvider = stripeSandbox,
): Promise<PaymentSetup | null> {
  const order = await buyerOrder(orderId, buyer)
  if (!order)
    return null

  if (order.tab_id !== null)
    return unavailable('Pay for this round through its table bill.', order)

  if (['CANCELLED', 'REFUNDED', 'DELIVERED'].includes(order.status))
    return unavailable('This order is closed for payment.', order)

  if (!order.uuid || !Number.isSafeInteger(order.total_amount) || order.total_amount < 1)
    return unavailable('This order has no payable amount.', order)

  const payments = await db.selectFrom('payments')
    .where('order_id', '=', order.id)
    .where('payment_provider', '=', 'stripe')
    .select(['transaction_id', 'status', 'amount', 'currency'])
    .limit(2)
    .execute() as CheckoutPayment[]
  const payment = payments[0]
  if (payments.length > 1 || (payment && (refunded(payment.status) || !payment.transaction_id)))
    return unavailable('This payment needs to be reviewed before checkout can continue.', order)

  const provider = await loadProvider()
  if ('reason' in provider)
    return unavailable(provider.reason, order)

  let intent: CheckoutIntent
  try {
    intent = payment?.transaction_id ? await provider.retrieve(payment.transaction_id) : await provider.create(order)
  }
  catch {
    return unavailable('The payment provider could not prepare checkout. Please try again.', order)
  }

  if ((payment && (intent.id !== payment.transaction_id || payment.amount !== order.total_amount
    || payment.currency.toLowerCase() !== order.currency.toLowerCase())) || !intentMatches(intent, order))
    return unavailable('The payment does not match this order.', order)

  // Keep a reference to a newly created intent even if the checkout closes
  // while Stripe replies. Operations must be able to reconcile that intent.
  const { current, paymentStatus } = await db.transaction(async () => {
    const paymentStatus = await savePayment(order, intent)
    return { paymentStatus, current: await buyerOrder(order.id, buyer) }
  }, sqliteWriteOptions())

  if (!current)
    return null
  if (['CANCELLED', 'REFUNDED', 'DELIVERED'].includes(current.status))
    return unavailable('This order is closed for payment.', current)
  if (!paymentStatus || refunded(paymentStatus))
    return unavailable('This payment needs to be reviewed before checkout can continue.', current)

  if (intent.status === 'succeeded')
    return { configured: false, publishableKey: '', paid: true, amountCents: order.total_amount, currency: order.currency }

  if (paymentStatus === 'succeeded' || paymentStatus === 'completed')
    return unavailable('This payment was already recorded.', current)

  if (!intent.client_secret || !['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(intent.status))
    return unavailable(intent.status === 'processing' ? 'The payment is still processing.' : 'This payment is closed.', order)

  return {
    configured: true,
    publishableKey: provider.publishableKey,
    clientSecret: intent.client_secret,
    amountCents: order.total_amount,
    currency: order.currency,
  }
}

/**
 * What the checkout should tell the customer before they commit.
 *
 * Called with no order, so the page can say what will happen before anything
 * has been created. A checkout that stays silent about being a sandbox until
 * after the button is pressed has told the person nothing useful.
 */
export function paymentNotice(): { sandbox: boolean, message: string } {
  const keys = sandboxKeys()

  if ('reason' in keys) {
    return {
      sandbox: false,
      message: 'No payment provider is configured, so this order is recorded without one. Everything else about it is real: the prices, the fee split, and the ledger rows.',
    }
  }

  return {
    sandbox: true,
    message: 'Stripe test mode. Use card 4242 4242 4242 4242 with any future expiry. No money moves, and nothing here can be bought.',
  }
}

/** Called inside the transaction that reconciles the provider's response. */
async function savePayment(order: CheckoutOrder, intent: CheckoutIntent): Promise<string | undefined> {
  const status = intent.status === 'succeeded'
    ? 'succeeded'
    : intent.status === 'processing' ? 'processing' : intent.status === 'canceled' ? 'failed' : 'pending'

  const existing = await db.selectFrom('payments')
    .where('transaction_id', '=', intent.id)
    .select(['id', 'order_id', 'payment_provider', 'status'])
    .executeTakeFirst() as { id: number, order_id: number, payment_provider: string, status: string } | undefined

  if (existing) {
    if (existing.order_id !== order.id || existing.payment_provider !== 'stripe')
      return

    // An older provider response can arrive after a payment or refund settled.
    if (status !== 'succeeded' || !['pending', 'processing', 'failed'].includes(existing.status))
      return existing.status

    await db.updateTable('payments').set({ status }).where('id', '=', existing.id).execute()
    return status
  }

  await db.insertInto('payments').values({
    uuid: crypto.randomUUID(),
    order_id: order.id,
    customer_id: order.customer_id,
    amount: order.total_amount,
    currency: order.currency,
    method: 'creditCard',
    status,
    payment_provider: 'stripe',
    transaction_id: intent.id,
    reference_number: '',
    notes: 'Stripe test mode. No money moved.',
  } as never).execute()

  await reconcileLateCancellationPayment(order.id)
  return status
}

/** Confirm only the sandbox intent already recorded for this buyer's order. */
export async function confirmPayment(
  transactionId: string,
  buyer: Buyer,
  loadProvider = stripeSandbox,
): Promise<Confirmation> {
  const missing: Confirmation = { ok: false, status: 404, reason: 'No such payment.' }
  if (!transactionId)
    return missing

  const payment = await db.selectFrom('payments')
    .where('transaction_id', '=', transactionId)
    .where('payment_provider', '=', 'stripe')
    .select(['order_id', 'status', 'amount', 'currency'])
    .executeTakeFirst() as { order_id: number | null, status: string, amount: number, currency: string } | undefined
  const order = payment && await buyerOrder(Number(payment.order_id), buyer)
  if (!order || !payment)
    return missing

  const closed: Confirmation = { ok: false, status: 409, reason: 'This order is closed for payment.' }
  if (order.status === 'CANCELLED' || order.status === 'REFUNDED' || refunded(payment.status))
    return closed

  const provider = await loadProvider()
  if ('reason' in provider)
    return { ok: false, status: 422, reason: provider.reason }

  let intent: CheckoutIntent
  try {
    intent = await provider.retrieve(transactionId)
  }
  catch {
    return { ok: false, status: 502, reason: 'The payment provider could not confirm the payment. Please try again.' }
  }

  if (intent.id !== transactionId || payment.amount !== order.total_amount
    || payment.currency.toLowerCase() !== order.currency.toLowerCase() || !intentMatches(intent, order))
    return { ok: false, status: 422, reason: 'The payment does not match this order.' }

  if (intent.status !== 'succeeded')
    return { ok: false, status: 422, reason: 'The payment has not succeeded yet.' }

  return await db.transaction(async () => {
    const current = await buyerOrder(order.id, buyer)
    if (!current)
      return missing
    if (current.status === 'CANCELLED' || current.status === 'REFUNDED')
      return closed

    const recorded = await db.selectFrom('payments').where('transaction_id', '=', transactionId).select('status').executeTakeFirst()
    if (!recorded || refunded(String(recorded.status)))
      return closed

    const status = await savePayment(order, intent)
    return status === 'succeeded' || status === 'completed' ? { ok: true } : closed
  }, sqliteWriteOptions())
}

/** What a customer's order shows about its payment. */
export async function paymentFor(orderId: number): Promise<{ status: string, amountCents: number, provider: string } | null> {
  const row = await db.selectFrom('payments')
    .where('order_id', '=', Number(orderId))
    .orderBy('id', 'desc')
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!row)
    return null

  return {
    status: String(row.status),
    amountCents: Number(row.amount ?? 0),
    provider: String(row.payment_provider ?? ''),
  }
}
