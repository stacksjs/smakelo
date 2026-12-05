import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileScreenSource } from '@stacksjs/stx/native'
import { priceOrder } from '../../app/Actions/Order/pricing'
import { checkoutExtraFields, NO_CHECKOUT_EXTRAS } from '../../resources/lib/native-checkout'
import {
  computePassFeeSavings,
  evaluateLineOffer,
  formatOfferBadge,
  parseMerchantItemOffers,
  selectOffersForYou,
} from '../../resources/lib/order-offers'

const ROOT = process.cwd()

describe('End-to-end ordering, cart, checkout, tracking, and home flow parity (Screenshots 1-9)', () => {
  test('evaluateLineOffer prices BOGO pairs, percent off, and fixed amount off accurately', () => {
    const bogo = { kind: 'bogo' as const, label: formatOfferBadge({ kind: 'bogo' }) }
    expect(bogo.label).toBe('Buy 1, get 1 free')

    // 1 item: prompts to add 1 more for free
    expect(evaluateLineOffer(1999, 1, bogo)).toEqual({
      originalCents: 1999,
      discountedCents: 1999,
      savingsCents: 0,
      freeUnits: 0,
      applied: false,
      hintAddOneMore: true,
    })

    // 2 items: pay $19.99 instead of $39.98 (exact Screenshot 1/3 behavior)
    expect(evaluateLineOffer(1999, 2, bogo)).toEqual({
      originalCents: 3998,
      discountedCents: 1999,
      savingsCents: 1999,
      freeUnits: 1,
      applied: true,
      hintAddOneMore: false,
    })

    // 20% off wrap: $19.99 -> $15.99
    const pct = { kind: 'percent_off' as const, percent: 20, label: formatOfferBadge({ kind: 'percent_off', percent: 20 }) }
    const evaluatedPct = evaluateLineOffer(1999, 1, pct)
    expect(evaluatedPct.savingsCents).toBe(400)
    expect(evaluatedPct.discountedCents).toBe(1599)

    // Fixed $3 off capped safely
    const fixed = { kind: 'amount_off' as const, amountCents: 300, label: '$3 off' }
    expect(evaluateLineOffer(200, 1, fixed).discountedCents).toBe(0)
  })

  test('priceOrder applies item deals, Co-op Pass fee waivers, and reports strikethrough savings cleanly', () => {
    const line = { unitPriceCents: 1999, quantity: 2, modifiers: [] }
    const regular = priceOrder({
      lines: [line],
      fulfilment: 'delivery',
      distanceMeters: 2500,
      taxRatePercent: 9,
      taxMode: 'exclusive',
      platformFeePercent: 10,
      tipCents: 500,
      deliverySpeed: 'priority',
      storeTipCents: 200,
    })

    const withPassAndBogo = priceOrder({
      lines: [line],
      fulfilment: 'delivery',
      distanceMeters: 2500,
      taxRatePercent: 9,
      taxMode: 'exclusive',
      platformFeePercent: 10,
      tipCents: 500,
      deliverySpeed: 'priority',
      storeTipCents: 200,
      itemDealsDiscountCents: 1999,
      passWaiver: {
        active: true,
        minOrderCents: 1500,
        waiveServiceFee: true,
        serviceFeeDiscountPercent: 50,
        waivePriorityFee: true,
      },
    })

    expect(withPassAndBogo.membershipActive).toBe(true)
    expect(withPassAndBogo.itemDealsDiscountCents).toBe(1999)
    expect(withPassAndBogo.deliveryFeeSavedCents).toBeGreaterThan(0)
    expect(withPassAndBogo.serviceFeeSavedCents).toBeGreaterThan(0)
    expect(withPassAndBogo.priorityFeeSavedCents).toBeGreaterThan(0)
    expect(withPassAndBogo.totalSavingsCents).toBeGreaterThan(1999)
    expect(withPassAndBogo.totalCents).toBeLessThan(regular.totalCents)
    expect(withPassAndBogo.undiscountedTotalCents).toBeGreaterThan(withPassAndBogo.totalCents)

    // Below minimum subtotal does not waive fees
    const belowMin = computePassFeeSavings({
      active: true,
      fulfilment: 'delivery',
      subtotalCents: 900,
      deliveryFeeCents: 499,
      distanceFeeCents: 0,
      serviceFeeCents: 200,
      priorityFeeCents: 399,
      minOrderCents: 1500,
      waiveServiceFee: true,
      serviceFeeDiscountPercent: 50,
      waivePriorityFee: true,
    })
    expect(belowMin.qualified).toBe(false)
    expect(belowMin.membershipSavingsCents).toBe(0)
  })

  test('autonomous delivery zeroes courier tip while preserving store tip and delivery details', () => {
    const standardFields = checkoutExtraFields('delivery', false, {
      ...NO_CHECKOUT_EXTRAS,
      tipCents: 747,
      storeTip: true,
      autonomousDelivery: false,
      deliveryInstructions: 'Back house gate',
    }, 200)
    expect(standardFields.tipCents).toBe(747)
    expect(standardFields.storeTipCents).toBe(200)
    expect(standardFields.autonomousDelivery).toBeUndefined()

    const autonomousFields = checkoutExtraFields('delivery', false, {
      ...NO_CHECKOUT_EXTRAS,
      tipCents: 747,
      storeTip: true,
      autonomousDelivery: true,
      deliveryInstructions: 'Back house gate',
    }, 200)
    expect(autonomousFields.tipCents).toBe(0)
    expect(autonomousFields.storeTipCents).toBe(200)
    expect(autonomousFields.autonomousDelivery).toBe(true)
    expect(autonomousFields.deliveryInstructions).toBe('Back house gate')
  })

  test('parseMerchantItemOffers and selectOffersForYou prioritize store deals then popular dishes', () => {
    const offers = parseMerchantItemOffers(JSON.stringify({
      itemOffers: {
        11: { kind: 'bogo', memberExclusive: true },
        12: { kind: 'percent_off', percent: 20 },
      },
    }))
    expect(offers.get(11)?.label).toBe('Buy 1, get 1 free')
    expect(offers.get(12)?.label).toBe('20% off')

    const rail = selectOffersForYou([
      { id: 1, name: 'Plain Side', priceCents: 400, popular: false, offer: null },
      { id: 2, name: 'Popular Fries', priceCents: 600, popular: true, offer: null },
      { id: 11, name: 'Ribeye CheeseSteak', priceCents: 1999, popular: true, offer: offers.get(11) },
      { id: 12, name: 'Chicken Caesar Wrap', priceCents: 1999, popular: false, offer: offers.get(12) },
    ], new Set([11]), 3)

    expect(rail.map(item => item.id)).toEqual([11, 12, 2])
  })

  test('Web Place, Cart, Checkout, Tracking, and Home views render all Screenshot 1-9 UX blocks cleanly', () => {
    const placeBody = readFileSync(join(ROOT, 'resources/partials/place-body.stx'), 'utf8')
    expect(placeBody).toContain('place-storefront-metrics')
    expect(placeBody).toContain('place-coop-pass-banner')
    expect(placeBody).toContain('place-exclusives-shelf')
    expect(placeBody).toContain('cart-offers-for-you')
    expect(placeBody).toContain('cart-savings-bar')
    expect(placeBody).toContain('pickup-lower-fees')
    expect(placeBody).toContain('checkout-autonomous-toggle')
    expect(placeBody).toContain('checkout-promo-row')
    expect(placeBody).toContain('checkout-tip-heading')
    expect(placeBody).toContain('place-floating-view-cart')
    expect(placeBody).toContain('place-floating-savings')

    const trackView = readFileSync(join(ROOT, 'resources/views/track.stx'), 'utf8')
    expect(trackView).toContain('tracking-map-close')
    expect(trackView).toContain('tracking-map-help')
    expect(trackView).toContain('setBusinessStatus')
    expect(trackView).toContain('tracking-quick-actions')
    expect(trackView).toContain('tracking-while-you-wait')
    expect(trackView).toContain('tracking-privacy-trigger')
    expect(trackView).toContain('tracking-privacy-sheet')

    const trackingMapSrc = readFileSync(join(ROOT, 'resources/lib/tracking-map.ts'), 'utf8')
    expect(trackingMapSrc).toContain('calloutIcon')
    expect(trackingMapSrc).toContain('pinIcon')
    expect(trackingMapSrc).toContain('control.recenter')
    expect(trackingMapSrc).toContain('tracking-map-callout')

    const pinMapSrc = readFileSync(join(ROOT, 'resources/lib/pin-map.ts'), 'utf8')
    expect(pinMapSrc).toContain('pinIcon')

    const basemapSrc = readFileSync(join(ROOT, 'resources/functions/basemap-style.ts'), 'utf8')
    expect(basemapSrc).toContain('styles.delivery')

    const homeView = readFileSync(join(ROOT, 'resources/views/index.stx'), 'utf8')
    expect(homeView).toContain('home-live-order-banner')
    expect(homeView).toContain('home-quick-hub')
    expect(homeView).toContain('home-quick-categories')
    expect(homeView).toContain('home-quick-filters')
    expect(homeView).toContain('home-mobile-quick-dock')
    expect(homeView).toContain('home-pass-toast')
    expect(homeView).not.toContain('home-floating-dock')

    const chromePartial = readFileSync(join(ROOT, 'resources/partials/chrome.stx'), 'utf8')
    expect(chromePartial).toContain('<FloatingSearchBar')
    expect(chromePartial).toContain('chromeDockLeading')

    const headPartial = readFileSync(join(ROOT, 'resources/partials/head.stx'), 'utf8')
    expect(headPartial).toContain('--stx-search-bar-background:')
    expect(headPartial).toContain('--stx-search-bar-tint:')
    expect(headPartial).toContain(':root[data-theme="dark"] .pickup-lower-fees')

    const storefrontCss = readFileSync(join(ROOT, 'public/assets/styles/storefront.css'), 'utf8')
    expect(storefrontCss).toContain(':root[data-theme=\'dark\'] .tipami-toast')

    const gitignore = readFileSync(join(ROOT, '.gitignore'), 'utf8')
    expect(gitignore).toContain('storage/tiles/')

    const desktopChrome = readFileSync(join(ROOT, 'resources/components/NativeDesktopChrome.stx'), 'utf8')
    expect(desktopChrome).toContain('material="glass"')

    const nativeHome = readFileSync(join(ROOT, 'resources/native/Home.stx'), 'utf8')
    expect(nativeHome).toContain('<FloatingSearchBar')
    expect(nativeHome).toContain(':replacesTabBar="true"')
    expect(nativeHome).toContain('readNativeCartCount')
    expect(nativeHome).not.toContain('syncNativeCartAccessory')

    for (const locale of ['en', 'de', 'nl']) {
      const yml = readFileSync(join(ROOT, 'locales', `${locale}.yml`), 'utf8')
      const section = yml.slice(yml.indexOf('order_flow:'))
      expect(section).toContain('offers_for_you:')
      expect(section).toContain('autonomous_title:')
      expect(section).toContain('tracking_privacy_title:')
      expect(section).not.toMatch(/[—–]/)
    }
  })

  test('Native Home, Place, Checkout, and Track screens compile cleanly into Craft IR with all new UX controls', async () => {
    const checks: Array<{ file: string, expectedIds: string[] }> = [
      {
        file: 'resources/native/Home.stx',
        expectedIds: ['native-home-active-order-shell', 'native-home-active-add-items', 'native-home-filter-pass', 'native-home-filter-fast'],
      },
      {
        file: 'resources/native/Place.stx',
        expectedIds: ['native-place-storefront-metrics', 'native-place-coop-pass', 'native-place-offers-for-you', 'native-place-savings-bar'],
      },
      {
        file: 'resources/native/Checkout.stx',
        expectedIds: ['native-checkout-pin-preview', 'native-checkout-autonomous', 'native-checkout-saving'],
      },
      {
        file: 'resources/native/Track.stx',
        expectedIds: ['native-track-quick-actions', 'native-track-while-you-wait', 'native-track-privacy', 'native-track-privacy-body'],
      },
    ]

    for (const { file, expectedIds } of checks) {
      const fullPath = join(ROOT, file)
      const source = readFileSync(fullPath, 'utf8')
      const compiled = await compileScreenSource(source, fullPath, {
        root: ROOT,
        componentsDir: join(ROOT, 'resources/components'),
      })
      const unexpected = compiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')
      expect(unexpected).toEqual([])
      const serialized = JSON.stringify(compiled.document)
      for (const id of expectedIds)
        expect(serialized).toContain(id)
    }
  }, 20_000)
})
