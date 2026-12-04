import type { PromoCodeRecord } from '@stacksjs/commerce/promo'
import type { Discount } from './pricing'
import { evaluatePromoEligibility, normalizePromoCode } from '@stacksjs/commerce/promo'
import { db } from '@stacksjs/database'
import { addDays, isCalendarDate, zonedTimeToUtc } from '@stacksjs/datetime'
import { t } from '../Locale/translate'

/**
 * A promo code, checked before anything is priced with it.
 *
 * Normalization and eligibility rules live in `@stacksjs/commerce/promo`; this
 * action scopes the lookup to one restaurant and maps rejection reasons into
 * localized checkout copy.
 */

export interface Promo {
  couponId: number
  /** As the restaurant wrote it, for the receipt. */
  code: string
  discount: Discount
}

export type PromoAnswer = { ok: true, promo: Promo | null } | { ok: false, reason: string }

export { normalizePromoCode }

/** Date-only limits describe the restaurant's whole local day. Timed limits keep their exact instant. */
export function evaluateRestaurantPromo(coupon: PromoCodeRecord | undefined, subtotalCents: number | null, now: Date, timeZone: string) {
  if (!coupon)
    return evaluatePromoEligibility(coupon, 0, now)

  const start = coupon.start_date
  const end = coupon.end_date
  const dates = {
    start_date: isCalendarDate(start) ? zonedTimeToUtc(`${start}T00:00`, timeZone).toISOString() : start,
    end_date: isCalendarDate(end) ? new Date(zonedTimeToUtc(`${addDays(end, 1)}T00:00`, timeZone).valueOf() - 1).toISOString() : end,
  }
  // Before a buyer chooses a basket, the minimum is informational.
  return evaluatePromoEligibility({ ...coupon, ...dates }, subtotalCents ?? Number(coupon.min_order_amount ?? 0), now)
}

export async function resolvePromo(code: unknown, businessId: number, subtotalCents: number, now: Date, timeZone: string): Promise<PromoAnswer> {
  const wanted = normalizePromoCode(code)
  if (!wanted)
    return { ok: true, promo: null }

  const coupon = await db.selectFrom('coupons')
    .where('business_id', '=', businessId)
    .where('code', '=', wanted)
    .selectAll()
    .executeTakeFirst() as PromoCodeRecord | undefined

  const evaluation = evaluateRestaurantPromo(coupon, subtotalCents, now, timeZone)
  if (!evaluation.ok) {
    if (evaluation.reason === 'expired')
      return { ok: false, reason: t('checkout.promo_expired') }
    if (evaluation.reason === 'used_up')
      return { ok: false, reason: t('checkout.promo_used_up') }
    if (evaluation.reason === 'below_minimum') {
      return {
        ok: false,
        reason: t('checkout.promo_minimum', { amount: ((evaluation.minimumCents ?? 0) / 100).toFixed(2) }),
      }
    }
    return { ok: false, reason: t('checkout.promo_unknown') }
  }

  return {
    ok: true,
    promo: {
      couponId: evaluation.couponId,
      code: evaluation.code,
      discount: evaluation.discount,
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
