import type { PlaceOrderInput } from './place'
import { db } from '@stacksjs/database'
import { scheduledHandoff } from './order-times'
import { placeOrder, previewOrder } from './place'
import { normalizePlacementKey } from './placement-attempt'
import { marketTimezone } from '../Business/business-hours'
import { t } from '../Locale/translate'
import { visualFor } from '../Business/identity'
import { livePositionMaxAge } from '../Courier/pings'
import { currentRetry, retryRoundExhausted } from '../Delivery/issues'
import { coordinates, requestRoadRoute, roadEngine, sameRoadLeg } from '../Delivery/road-routing'
import { resumableOrderPayments } from '../Payment/checkout'
import { reviewPathFor } from '../Review/link'
import { customerIdsForBuyer } from '../Visitor/identity'

/**
 * The order endpoints' thin layer: read an untrusted body, hand something
 * typed to the code that does the work.
 *
 * Nothing here decides a price or a rule. It exists so the route file stays a
 * list of routes and the parsing of a JSON body lives somewhere it can be read.
 */

const FULFILMENTS = new Set(['delivery', 'pickup', 'dine_in'])

function readInput(body: any): PlaceOrderInput | { reason: string, code?: 'order_time_unavailable' } {
  const businessSlug = String(body?.businessSlug ?? '').trim()

  if (!businessSlug)
    return { reason: 'An order needs a business.' }

  const fulfilment = String(body?.fulfilment ?? 'pickup')

  if (!FULFILMENTS.has(fulfilment))
    return { reason: 'Fulfilment must be delivery, pickup or dine_in.' }

  const rawLines = Array.isArray(body?.lines) ? body.lines : []

  if (rawLines.length === 0)
    return { reason: 'An order needs at least one item.' }

  const lines = (rawLines as any[]).map((line: any) => ({
    productId: Number(line?.productId),
    quantity: Number(line?.quantity ?? 1),
    modifierIds: Array.isArray(line?.modifierIds) ? line.modifierIds.map(Number).filter(Number.isFinite) : [],
    notes: typeof line?.notes === 'string' ? line.notes.slice(0, 300) : '',
  }))

  if (lines.some(line => !Number.isFinite(line.productId)))
    return { reason: 'One of those items is not a real item.' }

  const addressId = Number(body?.deliveryAddressId)
  if (body?.scheduledFor != null && typeof body.scheduledFor !== 'string')
    return { reason: t('checkout.order_time_unavailable'), code: 'order_time_unavailable' }

  return {
    businessSlug,
    fulfilment: fulfilment as 'delivery' | 'pickup' | 'dine_in',
    lines,
    customerName: typeof body?.customerName === 'string' ? body.customerName.slice(0, 120) : '',
    customerEmail: typeof body?.customerEmail === 'string' ? body.customerEmail.slice(0, 160) : '',
    deliveryAddressId: Number.isSafeInteger(addressId) && addressId > 0 ? addressId : undefined,
    deliveryAddressToken: typeof body?.deliveryAddressToken === 'string' ? body.deliveryAddressToken : undefined,
    // Tips are clamped rather than trusted. A negative tip would take money out
    // of the courier's share.
    tipCents: Math.max(0, Math.min(50_000, Math.round(Number(body?.tipCents ?? 0)) || 0)),
    scheduledFor: typeof body?.scheduledFor === 'string' ? body.scheduledFor : null,
    tableCode: typeof body?.tableCode === 'string' ? body.tableCode.slice(0, 100) : '',
    tabId: Number.isFinite(Number(body?.tabId)) ? Number(body.tabId) : null,
    notes: typeof body?.notes === 'string' ? body.notes.slice(0, 500) : '',
    // Passed by the route from the `x-visitor` header rather than read from the
    // body, so a client cannot claim to be placing an order as somebody else.
    visitorToken: body?.visitorToken,
  }
}

export async function createOrder(body: any, userId: number | null = null) {
  const placementKey = normalizePlacementKey(body?.placementKey)
  if (body?.placementKey !== undefined && !placementKey)
    return { ok: false as const, reason: t('checkout.invalid_attempt') }
  const input = readInput(body)

  if ('reason' in input)
    return { ok: false as const, ...input }

  return await placeOrder({ ...input, userId, placementKey: placementKey ?? undefined })
}

/**
 * Price an order without writing anything.
 *
 * Shares the menu, fulfilment and price validation used by placement.
 */
export async function quoteOrder(body: any, userId: number | null = null) {
  const input = readInput(body)

  if ('reason' in input)
    return { ok: false as const, ...input }

  return await previewOrder({ ...input, userId })
}

/**
 * What the customer's tracking page shows.
 *
 * Deliberately narrow: a status, an estimate, the business, and the courier's
 * position when there is one. The order rows themselves are not public, and
 * this is reached with a token anybody could be holding.
 */
export async function trackOrder(token: string) {
  return (await readTrackedOrder(token))?.snapshot ?? null
}

export async function trackRoadRoute(token: string) {
  const tracked = await readTrackedOrder(token)
  if (!tracked)
    return null
  if (!tracked.leg)
    return { route: null }

  const route = await requestRoadRoute(tracked.leg)
  // The token, stop, or assignment can change while the engine is working.
  const current = await readTrackedOrder(token)
  if (!current)
    return null
  if (!route || !current.leg || !sameRoadLeg(route.source, current.leg))
    return { route: null }

  return { route: { leg: current.leg.id, coordinates: route.coordinates } }
}

async function readTrackedOrder(token: string) {
  if (!token)
    return null

  const order = await db.selectFrom('orders')
    .where('tracking_token', '=', token)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!order)
    return null

  const csaBox = await db.selectFrom('csa_boxes').where('order_id', '=', Number(order.id))
    .select(['plan_name', 'packing_date']).executeTakeFirst()

  const business = await db.selectFrom('businesses')
    .where('businesses.id', '=', Number(order.business_id))
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .select(['businesses.name', 'businesses.slug', 'businesses.address', 'businesses.city', 'businesses.latitude', 'businesses.longitude', 'businesses.is_partner', 'markets.timezone'])
    .executeTakeFirst() as Record<string, unknown> | undefined

  const stops = await db.unsafe(`
    SELECT stop.id, stop.latitude AS stop_latitude, stop.longitude AS stop_longitude,
      stop.delivery_route_id, stop.type, stop.status, stop.eta_at, stop.arrived_at, stop.notified_nearby_at,
      delivery.status AS route_status, delivery.started_at AS route_started_at, delivery.vehicle_type, markets.slug AS market_slug,
      courier.name AS courier_name, courier.latitude,
      courier.longitude, courier.heading, courier.last_ping_at, retry.id AS retry_id, release.id AS release_id,
      EXISTS (
        SELECT 1 FROM courier_pings AS ping
        WHERE ping.courier_id = courier.id AND ping.recorded_at = courier.last_ping_at AND ping.delivery_route_id = delivery.id
      ) AS position_on_route,
      (retry.id IS NOT NULL AND ${retryRoundExhausted}) AS retry_exhausted
    FROM delivery_stops AS stop
    JOIN orders ON orders.id = stop.order_id
    LEFT JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = businesses.market_id
    LEFT JOIN delivery_routes AS delivery ON delivery.id = stop.delivery_route_id
    LEFT JOIN delivery_assignment_releases AS release ON release.delivery_stop_id = stop.id
    LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = stop.id AND ${currentRetry}
    LEFT JOIN couriers AS courier ON courier.id = delivery.courier_id
      AND delivery.status IN ('planned', 'active')
      AND stop.status IN ('pending', 'en_route', 'arrived')
    WHERE stop.order_id = ?
    ORDER BY stop.delivery_route_id DESC, stop.sequence, stop.id
  `, [Number(order.id)]).execute() as Array<{
    id: number
    stop_latitude: number | null
    stop_longitude: number | null
    delivery_route_id: number | null
    type: 'pickup' | 'dropoff'
    status: string
    eta_at: unknown
    arrived_at: unknown
    notified_nearby_at: unknown
    route_status: string | null
    route_started_at: string | null
    position_on_route: number
    market_slug: string | null
    vehicle_type: string | null
    courier_name: string | null
    latitude: number | null
    longitude: number | null
    heading: number | null
    last_ping_at: unknown
    retry_id: number | null
    release_id: number | null
    retry_exhausted: number | null
  }>

  const latestStops = stops.filter(stop => stop.delivery_route_id === stops[0]?.delivery_route_id)
  const closed = order.status === 'CANCELLED' || order.status === 'REFUNDED'
  const cancellation = closed && await db.selectFrom('delivery_cancellations')
    .where('order_id', '=', Number(order.id)).select('payment_state').executeTakeFirst()
  const isActive = order.status !== 'DELIVERED' && !closed
  const failedStop = isActive ? latestStops.findLast(stop => stop.status === 'failed' || stop.release_id !== null) : undefined
  const openStop = isActive && !failedStop
    ? latestStops.find(stop => ['planned', 'active'].includes(String(stop.route_status)) && ['pending', 'en_route', 'arrived'].includes(stop.status))
    : undefined
  const stop = failedStop ?? openStop ?? latestStops.at(-1)
  const recorded = Date.parse(String(openStop?.last_ping_at ?? ''))
  const started = Date.parse(openStop?.route_started_at ?? '')
  const remaining = recorded + livePositionMaxAge - Date.now()
  const canSharePosition = openStop?.route_status === 'active' && Number(openStop.position_on_route) === 1
    && recorded >= started && remaining > 0
    && openStop.latitude != null && openStop.longitude != null

  const canRoute = canSharePosition && openStop.status === 'en_route' && order.order_type === 'DELIVERY'
  const engine = canRoute ? roadEngine(openStop.market_slug ?? '', openStop.vehicle_type) : null
  const from = canRoute ? coordinates(openStop.latitude, openStop.longitude) : null
  const to = canRoute ? coordinates(openStop.stop_latitude, openStop.stop_longitude) : null
  const leg = engine && from && to && openStop ? { id: openStop.id, from, to, ...engine } : null

  const snapshot = {
    status: String(order.status),
    csaBox: csaBox ? { planName: csaBox.plan_name, packingDate: csaBox.packing_date } : null,
    cancellationPayment: (cancellation && cancellation.payment_state) || null,
    reviewPath: !csaBox && order.status === 'DELIVERED' && Number(business?.is_partner) === 1
      ? reviewPathFor(String(business?.slug))
      : null,
    orderType: String(order.order_type),
    roadLeg: leg?.id ?? null,
    deliveryIssue: failedStop?.retry_id
      ? failedStop.retry_exhausted ? 'exhausted' : 'retrying'
      : failedStop?.type ?? null,
    totalCents: Number(order.total_amount ?? 0),
    currency: String(order.currency ?? 'usd'),
    placedAt: order.created_at ?? null,
    estimatedMinutes: Number(order.estimated_delivery_time ?? 0),
    scheduledFor: csaBox ? null : scheduledHandoff(order.scheduled_for, order.order_type),
    timeZone: marketTimezone(business?.timezone),
    deliveryAddress: String(order.delivery_address ?? ''),
    destination: order.delivery_latitude != null && order.delivery_longitude != null
      ? { latitude: Number(order.delivery_latitude), longitude: Number(order.delivery_longitude) }
      : null,
    business: business
      ? {
          name: String(business.name),
          slug: String(business.slug),
          address: `${business.address}, ${business.city}`,
          latitude: Number(business.latitude),
          longitude: Number(business.longitude),
        }
      : null,
    stop: stop
      ? {
          type: String(stop.type ?? 'dropoff'),
          status: String(stop.status),
          etaAt: openStop?.eta_at ?? null,
          arrivedAt: stop.arrived_at ?? null,
          nearby: openStop?.type === 'dropoff' && Boolean(openStop.notified_nearby_at),
        }
      : null,
    courier: openStop?.courier_name
      ? {
          name: openStop.courier_name,
          assignment: openStop.delivery_route_id,
          latitude: canSharePosition ? Number(openStop.latitude) : null,
          longitude: canSharePosition ? Number(openStop.longitude) : null,
          heading: canSharePosition && openStop.heading != null ? Number(openStop.heading) : null,
          lastPingAt: canSharePosition ? new Date(recorded).toISOString() : null,
          positionValidForMs: canSharePosition ? Math.min(remaining, livePositionMaxAge) : 0,
        }
      : null,
  }
  return { snapshot, leg }
}

/** Orders placed as a guest on this browser or linked to the signed-in buyer. */
export async function ordersForBuyer(visitorToken: unknown, userId: number | null): Promise<Array<Record<string, unknown>>> {
  const customerIds = await customerIdsForBuyer(visitorToken, userId)

  if (customerIds.length === 0)
    return []

  const rows = await db.selectFrom('orders')
    .where('customer_id', 'in', customerIds)
    .orderBy('id', 'desc')
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  const out = []
  const boxes = rows.length
    ? await db.selectFrom('csa_boxes').where('order_id', 'in', rows.map(row => Number(row.id)))
        .select(['order_id', 'plan_name', 'packing_date']).execute()
    : []
  const boxByOrder = new Map(boxes.map(box => [Number(box.order_id), box]))
  const resumablePayments = await resumableOrderPayments(rows.filter(row => !boxByOrder.has(Number(row.id))))

  for (const row of rows) {
    const csaBox = boxByOrder.get(Number(row.id))
    const business = await db.selectFrom('businesses')
      .where('businesses.id', '=', Number(row.business_id))
      .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
      .select(['businesses.name', 'businesses.slug', 'businesses.type', 'businesses.cuisine', 'markets.timezone'])
      .executeTakeFirst() as Record<string, unknown> | undefined

    const items = await db.selectFrom('order_items')
      .leftJoin('products', 'products.id', '=', 'order_items.product_id')
      .where('order_items.order_id', '=', Number(row.id))
      .orderBy('order_items.id')
      .select(['order_items.quantity', 'order_items.product_name', 'products.name as catalog_name'])
      .execute() as Array<Record<string, unknown>>

    const names = items.map(item => `${Number(item.quantity)} × ${String(item.product_name ?? item.catalog_name ?? 'Item')}`)

    out.push({
      id: Number(row.id),
      businessName: String(business?.name ?? ''),
      businessSlug: String(business?.slug ?? ''),
      status: String(row.status),
      orderType: String(row.order_type ?? ''),
      totalCents: Number(row.total_amount ?? 0),
      currency: String(row.currency ?? 'usd'),
      canPay: resumablePayments.has(Number(row.id)),
      trackingToken: String(row.tracking_token ?? ''),
      items: csaBox ? [csaBox.plan_name] : names,
      csaBox: csaBox ? { planName: csaBox.plan_name, packingDate: csaBox.packing_date } : null,
      placedAt: row.created_at ?? null,
      scheduledFor: csaBox ? null : scheduledHandoff(row.scheduled_for, row.order_type),
      timeZone: marketTimezone(business?.timezone),
      ...(() => {
        const visual = visualFor({
          name: business?.name,
          slug: business?.slug,
          type: business?.type,
          cuisine: business?.cuisine,
        })

        return { ...visual, iconClass: `i-hugeicons-${visual.icon}` }
      })(),
    })
  }

  return out
}
