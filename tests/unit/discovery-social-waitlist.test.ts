import { describe, expect, test } from 'bun:test'
import { businessBySlug, searchBusinesses } from '../../app/Actions/Business/search'
import { advanceWaitlistEntry, businessWaitlist, joinWaitlist, setWaitlistEnabled } from '../../app/Actions/Dine/waitlist'
import { decideReviewFlag, flagReview, pendingReviewFlags } from '../../app/Actions/Review/moderation'
import { addBusinessToList, createCuratedList, followedTasterRecommendations, followTaster, publicCuratedList, unfollowTaster } from '../../app/Actions/Social/lists'
import { customerForAccount, customerForVisitor } from '../../app/Actions/Visitor/identity'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

describe('dish-level discovery, dietary filters, Bayesian ranking, and dish sentiment', () => {
  test('matches businesses by dish name, dietary tags, allergen exclusion, promo, and recommended sort', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const [b1, b2] = database.seed('businesses', [
      factory.business({
        name: 'Osteria Luna',
        slug: 'osteria-luna',
        cuisine: 'Italian',
        price_tier: 2,
        rating_average: 4.8,
        rating_count: 42,
        is_partner: 1,
        offers_delivery: 1,
        prep_time_minutes: 15,
        market_id: marketId,
      }),
      factory.business({
        name: 'Peanut Satay Cart',
        slug: 'peanut-satay-cart',
        cuisine: 'Thai',
        price_tier: 1,
        rating_average: 4.9,
        rating_count: 2, // low count, Bayesian rank should favour Osteria Luna
        is_partner: 1,
        offers_delivery: 1,
        prep_time_minutes: 35,
        market_id: marketId,
      }),
    ])
    const [cat1, cat2] = database.seed('categories', [
      { uuid: crypto.randomUUID(), business_id: b1, name: 'Pasta', slug: 'pasta-1', display_order: 1 },
      { uuid: crypto.randomUUID(), business_id: b2, name: 'Skewers', slug: 'skewers-2', display_order: 1 },
    ])
    database.seed('products', [
      factory.product({
        business_id: b1,
        category_id: cat1,
        name: 'Truffle Mushroom Gnocchi',
        price: 2100,
        dietary_tags: JSON.stringify(['vegan', 'dairy-free']),
        allergens: JSON.stringify(['wheat']),
      }),
      factory.product({
        business_id: b2,
        category_id: cat2,
        name: 'Peanut Tofu Satay',
        price: 1300,
        dietary_tags: JSON.stringify(['vegan']),
        allergens: JSON.stringify(['peanuts', 'soy']),
      }),
    ])
    database.seed('coupons', [{
      uuid: crypto.randomUUID(),
      business_id: b1,
      code: 'LUNA10',
      discount_type: 'percentage',
      discount_value: 10,
      is_active: 1,
    }])

    // Dish-level search finds Osteria Luna even though "truffle gnocchi" is not in the business name
    const byDish = await searchBusinesses({ q: 'truffle gnocchi' })
    expect(byDish).toHaveLength(1)
    expect(byDish[0]?.slug).toBe('osteria-luna')
    expect(byDish[0]?.matchingDishes[0]?.name).toBe('Truffle Mushroom Gnocchi')

    // Vegan + peanut-free excludes the satay cart
    const safeVegan = await searchBusinesses({ dietary: ['vegan'], excludeAllergens: ['peanuts'] })
    expect(safeVegan.map(b => b.slug)).toEqual(['osteria-luna'])

    // Promo filter
    const withPromo = await searchBusinesses({ hasPromo: true })
    expect(withPromo.map(b => b.slug)).toEqual(['osteria-luna'])
    expect(withPromo[0]?.hasActivePromo).toBe(true)

    // Bayesian recommended sort puts 4.8 (42 reviews) above 4.9 (2 reviews)
    const ranked = await searchBusinesses({ sort: 'recommended' })
    expect(ranked[0]?.slug).toBe('osteria-luna')
  })

  test('aggregates per-dish thumbs-up sentiment and crowd_favorite badges on businessBySlug', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const [bizId] = database.seed('businesses', [factory.business({
      slug: 'ramen-bar',
      name: 'Ramen Bar',
      is_partner: 1,
      market_id: marketId,
      loyalty_target_stamps: 8,
      loyalty_reward_cents: 1000,
    })])
    const [catId] = database.seed('categories', [{ uuid: crypto.randomUUID(), business_id: bizId, name: 'Bowls', slug: 'bowls', display_order: 1 }])
    const [prodId] = database.seed('products', [factory.product({ business_id: bizId, category_id: catId, name: 'Yuzu Shio Ramen', price: 1700 })])

    for (let i = 0; i < 4; i++) {
      const [orderId] = database.seed('orders', [{
        uuid: crypto.randomUUID(),
        business_id: bizId,
        status: 'DELIVERED',
        order_type: 'PICKUP',
        subtotal_cents: 1700,
        total_amount: 1700,
        currency: 'usd',
        tracking_token: crypto.randomUUID().replace(/-/g, '').slice(0, 24),
      }])
      database.seed('order_items', [{
        order_id: orderId,
        product_id: prodId,
        product_name: 'Yuzu Shio Ramen',
        price: 1700,
        quantity: 1,
        rating: 1,
      }])
    }

    const detail = await businessBySlug('ramen-bar')
    expect(detail).not.toBeNull()
    expect(detail!.inStorePriceGuarantee).toBe(true)
    expect(detail!.loyaltyProgram?.targetStamps).toBe(8)
    expect(detail!.topDishes[0]?.name).toBe('Yuzu Shio Ramen')
    expect(detail!.topDishes[0]?.approvalPercent).toBe(100)
    expect(detail!.topDishes[0]?.badge).toBe('crowd_favorite')
  })
})

describe('review moderation queue', () => {
  test('flags a review, lists it in moderation queue, hides it, and recalculates business rating', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const [bizId] = database.seed('businesses', [factory.business({ slug: 'mod-cafe', is_partner: 1, market_id: marketId, rating_average: 3, rating_count: 2 })])
    const authorId = await customerForVisitor('authorvisitor123456', 'Reviewer')
    const [goodId, badId] = database.seed('business_reviews', [
      { uuid: crypto.randomUUID(), business_id: bizId, customer_id: authorId, rating: 5, title: 'Great', body: 'Really wonderful local coffee spot.', is_published: 1 },
      { uuid: crypto.randomUUID(), business_id: bizId, customer_id: authorId, rating: 1, title: 'Spam', body: 'Buy cheap crypto at spam-link.invalid', is_published: 1 },
    ])
    expect(goodId).toBeGreaterThan(0)

    const flagged = await flagReview(badId!, { visitorToken: 'reportervisitor12345', userId: null }, {
      reason: 'spam',
      details: 'Promotional link spam',
    })
    expect(flagged.ok).toBe(true)
    if (!flagged.ok)
      return

    const queue = await pendingReviewFlags()
    expect(queue.some(f => f.id === flagged.flagId)).toBe(true)

    const hidden = await decideReviewFlag(flagged.flagId, 'hide_review')
    expect(hidden.ok).toBe(true)

    const updatedBiz = database.connection().query<{ rating_average: number, rating_count: number }, [number]>(
      'SELECT rating_average, rating_count FROM businesses WHERE id = ?',
    ).get(bizId!)
    expect(updatedBiz?.rating_count).toBe(1)
    expect(updatedBiz?.rating_average).toBe(5)
  })
})

describe('local taster social graph and curated lists', () => {
  test('follows a taster, creates a shareable food list, and surfaces friend recommendations', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    const [bizId] = database.seed('businesses', [factory.business({ slug: 'taqueria-sol', name: 'Taqueria Sol', is_partner: 1, market_id: marketId })])
    const [aliceId, bobId] = database.seed('users', [
      { uuid: crypto.randomUUID(), name: 'Alice', email: 'alice@demo.tipami.invalid', password: 'hash' },
      { uuid: crypto.randomUUID(), name: 'Bob', email: 'bob@demo.tipami.invalid', password: 'hash' },
    ])

    const bobCustomerId = await customerForAccount(bobId!)
    database.seed('business_reviews', [{
      uuid: crypto.randomUUID(),
      business_id: bizId,
      customer_id: bobCustomerId,
      rating: 5,
      title: 'Best birria on the westside',
      body: 'Crispy consomme tacos every single time.',
      dishes: 'Quesabirria',
      is_published: 1,
    }])

    const followed = await followTaster(aliceId!, bobId!)
    expect(followed.ok).toBe(true)

    const created = await createCuratedList(bobId!, {
      title: 'Westside Late Night Eats',
      description: 'My go-to spots after 9pm',
      city: 'Santa Monica',
    })
    expect(created.ok).toBe(true)
    if (!created.ok)
      return

    const added = await addBusinessToList(bobId!, created.list.slug, 'taqueria-sol', {
      note: 'Order extra consomme',
      recommendedDish: 'Quesabirria',
    })
    expect(added.ok).toBe(true)

    const pub = await publicCuratedList(created.list.slug)
    expect(pub?.items).toHaveLength(1)
    expect(pub?.items[0]?.recommendedDish).toBe('Quesabirria')

    const recs = await followedTasterRecommendations(aliceId!)
    expect(recs.length).toBeGreaterThanOrEqual(2)
    expect(recs[0]?.tasterName).toBe('Bob')

    const unfollowed = await unfollowTaster(aliceId!, bobId!)
    expect(unfollowed.following).toBe(false)
  })
})

describe('live dine-in waitlist', () => {
  test('joins waitlist, calculates queue position, notifies party, and seats them', async () => {
    const [marketId] = database.seed('markets', [factory.market()])
    database.seed('businesses', [factory.business({ slug: 'oyster-bar', name: 'Oyster Bar', is_partner: 1, offers_dine_in: 1, market_id: marketId })])

    const enabled = await setWaitlistEnabled('oyster-bar', true)
    expect(enabled.ok).toBe(true)

    const p1 = await joinWaitlist('oyster-bar', { visitorToken: 'waitlistguest1111111', userId: null }, {
      guestName: 'Maya',
      partySize: 2,
    })
    const p2 = await joinWaitlist('oyster-bar', { visitorToken: 'waitlistguest2222222', userId: null }, {
      guestName: 'Devon',
      partySize: 6,
    })
    expect(p1.ok && p2.ok).toBe(true)
    if (!p1.ok || !p2.ok)
      return

    expect(p1.entry.position).toBe(1)
    expect(p2.entry.position).toBe(2)
    expect(p2.entry.quotedWaitMinutes).toBeGreaterThan(p1.entry.quotedWaitMinutes)

    const queue = await businessWaitlist('oyster-bar')
    expect(queue.ok).toBe(true)
    if (queue.ok)
      expect(queue.entries).toHaveLength(2)

    const notified = await advanceWaitlistEntry('oyster-bar', p1.entry.uuid, 'notified')
    expect(notified.ok).toBe(true)
    if (notified.ok)
      expect(notified.entry.notifiedAt).not.toBeNull()

    const seated = await advanceWaitlistEntry('oyster-bar', p1.entry.uuid, 'seated')
    expect(seated.ok).toBe(true)
    const afterSeat = await businessWaitlist('oyster-bar')
    if (afterSeat.ok)
      expect(afterSeat.entries).toHaveLength(1)
  })
})
