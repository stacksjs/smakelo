import { describe, expect, test } from 'bun:test'
import { publicFarmPlans } from '../../app/Actions/Csa/membership'
import { renderListOgCard, renderPersonOgCard, renderPlaceOgCard } from '../../app/Actions/Media/og-card'
import { submitPartnerInquiry } from '../../app/Actions/Merchant/inquiries'
import { voteOnReview } from '../../app/Actions/Review/write'
import { recentActivity } from '../../app/Actions/Social/activity'
import { createPlaceCheckin, placeCheckinsFor } from '../../app/Actions/Social/checkins'
import { featuredTasters, followedProofForBusinesses, trendingDishes } from '../../app/Actions/Social/discovery'
import { addBusinessToList, cloneCuratedList, createCuratedList, deleteCuratedList, followTaster, publicListsFeaturingBusiness, updateCuratedList } from '../../app/Actions/Social/lists'
import { markSocialNotificationsRead, socialNotificationsFor } from '../../app/Actions/Social/notifications'
import { ensureProfile, publicProfile, updateProfile } from '../../app/Actions/Social/profile'
import { globalTypeahead } from '../../app/Actions/Social/typeahead'
import { customerForAccount } from '../../app/Actions/Visitor/identity'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

async function seedWorld() {
  const marketSlug = `los-angeles-${Math.random().toString(36).slice(2, 8)}`
  const [marketId] = database.seed('markets', [factory.market({ slug: marketSlug })])
  const [ramenId, cafeId] = database.seed('businesses', [
    factory.business({ slug: 'little-bird-ramen', name: 'Little Bird Ramen', type: 'restaurant', cuisine: 'Ramen', city: 'Santa Monica', is_partner: 1, market_id: marketId, rating_average: 4.9, rating_count: 14 }),
    factory.business({ slug: 'ember-coffee', name: 'Ember Coffee', type: 'cafe', cuisine: 'Coffee', city: 'Venice', is_partner: 1, market_id: marketId, rating_average: 4.7, rating_count: 9 }),
  ])
  database.seed('products', [
    factory.product({ business_id: ramenId, name: 'Chicken Paitan Ramen', description: 'Rich chicken broth', price: 1850, is_available: 1 }),
    factory.product({ business_id: cafeId, name: 'Oat Flat White', description: 'Single origin espresso', price: 625, is_available: 1 }),
  ])
  const [mayaId, noorId] = database.seed('users', [
    { uuid: crypto.randomUUID(), name: 'Maya Okafor', email: 'maya@demo.tipami.invalid', password: 'hash' },
    { uuid: crypto.randomUUID(), name: 'Noor Haddad', email: 'noor@demo.tipami.invalid', password: 'hash' },
  ])
  const mayaCustomer = await customerForAccount(mayaId!)
  const noorCustomer = await customerForAccount(noorId!)
  const [reviewId] = database.seed('business_reviews', [
    { uuid: crypto.randomUUID(), business_id: ramenId, customer_id: mayaCustomer, rating: 5, title: 'Best broth', body: 'Silky paitan.', is_published: 1, owner_response: 'Thank you Maya!', created_at: '2026-12-01 12:00:00' },
  ])
  database.seed('favorites', [
    { uuid: crypto.randomUUID(), business_id: ramenId, customer_id: mayaCustomer, note: '' },
    { uuid: crypto.randomUUID(), business_id: ramenId, customer_id: noorCustomer, note: '' },
  ])
  return { marketSlug, ramenId: ramenId!, cafeId: cafeId!, mayaId: mayaId!, noorId: noorId!, reviewId: reviewId! }
}

describe('social platform upgrades', () => {
  test('check-ins appear in place check-ins and the live activity feed', async () => {
    const world = await seedWorld()
    await ensureProfile(world.mayaId)

    const made = await createPlaceCheckin(world.mayaId, 'little-bird-ramen', {
      dishName: 'Chicken Paitan Ramen',
      note: 'Sit at the counter.',
    })
    expect(made.ok).toBe(true)

    const list = await placeCheckinsFor('little-bird-ramen')
    expect(list).toHaveLength(1)
    expect(list[0]!.dishName).toBe('Chicken Paitan Ramen')

    const feed = await recentActivity({ market: world.marketSlug, limit: 10 })
    const entry = feed.items.find(item => item.kind === 'checkin')
    expect(entry).toBeDefined()
    expect(entry!.dishName).toBe('Chicken Paitan Ramen')
    expect(entry!.place?.slug).toBe('little-bird-ramen')
  })

  test('curated lists support edit, clone, and delete, and surface followed proof', async () => {
    const world = await seedWorld()
    await ensureProfile(world.mayaId)
    await followTaster(world.noorId, world.mayaId)

    const created = await createCuratedList(world.mayaId, {
      title: 'Late-night bowls',
      description: 'Broth after nine.',
      city: 'Santa Monica',
    })
    expect(created.ok).toBe(true)
    if (!created.ok)
      return

    await addBusinessToList(world.mayaId, created.list.slug, 'little-bird-ramen', {
      note: 'Order extra ajitama.',
      recommendedDish: 'Chicken Paitan Ramen',
    })

    const updated = await updateCuratedList(world.mayaId, created.list.slug, {
      title: 'Late-night Santa Monica bowls',
      description: 'Rich broths and counter seats.',
    })
    expect(updated.ok).toBe(true)
    if (updated.ok) {
      expect(updated.list.title).toBe('Late-night Santa Monica bowls')
      expect(updated.list.items[0]!.latitude).not.toBeNull()
    }

    const proof = await followedProofForBusinesses(world.noorId, ['little-bird-ramen', 'ember-coffee'])
    expect(proof['little-bird-ramen']?.count).toBe(1)
    expect(proof['little-bird-ramen']?.tasters[0]!.name).toBe('Maya Okafor')
    expect(proof['little-bird-ramen']?.tasters[0]!.listTitle).toBe('Late-night Santa Monica bowls')
    expect(proof['ember-coffee']).toBeUndefined()

    const cloned = await cloneCuratedList(world.noorId, created.list.slug)
    expect(cloned.ok).toBe(true)
    if (cloned.ok) {
      expect(cloned.list.authorUserId).toBe(world.noorId)
      expect(cloned.list.items).toHaveLength(1)
    }

    const forbidden = await deleteCuratedList(world.noorId, created.list.slug)
    expect(forbidden.ok).toBe(false)
    const deleted = await deleteCuratedList(world.mayaId, created.list.slug)
    expect(deleted.ok).toBe(true)
  })

  test('social notifications aggregate follows, helpful votes, and owner replies and mark read', async () => {
    const world = await seedWorld()
    await followTaster(world.noorId, world.mayaId)
    await voteOnReview(world.reviewId, undefined, true, world.noorId)

    const inbox = await socialNotificationsFor(world.mayaId)
    expect(inbox.unreadCount).toBeGreaterThanOrEqual(2)
    expect(inbox.items.map(i => i.kind)).toContain('follow')
    expect(inbox.items.map(i => i.kind)).toContain('helpful')
    expect(inbox.items.map(i => i.kind)).toContain('owner_reply')

    await markSocialNotificationsRead(world.mayaId)
    const afterRead = await socialNotificationsFor(world.mayaId)
    expect(afterRead.unreadCount).toBe(0)
  })

  test('taster search, taste overlap, trending dishes, dietary profile, and unified typeahead work end-to-end', async () => {
    const world = await seedWorld()
    const mayaProfile = await ensureProfile(world.mayaId)
    await updateProfile(world.mayaId, {
      bio: 'Noodle hunter in Santa Monica.',
      city: 'Santa Monica',
      dietaryTags: ['vegetarian', 'vegan', 'invalid_tag'],
      allergenExclusions: ['nuts', 'shellfish', 'nope'],
    })

    const own = await publicProfile(mayaProfile!.handle, world.mayaId)
    expect(own!.dietaryTags).toEqual(['vegetarian', 'vegan'])
    expect(own!.allergenExclusions).toEqual(['nuts', 'shellfish'])
    // Dietary preferences stay private to the owner.
    const visitorView = await publicProfile(mayaProfile!.handle, world.noorId)
    expect(visitorView!.dietaryTags).toEqual([])

    const searched = await featuredTasters({ market: world.marketSlug, query: 'Noodle', viewerUserId: world.noorId })
    expect(searched).toHaveLength(1)
    expect(searched[0]!.name).toBe('Maya Okafor')
    expect(searched[0]!.overlapCount).toBe(1)

    const dishes = await trendingDishes({ market: world.marketSlug, limit: 4 })
    expect(dishes.length).toBeGreaterThanOrEqual(2)
    expect(dishes.map(d => d.dishName)).toContain('Chicken Paitan Ramen')

    const hits = await globalTypeahead('Paitan', { market: world.marketSlug })
    expect(hits.dishes.map(d => d.name)).toContain('Chicken Paitan Ramen')
    const tasterHits = await globalTypeahead('Maya', { market: world.marketSlug })
    expect(tasterHits.tasters.map(t => t.name)).toContain('Maya Okafor')
  })

  test('place curated list discovery, profile Taste DNA, partner inquiries, and public farm boxes work', async () => {
    const world = await seedWorld()
    await createPlaceCheckin(world.mayaId, 'little-bird-ramen', { dishName: 'Chicken Paitan Ramen' })
    const created = await createCuratedList(world.mayaId, {
      title: 'Best Santa Monica Noodles',
      city: 'Santa Monica',
      isPublic: true,
    })
    expect(created.ok).toBe(true)
    if (created.ok)
      await addBusinessToList(world.mayaId, created.list.slug, 'little-bird-ramen', { recommendedDish: 'Chicken Paitan Ramen' })

    const featuring = await publicListsFeaturingBusiness('little-bird-ramen', 5)
    expect(featuring).toHaveLength(1)
    expect(featuring[0]!.title).toBe('Best Santa Monica Noodles')

    const mayaProfile = await ensureProfile(world.mayaId)
    const view = await publicProfile(mayaProfile!.handle, world.noorId)
    expect(view!.counts.checkins).toBe(1)
    expect(view!.topCuisines[0]?.name).toBe('Ramen')
    expect(view!.lists[0]?.coverPhoto).toBeTruthy()

    const badInquiry = await submitPartnerInquiry({ businessName: 'X', contactName: 'A', contactEmail: 'not-an-email' })
    expect(badInquiry.ok).toBe(false)
    const okInquiry = await submitPartnerInquiry({
      businessName: 'Sunburst Bakery',
      businessType: 'bakery',
      city: 'Venice',
      contactName: 'Lena Park',
      contactEmail: 'lena@sunburst.test',
      monthlyOrders: 420,
      notes: 'Excited to switch off 30% apps.',
    })
    expect(okInquiry.ok).toBe(true)
    if (okInquiry.ok)
      expect(okInquiry.inquiry.id).toBeGreaterThan(0)

    const farmPlans = await publicFarmPlans({ limit: 6 })
    expect(Array.isArray(farmPlans)).toBe(true)
  })

  test('dynamic OG cards render valid JPEG images for places, lists, and people', async () => {
    const world = await seedWorld()
    const profile = await ensureProfile(world.mayaId)
    const created = await createCuratedList(world.mayaId, { title: 'Best Broth', city: 'Santa Monica' })
    expect(created.ok).toBe(true)
    if (!created.ok)
      return
    await addBusinessToList(world.mayaId, created.list.slug, 'little-bird-ramen')

    const [placeJpg, listJpg, personJpg] = await Promise.all([
      renderPlaceOgCard('little-bird-ramen'),
      renderListOgCard(created.list.slug),
      renderPersonOgCard(profile!.handle),
    ])

    for (const bytes of [placeJpg, listJpg, personJpg]) {
      expect(bytes).not.toBeNull()
      expect(bytes!.length).toBeGreaterThan(5000)
      // JPEG SOI magic bytes: 0xFF 0xD8 0xFF
      expect(bytes![0]).toBe(0xFF)
      expect(bytes![1]).toBe(0xD8)
      expect(bytes![2]).toBe(0xFF)
    }
  })
})
