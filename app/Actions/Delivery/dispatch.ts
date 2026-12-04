import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { distanceInMeters } from '../Business/geo'
import { isCourierVehicleType } from '../Courier/vehicle-type'
import { queueCourierOfferPush } from '../Notify/dispatch'
import { courierEligibleForRetry, currentInterruptedStop, currentRetry, dispatchableOrders, retryRoundExhausted, marketplaceDeliveryOrder } from './issues'
import { appendStopsToActiveRoute, richOfferForCourier } from './predictive-dispatch'
import type { RichCourierOffer } from './predictive-dispatch'

const OFFER_DURATION_SECONDS = 60

interface DeliveryOfferRow {
  id: number
  order_id: number
  courier_id: number
  delivery_retry_id: number | null
  status: string
  expires_at: number
  peak_incentive_cents?: number
  is_batched?: number
}

export type CourierOffer = RichCourierOffer

export interface DispatchResult {
  ok: boolean
  reason?: string
  routeId?: number
  orderId?: number
  courierId?: number
  courierName?: string
}

/** Assign historical runs for demo seeding and simulation. */
export async function dispatchOrder(orderId: number, courierId?: number): Promise<DispatchResult> {
  return await db.transaction(async () => {
    const order = await db.selectFrom('orders').where('id', '=', orderId).selectAll().executeTakeFirst()
    if (!order)
      return { ok: false, reason: 'No such order.' }

    if (order.order_type !== 'DELIVERY')
      return { ok: false, reason: 'That order is not a delivery.' }

    const existing = await db.selectFrom('delivery_stops')
      .where('order_id', '=', orderId)
      .select('id')
      .executeTakeFirst()

    if (existing)
      return { ok: false, reason: 'That order is already on a run.' }

    const business = await db.selectFrom('businesses')
      .where('id', '=', Number(order.business_id))
      .selectAll()
      .executeTakeFirst()

    if (!business)
      return { ok: false, reason: 'That order has no business.' }

    if (Number(order.merchant_delivery ?? business.self_delivery) === 1)
      return { ok: false, reason: 'That business handles its own deliveries.' }

    const couriers = await db.unsafe(`
      SELECT couriers.*
      FROM couriers
      JOIN courier_markets ON courier_markets.courier_id = couriers.id
      JOIN markets ON markets.id = courier_markets.market_id AND markets.is_active = 1
      WHERE courier_markets.market_id = ? AND couriers.status = 'active' AND (? IS NULL OR couriers.id = ?)
      ORDER BY couriers.id
    `, [order.market_id ?? business.market_id, courierId ?? null, courierId ?? null]).execute() as Array<Record<string, unknown>>
    const courier = nearestCourier(business, couriers)
    return courier
      ? await createRoute(order, business, courier)
      : { ok: false, reason: 'No courier is free right now.' }
  }, sqliteWriteOptions())
}

function unixSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

/** Run inside the transaction that made an order or courier available. */
export async function offerReadyDeliveries(firstOrderId?: number): Promise<void> {
  const orders = await db.unsafe(`
    WITH dispatchable AS (${dispatchableOrders})
    SELECT * FROM dispatchable
    WHERE NOT EXISTS (
      SELECT 1 FROM delivery_offers
      WHERE delivery_offers.order_id = dispatchable.order_id AND delivery_offers.status = 'pending'
    )
    ORDER BY CASE WHEN order_id = ? THEN 0 ELSE 1 END, order_id
  `, [firstOrderId ?? null]).execute() as Array<{
    order_id: number
    retry_id: number | null
    market_id: number
    latitude: number | null
    longitude: number | null
  }>

  for (const order of orders) {
    const couriers = await db.unsafe(`
      SELECT couriers.id, couriers.latitude, couriers.longitude
      FROM couriers
      JOIN courier_markets ON courier_markets.courier_id = couriers.id
      LEFT JOIN delivery_retries AS retry ON retry.id = ?
      WHERE courier_markets.market_id = ?
        AND couriers.status = 'active'
        AND couriers.user_id IS NOT NULL
        AND ${courierEligibleForRetry}
        AND NOT EXISTS (
          SELECT 1 FROM delivery_offers
          WHERE delivery_offers.courier_id = couriers.id
            AND (delivery_offers.status = 'pending'
              OR (delivery_offers.order_id = ? AND delivery_offers.delivery_retry_id IS ?))
        )
      ORDER BY couriers.id
    `, [order.retry_id, order.market_id, order.order_id, order.retry_id]).execute() as Array<{ id: number, latitude: number | null, longitude: number | null }>

    const courier = nearestCourier(order, couriers)
    if (!courier)
      continue

    const expiresAt = unixSeconds() + OFFER_DURATION_SECONDS
    const offer = await db.insertInto('delivery_offers').values({
      uuid: crypto.randomUUID(),
      order_id: order.order_id,
      delivery_retry_id: order.retry_id,
      courier_id: courier.id,
      status: 'pending',
      expires_at: expiresAt,
    }).returning('id').executeTakeFirstOrThrow()

    await storeJob('ExpireDeliveryOffer', {
      queue: 'delivery-offers',
      payload: { offerId: offer.id },
      delay: expiresAt - unixSeconds(),
      maxTries: 5,
      backoff: [2, 5, 10, 30],
    })
    await queueCourierOfferPush(Number(offer.id))
  }
}

export async function dispatchReadyDeliveries(): Promise<void> {
  await db.transaction(() => offerReadyDeliveries(), sqliteWriteOptions())
}

export async function offerForCourier(courierId: number): Promise<CourierOffer | null> {
  return await richOfferForCourier(courierId)
}

async function closeOffer(offer: DeliveryOfferRow, status: 'accepted' | 'declined' | 'expired' | 'withdrawn'): Promise<void> {
  await db.updateTable('delivery_offers')
    .set({ status, updated_at: new Date().toISOString() })
    .where('id', '=', offer.id)
    .execute()
}

/** Run inside the transaction that took the courier off shift or out of a market. */
export async function withdrawCourierOffer(courierId: number, marketId?: number): Promise<number | undefined> {
  const query = db.selectFrom('delivery_offers')
    .where('courier_id', '=', courierId)
    .where('status', '=', 'pending')
    .selectAll()
  const offer = await query.executeTakeFirst() as DeliveryOfferRow | undefined

  if (!offer)
    return

  if (marketId !== undefined) {
    const [pickup] = await db.unsafe(`
      SELECT COALESCE(orders.market_id, businesses.market_id) AS market_id
      FROM orders
      JOIN businesses ON businesses.id = orders.business_id
      WHERE orders.id = ?
    `, [offer.order_id]).execute() as Array<{ market_id: number }>

    if (pickup?.market_id !== marketId)
      return
  }

  await closeOffer(offer, offer.expires_at <= unixSeconds() ? 'expired' : 'withdrawn')
  return offer.order_id
}

export async function expireDeliveryOffer(offerId: number): Promise<void> {
  await db.transaction(async () => {
    const offer = await db.selectFrom('delivery_offers')
      .where('id', '=', offerId)
      .where('status', '=', 'pending')
      .where('expires_at', '<=', unixSeconds())
      .selectAll()
      .executeTakeFirst() as DeliveryOfferRow | undefined

    if (offer) {
      await closeOffer(offer, 'expired')
      await offerReadyDeliveries(offer.order_id)
    }
  }, sqliteWriteOptions())
}

export async function respondToDeliveryOffer(offerId: number, courierId: number, accept: boolean): Promise<DispatchResult | null> {
  return await db.transaction(async () => {
    const offer = await db.selectFrom('delivery_offers')
      .where('id', '=', offerId)
      .where('courier_id', '=', courierId)
      .selectAll()
      .executeTakeFirst() as DeliveryOfferRow | undefined

    if (!offer)
      return null

    const unavailable = { ok: false, reason: 'This delivery offer is no longer available.' }

    if (offer.status === 'accepted' && accept) {
      const released = await db.selectFrom('delivery_assignment_releases').where('delivery_offer_id', '=', offer.id).select('id').executeTakeFirst()
      return released ? unavailable : { ok: true }
    }

    if (offer.status === 'declined' && !accept)
      return { ok: true }

    if (offer.status !== 'pending')
      return unavailable

    if (offer.expires_at <= unixSeconds()) {
      await closeOffer(offer, 'expired')
      await offerReadyDeliveries(offer.order_id)
      return unavailable
    }

    if (!accept) {
      await closeOffer(offer, 'declined')
      await offerReadyDeliveries(offer.order_id)
      return { ok: true }
    }

    const order = await db.selectFrom('orders')
      .where('id', '=', offer.order_id)
      .where('order_type', '=', 'DELIVERY')
      .where('status', 'in', ['PROCESSING', 'SHIPPED'])
      .selectAll()
      .executeTakeFirst()
    const savedBusiness = order
      ? await db.selectFrom('businesses').where('id', '=', Number(order.business_id)).selectAll().executeTakeFirst()
      : undefined
    const business = Number(order?.merchant_delivery ?? savedBusiness?.self_delivery) === 1 ? undefined : savedBusiness
    const couriers = business && await db.unsafe(`
      SELECT couriers.*
      FROM couriers
      JOIN courier_markets ON courier_markets.courier_id = couriers.id
      JOIN markets ON markets.id = courier_markets.market_id AND markets.is_active = 1
      WHERE couriers.id = ? AND courier_markets.market_id = ?
        AND couriers.status IN ('active', 'on_delivery') AND couriers.user_id IS NOT NULL
    `, [courierId, order?.market_id ?? business.market_id]).execute() as Array<Record<string, unknown>> | undefined
    const courier = couriers?.[0]
    const [available] = order?.status === 'PROCESSING'
      ? await db.unsafe(`
          SELECT id FROM orders WHERE id = ? AND ? IS NULL
            AND NOT EXISTS (SELECT 1 FROM delivery_stops WHERE order_id = orders.id)
        `, [offer.order_id, offer.delivery_retry_id]).execute()
      : await db.unsafe(`
          WITH dispatchable AS (${dispatchableOrders})
          SELECT order_id FROM dispatchable WHERE order_id = ? AND retry_id IS ?
        `, [offer.order_id, offer.delivery_retry_id]).execute()

    if (!order || !business || !courier || !available) {
      await closeOffer(offer, 'withdrawn')
      await offerReadyDeliveries(offer.order_id)
      return unavailable
    }

    const route = courier.status === 'on_delivery' && offer.delivery_retry_id === null
      ? await appendStopsToActiveRoute(courierId, order, business, offer)
      : null
    if (courier.status === 'on_delivery' && !route) {
      await closeOffer(offer, 'withdrawn')
      await offerReadyDeliveries(offer.order_id)
      return unavailable
    }
    const result = route
      ? { ok: true, routeId: route.routeId, courierId, courierName: String(courier.name) }
      : await createRoute(order, business, courier)
    if (offer.delivery_retry_id !== null) {
      await db.updateTable('delivery_retries')
        .set({ delivery_route_id: result.routeId, updated_at: new Date().toISOString() })
        .where('id', '=', offer.delivery_retry_id)
        .execute()
    }
    if (Number(offer.peak_incentive_cents ?? 0) > 0) {
      await db.insertInto('ledger_entries').values({
        uuid: crypto.randomUUID(),
        order_id: offer.order_id,
        party_type: 'courier',
        party_id: courierId,
        kind: 'delivery_fee',
        amount_cents: Number(offer.peak_incentive_cents),
        currency: String(order.currency ?? 'usd'),
        description: 'Peak demand courier bonus',
        external_reference: `peak-incentive:offer:${offer.id}`,
      } as never).executeTakeFirst()
    }
    await closeOffer(offer, 'accepted')
    await offerReadyDeliveries()
    return { ...result, orderId: offer.order_id }
  }, sqliteWriteOptions())
}

export type DispatchProgress = 'failed' | 'exhausted' | 'assigned' | 'offered' | 'waiting' | 'uncovered'

export async function dispatchProgressFor(businessId: number): Promise<Array<{ id: number, progress: DispatchProgress }>> {
  return await db.unsafe(`
    SELECT orders.id,
      CASE
        WHEN failed.id IS NOT NULL AND retry.id IS NULL THEN 'failed'
        WHEN EXISTS (
          SELECT 1 FROM delivery_stops AS open
          WHERE open.order_id = orders.id AND open.status IN ('pending', 'en_route', 'arrived')
        ) THEN 'assigned'
        WHEN EXISTS (
          SELECT 1 FROM delivery_offers
          JOIN courier_markets ON courier_markets.courier_id = delivery_offers.courier_id
            AND courier_markets.market_id = markets.id
          JOIN couriers ON couriers.id = courier_markets.courier_id
          WHERE delivery_offers.order_id = orders.id AND delivery_offers.status = 'pending'
            AND delivery_offers.delivery_retry_id IS retry.id
            AND delivery_offers.expires_at > ? AND couriers.status = 'active'
            AND couriers.user_id IS NOT NULL AND markets.is_active = 1
        ) THEN 'offered'
        WHEN retry.id IS NOT NULL AND ${retryRoundExhausted} THEN 'exhausted'
        WHEN EXISTS (
          SELECT 1 FROM courier_markets
          JOIN couriers ON couriers.id = courier_markets.courier_id
          WHERE courier_markets.market_id = markets.id AND markets.is_active = 1
            AND couriers.user_id IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM delivery_offers
              WHERE delivery_offers.order_id = orders.id AND delivery_offers.courier_id = couriers.id
                AND delivery_offers.delivery_retry_id IS retry.id
            )
        ) THEN 'waiting'
        ELSE 'uncovered'
      END AS progress
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
    LEFT JOIN delivery_stops AS failed ON failed.order_id = orders.id AND ${currentInterruptedStop}
    LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND ${currentRetry}
    WHERE businesses.id = ? AND ${marketplaceDeliveryOrder}
      AND orders.order_type = 'DELIVERY' AND orders.status IN ('SHIPPED', 'OUT_FOR_DELIVERY')
  `, [unixSeconds(), businessId]).execute() as Array<{ id: number, progress: DispatchProgress }>
}

async function createRoute(
  order: Record<string, unknown>,
  business: Record<string, unknown>,
  courier: Record<string, unknown>,
): Promise<DispatchResult & { routeId: number }> {
  const orderId = Number(order.id)
  const routeUuid = crypto.randomUUID()

  await db.insertInto('delivery_routes').values({
    uuid: routeUuid,
    courier_id: Number(courier.id),
    courier: String(courier.name),
    vehicle: String(courier.vehicle_number ?? ''),
    vehicle_type: isCourierVehicleType(courier.vehicle_type) ? courier.vehicle_type : null,
    stops: 2,
    delivery_time: 0,
    total_distance: 0,
    last_active: 0,
    status: 'planned',
  } as never).executeTakeFirst()

  const route = await db.selectFrom('delivery_routes')
    .where('uuid', '=', routeUuid)
    .select(['id'])
    .executeTakeFirst() as { id: number }

  const routeId = Number(route.id)

  // Pickup first. The sequence is what the tracking pipeline reads to decide
  // which stop is being served, so getting it backwards would have the courier
  // delivering before collecting.
  await createStop({
    routeId,
    orderId,
    sequence: 1,
    type: 'pickup',
    address: `${business.name}, ${business.address}`,
    latitude: Number(business.latitude),
    longitude: Number(business.longitude),
    recipientName: String(business.name),
  })

  await createStop({
    routeId,
    orderId,
    sequence: 2,
    type: 'dropoff',
    address: String(order.delivery_address ?? ''),
    // The buyer's own pin when they placed one: it is where the door is. The
    // verified address stays on the order, where the fee was worked out.
    latitude: coordinate(order.dropoff_pin_latitude ?? order.delivery_latitude),
    longitude: coordinate(order.dropoff_pin_longitude ?? order.delivery_longitude),
    recipientName: 'Customer',
    // What the buyer said about the door travels with the stop, so the courier
    // reads it where they read the address and not on a second screen.
    recipientPhone: String(order.contact_phone ?? ''),
    notes: String(order.delivery_instructions ?? ''),
  })

  await db.updateTable('couriers')
    .set({ status: 'on_delivery' } as never)
    .where('id', '=', Number(courier.id))
    .execute()

  // Attribute provisional delivery earnings to the current attempt.
  // Settlement still requires this courier to complete the drop-off.
  await db.updateTable('ledger_entries')
    .set({ party_id: Number(courier.id) } as never)
    .where('order_id', '=', orderId)
    .where('party_type', '=', 'courier')
    .where('kind', 'in', ['delivery_fee', 'tip'])
    .execute()

  return { ok: true, routeId, courierId: Number(courier.id), courierName: String(courier.name) }
}

function nearestCourier<T extends { latitude?: unknown, longitude?: unknown }>(
  pickup: { latitude?: unknown, longitude?: unknown },
  couriers: T[],
): T | undefined {
  if (pickup.latitude == null || pickup.longitude == null)
    return couriers[0]

  const origin = { latitude: Number(pickup.latitude), longitude: Number(pickup.longitude) }

  return couriers
    .filter(courier => courier.latitude != null && courier.longitude != null)
    .map(courier => ({
      courier,
      distance: distanceInMeters(origin, { latitude: Number(courier.latitude), longitude: Number(courier.longitude) }),
    }))
    .sort((a, b) => a.distance - b.distance)[0]?.courier ?? couriers[0]
}

function coordinate(value: unknown): number | null {
  return value == null ? null : Number(value)
}

async function createStop(input: {
  routeId: number
  orderId: number
  sequence: number
  type: 'pickup' | 'dropoff'
  address: string
  latitude: number | null
  longitude: number | null
  recipientName: string
  recipientPhone?: string
  notes?: string
}): Promise<void> {
  await db.insertInto('delivery_stops').values({
    uuid: crypto.randomUUID(),
    delivery_route_id: input.routeId,
    order_id: input.orderId,
    sequence: input.sequence,
    status: 'pending',
    type: input.type,
    address: input.address,
    latitude: input.latitude,
    longitude: input.longitude,
    recipient_name: input.recipientName,
    recipient_phone: input.recipientPhone ?? '',
    notes: input.notes ?? '',
  } as never).executeTakeFirst()
}
