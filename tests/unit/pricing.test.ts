import type { PricedLine } from '../../app/Actions/Order/pricing'
import { describe, expect, test } from 'bun:test'
import { deliveryFee, formatCents, lineTotalCents, priceOrder, PRIORITY_FEE_CENTS, promoDiscount, splitEvenly } from '../../app/Actions/Order/pricing'

function line(unitPriceCents: number, quantity = 1, modifiers: PricedLine['modifiers'] = []): PricedLine {
  return { productId: 1, name: 'Test', unitPriceCents, quantity, modifiers }
}

const LA = { taxRatePercent: 9.5, taxMode: 'exclusive' as const, platformFeePercent: 10 }
const BERLIN = { taxRatePercent: 19, taxMode: 'inclusive' as const, platformFeePercent: 10 }

describe('lineTotalCents', () => {
  test('multiplies the item and its modifiers by the quantity', () => {
    const withGuac = line(1200, 2, [
      { modifierId: 1, groupName: 'Add', name: 'Guacamole', priceDeltaCents: 250, quantity: 1 },
    ])

    expect(lineTotalCents(withGuac)).toBe((1200 + 250) * 2)
  })

  test('honours a negative modifier', () => {
    // A smaller portion subtracts. The delta is signed for exactly this.
    expect(lineTotalCents(line(800, 1, [
      { modifierId: 2, groupName: 'Protein', name: 'Hongos', priceDeltaCents: -100, quantity: 1 },
    ]))).toBe(700)
  })

  test('counts a repeated modifier once per repeat', () => {
    expect(lineTotalCents(line(500, 1, [
      { modifierId: 3, groupName: 'Extras', name: 'Extra shot', priceDeltaCents: 120, quantity: 2 },
    ]))).toBe(740)
  })
})

describe('priceOrder in a tax-added market', () => {
  test('adds tax to the food and the fees, and not to the tip', () => {
    const pricing = priceOrder({
      lines: [line(2000)],
      fulfilment: 'pickup',
      tipCents: 500,
      ...LA,
    })

    expect(pricing.subtotalCents).toBe(2000)
    expect(pricing.serviceFeeCents).toBe(200)
    // 9.5% of (2000 + 0 + 200), and nothing on the 500 tip.
    expect(pricing.taxCents).toBe(209)
    expect(pricing.totalCents).toBe(2000 + 200 + 209 + 500)
  })

  test('charges no delivery fee for pickup or dine-in', () => {
    for (const fulfilment of ['pickup', 'dine_in']) {
      const pricing = priceOrder({ lines: [line(2000)], fulfilment, distanceMeters: 5000, ...LA })
      expect(pricing.deliveryFeeCents).toBe(0)
    }
  })

  test('rounds the platform fee down', () => {
    // 10% of 1999 is 199.9. Rounding up is the platform taking a cent it did
    // not earn, on every order.
    const pricing = priceOrder({ lines: [line(1999)], fulfilment: 'pickup', ...LA })
    expect(pricing.serviceFeeCents).toBe(199)
  })
})

describe('priceOrder in a tax-inclusive market', () => {
  test('extracts tax from the price rather than adding it', () => {
    const pricing = priceOrder({ lines: [line(2000)], fulfilment: 'pickup', ...BERLIN })

    // The customer pays what the menu said, plus fees; tax is already inside.
    expect(pricing.totalCents).toBe(2000 + pricing.serviceFeeCents)
    // 19% extracted from 2200, not added to it.
    expect(pricing.taxCents).toBe(Math.round(2200 - 2200 / 1.19))
  })

  test('never charges an inclusive market twice', () => {
    const inclusive = priceOrder({ lines: [line(5000)], fulfilment: 'pickup', ...BERLIN })
    const exclusive = priceOrder({ lines: [line(5000)], fulfilment: 'pickup', ...LA })

    expect(inclusive.totalCents).toBeLessThan(exclusive.totalCents)
  })
})

describe('the split', () => {
  test('gives the courier the whole tip and the delivery fee', () => {
    const pricing = priceOrder({
      lines: [line(3000)],
      fulfilment: 'delivery',
      distanceMeters: 2000,
      tipCents: 600,
      ...LA,
    })

    expect(pricing.split.courierCents).toBe(pricing.deliveryFeeCents + 600)
    // A platform taking a percentage of a tip is taking from the wrong person.
    expect(pricing.split.platformCents).toBe(pricing.serviceFeeCents)
  })

  test('pays the merchant the food in full', () => {
    // The platform's cut is the service fee the customer paid on top, not a
    // second deduction from the merchant. Taking both is one fee collected
    // twice, which is what the conservation test below exists to catch.
    const pricing = priceOrder({ lines: [line(4000)], fulfilment: 'pickup', ...LA })
    expect(pricing.split.businessCents).toBe(4000)
  })

  test('the shares account for every cent the customer pays, except tax', () => {
    const pricing = priceOrder({
      lines: [line(2500, 2)],
      fulfilment: 'delivery',
      distanceMeters: 3200,
      tipCents: 400,
      ...LA,
    })

    const shares = pricing.split.businessCents + pricing.split.courierCents + pricing.split.platformCents

    // Tax is collected on behalf of the state and belongs to nobody here.
    expect(shares).toBe(pricing.totalCents - pricing.taxCents)
  })

  test('every cent has an owner once tax is counted as one', () => {
    /*
     * The stronger form of the test above, and the one that matters to the
     * ledger: the four parties together account for the whole charge with
     * nothing left over. The first version of the ledger wrote no tax row, so
     * every order's rows summed to less than the customer paid and the
     * difference belonged to nobody. That is invisible on a receipt and
     * obvious on a balance sheet.
     */
    for (const fulfilment of ['delivery', 'pickup'] as const) {
      const pricing = priceOrder({
        lines: [line(1850, 3), line(640)],
        fulfilment,
        distanceMeters: 2400,
        tipCents: fulfilment === 'delivery' ? 350 : 0,
        ...LA,
      })

      const owned = pricing.split.businessCents
        + pricing.split.courierCents
        + pricing.split.platformCents
        + pricing.taxCents

      expect(owned).toBe(pricing.totalCents)
    }
  })

  test('an inclusive market takes tax out of the price rather than adding it', () => {
    // Berlin prices include VAT, so the merchant's share is not the whole menu
    // price: the tax inside it is held for the state. The ledger models that
    // with a negative row against the business, and the arithmetic has to
    // still land on the total.
    const pricing = priceOrder({ lines: [line(2000, 2)], fulfilment: 'pickup', ...BERLIN })

    // The rows the ledger actually writes for an inclusive market: the merchant
    // credited the gross menu price, the tax collected into the state's pile,
    // and that same tax withheld back off the merchant, since it was never
    // theirs to begin with.
    const taxCollected = pricing.taxCents
    const taxWithheld = -pricing.taxCents

    const ledger = pricing.split.businessCents
      + pricing.split.courierCents
      + pricing.split.platformCents
      + taxCollected
      + taxWithheld

    expect(ledger).toBe(pricing.totalCents)
    expect(pricing.taxCents).toBeGreaterThan(0)
    expect(pricing.taxMode).toBe('inclusive')
  })
})

describe('deliveryFee', () => {
  test('grows with distance', () => {
    expect(deliveryFee(4000)).toBeGreaterThan(deliveryFee(1000))
  })

  test('is capped, so a farm an hour away does not cost more than the food', () => {
    expect(deliveryFee(90_000)).toBe(deliveryFee(200_000))
    expect(deliveryFee(90_000)).toBeLessThanOrEqual(1200)
  })
})

describe('minimum order', () => {
  test('flags a delivery below the minimum without refusing pickup', () => {
    const args = { lines: [line(1500)], minimumOrderCents: 2500, ...LA }

    expect(priceOrder({ ...args, fulfilment: 'delivery', distanceMeters: 1000 }).belowMinimum).toBe(true)
    expect(priceOrder({ ...args, fulfilment: 'pickup' }).belowMinimum).toBe(false)
  })
})

describe('splitEvenly', () => {
  test('never loses or invents a cent', () => {
    for (const [total, ways] of [[1000, 3], [999, 7], [1, 4], [123_45, 6]] as const) {
      const shares = splitEvenly(total, ways)
      expect(shares).toHaveLength(ways)
      expect(shares.reduce((a, b) => a + b, 0)).toBe(total)
    }
  })

  test('hands the remainder out a cent at a time rather than rounding each share', () => {
    // Rounding each share independently is how three people splitting $10.00
    // are charged $10.02 between them.
    expect(splitEvenly(1000, 3)).toEqual([334, 333, 333])
  })

  test('returns nothing for a nonsensical party size', () => {
    expect(splitEvenly(1000, 0)).toEqual([])
  })
})

describe('formatCents', () => {
  test('writes the market currency', () => {
    expect(formatCents(1250)).toBe('$12.50')
    expect(formatCents(1250, 'eur')).toBe('€12.50')
  })

  test('keeps the sign outside the symbol', () => {
    expect(formatCents(-500)).toBe('-$5.00')
  })
})

describe('the parts of a delivery fee', () => {
  test('a short ride is the base and nothing for distance', () => {
    const pricing = priceOrder({ lines: [line(2000)], fulfilment: 'delivery', distanceMeters: 0, ...LA })

    expect(pricing.deliveryFeeCents).toBe(299)
    expect(pricing.distanceFeeCents).toBe(0)
    expect(pricing.priorityFeeCents).toBe(0)
  })

  test('a long ride says how much of the fee is the distance', () => {
    const pricing = priceOrder({ lines: [line(2000)], fulfilment: 'delivery', distanceMeters: 4000, ...LA })

    expect(pricing.deliveryFeeCents).toBe(deliveryFee(4000))
    expect(pricing.distanceFeeCents).toBe(deliveryFee(4000) - 299)
  })

  test('priority is paid to the courier, inside the delivery fee', () => {
    const standard = priceOrder({ lines: [line(2000)], fulfilment: 'delivery', distanceMeters: 2000, tipCents: 300, ...LA })
    const priority = priceOrder({ lines: [line(2000)], fulfilment: 'delivery', distanceMeters: 2000, tipCents: 300, deliverySpeed: 'priority', ...LA })

    expect(priority.priorityFeeCents).toBe(PRIORITY_FEE_CENTS)
    expect(priority.deliveryFeeCents).toBe(standard.deliveryFeeCents + PRIORITY_FEE_CENTS)
    expect(priority.distanceFeeCents).toBe(standard.distanceFeeCents)
    expect(priority.split.courierCents).toBe(standard.split.courierCents + PRIORITY_FEE_CENTS)
    expect(priority.split.businessCents).toBe(standard.split.businessCents)
    expect(priority.split.platformCents).toBe(standard.split.platformCents)
  })

  test('priority on top of a capped ride is still charged, and every cent has an owner', () => {
    const pricing = priceOrder({ lines: [line(2000)], fulfilment: 'delivery', distanceMeters: 60_000, tipCents: 250, deliverySpeed: 'priority', ...LA })

    expect(pricing.deliveryFeeCents).toBe(1200 + PRIORITY_FEE_CENTS)
    expect(pricing.split.businessCents + pricing.split.courierCents + pricing.split.platformCents + pricing.taxCents).toBe(pricing.totalCents)
  })

  test('nobody pays for priority on an order nobody carries', () => {
    for (const fulfilment of ['pickup', 'dine_in']) {
      const pricing = priceOrder({ lines: [line(2000)], fulfilment, deliverySpeed: 'priority', ...LA })

      expect(pricing.priorityFeeCents).toBe(0)
      expect(pricing.deliveryFeeCents).toBe(0)
    }
  })
})

describe('a promo code and a tip for the kitchen', () => {
  const owned = (pricing: ReturnType<typeof priceOrder>) => pricing.split.businessCents + pricing.split.courierCents + pricing.split.platformCents + (pricing.taxMode === 'exclusive' ? pricing.taxCents : 0)

  test('a percentage rounds down, an amount is taken as it is, and neither takes more than there is', () => {
    expect(promoDiscount(2825, { type: 'percentage', value: 10 })).toBe(282)
    expect(promoDiscount(2825, { type: 'percentage', value: 50, maxCents: 500 })).toBe(500)
    expect(promoDiscount(2825, { type: 'fixed_amount', value: 400 })).toBe(400)
    expect(promoDiscount(300, { type: 'fixed_amount', value: 400 })).toBe(300)
    expect(promoDiscount(2825, { type: 'percentage', value: 250 })).toBe(2825)
    expect(promoDiscount(2825, null)).toBe(0)
    expect(promoDiscount(2825, { type: 'percentage', value: 0 })).toBe(0)
  })

  test('the restaurant carries its own code: the fee and the tax follow what the food sold for', () => {
    const full = priceOrder({ lines: [line(2000)], fulfilment: 'pickup', ...LA })
    const pricing = priceOrder({ lines: [line(2000)], fulfilment: 'pickup', discount: { type: 'percentage', value: 10 }, ...LA })

    expect(pricing.subtotalCents).toBe(2000)
    expect(pricing.discountCents).toBe(200)
    expect(pricing.serviceFeeCents).toBe(180)
    // 9.5% of (1800 + 180).
    expect(pricing.taxCents).toBe(188)
    expect(pricing.totalCents).toBe(1800 + 180 + 188)
    expect(pricing.split.businessCents).toBe(1800)
    expect(pricing.undiscountedTotalCents).toBe(full.totalCents)
    expect(owned(pricing)).toBe(pricing.totalCents)
    expect(full.discountCents).toBe(0)
    expect(full.undiscountedTotalCents).toBe(full.totalCents)
  })

  test('a tip for the kitchen is the business\'s, untaxed, and apart from the courier\'s', () => {
    const plain = priceOrder({ lines: [line(2000)], fulfilment: 'delivery', distanceMeters: 1000, tipCents: 300, ...LA })
    const pricing = priceOrder({ lines: [line(2000)], fulfilment: 'delivery', distanceMeters: 1000, tipCents: 300, storeTipCents: 200, ...LA })

    expect(pricing.storeTipCents).toBe(200)
    expect(pricing.taxCents).toBe(plain.taxCents)
    expect(pricing.totalCents).toBe(plain.totalCents + 200)
    expect(pricing.split.businessCents).toBe(plain.split.businessCents + 200)
    expect(pricing.split.courierCents).toBe(plain.split.courierCents)
    expect(owned(pricing)).toBe(pricing.totalCents)
  })

  test('every cent has an owner with a code, both tips and priority, where tax is inside the price too', () => {
    for (const market of [LA, BERLIN]) {
      const pricing = priceOrder({
        lines: [line(1999, 2)], fulfilment: 'delivery', distanceMeters: 3200, tipCents: 450, storeTipCents: 200,
        deliverySpeed: 'priority', discount: { type: 'percentage', value: 15 }, ...market,
      })
      const merchant = pricing.split.businessCents - (pricing.taxMode === 'inclusive' ? pricing.taxCents : 0)

      expect(merchant + pricing.split.courierCents + pricing.split.platformCents + pricing.taxCents).toBe(pricing.totalCents)
    }
  })
})
