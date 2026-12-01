import { allocateSequentialShares } from '@stacksjs/commerce/splits'
import { db } from '@stacksjs/database/runtime'
import { dineBill, itemRoundPortions } from './bill'

export interface RefundAllocation {
  orderId: number
  partyType: 'business' | 'platform' | 'tax'
  partyId: number
  cents: number
}

/** Assign every paid cent to a ledger owner before issuing any refund. */
export async function allocateDineRefund(tabId: number, businessId: number, shareNumber: number) {
  const bill = await dineBill(tabId)
  const target = bill?.shares.findIndex(share => share.number === shareNumber) ?? -1
  if (!bill || target < 0 || bill.paidCents !== bill.totalCents || bill.shares.some(share => !share.paid))
    return null

  const rounds = await db.selectFrom('orders').where('tab_id', '=', tabId)
    .where('status', '=', 'DELIVERED').select(['id', 'total_amount', 'business_id', 'currency']).orderBy('id').execute()
  if (!rounds.length || rounds.some(round => Number(round.business_id) !== businessId || round.currency.toLowerCase() !== bill.currency)
    || rounds.reduce((sum, round) => sum + round.total_amount, 0) !== bill.totalCents)
    return null

  const rows = await db.selectFrom('ledger_entries')
    .where('order_id', 'in', rounds.map(round => round.id))
    .where('kind', 'in', ['order_revenue', 'service_fee', 'tax_collected', 'tax_withheld', 'tip'])
    .select(['order_id', 'party_type', 'party_id', 'currency', 'amount_cents']).orderBy('id').execute()

  const buckets = new Map<string, RefundAllocation>()
  for (const row of rows) {
    const type = row.party_type
    const id = row.party_id
    if (!row.order_id || row.currency.toLowerCase() !== bill.currency || !Number.isSafeInteger(row.amount_cents)
      || !((type === 'business' && id === businessId) || ((type === 'platform' || type === 'tax') && id === 0)))
      return null

    const key = `${row.order_id}:${type}`
    const prior = buckets.get(key)
    buckets.set(key, { orderId: row.order_id, partyType: type, partyId: id, cents: (prior?.cents ?? 0) + row.amount_cents })
  }

  const balances = [...buckets.values()]
  if (balances.some(row => !Number.isSafeInteger(row.cents) || row.cents < 0)
    || rounds.some(round => balances.filter(row => row.orderId === round.id).reduce((sum, row) => sum + row.cents, 0) !== round.total_amount))
    return null

  if (bill.mode === 'single_payer' || bill.mode === 'even')
    return allocateSequentialShares(balances, bill.shares.map(share => share.amountCents), target)
  if (bill.mode !== 'by_item')
    return null

  const owners = new Map<number, number>()
  for (const [index, share] of bill.shares.entries()) {
    for (const id of share.itemIds) {
      if (owners.has(id))
        return null
      owners.set(id, index)
    }
  }
  const itemSplit = await itemRoundPortions(rounds, bill.shares.length, owners)
  if (!itemSplit || itemSplit.portions.some((part, index) => part.amountCents !== bill.shares[index]!.amountCents))
    return null

  const allocation: RefundAllocation[] = []
  for (const [orderId, amounts] of itemSplit.amountsByRound) {
    const part = allocateSequentialShares(balances.filter(row => row.orderId === orderId), amounts, target)
    if (!part)
      return null
    allocation.push(...part)
  }
  return allocation
}
