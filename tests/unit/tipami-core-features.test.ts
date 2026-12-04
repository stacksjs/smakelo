import { readFileSync } from 'node:fs'
import { db } from '@stacksjs/database/runtime'
import { describe, expect, test } from 'bun:test'
import { clearRecentSearches, readRecentSearches, saveRecentSearch } from '../../resources/functions/cart-badge'
import { qrDataUri } from '../../resources/functions/qr'
import { placeViewModel } from '../../app/Actions/Business/place-view'
import { businessBySlug, isLocalsRecommended, searchBusinesses } from '../../app/Actions/Business/search'
import { activeSurplusBags, businessSurplusReservations, createSurplusBag, redeemSurplusReservation, reserveSurplusBag } from '../../app/Actions/Business/surplus'
import { syncRecurringSurplusBags } from '../../app/Actions/Business/surplus-schedule'
import { getMarketplaceConfig, invalidateMarketplaceConfigCache, saveBusinessFeatureSettings, saveMarketplaceConfigOverride } from '../../app/Actions/Config/marketplace'
import { applyCheckoutLoyaltyDiscount, buyerLoyaltyOverview, configureLoyaltyProgram, previewCheckoutLoyaltyDiscount, recordLoyaltyStamp, redeemLoyaltyCard } from '../../app/Actions/Loyalty/rewards'
import { submitPartnerInquiry } from '../../app/Actions/Merchant/inquiries'
import { inviteReferredRestaurant, merchantReferralSummary, qualifyMerchantReferral } from '../../app/Actions/Merchant/referrals'
import { saveBusinessStory } from '../../app/Actions/Merchant/story'
import { ensureProfile, publicProfile, updateProfile } from '../../app/Actions/Social/profile'
import { customerForAccount } from '../../app/Actions/Visitor/identity'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

async function seedKitchens() {
  const marketSlug = `nrw-${Math.random().toString(36).slice(2, 8)}`
  const [marketId] = database.seed('markets', [factory.market({ slug: marketSlug, currency: 'eur' })])
  const [osteriaId, bakeryId, quietId] = database.seed('businesses', [
    factory.business({ slug: 'osteria-wupper', name: 'Osteria Wupper', type: 'restaurant', cuisine: 'Italian, Pasta', city: 'Wuppertal', is_partner: 1, market_id: marketId, rating_average: 4.8, rating_count: 12 }),
    factory.business({ slug: 'baeckerei-morgenrot', name: 'Bäckerei Morgenrot', type: 'bakery', cuisine: 'Bakery', city: 'Wuppertal', is_partner: 1, market_id: marketId, rating_average: 4.4, rating_count: 3 }),
    factory.business({ slug: 'quiet-cafe', name: 'Quiet Cafe', type: 'cafe', cuisine: 'Coffee', city: 'Wuppertal', is_partner: 1, market_id: marketId, rating_average: 3.9, rating_count: 2 }),
  ])
  const [userId] = database.seed('users', [
    { uuid: crypto.randomUUID(), name: 'Lukas Meyer', email: 'lukas@demo.tipami.invalid', password: 'hash' },
  ])
  const customerId = await customerForAccount(userId!)
  return {
    marketSlug,
    osteriaId: osteriaId!,
    bakeryId: bakeryId!,
    quietId: quietId!,
    userId: userId!,
    customerId: customerId!,
  }
}

describe('Tipami 10 core product features', () => {
  test('recurring rescue bags publish stock once per merchant-local pickup date', async () => {
    const world = await seedKitchens()
    database.connection().query('UPDATE markets SET timezone = ? WHERE slug = ?').run('America/Los_Angeles', world.marketSlug)
    const [bagId] = database.seed('surplus_bags', [{
      uuid: crypto.randomUUID(), business_id: world.bakeryId, title: 'Daily Bread Bag',
      original_price_cents: 1200, rescue_price_cents: 450, quantity_total: 2, quantity_remaining: 0,
      pickup_start: '17:00', pickup_end: '21:00', is_active: 1, is_recurring: 1,
      recurring_days: '[4,5]', created_at: '2026-12-03 20:00:00', updated_at: '2026-12-03 23:55:00',
    }])
    const stock = () => database.connection().query('SELECT quantity_remaining, is_active FROM surplus_bags WHERE id = ?').get(bagId)

    // Midnight UTC still falls on Thursday at this kitchen.
    expect(await syncRecurringSurplusBags(new Date('2026-12-04T01:00:00Z'))).toEqual({ republished: 0, expired: 0 })
    expect(stock()).toEqual({ quantity_remaining: 0, is_active: 1 })

    const buyer = { visitorToken: null, userId: world.userId }
    const friday = new Date('2026-12-04T17:00:00Z')
    expect(await activeSurplusBags({ market: world.marketSlug, includeSoldOut: true }, friday)).toEqual([])
    expect(await reserveSurplusBag(bagId, buyer, 1, undefined, friday)).toMatchObject({ ok: false, status: 409 })

    // The previous evening's expiry job was missed. Friday still gets fresh stock.
    const results = await Promise.all([syncRecurringSurplusBags(friday), syncRecurringSurplusBags(friday)])
    expect(results.reduce((total, result) => total + result.republished, 0)).toBe(1)
    expect(stock()).toEqual({ quantity_remaining: 2, is_active: 1 })
    const attempt = crypto.randomUUID()
    const reservation = await reserveSurplusBag(bagId, buyer, 1, attempt, friday)
    expect(reservation).toMatchObject({ ok: true, quantityRemaining: 1, reservation: { pickupDate: '2026-12-04' } })

    // The exact pickup deadline also closes ordering before the next scheduler run.
    const fridayClose = new Date('2026-12-05T05:00:00Z')
    expect(await activeSurplusBags({ market: world.marketSlug }, fridayClose)).toEqual([])
    expect(await reserveSurplusBag(bagId, buyer, 1, undefined, fridayClose)).toMatchObject({ ok: false, status: 409 })

    // Saturday is excluded even when Friday's stock was still active.
    const saturday = new Date('2026-12-05T17:00:00Z')
    expect(await syncRecurringSurplusBags(saturday)).toEqual({ republished: 0, expired: 1 })
    expect(stock()).toEqual({ quantity_remaining: 1, is_active: 0 })
    expect(await reserveSurplusBag(bagId, buyer, 1, attempt, saturday))
      .toMatchObject({ ok: true, replayed: true, reservation: { pickupDate: '2026-12-04' } })

    const mondayBag = await createSurplusBag('baeckerei-morgenrot', {
      title: 'Monday Bakery Bag', originalPriceCents: 1200, rescuePriceCents: 450, quantityTotal: 2,
      pickupStart: '17:00', pickupEnd: '21:00', isRecurring: true, recurringDays: [1],
    }, saturday)
    expect(mondayBag).toMatchObject({ ok: true, bag: { quantityTotal: 2, quantityRemaining: 0 } })
    expect(await activeSurplusBags({ market: world.marketSlug }, saturday)).toEqual([])
    const monday = new Date('2026-12-07T17:00:00Z')
    expect(await syncRecurringSurplusBags(monday)).toEqual({ republished: 1, expired: 0 })
    expect(await activeSurplusBags({ market: world.marketSlug }, monday))
      .toMatchObject([{ title: 'Monday Bakery Bag', quantityRemaining: 2 }])
  })

  test('surplus rescue bags support creation, atomic reservation, decrement, and sold-out rejection', async () => {
    const world = await seedKitchens()
    const created = await createSurplusBag('baeckerei-morgenrot', {
      title: 'Abend-Brottüte',
      description: 'Frisches Sauerteigbrot und Gebäck',
      originalPriceCents: 1500,
      rescuePriceCents: 490,
      quantityTotal: 2,
      pickupStart: '17:30',
      pickupEnd: '19:00',
      dietaryTags: ['vegetarian'],
    })
    expect(created.ok).toBe(true)
    if (!created.ok)
      return

    expect(created.bag.savingsPercent).toBeGreaterThanOrEqual(65)
    expect(created.bag.quantityRemaining).toBe(2)

    const listed = await activeSurplusBags({ market: world.marketSlug })
    expect(listed.some(b => b.id === created.bag.id)).toBe(true)

    const first = await reserveSurplusBag(created.bag.id, { visitorToken: 'v1', userId: world.userId }, 2)
    expect(first.ok).toBe(true)
    if (!first.ok)
      return
    expect(first.quantityRemaining).toBe(0)
    expect(first.reservation.pickupCode).toMatch(/^RES-/)

    const soldOut = await reserveSurplusBag(created.bag.id, { visitorToken: 'v1', userId: world.userId }, 1)
    expect(soldOut.ok).toBe(false)
    if (!soldOut.ok)
      expect(soldOut.status).toBe(409)
  })

  test('restaurant-to-restaurant referral program creates share code, tracks invite, and qualifies on first order', async () => {
    const world = await seedKitchens()
    const summary = await merchantReferralSummary('osteria-wupper')
    expect(summary).not.toBeNull()
    expect(summary!.shareCode).toMatch(/^TIPAMI-/)
    expect(summary!.bonusCents).toBe(5000)

    const invite = await inviteReferredRestaurant('osteria-wupper', {
      referredBusinessName: 'Bäckerei Morgenrot',
      referredBusinessId: world.bakeryId,
    })
    expect(invite.ok).toBe(true)

    // Partner inquiry with share code links cleanly
    const inquiry = await submitPartnerInquiry({
      businessName: 'Cafe Nordstadt',
      businessType: 'cafe',
      city: 'Wuppertal',
      contactName: 'Anna Weber',
      contactEmail: 'anna@nordstadt.invalid',
      referralCode: summary!.shareCode,
    })
    expect(inquiry.ok).toBe(true)
    if (inquiry.ok)
      expect(inquiry.inquiry.referralMatched).toBe(true)

    // First completed order qualifies the referral and unlocks dual-sided bonus
    const qualified = await qualifyMerchantReferral(world.bakeryId, 9001)
    expect(qualified.qualified).toBe(true)
    expect(qualified.bonusCents).toBe(5000)

    const after = await merchantReferralSummary('osteria-wupper')
    expect(after!.qualifiedCount).toBe(1)
    expect(after!.totalEarnedCents).toBe(5000)
  })

  test('restaurant story saves owner profile, team photo, and favorite dish into placeViewModel', async () => {
    await seedKitchens()
    const saved = await saveBusinessStory('osteria-wupper', {
      ownerName: 'Luca & Chiara Conti',
      headline: 'Familienküche an der Wupper',
      body: 'Jeden Morgen frisch gezogener Pastateig.',
      teamPhotoUrl: 'https://tipami.org/images/editorial/hero-feast.jpg',
      favoriteDish: 'Tagliatelle al Ragù',
    })
    expect(saved.ok).toBe(true)

    const found = await businessBySlug('osteria-wupper')
    expect(found?.story?.ownerName).toBe('Luca & Chiara Conti')
    expect(found?.story?.favoriteDish).toBe('Tagliatelle al Ragù')

    const vm = placeViewModel(found, 'de')
    expect(vm.story?.headline).toBe('Familienküche an der Wupper')
    expect(vm.story?.favoriteDish).toBe('Tagliatelle al Ragù')
  })

  test('5-stamp loyalty card supports 50% off preset, stamps, and instant redemption', async () => {
    const world = await seedKitchens()
    const cfg = await configureLoyaltyProgram('osteria-wupper', {
      targetStamps: 5,
      rewardCents: 0,
      rewardPercent: 50,
    })
    expect(cfg.ok).toBe(true)

    const found = await businessBySlug('osteria-wupper')
    const vm = placeViewModel(found, 'de')
    expect(vm.loyaltyTargetStamps).toBe(5)
    expect(vm.loyaltyRewardPercent).toBe(50)
    expect(vm.loyaltyLabel).toContain('50%')

    for (let i = 0; i < 5; i++) {
      const res = await recordLoyaltyStamp(world.osteriaId, world.customerId, 2400)
      expect(res.awarded).toBe(true)
    }

    const overview = await buyerLoyaltyOverview({ visitorToken: '', userId: world.userId }, 'eur')
    const card = overview.cards.find(c => c.businessSlug === 'osteria-wupper')
    expect(card?.stamps).toBe(5)
    expect(card?.rewardPercent).toBe(50)
    expect(card?.readyToRedeem).toBe(true)

    const redeemed = await redeemLoyaltyCard('osteria-wupper', { visitorToken: '', userId: world.userId })
    expect(redeemed.ok).toBe(true)
    if (redeemed.ok) {
      expect(redeemed.rewardPercent).toBe(50)
      expect(redeemed.remainingStamps).toBe(0)
      expect(redeemed.creditCents).toBeGreaterThan(0)
    }
  })

  test('Locals Choice Seal triggers on repeated 5-star reviews or high local average and filters in search', async () => {
    const world = await seedKitchens()
    expect(isLocalsRecommended(3, 4.3, 4)).toBe(true)
    expect(isLocalsRecommended(0, 4.8, 10)).toBe(true)
    expect(isLocalsRecommended(1, 3.9, 2)).toBe(false)

    // Give bakery 3 five-star reviews so it earns the seal too
    database.seed('business_reviews', [
      { uuid: crypto.randomUUID(), business_id: world.bakeryId, customer_id: world.customerId, rating: 5, title: 'Top', body: 'Bestes Brot.', is_published: 1, created_at: '2026-12-01 10:00:00' },
      { uuid: crypto.randomUUID(), business_id: world.bakeryId, customer_id: world.customerId, rating: 5, title: 'Super', body: 'Knusprig.', is_published: 1, created_at: '2026-12-02 10:00:00' },
      { uuid: crypto.randomUUID(), business_id: world.bakeryId, customer_id: world.customerId, rating: 5, title: 'Liebe', body: 'Immer frisch.', is_published: 1, created_at: '2026-12-03 10:00:00' },
    ])

    const locals = await searchBusinesses({ localsOnly: true })
    const slugs = locals.map(b => b.slug)
    expect(slugs).toContain('osteria-wupper')
    expect(slugs).toContain('baeckerei-morgenrot')
    expect(slugs).not.toContain('quiet-cafe')
  })

  test('personal dietary and favorite cuisine preferences persist on Profile', async () => {
    const world = await seedKitchens()
    await ensureProfile(world.userId)
    const updated = await updateProfile(world.userId, {
      dietaryTags: ['vegan', 'halal'],
      allergenExclusions: ['nuts'],
      favoriteCuisines: ['italian', 'ramen', 'bakery', 'unknown_ignored'],
    })
    expect(updated.ok).toBe(true)
    if (!updated.ok)
      return
    expect(updated.profile.dietaryTags).toEqual(['vegan', 'halal'])
    expect(updated.profile.allergenExclusions).toEqual(['nuts'])
    expect(updated.profile.favoriteCuisines).toEqual(['italian', 'ramen', 'bakery'])

    const pub = await publicProfile(updated.profile.handle, world.userId)
    expect(pub?.favoriteCuisines).toEqual(['italian', 'ramen', 'bakery'])
  })

  test('marketplace config overrides, per-business feature toggles, QR pickup redemption, recurring bags, checkout stamp discount, and dual-sided B2B ledger credits all work', async () => {
    invalidateMarketplaceConfigCache()
    const world = await seedKitchens()

    // 1. Runtime marketplace config override enforces stricter 50% min rescue discount
    const updatedCfg = await saveMarketplaceConfigOverride({
      surplus: {
        minDiscountPercent: 50,
        minOriginalPriceCents: 300,
        minRescuePriceCents: 100,
        maxQuantityPerReservation: 5,
        defaultPickupStart: '19:30',
        defaultPickupEnd: '21:00',
        autoExpirePastWindow: true,
      },
    })
    expect(updatedCfg.surplus.minDiscountPercent).toBe(50)
    expect((await getMarketplaceConfig()).surplus.minDiscountPercent).toBe(50)

    const tooSmallDiscount = await createSurplusBag('baeckerei-morgenrot', {
      title: 'Small discount bag',
      originalPriceCents: 1000,
      rescuePriceCents: 700,
      quantityTotal: 2,
    })
    expect(tooSmallDiscount.ok).toBe(false)

    // 2. Recurring rescue bag + reservation + merchant QR/code pickup redemption + scheduler republish
    const pickupDay = new Date('2026-12-03T16:00:00Z')
    const recurring = await createSurplusBag('baeckerei-morgenrot', {
      title: 'Daily Sourdough Rescue Bag',
      originalPriceCents: 1600,
      rescuePriceCents: 500,
      quantityTotal: 1,
      pickupStart: '17:00',
      pickupEnd: '23:55',
      isRecurring: true,
      recurringDays: [0, 1, 2, 3, 4, 5, 6],
    }, pickupDay)
    expect(recurring.ok).toBe(true)
    if (!recurring.ok)
      return

    const reserved = await reserveSurplusBag(recurring.bag.id, { visitorToken: 'v-qr', userId: world.userId }, 1, undefined, pickupDay)
    expect(reserved.ok).toBe(true)
    if (!reserved.ok)
      return

    const listResv = await businessSurplusReservations('baeckerei-morgenrot')
    expect(listResv.some(r => r.pickupCode === reserved.reservation.pickupCode)).toBe(true)

    const pickedUp = await redeemSurplusReservation('baeckerei-morgenrot', reserved.reservation.pickupCode, world.userId)
    expect(pickedUp.ok).toBe(true)
    if (pickedUp.ok)
      expect(pickedUp.reservation.status).toBe('picked_up')

    const dupPickup = await redeemSurplusReservation('baeckerei-morgenrot', reserved.reservation.pickupCode, world.userId)
    expect(dupPickup.ok).toBe(false)

    // Simulate next morning for scheduler republish
    await db.unsafe('UPDATE surplus_bags SET is_active = 0, updated_at = ? WHERE id = ?', ['2026-01-01T00:00:00Z', recurring.bag.id]).execute()
    const synced = await syncRecurringSurplusBags(new Date('2026-12-04T16:00:00Z'))
    expect(synced.republished).toBeGreaterThanOrEqual(1)

    // 3. Direct 50%-off checkout stamp card preview & application
    await configureLoyaltyProgram('osteria-wupper', { targetStamps: 5, rewardCents: 0, rewardPercent: 50 })
    for (let i = 0; i < 5; i++)
      await recordLoyaltyStamp(world.osteriaId, world.customerId, 2400)

    const preview = await previewCheckoutLoyaltyDiscount('osteria-wupper', { visitorToken: '', userId: world.userId }, 3600)
    expect(preview.eligible).toBe(true)
    expect(preview.discountCents).toBe(1800)

    const applied = await applyCheckoutLoyaltyDiscount('osteria-wupper', { visitorToken: '', userId: world.userId }, 3600)
    expect(applied.ok).toBe(true)
    if (applied.ok) {
      expect(applied.discountCents).toBe(1800)
      expect(applied.remainingStamps).toBe(0)
    }

    // 4. Per-business feature toggle hides loyalty and story cleanly on placeViewModel
    await saveBusinessFeatureSettings('osteria-wupper', { loyaltyEnabled: false, storyEnabled: false, rescueBagsEnabled: false })
    const hiddenDetail = await businessBySlug('osteria-wupper')
    expect(hiddenDetail?.loyaltyProgram).toBeNull()
    expect(hiddenDetail?.story).toBeNull()
    expect(placeViewModel(hiddenDetail, 'de').rescueBagsEnabled).toBe(false)

    // 5. Dual-sided B2B restaurant referral books real ledger_entries for both kitchens
    await inviteReferredRestaurant('osteria-wupper', {
      referredBusinessName: 'Bäckerei Morgenrot',
      referredBusinessId: world.bakeryId,
    })
    const [orderId] = database.seed('orders', [{
      uuid: crypto.randomUUID(),
      business_id: world.bakeryId,
      customer_id: world.customerId,
      order_type: 'PICKUP',
      subtotal_cents: 3200,
      total_amount: 3200,
      currency: 'eur',
      status: 'DELIVERED',
    }])
    const qual = await qualifyMerchantReferral(world.bakeryId, orderId!, 3200)
    expect(qual.qualified).toBe(true)
    expect(qual.ledgerCredited).toBe(true)

    const ledgerRows = await db.unsafe(
      'SELECT party_id, amount_cents, kind FROM ledger_entries WHERE order_id = ? AND party_type = ? ORDER BY party_id ASC',
      [orderId!, 'business'],
    ).execute() as unknown as Array<{ party_id: number, amount_cents: number, kind: string }>
    expect(ledgerRows).toHaveLength(2)
    expect(ledgerRows.every(r => r.kind === 'adjustment' && r.amount_cents === 5000)).toBe(true)
  })

  test('top nav omits speaker button, Farms, and For Businesses while footer exposes them with polished focus and chevron styling', () => {
    const chrome = readFileSync('resources/partials/chrome.stx', 'utf8')
    const footer = readFileSync('resources/partials/footer.stx', 'utf8')
    const css = readFileSync('public/assets/styles/storefront.css', 'utf8')
    const shares = readFileSync('resources/views/shares.stx', 'utf8')
    const homeKitchens = readFileSync('resources/views/home-kitchens.stx', 'utf8')
    const discover = readFileSync('resources/views/discover.stx', 'utf8')

    // Top nav stays focused: no ReadAloud speaker icon, no Farms, no For Businesses
    expect(chrome).not.toContain('ReadAloudButton')
    expect(chrome).not.toContain('storefront-nav-farm')
    expect(chrome).not.toContain('/partner')
    expect(chrome).toContain('storefront-header-region')
    expect(chrome).toContain('header-select-caret')
    expect(chrome).toContain('onSearchKeydown')

    // Footer houses Farms (/shares), Home kitchens (/home-kitchens), Rescue Bags, and For Businesses (/partner)
    expect(footer).toContain('/shares')
    expect(footer).toContain('/home-kitchens')
    expect(footer).toContain('/partner')
    expect(footer).toContain('/discover?rescue=1')

    // Composite search inputs suppress inner focus outline and custom select carets have spacing
    expect(css).toContain('.storefront-header-search')
    expect(css).toContain('.header-select-caret')
    expect(css).toContain('.select-caret')
    expect(css).toContain('.story-hero-farm')
    expect(css).toContain('.story-hero-kitchen')

    // Farms and Home Kitchens pages have full storytelling, city filtering, and zero bare window.* calls
    expect(shares).toContain('farms_page.how_title')
    expect(shares).toContain('cityFilter')
    expect(shares).not.toContain('window.')
    expect(homeKitchens).toContain('home_kitchen.safety_detail')
    expect(homeKitchens).toContain('cityFilter')
    expect(homeKitchens).not.toContain('window.')

    // Discover supports Rescue Bags, Taste Profile filtering, and spaced select carets
    expect(discover).toContain('rescueOnly')
    expect(discover).toContain('myTasteOnly')
    expect(discover).toContain('select-caret')
  })

  test('recent search history deduplicates case-insensitively, caps at 5, and clears cleanly', () => {
    const store = new Map<string, string>()
    const original = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value) },
        removeItem: (key: string) => { store.delete(key) },
      },
    })
    try {
      clearRecentSearches()
      expect(readRecentSearches()).toEqual([])
      saveRecentSearch('Ramen')
      saveRecentSearch('Tacos')
      saveRecentSearch('Pizza')
      saveRecentSearch('Coffee')
      saveRecentSearch('Bakery')
      saveRecentSearch('ramen')
      saveRecentSearch('Sushi')
      expect(readRecentSearches()).toEqual(['Sushi', 'ramen', 'Bakery', 'Coffee', 'Pizza'])
      expect(clearRecentSearches()).toEqual([])
      expect(readRecentSearches()).toEqual([])
    }
    finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: original })
    }
  })

  test('searchBusinesses batches activeSurplusCount and filters by rescueOnly', async () => {
    const world = await seedKitchens()
    const created = await createSurplusBag('baeckerei-morgenrot', {
      title: 'Evening Bread Bag',
      originalPriceCents: 1600,
      rescuePriceCents: 500,
      quantityTotal: 3,
      pickupStart: '18:00',
      pickupEnd: '20:00',
    })
    expect(created.ok).toBe(true)

    const all = await searchBusinesses({ limit: 20 })
    const bakery = all.find(b => b.slug === 'baeckerei-morgenrot')
    const osteria = all.find(b => b.slug === 'osteria-wupper')
    expect(bakery?.activeSurplusCount).toBeGreaterThanOrEqual(1)
    expect(osteria?.activeSurplusCount).toBe(0)

    const rescueOnly = await searchBusinesses({ rescueOnly: true, limit: 20 })
    expect(rescueOnly.map(b => b.slug)).toContain('baeckerei-morgenrot')
    expect(rescueOnly.map(b => b.slug)).not.toContain('osteria-wupper')
  })

  test('qrDataUri generates scannable SVG data URIs and new UI surfaces are wired end-to-end', () => {
    expect(qrDataUri('')).toBe('')
    const uri = qrDataUri('R-4F2A')
    expect(uri.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    expect(decodeURIComponent(uri)).toContain('<svg')

    const placeBody = readFileSync('resources/partials/place-body.stx', 'utf8')
    const groupSheets = readFileSync('resources/partials/place-group-sheets.stx', 'utf8')
    const adminView = readFileSync('resources/views/admin.stx', 'utf8')
    const ordersView = readFileSync('resources/views/orders.stx', 'utf8')
    const savedView = readFileSync('resources/views/saved.stx', 'utf8')
    const err404 = readFileSync('resources/views/errors/404.stx', 'utf8')
    const err500 = readFileSync('resources/views/errors/500.stx', 'utf8')
    const nativeHome = readFileSync('resources/native/Home.stx', 'utf8')
    const nativeDiscover = readFileSync('resources/native/Discover.stx', 'utf8')
    const nativeShares = readFileSync('resources/native/Shares.stx', 'utf8')

    expect(placeBody).toContain('CheckoutLoyaltyBanner')
    expect(placeBody).toContain('menuDietFilter')
    expect(placeBody).toContain('storefront-select')
    expect(groupSheets).toContain('qrDataUri(groupShareLink())')
    expect(adminView).toContain('AdminMarketplaceConfig')
    expect(adminView).not.toContain('window.Tipami')
    expect(ordersView).toContain('qrDataUri(reservation.pickupCode)')
    expect(ordersView).toContain('orderTab')
    expect(savedView).toContain('filteredPlaces')
    expect(err404).toContain('errPrefix')
    expect(err500).toContain('server_error_title')
    expect(nativeHome).toContain('native-home-rescue')
    expect(nativeDiscover).toContain('native-discover-rescue')
    expect(nativeShares).toContain('regionalFarms')
  })
})
