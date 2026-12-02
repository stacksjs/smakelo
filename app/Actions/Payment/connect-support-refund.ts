import type { Stripe } from '@stacksjs/payments'
import type { OrderConnectPayment, ReadConnectFunds } from './order-connect'
import { connectFee, verifyConnectFunds } from './order-connect'

export type ConnectRefund = Pick<Stripe.Refund, 'id' | 'payment_intent' | 'amount' | 'currency' | 'status' | 'metadata'>
  & Partial<Pick<Stripe.Refund, 'charge' | 'transfer_reversal'>>

export type ReadTransferReversal = (transferId: string, reversalId: string) => Promise<
  Pick<Stripe.TransferReversal, 'id' | 'amount' | 'currency' | 'transfer' | 'source_refund'>
>

export interface SupportConnectProvider {
  funds: ReadConnectFunds
  reversal: ReadTransferReversal
}

export type SupportConnectSettlement = {
  status: 'matched'
  merchantCents: number
  reversalId: string | null
} | { status: 'waiting' | 'review' }

function idOf(value: { id: string } | string | null | undefined): string | undefined {
  return typeof value === 'string' ? value : value?.id
}

type MatchedFunds = Extract<Awaited<ReturnType<typeof verifyConnectFunds>>, { state: 'matched' }>

async function readLinkedTransferReversal(funds: MatchedFunds, refundId: string, reversalId: string, read: ReadTransferReversal) {
  const reversal = await read(funds.transferId, reversalId)
  return reversal.id === reversalId && idOf(reversal.transfer) === funds.transferId && idOf(reversal.source_refund) === refundId
    && reversal.currency === funds.transferCurrency && Number.isSafeInteger(reversal.amount) && reversal.amount > 0
    ? reversal : null
}

export async function verifyLinkedTransferReversals(
  funds: MatchedFunds,
  intentId: string,
  currency: string,
  refunds: Array<Omit<ConnectRefund, 'payment_intent'> & Partial<Pick<ConnectRefund, 'payment_intent'>>>,
  read: ReadTransferReversal,
) {
  const checked = new Map<string, { id: string, amount: number }>()
  const seen = new Set<string>()
  for (const refund of refunds) {
    if (refund.status !== 'succeeded' || idOf(refund.charge) !== funds.chargeId
      || idOf(refund.payment_intent) !== intentId || refund.currency !== currency || checked.has(refund.id))
      return { status: 'review' } as const
    const id = idOf(refund.transfer_reversal)
    if (!id)
      return { status: 'waiting' } as const
    if (seen.has(id))
      return { status: 'review' } as const
    const reversal = await readLinkedTransferReversal(funds, refund.id, id, read)
    if (!reversal)
      return { status: 'review' } as const
    seen.add(id)
    checked.set(refund.id, { id, amount: reversal.amount })
  }
  return { status: 'matched', checked, total: [...checked.values()].reduce((sum, reversal) => sum + reversal.amount, 0) } as const
}

export type FailedDestinationRefundSettlement = {
  state: 'verified'
  transferReversal: { cents: number, currency: string }
  chargeFeeRefunded: { cents: number, currency: string }
} | { state: 'pending' | 'mismatch' | 'unavailable', transferReversal?: never, chargeFeeRefunded?: never }

export async function verifyFailedDestinationRefundSettlement(
  plan: OrderConnectPayment,
  refund: ConnectRefund,
  provider: SupportConnectProvider,
): Promise<FailedDestinationRefundSettlement> {
  const chargeId = idOf(refund.charge)
  const intentId = idOf(refund.payment_intent)
  if (refund.status !== 'failed' || !chargeId || !intentId || refund.currency !== plan.currency)
    return { state: 'mismatch' }
  if (!plan.stripe_charge_id || !plan.stripe_transfer_id || (connectFee(plan) > 0 && !plan.stripe_fee_id))
    return { state: 'pending' }
  if (plan.stripe_charge_id !== chargeId)
    return { state: 'mismatch' }

  const funds = await verifyConnectFunds(plan, { id: intentId, latest_charge: chargeId }, provider.funds)
  if (funds.state !== 'matched')
    return { state: funds.state === 'waiting' ? 'pending' : 'mismatch' }
  if (plan.stripe_transfer_id !== funds.transferId || plan.stripe_fee_id !== funds.feeId
    || !Number.isSafeInteger(funds.transferReversed) || funds.transferReversed < 0 || funds.transferReversed > funds.transferAmount
    || !Number.isSafeInteger(funds.feeRefunded) || funds.feeRefunded < 0 || funds.feeRefunded > connectFee(plan))
    return { state: 'mismatch' }

  const reversalId = idOf(refund.transfer_reversal)
  if (!reversalId)
    return { state: 'pending' }
  const reversal = await readLinkedTransferReversal(funds, refund.id, reversalId, provider.reversal)
  if (!reversal)
    return { state: 'mismatch' }
  if (reversal.amount > funds.transferReversed)
    return { state: 'pending' }

  return {
    state: 'verified',
    transferReversal: { cents: reversal.amount, currency: reversal.currency },
    chargeFeeRefunded: { cents: funds.feeRefunded, currency: plan.currency },
  }
}

/** Verify actual Stripe settlement against the immutable order destination and previously booked refunds. */
export async function verifySupportConnectSettlement(
  plan: OrderConnectPayment,
  intent: Pick<Stripe.PaymentIntent, 'id' | 'latest_charge'>,
  refunds: ConnectRefund[],
  prior: { refundCents: number, merchantCents: number },
  current: ConnectRefund | undefined,
  provider: SupportConnectProvider,
): Promise<SupportConnectSettlement> {
  const funds = await verifyConnectFunds(plan, intent, provider.funds)
  if (funds.state !== 'matched')
    return { status: funds.state }

  if (plan.stripe_charge_id !== funds.chargeId || plan.stripe_transfer_id !== funds.transferId || plan.stripe_fee_id !== funds.feeId
    || !Number.isSafeInteger(funds.chargeRefunded) || !Number.isSafeInteger(funds.transferReversed)
    || !Number.isSafeInteger(funds.feeRefunded) || funds.feeRefunded < 0 || funds.feeRefunded > connectFee(plan)
    || funds.transferReversed < 0 || funds.transferReversed > funds.transferAmount)
    return { status: 'review' }

  const refunded = refunds.reduce((sum, refund) => sum + refund.amount, 0)
  if (refunded !== prior.refundCents + (current?.amount ?? 0) || refunded > plan.total_cents)
    return { status: 'review' }
  if (funds.chargeRefunded !== refunded)
    return { status: 'waiting' }
  if (refunded === plan.total_cents && !funds.reversed)
    return { status: 'waiting' }

  const fee = connectFee(plan)
  const priorFees = prior.refundCents - prior.merchantCents
  const feeDelta = funds.feeRefunded - priorFees
  if (!current) {
    if (feeDelta !== 0)
      return { status: 'review' }
  }
  else if (feeDelta < 0 || feeDelta > current.amount) {
    return { status: 'review' }
  }
  else if (refunded < plan.total_cents) {
    // Stripe rounds each proportional application-fee refund on its own.
    const proportion = current.amount * fee / plan.total_cents
    if (feeDelta < Math.floor(proportion))
      return { status: 'waiting' }
    if (feeDelta > Math.ceil(proportion))
      return { status: 'review' }
  }

  const linked = await verifyLinkedTransferReversals(funds, intent.id, plan.currency, refunds, provider.reversal)
  if (linked.status !== 'matched')
    return { status: linked.status }
  if (linked.total !== funds.transferReversed)
    return { status: 'waiting' }
  const reversalId = current ? linked.checked.get(current.id)?.id ?? null : null
  if (current && !reversalId)
    return { status: 'review' }

  const merchantCents = (current?.amount ?? 0) - feeDelta
  if (prior.merchantCents + merchantCents > plan.merchant_cents)
    return { status: 'review' }
  return { status: 'matched', merchantCents, reversalId }
}
