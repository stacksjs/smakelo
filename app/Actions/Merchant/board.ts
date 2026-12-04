import { groupNamesForOrder } from '../Order/group'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { marketTimezone } from '../Business/business-hours'
import { MINUTE_MS, preparationMinutes, scheduledHandoff } from '../Order/order-times'
import type { DispatchProgress } from '../Delivery/dispatch'
import { dispatchProgressFor, offerReadyDeliveries } from '../Delivery/dispatch'
import { schedulePredictiveDispatch } from '../Delivery/predictive-dispatch'
import type { CancellationPaymentState } from '../Order/cancel'
import { findCancellation, recordOrderCancellation } from '../Order/cancel'
import { recordCsaBoxHandoff } from '../Csa/boxes'
import { farmDate } from '../Csa/calendar'
import { t } from '../Locale/translate'
import { recordLoyaltyStamp } from '../Loyalty/rewards'
import { stampDelivered } from '../Order/handoff'
import { qualifyMerchantReferral } from './referrals'
import { unconfirmedOrderPayment } from '../Payment/order-payment-state'
import { isMerchantDelivery, KITCHEN_ACTIVE_STATUSES } from '../Order/merchant-delivery'
import type { PhotoRef } from '../Order/photos'
import { deliveryInstructionPhotos, guidePhotoFor } from '../Order/photos'

/**
 * What a kitchen and a merchant need to see.
 *
 * The orders board is the screen a restaurant actually stands in front of, so
 * it answers one question first: what do I make next. Orders come back oldest
 * first, because a kitchen works a queue, and each carries its lines with the
 * modifiers already resolved into strings the cook can read without a lookup.
 */

export interface BoardOrder {
  id: number
  status: string
  orderType: string
  selfDelivery: boolean
  deliveryHandoff: {
    address: string
    dropoffOption: 'door' | 'hand'
    instructions: string
    phone: string
    instructionPhotos: PhotoRef[]
    guidePhoto: string
  } | null
  placedAt: unknown
  minutesAgo: number
  scheduledFor: string | null
  nextActionAt: string | null
  totalCents: number
  tableLabel: string | null
  dispatchProgress: DispatchProgress | null
  awaitingPayment: boolean
  awaitingSettlement: boolean
  canCancel: boolean
  cancellationPayment: CancellationPaymentState | null
  csaBox: { planName: string, feeds: string, packingDate: string } | null
  /** `person` is who a dish is for on a group order, so the kitchen can bag by name. Empty on an order of one. */
  items: Array<{ name: string, quantity: number, modifiers: string[], notes: string, person: string }>
  /** The note for the whole order, which the cook needs as much as any line's. */
  note: string
  giftMessage: string
  /** Who a delivered gift is for. Empty otherwise. */
  giftRecipient: string
  priority: boolean
}

export interface MerchantBoard {
  business: { id: number, slug: string, name: string, type: string, currency: string, timeZone: string, selfDelivery: boolean, isFarm: boolean, isHomeKitchen: boolean }
  active: BoardOrder[]
  completed: BoardOrder[]
  today: {
    orders: number
    grossCents: number
    /** What the business actually keeps, after the platform's fee. */
    netCents: number
  }
}

const REVERSED_STATUSES = ['CANCELLED', 'REFUNDED']

const AWAITING_PAYMENT = `orders.status = 'PENDING' AND (
  (destination.id IS NOT NULL AND destination.stripe_transfer_id IS NULL)
  OR (${unconfirmedOrderPayment})
)`

function canCancelInKitchen(status: unknown, orderType: unknown): boolean {
  return status === 'PENDING' || status === 'PROCESSING'
    || (status === 'SHIPPED' && (orderType === 'PICKUP' || orderType === 'DINE_IN'))
}

function canChangeTab(order: Record<string, unknown>): boolean {
  return order.tab_id == null || (order.tab_status === 'open' && Number(order.tab_paid ?? 0) === 0)
}

export async function boardFor(slug: string, now = new Date()): Promise<MerchantBoard | null> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business)
    return null

  const statusParams = KITCHEN_ACTIVE_STATUSES.map(() => '?').join(', ')
  // A local day can be 25 hours at the fall timezone change.
  const since = new Date(now.getTime() - 26 * 60 * 60 * 1000).toISOString()

  const [rawMarket, rawOrders, dispatchRows, rawRecent] = await Promise.all([
    db.selectFrom('markets')
      .where('id', '=', Number(business.market_id))
      .select(['currency', 'timezone'])
      .executeTakeFirst(),
    db.unsafe(`
      WITH active AS (
        SELECT id FROM orders WHERE business_id = ? AND status IN (${statusParams})
      ), history AS (
        SELECT id FROM orders WHERE business_id = ? AND (status IS NULL OR status NOT IN (${statusParams}))
        ORDER BY julianday(created_at) DESC, id DESC LIMIT 20
      ), visible AS (
        SELECT id FROM active UNION ALL SELECT id FROM history
      )
      SELECT orders.*, tabs.status AS tab_status, tabs.paid_cents AS tab_paid, cancellation.payment_state AS cancellation_payment,
        ${AWAITING_PAYMENT} AS awaiting_payment,
        destination.id IS NOT NULL AND COALESCE(orders.checkout_wallet_cents, 0) = 0 AND EXISTS (
          SELECT 1 FROM payments p WHERE p.order_id = orders.id AND p.payment_provider = 'stripe'
            AND p.status = 'processing' AND p.provider_captured_at IS NOT NULL
        ) AS captured_card_payment,
        box.plan_name AS csa_plan_name, box.feeds AS csa_feeds, box.packing_date AS csa_packing_date
      FROM visible JOIN orders ON orders.id = visible.id
      LEFT JOIN tabs ON tabs.id = orders.tab_id
      LEFT JOIN delivery_cancellations AS cancellation ON cancellation.order_id = orders.id
      LEFT JOIN csa_boxes AS box ON box.order_id = orders.id
      LEFT JOIN order_connect_payments AS destination ON destination.order_id = orders.id
      ORDER BY julianday(orders.created_at), orders.id
    `, [business.id, ...KITCHEN_ACTIVE_STATUSES, business.id, ...KITCHEN_ACTIVE_STATUSES]).execute(),
    dispatchProgressFor(Number(business.id)),
    db.unsafe(`
      SELECT orders.status, orders.total_amount, orders.service_fee_cents, ${AWAITING_PAYMENT} AS awaiting_payment,
        strftime('%Y-%m-%dT%H:%M:%SZ', orders.created_at) AS placed_at,
        (SELECT SUM(amount_cents) FROM ledger_entries
          WHERE order_id = orders.id AND party_type = 'business' AND party_id = orders.business_id
            AND (kind IN ('order_revenue', 'tax_withheld')
              OR (orders.merchant_delivery = 1 AND kind IN ('delivery_fee', 'tip')))) AS merchant_net
      FROM orders LEFT JOIN order_connect_payments AS destination ON destination.order_id = orders.id
      WHERE orders.business_id = ? AND julianday(orders.created_at) >= julianday(?) AND julianday(orders.created_at) <= julianday(?)
    `, [business.id, since, now.toISOString()]).execute(),
  ])

  const market = rawMarket as { currency?: string, timezone?: string } | undefined
  const orders = rawOrders as Array<Record<string, unknown>>
  const dispatch = new Map(dispatchRows.map(row => [row.id, row.progress]))
  const recent = rawRecent as Array<{
    status: string, total_amount: number | null, service_fee_cents: number | null, placed_at: string, merchant_net: number | null, awaiting_payment: number | null
  }>

  // Batch-load order items, item modifiers, and table labels for all visible
  // orders instead of running per-order and per-item N+1 queries.
  const orderIds = orders.map(order => Number(order.id))
  const tableIds = [...new Set(orders.map(order => order.table_id ? Number(order.table_id) : 0).filter(id => id > 0))]

  const [rawItems, rawTables] = await Promise.all([
    orderIds.length > 0
      ? db.selectFrom('order_items')
          .leftJoin('products', 'products.id', '=', 'order_items.product_id')
          .where('order_items.order_id', 'in', orderIds)
          .orderBy('order_items.id')
          .select(['order_items.id', 'order_items.order_id', 'order_items.quantity', 'order_items.special_instructions', 'order_items.product_name', 'products.name as catalog_name'])
          .execute()
      : Promise.resolve([]),
    tableIds.length > 0
      ? db.selectFrom('tables')
          .where('id', 'in', tableIds)
          .select(['id', 'label'])
          .execute()
      : Promise.resolve([]),
  ])

  const allItems = rawItems as Array<Record<string, unknown>>
  const itemIds = allItems.map(item => Number(item.id))
  const allModifiers = itemIds.length > 0
    ? await db.selectFrom('order_item_modifiers')
        .where('order_item_id', 'in', itemIds)
        .select(['order_item_id', 'group_name', 'name'])
        .execute() as Array<{ order_item_id: number, group_name: string, name: string }>
    : []

  const itemsByOrder = new Map<number, Array<Record<string, unknown>>>()
  for (const item of allItems) {
    const orderId = Number(item.order_id)
    const list = itemsByOrder.get(orderId) ?? []
    list.push(item)
    itemsByOrder.set(orderId, list)
  }

  const modifiersByItem = new Map<number, string[]>()
  for (const modifier of allModifiers) {
    const itemId = Number(modifier.order_item_id)
    const list = modifiersByItem.get(itemId) ?? []
    list.push(`${modifier.group_name}: ${modifier.name}`)
    modifiersByItem.set(itemId, list)
  }

  const tableLabels = new Map<number, string>()
  for (const table of rawTables as Array<{ id: number, label?: string }>) {
    if (table.label)
      tableLabels.set(Number(table.id), String(table.label))
  }

  const shapedOrders = await Promise.all(orders.map(order =>
    shapeOrder(
      order,
      dispatch.get(Number(order.id)) ?? null,
      now,
      business,
      itemsByOrder.get(Number(order.id)) ?? [],
      modifiersByItem,
      order.table_id ? (tableLabels.get(Number(order.table_id)) ?? null) : null,
    )))

  const active: BoardOrder[] = []
  const completed: BoardOrder[] = []

  for (const shaped of shapedOrders) {
    if (KITCHEN_ACTIVE_STATUSES.includes(shaped.status))
      active.push(shaped)
    else
      completed.push(shaped)
  }

  // Newest first once an order is done: a finished list is read as history,
  // and history reads backwards.
  completed.reverse()
  active.sort((a, b) => Number(a.awaitingPayment) - Number(b.awaitingPayment)
    || (a.nextActionAt ?? '').localeCompare(b.nextActionAt ?? ''))

  const localDate = farmDate(now, market?.timezone).date
  const today = recent.filter(order => farmDate(new Date(order.placed_at), market?.timezone).date === localDate)
  const billable = today.filter(order => !REVERSED_STATUSES.includes(order.status) && order.awaiting_payment !== 1)
  const grossCents = billable.reduce((sum, order) => sum + (order.total_amount ?? 0), 0)
  const netCents = billable.reduce((sum, order) => sum + (order.merchant_net ?? (order.total_amount ?? 0) - (order.service_fee_cents ?? 0)), 0)

  return {
    business: {
      id: Number(business.id),
      slug: String(business.slug),
      name: String(business.name),
      type: String(business.type ?? 'restaurant'),
      currency: String(market?.currency ?? 'usd'),
      timeZone: marketTimezone(market?.timezone),
      selfDelivery: Number(business.self_delivery) === 1,
      isFarm: business.type === 'farm',
      isHomeKitchen: business.type === 'home_kitchen',
    },
    active,
    completed,
    today: { orders: today.length, grossCents, netCents },
  }
}

async function shapeOrder(
  order: Record<string, unknown>,
  dispatchProgress: DispatchProgress | null,
  now: Date,
  business: Record<string, unknown>,
  items: Array<Record<string, unknown>>,
  modifiersByItem: Map<number, string[]>,
  tableLabel: string | null,
): Promise<BoardOrder> {
  // A group order's dishes each belong to somebody. See `groupNamesForOrder`.
  const people = order.group_order_id ? await groupNamesForOrder(order.group_order_id) : []
  const lines = items.map((item, index) => ({
    name: String(item.product_name ?? item.catalog_name ?? 'Item'),
    quantity: Number(item.quantity ?? 1),
    // The cook reads "Protein: Carnitas", not a modifier id.
    modifiers: modifiersByItem.get(Number(item.id)) ?? [],
    notes: String(item.special_instructions ?? ''),
    person: people[index] ?? '',
  }))

  const placedAt = order.created_at
  const scheduledFor = order.csa_packing_date ? null : scheduledHandoff(order.scheduled_for, order.order_type)
  const actionAt = kitchenActionAt(scheduledFor, order.status, order.order_type, business.prep_time_minutes)
  const nextActionAt = actionAt !== null && actionAt > now.valueOf() ? new Date(actionAt).toISOString() : null
  const minutesAgo = placedAt
    ? Math.max(0, Math.round((Date.now() - new Date(String(placedAt).replace(' ', 'T') + (String(placedAt).endsWith('Z') ? '' : 'Z')).getTime()) / 60000))
    : 0
  const orderId = Number(order.id)
  const selfDelivery = isMerchantDelivery(order, business.self_delivery)
  let deliveryHandoff: BoardOrder['deliveryHandoff'] = null
  if (selfDelivery && KITCHEN_ACTIVE_STATUSES.includes(String(order.status))) {
    const [instructionPhotos, guide] = await Promise.all([deliveryInstructionPhotos(orderId), guidePhotoFor(orderId)])
    deliveryHandoff = {
      address: String(order.delivery_address ?? ''),
      dropoffOption: order.dropoff_option === 'hand' ? 'hand' : 'door',
      instructions: String(order.delivery_instructions ?? ''),
      phone: String(order.contact_phone ?? ''),
      instructionPhotos,
      guidePhoto: guide ? `/api/orders/photos/${guide}?delivery=${orderId}` : '',
    }
  }

  return {
    id: orderId,
    status: String(order.status),
    orderType: String(order.order_type),
    selfDelivery,
    deliveryHandoff,
    placedAt: placedAt ?? null,
    minutesAgo,
    scheduledFor,
    nextActionAt,
    totalCents: Number(order.total_amount ?? 0),
    tableLabel,
    dispatchProgress,
    awaitingPayment: Number(order.awaiting_payment) === 1,
    awaitingSettlement: Number(order.awaiting_payment) === 1 && Number(order.captured_card_payment) === 1,
    canCancel: canCancelInKitchen(order.status, order.order_type) && canChangeTab(order),
    cancellationPayment: (order.cancellation_payment ?? null) as CancellationPaymentState | null,
    csaBox: order.csa_packing_date ? {
      planName: String(order.csa_plan_name), feeds: String(order.csa_feeds ?? ''), packingDate: String(order.csa_packing_date),
    } : null,
    items: lines,
    note: String(order.special_instructions ?? ''),
    giftMessage: String(order.gift_message ?? ''),
    giftRecipient: String(order.gift_recipient ?? ''),
    priority: order.delivery_speed === 'priority',
  }
}

function kitchenActionAt(scheduledFor: string | null, status: unknown, orderType: unknown, prep: unknown): number | null {
  if (scheduledFor && status === 'PENDING')
    return Date.parse(scheduledFor) - preparationMinutes(prep) * MINUTE_MS
  if (scheduledFor && status === 'PROCESSING' && orderType === 'DELIVERY')
    return Date.parse(scheduledFor)
  return null
}

const KITCHEN_TRANSITIONS: Record<string, string> = {
  PENDING: 'PROCESSING',
  PROCESSING: 'SHIPPED',
  SHIPPED: 'DELIVERED',
}

export async function advanceOrder(
  orderId: number,
  to: string,
  userId: number | null = null,
  now?: Date,
): Promise<{ ok: boolean, status?: string, reason?: string, code?: 'tab_closed' }> {
  const result = await db.transaction(async (): Promise<{ ok: boolean, status?: string, reason?: string, code?: 'tab_closed', businessId?: number, customerId?: number, subtotalCents?: number }> => {
    const [order] = await db.unsafe(`
      SELECT orders.status, orders.order_type, orders.tab_id, orders.scheduled_for,
        orders.business_id, orders.customer_id, orders.subtotal_cents,
        COALESCE(orders.merchant_delivery, businesses.self_delivery) AS merchant_delivery,
        tabs.status AS tab_status, tabs.paid_cents AS tab_paid, businesses.prep_time_minutes,
        csa_boxes.id AS csa_box_id, ${AWAITING_PAYMENT} AS awaiting_payment
      FROM orders
      LEFT JOIN tabs ON tabs.id = orders.tab_id
      LEFT JOIN businesses ON businesses.id = orders.business_id
      LEFT JOIN csa_boxes ON csa_boxes.order_id = orders.id
      LEFT JOIN order_connect_payments AS destination ON destination.order_id = orders.id
      WHERE orders.id = ?
    `, [orderId]).execute() as Array<{ status: string, order_type: string, business_id: number, customer_id: number | null, subtotal_cents: number | null, merchant_delivery: number, tab_id: number | null, tab_status: string | null, tab_paid: number | null, scheduled_for: unknown, prep_time_minutes: number | null, csa_box_id: number | null, awaiting_payment: number | null }>

    if (!order)
      return { ok: false, reason: 'No such order.' }

    if (to === 'CANCELLED') {
      if (order.status === 'CANCELLED' && await findCancellation('order_id', orderId))
        return { ok: true, status: to }

      if (!canCancelInKitchen(order.status, order.order_type))
        return { ok: false, reason: 'This order cannot move to that status from the kitchen.' }
      if (!canChangeTab(order))
        return { ok: false, reason: 'This round belongs to a closed or partially paid tab.', code: 'tab_closed' }

      await recordOrderCancellation(orderId, userId)
      if (order.order_type === 'DELIVERY')
        await offerReadyDeliveries()
      return { ok: true, status: to }
    }

    let next = KITCHEN_TRANSITIONS[order.status]

    if (order.order_type === 'DELIVERY' && ['SHIPPED', 'OUT_FOR_DELIVERY'].includes(order.status)) {
      next = Number(order.merchant_delivery) === 1
        ? order.status === 'SHIPPED' ? 'OUT_FOR_DELIVERY' : 'DELIVERED'
        : ''
    }

    if (!next || next !== to)
      return { ok: false, reason: 'This order cannot move to that status from the kitchen.' }

    const scheduledFor = order.csa_box_id == null ? scheduledHandoff(order.scheduled_for, order.order_type) : null
    const actionAt = kitchenActionAt(scheduledFor, order.status, order.order_type, order.prep_time_minutes)
    if (actionAt !== null && actionAt > (now ?? new Date()).valueOf())
      return { ok: false, reason: t('kitchen.scheduled_hold') }

    if (order.awaiting_payment === 1)
      return { ok: false, reason: t('kitchen.waiting_payment') }

    await db.updateTable('orders')
      .set({
        status: to,
        ...(to === 'PROCESSING' ? { kitchen_acknowledged_at: (now ?? new Date()).toISOString() } : {}),
      } as never)
      .where('id', '=', orderId)
      .where('status', '=', order.status)
      .execute()

    if (to === 'PROCESSING' && order.order_type === 'DELIVERY' && Number(order.merchant_delivery) === 0)
      await schedulePredictiveDispatch(orderId)
    if (to === 'SHIPPED' && order.order_type === 'DELIVERY')
      await offerReadyDeliveries()
    if (to === 'DELIVERED') {
      await recordCsaBoxHandoff(orderId)
      await stampDelivered(orderId, now)
    }

    return {
      ok: true,
      status: to,
      businessId: Number(order.business_id),
      customerId: order.customer_id == null ? undefined : Number(order.customer_id),
      subtotalCents: Number(order.subtotal_cents ?? 0),
    }
  }, sqliteWriteOptions())

  if (result.ok && result.status === 'DELIVERED' && result.businessId) {
    if (result.customerId) {
      await recordLoyaltyStamp(result.businessId, result.customerId, result.subtotalCents ?? 0).catch(() => {})
    }
    await qualifyMerchantReferral(result.businessId, orderId).catch(() => {})
  }

  return result.ok
    ? { ok: true, status: result.status }
    : { ok: false, reason: result.reason, code: result.code }
}
