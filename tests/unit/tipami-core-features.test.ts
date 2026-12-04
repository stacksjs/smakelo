import { describe, expect, test } from 'bun:test'
import { placeViewModel } from '../../app/Actions/Business/place-view'
import { businessBySlug, isLocalsRecommended, searchBusinesses } from '../../app/Actions/Business/search'
import { activeSurplusBags, createSurplusBag, reserveSurplusBag } from '../../app/Actions/Business/surplus'
import { buyerLoyaltyOverview, configureLoyaltyProgram, recordLoyaltyStamp, redeemLoyaltyCard } from '../../app/Actions/Loyalty/rewards'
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
})
