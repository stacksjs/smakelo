/**
 * What an order costs, and who each part of it belongs to.
 *
 * Delegated to `@stacksjs/commerce/marketplace-pricing` and `@stacksjs/commerce/splits`
 * so Tipami and every Stacks marketplace share one audited pricing engine.
 */

import type { MarketplacePricingInput } from '@stacksjs/commerce/marketplace-pricing'
import { DEFAULT_PRIORITY_FEE_CENTS, calculatePromoDiscount, marketplaceLineTotalCents, priceMarketplaceOrder } from '@stacksjs/commerce/marketplace-pricing'

export type {
  MarketplaceDiscount as Discount,
  PricedLine,
  MarketplacePricing as Pricing,
} from '@stacksjs/commerce/marketplace-pricing'

export {
  calculateDistanceDeliveryFee as deliveryFee,
  marketplaceLineTotalCents as lineTotalCents,
  calculatePromoDiscount as promoDiscount,
} from '@stacksjs/commerce/marketplace-pricing'

export { splitEvenly } from '@stacksjs/commerce/splits'

export const PRIORITY_FEE_CENTS: number = Number(DEFAULT_PRIORITY_FEE_CENTS)

export type PricingInput = MarketplacePricingInput & { loyaltyDiscountCents?: number }

export function priceOrder(input: PricingInput) {
  if (!input.loyaltyDiscountCents)
    return priceMarketplaceOrder(input)

  const subtotal = input.lines.reduce((total, line) => total + marketplaceLineTotalCents(line), 0)
  const discount = calculatePromoDiscount(subtotal, input.discount) + input.loyaltyDiscountCents
  return priceMarketplaceOrder({ ...input, discount: { type: 'fixed_amount', value: discount } })
}

export function platformFeePercent(): number {
  return Number(process.env.PLATFORM_FEE_PERCENT ?? 10)
}

/** Cents as money, for anything a person reads. */
export function formatCents(cents: number, currency = 'usd'): string {
  const symbol = currency === 'eur' ? '€' : '$'
  const amount = (Math.abs(cents) / 100).toFixed(2)

  return `${cents < 0 ? '-' : ''}${symbol}${amount}`
}
