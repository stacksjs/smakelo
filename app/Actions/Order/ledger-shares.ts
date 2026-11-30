import type { Pricing } from './pricing'

/** The entries used for both a new order and differences after an adjustment. */
export function orderLedgerShares(pricing: Pricing) {
  const deliveryParty = pricing.merchantDelivery ? 'business' : 'courier'

  return [
    { partyType: 'business', kind: 'order_revenue', key: 'food_and_drink', cents: pricing.subtotalCents - pricing.discountCents },
    { partyType: 'platform', kind: 'service_fee', key: 'service_fee', cents: pricing.split.platformCents },
    { partyType: 'business', kind: 'order_revenue', key: 'kitchen_tip', cents: pricing.storeTipCents },
    { partyType: deliveryParty, kind: 'delivery_fee', key: 'delivery', cents: pricing.deliveryFeeCents },
    { partyType: deliveryParty, kind: 'tip', key: 'tip', cents: pricing.tipCents },
    { partyType: 'tax', kind: 'tax_collected', key: 'party_tax', cents: pricing.taxCents },
    // Inclusive VAT is withheld from the merchant's share to keep it out of revenue.
    { partyType: 'business', kind: 'tax_withheld', key: 'tax_inside', cents: pricing.taxMode === 'inclusive' ? -pricing.taxCents : 0 },
  ] as const
}
