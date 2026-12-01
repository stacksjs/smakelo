/**
 * What an order costs, and who each part of it belongs to.
 *
 * Delegated to `@stacksjs/commerce/marketplace-pricing` and `@stacksjs/commerce/splits`
 * so Tipami and every Stacks marketplace share one audited pricing engine.
 */

import { DEFAULT_PRIORITY_FEE_CENTS } from '@stacksjs/commerce/marketplace-pricing'

export type {
  MarketplaceDiscount as Discount,
  PricedLine,
  MarketplacePricing as Pricing,
  MarketplacePricingInput as PricingInput,
} from '@stacksjs/commerce/marketplace-pricing'

export {
  calculateDistanceDeliveryFee as deliveryFee,
  marketplaceLineTotalCents as lineTotalCents,
  priceMarketplaceOrder as priceOrder,
  calculatePromoDiscount as promoDiscount,
} from '@stacksjs/commerce/marketplace-pricing'

export { splitEvenly } from '@stacksjs/commerce/splits'

export const PRIORITY_FEE_CENTS: number = Number(DEFAULT_PRIORITY_FEE_CENTS)

export function platformFeePercent(): number {
  return Number(process.env.PLATFORM_FEE_PERCENT ?? 10)
}

/** Cents as money, for anything a person reads. */
export function formatCents(cents: number, currency = 'usd'): string {
  const symbol = currency === 'eur' ? '€' : '$'
  const amount = (Math.abs(cents) / 100).toFixed(2)

  return `${cents < 0 ? '-' : ''}${symbol}${amount}`
}
