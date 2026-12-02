import type { Stripe } from '@stacksjs/payments'
import type { Pricing } from '../Order/pricing'
import process from 'node:process'
import { db } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { ledgerDescription } from '../Money/entry-description'
import { sandboxKeys } from './sandbox'

export type OrderConnectPayment = NonNullable<Awaited<ReturnType<typeof orderConnectPayment>>>

type IntentFields = Partial<Pick<Stripe.PaymentIntent, 'transfer_data' | 'application_fee_amount' | 'transfer_group'>>
type MatchedFunds = {
  state: 'matched'
  chargeId: string
  transferId: string
  feeId: string | null
  credited: boolean
  reversed: boolean
  chargeRefunded: number
  transferAmount: number
  transferReversed: number
  transferCurrency: string
  feeRefunded: number
}
type ConnectFunds = MatchedFunds | { state: 'waiting' | 'review' }
type ChargeBalanceTransaction = Pick<Stripe.BalanceTransaction, 'amount' | 'currency' | 'exchange_rate' | 'source'>

export type ReadConnectFunds = (chargeId: string) => Promise<{
  charge: Pick<Stripe.Charge, 'id' | 'livemode' | 'payment_intent' | 'currency' | 'amount' | 'amount_captured' | 'amount_refunded'
    | 'paid' | 'captured' | 'transfer_data' | 'transfer' | 'application_fee' | 'application_fee_amount'>
    & { balance_transaction?: ChargeBalanceTransaction | string | null }
  transfer: Pick<Stripe.Transfer, 'id' | 'livemode' | 'destination' | 'source_transaction' | 'currency' | 'amount' | 'reversed' | 'amount_reversed'> | null
  fee: Pick<Stripe.ApplicationFee, 'id' | 'livemode' | 'account' | 'currency' | 'amount' | 'amount_refunded'
    | 'originating_transaction' | 'charge' | 'refunded'> | null
}>

export function orderStripeWebhookSecret(): string | null {
  const secret = process.env.STRIPE_ORDER_WEBHOOK_SECRET ?? ''
  return !('reason' in sandboxKeys()) && /^whsec_[a-z0-9]+$/i.test(secret) ? secret : null
}

export async function orderConnectDestination(businessSlug: string) {
  if (!env.TIPAMI_STRIPE_CONNECT_ENABLED || !orderStripeWebhookSecret())
    return

  const account = await db.selectFrom('business_connect_accounts')
    .innerJoin('businesses', 'businesses.id', '=', 'business_connect_accounts.business_id')
    .where('businesses.slug', '=', businessSlug)
    .where('businesses.is_partner', '=', 1)
    .where('businesses.deleted_at', 'is', null)
    .select(['business_connect_accounts.id', 'business_connect_accounts.business_id',
      'business_connect_accounts.stripe_account_id', 'business_connect_accounts.country'])
    .executeTakeFirst()
  if (account && typeof account.id === 'number' && typeof account.business_id === 'number'
    && typeof account.stripe_account_id === 'string' && account.stripe_account_id)
    return { id: account.id, businessId: account.business_id, stripeAccountId: account.stripe_account_id, country: account.country }
}

type OrderConnectDestination = NonNullable<Awaited<ReturnType<typeof orderConnectDestination>>>

/** The settlement shares and tenders of one authoritative checkout price. */
export function connectAllocation(pricing: Pricing, walletCreditCents: number) {
  const taxCents = pricing.taxCents
  const merchantCents = pricing.split.businessCents - (pricing.taxMode === 'inclusive' ? taxCents : 0)
  const platformCents = pricing.split.platformCents
  const courierCents = pricing.split.courierCents
  const totalCents = pricing.totalCents
  const cashCents = totalCents - walletCreditCents
  if (![merchantCents, platformCents, courierCents, taxCents, totalCents, cashCents, walletCreditCents].every(cents => Number.isSafeInteger(cents) && cents >= 0)
    || merchantCents < 1 || merchantCents + platformCents + courierCents + taxCents !== totalCents)
    return null

  return {
    total_cents: totalCents,
    cash_cents: cashCents,
    wallet_credit_cents: walletCreditCents,
    merchant_cents: merchantCents,
    platform_cents: platformCents,
    courier_cents: courierCents,
    tax_cents: taxCents,
  }
}

/** The order and its verified payment allocation are saved in the same write transaction. */
export async function saveOrderConnectPayment(orderId: number, account: OrderConnectDestination, currency: string, pricing: Pricing, walletCreditCents: number): Promise<OrderConnectPayment> {
  const code = currency.toLowerCase()
  const allocation = connectAllocation(pricing, walletCreditCents)
  if ((code !== 'usd' && code !== 'eur') || (code === 'eur' ? 'DE' : 'US') !== account.country || !allocation)
    throw new Error('The saved order cannot be allocated to its Stripe destination.')

  return await db.insertInto('order_connect_payments').values({
    uuid: crypto.randomUUID(),
    order_id: orderId,
    business_connect_account_id: account.id,
    stripe_account_id: account.stripeAccountId,
    currency: code,
    ...allocation,
  }).returningAll().executeTakeFirstOrThrow()
}

export async function orderConnectPayment(orderId: number) {
  const plan = await db.selectFrom('order_connect_payments').where('order_id', '=', orderId).selectAll().executeTakeFirst()
  if (plan && plan.cash_cents === null && plan.wallet_credit_cents === null)
    return { ...plan, cash_cents: plan.total_cents, wallet_credit_cents: 0 }
  return plan
}

export function isDestinationChargePlan(plan: OrderConnectPayment): boolean {
  return plan.wallet_credit_cents === 0 && plan.cash_cents === plan.total_cents
}

export function isWalletTransferPlan(plan: OrderConnectPayment): boolean {
  const { cash_cents: cash, wallet_credit_cents: credit } = plan
  return cash !== null && credit !== null && Number.isSafeInteger(cash) && Number.isSafeInteger(credit)
    && cash >= 0 && credit > 0 && cash + credit === plan.total_cents
}

export function walletTransferGroup(order: string): string {
  return `tipami.wallet.${order}`
}

export function connectFee(plan: OrderConnectPayment): number {
  return plan.platform_cents + plan.courier_cents + plan.tax_cents
}

export function connectIntentMatches(intent: IntentFields, plan: OrderConnectPayment | undefined): boolean {
  if (!plan)
    return !intent.transfer_data?.destination && !intent.application_fee_amount

  if (plan.uuid && isWalletTransferPlan(plan))
    return !intent.transfer_data && !intent.application_fee_amount && intent.transfer_group === walletTransferGroup(plan.uuid)

  return isDestinationChargePlan(plan) && intent.transfer_data?.destination === plan.stripe_account_id
    && (intent.application_fee_amount ?? 0) === connectFee(plan)
    && (intent.transfer_data.amount == null || intent.transfer_data.amount === plan.total_cents)
}

/** Stripe keeps intent idempotency keys for at least 24 hours. */
export async function claimConnectIntent(plan: OrderConnectPayment): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000)
  await db.updateTable('order_connect_payments').set({ intent_started_at: now })
    .where('id', '=', plan.id).where('intent_started_at', 'is', null).execute()

  const current = await orderConnectPayment(plan.order_id)
  const startedAt = current?.intent_started_at
  return Boolean(startedAt && startedAt <= now && now - startedAt < 23 * 60 * 60)
}

function objectId(object: { id: string } | string | null | undefined): string | undefined {
  return typeof object === 'string' ? object : object?.id
}

export async function readStripeConnectFunds(chargeId: string, options?: Stripe.RequestOptions) {
  const { stripe } = await import('@stacksjs/payments')
  const charge = await stripe.charges.retrieve(chargeId, { expand: ['balance_transaction'] }, options)
  const transferId = objectId(charge.transfer)
  const feeId = objectId(charge.application_fee)
  const [transfer, fee] = await Promise.all([
    transferId ? stripe.transfers.retrieve(transferId, {}, options) : null,
    feeId ? stripe.applicationFees.retrieve(feeId, {}, options) : null,
  ])
  return { charge, transfer, fee }
}

export async function verifyConnectFunds(
  plan: OrderConnectPayment,
  intent: Pick<Stripe.PaymentIntent, 'id'> & Partial<Pick<Stripe.PaymentIntent, 'latest_charge'>>,
  read: ReadConnectFunds,
): Promise<ConnectFunds> {
  if (!isDestinationChargePlan(plan))
    return { state: 'review' }

  const chargeId = objectId(intent.latest_charge)
  if (!chargeId)
    return { state: 'waiting' }

  const { charge, transfer, fee } = await read(chargeId)
  const feeCents = connectFee(plan)
  if (charge.id !== chargeId || charge.livemode !== false || objectId(charge.payment_intent) !== intent.id || !charge.paid || !charge.captured
    || charge.currency !== plan.currency || charge.amount !== plan.total_cents || charge.amount_captured !== plan.total_cents
    || charge.transfer_data?.destination !== plan.stripe_account_id || (charge.application_fee_amount ?? 0) !== feeCents)
    return { state: 'review' }

  if (!transfer || (feeCents > 0 && !fee))
    return { state: 'waiting' }

  if (transfer.id !== objectId(charge.transfer) || transfer.livemode !== false
    || objectId(transfer.destination) !== plan.stripe_account_id || objectId(transfer.source_transaction) !== chargeId
    || (fee && (fee.id !== objectId(charge.application_fee) || fee.livemode !== false
      || objectId(fee.account) !== plan.stripe_account_id || fee.currency !== plan.currency || fee.amount !== feeCents
      || (objectId(fee.originating_transaction) ?? objectId(fee.charge)) !== chargeId)))
    return { state: 'review' }

  if (transfer.currency === plan.currency) {
    if (transfer.amount !== plan.total_cents)
      return { state: 'review' }
  }
  else {
    // Stripe settles some destination transfers in the platform balance currency.
    const balance = charge.balance_transaction
    if (!balance || typeof balance === 'string')
      return { state: 'waiting' }
    if (objectId(balance.source) !== chargeId || balance.currency !== transfer.currency || balance.amount !== transfer.amount
      || !Number.isSafeInteger(balance.amount) || balance.amount < 1 || typeof balance.exchange_rate !== 'number'
      || !Number.isFinite(balance.exchange_rate) || balance.exchange_rate <= 0)
      return { state: 'review' }
  }

  const reversed = charge.amount_refunded === plan.total_cents && transfer.reversed === true
    && transfer.amount_reversed === transfer.amount && (!fee || (fee.refunded && fee.amount_refunded === feeCents))
  const credited = charge.amount_refunded === 0 && !transfer.reversed && transfer.amount_reversed === 0 && !fee?.refunded && !fee?.amount_refunded
  return {
    state: 'matched', chargeId, transferId: transfer.id, feeId: fee?.id ?? null, credited, reversed,
    chargeRefunded: charge.amount_refunded,
    transferAmount: transfer.amount, transferReversed: transfer.amount_reversed, transferCurrency: transfer.currency,
    feeRefunded: fee?.amount_refunded ?? 0,
  }
}

export async function supportConnectPayoutReversals(orderId: number): Promise<number> {
  const [row] = await db.unsafe(`
    SELECT COALESCE(SUM(amount_cents), 0) AS cents
    FROM ledger_entries
    WHERE order_id = ? AND kind = 'payout' AND party_type = 'business'
      AND external_reference LIKE 'support-connect-refund:%'
  `, [orderId]).execute() as Array<{ cents: number }>
  return Number(row?.cents ?? 0)
}

/** Called by checkout or cancellation inside their existing ledger write transaction. */
export async function recordConnectFunds(plan: OrderConnectPayment, funds: MatchedFunds): Promise<boolean> {
  const current = await orderConnectPayment(plan.order_id)
  if (!current)
    return false

  const order = await db.selectFrom('orders').where('id', '=', plan.order_id).select('business_id').executeTakeFirst()
  if (typeof order?.business_id !== 'number' || (current.stripe_charge_id && (current.stripe_charge_id !== funds.chargeId
    || current.stripe_transfer_id !== funds.transferId || current.stripe_fee_id !== funds.feeId)))
    return false

  if (!current.stripe_charge_id) {
    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(),
      order_id: plan.order_id,
      party_type: 'business',
      party_id: order.business_id,
      kind: 'payout',
      amount_cents: -plan.merchant_cents,
      currency: plan.currency,
      ...ledgerDescription('stripe_merchant_transfer'),
      external_reference: funds.transferId,
    }).execute()
    await db.updateTable('order_connect_payments').set({
      stripe_charge_id: funds.chargeId, stripe_transfer_id: funds.transferId, stripe_fee_id: funds.feeId,
    }).where('id', '=', plan.id).execute()
  }

  if (funds.reversed && !current.reversed_at) {
    const partial = await supportConnectPayoutReversals(plan.order_id)
    const remaining = plan.merchant_cents - partial
    if (!Number.isSafeInteger(partial) || partial < 0 || remaining < 0)
      return false
    if (remaining > 0)
      await db.insertInto('ledger_entries').values({
        uuid: crypto.randomUUID(),
        order_id: plan.order_id,
        party_type: 'business',
        party_id: order.business_id,
        kind: 'payout',
        amount_cents: remaining,
        currency: plan.currency,
        ...ledgerDescription('stripe_transfer_reversal'),
        external_reference: funds.transferId,
      }).execute()
    await db.updateTable('order_connect_payments').set({ reversed_at: Math.floor(Date.now() / 1000) })
      .where('id', '=', plan.id).execute()
  }

  return !current.reversed_at || funds.reversed
}
