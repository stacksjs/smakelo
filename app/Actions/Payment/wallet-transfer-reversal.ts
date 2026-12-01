import type { OrderConnectPayment } from './order-connect'
import type { WalletReversal, WalletReversalProvider, WalletTransfer } from './wallet-transfer-provider'
import { walletTransferObjectId } from './wallet-transfer'

export async function verifyWalletTransferReversal(
  plan: OrderConnectPayment,
  transfer: WalletTransfer,
  reversal: WalletReversal,
  expected: { sourceCents: number, merchantCents: number },
  provider: Pick<WalletReversalProvider, 'recipientRefund'>,
): Promise<'matched' | 'pending' | 'review'> {
  const recipientId = walletTransferObjectId(transfer.destination_payment)
  if (!recipientId || !/^trr_[a-z0-9]+$/i.test(reversal.id)
    || walletTransferObjectId(reversal.transfer) !== transfer.id || reversal.source_refund !== null
    || !Number.isSafeInteger(expected.sourceCents) || expected.sourceCents < 1 || expected.sourceCents > transfer.amount
    || !Number.isSafeInteger(expected.merchantCents) || expected.merchantCents < 1 || expected.merchantCents > plan.merchant_cents
    || reversal.amount !== expected.sourceCents || reversal.currency !== transfer.currency)
    return 'review'

  const refundId = walletTransferObjectId(reversal.destination_payment_refund)
  const credit = reversal.balance_transaction
  if (!refundId || !credit || typeof credit === 'string')
    return 'pending'
  // Stripe records the original transfer as the source of the platform credit.
  if (walletTransferObjectId(credit.source) !== transfer.id || credit.currency !== transfer.currency
    || credit.amount !== expected.sourceCents || credit.net !== expected.sourceCents)
    return 'review'

  const refund = await provider.recipientRefund(plan.stripe_account_id, refundId)
  if (refund.id !== refundId || refund.amount !== expected.sourceCents || refund.currency !== transfer.currency
    || walletTransferObjectId(refund.charge) !== recipientId || (refund.status !== 'succeeded' && refund.status !== 'pending'))
    return 'review'

  const balance = refund.balance_transaction
  if (refund.status === 'pending' || !balance || typeof balance === 'string')
    return 'pending'
  return walletTransferObjectId(balance.source) === refundId && balance.currency === plan.currency
    && balance.net === -expected.merchantCents ? 'matched' : 'review'
}
