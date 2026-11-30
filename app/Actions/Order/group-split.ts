import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { customerIdsForBuyer } from '../Visitor/identity'

/**
 * Split-pay group delivery (fusing Tipami's group order builder with
 * cent-conserving proportional bill splitting).
 *
 * Unlike single-payer group carts where one colleague has to front $180 for
 * the office lunch, Tipami computes each member's exact share of food,
 * delivery fee, service fee, tax, and tip using largest-remainder rounding
 * so the sum of shares ALWAYS equals the exact order total to the cent.
 */

export interface GroupShareView {
  id: number
  uuid: string
  memberKey: string
  memberName: string
  subtotalCents: number
  feeShareCents: number
  taxShareCents: number
  tipShareCents: number
  amountCents: number
  currency: string
  status: 'pending' | 'paid'
  paidAt: string | null
}

export interface GroupSplitSummary {
  code: string
  paymentMode: 'host' | 'split'
  currency: string
  totalCents: number
  paidCents: number
  remainingCents: number
  allPaid: boolean
  shares: GroupShareView[]
}

/**
 * Largest-remainder proportional cent allocation. Guarantees that the returned
 * integer array sums to `totalCents` exactly with zero drift.
 */
function allocateProportionally(weights: number[], totalCents: number): number[] {
  const n = weights.length
  if (n === 0 || totalCents <= 0)
    return Array.from({ length: n }, () => 0)

  const sumWeights = weights.reduce((a, b) => a + Math.max(0, b), 0)
  const effectiveWeights = sumWeights > 0 ? weights.map(w => Math.max(0, w)) : Array.from({ length: n }, () => 1)
  const denom = effectiveWeights.reduce((a, b) => a + b, 0)

  const exact = effectiveWeights.map(w => (w * totalCents) / denom)
  const floors = exact.map(v => Math.floor(v))
  const remainder = totalCents - floors.reduce((a, b) => a + b, 0)

  const order = exact
    .map((v, i) => ({ i, frac: v - floors[i]! }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i)

  for (let k = 0; k < remainder; k++) {
    const idx = order[k % n]!.i
    floors[idx] = (floors[idx] ?? 0) + 1
  }
  return floors
}

function shapeShare(row: Record<string, unknown>): GroupShareView {
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    memberKey: String(row.member_key),
    memberName: String(row.member_name),
    subtotalCents: Number(row.subtotal_cents ?? 0),
    feeShareCents: Number(row.fee_share_cents ?? 0),
    taxShareCents: Number(row.tax_share_cents ?? 0),
    tipShareCents: Number(row.tip_share_cents ?? 0),
    amountCents: Number(row.amount_cents ?? 0),
    currency: String(row.currency ?? 'usd'),
    status: row.status === 'paid' ? 'paid' : 'pending',
    paidAt: row.paid_at ? String(row.paid_at) : null,
  }
}

export async function enableGroupSplitPay(
  code: string,
  host: { visitorToken: unknown, userId: number | null },
  totals: {
    deliveryFeeCents?: number
    serviceFeeCents?: number
    taxCents?: number
    tipCents?: number
  } = {},
): Promise<{ ok: true, summary: GroupSplitSummary } | { ok: false, status: 403 | 404 | 409 | 422, reason: string }> {
  const group = await db.selectFrom('group_orders')
    .where('code', '=', code)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!group)
    return { ok: false, status: 404, reason: 'Group order not found.' }

  const hostIds = await customerIdsForBuyer(host.visitorToken, host.userId)
  if (!hostIds.includes(Number(group.customer_id)))
    return { ok: false, status: 403, reason: 'Only the host can enable split pay for this group.' }

  if (!['open', 'locked'].includes(String(group.status)))
    return { ok: false, status: 409, reason: 'This group order can no longer be split.' }

  const biz = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.id', '=', Number(group.business_id))
    .select(['markets.currency'])
    .executeTakeFirst() as { currency?: string } | undefined
  const currency = String(biz?.currency ?? 'usd')

  const items = await db.unsafe(`
    SELECT gi.member_key, gi.member_name, gi.quantity, gi.modifier_ids, p.price
    FROM group_order_lines gi
    JOIN products p ON p.id = gi.product_id
    WHERE gi.group_order_id = ?
    ORDER BY gi.id ASC
  `, [Number(group.id)]).execute() as Array<{
    member_key: string
    member_name: string
    quantity: number
    modifier_ids: string | null
    price: number
  }>

  if (items.length === 0)
    return { ok: false, status: 422, reason: 'Add at least one item before splitting the bill.' }

  // Load any modifier price deltas referenced by group items
  const allModIds = new Set<number>()
  for (const it of items) {
    try {
      const parsed = JSON.parse(String(it.modifier_ids ?? '[]'))
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (Number.isFinite(Number(id)) && Number(id) > 0)
            allModIds.add(Number(id))
        }
      }
    }
    catch {}
  }

  const modPrices = new Map<number, number>()
  if (allModIds.size > 0) {
    const mods = await db.selectFrom('modifiers')
      .where('id', 'in', [...allModIds])
      .select(['id', 'price_delta'])
      .execute() as unknown as Array<{ id: number, price_delta: number }>
    for (const m of mods)
      modPrices.set(Number(m.id), Number(m.price_delta ?? 0))
  }

  const byMember = new Map<string, { memberKey: string, memberName: string, subtotalCents: number }>()
  for (const it of items) {
    let modDelta = 0
    try {
      const parsed = JSON.parse(String(it.modifier_ids ?? '[]'))
      if (Array.isArray(parsed))
        modDelta = parsed.reduce((sum, id) => sum + (modPrices.get(Number(id)) ?? 0), 0)
    }
    catch {}
    const lineCents = (Number(it.price ?? 0) + modDelta) * Math.max(1, Number(it.quantity ?? 1))
    const key = String(it.member_key)
    const existing = byMember.get(key)
    if (existing) {
      existing.subtotalCents += lineCents
    }
    else {
      byMember.set(key, {
        memberKey: key,
        memberName: String(it.member_name || 'Guest'),
        subtotalCents: lineCents,
      })
    }
  }

  const members = [...byMember.values()]
  const weights = members.map(m => m.subtotalCents)
  const feePool = Math.max(0, Math.round(Number(totals.deliveryFeeCents ?? 0)) + Math.round(Number(totals.serviceFeeCents ?? 0)))
  const taxPool = Math.max(0, Math.round(Number(totals.taxCents ?? 0)))
  const tipPool = Math.max(0, Math.round(Number(totals.tipCents ?? 0)))

  const feeShares = allocateProportionally(weights, feePool)
  const taxShares = allocateProportionally(weights, taxPool)
  const tipShares = allocateProportionally(weights, tipPool)

  await db.transaction(async () => {
    await db.updateTable('group_orders')
      .set({ status: 'locked', payment_mode: 'split', updated_at: new Date().toISOString() } as never)
      .where('id', '=', Number(group.id))
      .execute()

    await db.deleteFrom('group_order_shares')
      .where('group_order_id', '=', Number(group.id))
      .where('status', '!=', 'paid')
      .execute()

    for (let i = 0; i < members.length; i++) {
      const m = members[i]!
      const fee = feeShares[i] ?? 0
      const tax = taxShares[i] ?? 0
      const tip = tipShares[i] ?? 0
      const amount = m.subtotalCents + fee + tax + tip

      const alreadyPaid = await db.selectFrom('group_order_shares')
        .where('group_order_id', '=', Number(group.id))
        .where('member_key', '=', m.memberKey)
        .select(['id'])
        .executeTakeFirst()
      if (alreadyPaid)
        continue

      await db.insertInto('group_order_shares').values({
        uuid: crypto.randomUUID(),
        group_order_id: Number(group.id),
        member_key: m.memberKey,
        member_name: m.memberName,
        subtotal_cents: m.subtotalCents,
        fee_share_cents: fee,
        tax_share_cents: tax,
        tip_share_cents: tip,
        amount_cents: amount,
        currency,
        status: 'pending',
      } as never).executeTakeFirst()
    }
  }, sqliteWriteOptions())

  const summary = await groupSplitSummary(code)
  return { ok: true, summary: summary! }
}

export async function groupSplitSummary(code: string): Promise<GroupSplitSummary | null> {
  const group = await db.selectFrom('group_orders')
    .where('code', '=', code)
    .select(['id', 'code', 'payment_mode'])
    .executeTakeFirst() as { id: number, code: string, payment_mode?: string } | undefined
  if (!group)
    return null

  const rows = await db.selectFrom('group_order_shares')
    .where('group_order_id', '=', Number(group.id))
    .orderBy('id', 'asc')
    .selectAll()
    .execute() as unknown as Array<Record<string, unknown>>

  const shares = rows.map(shapeShare)
  const totalCents = shares.reduce((s, r) => s + r.amountCents, 0)
  const paidCents = shares.filter(r => r.status === 'paid').reduce((s, r) => s + r.amountCents, 0)
  const currency = shares[0]?.currency ?? 'usd'

  return {
    code: String(group.code),
    paymentMode: group.payment_mode === 'split' ? 'split' : 'host',
    currency,
    totalCents,
    paidCents,
    remainingCents: Math.max(0, totalCents - paidCents),
    allPaid: shares.length > 0 && paidCents >= totalCents,
    shares,
  }
}

export async function markGroupSharePaid(
  code: string,
  shareUuid: string,
  paymentIntentId?: string,
): Promise<{ ok: true, summary: GroupSplitSummary } | { ok: false, status: 404 | 409, reason: string }> {
  const group = await db.selectFrom('group_orders')
    .where('code', '=', code)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined
  if (!group)
    return { ok: false, status: 404, reason: 'Group order not found.' }

  const share = await db.selectFrom('group_order_shares')
    .where('uuid', '=', shareUuid)
    .where('group_order_id', '=', Number(group.id))
    .select(['id', 'status'])
    .executeTakeFirst() as { id: number, status: string } | undefined
  if (!share)
    return { ok: false, status: 404, reason: 'Group share not found.' }
  if (share.status === 'paid')
    return { ok: false, status: 409, reason: 'This share has already been paid.' }

  await db.updateTable('group_order_shares')
    .set({
      status: 'paid',
      stripe_payment_intent_id: paymentIntentId ?? null,
      paid_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as never)
    .where('id', '=', Number(share.id))
    .execute()

  const summary = await groupSplitSummary(code)
  return { ok: true, summary: summary! }
}
