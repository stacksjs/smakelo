import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileScreenSource } from '@stacksjs/stx/native'
import {
  applyModifierPreset,
  classifyModifierGroupLayout,
  evaluateReservationCashback,
  formatStoreNextAvailable,
  generateReservationSlots,
  rankPopularModifierPresets,
  resolveDiningMetadata,
  selectCrossSellGroups,
  summarizeMerchantCarts,
  totalCartItemCount,
  validateReservationRequest,
} from '../../resources/lib/commerce-extensions'
import { diningProfileFor } from '../../app/Actions/Dine/reservations'

const ROOT = process.cwd()

describe('All 11 screenshot features across commerce primitives, web UI, and native Craft screens', () => {
  test('Screenshots 1 & 2: reservation slots, cashback caps, validation, and dining About metadata', () => {
    const slots = generateReservationSlots({
      date: '2026-12-06',
      partySize: 2,
      openMinute: 17 * 60,
      closeMinute: 21 * 60,
      stepMinutes: 30,
      nowMinute: 17 * 60,
      cashbackPercent: 20,
    })
    expect(slots.length).toBeGreaterThan(0)
    expect(slots[0]?.time).toBe('17:30')
    expect(slots[0]?.label).toBe('5:30 PM')
    expect(slots[0]?.cashbackPercent).toBe(20)

    const cashback = evaluateReservationCashback(15000, { percent: 20, capCents: 2500 })
    expect(cashback).toEqual({ creditCents: 2500, appliedPercent: 20, capped: true })

    expect(validateReservationRequest({ guestName: 'Jaime', partySize: 2, date: '2026-12-06', time: '18:30' }).ok).toBe(true)
    expect(validateReservationRequest({ guestName: 'J', partySize: 2, date: '2026-12-06', time: '18:30' }).ok).toBe(false)

    const meta = resolveDiningMetadata({ priceTier: 3, cuisine: 'Mexican', phone: '+13106488231' })
    expect(meta.priceRange).toBe('$31 to $50')
    expect(meta.dressCode).toBe('Business Casual')
    expect(meta.diningStyle).toBe('Upscale Casual')
    expect(meta.paymentOptions).toContain('AMEX')

    const profile = diningProfileFor({ is_partner: 1, offers_dine_in: 1, price_tier: 3, cuisine: 'Mexican', type: 'restaurant' }, 'usd')
    expect(profile.reservationOffer.enabled).toBe(true)
    expect(profile.reservationOffer.cashbackPercent).toBe(20)
    expect(profile.reservationOffer.cashbackCapCents).toBe(2500)
    expect(profile.photoRewardCents).toBe(300)
  })

  test('Screenshot 6: multi-store cart summaries, total badge count, and store next-available status', () => {
    const now = Date.now()
    const summaries = summarizeMerchantCarts([
      { slug: 'millet-crepe', businessName: 'Millet Crepe', savedAt: now - 1000, lines: [{ productId: 1, quantity: 2, unitCents: 1395 }] },
      { slug: 'the-french-crepes', businessName: 'The French Crepes', savedAt: now - 2000, lines: [{ productId: 2, quantity: 1, unitCents: 2300 }] },
      { slug: 'taste-of-india', businessName: 'Taste of India', savedAt: now - 3000, lines: [{ productId: 3, quantity: 4, unitCents: 1649 }] },
    ], { nowMs: now })

    expect(summaries.length).toBe(3)
    expect(totalCartItemCount(summaries)).toBe(7)
    expect(summaries[0]?.subtotalCents).toBe(2790)
    expect(formatStoreNextAvailable({ openState: 'closed', nextOpenLabel: '12:30PM' })).toBe('Closed · Available at 12:30PM')
    expect(formatStoreNextAvailable({ openState: 'closed', opensInMinutes: 30 })).toBe('Closed · Available in 30 min')
  })

  test('Screenshots 8-11: popular presets, 3-col visual add-on grid, checkbox/removal rows, and cross-sell rails', () => {
    const wrap = {
      id: 1,
      name: 'Chicken Caesar Wrap',
      priceCents: 2529,
      groups: [
        {
          id: 10,
          name: 'Salsa Macha Option',
          min: 1,
          max: 1,
          options: [
            { id: 101, name: 'No Salsa Macha', priceDeltaCents: 0 },
            { id: 102, name: 'Salsa Macha on Side', priceDeltaCents: 0 },
          ],
        },
        {
          id: 20,
          name: 'Add extras',
          min: 0,
          max: 3,
          options: [
            { id: 201, name: 'Half Avocado', priceDeltaCents: 300, photo: '/a.jpg' },
            { id: 202, name: 'Organic Turkey Bacon', priceDeltaCents: 595, photo: '/b.jpg' },
            { id: 203, name: 'Organic Cheddar', priceDeltaCents: 200, photo: '/c.jpg' },
          ],
        },
        {
          id: 30,
          name: 'Customizations',
          min: 0,
          max: 4,
          options: [
            { id: 301, name: 'No Kale', priceDeltaCents: 0 },
            { id: 302, name: 'No Parmigiano', priceDeltaCents: 0 },
          ],
        },
      ],
    }

    expect(classifyModifierGroupLayout(wrap.groups[0]!)).toBe('radio-list')
    expect(classifyModifierGroupLayout(wrap.groups[1]!)).toBe('visual-grid')
    expect(classifyModifierGroupLayout(wrap.groups[2]!)).toBe('checkbox-list')

    const presets = rankPopularModifierPresets(wrap, [
      { modifierIds: [101], count: 65 },
      { modifierIds: [102, 201], count: 25 },
    ])
    expect(presets[0]?.countLabel).toBe('50+ people')
    expect(presets[0]?.summary).toBe('No Salsa Macha')
    expect(applyModifierPreset(wrap, presets[1]!)[20]).toEqual([201])

    const cross = selectCrossSellGroups([
      { name: 'Wraps', items: [wrap, { id: 2, name: 'Wagyu Beef Patty', priceCents: 1323, popular: true }] },
      { name: 'Sides', items: [{ id: 3, name: 'Organic Turkey Bacon (3 Pieces Side)', priceCents: 1065, popular: true }] },
      { name: 'Desserts', items: [{ id: 4, name: 'Croissant- Plain', priceCents: 791, popular: true }] },
    ], 1)
    expect(cross.sides.map(i => i.id)).toEqual([3])
    expect(cross.desserts.map(i => i.id)).toEqual([4])
    expect(cross.moreToExplore.map(i => i.id)).toEqual([2])
  })

  test('New and upgraded native Craft screens compile cleanly into native IR', async () => {
    for (const screen of ['Carts', 'Search', 'Home', 'Discover', 'Orders', 'Place']) {
      const path = join(ROOT, 'resources/native', `${screen}.stx`)
      expect(existsSync(path)).toBe(true)
      const source = readFileSync(path, 'utf8')
      const compiled = await compileScreenSource(source, path, {
        root: ROOT,
        componentsDir: join(ROOT, 'resources/components'),
      })
      const unexpected = compiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')
      expect(unexpected).toEqual([])
      expect(JSON.stringify(compiled.document).length).toBeGreaterThan(100)
    }
  }, 30_000)

  test('Web views and components cover every screenshot section without em-dashes in new locale strings', () => {
    const requiredWebFiles = [
      'resources/views/carts.stx',
      'resources/views/search.stx',
      'resources/components/DineOutDiscovery.stx',
      'resources/components/PlaceReservationCard.stx',
      'resources/partials/place-body.stx',
      'resources/views/orders.stx',
      'resources/views/discover.stx',
    ]
    for (const rel of requiredWebFiles)
      expect(existsSync(join(ROOT, rel))).toBe(true)

    const placeBody = readFileSync(join(ROOT, 'resources/partials/place-body.stx'), 'utf8')
    expect(placeBody).toContain('PlaceReservationCard')
    expect(placeBody).toContain('place-about-section')
    expect(placeBody).toContain('dish-photo-reward')
    expect(placeBody).toContain('dish-popular-presets')
    expect(placeBody).toContain('modifier-visual-grid')
    expect(placeBody).toContain('groupProgress(group)')
    expect(placeBody).toContain('firstMissingGroup()')
    expect(placeBody).toContain('quickRemoveCrossSell(')
    expect(placeBody).toContain('dish-add-sides')
    expect(placeBody).toContain('dish-add-desserts')
    expect(placeBody).toContain('dish-more-explore')

    const orders = readFileSync(join(ROOT, 'resources/views/orders.stx'), 'utf8')
    expect(orders).toContain('orders-underline-tabs')
    expect(orders).toContain('orders-table-reservations')
    expect(orders).toContain('submitQuickRating')
    expect(orders).toContain('quickReorder')

    const chrome = readFileSync(join(ROOT, 'resources/partials/chrome.stx'), 'utf8')
    expect(chrome).toContain('floating-mobile-dock')
    expect(chrome).not.toContain('storefront-mobile-tabs')

    const carts = readFileSync(join(ROOT, 'resources/views/carts.stx'), 'utf8')
    expect(carts).toContain('cart-undo-bar')
    expect(carts).toContain('cart.lineSummary')

    const nativePlace = readFileSync(join(ROOT, 'resources/native/Place.stx'), 'utf8')
    expect(nativePlace).toContain('keepDishOpen = false')
    expect(nativePlace).toContain('quickRemoveNativeCrossSell')

    const nativeCartAccessory = readFileSync(join(ROOT, 'resources/functions/native-cart-accessory.ts'), 'utf8')
    expect(nativeCartAccessory).toContain("layout: 'beside'")

    for (const lang of ['en', 'de', 'nl']) {
      const yml = readFileSync(join(ROOT, 'locales', `${lang}.yml`), 'utf8')
      const addedSlice = yml.slice(yml.indexOf('carts_screen:'))
      expect(addedSlice.includes('—')).toBe(false)
      expect(addedSlice.includes('–')).toBe(false)
    }
  })
})
