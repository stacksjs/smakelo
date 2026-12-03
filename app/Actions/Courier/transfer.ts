import type { CourierTransferProvider, TransferFunding, WalletTransfer } from '../Payment/wallet-transfer-provider'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { ledgerDescription } from '../Money/entry-description'
import { ledgerSettlement } from '../Money/settlement'
import { readConnectRecipient, stripeWalletTransfers, walletTransferObjectId } from '../Payment/wallet-transfer-provider'
import { courierConnectStatus } from './connect'

type Currency = TransferFunding['currency']
type TransferState = 'awaiting_balance' | 'awaiting_confirmation' | 'review' | 'settled'
type TransferResult = { ok: true, state: TransferState } | { ok: false, reason: 'invalid' | 'limit' | 'conflict' | 'unavailable' }

const replaySeconds = 23 * 60 * 60
const reconcileLeaseSeconds = 120
const reconcileBatchSize = 6
const unixSeconds = () => Math.floor(Date.now() / 1000)

async function eligibleCents(courierId: number, currency: string): Promise<number> {
  const rows = await db.unsafe(`
    SELECT COALESCE(SUM(CASE
      WHEN settlement <> 'available' THEN 0
      WHEN amount_cents < 0 THEN amount_cents
      WHEN kind IN ('delivery_fee', 'tip') AND EXISTS (
        SELECT 1 FROM orders WHERE orders.id = earned.order_id AND orders.requires_checkout_payment = 1
      ) THEN amount_cents
      ELSE 0
    END), 0) AS cents
    FROM (
      SELECT ledger.*, ${ledgerSettlement} AS settlement FROM ledger_entries AS ledger
      WHERE ledger.party_type = 'courier' AND ledger.party_id = ? AND lower(ledger.currency) = ?
    ) AS earned
  `, [courierId, currency]).execute() as Array<{ cents: number }>
  return Math.max(0, rows[0]?.cents ?? 0)
}

async function pendingTransfer(courierId: number, currency: string) {
  return await db.selectFrom('courier_transfers').selectAll().where('courier_id', '=', courierId)
    .where('currency', '=', currency).where('stripe_transfer_id', 'is', null).executeTakeFirst()
}

async function transferByRequest(requestId: string) {
  return await db.selectFrom('courier_transfers').selectAll().where('request_id', '=', requestId).executeTakeFirst()
}

type Transfer = NonNullable<Awaited<ReturnType<typeof transferByRequest>>>

interface CourierTransferSummary {
  eligibleCents: number
  pending: { requestId: string, amountCents: number, needsReview: boolean } | null
}

export async function courierTransferSummary(courierId: number, currency: string): Promise<CourierTransferSummary> {
  if (currency !== 'usd' && currency !== 'eur')
    return { eligibleCents: 0, pending: null }

  const pending = await pendingTransfer(courierId, currency)
  return {
    eligibleCents: pending ? 0 : await eligibleCents(courierId, currency),
    pending: pending ? { requestId: pending.request_id, amountCents: pending.amount_cents, needsReview: pending.next_reconcile_at === null } : null,
  }
}

export async function courierStripeTransferTotals(courierId: number) {
  return await db.unsafe(`
    SELECT currency,
      SUM(CASE WHEN stripe_transfer_id IS NULL THEN amount_cents ELSE 0 END) AS pendingCents,
      SUM(CASE WHEN stripe_transfer_id IS NOT NULL THEN amount_cents ELSE 0 END) AS sentCents
    FROM courier_transfers WHERE courier_id = ? GROUP BY currency ORDER BY currency
  `, [courierId]).execute() as Array<{ currency: Currency, pendingCents: number, sentCents: number }>
}

async function confirmTransfer(
  transfer: WalletTransfer, plan: Transfer, funding: TransferFunding, group: string, provider: CourierTransferProvider,
): Promise<TransferState> {
  if (transfer.livemode !== false || !/^tr_[a-z0-9]+$/i.test(transfer.id)
    || transfer.transfer_group !== group || transfer.metadata.tipamiCourierTransfer !== plan.request_id
    || walletTransferObjectId(transfer.destination) !== plan.stripe_account_id
    || transfer.amount !== funding.cents || transfer.currency !== funding.currency || transfer.source_type !== 'card'
    || transfer.source_transaction !== null || transfer.reversed || transfer.amount_reversed !== 0)
    return 'review'

  const match = await readConnectRecipient(transfer, {
    account: plan.stripe_account_id, currency: plan.currency, cents: plan.amount_cents,
  }, funding, provider)
  if (match.state !== 'matched')
    return match.state

  return await db.transaction(async () => {
    const saved = await db.updateTable('courier_transfers').set({ stripe_transfer_id: transfer.id, next_reconcile_at: null })
      .where('id', '=', plan.id).where('stripe_transfer_id', 'is', null).returning('id').executeTakeFirst()
    if (!saved)
      return (await transferByRequest(plan.request_id))?.stripe_transfer_id === transfer.id ? 'settled' : 'review'

    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(), order_id: null, party_type: 'courier', party_id: plan.courier_id,
      kind: 'payout', amount_cents: -plan.amount_cents, currency: plan.currency,
      ...ledgerDescription('stripe_courier_transfer'), external_reference: transfer.id,
    }).execute()
    return 'settled'
  }, sqliteWriteOptions())
}

async function sendTransfer(plan: Transfer, provider: CourierTransferProvider, readiness: typeof courierConnectStatus, now: () => number): Promise<TransferState> {
  if (plan.stripe_transfer_id)
    return 'settled'

  const group = `tipami-courier-${plan.request_id}`
  const previous = await provider.list(group)
  if (previous.has_more || previous.data.length > 1)
    return 'review'

  if (!plan.started_at && !previous.data.length) {
    const status = await readiness(plan.courier_id)
    if (status.state === 'unavailable')
      return 'awaiting_confirmation'
    if (status.state !== 'ready' || status.stripeAccountId !== plan.stripe_account_id || status.settlementCurrency !== plan.currency)
      return 'review'
    const candidate = await provider.funding(plan.stripe_account_id, plan.currency, plan.amount_cents)
    if (!candidate)
      return 'awaiting_balance'

    await db.updateTable('courier_transfers').set({
      started_at: now(), funding_currency: candidate.currency, funding_cents: candidate.cents,
      fx_quote_id: candidate.fxQuote, fx_expires_at: candidate.fxExpiresAt,
    }).where('id', '=', plan.id).where('started_at', 'is', null).execute()
    plan = (await transferByRequest(plan.request_id))!
    if (plan.stripe_transfer_id)
      return 'settled'
  }

  if (!plan.started_at || !plan.funding_currency || !plan.funding_cents)
    return 'review'
  const funding = { currency: plan.funding_currency, cents: plan.funding_cents, fxQuote: plan.fx_quote_id, fxExpiresAt: plan.fx_expires_at }
  if (previous.data[0])
    return await confirmTransfer(previous.data[0], plan, funding, group, provider)

  const status = await readiness(plan.courier_id)
  if (status.state === 'unavailable')
    return 'awaiting_confirmation'
  if (status.state !== 'ready' || status.stripeAccountId !== plan.stripe_account_id || status.settlementCurrency !== plan.currency
    || await eligibleCents(plan.courier_id, plan.currency) < plan.amount_cents)
    return 'review'
  if (await provider.available(funding.currency) < funding.cents)
    return 'awaiting_balance'
  const sendAt = now()
  if (sendAt < plan.started_at || sendAt - plan.started_at >= replaySeconds || (funding.fxExpiresAt !== null && funding.fxExpiresAt - sendAt <= 15))
    return 'review'

  const transfer = await provider.createCourier(plan.stripe_account_id, group, plan.request_id, funding)
  return await confirmTransfer(transfer, plan, funding, group, provider)
}

async function reconcileTransfer(plan: Transfer, provider: CourierTransferProvider, readiness: typeof courierConnectStatus, now: () => number) {
  const state = await sendTransfer(plan, provider, readiness, now).catch(() => 'awaiting_confirmation' as const)
  if (state === 'settled')
    return state

  const next = state === 'review' ? null : now() + (state === 'awaiting_balance' ? 300 : 60)
  const update = db.updateTable('courier_transfers').set({ next_reconcile_at: next })
    .where('id', '=', plan.id).where('stripe_transfer_id', 'is', null)
  // The earlier result cannot replace a newer worker's claim or a recorded settlement.
  await (plan.next_reconcile_at === null ? update.where('next_reconcile_at', 'is', null)
    : update.where('next_reconcile_at', '=', plan.next_reconcile_at)).execute()
  return state
}

export async function reconcilePendingCourierTransfers(
  loadProvider: () => Promise<CourierTransferProvider | null> = stripeWalletTransfers,
  readiness = courierConnectStatus,
  now = unixSeconds,
): Promise<number> {
  const tick = now()
  const due = await db.selectFrom('courier_transfers').select('id').where('stripe_transfer_id', 'is', null)
    .where('next_reconcile_at', '<=', tick).orderBy('next_reconcile_at').orderBy('id').limit(reconcileBatchSize).execute()
  if (!due.length)
    return 0
  const provider = await loadProvider()
  if (!provider)
    return 0

  let processed = 0
  for (const candidate of due) {
    const claimed = await db.updateTable('courier_transfers').set({ next_reconcile_at: now() + reconcileLeaseSeconds })
      .where('id', '=', candidate.id).where('stripe_transfer_id', 'is', null).where('next_reconcile_at', '<=', tick)
      .returningAll().executeTakeFirst()
    if (claimed) {
      await reconcileTransfer(claimed, provider, readiness, now)
      processed++
    }
  }
  return processed
}

export async function settleCourierTransfer(
  courierId: number,
  amountCents: number,
  currency: string | undefined,
  requestId: string | undefined,
  loadProvider: () => Promise<CourierTransferProvider | null> = stripeWalletTransfers,
  readiness = courierConnectStatus,
  now = unixSeconds,
): Promise<TransferResult> {
  if (!Number.isSafeInteger(courierId) || courierId < 1 || !Number.isSafeInteger(amountCents) || amountCents < 1
    || (currency !== 'usd' && currency !== 'eur')
    || !requestId || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId))
    return { ok: false, reason: 'invalid' }

  const provider = await loadProvider()
  if (!provider)
    return { ok: false, reason: 'unavailable' }
  const existing = await transferByRequest(requestId)
  const status = existing ? null : await readiness(courierId)
  const plan = await db.transaction(async () => {
    const previous = await transferByRequest(requestId)
    if (previous) {
      if (previous.courier_id !== courierId || previous.amount_cents !== amountCents || previous.currency !== currency)
        return { ok: false, reason: 'conflict' } as const
      return { ok: true, row: previous } as const
    }

    if (status?.state !== 'ready' || !status.stripeAccountId || status.settlementCurrency !== currency)
      return { ok: false, reason: 'unavailable' } as const
    if (await pendingTransfer(courierId, currency))
      return { ok: false, reason: 'conflict' } as const
    if (amountCents > await eligibleCents(courierId, currency))
      return { ok: false, reason: 'limit' } as const

    const row = await db.insertInto('courier_transfers').values({
      courier_id: courierId, amount_cents: amountCents, currency, request_id: requestId,
      stripe_account_id: status.stripeAccountId, next_reconcile_at: now() + reconcileLeaseSeconds,
    }).returningAll().executeTakeFirstOrThrow()
    return { ok: true, row } as const
  }, sqliteWriteOptions())

  if (!plan.ok)
    return plan
  const state = await reconcileTransfer(plan.row, provider, readiness, now)
  return { ok: true, state }
}
