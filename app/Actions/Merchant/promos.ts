import { db } from '@stacksjs/database'
import { t } from '../Locale/translate'
import { normalizePromoCode } from '../Order/promo'

/**
 * A restaurant's promo codes, managed by the people who run it.
 *
 * A code is the restaurant's own offer and comes out of its own revenue, so
 * the restaurant is who writes it: a percentage or an amount off the food, an
 * optional minimum order, and an optional number of uses. Codes are switched
 * off, never deleted: an order that used one still points at it.
 */

export interface ManagedPromo {
  id: number
  code: string
  type: 'percentage' | 'fixed_amount'
  /** A percentage, or cents. */
  value: number
  minimumCents: number
  usageLimit: number | null
  used: number
  active: boolean
}

type Answer<T> = { ok: true, data: T } | { ok: false, status: 404 | 409 | 422, reason: string }

async function businessId(slug: string): Promise<number | null> {
  const business = await db.selectFrom('businesses').where('slug', '=', slug).where('deleted_at', 'is', null)
    .select(['id']).executeTakeFirst() as { id: number } | undefined
  return business ? Number(business.id) : null
}

function shape(row: Record<string, unknown>): ManagedPromo {
  return {
    id: Number(row.id),
    code: String(row.code),
    type: row.discount_type === 'percentage' ? 'percentage' : 'fixed_amount',
    value: Number(row.discount_value ?? 0),
    minimumCents: Number(row.min_order_amount ?? 0),
    usageLimit: row.usage_limit == null || Number(row.usage_limit) === 0 ? null : Number(row.usage_limit),
    used: Number(row.usage_count ?? 0),
    active: Number(row.is_active) === 1 && row.status !== 'Expired',
  }
}

export async function managedPromos(slug: string): Promise<ManagedPromo[] | null> {
  const id = await businessId(slug)
  if (id === null)
    return null

  const rows = await db.selectFrom('coupons').where('business_id', '=', id).orderBy('id', 'desc').selectAll()
    .execute() as Array<Record<string, unknown>>
  return rows.map(shape)
}

export async function addManagedPromo(slug: string, body: any): Promise<Answer<ManagedPromo>> {
  const id = await businessId(slug)
  if (id === null)
    return { ok: false, status: 404, reason: t('promos.missing_business') }

  const code = normalizePromoCode(body?.code)
  if (code.length < 3)
    return { ok: false, status: 422, reason: t('promos.code_too_short') }

  const type = body?.type === 'fixed_amount' ? 'fixed_amount' : 'percentage'
  const value = Math.round(Number(body?.value))
  // A code may take the whole bill off, but not more than once over.
  if (!Number.isSafeInteger(value) || value < 1 || (type === 'percentage' ? value > 100 : value > 50_000))
    return { ok: false, status: 422, reason: t('promos.value_invalid') }

  const minimumCents = Math.max(0, Math.min(1_000_000, Math.round(Number(body?.minimumCents ?? 0)) || 0))
  const usageLimit = Math.max(0, Math.min(1_000_000, Math.round(Number(body?.usageLimit ?? 0)) || 0))

  // Codes are unique across the marketplace, so two restaurants cannot both
  // print the same word on a flyer and have it mean two things.
  const taken = await db.selectFrom('coupons').where('code', '=', code).select(['id']).executeTakeFirst()
  if (taken)
    return { ok: false, status: 409, reason: t('promos.code_taken') }

  const uuid = crypto.randomUUID()
  await db.insertInto('coupons').values({
    uuid,
    business_id: id,
    code,
    description: '',
    status: 'Active',
    is_active: 1,
    discount_type: type,
    discount_value: value,
    min_order_amount: minimumCents || null,
    usage_limit: usageLimit || null,
    usage_count: 0,
  } as never).executeTakeFirst()

  const row = await db.selectFrom('coupons').where('uuid', '=', uuid).selectAll().executeTakeFirst() as Record<string, unknown>
  return { ok: true, data: shape(row) }
}

/** Switch a code on or off. It is never removed: past orders name it. */
export async function setManagedPromoActive(slug: string, promoId: number, active: unknown): Promise<Answer<ManagedPromo>> {
  const id = await businessId(slug)
  const row = id === null || !Number.isSafeInteger(promoId)
    ? undefined
    : await db.selectFrom('coupons').where('id', '=', promoId).where('business_id', '=', id).selectAll().executeTakeFirst() as Record<string, unknown> | undefined
  if (!row)
    return { ok: false, status: 404, reason: t('promos.missing') }

  await db.updateTable('coupons').set({ is_active: active ? 1 : 0, status: 'Active' } as never).where('id', '=', promoId).execute()
  return { ok: true, data: shape({ ...row, is_active: active ? 1 : 0, status: 'Active' }) }
}
