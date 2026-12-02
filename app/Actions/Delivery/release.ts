import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { offerReadyDeliveries } from './dispatch'
import { marketplaceDeliveryOrder } from './issues'

const recoverable = `
  SELECT route.id AS routeId, orders.id AS orderId, courier.id AS courierId, courier.name AS courierName,
    pickup.id AS pickupId, businesses.name AS businessName, markets.id AS marketId,
    strftime('%Y-%m-%dT%H:%M:%fZ', route.created_at) AS assignedAt
  FROM delivery_routes AS route
  JOIN delivery_stops AS pickup ON pickup.delivery_route_id = route.id AND pickup.type = 'pickup' AND pickup.status = 'pending'
  JOIN delivery_stops AS dropoff ON dropoff.delivery_route_id = route.id AND dropoff.order_id = pickup.order_id
    AND dropoff.type = 'dropoff' AND dropoff.status = 'pending'
  JOIN orders ON orders.id = pickup.order_id
  JOIN businesses ON businesses.id = orders.business_id
  JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
  JOIN couriers AS courier ON courier.id = route.courier_id
  WHERE route.status = 'planned' AND route.started_at IS NULL AND route.completed_at IS NULL
    AND orders.status = 'SHIPPED' AND orders.order_type = 'DELIVERY' AND ${marketplaceDeliveryOrder}
    AND NOT EXISTS (SELECT 1 FROM delivery_stops AS other WHERE other.delivery_route_id = route.id AND other.id NOT IN (pickup.id, dropoff.id))
    AND NOT EXISTS (SELECT 1 FROM delivery_stops AS later WHERE later.order_id = orders.id AND later.delivery_route_id > route.id)
    AND NOT EXISTS (SELECT 1 FROM delivery_stops AS other WHERE other.order_id = orders.id
      AND other.delivery_route_id IS NOT route.id AND other.status IN ('pending', 'en_route', 'arrived'))
`

type Assignment = {
  routeId: number
  orderId: number
  courierId: number
  courierName: string
  pickupId: number
  businessName: string
  marketId: number
  assignedAt: string
}

export async function unstartedAssignments(): Promise<Array<Omit<Assignment, 'pickupId' | 'courierId'>>> {
  const rows = await db.unsafe(`${recoverable} ORDER BY route.created_at, route.id`).execute() as Assignment[]
  return rows.map(({ routeId, orderId, courierName, businessName, marketId, assignedAt }) => ({ routeId, orderId, courierName, businessName, marketId, assignedAt }))
}

type ReleaseResult = { ok: true, orderId: number } | { ok: false, reason: 'reason' | 'unavailable' }

export async function releaseAssignment(routeId: number, userId: number, input: unknown): Promise<ReleaseResult> {
  const reason = typeof input === 'string' ? input.trim() : ''
  if (!reason || reason.length > 240)
    return { ok: false, reason: 'reason' }

  return await db.transaction(async () => {
    const [prior] = await db.unsafe(`
      SELECT release.reason, stop.order_id AS orderId
      FROM delivery_assignment_releases AS release
      JOIN delivery_stops AS stop ON stop.id = release.delivery_stop_id
      WHERE release.delivery_route_id = ?
    `, [routeId]).execute() as Array<{ reason: string, orderId: number }>
    if (prior)
      return prior.reason === reason ? { ok: true, orderId: prior.orderId } : { ok: false, reason: 'unavailable' }

    const [current] = await db.unsafe(`${recoverable} AND route.id = ?`, [routeId]).execute() as Assignment[]
    if (!current)
      return { ok: false, reason: 'unavailable' }

    const [offer] = await db.unsafe(`
      SELECT offer.id FROM delivery_offers AS offer
      LEFT JOIN delivery_retries AS retry ON retry.id = offer.delivery_retry_id
      WHERE offer.order_id = ? AND offer.courier_id = ? AND offer.status = 'accepted'
        AND (retry.delivery_route_id = ? OR (offer.delivery_retry_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM delivery_retries WHERE delivery_route_id = ?
        )))
      ORDER BY offer.id DESC LIMIT 1
    `, [current.orderId, current.courierId, routeId, routeId]).execute() as Array<{ id: number }>

    await db.insertInto('delivery_assignment_releases').values({
      delivery_route_id: routeId, delivery_stop_id: current.pickupId, delivery_offer_id: offer?.id ?? null, user_id: userId, reason,
    }).execute()
    const now = new Date().toISOString()
    await db.updateTable('delivery_stops').set({ status: 'skipped', updated_at: now }).where('delivery_route_id', '=', routeId).execute()
    await db.updateTable('delivery_routes').set({ status: 'cancelled', completed_at: now, updated_at: now }).where('id', '=', routeId).execute()
    await db.updateTable('ledger_entries').set({ party_id: 0 }).where('order_id', '=', current.orderId)
      .where('party_type', '=', 'courier').where('kind', 'in', ['delivery_fee', 'tip']).execute()

    const remainingRoute = await db.selectFrom('delivery_routes').where('courier_id', '=', current.courierId)
      .where('status', 'in', ['planned', 'active']).select('id').executeTakeFirst()
    if (!remainingRoute) {
      await db.updateTable('couriers').set({ status: 'active' }).where('id', '=', current.courierId)
        .where('status', '=', 'on_delivery').execute()
    }

    await db.insertInto('delivery_retries').values({
      delivery_stop_id: current.pickupId, user_id: userId, confirmation: 'pickup_ready', round: 1,
    }).execute()
    await offerReadyDeliveries(current.orderId)
    return { ok: true, orderId: current.orderId }
  }, sqliteWriteOptions())
}
