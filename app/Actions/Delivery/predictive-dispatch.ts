import {
  calculatePeakIncentiveCents as commercePeakIncentiveCents,
  predictiveDispatchDelaySeconds as commercePredictiveDispatchDelaySeconds,
} from '@stacksjs/commerce/dispatch'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { distanceInMeters } from '../Business/geo'
import { formatCents } from '../Order/pricing'
import { notifyCourierOffer } from '../Notify/dispatch'
import { isCourierVehicleType } from '../Courier/vehicle-type'

/**
 * Predictive courier dispatch, route-aware order batching, pre-completion
 * chaining, upfront courier pay summaries, and transparent peak incentives.
 *
 * Uses the exact same pure scheduling/batching/chaining algorithms shipped in
 * `@stacksjs/commerce` (dispatch.ts) so Tipami and any other Stacks marketplace
 * share one consistent dispatch contract.
 */

export interface RichCourierOffer {
  id: number
  orderId: number
  businessName: string
  pickupAddress: string
  dropoffArea: string
  expiresAt: number
  guaranteedPayCents: number
  basePayCents: number
  tipCents: number
  peakIncentiveCents: number
  currency: string
  pickupToDropoffMeters: number
  courierToPickupMeters: number | null
  totalDistanceMeters: number
  estimatedMinutes: number
  priority: boolean
  isBatched: boolean
}

const DEFAULT_OFFER_DURATION_SECONDS = 60
const MAX_BATCH_ORDERS = 2
const MAX_PICKUP_SEPARATION_METERS = 1200
const MAX_DROPOFF_DETOUR_METERS = 2200
const CHAIN_DISTANCE_METERS = 650

export function predictiveDispatchDelaySeconds(prepMinutes: number, courierTravelSeconds: number, bufferSeconds = 120): number {
  return commercePredictiveDispatchDelaySeconds({
    prepMinutes,
    courierTravelSeconds,
    arrivalBufferSeconds: bufferSeconds,
  })
}

export function calculatePeakIncentiveCents(waitingDeliveries: number, availableCouriers: number): number {
  return commercePeakIncentiveCents({ waitingDeliveries, availableCouriers })
}

/** Extract neighborhood/city from a full address without leaking street number before accept. */
export function dropoffNeighborhood(fullAddress: string): string {
  const parts = String(fullAddress ?? '').split(',').map(p => p.trim()).filter(Boolean)
  if (parts.length >= 2)
    return parts.slice(1).join(', ')
  return parts[0] ? parts[0].replace(/^\d+[a-z]?\s+/i, '') : 'Local area'
}

export function estimateOfferTravel(
  pickupToDropoffMeters: number,
  courierToPickupMeters: number | null,
  vehicleType: string | null,
): { totalDistanceMeters: number, estimatedMinutes: number } {
  const totalDistanceMeters = Math.max(0, Math.round(pickupToDropoffMeters)) + Math.max(0, Math.round(courierToPickupMeters ?? 0))
  const metersPerMinute = vehicleType === 'bicycle' ? 233 : 400
  const estimatedMinutes = Math.max(6, Math.round(totalDistanceMeters / metersPerMinute) + 5)
  return { totalDistanceMeters, estimatedMinutes }
}

/**
 * Compute market supply/demand peak incentive (100% paid to courier).
 */
export async function marketPeakIncentiveCents(marketId: number): Promise<number> {
  const [waitingRow] = await db.unsafe(`
    SELECT COUNT(*) AS cnt
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    WHERE COALESCE(orders.market_id, businesses.market_id) = ?
      AND orders.order_type = 'DELIVERY'
      AND orders.status IN ('PROCESSING', 'SHIPPED')
      AND COALESCE(orders.merchant_delivery, businesses.self_delivery) = 0
      AND NOT EXISTS (SELECT 1 FROM delivery_stops WHERE delivery_stops.order_id = orders.id)
  `, [marketId]).execute() as Array<{ cnt: number }>

  const [courierRow] = await db.unsafe(`
    SELECT COUNT(*) AS cnt
    FROM couriers
    JOIN courier_markets ON courier_markets.courier_id = couriers.id
    WHERE courier_markets.market_id = ?
      AND couriers.status = 'active'
      AND couriers.user_id IS NOT NULL
  `, [marketId]).execute() as Array<{ cnt: number }>

  return calculatePeakIncentiveCents(Number(waitingRow?.cnt ?? 0), Number(courierRow?.cnt ?? 0))
}

/**
 * Trigger predictive dispatch as soon as the kitchen confirms (`PROCESSING`)
 * a platform delivery order so the courier arrives right when prep completes.
 */
export async function schedulePredictiveDispatch(orderId: number): Promise<{ scheduled: boolean, delaySeconds: number }> {
  const [row] = await db.unsafe(`
    SELECT orders.id, orders.order_type, orders.status, orders.scheduled_for,
      COALESCE(orders.merchant_delivery, businesses.self_delivery) AS merchant_delivery,
      COALESCE(orders.market_id, businesses.market_id) AS market_id, businesses.prep_time_minutes, businesses.busy_prep_bump_minutes,
      businesses.latitude, businesses.longitude
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    WHERE orders.id = ?
  `, [orderId]).execute() as Array<Record<string, unknown>>

  if (!row || row.order_type !== 'DELIVERY' || Number(row.merchant_delivery) === 1 || row.scheduled_for != null)
    return { scheduled: false, delaySeconds: 0 }

  const effectivePrep = Math.max(5, Number(row.prep_time_minutes ?? 15) + Number(row.busy_prep_bump_minutes ?? 0))
  // Estimate nearest courier approach time (default 6 min when no GPS fix yet)
  const couriers = await db.unsafe(`
    SELECT couriers.latitude, couriers.longitude, couriers.vehicle_type
    FROM couriers
    JOIN courier_markets ON courier_markets.courier_id = couriers.id
    WHERE courier_markets.market_id = ? AND couriers.status = 'active' AND couriers.user_id IS NOT NULL
  `, [Number(row.market_id)]).execute() as Array<{ latitude: number | null, longitude: number | null, vehicle_type: string | null }>

  let travelSeconds = 360
  if (row.latitude != null && row.longitude != null && couriers.length > 0) {
    const pickup = { latitude: Number(row.latitude), longitude: Number(row.longitude) }
    const nearest = couriers
      .filter(c => c.latitude != null && c.longitude != null)
      .map(c => ({
        meters: distanceInMeters(pickup, { latitude: Number(c.latitude), longitude: Number(c.longitude) }),
        bike: c.vehicle_type === 'bicycle',
      }))
      .sort((a, b) => a.meters - b.meters)[0]
    if (nearest)
      travelSeconds = Math.max(120, Math.round(nearest.meters / (nearest.bike ? 3.9 : 6.7)))
  }

  const delaySeconds = predictiveDispatchDelaySeconds(effectivePrep, travelSeconds)
  if (delaySeconds <= 0) {
    await offerPredictiveDelivery(orderId)
    return { scheduled: true, delaySeconds: 0 }
  }

  await storeJob('DispatchPredictiveDelivery', {
    queue: 'delivery-offers',
    payload: { orderId },
    delay: delaySeconds,
    maxTries: 3,
    backoff: [5, 15, 30],
  })
  return { scheduled: true, delaySeconds }
}

/**
 * Evaluate whether an on-delivery courier can take a stacked batch order or a
 * pre-completion chained order without breaking priority exclusivity.
 */
async function findBatchOrChainCourier(order: {
  orderId: number
  marketId: number
  priority: boolean
  pickupLat: number | null
  pickupLng: number | null
  dropoffLat: number | null
  dropoffLng: number | null
}): Promise<{ courierId: number, isBatched: boolean } | null> {
  if (order.pickupLat == null || order.pickupLng == null || order.dropoffLat == null || order.dropoffLng == null)
    return null

  const busyCouriers = await db.unsafe(`
    SELECT couriers.id, couriers.latitude, couriers.longitude
    FROM couriers
    JOIN courier_markets ON courier_markets.courier_id = couriers.id
    WHERE courier_markets.market_id = ?
      AND couriers.status = 'on_delivery'
      AND couriers.user_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM delivery_offers
        WHERE delivery_offers.courier_id = couriers.id
          AND (delivery_offers.status = 'pending' OR delivery_offers.order_id = ?)
      )
    ORDER BY couriers.id
  `, [order.marketId, order.orderId]).execute() as Array<{ id: number, latitude: number | null, longitude: number | null }>

  const candidatePickup = { latitude: order.pickupLat, longitude: order.pickupLng }
  const candidateDropoff = { latitude: order.dropoffLat, longitude: order.dropoffLng }

  for (const courier of busyCouriers) {
    const activeStops = await db.unsafe(`
      SELECT stop.order_id, stop.type, stop.status, stop.latitude, stop.longitude, orders.delivery_speed
      FROM delivery_stops AS stop
      JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
      JOIN orders ON orders.id = stop.order_id
      WHERE route.courier_id = ? AND route.status IN ('planned', 'active')
        AND stop.status IN ('pending', 'en_route', 'arrived')
      ORDER BY stop.sequence ASC
    `, [courier.id]).execute() as Array<{
      order_id: number
      type: string
      status: string
      latitude: number | null
      longitude: number | null
      delivery_speed: string | null
    }>

    if (activeStops.length === 0)
      continue

    // Pre-completion chaining: only one dropoff left and courier is within 650m of finishing it.
    if (activeStops.length === 1 && activeStops[0]!.type === 'dropoff'
      && courier.latitude != null && courier.longitude != null
      && activeStops[0]!.latitude != null && activeStops[0]!.longitude != null) {
      const remaining = distanceInMeters(
        { latitude: courier.latitude, longitude: courier.longitude },
        { latitude: activeStops[0]!.latitude, longitude: activeStops[0]!.longitude },
      )
      if (remaining <= CHAIN_DISTANCE_METERS)
        return { courierId: courier.id, isBatched: false }
    }

    // Route-aware stacking: never stack priority orders or exceed MAX_BATCH_ORDERS.
    if (order.priority || activeStops.some(s => s.delivery_speed === 'priority'))
      continue
    const uniqueOrderIds = new Set(activeStops.map(s => s.order_id))
    if (uniqueOrderIds.size >= MAX_BATCH_ORDERS)
      continue

    const activePickup = activeStops.find(s => s.type === 'pickup')
    if (activePickup?.latitude != null && activePickup.longitude != null) {
      const gap = distanceInMeters(candidatePickup, { latitude: activePickup.latitude, longitude: activePickup.longitude })
      if (gap > MAX_PICKUP_SEPARATION_METERS)
        continue
    }

    const activeDropoff = activeStops.filter(s => s.type === 'dropoff').at(-1)
    if (activeDropoff?.latitude != null && activeDropoff.longitude != null) {
      const direct = distanceInMeters(candidatePickup, { latitude: activeDropoff.latitude, longitude: activeDropoff.longitude })
      const chained = distanceInMeters(candidatePickup, candidateDropoff)
        + distanceInMeters(candidateDropoff, { latitude: activeDropoff.latitude, longitude: activeDropoff.longitude })
      if (chained - direct > MAX_DROPOFF_DETOUR_METERS)
        continue
    }

    return { courierId: courier.id, isBatched: true }
  }

  return null
}

/**
 * Issue a predictive (or batched/chained) delivery offer for a `PROCESSING` or
 * `SHIPPED` order and send an immediate high-priority push alert to the courier.
 */
export async function offerPredictiveDelivery(orderId: number): Promise<{ offered: boolean, offerId?: number, courierId?: number, isBatched?: boolean }> {
  const result = await db.transaction(async () => {
    const [order] = await db.unsafe(`
      SELECT orders.id, orders.status, orders.order_type, orders.delivery_speed,
        orders.delivery_fee, orders.tip_amount, orders.currency, orders.delivery_address,
        orders.delivery_latitude, orders.delivery_longitude,
        COALESCE(orders.merchant_delivery, businesses.self_delivery) AS merchant_delivery,
        markets.id AS market_id, businesses.name AS business_name, businesses.address AS pickup_address,
        businesses.latitude AS pickup_lat, businesses.longitude AS pickup_lng
      FROM orders
      JOIN businesses ON businesses.id = orders.business_id
      JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id) AND markets.is_active = 1
      WHERE orders.id = ?
    `, [orderId]).execute() as Array<Record<string, unknown>>

    if (!order || order.order_type !== 'DELIVERY' || !['PROCESSING', 'SHIPPED'].includes(String(order.status)) || Number(order.merchant_delivery) === 1)
      return { offered: false as const }

    const existingStop = await db.selectFrom('delivery_stops').where('order_id', '=', orderId).select(['id']).executeTakeFirst()
    const existingOffer = await db.selectFrom('delivery_offers').where('order_id', '=', orderId).where('status', '=', 'pending').select(['id']).executeTakeFirst()
    if (existingStop || existingOffer)
      return { offered: false as const }

    const marketId = Number(order.market_id)
    const activeCouriers = await db.unsafe(`
      SELECT couriers.id, couriers.latitude, couriers.longitude
      FROM couriers
      JOIN courier_markets ON courier_markets.courier_id = couriers.id
      WHERE courier_markets.market_id = ?
        AND couriers.status = 'active'
        AND couriers.user_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM delivery_offers
          WHERE delivery_offers.courier_id = couriers.id
            AND (delivery_offers.status = 'pending' OR delivery_offers.order_id = ?)
        )
      ORDER BY couriers.id
    `, [marketId, orderId]).execute() as Array<{ id: number, latitude: number | null, longitude: number | null }>

    let selectedCourierId: number | null = null
    let isBatched = false

    if (activeCouriers.length > 0) {
      if (order.pickup_lat != null && order.pickup_lng != null) {
        const origin = { latitude: Number(order.pickup_lat), longitude: Number(order.pickup_lng) }
        const sorted = activeCouriers
          .filter(c => c.latitude != null && c.longitude != null)
          .map(c => ({ id: c.id, dist: distanceInMeters(origin, { latitude: Number(c.latitude), longitude: Number(c.longitude) }) }))
          .sort((a, b) => a.dist - b.dist)
        selectedCourierId = sorted[0]?.id ?? activeCouriers[0]!.id
      }
      else {
        selectedCourierId = activeCouriers[0]!.id
      }
    }
    else {
      const batchMatch = await findBatchOrChainCourier({
        orderId,
        marketId,
        priority: order.delivery_speed === 'priority',
        pickupLat: order.pickup_lat == null ? null : Number(order.pickup_lat),
        pickupLng: order.pickup_lng == null ? null : Number(order.pickup_lng),
        dropoffLat: order.delivery_latitude == null ? null : Number(order.delivery_latitude),
        dropoffLng: order.delivery_longitude == null ? null : Number(order.delivery_longitude),
      })
      if (batchMatch) {
        selectedCourierId = batchMatch.courierId
        isBatched = batchMatch.isBatched
      }
    }

    if (selectedCourierId === null)
      return { offered: false as const }

    const peakIncentiveCents = await marketPeakIncentiveCents(marketId)
    const expiresAt = Math.floor(Date.now() / 1000) + DEFAULT_OFFER_DURATION_SECONDS
    const inserted = await db.insertInto('delivery_offers').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      delivery_retry_id: null,
      courier_id: selectedCourierId,
      status: 'pending',
      expires_at: expiresAt,
      peak_incentive_cents: peakIncentiveCents,
      is_batched: isBatched ? 1 : 0,
    } as never).returning('id').executeTakeFirstOrThrow()

    await storeJob('ExpireDeliveryOffer', {
      queue: 'delivery-offers',
      payload: { offerId: inserted.id },
      delay: DEFAULT_OFFER_DURATION_SECONDS,
      maxTries: 5,
      backoff: [2, 5, 10, 30],
    })

    const basePay = Number(order.delivery_fee ?? 0)
    const tip = Number(order.tip_amount ?? 0)
    return {
      offered: true as const,
      offerId: Number(inserted.id),
      courierId: selectedCourierId,
      isBatched,
      pushSummary: {
        offerId: Number(inserted.id),
        businessName: String(order.business_name ?? ''),
        guaranteedPayLabel: formatCents(basePay + tip + peakIncentiveCents, String(order.currency ?? 'usd')),
        dropoffArea: dropoffNeighborhood(String(order.delivery_address ?? '')),
        priority: order.delivery_speed === 'priority',
      },
    }
  }, sqliteWriteOptions())

  if (result.offered && result.pushSummary) {
    await notifyCourierOffer(result.courierId, result.pushSummary)
  }

  return result.offered
    ? { offered: true, offerId: result.offerId, courierId: result.courierId, isBatched: result.isBatched }
    : { offered: false }
}

/**
 * Return the courier's active pending offer with full upfront pay transparency
 * (guaranteed pay, base, tip, peak bonus, dropoff neighborhood, distance, ETA).
 */
export async function richOfferForCourier(courierId: number): Promise<RichCourierOffer | null> {
  const nowSec = Math.floor(Date.now() / 1000)
  const [row] = await db.unsafe(`
    SELECT delivery_offers.id, delivery_offers.order_id, delivery_offers.expires_at,
      delivery_offers.peak_incentive_cents, delivery_offers.is_batched,
      businesses.name AS business_name, businesses.address AS pickup_address,
      businesses.latitude AS pickup_lat, businesses.longitude AS pickup_lng,
      orders.delivery_address, orders.delivery_latitude, orders.delivery_longitude,
      orders.delivery_fee, orders.tip_amount, orders.currency, orders.delivery_speed,
      couriers.latitude AS courier_lat, couriers.longitude AS courier_lng, couriers.vehicle_type
    FROM delivery_offers
    JOIN orders ON orders.id = delivery_offers.order_id
    JOIN businesses ON businesses.id = orders.business_id
    JOIN couriers ON couriers.id = delivery_offers.courier_id
    JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id) AND markets.is_active = 1
    JOIN courier_markets ON courier_markets.courier_id = couriers.id AND courier_markets.market_id = markets.id
    WHERE delivery_offers.courier_id = ?
      AND delivery_offers.status = 'pending'
      AND delivery_offers.expires_at > ?
      AND couriers.status IN ('active', 'on_delivery')
      AND couriers.user_id IS NOT NULL
      AND orders.status IN ('PROCESSING', 'SHIPPED')
      AND COALESCE(orders.merchant_delivery, businesses.self_delivery) = 0
    ORDER BY delivery_offers.id DESC
    LIMIT 1
  `, [courierId, nowSec]).execute() as Array<Record<string, unknown>>

  if (!row)
    return null

  const hasPickup = row.pickup_lat != null && row.pickup_lng != null
  const hasDropoff = row.delivery_latitude != null && row.delivery_longitude != null
  const hasCourier = row.courier_lat != null && row.courier_lng != null

  const pickupToDropoffMeters = hasPickup && hasDropoff
    ? Math.round(distanceInMeters(
        { latitude: Number(row.pickup_lat), longitude: Number(row.pickup_lng) },
        { latitude: Number(row.delivery_latitude), longitude: Number(row.delivery_longitude) },
      ))
    : 0
  const courierToPickupMeters = hasPickup && hasCourier
    ? Math.round(distanceInMeters(
        { latitude: Number(row.courier_lat), longitude: Number(row.courier_lng) },
        { latitude: Number(row.pickup_lat), longitude: Number(row.pickup_lng) },
      ))
    : null

  const vehicle = isCourierVehicleType(row.vehicle_type) ? row.vehicle_type : null
  const { totalDistanceMeters, estimatedMinutes } = estimateOfferTravel(pickupToDropoffMeters, courierToPickupMeters, vehicle)
  const basePayCents = Math.max(0, Number(row.delivery_fee ?? 0))
  const tipCents = Math.max(0, Number(row.tip_amount ?? 0))
  const peakIncentiveCents = Math.max(0, Number(row.peak_incentive_cents ?? 0))

  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    businessName: String(row.business_name ?? ''),
    pickupAddress: String(row.pickup_address ?? ''),
    dropoffArea: dropoffNeighborhood(String(row.delivery_address ?? '')),
    expiresAt: Number(row.expires_at),
    guaranteedPayCents: basePayCents + tipCents + peakIncentiveCents,
    basePayCents,
    tipCents,
    peakIncentiveCents,
    currency: String(row.currency ?? 'usd').toLowerCase(),
    pickupToDropoffMeters,
    courierToPickupMeters,
    totalDistanceMeters,
    estimatedMinutes,
    priority: row.delivery_speed === 'priority',
    isBatched: Number(row.is_batched ?? 0) === 1,
  }
}

/**
 * Append a batched order's pickup and dropoff stops onto an existing courier
 * route when the courier accepts a stacked offer while already on delivery.
 */
export async function appendStopsToActiveRoute(
  courierId: number,
  order: Record<string, unknown>,
  business: Record<string, unknown>,
): Promise<{ routeId: number } | null> {
  const activeRoute = await db.selectFrom('delivery_routes')
    .where('courier_id', '=', courierId)
    .where('status', 'in', ['planned', 'active'])
    .orderBy('id', 'desc')
    .select(['id', 'stops'])
    .executeTakeFirst() as { id: number, stops: number } | undefined

  if (!activeRoute)
    return null

  const [seqRow] = await db.unsafe(
    'SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM delivery_stops WHERE delivery_route_id = ?',
    [activeRoute.id],
  ).execute() as Array<{ max_seq: number }>

  const nextSeq = Number(seqRow?.max_seq ?? 0) + 1
  const orderId = Number(order.id)

  await db.insertInto('delivery_stops').values({
    uuid: crypto.randomUUID(),
    delivery_route_id: activeRoute.id,
    order_id: orderId,
    sequence: nextSeq,
    status: 'pending',
    type: 'pickup',
    address: `${business.name}, ${business.address}`,
    latitude: business.latitude == null ? null : Number(business.latitude),
    longitude: business.longitude == null ? null : Number(business.longitude),
    recipient_name: String(business.name ?? ''),
    recipient_phone: '',
    notes: '',
  } as never).executeTakeFirst()

  await db.insertInto('delivery_stops').values({
    uuid: crypto.randomUUID(),
    delivery_route_id: activeRoute.id,
    order_id: orderId,
    sequence: nextSeq + 1,
    status: 'pending',
    type: 'dropoff',
    address: String(order.delivery_address ?? ''),
    latitude: order.dropoff_pin_latitude != null ? Number(order.dropoff_pin_latitude) : (order.delivery_latitude != null ? Number(order.delivery_latitude) : null),
    longitude: order.dropoff_pin_longitude != null ? Number(order.dropoff_pin_longitude) : (order.delivery_longitude != null ? Number(order.delivery_longitude) : null),
    recipient_name: 'Customer',
    recipient_phone: String(order.contact_phone ?? ''),
    notes: String(order.delivery_instructions ?? ''),
  } as never).executeTakeFirst()

  await db.updateTable('delivery_routes')
    .set({ stops: Number(activeRoute.stops ?? 0) + 2 } as never)
    .where('id', '=', activeRoute.id)
    .execute()

  await db.updateTable('ledger_entries')
    .set({ party_id: courierId } as never)
    .where('order_id', '=', orderId)
    .where('party_type', '=', 'courier')
    .where('kind', 'in', ['delivery_fee', 'tip'])
    .execute()

  return { routeId: Number(activeRoute.id) }
}
