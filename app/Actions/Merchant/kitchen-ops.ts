import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { notifyKitchenOrder } from '../Notify/dispatch'

/**
 * Kitchen operations toolkit for busy restaurants:
 * - One-tap Busy Mode (pause incoming orders for 15/30/60m or rest of day,
 *   or add +10/+20/+30m prep buffer so quotes stay honest).
 * - Network thermal printer configuration + ESC/POS kitchen ticket payload
 *   builder (compatible with Craft native TCP-9100 printing and web print).
 * - Automatic escalation for unacknowledged orders (> 4 minutes in PENDING).
 * - Actionable merchant analytics (top dishes by thumbs-up %, repeat buyers,
 *   promo ROI, peak hours, and transparent commission savings).
 */

export interface KitchenStatusSummary {
  slug: string
  basePrepMinutes: number
  busyPrepBumpMinutes: number
  effectivePrepMinutes: number
  ordersPaused: boolean
  ordersPausedUntil: string | null
  printerHost: string
  printerPort: number
}

export interface KitchenTicketPayload {
  orderId: number
  orderNumber: string
  businessName: string
  orderType: string
  placedAt: string
  customerName: string
  specialInstructions: string
  items: Array<{
    quantity: number
    name: string
    modifiers: string[]
    notes: string
  }>
  escPosBase64: string
}

export interface MerchantAnalyticsReport {
  slug: string
  windowDays: number
  orderCount: number
  grossRevenueCents: number
  averageOrderCents: number
  repeatBuyerRatePercent: number
  uniqueBuyers: number
  repeatBuyers: number
  estimatedCommissionSavedCents: number
  topDishes: Array<{
    productId: number
    name: string
    unitsSold: number
    revenueCents: number
    thumbsUp: number
    thumbsDown: number
    approvalPercent: number | null
  }>
  promoPerformance: Array<{
    code: string
    uses: number
    discountCents: number
    attributedRevenueCents: number
  }>
  peakHours: Array<{ hour: number, orders: number }>
}

function isPaused(pausedUntil: string | null | undefined, nowMs: number): boolean {
  if (!pausedUntil)
    return false
  const ts = Date.parse(pausedUntil)
  return Number.isFinite(ts) && ts > nowMs
}

export async function kitchenStatusFor(slug: string, now = new Date()): Promise<KitchenStatusSummary | null> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz)
    return null

  const base = Math.max(5, Number(biz.prep_time_minutes ?? 20))
  const bump = Math.max(0, Number(biz.busy_prep_bump_minutes ?? 0))
  const until = biz.orders_paused_until ? String(biz.orders_paused_until) : null
  const paused = isPaused(until, now.getTime())

  return {
    slug: String(biz.slug),
    basePrepMinutes: base,
    busyPrepBumpMinutes: bump,
    effectivePrepMinutes: base + bump,
    ordersPaused: paused,
    ordersPausedUntil: paused ? until : null,
    printerHost: String(biz.printer_host ?? ''),
    printerPort: Number(biz.printer_port ?? 9100),
  }
}

export async function setKitchenBusyMode(
  slug: string,
  input: {
    pauseMinutes?: number | null
    pauseRestOfDay?: boolean
    busyPrepBumpMinutes?: number
  },
  now = new Date(),
): Promise<{ ok: true, status: KitchenStatusSummary } | { ok: false, status: 404 | 422, reason: string }> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .select(['id', 'prep_time_minutes', 'busy_prep_bump_minutes', 'orders_paused_until'])
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const updates: Record<string, unknown> = {
    updated_at: now.toISOString(),
  }

  if (input.pauseRestOfDay) {
    const end = new Date(now)
    end.setUTCHours(23, 59, 59, 0)
    if (end.getTime() <= now.getTime())
      end.setUTCDate(end.getUTCDate() + 1)
    updates.orders_paused_until = end.toISOString()
  }
  else if (input.pauseMinutes !== undefined) {
    if (input.pauseMinutes === null || input.pauseMinutes <= 0) {
      updates.orders_paused_until = null
    }
    else {
      const clamped = Math.min(720, Math.round(input.pauseMinutes))
      updates.orders_paused_until = new Date(now.getTime() + clamped * 60_000).toISOString()
    }
  }

  if (input.busyPrepBumpMinutes !== undefined) {
    const bump = Math.max(0, Math.min(90, Math.round(Number(input.busyPrepBumpMinutes) || 0)))
    updates.busy_prep_bump_minutes = bump
  }

  await db.updateTable('businesses')
    .set(updates as never)
    .where('id', '=', Number(biz.id))
    .execute()

  const status = await kitchenStatusFor(slug, now)
  return { ok: true, status: status! }
}

export async function saveKitchenPrinter(
  slug: string,
  input: { host: string, port?: number },
): Promise<{ ok: true, host: string, port: number } | { ok: false, status: 404 | 422, reason: string }> {
  const host = String(input.host ?? '').trim().slice(0, 120)
  const port = Math.max(1, Math.min(65535, Math.round(Number(input.port ?? 9100) || 9100)))

  if (host && !/^[a-z0-9._:-]+$/i.test(host))
    return { ok: false, status: 422, reason: 'Printer host must be a valid local IP address or hostname.' }

  const biz = await db.selectFrom('businesses').where('slug', '=', slug).select(['id']).executeTakeFirst() as { id: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  await db.updateTable('businesses')
    .set({
      printer_host: host || null,
      printer_port: port,
      updated_at: new Date().toISOString(),
    } as never)
    .where('id', '=', Number(biz.id))
    .execute()

  return { ok: true, host, port }
}

function encodeEscPosTicket(ticket: Omit<KitchenTicketPayload, 'escPosBase64'>): string {
  const out: number[] = []
  const pushBytes = (...bytes: number[]) => out.push(...bytes)
  const pushLine = (line: string) => {
    const clean = line.replace(/[^\x20-\x7E]/g, '?')
    for (let i = 0; i < clean.length; i++)
      out.push(clean.charCodeAt(i))
    out.push(0x0A)
  }

  pushBytes(0x1B, 0x40) // ESC @ initialize
  pushBytes(0x1B, 0x61, 0x01) // center
  pushBytes(0x1B, 0x45, 0x01) // bold on
  pushLine(ticket.businessName.toUpperCase())
  pushLine(`${ticket.orderType} - ORDER ${ticket.orderNumber}`)
  pushBytes(0x1B, 0x45, 0x00) // bold off
  pushBytes(0x1B, 0x61, 0x00) // left
  pushLine('--------------------------------')
  pushLine(`Customer: ${ticket.customerName}`)
  pushLine(`Placed:   ${ticket.placedAt}`)
  pushLine('--------------------------------')

  for (const item of ticket.items) {
    pushBytes(0x1B, 0x45, 0x01)
    pushLine(`${item.quantity}x ${item.name}`)
    pushBytes(0x1B, 0x45, 0x00)
    for (const mod of item.modifiers)
      pushLine(`   + ${mod}`)
    if (item.notes)
      pushLine(`   NOTE: ${item.notes}`)
  }

  if (ticket.specialInstructions) {
    pushLine('--------------------------------')
    pushLine(`ORDER NOTE: ${ticket.specialInstructions}`)
  }

  pushLine('--------------------------------')
  pushBytes(0x0A, 0x0A, 0x0A)
  pushBytes(0x1D, 0x56, 0x42, 0x00) // GS V B 0 partial cut

  return Buffer.from(out).toString('base64')
}

export async function kitchenTicketForOrder(
  slug: string,
  orderId: number,
): Promise<{ ok: true, ticket: KitchenTicketPayload } | { ok: false, status: 404, reason: string }> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .select(['id', 'name'])
    .executeTakeFirst() as { id: number, name: string } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const order = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .where('business_id', '=', Number(biz.id))
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }

  const [customer, rawItems] = await Promise.all([
    order.customer_id
      ? db.selectFrom('customers').where('id', '=', Number(order.customer_id)).select(['name']).executeTakeFirst()
      : Promise.resolve(undefined),
    db.selectFrom('order_items')
      .where('order_id', '=', orderId)
      .orderBy('id')
      .select(['id', 'product_name', 'quantity', 'special_instructions'])
      .execute() as unknown as Promise<Array<{ id: number, product_name: string | null, quantity: number, special_instructions: string | null }>>,
  ])

  const itemIds = rawItems.map(i => Number(i.id))
  const rawMods = itemIds.length > 0
    ? await db.selectFrom('order_item_modifiers')
        .where('order_item_id', 'in', itemIds)
        .select(['order_item_id', 'name'])
        .execute() as unknown as Array<{ order_item_id: number, name: string }>
    : []

  const modsByItem = new Map<number, string[]>()
  for (const mod of rawMods) {
    const list = modsByItem.get(Number(mod.order_item_id)) ?? []
    list.push(String(mod.name))
    modsByItem.set(Number(mod.order_item_id), list)
  }

  const base: Omit<KitchenTicketPayload, 'escPosBase64'> = {
    orderId,
    orderNumber: `#${orderId}`,
    businessName: String(biz.name),
    orderType: String(order.order_type ?? 'PICKUP'),
    placedAt: String(order.created_at ?? new Date().toISOString()),
    customerName: String((customer as { name?: string } | undefined)?.name ?? 'Guest'),
    specialInstructions: String(order.special_instructions ?? ''),
    items: rawItems.map(item => ({
      quantity: Math.max(1, Number(item.quantity ?? 1)),
      name: String(item.product_name ?? 'Item'),
      modifiers: modsByItem.get(Number(item.id)) ?? [],
      notes: String(item.special_instructions ?? ''),
    })),
  }

  return {
    ok: true,
    ticket: {
      ...base,
      escPosBase64: encodeEscPosTicket(base),
    },
  }
}

export async function escalateUnacknowledgedOrders(
  now = new Date(),
  thresholdSeconds = 240,
): Promise<{ escalatedOrderIds: number[] }> {
  const cutoffIso = new Date(now.getTime() - thresholdSeconds * 1000).toISOString().replace('T', ' ').slice(0, 19)

  const stale = await db.unsafe(`
    SELECT o.id, o.business_id, o.order_type,
      (SELECT COALESCE(SUM(quantity), 1) FROM order_items WHERE order_id = o.id) AS item_count
    FROM orders o
    WHERE o.status = 'PENDING'
      AND o.kitchen_acknowledged_at IS NULL
      AND o.kitchen_escalated_at IS NULL
      AND o.order_type IN ('DELIVERY', 'PICKUP')
      AND o.created_at <= ?
    ORDER BY o.id ASC
    LIMIT 25
  `, [cutoffIso]).execute() as Array<{
    id: number
    business_id: number
    order_type: string
    item_count: number
  }>

  const escalatedOrderIds: number[] = []
  const nowIso = now.toISOString()

  for (const order of stale) {
    await db.transaction(async () => {
      await db.updateTable('orders')
        .set({ kitchen_escalated_at: nowIso } as never)
        .where('id', '=', Number(order.id))
        .where('kitchen_escalated_at' as never, 'is', null as never)
        .execute()
    }, sqliteWriteOptions())

    await notifyKitchenOrder(Number(order.business_id), {
      orderId: Number(order.id),
      orderType: String(order.order_type ?? 'PICKUP'),
      itemCount: Math.max(1, Number(order.item_count ?? 1)),
      escalated: true,
    })
    escalatedOrderIds.push(Number(order.id))
  }

  return { escalatedOrderIds }
}

export async function merchantAnalytics(slug: string, windowDays = 30): Promise<MerchantAnalyticsReport | null> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .select(['id', 'slug'])
    .executeTakeFirst() as { id: number, slug: string } | undefined
  if (!biz)
    return null

  const days = Math.max(1, Math.min(365, Math.round(windowDays)))
  const since = new Date(Date.now() - days * 86_400_000).toISOString().replace('T', ' ').slice(0, 19)

  const orders = await db.unsafe(`
    SELECT id, customer_id, subtotal_cents, discount_amount, total_amount, coupon_id, created_at
    FROM orders
    WHERE business_id = ?
      AND status NOT IN ('CANCELLED', 'REFUNDED')
      AND created_at >= ?
  `, [biz.id, since]).execute() as Array<{
    id: number
    customer_id: number | null
    subtotal_cents: number
    discount_amount: number
    total_amount: number
    coupon_id: number | null
    created_at: string
  }>

  const orderCount = orders.length
  const grossRevenueCents = orders.reduce((sum, o) => sum + Math.max(0, Number(o.subtotal_cents ?? 0) - Number(o.discount_amount ?? 0)), 0)
  const averageOrderCents = orderCount > 0 ? Math.round(grossRevenueCents / orderCount) : 0

  // Repeat buyers
  const buyerCounts = new Map<number, number>()
  const hourCounts = new Map<number, number>()
  for (const o of orders) {
    if (o.customer_id)
      buyerCounts.set(Number(o.customer_id), (buyerCounts.get(Number(o.customer_id)) ?? 0) + 1)
    const parsed = Date.parse(String(o.created_at ?? '').replace(' ', 'T'))
    if (Number.isFinite(parsed)) {
      const hour = new Date(parsed).getUTCHours()
      hourCounts.set(hour, (hourCounts.get(hour) ?? 0) + 1)
    }
  }
  const uniqueBuyers = buyerCounts.size
  let repeatBuyers = 0
  for (const count of buyerCounts.values()) {
    if (count >= 2)
      repeatBuyers++
  }
  const repeatBuyerRatePercent = uniqueBuyers > 0 ? Math.round((repeatBuyers / uniqueBuyers) * 100) : 0

  // Tipami charges 0% commission vs typical 25% third-party marketplace fee.
  const estimatedCommissionSavedCents = Math.round(grossRevenueCents * 0.25)

  // Top dishes with per-dish thumbs-up approval rate
  const dishRows = await db.unsafe(`
    SELECT
      oi.product_id,
      COALESCE(p.name, oi.product_name, 'Dish') AS name,
      SUM(oi.quantity) AS units_sold,
      SUM(oi.price * oi.quantity) AS revenue_cents,
      SUM(CASE WHEN oi.rating = 1 THEN 1 ELSE 0 END) AS thumbs_up,
      SUM(CASE WHEN oi.rating = -1 THEN 1 ELSE 0 END) AS thumbs_down
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    LEFT JOIN products p ON p.id = oi.product_id
    WHERE o.business_id = ?
      AND o.status NOT IN ('CANCELLED', 'REFUNDED')
      AND o.created_at >= ?
    GROUP BY oi.product_id, COALESCE(p.name, oi.product_name, 'Dish')
    ORDER BY units_sold DESC, thumbs_up DESC
    LIMIT 10
  `, [biz.id, since]).execute() as Array<{
    product_id: number | null
    name: string
    units_sold: number
    revenue_cents: number
    thumbs_up: number
    thumbs_down: number
  }>

  const topDishes = dishRows.map((d) => {
    const up = Number(d.thumbs_up ?? 0)
    const down = Number(d.thumbs_down ?? 0)
    const total = up + down
    return {
      productId: Number(d.product_id ?? 0),
      name: String(d.name),
      unitsSold: Number(d.units_sold ?? 0),
      revenueCents: Number(d.revenue_cents ?? 0),
      thumbsUp: up,
      thumbsDown: down,
      approvalPercent: total > 0 ? Math.round((up / total) * 100) : null,
    }
  })

  // Promo ROI
  const promoRows = await db.unsafe(`
    SELECT
      c.code,
      COUNT(o.id) AS uses,
      SUM(o.discount_amount) AS discount_cents,
      SUM(o.subtotal_cents) AS attributed_revenue_cents
    FROM orders o
    JOIN coupons c ON c.id = o.coupon_id
    WHERE o.business_id = ?
      AND o.status NOT IN ('CANCELLED', 'REFUNDED')
      AND o.created_at >= ?
    GROUP BY c.code
    ORDER BY uses DESC
    LIMIT 10
  `, [biz.id, since]).execute() as Array<{
    code: string
    uses: number
    discount_cents: number
    attributed_revenue_cents: number
  }>

  const promoPerformance = promoRows.map(p => ({
    code: String(p.code),
    uses: Number(p.uses ?? 0),
    discountCents: Number(p.discount_cents ?? 0),
    attributedRevenueCents: Number(p.attributed_revenue_cents ?? 0),
  }))

  const peakHours = [...hourCounts.entries()]
    .map(([hour, ordersInHour]) => ({ hour, orders: ordersInHour }))
    .sort((a, b) => b.orders - a.orders)
    .slice(0, 6)

  return {
    slug: String(biz.slug),
    windowDays: days,
    orderCount,
    grossRevenueCents,
    averageOrderCents,
    repeatBuyerRatePercent,
    uniqueBuyers,
    repeatBuyers,
    estimatedCommissionSavedCents,
    topDishes,
    promoPerformance,
    peakHours,
  }
}
