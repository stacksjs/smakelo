import type { CourierThumbs } from './rating-tags'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { marketTimezone } from '../Business/business-hours'
import { dishIcon, visualFor } from '../Business/identity'
import { dishPhotoFor } from '../Business/imagery'
import { t } from '../Locale/translate'
import { customerIdsForBuyer } from '../Visitor/identity'
import { allowedTags, COURIER_TAGS, courierTagsFor, STORE_TAGS, storedTags, storeTagsFor } from './rating-tags'
import { saveOrderReview } from './write'

/**
 * Rating an order, once it is in the buyer's hands.
 *
 * One page asks about everything the order was: the person who carried it,
 * the place that cooked it, and each dish. The answers go to three different
 * places, because they are about three different things - a late courier is
 * not the kitchen's fault and a cold burrito is not the courier's - but the
 * buyer answers once, and it is saved once, in one transaction.
 *
 * Only the buyer can rate. The tracking code says which order; the browser or
 * account that placed it says who. A forwarded tracking link lets somebody
 * watch a delivery, and that is all it lets them do.
 *
 * The restaurant's part is a review, written through the same code and the
 * same rules as a review typed on the place page (`saveOrderReview`).
 */

export interface Buyer {
  visitorToken: unknown
  userId: number | null
}

export interface RatedItem {
  id: number
  name: string
  quantity: number
  photo: string
  photoBlur: string
  iconClass: string
  /** 1 for a thumb up, -1 for a thumb down, 0 when nothing was said. */
  rating: number
}

export interface GivenRating {
  at: string | null
  stars: number
  storeTags: string[]
  body: string
  courier: { thumbs: CourierThumbs, tags: string[] } | null
}

export interface OrderRating {
  status: string
  orderType: string
  currency: string
  timeZone: string
  /** When it reached the buyer, as an ISO instant. */
  deliveredAt: string | null
  business: { name: string, slug: string, hue: number, hueEnd: number, iconClass: string }
  /** Who carried it. Null for a pickup, a table, or a restaurant that delivers itself. */
  courier: { name: string } | null
  items: RatedItem[]
  tipCents: number
  totalCents: number
  /** What the order came to before any promo code, which is what a tip is measured against. */
  beforeDiscountsCents: number
  /** The lists to choose from, so the page and the server offer the same words. */
  tags: { courier: typeof COURIER_TAGS, store: typeof STORE_TAGS }
  /** What was said, once it has been. Null until then. */
  rated: GivenRating | null
}

type Refusal = { ok: false, status: 403 | 404 | 409 | 422, reason: string }

interface OwnedOrder {
  order: Record<string, unknown>
  business: Record<string, unknown>
  customerId: number
  customerIds: number[]
}

/** The path a buyer rates an order at. */
export function ratePathFor(token: string): string {
  return `/rate?code=${encodeURIComponent(token)}`
}

/**
 * Whether an order is one that can be rated at all.
 *
 * It has to have happened, at a place that takes orders through Tipami. A
 * farm box is a subscription with its own page, and is not rated per delivery.
 */
export function orderIsRateable(order: { status?: unknown }, business: { is_partner?: unknown } | undefined, csaBox: unknown): boolean {
  return !csaBox && order.status === 'DELIVERED' && Number(business?.is_partner) === 1
}

/**
 * The newest order this buyer has had from a place and not rated yet.
 *
 * The place page asks, so that somebody who came to write a review is sent to
 * rate the order they actually had: the same review, with the courier and the
 * dishes beside it and the order as its proof.
 */
export async function pendingRatePath(businessId: number, buyer: Buyer): Promise<string | null> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return null

  const rows = await db.selectFrom('orders')
    .where('business_id', '=', businessId)
    .where('customer_id', 'in', customerIds)
    .where('status', '=', 'DELIVERED')
    .where('rated_at', 'is', null)
    .orderBy('id', 'desc')
    .select(['id', 'tracking_token'])
    .limit(5)
    .execute() as Array<{ id: number, tracking_token: string | null }>

  for (const row of rows) {
    if (!row.tracking_token)
      continue
    // A farm box is not rated per delivery.
    const box = await db.selectFrom('csa_boxes').where('order_id', '=', Number(row.id)).select(['id']).executeTakeFirst()
    if (!box)
      return ratePathFor(String(row.tracking_token))
  }

  return null
}

/** SQLite's CURRENT_TIMESTAMP is UTC without saying so. */
function instant(value: unknown): string | null {
  if (value == null || value === '')
    return null
  const text = String(value)
  const parsed = Date.parse(/z|[+-]\d\d:?\d\d$/i.test(text) ? text : `${text.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

async function ownedOrder(token: string, buyer: Buyer): Promise<{ ok: true, owned: OwnedOrder } | Refusal> {
  const order = token
    ? await db.selectFrom('orders').where('tracking_token', '=', token).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
    : undefined
  if (!order)
    return { ok: false, status: 404, reason: t('rating.not_found') }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (order.customer_id == null || !customerIds.includes(Number(order.customer_id)))
    return { ok: false, status: 403, reason: t('rating.not_yours') }

  const [business] = await db.unsafe(`
    SELECT businesses.id, businesses.name, businesses.slug, businesses.type,
      businesses.cuisine, businesses.is_partner, markets.timezone
    FROM orders
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
    WHERE orders.id = ?
  `, [Number(order.id)]).execute() as Array<Record<string, unknown>>
  const csaBox = await db.selectFrom('csa_boxes').where('order_id', '=', Number(order.id)).select(['id']).executeTakeFirst()

  if (!business || !orderIsRateable(order, business, csaBox))
    return { ok: false, status: 409, reason: t('rating.not_ready') }

  return { ok: true, owned: { order, business, customerId: Number(order.customer_id), customerIds } }
}

/**
 * Who carried the order: the courier on the drop-off that was completed, or
 * failing that the last courier assigned to one.
 */
async function courierOf(orderId: number): Promise<{ id: number, name: string } | null> {
  const rows = await db.unsafe(`
    SELECT courier.id, courier.name
    FROM delivery_stops AS stop
    JOIN delivery_routes AS delivery ON delivery.id = stop.delivery_route_id
    JOIN couriers AS courier ON courier.id = delivery.courier_id
    WHERE stop.order_id = ? AND stop.type = 'dropoff'
    ORDER BY (stop.status = 'completed') DESC, stop.id DESC
    LIMIT 1
  `, [orderId]).execute() as Array<{ id: number, name: string }>

  return rows[0] ? { id: Number(rows[0].id), name: String(rows[0].name) } : null
}

async function itemsOf(orderId: number, business: Record<string, unknown>): Promise<RatedItem[]> {
  const rows = await db.selectFrom('order_items')
    .leftJoin('products', 'products.id', '=', 'order_items.product_id')
    .where('order_items.order_id', '=', orderId)
    .orderBy('order_items.id')
    .select(['order_items.id', 'order_items.quantity', 'order_items.rating', 'order_items.product_name', 'products.name as catalog_name', 'products.description'])
    .execute() as Array<Record<string, unknown>>

  const visual = visualFor({ name: business.name, slug: business.slug, type: business.type, cuisine: business.cuisine })
  const cuisine = String(business.cuisine ?? '')

  return rows.map((row) => {
    const name = String(row.product_name ?? row.catalog_name ?? '')
    // The same photograph and the same glyph the menu row had, so a dish
    // looks here like the thing that was ordered.
    const image = dishPhotoFor(name, cuisine)

    return {
      id: Number(row.id),
      name,
      quantity: Number(row.quantity ?? 1),
      photo: image.photo,
      photoBlur: image.photoBlur,
      iconClass: `i-hugeicons-${dishIcon(name, row.description, visual.icon)}`,
      rating: Number(row.rating ?? 0),
    }
  })
}

async function givenRating(order: Record<string, unknown>): Promise<GivenRating | null> {
  if (!order.rated_at)
    return null

  const review = await db.selectFrom('business_reviews').where('order_id', '=', Number(order.id))
    .select(['rating', 'body', 'tags']).executeTakeFirst() as Record<string, unknown> | undefined
  const courier = await db.selectFrom('courier_ratings').where('order_id', '=', Number(order.id))
    .select(['thumbs', 'tags']).executeTakeFirst() as Record<string, unknown> | undefined

  return {
    at: instant(order.rated_at),
    stars: Number(review?.rating ?? 0),
    storeTags: storedTags(review?.tags),
    body: String(review?.body ?? ''),
    courier: courier ? { thumbs: courier.thumbs === 'down' ? 'down' : 'up', tags: storedTags(courier.tags) } : null,
  }
}

/** What the rating page needs to ask its questions, or to show the answers already given. */
export async function orderRating(token: string, buyer: Buyer): Promise<{ ok: true, data: OrderRating } | Refusal> {
  const found = await ownedOrder(token, buyer)
  if (!found.ok)
    return found

  const { order, business } = found.owned
  const visual = visualFor({ name: business.name, slug: business.slug, type: business.type, cuisine: business.cuisine })
  const courier = order.order_type === 'DELIVERY' ? await courierOf(Number(order.id)) : null

  return {
    ok: true,
    data: {
      status: String(order.status),
      orderType: String(order.order_type ?? ''),
      currency: String(order.currency ?? 'usd'),
      timeZone: marketTimezone(business.timezone),
      // Orders delivered before this was recorded fall back to when the row last changed.
      deliveredAt: instant(order.delivered_at) ?? instant(order.updated_at) ?? instant(order.created_at),
      business: { name: String(business.name), slug: String(business.slug), hue: visual.hue, hueEnd: visual.hueEnd, iconClass: `i-hugeicons-${visual.icon}` },
      courier: courier ? { name: courier.name } : null,
      items: await itemsOf(Number(order.id), business),
      tipCents: Number(order.tip_amount ?? 0) + Number(order.store_tip_cents ?? 0),
      totalCents: Number(order.total_amount ?? 0),
      beforeDiscountsCents: Number(order.total_amount ?? 0) + Number(order.discount_amount ?? 0),
      tags: { courier: COURIER_TAGS, store: STORE_TAGS },
      rated: await givenRating(order),
    },
  }
}

/**
 * Save a rating. Once.
 *
 * Everything is checked before anything is written, and then written together:
 * the claim on the order (the statement that sets `rated_at` only succeeds for
 * the first request, so two taps cannot both rate), the review, the courier's
 * thumb, and the dishes. A refusal at any point leaves nothing behind.
 */
export async function rateOrder(token: string, buyer: Buyer, body: any): Promise<{ ok: true, data: OrderRating } | Refusal> {
  const found = await ownedOrder(token, buyer)
  if (!found.ok)
    return found

  const { order, business, customerId, customerIds } = found.owned
  if (order.rated_at)
    return { ok: false, status: 409, reason: t('rating.already') }

  const stars = Math.round(Number(body?.stars))
  if (!Number.isFinite(stars) || stars < 1 || stars > 5)
    return { ok: false, status: 422, reason: t('rating.stars_required') }

  const text = typeof body?.body === 'string' ? body.body.trim().slice(0, 4000) : ''
  const storeTags = allowedTags(body?.storeTags, storeTagsFor(stars))

  const thumbs: CourierThumbs | null = body?.courier?.thumbs === 'up' || body?.courier?.thumbs === 'down' ? body.courier.thumbs : null
  const courierTags = allowedTags(body?.courier?.tags, courierTagsFor(thumbs))

  const orderId = Number(order.id)
  // A thumb is about a person: with nobody who carried it, there is nobody to rate.
  const courier = thumbs && order.order_type === 'DELIVERY' ? await courierOf(orderId) : null

  const thumbsByItem = new Map<number, number>()
  for (const item of Array.isArray(body?.items) ? body.items.slice(0, 200) : []) {
    const id = Number(item?.id)
    const rating = Number(item?.rating)
    if (Number.isSafeInteger(id) && (rating === 1 || rating === -1))
      thumbsByItem.set(id, rating)
  }

  const refused = await db.transaction(async (): Promise<Refusal | null> => {
    const claimed = await db.unsafe(
      'UPDATE orders SET rated_at = CURRENT_TIMESTAMP WHERE id = ? AND rated_at IS NULL RETURNING id',
      [orderId],
    ).execute() as unknown[]
    if (claimed.length === 0)
      return { ok: false, status: 409, reason: t('rating.already') }

    const review = await saveOrderReview({ orderId, businessId: Number(business.id), customerId, customerIds, rating: stars, body: text, tags: storeTags })
    if (!review.ok) {
      // Thrown, so the claim on the order above is rolled back with it.
      throw new RatingRefused(review.reason ?? t('rating.failed'))
    }

    if (courier && thumbs) {
      await db.insertInto('courier_ratings').values({
        uuid: crypto.randomUUID(),
        order_id: orderId,
        courier_id: courier.id,
        thumbs,
        tags: JSON.stringify(courierTags),
      } as never).executeTakeFirst()
    }

    // Only this order's own lines: an id from another order changes nothing.
    for (const [id, rating] of thumbsByItem) {
      await db.updateTable('order_items').set({ rating } as never)
        .where('id', '=', id).where('order_id', '=', orderId).execute()
    }

    return null
  }, sqliteWriteOptions()).catch((error: unknown) => {
    if (error instanceof RatingRefused)
      return { ok: false, status: 422, reason: error.message } satisfies Refusal
    throw error
  })

  if (refused)
    return refused

  return orderRating(token, buyer)
}

/** Inline 1-to-5 star quick rating submitted straight from the Orders history screen. */
export async function quickRateOrder(
  orderId: number,
  buyer: Buyer,
  stars: number,
): Promise<{ ok: true, orderId: number, stars: number } | Refusal> {
  if (!Number.isSafeInteger(orderId) || orderId < 1)
    return { ok: false, status: 422, reason: 'Invalid order.' }

  const row = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .select(['tracking_token'])
    .executeTakeFirst() as { tracking_token?: string | null } | undefined
  if (!row?.tracking_token)
    return { ok: false, status: 404, reason: 'Order not found.' }

  const result = await rateOrder(String(row.tracking_token), buyer, { stars })
  if (!result.ok)
    return result
  return { ok: true, orderId, stars: Math.round(Number(stars)) }
}

/** A refusal raised inside the transaction, so everything written before it is undone. */
class RatingRefused extends Error {}
