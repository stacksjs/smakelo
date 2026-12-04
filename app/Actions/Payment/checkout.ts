import type { Stripe } from '@stacksjs/payments'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { env } from '@stacksjs/env'
import { t } from '../Locale/translate'
import { captureOrderWalletCredit, orderWalletCents } from '../Loyalty/wallet-credit'
import { separatelyChargedCents, unpaidRevision } from '../Order/adjustment-charges'
import { reconcileLateCancellationPayment } from '../Order/cancel'
import { customerIdsForBuyer } from '../Visitor/identity'
import { destinationIsReady } from './merchant-connect'
import type { OrderConnectPayment, ReadConnectFunds } from './order-connect'
import { claimConnectIntent, connectFee, connectIntentMatches, isDestinationChargePlan, isWalletTransferPlan, orderConnectPayment, readStripeConnectFunds, recordConnectFunds, verifyConnectFunds, walletTransferGroup } from './order-connect'
import { sandboxKeys } from './sandbox'
import { queueWalletTransfer } from './wallet-transfer'

export { assessKeys, sandboxKeys } from './sandbox'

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
  paymentPreference?: 'card' | 'wallet'
  bankRedirect?: boolean
  bankDeclined?: boolean
  paid?: boolean
  /** Cents, for the sandbox badge to state what would be charged. */
  amountCents?: number
  currency?: string
  reason?: string
}


type Buyer = { visitorToken: string, userId: number | null }
export interface NativePaymentGrant {
  orderId: number
  customerId: number
  uuid: string
  /** Set when the link pays for a change to the order rather than the order itself. */
  trackingToken?: string
  changeId?: string
}
type CheckoutBuyer = Buyer | NativePaymentGrant
type CheckoutOrder = {
  id: number, uuid: string, customer_id: number, business_id: number | null, total_amount: number, currency: string, status: string, tab_id: number | null, payment_preference: string | null
  order_type: string, requires_checkout_payment: number | null, checkout_wallet_cents: number, checkout_wallet_expires_at: number | null
  /** How many times the total was changed before anybody paid. See `unpaidRevision`. */
  revision?: number
}
type CheckoutIntent = Pick<Stripe.PaymentIntent, 'id' | 'livemode' | 'amount' | 'amount_received' | 'currency' | 'metadata' | 'status' | 'client_secret'>
  & Partial<Pick<Stripe.PaymentIntent, 'transfer_data' | 'application_fee_amount' | 'latest_charge' | 'transfer_group' | 'payment_method_types'>>
  & { last_payment_error?: { code?: string, payment_method?: { type: string } | null } | null }
type CheckedFunds = Awaited<ReturnType<typeof verifyConnectFunds>>
type CheckoutPayment = { transaction_id: string | null, status: string, amount: number, currency: string }
type Confirmation = { ok: true } | { ok: false, status: 404 | 409 | 422 | 502, reason: string, walletPending?: true }

export interface CheckoutProvider {
  publishableKey: string
  create: (order: CheckoutOrder, plan?: OrderConnectPayment) => Promise<CheckoutIntent>
  retrieve: (id: string) => Promise<CheckoutIntent>
  excludeMethods?: (id: string, methods: string[]) => Promise<CheckoutIntent>
  destinationReady?: typeof destinationIsReady
  connectFunds?: ReadConnectFunds
}

export function connectCheckoutMethods(currency: string, destinationCharge: boolean, euroConfiguration?: string):
  Pick<Stripe.PaymentIntentCreateParams, 'allowed_payment_method_types' | 'payment_method_configuration'> {
  // Only the one-time EUR destination flow supports the bank redirect. The
  // mixed wallet flow has a separate capture, transfer and expiry policy.
  if (destinationCharge && currency.toLowerCase() === 'eur' && euroConfiguration)
    return { payment_method_configuration: euroConfiguration }

  return { allowed_payment_method_types: ['card'] }
}

function unsupportedCheckoutMethods(intent: CheckoutIntent): string[] {
  if (intent.status !== 'requires_payment_method' && intent.status !== 'requires_confirmation')
    return []
  const supported = intent.currency === 'eur' ? ['card', 'link', 'ideal'] : ['card', 'link']
  return intent.payment_method_types?.filter(method => !supported.includes(method)) ?? []
}

async function stripeSandbox(): Promise<CheckoutProvider | { reason: string }> {
  const keys = sandboxKeys()
  if ('reason' in keys)
    return keys

  const { stripe, stacksIdempotencyKey, destinationPaymentIntentParams } = await import('@stacksjs/payments')
  return {
    publishableKey: keys.publishable,
    create: (order, plan) => stripe.paymentIntents.create({
      amount: order.total_amount,
      currency: order.currency.toLowerCase(),
      metadata: {
        orderId: String(order.id), orderUuid: order.uuid,
        ...(plan ? { tipamiConnectOrder: plan.uuid! } : {}),
      },
      ...(plan
        ? {
            ...connectCheckoutMethods(order.currency, isDestinationChargePlan(plan), env.TIPAMI_STRIPE_EUR_CHECKOUT_CONFIGURATION),
            ...(isDestinationChargePlan(plan)
              ? destinationPaymentIntentParams(plan.total_cents, { destination: plan.stripe_account_id, feeCents: connectFee(plan) })
              : { transfer_group: walletTransferGroup(plan.uuid!) }),
          }
        : { automatic_payment_methods: { enabled: true } }),
      // One key per total. An order changed before it was paid is not the
      // order an earlier key was used for, and must not be handed its intent.
    }, { idempotencyKey: stacksIdempotencyKey('tipami.order.intent', order.uuid, ...(order.revision ? [`r${order.revision}`] : [])) }),
    retrieve: id => stripe.paymentIntents.retrieve(id),
    excludeMethods: (id, methods) => stripe.paymentIntents.update(id, {
      excluded_payment_method_types: methods as Stripe.PaymentIntentUpdateParams.ExcludedPaymentMethodType[],
    }),
    destinationReady: destinationIsReady,
    connectFunds: readStripeConnectFunds,
  }
}

async function buyerOrder(orderId: number, buyer: CheckoutBuyer): Promise<CheckoutOrder | undefined> {
  if (!Number.isSafeInteger(orderId) || orderId < 1)
    return

  if ('orderId' in buyer) {
    if (buyer.orderId !== orderId)
      return
    const order = await db.selectFrom('orders').where('id', '=', orderId)
      .where('uuid', '=', buyer.uuid).where('customer_id', '=', buyer.customerId)
      .select(checkoutOrderFields).executeTakeFirst() as CheckoutOrder | undefined
    return order && await ownCharge(order)
  }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return

  const order = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .where('customer_id', 'in', customerIds)
    .select(checkoutOrderFields)
    .executeTakeFirst() as CheckoutOrder | undefined
  return order && await ownCharge(order)
}

/**
 * The order as its own payment sees it.
 *
 * A change made after an order was paid is charged on its own, so the order's
 * total grows past what its payment was for. Everything below compares the
 * payment with the order, and means the part of the order that payment covers.
 */
async function ownCharge(order: CheckoutOrder): Promise<CheckoutOrder> {
  return {
    ...order,
    total_amount: order.total_amount - order.checkout_wallet_cents - await separatelyChargedCents(order.id),
    revision: await unpaidRevision(order.id),
  }
}

const checkoutOrderFields = ['id', 'uuid', 'customer_id', 'business_id', 'total_amount', 'currency', 'status', 'tab_id', 'payment_preference', 'order_type', 'requires_checkout_payment', 'checkout_wallet_cents', 'checkout_wallet_expires_at'] as const

function intentMatches(intent: CheckoutIntent, order: CheckoutOrder, plan: OrderConnectPayment | undefined): boolean {
  return intent.livemode === false && intent.metadata.orderId === String(order.id) && intent.metadata.orderUuid === order.uuid
    && intent.currency === order.currency.toLowerCase() && intent.amount === order.total_amount
    && (!plan || (plan.cash_cents === intent.amount && plan.currency === intent.currency && plan.uuid === intent.metadata.tipamiConnectOrder))
    && connectIntentMatches(intent, plan)
    && (intent.status !== 'succeeded' || intent.amount_received === order.total_amount)
}

async function checkedFunds(plan: OrderConnectPayment | undefined, intent: CheckoutIntent, provider: CheckoutProvider): Promise<CheckedFunds | undefined> {
  if (!plan || !isDestinationChargePlan(plan) || intent.status !== 'succeeded')
    return
  if (!provider.connectFunds)
    return { state: 'waiting' }

  try {
    return await verifyConnectFunds(plan, intent, provider.connectFunds)
  }
  catch {
    return { state: 'waiting' }
  }
}

function refunded(status: string): boolean {
  return status === 'refunded' || status === 'partiallyRefunded'
}

function unavailable(reason: string, order: CheckoutOrder): PaymentSetup {
  return { configured: false, publishableKey: '', reason, amountCents: order.total_amount, currency: order.currency }
}

function paymentBlock(order: { tab_id: unknown, status: unknown, total_amount: unknown, uuid: unknown }): string | undefined {
  if (order.tab_id != null)
    return 'Pay for this round through its table bill.'
  if (order.status === 'CANCELLED' || order.status === 'REFUNDED' || order.status === 'DELIVERED')
    return 'This order is closed for payment.'
  if (!order.uuid || typeof order.total_amount !== 'number' || !Number.isSafeInteger(order.total_amount) || order.total_amount < 1)
    return 'This order has no payable amount.'
}

async function walletPaid(order: CheckoutOrder): Promise<boolean> {
  return order.checkout_wallet_cents > 0 && order.total_amount === 0
    && await orderWalletCents(order.id, true) === order.checkout_wallet_cents
}

function walletExpired(value: unknown): boolean {
  return typeof value === 'number' && value <= Date.now()
}

/** Describe an owned order, reconciling an existing intent even if its confirmation has not arrived. */
export async function nativeOrderPayment(
  orderId: number,
  buyer: Buyer,
  loadProvider = stripeSandbox,
): Promise<{ state: 'complete' | 'closed' } | { state: 'payment', grant: NativePaymentGrant } | null> {
  const order = await buyerOrder(orderId, buyer)
  if (!order)
    return null
  if (order.status === 'CANCELLED' || order.status === 'REFUNDED')
    return { state: 'closed' }
  if (order.checkout_wallet_cents && order.total_amount <= 0)
    return { state: await walletPaid(order) ? 'complete' : 'closed' }
  if (paymentBlock(order) || order.requires_checkout_payment === 0
    || (order.order_type !== 'PICKUP' && order.order_type !== 'DELIVERY'))
    return { state: 'complete' }

  const payment = await db.selectFrom('payments').where('order_id', '=', order.id)
    .where('payment_provider', '=', 'stripe').select(['status', 'transaction_id', 'provider_captured_at']).executeTakeFirst()
  if (payment?.status === 'succeeded' || payment?.status === 'completed')
    return { state: 'complete' }
  if (walletExpired(order.checkout_wallet_expires_at) || (payment && refunded(String(payment.status))))
    return { state: 'closed' }
  if (payment?.transaction_id && (payment.status === 'pending' || payment.status === 'processing')) {
    // A captured card can be processing locally while the merchant's
    // destination transfer and fee reconcile. The buyer can leave checkout.
    if (payment.provider_captured_at && !order.checkout_wallet_cents)
      return { state: 'complete' }
    const confirmed = await confirmPayment(payment.transaction_id, buyer, loadProvider)
    if (confirmed.ok)
      return { state: 'complete' }
    if (confirmed.status === 409 && !confirmed.walletPending)
      return { state: 'closed' }
  }
  if (order.requires_checkout_payment == null && 'reason' in sandboxKeys())
    return { state: 'complete' }

  return { state: 'payment', grant: { orderId, customerId: order.customer_id, uuid: order.uuid } }
}

/** History offers the payment form only for eligible orders with unsettled Stripe payments. */
export async function resumableOrderPayments(orders: Array<Record<string, unknown>>): Promise<Set<number>> {
  const available = new Set<number>()
  if ('reason' in sandboxKeys())
    return available

  const eligible = orders.filter(order => order.requires_checkout_payment !== 0 && !walletExpired(order.checkout_wallet_expires_at)
    && (order.order_type === 'PICKUP' || order.order_type === 'DELIVERY') && !paymentBlock({
    tab_id: order.tab_id,
    status: order.status,
    total_amount: Number(order.total_amount) - Number(order.checkout_wallet_cents ?? 0),
    uuid: order.uuid,
  }))
  if (eligible.length === 0)
    return available

  const ids = eligible.map(order => Number(order.id))
  const walletOrders = new Set(eligible.filter(order => Number(order.checkout_wallet_cents ?? 0) > 0).map(order => Number(order.id)))
  const rows = await db.selectFrom('payments')
    .where('order_id', 'in', ids)
    .where('payment_provider', '=', 'stripe')
    .select(['order_id', 'status', 'transaction_id', 'provider_captured_at'])
    .execute()
  const seen = new Set<number>()
  for (const id of ids)
    available.add(id)
  for (const row of rows) {
    const id = Number(row.order_id)
    if (seen.has(id) || !row.transaction_id || (row.status !== 'pending' && row.status !== 'processing')
      || (row.provider_captured_at && !walletOrders.has(id)))
      available.delete(id)
    seen.add(id)
  }
  return available
}

/** Reuse the stored Stripe intent when a buyer returns to their checkout. */
export async function preparePayment(
  orderId: number,
  buyer: CheckoutBuyer,
  loadProvider = stripeSandbox,
): Promise<PaymentSetup | null> {
  const order = await buyerOrder(orderId, buyer)
  if (!order)
    return null
  if (!['CANCELLED', 'REFUNDED'].includes(order.status) && await walletPaid(order))
    return { configured: false, publishableKey: '', paid: true, amountCents: 0, currency: order.currency }

  const block = paymentBlock(order)
  if (block)
    return unavailable(block, order)
  if (order.checkout_wallet_cents && await orderWalletCents(order.id) !== order.checkout_wallet_cents)
    return unavailable('The wallet credit on this order could not be verified.', order)

  const payments = await db.selectFrom('payments')
    .where('order_id', '=', order.id)
    .where('payment_provider', '=', 'stripe')
    .select(['transaction_id', 'status', 'amount', 'currency'])
    .limit(2)
    .execute() as CheckoutPayment[]
  const payment = payments[0]
  if (payments.length > 1 || (payment && (refunded(payment.status) || !payment.transaction_id)))
    return unavailable('This payment needs to be reviewed before checkout can continue.', order)
  if (!payment && walletExpired(order.checkout_wallet_expires_at))
    return unavailable(t('checkout.wallet_payment_expired'), order)

  const plan = await orderConnectPayment(order.id)
  if (plan && (!plan.uuid || (!isDestinationChargePlan(plan) && !isWalletTransferPlan(plan))
    || plan.cash_cents !== order.total_amount || plan.currency !== order.currency.toLowerCase()))
    return unavailable('The saved payment allocation needs review.', order)

  const provider = await loadProvider()
  if ('reason' in provider)
    return unavailable(provider.reason, order)

  let intent: CheckoutIntent
  try {
    if (payment?.transaction_id) {
      intent = await provider.retrieve(payment.transaction_id)
    }
    else {
      if (plan) {
        if (!order.business_id || !await provider.destinationReady?.(order.business_id, plan.business_connect_account_id, plan.stripe_account_id))
          return unavailable('This merchant cannot receive Stripe test payments right now.', order)
        if (!await claimConnectIntent(plan))
          return unavailable('The Stripe checkout attempt needs review before it can be retried.', order)
      }
      intent = await provider.create(order, plan)
    }
  }
  catch {
    return unavailable('The payment provider could not prepare checkout. Please try again.', order)
  }

  if ((payment && (intent.id !== payment.transaction_id || payment.amount !== order.total_amount
    || payment.currency.toLowerCase() !== order.currency.toLowerCase())) || !intentMatches(intent, order, plan))
    return unavailable('The payment does not match this order.', order)

  // Stripe can advertise additional methods through its dashboard settings.
  // Narrow the same unstarted intent before handing its secret to the buyer.
  // Keep creation parameters stable so Stripe can replay older requests.
  if (provider.excludeMethods) {
    const unsupported = unsupportedCheckoutMethods(intent)
    if (unsupported.length) {
      const revised = await provider.excludeMethods(intent.id, unsupported).catch(() => null)
      if (revised?.id === intent.id && intentMatches(revised, order, plan))
        intent = revised
    }
  }

  const funds = await checkedFunds(plan, intent, provider)
  const { current, paymentStatus, changed } = await db.transaction(async () => {
    const current = await buyerOrder(order.id, buyer)
    if (current && (current.total_amount !== order.total_amount || current.currency !== order.currency || current.revision !== order.revision))
      return { current, changed: true }

    // Retain the provider reference when cancellation wins the race so
    // operations can cancel the intent or refund a late capture.
    return { current, paymentStatus: await savePayment(order, intent, plan, funds) }
  }, sqliteWriteOptions())

  if (!current)
    return null
  if (['CANCELLED', 'REFUNDED', 'DELIVERED'].includes(current.status))
    return unavailable('This order is closed for payment.', current)
  if (changed)
    return unavailable('The order total changed. Open payment again to see the current total.', current)
  if (!paymentStatus || refunded(paymentStatus))
    return unavailable('This payment needs to be reviewed before checkout can continue.', current)

  if (intent.status === 'succeeded' && order.checkout_wallet_cents && paymentStatus === 'processing')
    return unavailable('The wallet credit on this order is still being verified.', current)
  if (intent.status === 'succeeded')
    return { configured: false, publishableKey: '', paid: true, amountCents: order.total_amount, currency: order.currency }
  if (walletExpired(current.checkout_wallet_expires_at))
    return unavailable(t('checkout.wallet_payment_expired'), current)

  if (paymentStatus === 'succeeded' || paymentStatus === 'completed')
    return unavailable('This payment was already recorded.', current)

  if (!intent.client_secret || !['requires_payment_method', 'requires_confirmation', 'requires_action'].includes(intent.status))
    return unavailable(intent.status === 'processing' ? 'The payment is still processing.' : 'This payment is closed.', order)

  if (unsupportedCheckoutMethods(intent).length)
    return unavailable('The payment provider could not prepare checkout. Please try again.', current)

  const bankDeclined = intent.status === 'requires_payment_method'
    && intent.last_payment_error?.code === 'payment_method_customer_decline'
    && intent.last_payment_error.payment_method?.type === 'ideal'
  return {
    configured: true,
    publishableKey: provider.publishableKey,
    clientSecret: intent.client_secret,
    paymentPreference: current.payment_preference === 'wallet' ? 'wallet' : 'card',
    ...(intent.payment_method_types?.includes('ideal') ? { bankRedirect: true } : {}),
    ...(bankDeclined ? { bankDeclined: true } : {}),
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
async function savePayment(
  order: CheckoutOrder,
  intent: CheckoutIntent,
  plan: OrderConnectPayment | undefined,
  funds: CheckedFunds | undefined,
): Promise<string | undefined> {
  let status: 'processing' | 'failed' | 'pending' | 'succeeded' = intent.status === 'processing' ? 'processing' : intent.status === 'canceled' ? 'failed' : 'pending'

  const existing = await db.selectFrom('payments')
    .where('transaction_id', '=', intent.id)
    .select(['id', 'order_id', 'payment_provider', 'status', 'provider_captured_at'])
    .executeTakeFirst()

  if (existing && (existing.order_id !== order.id || existing.payment_provider !== 'stripe' || refunded(existing.status)))
    return

  if (!existing && await db.selectFrom('payments').where('order_id', '=', order.id).where('payment_provider', '=', 'stripe').select('id').executeTakeFirst())
    return

  const capturedAt = existing?.provider_captured_at ?? (intent.status === 'succeeded' ? Date.now() : null)
  if (intent.status === 'succeeded') {
    status = 'processing'
    const fundsConfirmed = !plan || isWalletTransferPlan(plan)
      || (funds?.state === 'matched' && funds.credited && await recordConnectFunds(plan, funds))
    if (fundsConfirmed && (!order.checkout_wallet_cents || await captureOrderWalletCredit(order.id, order.checkout_wallet_cents)))
      status = 'succeeded'
  }

  if (existing) {
    // An older provider response can arrive after the payment settled.
    if (!['pending', 'processing', 'failed'].includes(existing.status)
      || (existing.provider_captured_at && intent.status !== 'succeeded')
      || (status === 'pending' && existing.status !== 'pending'))
      return existing.status

    await db.updateTable('payments').set({ status, provider_captured_at: capturedAt }).where('id', '=', existing.id).execute()
  }
  else {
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
      provider_captured_at: capturedAt,
      reference_number: '',
      notes: 'Stripe test mode. No money moved.',
    } as never).execute()

    await reconcileLateCancellationPayment(order.id)
  }

  if (status === 'succeeded' && plan && isWalletTransferPlan(plan))
    await queueWalletTransfer(plan)
  return status
}

/** Confirm only the sandbox intent already recorded for this buyer's order. */
export async function confirmPayment(
  transactionId: string,
  buyer: CheckoutBuyer,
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

  const plan = await orderConnectPayment(order.id)
  if (intent.id !== transactionId || payment.amount !== order.total_amount
    || payment.currency.toLowerCase() !== order.currency.toLowerCase() || !intentMatches(intent, order, plan))
    return { ok: false, status: 422, reason: 'The payment does not match this order.' }

  if (intent.status !== 'succeeded')
    return { ok: false, status: 422, reason: 'The payment has not succeeded yet.' }

  const funds = await checkedFunds(plan, intent, provider)
  return await db.transaction(async () => {
    const current = await buyerOrder(order.id, buyer)
    if (!current)
      return missing
    if (current.status === 'CANCELLED' || current.status === 'REFUNDED')
      return closed

    const recorded = await db.selectFrom('payments').where('transaction_id', '=', transactionId).select('status').executeTakeFirst()
    if (!recorded || refunded(String(recorded.status)))
      return closed

    if (!intentMatches(intent, current, plan))
      return { ok: false, status: 422, reason: 'The payment does not match this order.' }
    const status = await savePayment(current, intent, plan, funds)
    if (current.checkout_wallet_cents && status === 'processing')
      return { ok: false, status: 409, reason: 'The wallet credit on this order is still being verified.', walletPending: true }
    // The buyer has paid even if Stripe has yet to expose the merchant's transfer and fee.
    return status === 'succeeded' || status === 'completed' || status === 'processing' ? { ok: true } : closed
  }, sqliteWriteOptions())
}

/** A signed Stripe event wakes reconciliation. Its snapshot never settles the ledger. */
export async function settleOrderPaymentEvent(
  intentId: string,
  metadata: Stripe.Metadata,
  loadProvider = stripeSandbox,
): Promise<boolean> {
  const orderId = Number(metadata.orderId)
  if (!Number.isSafeInteger(orderId) || orderId < 1 || !metadata.orderUuid || metadata.orderAdjustment || !/^pi_[a-z0-9]+$/i.test(intentId))
    return true

  const stored = await db.selectFrom('orders').where('id', '=', orderId).select(checkoutOrderFields)
    .executeTakeFirst() as CheckoutOrder | undefined
  const order = stored && await ownCharge(stored)
  const plan = order && await orderConnectPayment(order.id)
  if (!order || plan?.uuid !== metadata.tipamiConnectOrder || order.uuid !== metadata.orderUuid)
    return true

  const provider = await loadProvider()
  if ('reason' in provider)
    return false

  const intent = await provider.retrieve(intentId)
  if (intent.id !== intentId)
    return false

  const funds = await checkedFunds(plan, intent, provider)
  return await db.transaction(async () => {
    const current = await db.selectFrom('orders').where('id', '=', order.id).select(checkoutOrderFields)
      .executeTakeFirst() as CheckoutOrder | undefined
    if (!current || current.uuid !== order.uuid)
      return true

    if (!plan) {
      // Direct checkout records the intent before sending its client secret.
      // An event from an intent superseded by an order change is obsolete.
      const payment = await db.selectFrom('payments').where('order_id', '=', order.id)
        .where('payment_provider', '=', 'stripe').where('transaction_id', '=', intentId).select('id').executeTakeFirst()
      if (!payment)
        return true
    }

    const charge = await ownCharge(current)
    if (!intentMatches(intent, charge, plan))
      return false

    const status = await savePayment(charge, intent, plan, funds)
    const closed = current.status === 'CANCELLED' || current.status === 'REFUNDED'
    return closed || (status !== undefined && (intent.status !== 'succeeded' || status === 'succeeded' || status === 'completed'))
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
