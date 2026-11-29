import type { OpeningInterval, OpenState } from './hours'
import { db } from '@stacksjs/database'
import { boundingBox, distanceInMeters } from './geo'
import { publicAddress, publicCoordinates } from './privacy'
import { visualFor } from './identity'
import { dishPhotoFor } from './imagery'
import { openStatus } from './hours'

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
  /** Free text over name, cuisine and description. */
  q?: string
  type?: string
  openNow?: boolean
  /** Only businesses that can actually take an order. */
  partnersOnly?: boolean
  sort?: 'distance' | 'rating' | 'name'
  limit?: number
}

export interface BusinessResult {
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
  ratingAverage: number
  ratingCount: number
  isPartner: boolean
  ordersPaused: boolean
  offersDelivery: boolean
  offersPickup: boolean
  offersDineIn: boolean
  prepTimeMinutes: number
  /** Metres from the requested centre, or null when none was given. */
  distanceMeters: number | null
  /** Whether the coordinates above are a rounded stand-in; see ./privacy. */
  approximateLocation: boolean
  openState: OpenState
  closesInMinutes?: number
  opensInMinutes?: number
  /** The photograph, at the three sizes a card or a page needs. */
  photoId: string
  /** Smallest variant, for `src`. */
  photo: string
  /** Every variant, for `srcset`. */
  photoSrcset: string
  /** SplatHash, base64 - decoded in the browser to fill the frame. */
  photoBlur: string
  photoWidth: number
  photoHeight: number
  /** The colour behind it, and the fallback when it does not load. */
  hue: number
  hueEnd: number
  icon: string
  monogram: string
}

const DEFAULT_RADIUS_METERS = 5000
/*
 * A bound on how much one search can return, not a business rule.
 *
 * It was 200, which was under the number of seeded listings, so eighty real
 * places were in the database and reachable by nothing: not the discover page,
 * not the search box, not the API. A cap below the size of the data is not a
 * guard, it is a silent truncation.
 */
const MAX_LIMIT = 400

export async function searchBusinesses(query: BusinessSearchQuery = {}): Promise<BusinessResult[]> {
  const hasCentre = typeof query.latitude === 'number' && typeof query.longitude === 'number'
  const radius = query.radiusMeters ?? DEFAULT_RADIUS_METERS
  const limit = Math.min(query.limit ?? 60, MAX_LIMIT)

  /*
   * A hidden listing is hidden everywhere.
   *
   * Curation sets `deleted_at` rather than deleting the row, and every read
   * path has to honour it: taking a business down from one screen and leaving
   * it on the search, the map and its own page is worse than not offering to
   * take it down at all.
   */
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

  if (query.partnersOnly)
    builder = builder.where('is_partner', '=', 1)

  const rows = await builder.execute() as Array<Record<string, unknown>>

  // Text is matched here rather than in SQL because the same words should hit
  // a name, a cuisine and a description, and three ORed LIKEs read worse than
  // one pass over rows a bounding box has already narrowed to a neighbourhood.
  const needle = (query.q ?? '').trim().toLowerCase()
  const matchesText = (row: Record<string, unknown>): boolean => {
    if (!needle)
      return true

    const haystack = [row.name, row.cuisine, row.description, row.city]
      .map(value => String(value ?? '').toLowerCase())
      .join(' ')

    // Every word must appear somewhere: "venice coffee" should not return
    // every coffee shop in the county.
    return needle.split(/\s+/).every(word => haystack.includes(word))
  }

  const hoursByBusiness = await loadHours(rows.map(row => Number(row.id)))
  const marketContexts = await markets()
  const now = new Date()

  const results: BusinessResult[] = []

  for (const row of rows) {
    if (!matchesText(row))
      continue

    const market = marketContexts.get(Number(row.market_id))
    const ordersPaused = market?.ordersPaused ?? false
    if (query.partnersOnly && ordersPaused)
      continue

    const latitude = Number(row.latitude)
    const longitude = Number(row.longitude)

    let distanceMeters: number | null = null
    if (hasCentre) {
      distanceMeters = Math.round(distanceInMeters(
        { latitude: query.latitude as number, longitude: query.longitude as number },
        { latitude, longitude },
      ))

      // The box kept the corners; the circle does not.
      if (distanceMeters > radius)
        continue
    }

    const status = openStatus(hoursByBusiness.get(Number(row.id)) ?? [], market?.timezone ?? FALLBACK_TIMEZONE, now)

    // `unknown` survives an open-now filter on purpose. A listing whose hours
    // nobody recorded is not a closed business, and dropping it would quietly
    // hide most of the imported data behind a filter people leave on.
    if (query.openNow && status.state === 'closed')
      continue

    /*
     * What we publish about where this is.
     *
     * The distance above was worked out from the row's real coordinates; what
     * goes out on the wire is whatever ./privacy will let us say. For a home
     * kitchen that is the neighbourhood and a point rounded to about a
     * kilometre, so a result card cannot print somebody's street and the
     * results map cannot pin their front door - while "1.2 km away" stays as
     * accurate as it is for everybody else.
     */
    const point = publicCoordinates(row.latitude, row.longitude, row.type)

    results.push({
      id: Number(row.id),
      name: String(row.name),
      slug: String(row.slug),
      type: String(row.type),
      cuisine: String(row.cuisine ?? ''),
      description: String(row.description ?? ''),
      address: publicAddress(row.address, row.type),
      city: String(row.city ?? ''),
      latitude: point.latitude,
      longitude: point.longitude,
      /* Draw an area rather than a pin. */
      approximateLocation: point.approximate,
      priceTier: Number(row.price_tier ?? 2),
      ratingAverage: Number(row.rating_average ?? 0),
      ratingCount: Number(row.rating_count ?? 0),
      isPartner: Number(row.is_partner) === 1,
      ordersPaused,
      offersDelivery: Number(row.offers_delivery) === 1,
      offersPickup: Number(row.offers_pickup) === 1,
      offersDineIn: Number(row.offers_dine_in) === 1,
      prepTimeMinutes: Number(row.prep_time_minutes ?? 0),
      distanceMeters,
      openState: status.state,
      closesInMinutes: status.closesInMinutes,
      opensInMinutes: status.opensInMinutes,
      ...visualFor({ name: row.name, slug: row.slug, type: row.type, cuisine: row.cuisine }),
    })
  }

  sortResults(results, query.sort ?? (hasCentre ? 'distance' : 'rating'))

  return results.slice(0, limit)
}

function sortResults(results: BusinessResult[], sort: 'distance' | 'rating' | 'name'): void {
  if (sort === 'name') {
    results.sort((a, b) => a.name.localeCompare(b.name))
    return
  }

  if (sort === 'rating') {
    // Unrated places sink, and places taking orders win at the same rating.
    results.sort((a, b) =>
      b.ratingAverage - a.ratingAverage
      || b.ratingCount - a.ratingCount
      || Number(b.isPartner && !b.ordersPaused) - Number(a.isPartner && !a.ordersPaused)
      || a.name.localeCompare(b.name))
    return
  }

  results.sort((a, b) => (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity) || a.name.localeCompare(b.name))
}

/** One query for every business's hours, rather than one per business. */
async function loadHours(businessIds: number[]): Promise<Map<number, OpeningInterval[]>> {
  const byBusiness = new Map<number, OpeningInterval[]>()

  if (businessIds.length === 0)
    return byBusiness

  const rows = await db.selectFrom('business_hours')
    .where('business_id', 'in', businessIds)
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  for (const row of rows) {
    const businessId = Number(row.business_id)
    const list = byBusiness.get(businessId) ?? []

    list.push({
      dayOfWeek: Number(row.day_of_week),
      opensAt: Number(row.opens_at),
      closesAt: Number(row.closes_at),
      isClosed: Number(row.is_closed) === 1,
    })

    byBusiness.set(businessId, list)
  }

  return byBusiness
}

/**
 * Every market's timezone, by id. "Open now" is answered in one of these.
 *
 * This used to read the first active market and apply its clock to everything,
 * which was correct for exactly as long as there was one market. There are two
 * now - Los Angeles and Nordrhein-Westfalen - and under the old rule a
 * Wuppertal restaurant was judged open or shut on California time, which is
 * nine hours of being wrong about the single fact a directory exists to state.
 *
 * Falls back to Los Angeles rather than to the server's zone: the server could
 * be anywhere, and a box in Frankfurt would otherwise decide that everything in
 * Santa Monica is shut.
 */
type MarketContext = { timezone: string, currency: string, ordersPaused: boolean }

async function markets(): Promise<Map<number, MarketContext>> {
  const rows = await db.selectFrom('markets')
    .select(['id', 'timezone', 'currency', 'orders_paused'])
    .execute()

  return new Map(rows.map(row => [Number(row.id), {
    timezone: row.timezone || FALLBACK_TIMEZONE,
    currency: row.currency || FALLBACK_CURRENCY,
    ordersPaused: Number(row.orders_paused) === 1,
  }]))
}

const FALLBACK_TIMEZONE = 'America/Los_Angeles'
const FALLBACK_CURRENCY = 'usd'

/** The clock and the money one business keeps. One row, asked for once. */
async function marketFor(marketId: unknown): Promise<MarketContext> {
  return (await markets()).get(Number(marketId)) ?? { timezone: FALLBACK_TIMEZONE, currency: FALLBACK_CURRENCY, ordersPaused: false }
}

/** One business with everything its page needs. */
export async function businessBySlug(slug: string): Promise<{
  business: Record<string, unknown>
  /** Its market's currency, so a German menu is priced in euros. */
  currency: string
  ordersPaused: boolean
  hours: OpeningInterval[]
  status: ReturnType<typeof openStatus>
  menu: Array<{ section: string, items: Array<Record<string, unknown>> }>
  reviews: Array<Record<string, unknown>>
} | null> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business)
    return null

  const businessId = Number(business.id)
  const hours = (await loadHours([businessId])).get(businessId) ?? []
  const market = await marketFor(business.market_id)
  const status = openStatus(hours, market.timezone)

  const products = await db.selectFrom('products')
    .where('business_id', '=', businessId)
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  const categories = await db.selectFrom('categories').selectAll().execute() as Array<Record<string, unknown>>
  const categoryById = new Map(categories.map(c => [Number(c.id), c]))

  // Group into the sections the menu was written in, keeping the kitchen's
  // order rather than an alphabetical one.
  const sections = new Map<string, { position: number, items: Array<Record<string, unknown>> }>()

  for (const product of products) {
    const category = categoryById.get(Number(product.category_id))
    const name = String(category?.name ?? 'Menu')
    const position = Number(category?.display_order ?? 99)
    const section = sections.get(name) ?? { position, items: [] }

    // A photograph of the kind of dish, keyed on its own name so a pizzeria's
    // salad is a salad; see Business/imagery.ts.
    const dish = dishPhotoFor(String(product.name ?? ''), String(business.cuisine ?? ''))

    section.items.push({
      ...product,
      photo: dish.photo,
      photoSrcset: dish.photoSrcset,
      photoBlur: dish.photoBlur,
    })

    sections.set(name, section)
  }

  const menu = [...sections.entries()]
    .sort((a, b) => a[1].position - b[1].position)
    .map(([section, value]) => ({ section, items: value.items }))

  const reviews = await db.selectFrom('business_reviews')
    .where('business_id', '=', businessId)
    .where('is_published', '=', 1)
    .orderBy('helpful_count', 'desc')
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  return { business, currency: market.currency, ordersPaused: market.ordersPaused, hours, status, menu, reviews }
}

/**
 * How many businesses are listed at all.
 *
 * The discover page renders the nearest sixty and needs to say what it is a
 * subset of, so the number is asked for rather than inferred from the length
 * of a list that was deliberately cut short.
 */
export async function countBusinesses(): Promise<number> {
  const rows = await db.selectFrom('businesses')
    .where('deleted_at', 'is', null)
    .select(['id'])
    .execute() as Array<{ id: number }>

  return rows.length
}
