import { isKitchenPaused } from '@stacksjs/commerce/kitchen-status'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { hidesAddress } from '../Business/privacy'
import { t } from '../Locale/translate'
import { KITCHEN_ACTIVE_STATUSES } from '../Order/merchant-delivery'
import { merchantHourDay, merchantHourRows } from './hours'
import { optionPricesFit } from './menu-options'

/**
 * What a business can change about itself.
 *
 * The two edits that matter during service are the two here: take a dish off
 * because it ran out, and change today's hours. Everything else a merchant
 * portal usually offers can wait until after the rush; these cannot, and a
 * portal that makes them slow gets replaced by a phone call to the platform.
 *
 * Merchant routes check the signed-in user's team before calling these actions.
 */

export interface ManageItem {
  id: number
  name: string
  description: string
  priceCents: number
  isAvailable: boolean
  archived: boolean
  section: string
}

export interface ManageView {
  business: {
    id: number
    slug: string
    name: string
    type: string
    city: string
    addressPrivate: boolean
    currency: string
    offersDelivery: boolean
    offersPickup: boolean
    offersDineIn: boolean
    selfDelivery: boolean
    prepTimeMinutes: number
    deliveryRadiusMeters: number
    ordersPaused: boolean
    ordersPausedUntil: string | null
  }
  items: ManageItem[]
  hours: ReturnType<typeof merchantHourDay>[]
  counts: { tables: number, unavailable: number, openOrders: number }
}

export async function manageView(businessSlug: string): Promise<ManageView | null> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', String(businessSlug))
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business || Number(business.is_partner) !== 1)
    return null

  const market = business.market_id
    ? await db.selectFrom('markets').where('id', '=', Number(business.market_id)).select(['currency']).executeTakeFirst() as { currency?: string } | undefined
    : undefined

  /*
   * Unavailable items are listed too, and listed in place rather than in a
   * separate "hidden" section. A dish that came off at noon has to be easy to
   * put back at six, and a merchant looking for it will look where it was.
   */
  const products = await db.selectFrom('products')
    .leftJoin('categories', 'categories.id', '=', 'products.category_id')
    .where('products.business_id', '=', Number(business.id))
    .orderBy('products.id', 'asc')
    .select(['products.id', 'products.name', 'products.description', 'products.price', 'products.is_available', 'products.archived_at', 'categories.name as section'])
    .execute() as Array<Record<string, unknown>>

  const items: ManageItem[] = products.map(product => ({
    id: Number(product.id),
    name: String(product.name),
    description: String(product.description ?? ''),
    priceCents: Number(product.price ?? 0),
    isAvailable: Number(product.is_available) === 1,
    archived: product.archived_at != null,
    section: String(product.section ?? ''),
  }))

  const hourRows = await merchantHourRows(Number(business.id))
  const hours = [1, 2, 3, 4, 5, 6, 0].map(day => merchantHourDay(day, hourRows))

  const tables = await db.selectFrom('tables')
    .where('business_id', '=', Number(business.id))
    .select(['id'])
    .execute() as Array<{ id: number }>

  const openOrders = await db.selectFrom('orders')
    .where('business_id', '=', Number(business.id))
    .where('status', 'in', ['PENDING', 'PROCESSING'])
    .select(['id'])
    .execute() as Array<{ id: number }>

  const until = business.orders_paused_until ? String(business.orders_paused_until) : null
  const paused = isKitchenPaused(until, new Date())
  const type = String(business.type ?? 'restaurant')

  return {
    business: {
      id: Number(business.id),
      slug: String(business.slug),
      name: String(business.name),
      type,
      city: String(business.city ?? ''),
      addressPrivate: hidesAddress(type),
      currency: String(market?.currency ?? 'usd'),
      offersDelivery: Number(business.offers_delivery) === 1,
      offersPickup: Number(business.offers_pickup) === 1,
      offersDineIn: Number(business.offers_dine_in) === 1,
      selfDelivery: Number(business.self_delivery) === 1,
      prepTimeMinutes: Math.max(0, Number(business.prep_time_minutes ?? (type === 'home_kitchen' ? 45 : 20))),
      deliveryRadiusMeters: Math.max(500, Number(business.delivery_radius_meters ?? (type === 'farm' ? 40_000 : type === 'home_kitchen' ? 3000 : 8000))),
      ordersPaused: paused,
      ordersPausedUntil: paused ? until : null,
    },
    items,
    hours,
    counts: {
      tables: tables.length,
      unavailable: items.filter(item => !item.archived && !item.isAvailable).length,
      openOrders: openOrders.length,
    },
  }
}

/**
 * Change one menu item.
 *
 * Availability is the one a kitchen reaches for mid-service, and it has teeth:
 * `placeOrder` refuses an unavailable item, so switching this off stops orders
 * rather than only hiding a card.
 */
export async function updateItem(
  businessSlug: string,
  itemId: number,
  changes: { priceCents?: number, description?: string, isAvailable?: boolean },
): Promise<{ ok: boolean, reason?: string }> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', String(businessSlug))
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (!business)
    return { ok: false, reason: 'No such business.' }

  const product = await db.selectFrom('products')
    .where('id', '=', Number(itemId))
    .select(['id', 'business_id'])
    .executeTakeFirst() as { id: number, business_id: number } | undefined

  if (!product || Number(product.business_id) !== Number(business.id))
    return { ok: false, reason: 'That item belongs to a different business.' }

  const update: Record<string, unknown> = {}
  let nextPrice: number | undefined

  if (changes.priceCents !== undefined) {
    const price = Math.round(Number(changes.priceCents))

    // A free dish is a mistake far more often than an offer, and a negative one
    // always is.
    if (!Number.isFinite(price) || price < 1 || price > 100_000)
      return { ok: false, reason: 'A price between 0.01 and 1000 please.' }

    update.price = price
    nextPrice = price
  }

  if (changes.description !== undefined)
    update.description = String(changes.description).slice(0, 500)

  if (changes.isAvailable !== undefined)
    update.is_available = changes.isAvailable ? 1 : 0

  if (Object.keys(update).length === 0)
    return { ok: false, reason: 'Nothing to change.' }

  return await db.transaction(async () => {
    if (nextPrice !== undefined && !await optionPricesFit(Number(itemId), nextPrice))
      return { ok: false, reason: t('menu_options.invalid_price') }

    const updated = await db.updateTable('products')
      .set(update as never)
      .where('id', '=', Number(itemId))
      .where('business_id', '=', Number(business.id))
      .where('archived_at', 'is', null)
      .returning('id').executeTakeFirst()

    return updated ? { ok: true } : { ok: false, reason: t('menu_item.restore_first') }
  }, sqliteWriteOptions())
}

/** Which ways this business will take an order. */
export async function updateFulfilment(
  businessSlug: string,
  modes: { delivery?: boolean, pickup?: boolean, dineIn?: boolean, selfDelivery?: boolean },
): Promise<{ ok: boolean, reason?: string, code?: 'delivery_method_busy' }> {
  return await db.transaction(async () => {
    const business = await db.selectFrom('businesses').where('slug', '=', businessSlug)
      .select(['id', 'offers_delivery', 'offers_pickup', 'offers_dine_in', 'self_delivery']).executeTakeFirst()
    if (!business)
      return { ok: false, reason: 'No such business.' }

    const next = {
      offers_delivery: (modes.delivery ?? Number(business.offers_delivery) === 1) ? 1 : 0,
      offers_pickup: (modes.pickup ?? Number(business.offers_pickup) === 1) ? 1 : 0,
      offers_dine_in: (modes.dineIn ?? Number(business.offers_dine_in) === 1) ? 1 : 0,
      self_delivery: (modes.selfDelivery ?? Number(business.self_delivery) === 1) ? 1 : 0,
    }
    if (next.offers_delivery + next.offers_pickup + next.offers_dine_in === 0)
      return { ok: false, reason: 'Keep at least one way to order. To stop taking orders, close the day in your hours.' }

    if (next.self_delivery !== Number(business.self_delivery ?? 0)) {
      const deliveryWithoutSavedMethod = await db.selectFrom('orders')
        .where('business_id', '=', Number(business.id))
        .where('order_type', '=', 'DELIVERY')
        .where('status', 'in', KITCHEN_ACTIVE_STATUSES)
        .where('merchant_delivery', 'is', null)
        .select('id').executeTakeFirst()
      if (deliveryWithoutSavedMethod)
        return { ok: false, reason: t('manage.delivery_method_busy'), code: 'delivery_method_busy' }
    }

    await db.updateTable('businesses').set(next).where('id', '=', Number(business.id)).execute()
    return { ok: true }
  }, sqliteWriteOptions())
}

/** Update lead time and local delivery radius for a home kitchen, farm, or shop. */
export async function updateKitchenProfile(
  businessSlug: string,
  changes: { prepTimeMinutes?: number, deliveryRadiusMeters?: number },
): Promise<{ ok: true, prepTimeMinutes: number, deliveryRadiusMeters: number } | { ok: false, reason: string }> {
  return await db.transaction(async () => {
    const business = await db.selectFrom('businesses')
      .where('slug', '=', String(businessSlug))
      .select(['id', 'prep_time_minutes', 'delivery_radius_meters'])
      .executeTakeFirst() as { id: number, prep_time_minutes?: number, delivery_radius_meters?: number } | undefined

    if (!business)
      return { ok: false, reason: 'No such business.' }

    const update: Record<string, unknown> = {}

    if (changes.prepTimeMinutes !== undefined) {
      const minutes = Math.round(Number(changes.prepTimeMinutes))
      if (!Number.isFinite(minutes) || minutes < 0 || minutes > 240)
        return { ok: false, reason: 'Prep time must be between 0 and 240 minutes.' }
      update.prep_time_minutes = minutes
    }

    if (changes.deliveryRadiusMeters !== undefined) {
      const meters = Math.round(Number(changes.deliveryRadiusMeters))
      if (!Number.isFinite(meters) || meters < 500 || meters > 100_000)
        return { ok: false, reason: 'Delivery radius must be between 500m and 100km.' }
      update.delivery_radius_meters = meters
    }

    if (Object.keys(update).length === 0)
      return { ok: false, reason: 'Nothing to update.' }

    update.updated_at = new Date().toISOString()

    await db.updateTable('businesses')
      .set(update as never)
      .where('id', '=', Number(business.id))
      .execute()

    return {
      ok: true,
      prepTimeMinutes: Number(update.prep_time_minutes ?? business.prep_time_minutes ?? 25),
      deliveryRadiusMeters: Number(update.delivery_radius_meters ?? business.delivery_radius_meters ?? 5000),
    }
  }, sqliteWriteOptions())
}
