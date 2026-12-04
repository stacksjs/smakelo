import type { OpeningInterval, OpenState } from './hours'
import type { BusinessVisual } from './identity'
import { isKitchenPaused } from '@stacksjs/commerce/kitchen-status'
import { scoreDiscoveryCandidate } from '@stacksjs/commerce/ranking'
import { db } from '@stacksjs/database'
import type { BusinessFeatureSettings } from '../Config/marketplace'
import { evaluateConfigurableLocalsSeal, getMarketplaceConfig, parseBusinessFeatures } from '../Config/marketplace'
import { diningProfileFor } from '../Dine/reservations'
import { listBusinessPhotos } from '../Media/photos'
import type { BusinessStory } from '../Merchant/story'
import { storyFromRow } from '../Merchant/story'
import { menuProducts } from '../Order/menu'
import { menuAvailability } from '../Order/menu-availability'
import { loadHours, marketTimezone } from './business-hours'
import { boundingBox, distanceInMeters } from './geo'
import { localTime, openStatus } from './hours'
import { visualFor } from './identity'
import { dishPhotoFor } from './imagery'
import { publicAddress, publicCoordinates } from './privacy'

/**
 * Business discovery: the query behind the browse page, the map and the API.
 *
 * Geography is done here rather than by the search engine, whose drivers have
 * no radius filter of any kind. That is not a workaround so much as a division
 * of labour - the index is good at text relevance and knows nothing about the
 * ground, so it gets the text and this gets the distance.
 *
 * The shape is a bounding box in SQL, then an exact circle in code. The box is
 * indexable and cheap and keeps too much; the haversine is exact and would be
 * wasteful across a whole city. Together they read a neighbourhood.
 */

export interface BusinessSearchQuery {
  latitude?: number
  longitude?: number
  /** Metres. Ignored without a centre to measure from. */
  radiusMeters?: number
  /** Free text over name, cuisine, description, city, and menu dishes. */
  q?: string
  type?: string
  openNow?: boolean | 'confirmed'
  /** Only businesses that can actually take an order. */
  partnersOnly?: boolean
  fulfilment?: 'delivery' | 'pickup' | 'dinein'
  /** Filter to places offering dishes matching all requested dietary tags (e.g. vegan, gluten-free). */
  dietary?: string[]
  /** Filter to places offering dishes free of all listed allergens (e.g. peanuts, dairy). */
  excludeAllergens?: string[]
  /** Maximum price tier (1..4). */
  maxPriceTier?: number
  /** Minimum average rating (1..5). */
  minRating?: number
  /** Maximum estimated delivery/pickup ETA in minutes. */
  maxEtaMinutes?: number
  /** Only show places with an active coupon/promo. */
  hasPromo?: boolean
  /** Only show places that earned the "Recommended by locals" trust seal. */
  localsOnly?: boolean
  /** Only show places currently offering active Rescue Bags. */
  rescueOnly?: boolean
  sort?: 'distance' | 'rating' | 'name' | 'recommended'
  limit?: number
  offset?: number
}

export interface MatchingDishSnippet {
  id: number
  name: string
  priceCents: number
}

interface BusinessSearchMatch {
  id: number
  name: string
  slug: string
  type: string
  cuisine: string
  description: string
  address: string
  city: string
  latitude: number
  longitude: number
  priceTier: number
  currency: string
  ratingAverage: number
  ratingCount: number
  localFiveStarCount: number
  localsRecommended: boolean
  activeSurplusCount: number
  isPartner: boolean
  ordersPaused: boolean
  offersDelivery: boolean
  offersPickup: boolean
  offersDineIn: boolean
  prepTimeMinutes: number
  estimatedEtaMinutes: number
  hasActivePromo: boolean
  inStorePriceGuarantee: boolean
  acceptsWaitlist: boolean
  matchingDishes: MatchingDishSnippet[]
  /** Metres from the requested centre, or null when none was given. */
  distanceMeters: number | null
  /** Whether the coordinates above are a rounded stand-in; see ./privacy. */
  approximateLocation: boolean
  openState: OpenState
  closesInMinutes?: number
  opensInMinutes?: number
}

export type BusinessResult = BusinessSearchMatch & BusinessVisual

const DEFAULT_RADIUS_METERS = 5000
const MAX_LIMIT = 400
const FULFILMENT_COLUMNS = { delivery: 'offers_delivery', pickup: 'offers_pickup', dinein: 'offers_dine_in' } as const

export interface BusinessSearchPage {
  data: BusinessResult[]
  total: number
  nextOffset: number | null
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw))
    return raw.map(v => String(v).trim().toLowerCase()).filter(Boolean)
  if (typeof raw !== 'string' || !raw.trim())
    return []
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed))
      return parsed.map(v => String(v).trim().toLowerCase()).filter(Boolean)
  }
  catch {
    return raw.split(',').map(v => v.trim().toLowerCase()).filter(Boolean)
  }
  return []
}

function isKitchenPausedNow(pausedUntil: unknown, nowMs: number): boolean {
  return isKitchenPaused(pausedUntil ? String(pausedUntil) : null, new Date(nowMs))
}

/**
 * "Recommended by locals" seal ("Von Einheimischen empfohlen").
 * Earned through repeated 5-star local reviews or consistently high ratings.
 */
export function isLocalsRecommended(fiveStarCount: number, ratingAverage: number, ratingCount: number): boolean {
  return evaluateConfigurableLocalsSeal(fiveStarCount, ratingAverage, ratingCount)
}

function recommendedScore(item: BusinessSearchMatch): number {
  const base = scoreDiscoveryCandidate({
    ratingAverage: item.ratingAverage,
    ratingCount: item.ratingCount,
    distanceMeters: item.distanceMeters,
    estimatedMinutes: item.estimatedEtaMinutes,
    openState: item.openState,
    isPartner: item.isPartner,
    ordersPaused: item.ordersPaused,
    hasActivePromo: item.hasActivePromo,
  }, { priorMean: 4.2, priorWeight: 8 })
  const dishMatchBoost = item.matchingDishes.length > 0 ? 6 : 0
  const localsBoost = item.localsRecommended ? 4 : 0
  return base + dishMatchBoost + localsBoost
}

export async function searchBusinesses(query: BusinessSearchQuery = {}): Promise<BusinessResult[]> {
  return (await searchBusinessPage(query)).data
}

export async function searchBusinessPage(query: BusinessSearchQuery = {}): Promise<BusinessSearchPage> {
  const marketplaceCfg = await getMarketplaceConfig()
  const hasCentre = typeof query.latitude === 'number' && typeof query.longitude === 'number'
  const radius = query.radiusMeters ?? DEFAULT_RADIUS_METERS
  const limit = Math.max(1, Math.min(Math.trunc(query.limit ?? 60), MAX_LIMIT))
  const offset = Math.max(0, Math.trunc(query.offset ?? 0))
  const orderableOnly = query.partnersOnly || Boolean(query.fulfilment)

  let builder = db.selectFrom('businesses').where('deleted_at', 'is', null).selectAll()

  if (hasCentre) {
    const box = boundingBox({ latitude: query.latitude as number, longitude: query.longitude as number }, radius)
    builder = builder
      .where('latitude', '>=', box.minLatitude)
      .where('latitude', '<=', box.maxLatitude)
      .where('longitude', '>=', box.minLongitude)
      .where('longitude', '<=', box.maxLongitude)
  }

  if (query.type)
    builder = builder.where('type', '=', query.type)

  if (orderableOnly)
    builder = builder.where('is_partner', '=', 1)

  if (query.fulfilment)
    builder = builder.where(FULFILMENT_COLUMNS[query.fulfilment], '=', 1)

  if (typeof query.maxPriceTier === 'number' && Number.isFinite(query.maxPriceTier))
    builder = builder.where('price_tier', '<=', Math.max(1, Math.min(4, Math.round(query.maxPriceTier))))

  if (typeof query.minRating === 'number' && Number.isFinite(query.minRating) && query.minRating > 0)
    builder = builder.where('rating_average', '>=', query.minRating)

  const rows = await builder.execute() as Array<Record<string, unknown>>

  const words = (query.q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  const wantedDietary = (query.dietary ?? []).map(d => d.trim().toLowerCase()).filter(Boolean)
  const excludedAllergens = (query.excludeAllergens ?? []).map(a => a.trim().toLowerCase()).filter(Boolean)
  const needsProductScan = words.length > 0 || wantedDietary.length > 0 || excludedAllergens.length > 0

  // Narrow by haversine radius first so any product scan stays scoped to local candidates.
  const inRadius: Array<{ row: Record<string, unknown>, distanceMeters: number | null }> = []
  for (const row of rows) {
    let distanceMeters: number | null = null
    if (hasCentre) {
      distanceMeters = Math.round(distanceInMeters(
        { latitude: query.latitude as number, longitude: query.longitude as number },
        { latitude: Number(row.latitude), longitude: Number(row.longitude) },
      ))
      if (distanceMeters > radius)
        continue
    }
    inRadius.push({ row, distanceMeters })
  }

  const candidateIds = inRadius.map(({ row }) => Number(row.id))

  // Load dishes (only when text, dietary, or allergen filtering needs them), active promos, and 5-star local review counts.
  const matchingDishesByBiz = new Map<number, MatchingDishSnippet[]>()
  const dietaryQualifiedBizIds = new Set<number>()
  const promoBizIds = new Set<number>()
  const fiveStarCountByBiz = new Map<number, number>()
  const surplusCountByBiz = new Map<number, number>()

  if (candidateIds.length > 0 && needsProductScan) {
    const productRows = await db.selectFrom('products')
      .where('business_id', 'in', candidateIds)
      .where('is_available', '=', 1)
      .where('archived_at', 'is', null)
      .select(['id', 'business_id', 'name', 'description', 'price', 'allergens', 'dietary_tags'] as never)
      .execute() as unknown as Array<Record<string, unknown>>

    for (const p of productRows) {
      const bizId = Number(p.business_id)
      const pName = String(p.name ?? '')
      const pDesc = String(p.description ?? '')
      const tags = parseJsonStringArray(p.dietary_tags)
      const allergens = parseJsonStringArray(p.allergens)

      const passesDietary = wantedDietary.every(req => tags.includes(req))
      const passesAllergens = excludedAllergens.every(excl => !allergens.includes(excl))
      if (passesDietary && passesAllergens)
        dietaryQualifiedBizIds.add(bizId)

      if (words.length > 0 && passesDietary && passesAllergens) {
        const dishHaystack = `${pName} ${pDesc} ${tags.join(' ')}`.toLowerCase()
        if (words.every(word => dishHaystack.includes(word))) {
          const list = matchingDishesByBiz.get(bizId) ?? []
          if (list.length < 4)
            list.push({ id: Number(p.id), name: pName, priceCents: Number(p.price ?? 0) })
          matchingDishesByBiz.set(bizId, list)
        }
      }
    }
  }

  if (candidateIds.length > 0) {
    const nowIso = new Date().toISOString()
    const placeholders = candidateIds.map(() => '?').join(',')
    const [rawCoupons, rawFiveStars, rawSurplus] = await Promise.all([
      db.unsafe(`
        SELECT DISTINCT business_id
        FROM coupons
        WHERE business_id IN (${placeholders})
          AND is_active = 1
          AND (end_date IS NULL OR end_date = '' OR end_date >= ?)
      `, [...candidateIds, nowIso]).execute(),
      db.unsafe(`
        SELECT business_id, COUNT(*) AS n
        FROM business_reviews
        WHERE business_id IN (${placeholders})
          AND is_published = 1
          AND deleted_at IS NULL
          AND rating >= 5
        GROUP BY business_id
      `, candidateIds).execute(),
      Promise.resolve().then(() => db.unsafe(`
        SELECT business_id, COUNT(*) AS n
        FROM surplus_bags
        WHERE business_id IN (${placeholders})
          AND is_active = 1
          AND quantity_remaining > 0
        GROUP BY business_id
      `, candidateIds).execute()).catch(() => []),
    ])
    const couponRows = rawCoupons as unknown as Array<{ business_id: number }>
    const fiveStarRows = rawFiveStars as unknown as Array<{ business_id: number, n: number }>
    const surplusRows = rawSurplus as unknown as Array<{ business_id: number, n: number }>
    for (const c of couponRows)
      promoBizIds.add(Number(c.business_id))
    for (const fs of fiveStarRows)
      fiveStarCountByBiz.set(Number(fs.business_id), Number(fs.n ?? 0))
    for (const sb of surplusRows)
      surplusCountByBiz.set(Number(sb.business_id), Number(sb.n ?? 0))
  }

  const candidates = inRadius.filter(({ row }) => {
    const bizId = Number(row.id)
    if ((wantedDietary.length > 0 || excludedAllergens.length > 0) && !dietaryQualifiedBizIds.has(bizId))
      return false

    if (query.hasPromo && !promoBizIds.has(bizId))
      return false

    if (query.rescueOnly && (surplusCountByBiz.get(bizId) ?? 0) <= 0)
      return false

    if (query.localsOnly) {
      const fiveStars = fiveStarCountByBiz.get(bizId) ?? 0
      if (!evaluateConfigurableLocalsSeal(fiveStars, Number(row.rating_average ?? 0), Number(row.rating_count ?? 0), marketplaceCfg))
        return false
    }

    if (words.length > 0) {
      const haystack = [row.name, row.cuisine, row.description, row.city]
        .map(value => String(value ?? '').toLowerCase())
        .join(' ')
      const textMatch = words.every(word => haystack.includes(word))
      const dishMatch = (matchingDishesByBiz.get(bizId)?.length ?? 0) > 0
      if (!textMatch && !dishMatch)
        return false
    }

    return true
  })

  const [hoursByBusiness, marketContexts] = await Promise.all([
    loadHours(candidates.map(({ row }) => Number(row.id))),
    markets(),
  ])
  const now = new Date()
  const nowMs = now.getTime()

  const results: BusinessSearchMatch[] = []

  for (const { row, distanceMeters } of candidates) {
    const bizId = Number(row.id)
    const market = marketContexts.get(Number(row.market_id))
    const marketPaused = market?.ordersPaused ?? false
    const kitchenPaused = isKitchenPausedNow(row.orders_paused_until, nowMs)
    const ordersPaused = marketPaused || kitchenPaused
    if (orderableOnly && ordersPaused)
      continue

    const status = openStatus(hoursByBusiness.get(bizId) ?? [], market?.timezone ?? marketTimezone(), now)

    if (query.openNow && status.state === 'closed')
      continue
    if (query.openNow === 'confirmed' && status.state !== 'open')
      continue

    const basePrep = Number(row.prep_time_minutes ?? 0)
    const busyBump = Math.max(0, Number(row.busy_prep_bump_minutes ?? 0))
    const effectivePrep = basePrep + busyBump
    const travelMin = distanceMeters != null ? Math.max(6, Math.round((distanceMeters / 1000) * 3.5)) : 12
    const estimatedEtaMinutes = (effectivePrep || 20) + (query.fulfilment === 'pickup' ? 0 : travelMin)

    if (typeof query.maxEtaMinutes === 'number' && Number.isFinite(query.maxEtaMinutes) && estimatedEtaMinutes > query.maxEtaMinutes)
      continue

    const point = publicCoordinates(row.latitude, row.longitude, row.type)
    const isPartner = Number(row.is_partner) === 1

    results.push({
      id: bizId,
      name: String(row.name),
      slug: String(row.slug),
      type: String(row.type),
      cuisine: String(row.cuisine ?? ''),
      description: String(row.description ?? ''),
      address: publicAddress(row.address, row.type),
      city: String(row.city ?? ''),
      latitude: point.latitude,
      longitude: point.longitude,
      approximateLocation: point.approximate,
      priceTier: Number(row.price_tier ?? 2),
      currency: market?.currency || FALLBACK_CURRENCY,
      ratingAverage: Number(row.rating_average ?? 0),
      ratingCount: Number(row.rating_count ?? 0),
      localFiveStarCount: fiveStarCountByBiz.get(bizId) ?? 0,
      localsRecommended: evaluateConfigurableLocalsSeal(
        fiveStarCountByBiz.get(bizId) ?? 0,
        Number(row.rating_average ?? 0),
        Number(row.rating_count ?? 0),
        marketplaceCfg,
      ),
      activeSurplusCount: surplusCountByBiz.get(bizId) ?? 0,
      isPartner,
      ordersPaused,
      offersDelivery: Number(row.offers_delivery) === 1,
      offersPickup: Number(row.offers_pickup) === 1,
      offersDineIn: Number(row.offers_dine_in) === 1,
      prepTimeMinutes: effectivePrep,
      estimatedEtaMinutes,
      hasActivePromo: promoBizIds.has(bizId),
      inStorePriceGuarantee: isPartner,
      acceptsWaitlist: Number(row.accepts_waitlist ?? 0) === 1,
      matchingDishes: matchingDishesByBiz.get(bizId) ?? [],
      distanceMeters,
      openState: status.state,
      closesInMinutes: status.closesInMinutes,
      opensInMinutes: status.opensInMinutes,
    })
  }

  sortResults(results, query.sort ?? (hasCentre ? 'distance' : 'rating'))

  const pageSlice = results.slice(offset, offset + limit)
  const sliceIds = pageSlice.map(r => r.id)
  const heroPhotos = new Map<number, string>()
  if (sliceIds.length > 0) {
    const photos = await db.selectFrom('business_photos')
      .where('business_id', 'in', sliceIds)
      .orderBy('position', 'asc')
      .orderBy('id', 'asc')
      .select(['business_id', 'url'])
      .execute() as unknown as Array<{ business_id: number, url: string }>
    for (const p of photos) {
      if (!heroPhotos.has(Number(p.business_id)))
        heroPhotos.set(Number(p.business_id), String(p.url))
    }
  }

  const data = pageSlice.map((place) => {
    const visual = visualFor(place)
    const uploadedHero = heroPhotos.get(place.id)
    return {
      ...place,
      ...visual,
      ...(uploadedHero ? { photo: uploadedHero, photoSrcset: '' } : {}),
    }
  })

  const next = offset + data.length
  return { data, total: results.length, nextOffset: data.length > 0 && next < results.length ? next : null }
}

function sortResults(results: BusinessSearchMatch[], sort: 'distance' | 'rating' | 'name' | 'recommended'): void {
  if (sort === 'name') {
    results.sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
    return
  }

  if (sort === 'recommended') {
    results.sort((a, b) => recommendedScore(b) - recommendedScore(a) || a.name.localeCompare(b.name) || a.id - b.id)
    return
  }

  if (sort === 'rating') {
    results.sort((a, b) =>
      b.ratingAverage - a.ratingAverage
      || b.ratingCount - a.ratingCount
      || Number(b.isPartner && !b.ordersPaused) - Number(a.isPartner && !a.ordersPaused)
      || a.name.localeCompare(b.name)
      || a.id - b.id)
    return
  }

  results.sort((a, b) => (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity) || a.name.localeCompare(b.name) || a.id - b.id)
}

type MarketContext = { timezone: string, currency: string, ordersPaused: boolean }

async function markets(): Promise<Map<number, MarketContext>> {
  const rows = await db.selectFrom('markets')
    .select(['id', 'timezone', 'currency', 'orders_paused'])
    .execute()

  return new Map(rows.map(row => [Number(row.id), {
    timezone: marketTimezone(row.timezone),
    currency: row.currency || FALLBACK_CURRENCY,
    ordersPaused: Number(row.orders_paused) === 1,
  }]))
}

const FALLBACK_CURRENCY = 'usd'

async function marketFor(marketId: unknown): Promise<MarketContext> {
  const id = Number(marketId)
  if (!Number.isFinite(id) || id <= 0)
    return { timezone: marketTimezone(), currency: FALLBACK_CURRENCY, ordersPaused: false }

  const row = await db.selectFrom('markets')
    .where('id', '=', id)
    .select(['id', 'timezone', 'currency', 'orders_paused'])
    .executeTakeFirst()

  if (!row)
    return { timezone: marketTimezone(), currency: FALLBACK_CURRENCY, ordersPaused: false }

  return {
    timezone: marketTimezone(row.timezone),
    currency: row.currency || FALLBACK_CURRENCY,
    ordersPaused: Number(row.orders_paused) === 1,
  }
}

export interface DishSentimentBadge {
  productId: number
  name: string
  orderCount: number
  thumbsUp: number
  thumbsDown: number
  approvalPercent: number | null
  badge: 'crowd_favorite' | 'most_ordered' | null
}

/** One business with everything its page needs. */
export async function businessBySlug(slug: string, now = new Date()): Promise<{
  business: Record<string, unknown>
  currency: string
  ordersPaused: boolean
  effectivePrepMinutes: number
  acceptsWaitlist: boolean
  inStorePriceGuarantee: boolean
  localFiveStarCount: number
  localsRecommended: boolean
  story: BusinessStory | null
  features: BusinessFeatureSettings
  loyaltyProgram: { targetStamps: number, rewardCents: number, rewardPercent: number, minOrderCents: number } | null
  photos: Awaited<ReturnType<typeof listBusinessPhotos>>
  topDishes: DishSentimentBadge[]
  hours: OpeningInterval[]
  status: ReturnType<typeof openStatus>
  menu: Array<{ section: string, items: Array<Record<string, unknown>> }>
  reviews: Array<Record<string, unknown>>
  diningProfile: ReturnType<typeof diningProfileFor>
} | null> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business)
    return null

  const businessId = Number(business.id)
  const [hoursMap, market, products, rawCategories, rawReviews, photos, rawDishStats, marketplaceCfg] = await Promise.all([
    loadHours([businessId]),
    marketFor(business.market_id),
    menuProducts(businessId),
    db.selectFrom('categories').selectAll().execute(),
    db.selectFrom('business_reviews')
      .where('business_id', '=', businessId)
      .where('is_published', '=', 1)
      .orderBy('helpful_count', 'desc')
      .selectAll()
      .execute(),
    listBusinessPhotos(businessId),
    db.unsafe(`
      SELECT
        oi.product_id,
        SUM(oi.quantity) AS order_count,
        SUM(CASE WHEN oi.rating = 1 THEN 1 ELSE 0 END) AS thumbs_up,
        SUM(CASE WHEN oi.rating = -1 THEN 1 ELSE 0 END) AS thumbs_down
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE o.business_id = ?
        AND o.status NOT IN ('CANCELLED', 'REFUNDED')
        AND oi.product_id IS NOT NULL
      GROUP BY oi.product_id
    `, [businessId]).execute(),
    getMarketplaceConfig(),
  ])
  const dishStatsRows = rawDishStats as unknown as Array<{ product_id: number, order_count: number, thumbs_up: number, thumbs_down: number }>

  const categories = rawCategories as Array<Record<string, unknown>>
  const reviews = rawReviews as Array<Record<string, unknown>>

  // Load uploaded review photos and timed menu availability concurrently.
  const reviewIds = reviews.map(r => Number(r.id))
  const reviewPhotosByReview = new Map<number, Array<{ id: number, uuid: string, url: string, alt: string }>>()
  const [rPhotos, availability] = await Promise.all([
    reviewIds.length > 0
      ? db.selectFrom('review_photos')
          .where('business_review_id', 'in', reviewIds)
          .orderBy('position', 'asc')
          .select(['id', 'uuid', 'business_review_id', 'url', 'alt'])
          .execute() as unknown as Promise<Array<Record<string, unknown>>>
      : Promise.resolve([]),
    menuAvailability(businessId, localTime(now, market.timezone)),
  ])
  for (const rp of rPhotos) {
    const rid = Number(rp.business_review_id)
    const list = reviewPhotosByReview.get(rid) ?? []
    list.push({ id: Number(rp.id), uuid: String(rp.uuid ?? ''), url: String(rp.url), alt: String(rp.alt ?? '') })
    reviewPhotosByReview.set(rid, list)
  }

  const enrichedReviews = reviews.map(r => ({
    ...r,
    photos: reviewPhotosByReview.get(Number(r.id)) ?? [],
  }))

  const statsByProduct = new Map<number, { orderCount: number, thumbsUp: number, thumbsDown: number, approvalPercent: number | null }>()
  for (const row of dishStatsRows) {
    const up = Number(row.thumbs_up ?? 0)
    const down = Number(row.thumbs_down ?? 0)
    const votes = up + down
    statsByProduct.set(Number(row.product_id), {
      orderCount: Number(row.order_count ?? 0),
      thumbsUp: up,
      thumbsDown: down,
      approvalPercent: votes > 0 ? Math.round((up / votes) * 100) : null,
    })
  }

  const hours = hoursMap.get(businessId) ?? []
  const status = openStatus(hours, market.timezone, now)
  const categoryById = new Map(categories.map(c => [Number(c.id), c]))

  const sections = new Map<string, { position: number, items: Array<Record<string, unknown>> }>()
  const dishBadges: DishSentimentBadge[] = []

  for (const product of products) {
    const productId = Number(product.id)
    const category = categoryById.get(Number(product.category_id))
    const name = String(category?.name ?? 'Menu')
    const position = Number(category?.display_order ?? 99)
    const section = sections.get(name) ?? { position, items: [] }

    const dish = dishPhotoFor(String(product.name ?? ''), String(business.cuisine ?? ''))
    const uploadedUrl = typeof product.image_url === 'string' && product.image_url.trim().length > 0
      ? product.image_url.trim()
      : null

    const stats = statsByProduct.get(productId) ?? { orderCount: 0, thumbsUp: 0, thumbsDown: 0, approvalPercent: null }
    const badge: DishSentimentBadge['badge'] = stats.approvalPercent !== null && stats.approvalPercent >= 85 && (stats.thumbsUp + stats.thumbsDown) >= 3
      ? 'crowd_favorite'
      : stats.orderCount >= 5
        ? 'most_ordered'
        : null

    if (stats.orderCount > 0 || stats.thumbsUp > 0) {
      dishBadges.push({
        productId,
        name: String(product.name ?? ''),
        orderCount: stats.orderCount,
        thumbsUp: stats.thumbsUp,
        thumbsDown: stats.thumbsDown,
        approvalPercent: stats.approvalPercent,
        badge,
      })
    }

    section.items.push({
      ...product,
      dietaryTags: parseJsonStringArray(product.dietary_tags),
      allergenList: parseJsonStringArray(product.allergens),
      availableAtMenuTime: availability.available(productId, Number(product.category_id)),
      timed: availability.timed(productId, Number(product.category_id)),
      photo: uploadedUrl ?? dish.photo,
      photoSrcset: uploadedUrl ? '' : dish.photoSrcset,
      photoBlur: dish.photoBlur,
      orderCount: stats.orderCount,
      thumbsUp: stats.thumbsUp,
      thumbsDown: stats.thumbsDown,
      approvalPercent: stats.approvalPercent,
      badge,
    })

    sections.set(name, section)
  }

  const menu = [...sections.entries()]
    .sort((a, b) => a[1].position - b[1].position)
    .map(([section, value]) => ({ section, items: value.items }))

  const topDishes = dishBadges
    .sort((a, b) => (b.thumbsUp - a.thumbsUp) || (b.orderCount - a.orderCount))
    .slice(0, 5)

  const features = parseBusinessFeatures(business.features_json)
  const kitchenPaused = isKitchenPausedNow(business.orders_paused_until, now.getTime())
  const effectivePrepMinutes = Math.max(5, Number(business.prep_time_minutes ?? 20)) + Math.max(0, Number(business.busy_prep_bump_minutes ?? 0))
  const targetStamps = Number(business.loyalty_target_stamps ?? 0)
  const rewardCents = Number(business.loyalty_reward_cents ?? 0)
  const rewardPercent = Number(business.loyalty_reward_percent ?? 0)
  const loyaltyProgram = marketplaceCfg.features.loyalty && features.loyaltyEnabled && targetStamps > 0 && (rewardCents > 0 || rewardPercent > 0)
    ? { targetStamps, rewardCents, rewardPercent, minOrderCents: Number(business.loyalty_min_order_cents ?? 0) }
    : null
  const localFiveStarCount = reviews.filter(r => Number(r.rating ?? 0) >= 5).length
  const localsRecommended = evaluateConfigurableLocalsSeal(
    localFiveStarCount,
    Number(business.rating_average ?? 0),
    Number(business.rating_count ?? 0),
    marketplaceCfg,
  )

  return {
    business,
    currency: market.currency,
    ordersPaused: market.ordersPaused || kitchenPaused,
    effectivePrepMinutes,
    acceptsWaitlist: Number(business.accepts_waitlist ?? 0) === 1 || features.waitlistEnabled,
    inStorePriceGuarantee: Number(business.is_partner) === 1,
    localFiveStarCount,
    localsRecommended,
    story: marketplaceCfg.features.restaurantStory && features.storyEnabled ? storyFromRow(business) : null,
    features,
    loyaltyProgram,
    photos,
    topDishes,
    hours,
    status,
    menu,
    reviews: enrichedReviews,
    diningProfile: diningProfileFor(business, market.currency),
  }
}

export async function countBusinesses(): Promise<number> {
  const rows = await db.selectFrom('businesses')
    .where('deleted_at', 'is', null)
    .select(['id'])
    .execute() as Array<{ id: number }>

  return rows.length
}
