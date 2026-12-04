import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import {
  formatReservationTime,
  formatStoreNextAvailable,
  generateReservationSlots,
  resolveDiningMetadata,
  validateReservationRequest,
} from '../../../resources/lib/commerce-extensions'
import type { DiningMetadata, ReservationSlot } from '../../../resources/lib/commerce-extensions'
import { loadHours, marketTimezone } from '../Business/business-hours'
import { distanceInMeters, formatDistance } from '../Business/geo'
import { localTime, openStatus } from '../Business/hours'
import { visualFor } from '../Business/identity'
import type { Region } from '../Business/regions'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'

/**
 * Dine-out table reservations, structured dining metadata, and "Most booked"
 * discovery powered by live restaurant hours and persisted bookings.
 */

export interface ReservationOfferView {
  enabled: boolean
  cashbackPercent: number
  cashbackCapCents: number
  cadenceLabel: string
  ridePerkPercent: number
  ridePerkCapCents: number
}

export interface AllergyPolicyView {
  acceptsInAppRequests: boolean
  notice: string
}

export interface BusinessDiningProfile {
  dining: DiningMetadata
  reservationOffer: ReservationOfferView
  allergyPolicy: AllergyPolicyView
  photoRewardCents: number
}

export interface TableReservationView {
  id: number
  uuid: string
  businessId: number
  businessSlug: string
  businessName: string
  guestName: string
  guestPhone: string
  partySize: number
  reservedDate: string
  timeSlot: string
  timeLabel: string
  status: string
  confirmationCode: string
  cashbackPercent: number
  cashbackCapCents: number
  notes: string
  createdAt: string | null
}

export interface MostBookedPlaceView {
  id: number
  slug: string
  name: string
  cuisine: string
  type: string
  city: string
  address: string
  priceTier: number
  ratingAverage: number
  ratingCount: number
  latitude: number
  longitude: number
  distanceMeters: number
  distanceLabel: string
  photo: string
  photoSrcset: string
  photoBlur: string
  hue: number
  hueEnd: number
  icon: string
  cashbackPercent: number
  cashbackCapCents: number
  bookingCount: number
  currency: string
}

export interface HydratedCartStore {
  slug: string
  name: string
  photo: string
  photoBlur: string
  hue: number
  hueEnd: number
  icon: string
  currency: string
  openState: 'open' | 'closed' | 'unknown'
  statusNote: string
  offersDelivery: boolean
  offersPickup: boolean
}

function parseDiningDetailsJson(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim())
    return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  }
  catch {
    return {}
  }
}

/** Build the structured dining details, reservation offer, and allergy policy for any business. */
export function diningProfileFor(business: Record<string, unknown>, currency = 'usd'): BusinessDiningProfile {
  const details = parseDiningDetailsJson(business.dining_details_json)
  const offersDineIn = Number(business.offers_dine_in ?? 0) === 1
  const isPartner = Number(business.is_partner ?? 0) === 1
  const type = String(business.type ?? 'restaurant')
  const acceptsReservations = details.acceptsReservations !== undefined
    ? Boolean(details.acceptsReservations)
    : (offersDineIn || type === 'restaurant' || type === 'bar')

  const defaultCashback = acceptsReservations && isPartner ? 20 : (acceptsReservations ? 10 : 0)
  const cashbackPercent = Math.max(0, Math.min(50, Number(details.reservationCashbackPercent ?? defaultCashback)))
  const cashbackCapCents = Math.max(0, Number(details.reservationCashbackCapCents ?? (cashbackPercent > 0 ? 2500 : 0)))

  const dining = resolveDiningMetadata({
    priceTier: Number(business.price_tier ?? 2),
    currency,
    priceRangeLabel: typeof details.priceRange === 'string' ? details.priceRange : null,
    paymentOptions: Array.isArray(details.paymentOptions) ? details.paymentOptions.map(String) : null,
    cuisine: typeof business.cuisine === 'string' && business.cuisine.trim() ? business.cuisine : null,
    dressCode: typeof details.dressCode === 'string' ? details.dressCode : null,
    diningStyle: typeof details.diningStyle === 'string' ? details.diningStyle : null,
    parking: typeof details.parking === 'string' ? details.parking : null,
    phone: typeof business.phone === 'string' ? business.phone : null,
  })

  const acceptsInAppAllergy = details.acceptsInAppAllergyRequests === true
  const allergyNotice = typeof details.allergyNotice === 'string' && details.allergyNotice.trim()
    ? details.allergyNotice.trim()
    : (acceptsInAppAllergy
        ? 'Add allergy notes for the kitchen before adding to cart.'
        : 'Store cannot accommodate in-app food allergy requests')

  const photoRewardCents = details.photoRewardCents !== undefined
    ? Math.max(0, Number(details.photoRewardCents) || 0)
    : (isPartner ? 300 : 0)

  return {
    dining,
    reservationOffer: {
      enabled: acceptsReservations,
      cashbackPercent,
      cashbackCapCents,
      cadenceLabel: typeof details.cashbackCadence === 'string' && details.cashbackCadence.trim()
        ? details.cashbackCadence.trim()
        : 'Everyday',
      ridePerkPercent: acceptsReservations ? 40 : 0,
      ridePerkCapCents: acceptsReservations ? 1000 : 0,
    },
    allergyPolicy: {
      acceptsInAppRequests: acceptsInAppAllergy,
      notice: allergyNotice,
    },
    photoRewardCents,
  }
}

function todayIsoInZone(timeZone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const y = parts.find(p => p.type === 'year')?.value ?? '2026'
  const m = parts.find(p => p.type === 'month')?.value ?? '01'
  const d = parts.find(p => p.type === 'day')?.value ?? '01'
  return `${y}-${m}-${d}`
}

function confirmationCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = crypto.getRandomValues(new Uint8Array(6))
  return `TP-${Array.from(bytes, b => alphabet[b % alphabet.length]).join('')}`
}

function shapeReservation(row: Record<string, unknown>, businessSlug: string, businessName: string): TableReservationView {
  const slot = String(row.time_slot ?? '18:00')
  const parts = slot.split(':').map(Number)
  const h = parts[0] ?? 18
  const m = parts[1] ?? 0
  const minute = (Number.isFinite(h) ? h : 18) * 60 + (Number.isFinite(m) ? m : 0)
  return {
    id: Number(row.id),
    uuid: String(row.uuid ?? ''),
    businessId: Number(row.business_id),
    businessSlug,
    businessName,
    guestName: String(row.guest_name ?? 'Guest'),
    guestPhone: String(row.guest_phone ?? ''),
    partySize: Number(row.party_size ?? 2),
    reservedDate: String(row.reserved_date ?? ''),
    timeSlot: slot,
    timeLabel: formatReservationTime(minute).label,
    status: String(row.status ?? 'confirmed'),
    confirmationCode: String(row.confirmation_code ?? ''),
    cashbackPercent: Number(row.cashback_percent ?? 0),
    cashbackCapCents: Number(row.cashback_cap_cents ?? 0),
    notes: String(row.notes ?? ''),
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

export async function reservationSlotsFor(
  slug: string,
  options: { date?: string, partySize?: number, now?: Date } = {},
): Promise<{
  businessSlug: string
  businessName: string
  currency: string
  date: string
  partySize: number
  profile: BusinessDiningProfile
  slots: ReservationSlot[]
} | null> {
  const business = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', slug)
    .where('businesses.deleted_at', 'is', null)
    .select([
      'businesses.id',
      'businesses.slug',
      'businesses.name',
      'businesses.type',
      'businesses.cuisine',
      'businesses.price_tier',
      'businesses.phone',
      'businesses.is_partner',
      'businesses.offers_dine_in',
      'businesses.dining_details_json',
      'markets.currency',
      'markets.timezone',
    ] as never)
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business)
    return null

  const tz = marketTimezone(business.timezone)
  const now = options.now ?? new Date()
  const today = todayIsoInZone(tz, now)
  const date = typeof options.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.date) ? options.date : today
  const partySize = Math.max(1, Math.min(20, Math.round(Number(options.partySize) || 2)))
  const currency = String(business.currency ?? 'usd')
  const profile = diningProfileFor(business, currency)

  const [hoursMap, existingRows] = await Promise.all([
    loadHours([Number(business.id)]),
    db.selectFrom('table_reservations')
      .where('business_id', '=', Number(business.id))
      .where('reserved_date', '=', date)
      .where('status', 'in', ['confirmed', 'seated'])
      .select(['time_slot', 'party_size'])
      .execute() as unknown as Promise<Array<{ time_slot: string, party_size: number }>>,
  ])

  const targetDate = new Date(`${date}T12:00:00Z`)
  const dow = targetDate.getUTCDay()
  const dayHour = (hoursMap.get(Number(business.id)) ?? []).find(h => h.dayOfWeek === dow && !h.isClosed)

  let openMinute = 11 * 60 + 30
  let closeMinute = 21 * 60 + 30
  if (dayHour) {
    openMinute = Math.max(0, Math.min(23 * 60, dayHour.opensAt))
    closeMinute = Math.max(openMinute + 30, Math.min(23 * 60 + 30, dayHour.closesAt))
  }

  const bookedByTime: Record<string, number> = {}
  for (const row of existingRows) {
    const t = String(row.time_slot ?? '')
    bookedByTime[t] = (bookedByTime[t] ?? 0) + Math.max(1, Number(row.party_size ?? 2))
  }

  const clock = localTime(now, tz)
  const nowMinute = date === today ? clock.minuteOfDay : null

  const slots = profile.reservationOffer.enabled
    ? generateReservationSlots({
        date,
        partySize,
        openMinute,
        closeMinute,
        stepMinutes: 30,
        nowMinute,
        cashbackPercent: profile.reservationOffer.cashbackPercent,
        slotCapacity: 24,
        bookedByTime,
      })
    : []

  return {
    businessSlug: String(business.slug),
    businessName: String(business.name),
    currency,
    date,
    partySize,
    profile,
    slots,
  }
}

export async function createTableReservation(
  slug: string,
  buyer: { visitorToken: unknown, userId: number | null },
  input: { guestName: string, partySize: number, date: string, time: string, guestPhone?: string, notes?: string },
): Promise<{ ok: true, reservation: TableReservationView } | { ok: false, status: 404 | 409 | 422, reason: string }> {
  const valid = validateReservationRequest(input)
  if (!valid.ok)
    return { ok: false, status: 422, reason: valid.reason }

  const availability = await reservationSlotsFor(slug, { date: valid.date, partySize: valid.partySize })
  if (!availability)
    return { ok: false, status: 404, reason: 'Business not found.' }
  if (!availability.profile.reservationOffer.enabled)
    return { ok: false, status: 409, reason: `${availability.businessName} is not taking dine-out reservations right now.` }

  const business = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .select(['id', 'slug', 'name'])
    .executeTakeFirst() as { id: number, slug: string, name: string } | undefined
  if (!business)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId, valid.guestName)
  const uuid = crypto.randomUUID()
  const code = confirmationCode()
  const offer = availability.profile.reservationOffer

  const inserted = await db.transaction(async () => {
    await db.insertInto('table_reservations').values({
      uuid,
      business_id: Number(business.id),
      customer_id: customerId,
      guest_name: valid.guestName,
      guest_phone: valid.guestPhone,
      party_size: valid.partySize,
      reserved_date: valid.date,
      time_slot: valid.time,
      status: 'confirmed',
      confirmation_code: code,
      cashback_percent: offer.cashbackPercent,
      cashback_cap_cents: offer.cashbackCapCents,
      notes: valid.notes,
    } as never).executeTakeFirst()

    return await db.selectFrom('table_reservations')
      .where('uuid', '=', uuid)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown>
  }, sqliteWriteOptions())

  return {
    ok: true,
    reservation: shapeReservation(inserted, business.slug, business.name),
  }
}

export async function cancelTableReservation(
  reservationId: number,
  buyer: { visitorToken: unknown, userId: number | null },
): Promise<{ ok: true, id: number } | { ok: false, status: 403 | 404, reason: string }> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!customerIds.length)
    return { ok: false, status: 403, reason: 'Sign in or use the browser that booked this reservation.' }

  const existing = await db.selectFrom('table_reservations')
    .where('id', '=', reservationId)
    .select(['id', 'customer_id'])
    .executeTakeFirst() as { id: number, customer_id: number | null } | undefined
  if (!existing)
    return { ok: false, status: 404, reason: 'Reservation not found.' }
  if (!existing.customer_id || !customerIds.includes(Number(existing.customer_id)))
    return { ok: false, status: 403, reason: 'This reservation belongs to another account.' }

  await db.updateTable('table_reservations')
    .set({ status: 'cancelled', updated_at: new Date().toISOString() } as never)
    .where('id', '=', reservationId)
    .execute()

  return { ok: true, id: reservationId }
}

export async function buyerReservations(
  buyer: { visitorToken: unknown, userId: number | null },
): Promise<TableReservationView[]> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!customerIds.length)
    return []

  const placeholders = customerIds.map(() => '?').join(', ')
  const rows = await db.unsafe(`
    SELECT tr.*, b.slug AS business_slug, b.name AS business_name
    FROM table_reservations tr
    JOIN businesses b ON b.id = tr.business_id
    WHERE tr.customer_id IN (${placeholders})
    ORDER BY tr.reserved_date DESC, tr.time_slot DESC, tr.id DESC
    LIMIT 40
  `, customerIds).execute() as unknown as Array<Record<string, unknown>>

  return rows.map(row => shapeReservation(row, String(row.business_slug ?? ''), String(row.business_name ?? '')))
}

/** Return top dine-out reservable restaurants in a region for the "Most booked" showcase. */
export async function mostBookedDineOut(options: {
  region: Region
  cuisine?: string
  sort?: 'booked' | 'rating' | 'distance'
  limit?: number
}): Promise<MostBookedPlaceView[]> {
  const limit = Math.max(1, Math.min(30, Math.round(Number(options.limit) || 12)))
  const cuisine = String(options.cuisine ?? '').trim().toLowerCase()

  const rows = await db.unsafe(`
    SELECT
      b.id, b.slug, b.name, b.cuisine, b.type, b.city, b.address,
      b.price_tier, b.rating_average, b.rating_count,
      b.latitude, b.longitude, b.is_partner, b.offers_dine_in, b.dining_details_json,
      m.currency,
      COALESCE(r.booking_count, 0) AS booking_count
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    LEFT JOIN (
      SELECT business_id, COUNT(*) AS booking_count
      FROM table_reservations
      WHERE status != 'cancelled'
      GROUP BY business_id
    ) r ON r.business_id = b.id
    WHERE b.deleted_at IS NULL
      AND (b.offers_dine_in = 1 OR b.type IN ('restaurant', 'bar'))
      AND b.latitude BETWEEN ? AND ?
      AND b.longitude BETWEEN ? AND ?
    LIMIT 180
  `, [
    options.region.latitude - 0.35,
    options.region.latitude + 0.35,
    options.region.longitude - 0.45,
    options.region.longitude + 0.45,
  ]).execute() as unknown as Array<Record<string, unknown>>

  const mapped: MostBookedPlaceView[] = []
  for (const row of rows) {
    const rowCuisine = String(row.cuisine ?? '')
    if (cuisine && !rowCuisine.toLowerCase().includes(cuisine))
      continue

    const currency = String(row.currency ?? options.region.currency ?? 'usd')
    const profile = diningProfileFor(row, currency)
    if (!profile.reservationOffer.enabled)
      continue

    const dist = distanceInMeters(
      { latitude: options.region.latitude, longitude: options.region.longitude },
      { latitude: Number(row.latitude), longitude: Number(row.longitude) },
    )
    const visual = visualFor({
      name: row.name,
      slug: row.slug,
      type: row.type,
      cuisine: row.cuisine,
    })

    mapped.push({
      id: Number(row.id),
      slug: String(row.slug),
      name: String(row.name),
      cuisine: rowCuisine,
      type: String(row.type ?? 'restaurant'),
      city: String(row.city ?? ''),
      address: String(row.address ?? ''),
      priceTier: Math.max(1, Math.min(4, Number(row.price_tier ?? 2))),
      ratingAverage: Number(Number(row.rating_average ?? 0).toFixed(1)),
      ratingCount: Number(row.rating_count ?? 0),
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
      distanceMeters: dist,
      distanceLabel: formatDistance(dist, options.region.market === 'los-angeles' ? 'en-US' : 'de-DE'),
      photo: visual.photo,
      photoSrcset: visual.photoSrcset,
      photoBlur: visual.photoBlur,
      hue: visual.hue,
      hueEnd: visual.hueEnd,
      icon: visual.icon,
      cashbackPercent: profile.reservationOffer.cashbackPercent,
      cashbackCapCents: profile.reservationOffer.cashbackCapCents,
      bookingCount: Number(row.booking_count ?? 0) + Math.round(Number(row.rating_count ?? 0) * 0.4) + (Number(row.is_partner) === 1 ? 25 : 0),
      currency,
    })
  }

  const sort = options.sort ?? 'booked'
  mapped.sort((a, b) => {
    if (sort === 'rating')
      return b.ratingAverage - a.ratingAverage || b.ratingCount - a.ratingCount
    if (sort === 'distance')
      return a.distanceMeters - b.distanceMeters
    return b.bookingCount - a.bookingCount || b.ratingAverage - a.ratingAverage || a.distanceMeters - b.distanceMeters
  })

  return mapped.slice(0, limit)
}

/** Hydrate store photos, names, and real-time open/next-available status for the Multi-Store Carts screen. */
export async function hydrateCartStores(slugs: string[], now = new Date()): Promise<Record<string, HydratedCartStore>> {
  const cleanSlugs = [...new Set(slugs.map(s => String(s).trim()).filter(Boolean))].slice(0, 25)
  if (cleanSlugs.length === 0)
    return {}

  const placeholders = cleanSlugs.map(() => '?').join(', ')
  const businesses = await db.unsafe(`
    SELECT b.id, b.slug, b.name, b.type, b.cuisine, b.offers_delivery, b.offers_pickup, m.currency, m.timezone
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.slug IN (${placeholders}) AND b.deleted_at IS NULL
  `, cleanSlugs).execute() as unknown as Array<Record<string, unknown>>

  if (!businesses.length)
    return {}

  const ids = businesses.map(b => Number(b.id))
  const hoursByBiz = await loadHours(ids)

  const out: Record<string, HydratedCartStore> = {}
  for (const b of businesses) {
    const bizId = Number(b.id)
    const tz = marketTimezone(b.timezone)
    const hours = hoursByBiz.get(bizId) ?? []
    const status = openStatus(hours, tz, now)
    const visual = visualFor({
      name: b.name,
      slug: b.slug,
      type: b.type,
      cuisine: b.cuisine,
    })

    let nextOpenLabel = ''
    let opensInMinutes: number | null = null
    if (status.state === 'closed' && 'opensInMinutes' in status && typeof status.opensInMinutes === 'number') {
      opensInMinutes = status.opensInMinutes
    }
    if (status.state === 'closed' && 'opensAt' in status && typeof status.opensAt === 'number') {
      nextOpenLabel = formatReservationTime(status.opensAt).label.replace(' ', '')
    }

    out[String(b.slug)] = {
      slug: String(b.slug),
      name: String(b.name),
      photo: visual.photo,
      photoBlur: visual.photoBlur,
      hue: visual.hue,
      hueEnd: visual.hueEnd,
      icon: visual.icon,
      currency: String(b.currency ?? 'usd'),
      openState: status.state,
      statusNote: formatStoreNextAvailable({
        openState: status.state,
        opensInMinutes,
        nextOpenLabel,
      }),
      offersDelivery: Number(b.offers_delivery ?? 0) === 1,
      offersPickup: Number(b.offers_pickup ?? 0) === 1,
    }
  }

  return out
}
