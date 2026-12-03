import type { Stripe } from '@stacksjs/payments'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { orderWalletCents, restoreOrderWalletCredit } from '../Loyalty/wallet-credit'
import { ledgerDescription } from '../Money/entry-description'
import { paymentNotice } from '../Payment/checkout'
import { verifySupportConnectSettlement } from '../Payment/connect-support-refund'
import type { ConnectRefund, SupportConnectProvider, SupportConnectSettlement } from '../Payment/connect-support-refund'
import { connectIntentMatches, isWalletTransferPlan, orderConnectPayment, readStripeConnectFunds, supportConnectPayoutReversals } from '../Payment/order-connect'
import type { OrderConnectPayment } from '../Payment/order-connect'
import { stripeWalletTransfers } from '../Payment/wallet-transfer-provider'
import type { WalletReversalProvider } from '../Payment/wallet-transfer-provider'
import { reconcileWalletSupportReversal, walletSupportAttempts } from '../Payment/wallet-support-refund'
import { originalOrderCashCents } from './adjustment-charges'
import { matchesOriginalOrderIntent } from './refund'
import type { RefundIntent } from './refund'

type Outcome = {
  status: 'pending' | 'refund_review' | 'refund_failed' | 'refund_uncertain' | 'refund_superseded' | 'refunded'
  refundId?: string
  walletCents?: number
  settlement?: Extract<SupportConnectSettlement, { status: 'matched' }>
  walletTransfer?: boolean
}

export interface IssueRefundProvider {
  intent: (id: string) => Promise<RefundIntent>
  refunds: (paymentId: string) => Promise<ConnectRefund[]>
  create: (paymentId: string, amount: number, reference: string, intent: RefundIntent) => Promise<ConnectRefund>
  connect?: SupportConnectProvider
}

const delays = [15, 30, 60, 300, 900, 1800, 3600, 7200]

export async function enqueueIssueRefund(issueId: number, requestedAt = Date.now(), attempt = 0, delay = 0, readOnly = false): Promise<void> {
  await storeJob('ReconcileOrderIssueRefund', {
    queue: 'delivery-refunds',
    payload: { issueId, requestedAt, attempt, readOnly },
    delay,
    maxTries: 5,
    backoff: [5, 15, 60, 300],
  })
}

async function stripeIssueRefundProvider(): Promise<IssueRefundProvider | null> {
  if (!paymentNotice().sandbox)
    return null
  const { stripe, stacksIdempotencyKey, connectRefundParams } = await import('@stacksjs/payments')
  return {
    intent: id => stripe.paymentIntents.retrieve(id),
    async refunds(paymentId) {
      const refunds: ConnectRefund[] = []
      for await (const refund of stripe.refunds.list({ payment_intent: paymentId, limit: 100 }))
        refunds.push(refund)
      return refunds
    },
    create: (paymentId, amount, reference, intent) => stripe.refunds.create(
      connectRefundParams(intent, { amount, metadata: { tipamiOrderIssue: reference } }),
      { idempotencyKey: stacksIdempotencyKey('tipami.order.issue-refund', reference, paymentId) },
    ),
    connect: {
      funds: readStripeConnectFunds,
      reversal: (transferId, reversalId) => stripe.transfers.retrieveReversal(transferId, reversalId),
    },
  }
}

function findIssue(id: number) {
  return db.selectFrom('order_issues').where('id', '=', id)
    .select(['id', 'uuid', 'order_id', 'status', 'approved_cents', 'tax_refund_cents',
      'fault_party', 'stripe_refund_id', 'updated_at']).executeTakeFirst()
}

type Issue = NonNullable<Awaited<ReturnType<typeof findIssue>>>

export async function recordSupportRefundFailure(
  refund: Pick<Stripe.Refund, 'id' | 'payment_intent' | 'metadata' | 'status' | 'amount' | 'currency'>,
): Promise<boolean> {
  const intentId = typeof refund.payment_intent === 'string' ? refund.payment_intent : refund.payment_intent?.id
  const issueUuid = refund.metadata?.tipamiOrderIssue
  if (refund.status !== 'failed' || !intentId || !issueUuid || !/^re_[a-z0-9]+$/i.test(refund.id)
    || !Number.isSafeInteger(refund.amount) || refund.amount < 1)
    return true

  return await db.transaction(async () => {
    const [issue] = await db.unsafe(`
      SELECT issue.id, issue.order_id, issue.status, issue.approved_cents, issue.stripe_refund_id, payments.currency,
        COALESCE((SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
          WHERE restoration.order_issue_id = issue.id), 0) AS wallet_restored_cents
      FROM order_issues AS issue
      JOIN payments ON payments.order_id = issue.order_id AND payments.payment_provider = 'stripe' AND payments.transaction_id = ?
      WHERE issue.uuid = ? AND issue.resolution_type = 'refund' AND issue.status IN ('refund_processing', 'refunded')
      LIMIT 1
    `, [intentId, issueUuid]).execute() as Array<{
      id: number, order_id: number, status: string, approved_cents: number, stripe_refund_id: string | null,
      currency: string, wallet_restored_cents: number,
    }>
    if (!issue || refund.currency !== issue.currency.toLowerCase())
      return true

    // The worker may already have read success while the failure arrived.
    // Let Stripe retry this event after the worker records its outcome.
    if (issue.status === 'refund_processing')
      return Boolean(issue.stripe_refund_id && issue.stripe_refund_id !== refund.id)
    if (issue.stripe_refund_id !== refund.id || issue.approved_cents - issue.wallet_restored_cents !== refund.amount)
      return true

    const updatedAt = new Date().toISOString()
    await db.updateTable('order_issues').set({ status: 'refund_settlement_review', updated_at: updatedAt })
      .where('id', '=', issue.id).execute()
    await db.updateTable('delivery_cancellations').set({ payment_state: 'review', updated_at: updatedAt })
      .where('order_id', '=', issue.order_id).where('payment_state', 'in', ['pending', 'refunded']).execute()
    return true
  }, sqliteWriteOptions())
}

export function supportRefundSettlementReview(orderId: number) {
  return db.selectFrom('order_issues').where('order_id', '=', orderId)
    .where('status', '=', 'refund_settlement_review').select('id').executeTakeFirst()
}

async function anotherRefundInFlight(issue: Issue) {
  const order = await db.selectFrom('orders').where('id', '=', issue.order_id).select('checkout_wallet_cents').executeTakeFirst()
  if (order?.checkout_wallet_cents || await orderConnectPayment(issue.order_id)) {
    return await db.selectFrom('order_issues').where('order_id', '=', issue.order_id)
      .where('id', '!=', issue.id).where('status', 'in', ['refund_processing', 'refund_uncertain'])
      .select('id').executeTakeFirst()
  }
}

export async function recheckOrderIssueRefund(id: number): Promise<boolean> {
  return await db.transaction(async () => {
    const current = await findIssue(id)
    if (!current || !['refund_review', 'refund_uncertain'].includes(current.status)
      || await supportRefundSettlementReview(current.order_id) || await anotherRefundInFlight(current))
      return false
    await db.updateTable('order_issues').set({ status: 'refund_processing', updated_at: new Date().toISOString() })
      .where('id', '=', id).execute()
    await enqueueIssueRefund(id, Date.now(), 0, 0, true)
    return true
  }, sqliteWriteOptions())
}

async function connectSettlement(
  plan: OrderConnectPayment,
  intent: RefundIntent,
  refunds: ConnectRefund[],
  current: ConnectRefund | undefined,
  provider: SupportConnectProvider | undefined,
): Promise<SupportConnectSettlement> {
  if (!provider)
    return { status: 'review' }

  const preceding = await db.selectFrom('order_issues').where('order_id', '=', plan.order_id)
    .where('status', '=', 'refunded').where('stripe_refund_id', 'is not', null)
    .select(['uuid', 'stripe_refund_id', 'approved_cents']).execute()
  const byId = new Map(preceding.map(issue => [issue.stripe_refund_id, issue]))
  const settled = refunds.filter(refund => refund.status === 'succeeded' && refund.id !== current?.id)
  for (const refund of settled) {
    const issue = byId.get(refund.id)
    if (!issue || refund.amount !== issue.approved_cents || refund.metadata?.tipamiOrderIssue !== issue.uuid)
      return { status: 'review' }
    byId.delete(refund.id)
  }
  if (byId.size)
    return { status: 'waiting' }

  const prior = {
    refundCents: preceding.reduce((sum, issue) => sum + Number(issue.approved_cents), 0),
    merchantCents: await supportConnectPayoutReversals(plan.order_id),
  }
  if (prior.merchantCents < 0 || prior.merchantCents > prior.refundCents)
    return { status: 'review' }

  return await verifySupportConnectSettlement(
    plan, intent, current ? [...settled, current] : settled, prior, current, provider,
  )
}

async function walletTenderRefund(issue: Issue, cash: number, credit: number, approved: number) {
  if (!Number.isSafeInteger(cash) || cash < 0 || !Number.isSafeInteger(credit) || credit < 1
    || await orderWalletCents(issue.order_id, true) !== credit)
    return null

  const previous = await db.unsafe(`
    SELECT issue.approved_cents, issue.stripe_refund_id, COALESCE(SUM(restoration.amount_cents), 0) AS restored
    FROM order_issues AS issue
    LEFT JOIN order_wallet_restorations AS restoration ON restoration.order_issue_id = issue.id
    WHERE issue.order_id = ? AND issue.id <> ? AND issue.resolution_type = 'refund'
      AND issue.status IN ('refunded', 'auto_approved')
    GROUP BY issue.id
  `, [issue.order_id, issue.id]).execute() as Array<{ approved_cents: number, stripe_refund_id: string | null, restored: number }>
  const receipts = new Map<string, number>()
  let restored = 0
  for (const row of previous) {
    const card = row.approved_cents - row.restored
    if (!Number.isSafeInteger(card) || !Number.isSafeInteger(row.restored) || card < 0 || row.restored < 0
      || (card > 0 && (!row.stripe_refund_id || receipts.has(row.stripe_refund_id)))
      || (card === 0 && (!row.restored || row.stripe_refund_id)))
      return null
    if (row.stripe_refund_id)
      receipts.set(row.stripe_refund_id, card)
    restored += row.restored
  }
  const cashAvailable = cash - [...receipts.values()].reduce((sum, amount) => sum + amount, 0)
  // Existing cash refunds count first. Return only the remainder to the
  // original wallet grants once the order's original card tender is exhausted.
  const cashRefund = Math.min(approved, cashAvailable)
  const walletRefund = approved - cashRefund
  if (cashAvailable < 0 || walletRefund > credit - restored)
    return null
  return { cashRefund, walletRefund, receipts }
}

async function completeWalletRefund(
  issue: Issue,
  plan: OrderConnectPayment | undefined,
  walletCents: number | undefined,
  refundId: string | undefined,
  readOnly: boolean,
  loadWalletProvider: () => Promise<WalletReversalProvider | null>,
): Promise<Outcome> {
  if (!plan)
    return { status: 'refunded', refundId, walletCents }
  const liability = issue.fault_party === 'merchant' ? issue.approved_cents - issue.tax_refund_cents : 0
  if (liability === 0)
    return { status: 'refunded', refundId, walletCents, walletTransfer: true }
  const provider = await loadWalletProvider()
  if (!provider)
    return { status: 'pending', refundId }
  const result = await reconcileWalletSupportReversal(plan, issue, liability, {
    walletCents: walletCents ?? 0, refundId: refundId ?? null,
  }, provider, readOnly)
  if (result.state === 'cancelled')
    return { status: 'refund_superseded', refundId }
  if (result.state === 'pending')
    return { status: 'pending', refundId }
  if (result.state === 'review')
    return { status: 'refund_uncertain', refundId }
  return {
    status: 'refunded', refundId, walletCents, walletTransfer: true,
    settlement: { status: 'matched', merchantCents: result.merchantCents, reversalId: result.reversalId },
  }
}

async function providerOutcome(
  issue: Issue,
  requestedAt: number,
  loadProvider: () => Promise<IssueRefundProvider | null>,
  readOnly: boolean,
  loadWalletProvider: () => Promise<WalletReversalProvider | null>,
): Promise<Outcome> {
  const [order] = await db.unsafe(`
    SELECT orders.id AS order_id, orders.uuid AS order_uuid, orders.currency, orders.business_id, orders.checkout_wallet_cents,
      ${originalOrderCashCents} AS total_amount
    FROM orders WHERE orders.id = ?
  `, [issue.order_id]).execute() as Array<{ order_id: number, order_uuid: string, currency: string, business_id: number | null, total_amount: number, checkout_wallet_cents: number }>
  const approved = Number(issue.approved_cents)
  const tax = Number(issue.tax_refund_cents)
  if (!order || !Number.isSafeInteger(approved) || approved <= 0 || !Number.isSafeInteger(tax) || tax < 0 || tax > approved
    || (issue.fault_party === 'merchant' && (!Number.isSafeInteger(order.business_id) || Number(order.business_id) < 1)))
    return { status: 'refund_review' }

  const plan = await orderConnectPayment(issue.order_id)
  const walletPlan = plan && isWalletTransferPlan(plan) ? plan : undefined
  const completeTender = (walletCents: number | undefined, refundId?: string) =>
    completeWalletRefund(issue, walletPlan, walletCents, refundId, readOnly, loadWalletProvider)
  if (walletPlan) {
    const attempted = (await walletSupportAttempts(walletPlan)).find(row => row.order_issue_id === issue.id)
    if (attempted)
      return await completeTender(attempted.wallet_cents, attempted.stripe_refund_id ?? undefined)
    const cancelled = await db.selectFrom('delivery_cancellations').where('order_id', '=', issue.order_id).select('id').executeTakeFirst()
    if (cancelled)
      return { status: 'refund_superseded' }
    if (walletPlan.cash_cents !== order.total_amount || walletPlan.wallet_credit_cents !== order.checkout_wallet_cents)
      return { status: 'refund_review' }
    if (!walletPlan.stripe_transfer_id && issue.fault_party === 'merchant' && approved > tax)
      return { status: 'pending' }
  }
  const tender = (!plan || walletPlan) && order.checkout_wallet_cents > 0
    ? await walletTenderRefund(issue, order.total_amount, order.checkout_wallet_cents, approved)
    : undefined
  if (tender === null)
    return { status: 'refund_review' }
  const amount = tender?.cashRefund ?? approved
  if (amount === 0 && order.total_amount === 0) {
    const cash = await db.selectFrom('payments').where('order_id', '=', issue.order_id).where('payment_provider', '=', 'stripe')
      .select('id').executeTakeFirst()
    return !cash && !issue.stripe_refund_id && tender?.walletRefund === approved
      ? await completeTender(tender.walletRefund)
      : { status: 'refund_review' }
  }

  const payment = await db.selectFrom('payments').where('order_id', '=', issue.order_id)
    .where('payment_provider', '=', 'stripe').where('status', 'in', ['succeeded', 'completed', 'refunded'])
    .select(['transaction_id', 'amount', 'currency', 'status']).executeTakeFirst()
  if (!payment?.transaction_id || amount > payment.amount)
    return { status: 'refund_review' }

  const provider = await loadProvider()
  if (!provider)
    return { status: 'pending' }
  const intent = await provider.intent(payment.transaction_id)
  if (!matchesOriginalOrderIntent(intent, payment, order) || !connectIntentMatches(intent, plan)
    || (plan && intent.metadata.tipamiConnectOrder !== plan.uuid)
    || intent.status !== 'succeeded' || intent.amount_received !== payment.amount)
    return { status: 'refund_review' }

  const refunds = await provider.refunds(intent.id)
  const matches = refunds.filter(refund => refund.metadata?.tipamiOrderIssue === issue.uuid)
  if (matches.length > 1)
    return { status: 'refund_uncertain' }

  if (tender) {
    const other = refunds.filter(refund => refund.status === 'succeeded' && refund.id !== matches[0]?.id)
    if (other.some(refund => tender.receipts.get(refund.id) !== refund.amount || refund.currency !== intent.currency))
      return { status: 'refund_review' }
    if (other.length !== tender.receipts.size)
      return { status: 'pending' }
    if (amount === 0)
      return matches.length || issue.stripe_refund_id ? { status: 'refund_uncertain' } : await completeTender(tender.walletRefund)
  }

  let refund = matches[0]
  if (!refund) {
    if (issue.stripe_refund_id || readOnly || Date.now() - requestedAt >= 23 * 3600_000)
      return { status: 'refund_uncertain' }
    if (refunds.some(row => !row.status || row.status === 'pending' || row.status === 'requires_action'))
      return { status: 'pending' }
    if (refunds.some(row => row.currency !== intent.currency || !Number.isSafeInteger(row.amount) || row.amount < 1))
      return { status: 'refund_review' }
    const refunded = refunds.reduce((total, row) => total + (row.status === 'succeeded' ? row.amount : 0), 0)
    if (payment.status === 'refunded' || refunded + amount > intent.amount_received)
      return { status: 'refund_review' }
    if (plan && !walletPlan) {
      const prior = await connectSettlement(plan, intent, refunds, undefined, provider.connect)
      if (prior.status !== 'matched')
        return { status: prior.status === 'waiting' ? 'pending' : 'refund_review' }
    }
    refund = await provider.create(intent.id, amount, issue.uuid, intent)
  }

  if (!/^re_[a-z0-9]+$/i.test(refund.id)
    || (issue.stripe_refund_id && issue.stripe_refund_id !== refund.id)
    || refund.payment_intent !== intent.id || refund.metadata?.tipamiOrderIssue !== issue.uuid
    || refund.amount !== amount || refund.currency !== intent.currency)
    return { status: 'refund_uncertain' }
  const refundId = refund.id
  if (refund.status === 'succeeded') {
    if (!plan || walletPlan)
      return await completeTender(tender?.walletRefund, refundId)
    const settlement = await connectSettlement(plan, intent, refunds, refund, provider.connect)
    if (settlement.status !== 'matched')
      return { status: settlement.status === 'waiting' ? 'pending' : 'refund_uncertain', refundId }
    return { status: 'refunded', refundId, settlement }
  }
  if (refund.status === 'failed' || refund.status === 'canceled')
    return { status: 'refund_failed', refundId }
  return { status: 'pending', refundId }
}

async function writeIssueRefundLedger(issue: Issue, settlement?: Outcome['settlement'], walletCents = 0, walletTransfer = false) {
  const order = await db.selectFrom('orders').where('id', '=', issue.order_id)
    .select(['business_id', 'currency', 'status']).executeTakeFirstOrThrow()
  // A full cancellation takes responsibility for the entire order ledger.
  const closed = order.status === 'CANCELLED' || order.status === 'REFUNDED'
  if (closed && !walletTransfer)
    return
  if (settlement && settlement.merchantCents > 0) {
    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(), order_id: issue.order_id, party_type: 'business',
      party_id: Number(order.business_id), kind: 'payout', amount_cents: settlement.merchantCents,
      currency: String(order.currency).toLowerCase(), ...ledgerDescription('stripe_transfer_reversal'),
      external_reference: `support-connect-refund:${issue.uuid}:${settlement.reversalId}`,
    }).execute()
  }
  if (closed)
    return
  const tax = Number(issue.tax_refund_cents)
  const merchantFunds = issue.fault_party === 'merchant'
  const shares = [
    { party: merchantFunds ? 'business' as const : 'platform' as const, partyId: merchantFunds ? Number(order.business_id) : 0, amount: Number(issue.approved_cents) - tax },
    { party: 'tax' as const, partyId: 0, amount: tax },
  ].filter(share => share.amount > 0)

  await db.insertInto('ledger_entries').values(shares.map(share => ({
    uuid: crypto.randomUUID(),
    order_id: issue.order_id,
    party_type: share.party,
    party_id: share.partyId,
    kind: 'refund' as const,
    amount_cents: -share.amount,
    currency: String(order.currency).toLowerCase(),
    description: walletCents ? 'Order support refund' : 'Order support card refund',
    external_reference: `support-refund:${issue.uuid}:${share.party}`,
  }))).execute()
  if (walletCents) {
    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(), order_id: issue.order_id, party_type: 'platform', party_id: 0, kind: 'refund',
      amount_cents: walletCents, currency: String(order.currency).toLowerCase(), description: 'Wallet credit restored',
      external_reference: `support-refund:${issue.uuid}:wallet`,
    }).execute()
  }
}

export async function reconcileOrderIssueRefund(
  id: number,
  requestedAt: number,
  attempt: number,
  readOnly = false,
  loadProvider = stripeIssueRefundProvider,
  loadWalletProvider = stripeWalletTransfers,
): Promise<void> {
  const issue = await db.transaction(async () => {
    const current = await findIssue(id)
    if (!current || !['refund_pending', 'refund_processing'].includes(current.status))
      return null
    if (await supportRefundSettlementReview(current.order_id)) {
      await db.updateTable('order_issues').set({ status: 'refund_review' }).where('id', '=', id).execute()
      return null
    }
    if (current.status === 'refund_processing')
      return current
    const cancelled = await db.selectFrom('delivery_cancellations').where('order_id', '=', current.order_id).select('id').executeTakeFirst()
    if (!cancelled && await anotherRefundInFlight(current)) {
      const delay = delays[attempt]
      if (delay !== undefined)
        await enqueueIssueRefund(id, requestedAt, attempt + 1, delay, readOnly)
      else
        await db.updateTable('order_issues').set({ status: 'refund_review' }).where('id', '=', id).execute()
      return null
    }
    const status = cancelled ? 'refund_superseded' : 'refund_processing'
    await db.updateTable('order_issues').set({ status })
      .where('id', '=', id).execute()
    return cancelled ? null : { ...current, status }
  }, sqliteWriteOptions())
  if (!issue)
    return

  let outcome: Outcome = { status: 'pending' }
  try {
    outcome = await providerOutcome(issue, requestedAt, loadProvider, readOnly, loadWalletProvider)
  }
  catch {
    // A timed-out write can already exist at Stripe. Read the original charge
    // on the next attempt before repeating the same idempotent request.
  }

  await db.transaction(async () => {
    const current = await findIssue(id)
    if (!current || current.status !== 'refund_processing' || current.updated_at !== issue.updated_at)
      return
    if (await supportRefundSettlementReview(current.order_id)) {
      await db.updateTable('order_issues').set({ status: 'refund_review', stripe_refund_id: outcome.refundId ?? current.stripe_refund_id })
        .where('id', '=', id).execute()
      return
    }
    const delay = delays[attempt]
    const pending = outcome.status === 'pending' && delay !== undefined
    let status: string = pending ? 'refund_processing' : outcome.status === 'pending' ? 'refund_uncertain' : outcome.status
    const previousUpdate = Date.parse(current.updated_at ?? '')
    const updatedAt = new Date(Math.max(Date.now(), Number.isFinite(previousUpdate) ? previousUpdate + 1 : 0)).toISOString()
    if (status === 'refunded' && (outcome.walletCents || outcome.walletTransfer)) {
      const cancelled = await db.selectFrom('delivery_cancellations').where('order_id', '=', current.order_id).select('id').executeTakeFirst()
      if (cancelled)
        status = 'refund_superseded'
      else if (outcome.walletCents && !await restoreOrderWalletCredit(current.order_id, current.id, outcome.walletCents))
        status = outcome.walletTransfer ? 'refund_uncertain' : 'refund_review'
    }
    if (status === 'refunded' || (status === 'refund_superseded' && outcome.walletTransfer && outcome.settlement))
      await writeIssueRefundLedger(current, outcome.settlement, outcome.walletCents, outcome.walletTransfer)
    await db.updateTable('order_issues').set({
      status,
      stripe_refund_id: outcome.refundId ?? current.stripe_refund_id,
      resolved_at: status === 'refunded' ? updatedAt : null,
      updated_at: updatedAt,
    }).where('id', '=', id).execute()
    if (pending)
      await enqueueIssueRefund(id, requestedAt, attempt + 1, delay, readOnly)
  }, sqliteWriteOptions())
}
