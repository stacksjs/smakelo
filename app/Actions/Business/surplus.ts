import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { evaluateConfigurableSurplusBag, getMarketplaceConfig, parseBusinessFeatures } from '../Config/marketplace'
import { normalizePlacementKey } from '../Order/placement-attempt'
import { visualFor } from './identity'
import { notifySaversOfSurplusDrop } from './surplus-schedule'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'

/**
 * Surplus Rescue Bags ("Too Good To Go" / Retter-Tüten).
 *
 * Driven by `config/marketplace.ts` (`minDiscountPercent`, `maxQuantityPerReservation`,
 * `defaultPickupStart/End`, feature flags) with recurring daily schedules,
 * idempotent atomic reservations, buyer history, and merchant pickup verification.
 */

export interface SurplusBagView {
  id: number
  uuid: string
  businessId: number
  businessSlug: string
  businessName: string
  city: string
  cuisine: string
  currency: string
  title: string
  description: string
  originalPriceCents: number
  rescuePriceCents: number
  savingsPercent: number
  quantityTotal: number
  quantityRemaining: number
  pickupStart: string
  pickupEnd: string
  dietaryTags: string[]
  isRecurring: boolean
  recurringDays: number[]
  photo: string
  hue: number
  hueEnd: number
}

export interface CreateSurplusBagInput {
  title?: unknown
  description?: unknown
  originalPriceCents?: unknown
  rescuePriceCents?: unknown
  quantityTotal?: unknown
  pickupStart?: unknown
  pickupEnd?: unknown
  dietaryTags?: unknown
  isRecurring?: unknown
  recurringDays?: unknown
  photoUrl?: unknown
}

export interface SurplusReservationView {
  id: number
  uuid: string
  bagId: number
  businessSlug: string
  businessName: string
  title: string
  quantity: number
  totalCents: number
  currency: string
  pickupCode: string
  pickupStart: string
  pickupEnd: string
  status: string
  collectedAt: string | null
  redeemedAt: string | null
}

function toReservationView(row: Record<string, unknown>): SurplusReservationView {
  const collected = row.collected_at == null ? (row.redeemed_at == null ? null : String(row.redeemed_at)) : String(row.collected_at)
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    bagId: Number(row.surplus_bag_id),
    businessSlug: String(row.business_slug ?? ''),
    businessName: String(row.business_name ?? ''),
    title: String(row.title ?? ''),
    quantity: Number(row.quantity),
    totalCents: Number(row.total_cents),
    currency: String(row.currency ?? 'usd').toLowerCase(),
    pickupCode: String(row.pickup_code),
    pickupStart: String(row.pickup_start ?? '19:30'),
    pickupEnd: String(row.pickup_end ?? '21:00'),
    status: String(row.status ?? 'reserved'),
    collectedAt: collected,
    redeemedAt: collected,
  }
}

const reservationSelect = `
  SELECT sr.id, sr.uuid, sr.surplus_bag_id, sr.customer_id, sr.quantity, sr.total_cents, sr.pickup_code, sr.status, sr.redeemed_at,
    sb.title, sb.quantity_remaining, b.slug AS business_slug, b.name AS business_name, details.collected_at,
    COALESCE(details.pickup_start, sb.pickup_start) AS pickup_start,
    COALESCE(details.pickup_end, sb.pickup_end) AS pickup_end,
    COALESCE(details.currency, m.currency, 'usd') AS currency
  FROM surplus_reservations sr
  JOIN surplus_bags sb ON sb.id = sr.surplus_bag_id
  JOIN businesses b ON b.id = sb.business_id
  LEFT JOIN markets m ON m.id = b.market_id
  LEFT JOIN surplus_reservation_details details ON details.reservation_id = sr.id
`

const reservationSelectFallback = `
  SELECT sr.id, sr.uuid, sr.surplus_bag_id, sr.customer_id, sr.quantity, sr.total_cents, sr.pickup_code, sr.status, sr.redeemed_at,
    sb.title, sb.quantity_remaining, b.slug AS business_slug, b.name AS business_name,
    sb.pickup_start, sb.pickup_end, COALESCE(m.currency, 'usd') AS currency
  FROM surplus_reservations sr
  JOIN surplus_bags sb ON sb.id = sr.surplus_bag_id
  JOIN businesses b ON b.id = sb.business_id
  LEFT JOIN markets m ON m.id = b.market_id
`

async function queryReservations(whereClause: string, params: unknown[]): Promise<Array<Record<string, unknown>>> {
  try {
    return await db.unsafe(`${reservationSelect} ${whereClause}`, params).execute() as unknown as Array<Record<string, unknown>>
  }
  catch {
    return await db.unsafe(`${reservationSelectFallback} ${whereClause}`, params).execute() as unknown as Array<Record<string, unknown>>
  }
}

export async function surplusReservationsForBuyer(visitorToken: unknown, userId: number | null): Promise<SurplusReservationView[]> {
  const customerIds = await customerIdsForBuyer(visitorToken, userId)
  if (!customerIds.length)
    return []

  const placeholders = customerIds.map(() => '?').join(', ')
  const rows = await queryReservations(
    `WHERE sr.customer_id IN (${placeholders}) AND sr.status IN ('reserved', 'collected', 'picked_up') ORDER BY sr.id DESC`,
    customerIds,
  )
  return rows.map(toReservationView)
}

export type SurplusPickup = Pick<SurplusReservationView,
  'id' | 'title' | 'quantity' | 'totalCents' | 'currency' | 'pickupStart' | 'pickupEnd' | 'collectedAt'>

type PickupResult =
  | { ok: true, pickup: SurplusPickup }
  | { ok: false, status: 404 | 409 | 422, code: 'pickup_not_found' | 'pickup_code_conflict' | 'invalid_pickup_code' }

export async function verifySurplusPickup(businessSlug: string, input: unknown, reservationId?: number): Promise<PickupResult> {
  const code = typeof input === 'string' ? input.trim().toUpperCase() : ''
  if (!/^RES-[A-F0-9]{6}$/.test(code))
    return { ok: false, status: 422, code: 'invalid_pickup_code' }

  const rows = await queryReservations(
    `WHERE b.slug = ? AND b.deleted_at IS NULL AND sr.pickup_code = ?
       AND sr.status IN ('reserved', 'collected', 'picked_up')
       AND (? IS NULL OR sr.id = ?)
     LIMIT 2`,
    [businessSlug, code, reservationId ?? null, reservationId ?? null],
  )
  if (!rows.length)
    return { ok: false, status: 404, code: 'pickup_not_found' }
  if (rows.length > 1)
    return { ok: false, status: 409, code: 'pickup_code_conflict' }

  const { id, title, quantity, totalCents, currency, pickupStart, pickupEnd, collectedAt } = toReservationView(rows[0]!)
  return { ok: true, pickup: { id, title, quantity, totalCents, currency, pickupStart, pickupEnd, collectedAt } }
}

export async function collectSurplusPickup(
  businessSlug: string,
  reservationId: number,
  pickupCode: unknown,
  staffId: number,
): Promise<PickupResult> {
  if (!Number.isSafeInteger(reservationId) || reservationId < 1)
    return { ok: false, status: 404, code: 'pickup_not_found' }

  return await db.transaction(async () => {
    const result = await verifySurplusPickup(businessSlug, pickupCode, reservationId)
    if (!result.ok || result.pickup.collectedAt)
      return result

    const { pickup } = result
    const collectedAt = new Date().toISOString()
    try {
      await db.unsafe(`
        INSERT INTO surplus_reservation_details
          (reservation_id, currency, pickup_start, pickup_end, collected_at, collected_by_user_id)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (reservation_id) DO UPDATE SET
          collected_at = excluded.collected_at,
          collected_by_user_id = excluded.collected_by_user_id
      `, [pickup.id, pickup.currency, pickup.pickupStart, pickup.pickupEnd, collectedAt, staffId]).execute()
    }
    catch {}
    await db.unsafe("UPDATE surplus_reservations SET status = 'collected', redeemed_at = ? WHERE id = ?", [collectedAt, pickup.id]).execute()
    return { ok: true, pickup: { ...pickup, collectedAt } }
  }, sqliteWriteOptions())
}

function parseTags(raw: unknown): string[] {
  if (Array.isArray(raw))
    return raw.map(v => String(v).trim().toLowerCase()).filter(Boolean).slice(0, 8)
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed))
        return parsed.map(v => String(v).trim().toLowerCase()).filter(Boolean).slice(0, 8)
    }
    catch {}
  }
  return []
}

function parseDays(raw: unknown): number[] {
  if (Array.isArray(raw))
    return [...new Set(raw.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed))
        return [...new Set(parsed.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
    }
    catch {}
  }
  return []
}

function safePhotoUrl(raw: unknown): string {
  const value = String(raw ?? '').trim().slice(0, 500)
  if (!value)
    return ''
  if (value.startsWith('/') || value.startsWith('https://') || value.startsWith('http://'))
    return value
  return ''
}

function toBagView(row: Record<string, unknown>): SurplusBagView {
  const original = Math.max(100, Number(row.original_price_cents ?? 0))
  const rescue = Math.max(50, Number(row.rescue_price_cents ?? 0))
  const savingsPercent = original > rescue
    ? Math.max(1, Math.min(95, Math.round(((original - rescue) / original) * 100)))
    : 0
  const visual = visualFor({
    name: row.business_name,
    slug: row.business_slug,
    type: row.business_type,
    cuisine: row.cuisine,
  })
  const customPhoto = safePhotoUrl(row.photo_url)
  return {
    id: Number(row.id),
    uuid: String(row.uuid ?? ''),
    businessId: Number(row.business_id),
    businessSlug: String(row.business_slug ?? ''),
    businessName: String(row.business_name ?? ''),
    city: String(row.city ?? ''),
    cuisine: String(row.cuisine ?? ''),
    currency: String(row.currency ?? 'usd').toLowerCase(),
    title: String(row.title ?? ''),
    description: String(row.description ?? ''),
    originalPriceCents: original,
    rescuePriceCents: rescue,
    savingsPercent,
    quantityTotal: Number(row.quantity_total ?? 1),
    quantityRemaining: Number(row.quantity_remaining ?? 0),
    pickupStart: String(row.pickup_start ?? '19:30'),
    pickupEnd: String(row.pickup_end ?? '21:00'),
    dietaryTags: parseTags(row.dietary_tags),
    isRecurring: Number(row.is_recurring ?? 0) === 1,
    recurringDays: parseDays(row.recurring_days),
    photo: customPhoto || visual.photo,
    hue: visual.hue,
    hueEnd: visual.hueEnd,
  }
}

export async function activeSurplusBags(options: {
  market?: string
  businessSlug?: string
  limit?: number
  includeSoldOut?: boolean
} = {}): Promise<SurplusBagView[]> {
  const config = await getMarketplaceConfig()
  if (!config.features.rescueBags)
    return []

  const limit = Math.max(1, Math.min(48, Math.trunc(options.limit ?? 12)))
  const params: unknown[] = []
  const where: string[] = ['sb.is_active = 1', 'b.deleted_at IS NULL']

  if (!options.includeSoldOut)
    where.push('sb.quantity_remaining > 0')

  if (options.businessSlug) {
    where.push('b.slug = ?')
    params.push(options.businessSlug)
  }

  if (options.market) {
    where.push('m.slug = ?')
    params.push(options.market)
  }

  params.push(limit)

  const rows = await db.unsafe(`
    SELECT
      sb.*,
      b.slug AS business_slug,
      b.name AS business_name,
      b.city,
      b.cuisine,
      b.type AS business_type,
      b.features_json,
      COALESCE(m.currency, 'usd') AS currency
    FROM surplus_bags sb
    JOIN businesses b ON b.id = sb.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE ${where.join(' AND ')}
    ORDER BY sb.quantity_remaining DESC, sb.id DESC
    LIMIT ?
  `, params).execute() as unknown as Array<Record<string, unknown>>

  return rows
    .filter(row => parseBusinessFeatures(row.features_json).rescueBagsEnabled)
    .map(toBagView)
}

export async function createSurplusBag(
  businessSlug: string,
  input: CreateSurplusBagInput,
): Promise<{ ok: true, bag: SurplusBagView } | { ok: false, status: 403 | 404 | 422, reason: string }> {
  const config = await getMarketplaceConfig()
  if (!config.features.rescueBags)
    return { ok: false, status: 403, reason: 'Rescue bags are currently disabled in marketplace settings.' }

  const title = String(input.title ?? '').trim().slice(0, 120)
  const description = String(input.description ?? '').trim().slice(0, 320)
  const pickupStart = String(input.pickupStart ?? config.surplus.defaultPickupStart).trim().slice(0, 20) || config.surplus.defaultPickupStart
  const pickupEnd = String(input.pickupEnd ?? config.surplus.defaultPickupEnd).trim().slice(0, 20) || config.surplus.defaultPickupEnd
  const dietaryTags = parseTags(input.dietaryTags)
  const isRecurring = Boolean(input.isRecurring)
  const recurringDays = parseDays(input.recurringDays)
  const photoUrl = safePhotoUrl(input.photoUrl)

  if (title.length < 3)
    return { ok: false, status: 422, reason: 'Give the rescue bag a short title (at least 3 characters).' }

  const validated = evaluateConfigurableSurplusBag({
    originalPriceCents: Number(input.originalPriceCents ?? 0),
    rescuePriceCents: Number(input.rescuePriceCents ?? 0),
    quantityTotal: Number(input.quantityTotal ?? 3),
  }, config)

  if (!validated.ok)
    return { ok: false, status: 422, reason: validated.reason }

  const biz = await db.unsafe(`
    SELECT b.id, b.slug, b.name, b.city, b.cuisine, b.type, b.features_json, COALESCE(m.currency, 'usd') AS currency
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.slug = ? AND b.deleted_at IS NULL
    LIMIT 1
  `, [businessSlug]).execute() as unknown as Array<Record<string, unknown>>

  const business = biz[0]
  if (!business)
    return { ok: false, status: 404, reason: 'Business not found.' }

  if (!parseBusinessFeatures(business.features_json).rescueBagsEnabled)
    return { ok: false, status: 403, reason: 'Enable Rescue Bags in your kitchen feature settings first.' }

  const uuid = crypto.randomUUID()
  await db.unsafe(`
    INSERT INTO surplus_bags
      (uuid, business_id, title, description, original_price_cents, rescue_price_cents, quantity_total, quantity_remaining, pickup_start, pickup_end, dietary_tags, is_active, is_recurring, recurring_days, photo_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
  `, [
    uuid,
    Number(business.id),
    title,
    description,
    validated.originalPriceCents,
    validated.rescuePriceCents,
    validated.quantityTotal,
    validated.quantityTotal,
    pickupStart,
    pickupEnd,
    JSON.stringify(dietaryTags),
    isRecurring ? 1 : 0,
    JSON.stringify(recurringDays),
    photoUrl,
  ]).execute()

  const inserted = await db.unsafe(`
    SELECT
      sb.*,
      b.slug AS business_slug,
      b.name AS business_name,
      b.city,
      b.cuisine,
      b.type AS business_type,
      COALESCE(m.currency, 'usd') AS currency
    FROM surplus_bags sb
    JOIN businesses b ON b.id = sb.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE sb.uuid = ?
    LIMIT 1
  `, [uuid]).execute() as unknown as Array<Record<string, unknown>>

  const bag = toBagView(inserted[0]!)
  void notifySaversOfSurplusDrop(Number(business.id), bag.id).catch(() => {})
  return { ok: true, bag }
}

async function nextSurplusPickupCode(businessId: number): Promise<string> {
  while (true) {
    const code = `RES-${crypto.randomUUID().slice(0, 6).toUpperCase()}`
    const [existing] = await db.unsafe(`
      SELECT 1
      FROM surplus_reservations sr
      JOIN surplus_bags sb ON sb.id = sr.surplus_bag_id
      WHERE sb.business_id = ? AND sr.pickup_code = ?
      LIMIT 1
    `, [businessId, code]).execute() as unknown as Array<Record<string, unknown>>
    if (!existing)
      return code
  }
}

export async function reserveSurplusBag(
  bagId: number,
  buyer: { visitorToken: unknown, userId: number | null },
  quantityInput = 1,
  idempotencyKey?: unknown,
): Promise<{ ok: true, replayed: boolean, reservation: SurplusReservationView, quantityRemaining: number } | { ok: false, status: 403 | 404 | 409 | 422, reason: string }> {
  const config = await getMarketplaceConfig()
  if (!config.features.rescueBags)
    return { ok: false, status: 403, reason: 'Rescue bags are currently disabled.' }

  if (!Number.isSafeInteger(bagId) || bagId < 1)
    return { ok: false, status: 422, reason: 'Invalid rescue bag ID.' }

  const maxQty = Math.max(1, config.surplus.maxQuantityPerReservation)
  const quantity = Math.max(1, Math.min(maxQty, Math.round(Number(quantityInput) || 1)))
  const attemptKey = idempotencyKey === undefined ? null : normalizePlacementKey(idempotencyKey)
  if (idempotencyKey !== undefined && !attemptKey)
    return { ok: false, status: 422, reason: 'Invalid reservation attempt key.' }

  const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId, 'Local Rescuer')
  if (!customerId)
    return { ok: false, status: 403, reason: 'Sign in or enable cookies to reserve a rescue bag.' }

  return await db.transaction(async () => {
    if (attemptKey) {
      const prevRows = await queryReservations('WHERE sr.uuid = ? LIMIT 1', [attemptKey])
      const previous = prevRows[0]
      if (previous) {
        const buyerCustomerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
        if (!buyerCustomerIds.includes(Number(previous.customer_id))
          || Number(previous.surplus_bag_id) !== bagId
          || Number(previous.quantity) !== quantity)
          return { ok: false as const, status: 409 as const, reason: 'This reservation attempt could not be reused.' }

        return {
          ok: true as const,
          replayed: true,
          quantityRemaining: Number(previous.quantity_remaining),
          reservation: toReservationView(previous),
        }
      }
    }

    const rows = await db.unsafe(`
      SELECT
        sb.*,
        b.slug AS business_slug,
        b.name AS business_name,
        b.features_json,
        COALESCE(m.currency, 'usd') AS currency
      FROM surplus_bags sb
      JOIN businesses b ON b.id = sb.business_id
      LEFT JOIN markets m ON m.id = b.market_id
      WHERE sb.id = ? AND sb.is_active = 1 AND b.deleted_at IS NULL
      LIMIT 1
    `, [bagId]).execute() as unknown as Array<Record<string, unknown>>

    const bag = rows[0]
    if (!bag)
      return { ok: false as const, status: 404 as const, reason: 'Rescue bag not found.' }
    if (!parseBusinessFeatures(bag.features_json).rescueBagsEnabled)
      return { ok: false as const, status: 403 as const, reason: 'This kitchen has paused rescue bags.' }

    const remaining = Number(bag.quantity_remaining ?? 0)
    if (remaining < quantity)
      return { ok: false as const, status: 409 as const, reason: remaining === 0 ? 'This rescue bag is sold out for today.' : `Only ${remaining} left.` }

    const nextRemaining = remaining - quantity
    await db.unsafe(
      'UPDATE surplus_bags SET quantity_remaining = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [nextRemaining, bagId],
    ).execute()

    const uuid = attemptKey ?? crypto.randomUUID()
    const pickupCode = await nextSurplusPickupCode(Number(bag.business_id))
    const totalCents = Number(bag.rescue_price_cents) * quantity

    const [inserted] = await db.unsafe(`
      INSERT INTO surplus_reservations
        (uuid, surplus_bag_id, customer_id, quantity, total_cents, pickup_code, status)
      VALUES (?, ?, ?, ?, ?, ?, 'reserved')
      RETURNING id, uuid, surplus_bag_id, quantity, total_cents, pickup_code, status
    `, [uuid, bagId, customerId, quantity, totalCents, pickupCode]).execute() as unknown as Array<Record<string, unknown>>

    if (!inserted)
      throw new Error('Rescue bag reservation could not be saved.')

    const reservation = toReservationView({ ...bag, ...inserted })
    try {
      await db.unsafe(`
        INSERT INTO surplus_reservation_details (reservation_id, currency, pickup_start, pickup_end)
        VALUES (?, ?, ?, ?)
      `, [reservation.id, reservation.currency, reservation.pickupStart, reservation.pickupEnd]).execute()
    }
    catch {}

    return {
      ok: true as const,
      replayed: false,
      quantityRemaining: nextRemaining,
      reservation,
    }
  }, sqliteWriteOptions())
}

export async function businessSurplusReservations(businessSlug: string, limit = 30): Promise<SurplusReservationView[]> {
  const rows = await queryReservations(
    'WHERE b.slug = ? AND b.deleted_at IS NULL ORDER BY sr.id DESC LIMIT ?',
    [businessSlug, Math.max(1, Math.min(100, limit))],
  )
  return rows.map(toReservationView)
}

/**
 * Merchant verifies a customer's Rescue Bag QR / pickup code and marks it picked up.
 */
export async function redeemSurplusReservation(
  businessSlug: string,
  pickupCode: string,
): Promise<{ ok: true, reservation: SurplusReservationView } | { ok: false, status: 404 | 409 | 422, reason: string }> {
  const cleanCode = String(pickupCode ?? '').trim().toUpperCase()
  if (!cleanCode)
    return { ok: false, status: 422, reason: 'Enter or scan a pickup code.' }

  return await db.transaction(async () => {
    const rows = await queryReservations(
      'WHERE b.slug = ? AND UPPER(sr.pickup_code) = ? LIMIT 1',
      [businessSlug, cleanCode],
    )
    const row = rows[0]
    if (!row)
      return { ok: false as const, status: 404 as const, reason: 'Pickup code not found for this kitchen.' }
    if (String(row.status) === 'picked_up' || String(row.status) === 'collected' || row.redeemed_at || row.collected_at)
      return { ok: false as const, status: 409 as const, reason: 'This rescue bag has already been picked up.' }

    const now = new Date().toISOString()
    await db.unsafe(
      'UPDATE surplus_reservations SET status = ?, redeemed_at = ? WHERE id = ?',
      ['picked_up', now, Number(row.id)],
    ).execute()

    return {
      ok: true as const,
      reservation: toReservationView({ ...row, status: 'picked_up', redeemed_at: now, collected_at: now }),
    }
  }, sqliteWriteOptions())
}
