import { db } from '@stacksjs/database/runtime'
import { marketTimezone } from '../Business/business-hours'
import { localTime } from '../Business/hours'
import { customerIdsForBuyer } from '../Visitor/identity'
import { menuAvailability } from './menu-availability'

/**
 * One-tap "Order Again" cart reconstruction.
 *
 * Reads a buyer's past order lines and modifier selections, re-validates live
 * menu availability, prices, and time windows, and returns a clean ready-to-
 * checkout basket alongside any items that are currently unavailable.
 */

export interface ReorderLine {
  productId: number
  name: string
  quantity: number
  unitPriceCents: number
  modifierIds: number[]
  modifierNames: string[]
  notes: string
}

export interface ReorderCart {
  ok: true
  sourceOrderId: number
  businessSlug: string
  businessName: string
  currency: string
  fulfilment: 'delivery' | 'pickup'
  lines: ReorderLine[]
  unavailableItems: Array<{ name: string, reason: string }>
  estimatedSubtotalCents: number
}

export type ReorderResult = ReorderCart | { ok: false, status: 403 | 404 | 409, reason: string }

export async function buildReorderCart(
  orderId: number,
  buyer: { visitorToken: unknown, userId: number | null },
  now = new Date(),
): Promise<ReorderResult> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return { ok: false, status: 403, reason: 'Sign in or use the browser that placed this order to reorder.' }

  const order = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }
  if (!customerIds.includes(Number(order.customer_id)))
    return { ok: false, status: 403, reason: 'That order belongs to another account.' }

  const business = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.id', '=', Number(order.business_id))
    .where('businesses.deleted_at', 'is', null)
    .select(['businesses.id', 'businesses.slug', 'businesses.name', 'businesses.is_partner', 'markets.timezone', 'markets.currency', 'markets.orders_paused'])
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business || Number(business.is_partner) !== 1 || Number(business.orders_paused ?? 0) === 1)
    return { ok: false, status: 409, reason: 'This business is not accepting orders right now.' }

  const rawItems = await db.selectFrom('order_items')
    .where('order_id', '=', orderId)
    .orderBy('id')
    .select(['id', 'product_id', 'product_name', 'quantity', 'special_instructions'])
    .execute() as Array<{ id: number, product_id: number | null, product_name: string | null, quantity: number, special_instructions: string | null }>

  if (rawItems.length === 0)
    return { ok: false, status: 409, reason: 'This order has no items to reorder.' }

  const productIds = [...new Set(rawItems.map(i => Number(i.product_id ?? 0)).filter(id => id > 0))]
  const itemIds = rawItems.map(i => Number(i.id))

  const [rawProducts, rawItemModifiers, availability] = await Promise.all([
    productIds.length > 0
      ? db.selectFrom('products')
          .where('id', 'in', productIds)
          .select(['id', 'name', 'price', 'category_id', 'is_available', 'archived_at'])
          .execute()
      : Promise.resolve([]),
    itemIds.length > 0
      ? db.selectFrom('order_item_modifiers')
          .where('order_item_id', 'in', itemIds)
          .select(['order_item_id', 'modifier_id', 'name'])
          .execute()
      : Promise.resolve([]),
    menuAvailability(Number(business.id), localTime(now, marketTimezone(business.timezone))),
  ])

  const products = rawProducts as unknown as Array<Record<string, unknown>>
  const itemModifiers = rawItemModifiers as unknown as Array<{ order_item_id: number, modifier_id: number | null, name: string }>

  const productMap = new Map(products.map(p => [Number(p.id), p]))
  const modifiersByItem = new Map<number, Array<{ modifierId: number, name: string }>>()
  for (const mod of itemModifiers) {
    if (!mod.modifier_id)
      continue
    const list = modifiersByItem.get(Number(mod.order_item_id)) ?? []
    list.push({ modifierId: Number(mod.modifier_id), name: String(mod.name ?? '') })
    modifiersByItem.set(Number(mod.order_item_id), list)
  }

  const allModIds = [...new Set(itemModifiers.map(m => Number(m.modifier_id ?? 0)).filter(id => id > 0))]
  const liveMods = allModIds.length > 0
    ? await db.selectFrom('modifiers')
        .where('id', 'in', allModIds)
        .where('deleted_at', 'is', null)
        .where('is_available', '=', 1)
        .select(['id', 'price_delta'])
        .execute() as Array<{ id: number, price_delta: number }>
    : []
  const liveModMap = new Map(liveMods.map(m => [Number(m.id), Number(m.price_delta ?? 0)]))

  const lines: ReorderLine[] = []
  const unavailableItems: Array<{ name: string, reason: string }> = []
  let estimatedSubtotalCents = 0

  for (const item of rawItems) {
    const productId = Number(item.product_id ?? 0)
    const product = productMap.get(productId)
    const fallbackName = String(item.product_name ?? 'Menu item')

    if (!product || product.archived_at != null || Number(product.is_available) !== 1) {
      unavailableItems.push({ name: fallbackName, reason: 'Currently sold out or removed from menu' })
      continue
    }

    if (!availability.available(productId, Number(product.category_id ?? 0))) {
      unavailableItems.push({ name: String(product.name ?? fallbackName), reason: 'Outside serving hours right now' })
      continue
    }

    const chosenMods = (modifiersByItem.get(Number(item.id)) ?? []).filter(m => liveModMap.has(m.modifierId))
    const modDelta = chosenMods.reduce((sum, m) => sum + (liveModMap.get(m.modifierId) ?? 0), 0)
    const unitPriceCents = Number(product.price ?? 0)
    const quantity = Math.max(1, Number(item.quantity ?? 1))

    lines.push({
      productId,
      name: String(product.name ?? fallbackName),
      quantity,
      unitPriceCents,
      modifierIds: chosenMods.map(m => m.modifierId),
      modifierNames: chosenMods.map(m => m.name),
      notes: String(item.special_instructions ?? ''),
    })
    estimatedSubtotalCents += (unitPriceCents + modDelta) * quantity
  }

  if (lines.length === 0)
    return { ok: false, status: 409, reason: 'None of the items from this order are currently available.' }

  return {
    ok: true,
    sourceOrderId: orderId,
    businessSlug: String(business.slug),
    businessName: String(business.name),
    currency: String(business.currency ?? 'usd'),
    fulfilment: order.order_type === 'PICKUP' ? 'pickup' : 'delivery',
    lines,
    unavailableItems,
    estimatedSubtotalCents,
  }
}

export async function recentReorderShortcuts(
  buyer: { visitorToken: unknown, userId: number | null },
  limit = 4,
): Promise<Array<{ orderId: number, businessSlug: string, businessName: string, totalCents: number, currency: string, itemSummary: string, placedAt: string | null }>> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return []

  const rows = await db.unsafe(`
    SELECT orders.id, orders.total_amount, orders.currency, orders.created_at,
      businesses.slug, businesses.name
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    WHERE orders.customer_id IN (${customerIds.map(() => '?').join(',')})
      AND orders.status = 'DELIVERED'
      AND orders.order_type IN ('DELIVERY', 'PICKUP')
      AND businesses.is_partner = 1
      AND businesses.deleted_at IS NULL
    ORDER BY orders.id DESC
    LIMIT ?
  `, [...customerIds, Math.max(1, Math.min(12, limit * 3))]).execute() as Array<Record<string, unknown>>

  const seenSlugs = new Set<string>()
  const shortcuts: Array<{ orderId: number, businessSlug: string, businessName: string, totalCents: number, currency: string, itemSummary: string, placedAt: string | null }> = []

  for (const row of rows) {
    const slug = String(row.slug)
    if (seenSlugs.has(slug))
      continue
    seenSlugs.add(slug)

    const items = await db.selectFrom('order_items')
      .where('order_id', '=', Number(row.id))
      .orderBy('id')
      .select(['product_name', 'quantity'])
      .limit(3)
      .execute() as Array<{ product_name: string | null, quantity: number }>

    shortcuts.push({
      orderId: Number(row.id),
      businessSlug: slug,
      businessName: String(row.name),
      totalCents: Number(row.total_amount ?? 0),
      currency: String(row.currency ?? 'usd'),
      itemSummary: items.map(i => `${i.quantity}x ${i.product_name ?? 'Item'}`).join(', '),
      placedAt: row.created_at ? String(row.created_at) : null,
    })

    if (shortcuts.length >= limit)
      break
  }

  return shortcuts
}
