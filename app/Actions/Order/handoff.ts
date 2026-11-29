import { db } from '@stacksjs/database'
import { unreadMessages } from './messages'
import type { OrderPhotos } from './photos'
import { AFTER_DELIVERY_MS, NO_PHOTOS, photosForBuyer } from './photos'

/**
 * The hand-over, as the tracking page tells it.
 *
 * Who is bringing the order, how to reach them, what was photographed, and
 * when it arrived. Most of it is for the buyer alone: a tracking link gets
 * forwarded, and whoever opens it should learn that a courier called Rosa is
 * on a grey bike, not Rosa's phone number or a picture of somebody's porch.
 * `publicHandoff` is what such a stranger is given.
 */

export interface HandoffCourier {
  name: string
  /** The plate, as the buyer would read it at the kerb. */
  plate: string
  /** What they ride or drive, in their own words: "Toyota bZ". */
  vehicle: string
  vehicleType: string
  /** Share of thumbs up, 0 to 100, or null until enough people have said. */
  likedPercent: number | null
  topRated: boolean
  /** A number the buyer may call. Empty for anybody else, and once the delivery is well over. */
  phone: string
}

export interface OrderHandoff {
  /** Whether whoever is asking is the one who placed the order. Everything private hangs on this. */
  mine: boolean
  courier: HandoffCourier | null
  /** Whether the buyer and the courier can write to each other right now. */
  messaging: boolean
  unread: number
  deliveredAt: string | null
  rated: boolean
  photos: OrderPhotos
}

/** How many ratings a courier needs before a percentage means anything. */
export const RATINGS_TO_SHOW = 5
export const TOP_RATED_PERCENT = 95
export const TOP_RATED_RATINGS = 20

/** A courier's standing with the people they delivered to, from the thumbs those people gave. */
export async function courierStanding(courierId: number): Promise<{ likedPercent: number | null, topRated: boolean }> {
  const [row] = await db.unsafe(`
    SELECT COUNT(*) AS total, SUM(CASE WHEN thumbs = 'up' THEN 1 ELSE 0 END) AS liked
    FROM courier_ratings WHERE courier_id = ?
  `, [courierId]).execute() as Array<{ total: number, liked: number | null }>
  const total = Number(row?.total ?? 0)
  const percent = total > 0 ? Math.round((Number(row?.liked ?? 0) * 100) / total) : 0

  return {
    likedPercent: total >= RATINGS_TO_SHOW ? percent : null,
    topRated: total >= TOP_RATED_RATINGS && percent >= TOP_RATED_PERCENT,
  }
}

function instant(value: unknown): number | null {
  if (value == null || value === '')
    return null
  const text = String(value)
  const parsed = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Mark the moment an order reached its buyer.
 *
 * Called after anything that may have moved it to DELIVERED, and safe to call
 * when nothing did: it writes once, the first time the status says so.
 */
export async function stampDelivered(orderId: number | null | undefined, at = new Date()): Promise<void> {
  if (!orderId)
    return

  await db.updateTable('orders').set({ delivered_at: at.toISOString() } as never)
    .where('id', '=', Number(orderId)).where('status', '=', 'DELIVERED').where('delivered_at', 'is', null).execute()
}

/** The courier bringing an order, or the one who brought it. */
async function courierOf(orderId: number): Promise<{ id: number, row: Record<string, unknown>, carrying: boolean } | null> {
  const [found] = await db.unsafe(`
    SELECT courier.*, stop.status AS stop_status, route.status AS route_status
    FROM delivery_stops AS stop
    JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
    JOIN couriers AS courier ON courier.id = route.courier_id
    WHERE stop.order_id = ? AND stop.type = 'dropoff' AND stop.status IN ('pending', 'en_route', 'arrived', 'completed')
    ORDER BY route.id DESC
    LIMIT 1
  `, [orderId]).execute() as Array<Record<string, unknown>>
  if (!found)
    return null

  return {
    id: Number(found.id),
    row: found,
    carrying: ['planned', 'active'].includes(String(found.route_status)) && found.stop_status !== 'completed',
  }
}

export async function orderHandoff(order: Record<string, unknown>, now = new Date()): Promise<OrderHandoff> {
  const orderId = Number(order.id)
  const delivered = order.status === 'DELIVERED'
  const closed = order.status === 'CANCELLED' || order.status === 'REFUNDED'
  const deliveredAt = instant(order.delivered_at)
  const found = order.order_type === 'DELIVERY' && !closed ? await courierOf(orderId) : null
  const carrying = Boolean(found?.carrying) && !delivered
  // Reachable while they are on the way, and for a while after: "I can't find
  // it" is said in the first minutes, not the next day.
  const reachable = carrying || (delivered && deliveredAt !== null && now.valueOf() - deliveredAt < AFTER_DELIVERY_MS)

  return {
    mine: true,
    courier: found && (carrying || delivered)
      ? {
          name: String(found.row.name ?? ''),
          plate: String(found.row.vehicle_number ?? ''),
          vehicle: String(found.row.vehicle_model ?? ''),
          vehicleType: String(found.row.vehicle_type ?? ''),
          ...await courierStanding(found.id),
          phone: reachable ? String(found.row.phone ?? '') : '',
        }
      : null,
    messaging: carrying,
    unread: carrying ? await unreadMessages(orderId, 'buyer') : 0,
    deliveredAt: deliveredAt === null ? null : new Date(deliveredAt).toISOString(),
    rated: order.rated_at != null && order.rated_at !== '',
    photos: await photosForBuyer(order as never),
  }
}

/** The same hand-over with everything that is the buyer's alone taken out. */
export function publicHandoff(handoff: OrderHandoff): OrderHandoff {
  return {
    ...handoff,
    mine: false,
    courier: handoff.courier ? { ...handoff.courier, phone: '' } : null,
    messaging: false,
    unread: 0,
    photos: NO_PHOTOS,
  }
}
