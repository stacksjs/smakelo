import type { Discount } from './pricing'
import { db } from '@stacksjs/database'
import { t } from '../Locale/translate'

/**
 * A promo code, checked before anything is priced with it.
 *
 * A code is one restaurant's offer. It is looked up for that restaurant and
 * no other, so a code from a pizzeria takes nothing off a burrito, and a code
 * with no restaurant behind it is not honoured at all: what it took off would
 * have nobody to come out of.
 */

export interface Promo {
  couponId: number
  /** As the restaurant wrote it, for the receipt. */
  code: string
  discount: Discount
}

export type PromoAnswer = { ok: true, promo: Promo | null } | { ok: false, reason: string }

/** A code as typed: trimmed, upper-cased, and only what a code can contain. */
export function normalizePromoCode(value: unknown): string {
  return typeof value === 'string' ? value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40) : ''
}

export async function resolvePromo(code: unknown, businessId: number, subtotalCents: number, now = new Date()): Promise<PromoAnswer> {
  const wanted = normalizePromoCode(code)
  if (!wanted)
    return { ok: true, promo: null }

  const coupon = await db.selectFrom('coupons')
    .where('business_id', '=', businessId)
    .where('code', '=', wanted)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!coupon || Number(coupon.is_active) !== 1 || coupon.status === 'Expired')
    return { ok: false, reason: t('checkout.promo_unknown') }

  const starts = coupon.start_date ? Date.parse(String(coupon.start_date)) : Number.NaN
  const ends = coupon.end_date ? Date.parse(String(coupon.end_date)) : Number.NaN
  if ((Number.isFinite(starts) && now.valueOf() < starts) || (Number.isFinite(ends) && now.valueOf() > ends))
    return { ok: false, reason: t('checkout.promo_expired') }

  const limit = Number(coupon.usage_limit ?? 0)
  if (limit > 0 && Number(coupon.usage_count ?? 0) >= limit)
    return { ok: false, reason: t('checkout.promo_used_up') }

  const minimum = Number(coupon.min_order_amount ?? 0)
  if (minimum > 0 && subtotalCents < minimum) {
    return {
      ok: false,
      reason: t('checkout.promo_minimum', { amount: (minimum / 100).toFixed(2) }),
    }
  }

  const type = coupon.discount_type === 'percentage' ? 'percentage' : 'fixed_amount'
  const value = Number(coupon.discount_value ?? 0)
  if (!(value > 0))
    return { ok: false, reason: t('checkout.promo_unknown') }

  return {
    ok: true,
    promo: {
      couponId: Number(coupon.id),
      code: String(coupon.code),
      discount: { type, value, maxCents: coupon.max_discount_amount == null ? null : Number(coupon.max_discount_amount) },
    },
  }
}

/**
 * Count one use, inside the order's own transaction.
 *
 * The limit is checked again in the same statement that counts, so two orders
 * racing for the last use cannot both have it.
 */
export async function redeemPromo(couponId: number): Promise<boolean> {
  const result = await db.unsafe(`
    UPDATE coupons SET usage_count = COALESCE(usage_count, 0) + 1, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND (usage_limit IS NULL OR usage_limit = 0 OR COALESCE(usage_count, 0) < usage_limit)
    RETURNING id
  `, [couponId]).execute() as unknown[]

  return result.length > 0
}
