import type { OrderConnectPayment } from './order-connect'
import type { TransferFunding, WalletTransfer, WalletTransferProvider } from './wallet-transfer-provider'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { orderWalletCents } from '../Loyalty/wallet-credit'
import { ledgerDescription } from '../Money/entry-description'
import { isWalletTransferPlan, orderConnectPayment, walletTransferGroup } from './order-connect'
import { stripeWalletTransfers } from './wallet-transfer-provider'

export type WalletTransferState = 'awaiting_balance' | 'awaiting_confirmation' | 'review' | 'settled'
type ActivePlan = OrderConnectPayment & { uuid: string, wallet_credit_cents: number, cash_cents: number }
const replaySeconds = 23 * 60 * 60
const retryDelays = [15, 60, 120, 300, 900, 1800, 3600]

async function enqueueTransfer(orderId: number, attempt: number, delay: number): Promise<void> {
  await storeJob('ReconcileWalletTransfer', {
    queue: 'merchant-transfers', payload: { orderId, attempt }, delay, maxTries: 5, backoff: [5, 15, 60, 300],
  })
}

/** Called inside the same transaction that confirms the buyer's tender. */
export async function queueWalletTransfer(plan: OrderConnectPayment): Promise<void> {
  const queued = await db.updateTable('order_connect_payments').set({ transfer_state: 'awaiting_confirmation' }).where('id', '=', plan.id)
    .where('transfer_state', 'is', null).where('stripe_transfer_id', 'is', null)
    .returning('id').executeTakeFirst()
  if (queued)
    await enqueueTransfer(plan.order_id, 0, 0)
}

export function walletTransferObjectId(value: string | { id: string } | null | undefined) {
  return typeof value === 'string' ? value : value?.id
}

export function walletTransferFunding(plan: OrderConnectPayment): TransferFunding | null {
  if (!plan.transfer_started_at) return null
  const { transfer_funding_currency: currency, transfer_funding_cents: cents, transfer_fx_quote_id: fxQuote, transfer_fx_expires_at: fxExpiresAt } = plan
  if (!currency || typeof cents !== 'number' || !Number.isSafeInteger(cents) || cents < 1
    || (currency === plan.currency ? fxQuote !== null || fxExpiresAt !== null || cents !== plan.merchant_cents
      : currency !== 'usd' || plan.currency !== 'eur' || !fxQuote || !fxExpiresAt))
    throw new Error('The stored Stripe transfer attempt is inconsistent.')
  return { currency, cents, fxQuote, fxExpiresAt }
}

async function paidWalletOrder(plan: ActivePlan): Promise<number | null> {
  const order = await db.selectFrom('orders').where('id', '=', plan.order_id)
    .select(['business_id', 'currency', 'status', 'checkout_wallet_cents']).executeTakeFirst()
  if (!order?.business_id || ['CANCELLED', 'REFUNDED'].includes(String(order.status))
    || String(order.currency).toLowerCase() !== plan.currency || order.checkout_wallet_cents !== plan.wallet_credit_cents
    || await orderWalletCents(plan.order_id, true) !== plan.wallet_credit_cents)
    return null

  const payment = await db.selectFrom('payments').where('order_id', '=', plan.order_id)
    .select(['amount', 'currency', 'payment_provider', 'status', 'transaction_id']).limit(2).execute()
  if (plan.cash_cents === 0)
    return payment.length === 0 ? order.business_id : null
  const [cash] = payment
  return payment.length === 1 && cash?.payment_provider === 'stripe' && /^pi_[a-z0-9]+$/i.test(cash.transaction_id ?? '')
    && ['succeeded', 'completed'].includes(String(cash.status)) && Number(cash.amount) === plan.cash_cents
    && String(cash.currency).toLowerCase() === plan.currency ? order.business_id : null
}

function samePlan(current: OrderConnectPayment | undefined, saved: ActivePlan): current is ActivePlan {
  return Boolean(current && current.uuid === saved.uuid && current.currency === saved.currency && current.cash_cents === saved.cash_cents
    && current.wallet_credit_cents === saved.wallet_credit_cents && current.merchant_cents === saved.merchant_cents
    && current.stripe_account_id === saved.stripe_account_id && current.business_connect_account_id === saved.business_connect_account_id)
}

async function startAttempt(plan: ActivePlan, funding: TransferFunding, now: number): Promise<OrderConnectPayment | null> {
  return await db.transaction(async () => {
    const current = await orderConnectPayment(plan.order_id)
    if (!samePlan(current, plan) || current.stripe_transfer_id || !await paidWalletOrder(current))
      return null
    if (current.transfer_started_at)
      return current
    await db.updateTable('order_connect_payments').set({
      transfer_funding_currency: funding.currency, transfer_funding_cents: funding.cents,
      transfer_fx_quote_id: funding.fxQuote, transfer_fx_expires_at: funding.fxExpiresAt,
      transfer_started_at: now, transfer_state: 'awaiting_confirmation',
    }).where('id', '=', current.id).execute()
    return await orderConnectPayment(plan.order_id) ?? null
  }, sqliteWriteOptions())
}

export function walletTransferMatches(transfer: WalletTransfer, plan: OrderConnectPayment, group: string, funding: TransferFunding): boolean {
  return transfer.livemode === false && /^tr_[a-z0-9]+$/i.test(transfer.id) && transfer.transfer_group === group
    && transfer.metadata.tipamiConnectOrder === plan.uuid && walletTransferObjectId(transfer.destination) === plan.stripe_account_id
    && transfer.amount === funding.cents && transfer.currency === funding.currency
    && transfer.source_type === 'card' && transfer.source_transaction === null
}

export async function verifyWalletRecipient(transfer: WalletTransfer, plan: OrderConnectPayment, funding: TransferFunding, provider: Pick<WalletTransferProvider, 'recipientPayment'>) {
  return (await readWalletRecipient(transfer, plan, funding, provider)).state
}

export async function readWalletRecipient(transfer: WalletTransfer, plan: OrderConnectPayment, funding: TransferFunding, provider: Pick<WalletTransferProvider, 'recipientPayment'>) {
  const recipientId = walletTransferObjectId(transfer.destination_payment)
  if (!recipientId)
    return { state: 'awaiting_confirmation' } as const
  const recipient = await provider.recipientPayment(plan.stripe_account_id, recipientId)
  if (recipient.id !== recipientId || recipient.livemode !== false || !recipient.paid || walletTransferObjectId(recipient.source_transfer) !== transfer.id
    || recipient.amount !== funding.cents || recipient.currency !== funding.currency)
    return { state: 'review' } as const
  const balance = recipient.balance_transaction
  if (!balance || typeof balance === 'string')
    return { state: 'awaiting_confirmation' } as const
  if (walletTransferObjectId(balance.source) !== recipientId || balance.currency !== plan.currency || balance.net !== plan.merchant_cents)
    return { state: 'review' } as const
  return { state: 'matched', rate: balance.currency === funding.currency ? 1 : balance.exchange_rate } as const
}

async function confirmTransfer(transfer: WalletTransfer, plan: ActivePlan, group: string, funding: TransferFunding, provider: WalletTransferProvider): Promise<WalletTransferState> {
  if (!walletTransferMatches(transfer, plan, group, funding) || transfer.reversed || transfer.amount_reversed !== 0)
    return 'review'
  const verified = await verifyWalletRecipient(transfer, plan, funding, provider)
  if (verified !== 'matched')
    return verified

  return await db.transaction(async () => {
    const current = await orderConnectPayment(plan.order_id)
    if (!samePlan(current, plan))
      return 'review'
    if (current.stripe_transfer_id)
      return current.stripe_transfer_id === transfer.id ? 'settled' : 'review'
    const businessId = await paidWalletOrder(current)
    if (!businessId)
      return 'review'

    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(), order_id: current.order_id, party_type: 'business', party_id: businessId,
      kind: 'payout', amount_cents: -current.merchant_cents, currency: current.currency,
      ...ledgerDescription('stripe_merchant_transfer'), external_reference: transfer.id,
    }).execute()
    await db.updateTable('order_connect_payments').set({
      stripe_transfer_id: transfer.id, transfer_state: 'settled',
    }).where('id', '=', current.id).execute()
    return 'settled'
  }, sqliteWriteOptions())
}

async function attemptTransfer(plan: ActivePlan, provider: WalletTransferProvider, now: () => number): Promise<WalletTransferState> {
  const group = walletTransferGroup(plan.uuid)
  const previous = await provider.list(group)
  const latest = await orderConnectPayment(plan.order_id)
  if (!samePlan(latest, plan))
    return 'review'
  if (latest.stripe_transfer_id)
    return 'settled'
  let funding = walletTransferFunding(latest)
  if (previous.has_more || previous.data.length > 1)
    return 'review'
  if (previous.data[0])
    return funding ? await confirmTransfer(previous.data[0], plan, group, funding, provider) : 'review'

  const businessId = await paidWalletOrder(plan)
  if (!businessId || !await provider.destinationReady(businessId, plan.business_connect_account_id, plan.stripe_account_id))
    return 'review'

  let started = latest.transfer_started_at
  if (!funding) {
    const candidate = await provider.funding(plan.stripe_account_id, plan.currency, plan.merchant_cents)
    if (!candidate)
      return 'awaiting_balance'
    const current = await startAttempt(plan, candidate, now())
    if (!current)
      return 'review'
    funding = walletTransferFunding(current)
    started = current.transfer_started_at
  }
  if (!funding || !started)
    return 'review'
  if (await provider.available(funding.currency) < funding.cents)
    return 'awaiting_balance'
  const sendAt = now()
  if (sendAt < started || sendAt - started >= replaySeconds || (funding.fxExpiresAt !== null && funding.fxExpiresAt - sendAt <= 15))
    return 'review'
  if (!await paidWalletOrder(plan))
    return 'review'

  const transfer = await provider.create(plan.stripe_account_id, group, plan.uuid, funding)
  return await confirmTransfer(transfer, plan, group, funding, provider)
}

export async function reconcileWalletTransfer(
  orderId: number,
  loadProvider: () => Promise<WalletTransferProvider | null> = stripeWalletTransfers,
  now = () => Math.floor(Date.now() / 1000),
): Promise<WalletTransferState | null> {
  const plan = await orderConnectPayment(orderId)
  if (!plan?.uuid || !isWalletTransferPlan(plan) || plan.wallet_credit_cents === null || plan.cash_cents === null)
    return null
  if (plan.stripe_transfer_id)
    return 'settled'
  const active = { ...plan, uuid: plan.uuid, wallet_credit_cents: plan.wallet_credit_cents, cash_cents: plan.cash_cents }
  const provider = await loadProvider()
  const state = provider ? await attemptTransfer(active, provider, now).catch(() => 'awaiting_confirmation' as const) : 'review'
  if (state !== 'settled') {
    await db.updateTable('order_connect_payments').set({ transfer_state: state })
      .where('id', '=', plan.id).where('stripe_transfer_id', 'is', null).execute()
  }
  return state
}

export async function runWalletTransferJob(orderId: number, attempt: number): Promise<void> {
  const state = await reconcileWalletTransfer(orderId)
  if (state !== 'awaiting_balance' && state !== 'awaiting_confirmation')
    return
  const delay = retryDelays[attempt]
  if (delay !== undefined) {
    await enqueueTransfer(orderId, attempt + 1, delay)
  }
  else {
    await db.updateTable('order_connect_payments').set({ transfer_state: 'review' })
      .where('order_id', '=', orderId).where('stripe_transfer_id', 'is', null).execute()
  }
}

export async function pendingWalletTransfers() {
  return await db.selectFrom('order_connect_payments as plan')
    .innerJoin('orders', 'orders.id', '=', 'plan.order_id')
    .leftJoin('businesses as merchant', 'merchant.id', '=', 'orders.business_id')
    .where('plan.wallet_credit_cents', '>', 0)
    .where('plan.stripe_transfer_id', 'is', null)
    .where('orders.status', 'not in', ['CANCELLED', 'REFUNDED'])
    .where('plan.transfer_state', 'in', ['awaiting_balance', 'awaiting_confirmation', 'review'])
    .select(['plan.order_id as orderId', 'merchant.name as businessName', 'plan.currency',
      'plan.merchant_cents as merchantCents', 'plan.transfer_state as state'])
    .orderBy('plan.order_id', 'asc').execute()
}

export async function recheckWalletTransfer(orderId: number): Promise<boolean> {
  return await db.transaction(async () => {
    const plan = await orderConnectPayment(orderId)
    if (!plan?.uuid || !isWalletTransferPlan(plan) || plan.stripe_transfer_id
      || plan.wallet_credit_cents === null || plan.cash_cents === null
      || !['review', 'awaiting_confirmation'].includes(plan.transfer_state ?? ''))
      return false
    if (!await paidWalletOrder({ ...plan, uuid: plan.uuid, wallet_credit_cents: plan.wallet_credit_cents, cash_cents: plan.cash_cents }))
      return false
    if (plan.transfer_state === 'review') {
      await db.updateTable('order_connect_payments').set({ transfer_state: 'awaiting_confirmation' })
        .where('id', '=', plan.id).execute()
      await enqueueTransfer(orderId, 0, 0)
    }
    return true
  }, sqliteWriteOptions())
}
