import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { customerIdsForBuyer } from '../Visitor/identity'

type WalletEntry = {
  id: number
  customerId: number
  businessId: number | null
  amountCents: number
  isExpiring: number
  expiresAt: number | null
  createdAt: number | null
  availableNow: number
  allocatedCents: number
}

type WalletBuyer = { visitorToken: unknown, userId: number | null }

function scoped(grant: WalletEntry, businessId: number | null): boolean {
  return grant.businessId === null || grant.businessId === businessId
}

function bySpendPriority(a: WalletEntry, b: WalletEntry): number {
  return Number(a.businessId === null) - Number(b.businessId === null)
    || (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) || a.id - b.id
}

async function availableGrants(customerIds: number[], currency: string, businessId: number | null) {
  if (!customerIds.length)
    return []

  const placeholders = customerIds.map(() => '?').join(',')
  const rows = await db.unsafe(`
    SELECT credit.id, credit.customer_id AS customerId, credit.business_id AS businessId,
      credit.amount_cents AS amountCents, credit.expires_at IS NOT NULL AS isExpiring,
      julianday(credit.expires_at) AS expiresAt, julianday(credit.created_at) AS createdAt,
      credit.expires_at IS NULL OR julianday(credit.expires_at) > julianday('now') AS availableNow,
      COALESCE((SELECT SUM(allocation.amount_cents - COALESCE((
          SELECT SUM(restoration.amount_cents) FROM order_wallet_restorations AS restoration
          WHERE restoration.order_wallet_allocation_id = allocation.id
        ), 0)) FROM order_wallet_allocations AS allocation
        WHERE allocation.store_credit_id = credit.id AND allocation.released_at IS NULL), 0) AS allocatedCents
    FROM store_credits AS credit
    WHERE credit.customer_id IN (${placeholders}) AND LOWER(credit.currency) = ?
    ORDER BY credit.id
  `, [...customerIds, currency.toLowerCase()]).execute() as WalletEntry[]

  const grants: WalletEntry[] = []
  for (const row of rows) {
    if (row.amountCents > 0) {
      grants.push(row)
      continue
    }
    if (row.amountCents === 0)
      continue

    // Earlier versions wrote a debit without its source. Replay it against
    // the grants that were available to that customer when the debit was made.
    let debit = -row.amountCents
    const eligible = grants.filter(grant => grant.customerId === row.customerId && scoped(grant, row.businessId)
      && (!grant.isExpiring || (row.createdAt !== null && grant.expiresAt !== null && grant.expiresAt > row.createdAt)))
    for (const grant of eligible.sort(bySpendPriority)) {
      const used = Math.min(debit, grant.amountCents)
      grant.amountCents -= used
      debit -= used
      if (debit === 0)
        break
    }
  }

  return grants.filter(grant => scoped(grant, businessId) && grant.availableNow && grant.amountCents > grant.allocatedCents)
    .sort(bySpendPriority).map(grant => ({ id: grant.id, availableCents: grant.amountCents - grant.allocatedCents }))
}

export async function walletCreditBalance(customerIds: number[], currency = 'usd', businessId: number | null = null): Promise<number> {
  const grants = await availableGrants(customerIds, currency, businessId)
  return grants.reduce((sum, grant) => sum + grant.availableCents, 0)
}

export async function orderWalletCents(orderId: number, captured = false): Promise<number> {
  const active = db.selectFrom('order_wallet_allocations').where('order_id', '=', orderId)
    .where('released_at', 'is', null).select('amount_cents')
  const allocations = await (captured ? active.where('captured_at', 'is not', null) : active).execute()
  return allocations.reduce((sum, row) => sum + Number(row.amount_cents), 0)
}

/** Reserve the exact tender the buyer reviewed, under the write lock used to check availability. */
export async function reserveOrderWalletCredit(orderId: number, buyer: WalletBuyer, expectedCents: number): Promise<number | null> {
  if (!Number.isSafeInteger(expectedCents) || expectedCents < 1)
    return null

  return await db.transaction(async () => {
    const order = await db.selectFrom('orders').where('id', '=', orderId)
      .select(['customer_id', 'business_id', 'status', 'order_type', 'currency', 'total_amount']).executeTakeFirst()
    const customers = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
    if (!order?.business_id || !customers.includes(Number(order.customer_id)) || order.order_type === 'DINE_IN'
      || order.status !== 'PENDING' || expectedCents > Number(order.total_amount))
      return null

    const existing = await db.selectFrom('order_wallet_allocations').where('order_id', '=', orderId)
      .select(['amount_cents', 'released_at']).execute()
    if (existing.length) {
      const reserved = existing.reduce((sum, row) => sum + row.amount_cents, 0)
      return existing.some(row => row.released_at !== null) || reserved !== expectedCents ? null : reserved
    }

    const grants = await availableGrants(customers, String(order.currency), Number(order.business_id))
    let remaining = expectedCents
    const allocations = []
    for (const grant of grants) {
      const amount = Math.min(remaining, grant.availableCents)
      allocations.push({ order_id: orderId, store_credit_id: grant.id, amount_cents: amount })
      remaining -= amount
      if (!remaining)
        break
    }
    if (remaining)
      return null
    await db.insertInto('order_wallet_allocations').values(allocations).execute()
    return expectedCents
  }, sqliteWriteOptions())
}

/** Call from the payment settlement write transaction after verifying the tender. */
export async function captureOrderWalletCredit(orderId: number, expectedCents: number): Promise<boolean> {
  if (!Number.isSafeInteger(expectedCents) || expectedCents < 1)
    return false
  return await db.transaction(async () => {
    const order = await db.selectFrom('orders').where('id', '=', orderId).select('status').executeTakeFirst()
    if (!order || order.status === 'CANCELLED' || order.status === 'REFUNDED')
      return false
    if (await orderWalletCents(orderId) !== expectedCents)
      return false
    await db.updateTable('order_wallet_allocations').set({ captured_at: Math.floor(Date.now() / 1000) })
      .where('order_id', '=', orderId).where('captured_at', 'is', null).where('released_at', 'is', null).execute()
    return true
  }, sqliteWriteOptions())
}

/** Releasing a cancelled order makes the original grants available again. */
export async function releaseOrderWalletCredit(orderId: number): Promise<void> {
  await db.updateTable('order_wallet_allocations').set({ released_at: Math.floor(Date.now() / 1000) })
    .where('order_id', '=', orderId).where('released_at', 'is', null).execute()
}

/** Return credit to the original grants, in the transaction that resolves the issue. */
export async function restoreOrderWalletCredit(orderId: number, issueId: number, cents: number): Promise<boolean> {
  if (!Number.isSafeInteger(cents) || cents < 1)
    return false
  const existing = await db.selectFrom('order_wallet_restorations')
    .innerJoin('order_wallet_allocations', 'order_wallet_allocations.id', '=', 'order_wallet_restorations.order_wallet_allocation_id')
    .where('order_wallet_restorations.order_issue_id', '=', issueId)
    .select(['order_wallet_restorations.amount_cents', 'order_wallet_allocations.order_id']).execute()
  if (existing.length)
    return existing.every(row => row.order_id === orderId) && existing.reduce((sum, row) => sum + Number(row.amount_cents), 0) === cents

  const allocations = await db.unsafe(`
    SELECT allocation.id, allocation.amount_cents - COALESCE(SUM(restoration.amount_cents), 0) AS remaining
    FROM order_wallet_allocations AS allocation
    LEFT JOIN order_wallet_restorations AS restoration ON restoration.order_wallet_allocation_id = allocation.id
    WHERE allocation.order_id = ? AND allocation.captured_at IS NOT NULL AND allocation.released_at IS NULL
    GROUP BY allocation.id ORDER BY allocation.id
  `, [orderId]).execute() as Array<{ id: number, remaining: number }>
  if (allocations.some(row => !Number.isSafeInteger(row.remaining) || row.remaining < 0)
    || allocations.reduce((sum, row) => sum + row.remaining, 0) < cents)
    return false

  const entries = []
  let remaining = cents
  for (const allocation of allocations) {
    const amount = Math.min(remaining, allocation.remaining)
    if (amount > 0)
      entries.push({ order_wallet_allocation_id: allocation.id, order_issue_id: issueId, amount_cents: amount })
    remaining -= amount
    if (!remaining)
      break
  }
  await db.insertInto('order_wallet_restorations').values(entries).execute()
  return true
}
