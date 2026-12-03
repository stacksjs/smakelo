import type { OrderConnectPayment } from './order-connect'
import type { WalletReversal, WalletReversalProvider, WalletTransfer } from './wallet-transfer-provider'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { walletTransferGroup } from './order-connect'
import { readWalletRecipient, walletTransferFunding, walletTransferMatches, walletTransferObjectId } from './wallet-transfer'
import { verifyWalletTransferReversal } from './wallet-transfer-reversal'

type Unverified = { state: 'pending' } | { state: 'review' }
type IssueReference = { id: number, uuid: string, order_id: number }
type ReadWalletReversals = Omit<WalletReversalProvider, 'reverse'>

type WalletSupportAttempt = {
  uuid: string
  order_id: number
  order_issue_id: number
  source_cents: number
  merchant_cents: number
  wallet_cents: number
  stripe_refund_id: string | null
}

export async function walletSupportAttempts(plan: OrderConnectPayment) {
  return await db.unsafe(`
    SELECT issue.uuid, issue.order_id, reversal.order_issue_id, reversal.source_cents, reversal.merchant_cents,
      reversal.wallet_cents, reversal.stripe_refund_id
    FROM order_wallet_transfer_reversals AS reversal
    JOIN order_issues AS issue ON issue.id = reversal.order_issue_id
    WHERE reversal.order_connect_payment_id = ?
  `, [plan.id]).execute() as WalletSupportAttempt[]
}

export async function inspectWalletReversals(
  plan: OrderConnectPayment,
  transfer: WalletTransfer,
  provider: ReadWalletReversals,
  expected: { issueId?: number, cancellation?: string } = {},
): Promise<Unverified | {
  state: 'matched'
  supportSourceCents: number
  supportMerchantCents: number
  current?: WalletReversal
  cancellation?: WalletReversal
}> {
  const attempts = await walletSupportAttempts(plan)
  const list = await provider.reversals(transfer.id)
  if (list.has_more || attempts.some(row => row.order_id !== plan.order_id))
    return { state: 'review' }
  const remaining = new Map(attempts.map(row => [row.uuid, row]))
  const refundIds = new Set<string>()
  let supportSourceCents = 0
  let supportMerchantCents = 0
  let current: WalletReversal | undefined
  let cancellation: WalletReversal | undefined

  for (const reversal of list.data) {
    const issue = reversal.metadata?.tipamiOrderIssue
    const close = reversal.metadata?.tipamiCancellationId
    const refundId = walletTransferObjectId(reversal.destination_payment_refund)
    if (refundId && refundIds.has(refundId))
      return { state: 'review' }
    if (refundId)
      refundIds.add(refundId)
    if (close && !issue && close === expected.cancellation && !cancellation) {
      cancellation = reversal
      continue
    }
    const attempt = issue ? remaining.get(issue) : undefined
    if (!attempt || close)
      return { state: 'review' }
    const proof = await verifyWalletTransferReversal(plan, transfer, reversal, {
      sourceCents: attempt.source_cents,
      merchantCents: attempt.merchant_cents,
    }, provider)
    if (proof !== 'matched')
      return { state: proof }
    remaining.delete(attempt.uuid)
    supportSourceCents += attempt.source_cents
    supportMerchantCents += attempt.merchant_cents
    if (attempt.order_issue_id === expected.issueId)
      current = reversal
  }

  if (supportMerchantCents > plan.merchant_cents || supportSourceCents > transfer.amount)
    return { state: 'review' }
  if ([...remaining.values()].some(row => row.order_issue_id !== expected.issueId)
    || transfer.amount_reversed !== supportSourceCents + (cancellation?.amount ?? 0)
    || transfer.reversed !== (transfer.amount_reversed === transfer.amount))
    return { state: 'pending' }
  return { state: 'matched', supportSourceCents, supportMerchantCents, current, cancellation }
}

function sourcePortion(merchant: number, sourceLeft: number, merchantLeft: number, rate: number | null | undefined) {
  if (merchant === merchantLeft)
    return sourceLeft
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0)
    return 0
  const source = Math.round(merchant / rate)
  // A partial write must leave an exact remainder for a future cancellation.
  return [source, source - 1, source + 1].find(candidate => candidate > 0 && candidate < sourceLeft
    && Math.round(candidate * rate) === merchant
    && Math.round((sourceLeft - candidate) * rate) === merchantLeft - merchant) ?? 0
}

async function readSettledWalletTransfer(plan: OrderConnectPayment, provider: ReadWalletReversals) {
  if (!plan.uuid)
    return { state: 'review' } as const
  const funding = walletTransferFunding(plan)
  if (!funding || !plan.stripe_transfer_id)
    return { state: plan.transfer_state === 'review' ? 'review' : 'pending' } as const
  const group = walletTransferGroup(plan.uuid)
  const list = await provider.list(group)
  if (list.has_more || list.data.length > 1)
    return { state: 'review' } as const
  const [transfer] = list.data
  if (!transfer)
    return { state: 'pending' } as const
  if (plan.stripe_transfer_id !== transfer.id || !walletTransferMatches(transfer, plan, group, funding))
    return { state: 'review' } as const
  const recipient = await readWalletRecipient(transfer, plan, funding, provider)
  if (recipient.state !== 'matched')
    return { state: recipient.state === 'review' ? 'review' : 'pending' } as const
  return { state: 'matched', funding, transfer, rate: recipient.rate } as const
}

export async function readWalletSupportSettlement(
  plan: OrderConnectPayment,
  issue: IssueReference,
  tender: { walletCents: number, refundId: string },
  loadProvider: () => Promise<ReadWalletReversals | null>,
) {
  const attempt = (await walletSupportAttempts(plan)).find(row => row.order_issue_id === issue.id)
  const booked = await db.selectFrom('ledger_entries').where('order_id', '=', plan.order_id)
    .where('kind', '=', 'payout').where('external_reference', 'like', `support-connect-refund:${issue.uuid}:%`)
    .select(['external_reference', 'currency', 'amount_cents']).execute()
  if (!attempt)
    return booked.length ? { state: 'mismatch' } as const : undefined
  if (attempt.order_id !== issue.order_id || attempt.uuid !== issue.uuid
    || attempt.wallet_cents !== tender.walletCents || attempt.stripe_refund_id !== tender.refundId)
    return { state: 'mismatch' } as const

  const provider = await loadProvider()
  if (!provider)
    return { state: 'unavailable' } as const
  const transfer = await readSettledWalletTransfer(plan, provider)
  if (transfer.state !== 'matched')
    return { state: transfer.state === 'review' ? 'mismatch' : 'pending' } as const
  const cancellation = await db.selectFrom('delivery_cancellations').where('order_id', '=', plan.order_id)
    .select('uuid').executeTakeFirst()
  const cancellationUuid = typeof cancellation?.uuid === 'string' ? cancellation.uuid : undefined
  const history = await inspectWalletReversals(plan, transfer.transfer, provider, { issueId: issue.id, cancellation: cancellationUuid })
  if (history.state !== 'matched')
    return { state: history.state === 'review' ? 'mismatch' : 'pending' } as const
  const reversal = history.current
  if (!reversal)
    return { state: 'pending' } as const
  const [entry] = booked
  if (!entry || booked.length !== 1 || entry.external_reference !== `support-connect-refund:${issue.uuid}:${reversal.id}`
    || entry.currency !== plan.currency || entry.amount_cents !== attempt.merchant_cents)
    return { state: 'mismatch' } as const
  return {
    state: 'verified',
    transferReversal: { cents: reversal.amount, currency: reversal.currency },
    merchantDebit: { cents: attempt.merchant_cents, currency: plan.currency },
  } as const
}

export async function reconcileWalletSupportReversal(
  plan: OrderConnectPayment,
  issue: IssueReference,
  merchantLiability: number,
  tender: { walletCents: number, refundId: string | null },
  provider: WalletReversalProvider,
  readOnly: boolean,
): Promise<Unverified | { state: 'matched', merchantCents: number, reversalId: string | null } | { state: 'cancelled' }> {
  const settled = await readSettledWalletTransfer(plan, provider)
  if (settled.state !== 'matched')
    return settled
  const { funding, transfer, rate } = settled
  const history = await inspectWalletReversals(plan, transfer, provider, { issueId: issue.id })
  if (history.state !== 'matched')
    return history
  const previous = (await walletSupportAttempts(plan)).find(row => row.order_issue_id === issue.id)
  if (history.current && previous)
    return { state: 'matched', merchantCents: previous.merchant_cents, reversalId: history.current.id }

  const merchantLeft = plan.merchant_cents - history.supportMerchantCents
  const merchantCents = Math.min(merchantLiability, merchantLeft)
  if (merchantCents === 0)
    return previous ? { state: 'review' } : { state: 'matched', merchantCents: 0, reversalId: null }
  const sourceCents = sourcePortion(merchantCents, funding.cents - history.supportSourceCents, merchantLeft, rate)
  if (sourceCents <= 0)
    return { state: 'review' }
  if (readOnly)
    return { state: 'pending' }

  const attempt = await db.transaction(async () => {
    const existing = await db.selectFrom('order_wallet_transfer_reversals').where('order_issue_id', '=', issue.id).selectAll().executeTakeFirst()
    if (existing)
      return existing
    const current = await db.selectFrom('orders').where('id', '=', issue.order_id).select('status').executeTakeFirst()
    if (!current || ['CANCELLED', 'REFUNDED'].includes(String(current.status)))
      return null
    return await db.insertInto('order_wallet_transfer_reversals').values({
      order_connect_payment_id: plan.id, order_issue_id: issue.id, source_cents: sourceCents,
      merchant_cents: merchantCents, wallet_cents: tender.walletCents, stripe_refund_id: tender.refundId,
      started_at: Math.floor(Date.now() / 1000),
    }).returningAll().executeTakeFirstOrThrow()
  }, sqliteWriteOptions())
  if (!attempt)
    return { state: 'cancelled' }
  const elapsed = Math.floor(Date.now() / 1000) - attempt.started_at
  if (attempt.order_connect_payment_id !== plan.id || attempt.source_cents !== sourceCents
    || attempt.merchant_cents !== merchantCents || attempt.wallet_cents !== tender.walletCents
    || attempt.stripe_refund_id !== tender.refundId || elapsed < 0 || elapsed >= 23 * 3600)
    return { state: 'review' }

  await provider.reverse(transfer.id, sourceCents, issue.uuid, 'support')
  return { state: 'pending' }
}
