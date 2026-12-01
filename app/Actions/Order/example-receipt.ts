import { db } from '@stacksjs/database/runtime'
import { platformFeePercent, priceOrder } from './pricing'

/** An illustrative order for a market, using its configured tax and checkout fees. */
export async function exampleDeliveryReceipt(marketSlug: string, locale: string) {
  const market = await db.selectFrom('markets').where('slug', '=', marketSlug).where('is_active', '=', 1)
    .select(['currency', 'tax_mode', 'default_tax_rate']).executeTakeFirst()
  if (!market || (market.currency !== 'usd' && market.currency !== 'eur'))
    return null

  const distanceMeters = 2_000
  const price = priceOrder({
    lines: [{ productId: 0, name: '', quantity: 1, unitPriceCents: 2400, modifiers: [] }],
    fulfilment: 'delivery',
    distanceMeters,
    taxRatePercent: Number(market.default_tax_rate ?? 0),
    taxMode: market.tax_mode === 'inclusive' ? 'inclusive' : 'exclusive',
    platformFeePercent: platformFeePercent(),
  })
  const currency = new Intl.NumberFormat(locale, { style: 'currency', currency: market.currency })
  const format = (cents: number) => currency.format(cents / 100)
  return {
    meal: format(price.subtotalCents),
    service: format(price.serviceFeeCents),
    delivery: format(price.deliveryFeeCents),
    tax: format(price.taxCents),
    taxIncluded: price.taxMode === 'inclusive',
    total: format(price.totalCents),
    distance: new Intl.NumberFormat(locale, { style: 'unit', unit: 'kilometer' }).format(distanceMeters / 1000),
  }
}
