import type { OrderConnectPayment } from './order-connect'
import type { WalletReversalProvider } from './wallet-transfer-provider'
import { db } from '@stacksjs/database/runtime'
import { ledgerDescription } from '../Money/entry-description'
import { isWalletTransferPlan, orderConnectPayment, supportConnectPayoutReversals, walletTransferGroup } from './order-connect'
import { inspectWalletReversals } from './wallet-support-refund'
import { verifyWalletRecipient, walletTransferFunding, walletTransferMatches } from './wallet-transfer'
import { stripeWalletTransfers } from './wallet-transfer-provider'
import { verifyWalletTransferReversal } from './wallet-transfer-reversal'

export type WalletCancellationOutcome = { state: 'none' | 'pending' | 'review' } | { state: 'reversed', transferId: string }

export async function reconcileWalletCancellation(
  plan: OrderConnectPayment,
  cancellation: string,
  loadProvider: () => Promise<WalletReversalProvider | null> = stripeWalletTransfers,
): Promise<WalletCancellationOutcome> {
  if (!plan.uuid || !isWalletTransferPlan(plan))
    return { state: 'review' }
  if (plan.reversed_at && plan.stripe_transfer_id)
    return { state: 'reversed', transferId: plan.stripe_transfer_id }
  const funding = walletTransferFunding(plan)
  if (!funding)
    return { state: plan.stripe_transfer_id ? 'review' : 'none' }

  const provider = await loadProvider()
  if (!provider)
    return { state: 'review' }
  const group = walletTransferGroup(plan.uuid)
  const list = await provider.list(group)
  if (list.has_more || list.data.length > 1)
    return { state: 'review' }
  const [transfer] = list.data
  // A committed attempt might have reached Stripe even if the create
  // response or its list entry is not yet available. Never send a transfer
  // after cancellation, and keep the uncertainty in Payment Review.
  if (!transfer)
    return { state: 'pending' }
  if ((plan.stripe_transfer_id && plan.stripe_transfer_id !== transfer.id) || !walletTransferMatches(transfer, plan, group, funding))
    return { state: 'review' }
  const recipient = await verifyWalletRecipient(transfer, plan, funding, provider)
  if (recipient !== 'matched')
    return { state: recipient === 'review' ? 'review' : 'pending' }

  const history = await inspectWalletReversals(plan, transfer, provider, { cancellation })
  if (history.state !== 'matched')
    return { state: history.state }
  if (await supportConnectPayoutReversals(plan.order_id) !== history.supportMerchantCents)
    return { state: 'review' }
  const sourceCents = funding.cents - history.supportSourceCents
  const merchantCents = plan.merchant_cents - history.supportMerchantCents
  const reversal = history.cancellation
  if (sourceCents === 0 && merchantCents === 0 && !reversal && transfer.reversed)
    return { state: 'reversed', transferId: transfer.id }
  if (sourceCents < 1 || merchantCents < 1)
    return { state: 'review' }
  if (!reversal) {
    await provider.reverse(transfer.id, sourceCents, cancellation)
    return { state: 'pending' }
  }
  const proof = await verifyWalletTransferReversal(plan, transfer, reversal, {
    sourceCents,
    merchantCents,
  }, provider)
  if (proof !== 'matched')
    return { state: proof }
  if (!transfer.reversed || transfer.amount_reversed !== funding.cents)
    return { state: 'pending' }
  return { state: 'reversed', transferId: transfer.id }
}

/** Record both sides if Stripe settled the transfer after the order closed. */
export async function recordWalletCancellation(plan: OrderConnectPayment, transferId: string): Promise<boolean> {
  const current = await orderConnectPayment(plan.order_id)
  if (!current || current.id !== plan.id || current.merchant_cents !== plan.merchant_cents
    || current.stripe_account_id !== plan.stripe_account_id || current.currency !== plan.currency
    || (current.stripe_transfer_id && current.stripe_transfer_id !== transferId))
    return false
  if (current.reversed_at)
    return current.stripe_transfer_id === transferId
  const order = await db.selectFrom('orders').where('id', '=', plan.order_id).select(['business_id', 'status']).executeTakeFirst()
  if (!order?.business_id || !['CANCELLED', 'REFUNDED'].includes(order.status))
    return false

  const entry = { order_id: plan.order_id, party_type: 'business' as const, party_id: order.business_id,
    kind: 'payout' as const, currency: plan.currency, external_reference: transferId }
  const partial = await supportConnectPayoutReversals(plan.order_id)
  if (partial < 0 || partial > plan.merchant_cents || (partial > 0 && !current.stripe_transfer_id))
    return false
  if (!current.stripe_transfer_id) {
    await db.insertInto('ledger_entries').values({ ...entry, uuid: crypto.randomUUID(),
      amount_cents: -plan.merchant_cents, ...ledgerDescription('stripe_merchant_transfer') }).execute()
  }
  if (partial < plan.merchant_cents) {
    await db.insertInto('ledger_entries').values({ ...entry, uuid: crypto.randomUUID(),
      amount_cents: plan.merchant_cents - partial, ...ledgerDescription('stripe_transfer_reversal') }).execute()
  }
  await db.updateTable('order_connect_payments').set({ stripe_transfer_id: transferId, transfer_state: 'settled',
    reversed_at: Math.floor(Date.now() / 1000) }).where('id', '=', current.id).execute()
  return true
}
