import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { splitEvenly } from '../Order/pricing'
import { tableTabForCode } from './tables'

export type DineSplit =
  | { mode: 'single_payer' }
  | { mode: 'even', diners: number }
  | { mode: 'by_item', diners: number, assignments: Array<{ itemId: number, diner: number }> }

export interface DineBill {
  tabId: number
  reference: string
  totalCents: number
  paidCents: number
  currency: string
  mode: string
  shares: Array<{ number: number, amountCents: number, paid: boolean, itemIds: number[] }>
}

export async function dineBill(tabId: number): Promise<DineBill | null> {
  const tab = await db.selectFrom('tabs').where('id', '=', tabId)
    .where('status', 'in', ['awaiting_payment', 'closed'])
    .select(['uuid', 'total_cents', 'split_mode']).executeTakeFirst()

  if (!tab?.uuid)
    return null

  const shares = await db.selectFrom('dine_tab_shares').where('tab_id', '=', tabId)
    .orderBy('share_number', 'asc').select(['share_number', 'amount_cents', 'currency', 'paid_at', 'item_ids'])
    .execute()

  if (!shares.length)
    return null

  return {
    tabId,
    reference: tab.uuid,
    totalCents: Number(tab.total_cents),
    paidCents: shares.reduce((sum, share) => sum + (share.paid_at ? share.amount_cents : 0), 0),
    currency: shares[0]!.currency,
    mode: tab.split_mode,
    shares: shares.map(share => ({
      number: share.share_number,
      amountCents: share.amount_cents,
      paid: share.paid_at !== null,
      itemIds: share.item_ids ? JSON.parse(share.item_ids) as number[] : [],
    })),
  }
}

export async function tableBill(tableCode: string, tabId: number): Promise<DineBill | null> {
  return await tableTabForCode(tableCode, tabId, ['awaiting_payment', 'closed'])
    ? await dineBill(tabId)
    : null
}

/** Start settlement once kitchen service is complete. Later requests read the same bill. */
export async function freezeDineBill(tableCode: string, tabId: number, split: DineSplit = { mode: 'single_payer' }) {
  return await db.transaction(async () => {
    const table = await tableTabForCode(tableCode, tabId, ['open', 'awaiting_payment', 'closed'])
    if (!table)
      return { ok: false, reason: 'table_not_found' } as const

    const prior = await dineBill(tabId)
    if (prior)
      return { ok: true, bill: prior } as const

    if (!await tableTabForCode(tableCode, tabId))
      return { ok: false, reason: 'tab_closed' } as const

    const rounds = await db.selectFrom('orders').where('tab_id', '=', tabId)
      .where('status', 'not in', ['CANCELLED', 'REFUNDED'])
      .orderBy('id', 'asc').select(['id', 'status', 'total_amount', 'currency']).execute()

    if (!rounds.length || rounds.some(round => round.status !== 'DELIVERED'))
      return { ok: false, reason: 'rounds_unserved' } as const

    const legacyPayment = await db.selectFrom('payments')
      .where('order_id', 'in', rounds.map(round => round.id))
      .select('id').executeTakeFirst()
    if (legacyPayment)
      return { ok: false, reason: 'payment_needs_review' } as const

    const currency = String(rounds[0]?.currency).toLowerCase()
    const totalCents = rounds.reduce((sum, round) => sum + Number(round.total_amount), 0)
    if (!['usd', 'eur'].includes(currency) || rounds.some(round => round.currency.toLowerCase() !== currency)
      || !Number.isSafeInteger(totalCents) || totalCents < 50)
      return { ok: false, reason: 'amount_unavailable' } as const

    const shares = await splitBill(split, totalCents, rounds)
    if (!shares || shares.some(share => share.amountCents < 50))
      return { ok: false, reason: 'invalid_split' } as const

    await db.updateTable('tabs').set({ status: 'awaiting_payment', split_mode: split.mode, total_cents: totalCents })
      .where('id', '=', tabId).where('status', '=', 'open').execute()
    await db.insertInto('dine_tab_shares').values(shares.map((share, index) => ({
      uuid: crypto.randomUUID(),
      tab_id: tabId,
      share_number: index + 1,
      amount_cents: share.amountCents,
      item_ids: share.itemIds.length ? JSON.stringify(share.itemIds) : null,
      currency,
    }))).execute()

    return { ok: true, bill: (await dineBill(tabId))! } as const
  }, sqliteWriteOptions())
}

interface BillRound { id: number, total_amount: number }
interface BillPortion { amountCents: number, itemIds: number[] }

async function splitBill(split: DineSplit, totalCents: number, rounds: BillRound[]): Promise<BillPortion[] | null> {
  if (split.mode === 'single_payer')
    return [{ amountCents: totalCents, itemIds: [] }]
  if (!Number.isSafeInteger(split.diners) || split.diners < 2 || split.diners > 40)
    return null
  if (split.mode === 'even')
    return splitEvenly(totalCents, split.diners).map(amountCents => ({ amountCents, itemIds: [] }))

  const owner = new Map(split.assignments.map(({ itemId, diner }) => [itemId, diner - 1]))
  if (owner.size !== split.assignments.length)
    return null

  return (await itemRoundPortions(rounds, split.diners, owner))?.portions ?? null
}

/** Use the same rounded item assignments to settle a check and reverse its ledger. */
export async function itemRoundPortions(rounds: BillRound[], diners: number, owner: Map<number, number>) {
  const items = await db.selectFrom('order_items').where('order_id', 'in', rounds.map(round => round.id))
    .orderBy('id', 'asc').select(['id', 'order_id', 'price', 'quantity']).execute()
  if (owner.size !== items.length)
    return null

  const portions: BillPortion[] = Array.from({ length: diners }, () => ({ amountCents: 0, itemIds: [] }))
  const amountsByRound = new Map<number, number[]>()
  for (const round of rounds) {
    const weights = portions.map(() => 0)
    for (const item of items.filter(item => item.order_id === round.id)) {
      const diner = owner.get(item.id)
      const weight = item.price * item.quantity
      if (diner === undefined || !Number.isSafeInteger(diner) || diner < 0 || diner >= portions.length
        || !Number.isSafeInteger(weight) || weight < 0)
        return null

      const portion = portions[diner]!
      weights[diner] = weights[diner]! + weight
      portion.itemIds.push(item.id)
    }
    const amounts = allocateRound(round.total_amount, weights)
    if (!amounts)
      return null
    amountsByRound.set(round.id, amounts)
    for (const [index, amount] of amounts.entries())
      portions[index]!.amountCents += amount
  }
  return { portions, amountsByRound }
}

/** Allocate exact cents by weight, resolving remainder ties in the original order. */
export function allocateRound(totalCents: number, weights: number[]): number[] | null {
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0)
  if (!Number.isSafeInteger(weightTotal) || weightTotal <= 0
    || !Number.isSafeInteger(totalCents) || totalCents < 0
    || weights.some(weight => !Number.isSafeInteger(weight) || weight < 0))
    return null

  const denominator = BigInt(weightTotal)
  const portions = weights.map((weight, index) => {
    const numerator = BigInt(totalCents) * BigInt(weight)
    return { index, cents: Number(numerator / denominator), remainder: numerator % denominator }
  })
  const remaining = totalCents - portions.reduce((sum, portion) => sum + portion.cents, 0)
  const rank = portions.slice().sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1)
  for (const portion of rank.slice(0, remaining))
    portion.cents++
  return portions.map(portion => portion.cents)
}
