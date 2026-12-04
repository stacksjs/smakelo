import type { Stripe } from '@stacksjs/payments'
import type { FailedDestinationRefundSettlement, SupportConnectProvider } from '../Payment/connect-support-refund'
import type { WalletReversalProvider } from '../Payment/wallet-transfer-provider'
import { db } from '@stacksjs/database/runtime'
import { paymentNotice } from '../Payment/checkout'
import { verifyFailedDestinationRefundSettlement } from '../Payment/connect-support-refund'
import { isDestinationChargePlan, isWalletTransferPlan, orderConnectPayment, readStripeConnectFunds } from '../Payment/order-connect'
import { readWalletSupportSettlement } from '../Payment/wallet-support-refund'
import { stripeWalletTransfers } from '../Payment/wallet-transfer-provider'
import { supportRefundLedgerMatches } from './support-refund-ledger'

type ProviderReference = string | { id: string } | null
type RefundBalance = Pick<Stripe.BalanceTransaction, 'amount' | 'currency' | 'exchange_rate' | 'fee' | 'id' | 'net' | 'source' | 'status' | 'type'>
type RefundCharge = Pick<Stripe.Charge, 'id' | 'amount_captured' | 'currency' | 'disputed' | 'livemode' | 'metadata' | 'paid' | 'payment_intent'>
type RefundEvidence = Pick<Stripe.Refund, 'amount' | 'currency' | 'id' | 'metadata' | 'payment_intent' | 'status'> & {
  charge: string | RefundCharge | null
  balance_transaction: string | RefundBalance | null
  failure_balance_transaction?: string | RefundBalance | null
  failure_reason?: Stripe.Refund['failure_reason']
  transfer_reversal?: Stripe.Refund['transfer_reversal']
}

type ReadRefund = (id: string) => Promise<RefundEvidence | null>
const stripeReadOptions = { timeout: 5_000, maxNetworkRetries: 0 }

const stripeConnectProvider: SupportConnectProvider = {
  funds: id => readStripeConnectFunds(id, stripeReadOptions),
  async reversal(transferId, reversalId) {
    const { stripe } = await import('@stacksjs/payments')
    return await stripe.transfers.retrieveReversal(transferId, reversalId, {}, stripeReadOptions)
  },
}

export interface SupportRefundSettlement {
  state: 'awaiting_return' | 'available' | 'disputed' | 'mismatch' | 'pending' | 'unavailable'
  cardCents: number
  walletCents: number
  ledger: 'verified' | 'mismatch'
  currency: string
  balance?: { amountCents: number, feeCents: number, netCents: number, currency: string }
  connect?: (FailedDestinationRefundSettlement & { merchantDebit?: never }) | {
    state: 'verified'
    transferReversal: { cents: number, currency: string }
    merchantDebit: { cents: number, currency: string }
    chargeFeeRefunded?: never
  }
}

async function readStripeRefund(id: string): Promise<RefundEvidence | null> {
  if (!paymentNotice().sandbox)
    return null
  const { stripe } = await import('@stacksjs/payments')
  return await stripe.refunds.retrieve(id, {
    expand: ['charge', 'balance_transaction', 'failure_balance_transaction'],
  }, stripeReadOptions)
}

function reference(value: ProviderReference): string | undefined {
  return typeof value === 'string' ? value : value?.id
}

function matchesBalance(row: RefundBalance, refund: RefundEvidence, direction: 1 | -1, original?: RefundBalance): boolean {
  // Stripe can omit the exchange rate when it reverses the original converted debit in full.
  const originalRate = original && original.currency === row.currency && row.amount === -original.amount ? original.exchange_rate : null
  const rate = row.currency === refund.currency ? 1 : row.exchange_rate ?? originalRate
  return reference(row.source) === refund.id && ['usd', 'eur'].includes(row.currency)
    && typeof rate === 'number' && Number.isFinite(rate) && rate > 0
    && Number.isSafeInteger(row.amount) && Number.isSafeInteger(row.net) && Number.isSafeInteger(row.fee)
    && row.amount * direction === Math.round(refund.amount * rate) && row.net === row.amount - row.fee
}

export async function readSupportRefundSettlement(
  id: number,
  readRefund: ReadRefund = readStripeRefund,
  connectProvider = stripeConnectProvider,
  loadWalletProvider: () => Promise<Omit<WalletReversalProvider, 'reverse'> | null> = stripeWalletTransfers,
): Promise<SupportRefundSettlement | null> {
  const [issue] = await db.unsafe(`
    SELECT issue.uuid, issue.order_id, issue.stripe_refund_id, issue.approved_cents, issue.tax_refund_cents, issue.fault_party,
      orders.uuid AS order_uuid, orders.currency, orders.business_id,
      COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
        WHERE restoration.order_issue_id = issue.id), 0) AS wallet_cents
    FROM order_issues AS issue
    JOIN orders ON orders.id = issue.order_id
    WHERE issue.id = ? AND issue.status = 'refund_settlement_review' AND issue.resolution_type = 'refund'
  `, [id]).execute() as Array<{
    uuid: string, order_id: number, stripe_refund_id: string | null, approved_cents: number, order_uuid: string,
    tax_refund_cents: number, fault_party: string, business_id: number, currency: string, wallet_cents: number,
  }>
  if (!issue?.stripe_refund_id)
    return null

  const currency = issue.currency.toLowerCase()
  const cardCents = issue.approved_cents - issue.wallet_cents
  const ledger = await supportRefundLedgerMatches(issue, { business_id: issue.business_id, currency }, issue.wallet_cents)
  const summary = { cardCents, walletCents: issue.wallet_cents, currency, ledger: ledger ? 'verified' as const : 'mismatch' as const }
  const refund = await readRefund(issue.stripe_refund_id).catch(() => null)
  if (!refund)
    return { ...summary, state: 'unavailable' }

  const intent = reference(refund.payment_intent)
  const charge = refund.charge
  if (refund.id !== issue.stripe_refund_id || refund.status !== 'failed' || refund.amount !== cardCents
    || refund.currency !== currency || refund.metadata?.tipamiOrderIssue !== issue.uuid
    || !intent || !Number.isSafeInteger(cardCents) || cardCents < 1
    || !charge || typeof charge === 'string' || charge.livemode !== false || charge.paid !== true
    || reference(charge.payment_intent) !== intent
    || charge.amount_captured < cardCents || charge.currency !== currency || charge.metadata.orderAdjustment
    || charge.metadata.orderId !== String(issue.order_id) || charge.metadata.orderUuid !== issue.order_uuid)
    return { ...summary, state: 'mismatch' }

  const payment = await db.selectFrom('payments').where('order_id', '=', issue.order_id)
    .where('payment_provider', '=', 'stripe').where('transaction_id', '=', intent)
    .select(['amount', 'currency']).executeTakeFirst()
  if (!payment || charge.amount_captured !== payment.amount || payment.currency.toLowerCase() !== currency)
    return { ...summary, state: 'mismatch' }

  const disputed = charge.disputed || refund.failure_reason === 'charge_for_pending_refund_disputed'
  const returned = refund.failure_balance_transaction
  if (!returned)
    return { ...summary, state: disputed ? 'disputed' : 'awaiting_return' }

  const original = refund.balance_transaction
  if (typeof returned === 'string' || !original || typeof original === 'string' || original.id === returned.id
    || original.type !== 'refund' || returned.type !== 'refund_failure'
    || !matchesBalance(original, refund, -1) || !matchesBalance(returned, refund, 1, original) || returned.net <= 0
    || !['available', 'pending'].includes(returned.status))
    return { ...summary, state: 'mismatch' }

  const plan = await orderConnectPayment(issue.order_id)
  let connect: SupportRefundSettlement['connect']
  if (plan) {
    if (isDestinationChargePlan(plan)) {
      connect = await verifyFailedDestinationRefundSettlement(plan, { ...refund, charge: charge.id }, connectProvider)
        .catch(() => ({ state: 'unavailable' as const }))
    }
    else if (isWalletTransferPlan(plan)) {
      connect = await readWalletSupportSettlement(plan, { id, uuid: issue.uuid, order_id: issue.order_id },
        { refundId: refund.id, walletCents: issue.wallet_cents }, loadWalletProvider)
        .catch(() => ({ state: 'unavailable' as const }))
    }
  }
  const balanceState = returned.status === 'available' ? 'available' : 'pending'
  return { ...summary, state: disputed ? 'disputed' : balanceState, ...(connect && { connect }),
    balance: { amountCents: returned.amount, feeCents: returned.fee, netCents: returned.net, currency: returned.currency } }
}
