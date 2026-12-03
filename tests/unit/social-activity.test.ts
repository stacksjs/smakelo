import { describe, expect, test } from 'bun:test'
import { regionBySlug } from '../../app/Actions/Business/regions'
import { voteOnReview } from '../../app/Actions/Review/write'
import { recentActivity } from '../../app/Actions/Social/activity'
import { featuredCuratedLists, featuredTasters } from '../../app/Actions/Social/discovery'
import { addBusinessToList, createCuratedList, followTaster, removeBusinessFromList } from '../../app/Actions/Social/lists'
import { ensureProfile, publicProfile, updateProfile } from '../../app/Actions/Social/profile'
import { customerForAccount, customerForVisitor } from '../../app/Actions/Visitor/identity'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

/** Two places in one market, an account that reviews, and a guest who does too. */
async function seedScene() {
  const marketSlug = `los-angeles-${Math.random().toString(36).slice(2, 8)}`
  const [marketId] = database.seed('markets', [factory.market({ slug: marketSlug })])
  const [tacosId, cafeId] = database.seed('businesses', [
    factory.business({ slug: 'taqueria-sol', name: 'Taqueria Sol', type: 'restaurant', is_partner: 1, market_id: marketId }),
    factory.business({ slug: 'fog-and-filter', name: 'Fog & Filter', type: 'cafe', is_partner: 1, market_id: marketId }),
  ])
  const [mayaId, noorId] = database.seed('users', [
    { uuid: crypto.randomUUID(), name: 'Maya Okafor', email: 'maya@demo.tipami.invalid', password: 'hash' },
    { uuid: crypto.randomUUID(), name: 'Noor Haddad', email: 'noor@demo.tipami.invalid', password: 'hash' },
  ])
  const mayaCustomer = await customerForAccount(mayaId!)
  const guestCustomer = await customerForVisitor('activityvisitor12345', 'Passing Guest')

  const [older, newer, guestReview, hidden] = database.seed('business_reviews', [
    { uuid: crypto.randomUUID(), business_id: tacosId, customer_id: mayaCustomer, rating: 5, title: '', body: 'Birria worth the queue.', is_published: 1, created_at: '2026-11-02 12:00:00' },
    { uuid: crypto.randomUUID(), business_id: cafeId, customer_id: mayaCustomer, rating: 4, title: '', body: 'A flat white that tastes of coffee, and a seat by the window if you are early.', is_published: 1, created_at: '2026-11-20 09:30:00' },
    { uuid: crypto.randomUUID(), business_id: tacosId, customer_id: guestCustomer, rating: 3, title: '', body: 'Fine. Loud.', is_published: 1, created_at: '2026-11-10 18:00:00' },
    { uuid: crypto.randomUUID(), business_id: tacosId, customer_id: mayaCustomer, rating: 1, title: '', body: 'Moderated away.', is_published: 0, created_at: '2026-11-25 18:00:00' },
  ])
  database.seed('review_photos', [
    { uuid: crypto.randomUUID(), business_review_id: newer, url: '/uploads/reviews/one.jpg', alt: 'Flat white', position: 0 },
    { uuid: crypto.randomUUID(), business_review_id: newer, url: '/uploads/reviews/two.jpg', alt: '', position: 1 },
  ])

  return { marketId: marketId!, marketSlug, tacosId: tacosId!, cafeId: cafeId!, mayaId: mayaId!, noorId: noorId!, older: older!, newer: newer!, guestReview: guestReview!, hidden: hidden! }
}

describe('the activity feed', () => {
  test('keeps city feeds and recommendations local when two cities share a market', async () => {
    await seedScene()
    const wuppertal = regionBySlug('wuppertal')!
    const gescher = regionBySlug('gescher')!
    const [marketId] = database.seed('markets', [factory.market({ slug: wuppertal.market })])
    const [cafe] = database.seed('businesses', [wuppertal, gescher].map(region => factory.business({
      slug: region.slug, market_id: marketId, is_partner: 1, latitude: region.latitude, longitude: region.longitude,
    })))
    const [reviewer, curator] = database.seed('users', ['Reviewer', 'Curator'].map(name => ({
      uuid: crypto.randomUUID(), name, email: `${name.toLowerCase()}@demo.tipami.invalid`, password: 'hash',
    })))
    await updateProfile(reviewer!, { isPublic: true })
    await updateProfile(curator!, { isPublic: true })
    database.seed('business_reviews', [{
      uuid: crypto.randomUUID(), business_id: cafe, customer_id: await customerForAccount(reviewer!),
      rating: 5, title: '', body: 'Worth visiting.', is_published: 1,
    }])
    const list = await createCuratedList(curator!, { title: 'Gescher Farm Stops', city: 'Gescher', isPublic: true })
    if (!list.ok)
      throw new Error('Could not make the Gescher fixture list')
    expect((await addBusinessToList(curator!, list.list.slug, 'gescher', {})).ok).toBe(true)

    expect((await recentActivity({ region: wuppertal })).items.map(item => item.place?.slug)).toEqual(['wuppertal'])
    expect((await recentActivity({ region: gescher })).items.map(item => item.list?.slug)).toEqual([list.list.slug])
    expect((await featuredTasters({ region: wuppertal })).map(taster => taster.name)).toEqual(['Reviewer'])
    expect((await featuredTasters({ region: gescher })).map(taster => taster.name)).toEqual(['Curator'])
    expect(await featuredCuratedLists({ region: wuppertal })).toEqual([])
    expect((await featuredCuratedLists({ region: gescher })).map(item => item.slug)).toEqual([list.list.slug])

    expect((await addBusinessToList(curator!, list.list.slug, 'wuppertal')).ok).toBe(true)
    const wuppertalList = (await featuredCuratedLists({ region: wuppertal }))[0]!
    expect(wuppertalList.itemCount).toBe(2)
    expect(wuppertalList.previewPlaces.map(place => place.slug)).toEqual(['wuppertal', 'gescher'])
  })

  test('lists published reviews newest first, with who wrote them and where', async () => {
    const scene = await seedScene()
    const feed = await recentActivity({ limit: 10 })

    expect(feed.items.map(item => item.id)).toEqual([`review-${scene.newer}`, `review-${scene.guestReview}`, `review-${scene.older}`])

    const [first, guest] = feed.items
    expect(first!.kind).toBe('review')
    expect(first!.person.name).toBe('Maya Okafor')
    expect(first!.person.initials).toBe('MO')
    expect(first!.place?.slug).toBe('fog-and-filter')
    expect(first!.rating).toBe(4)
    expect(first!.photos.map(photo => photo.url)).toEqual(['/uploads/reviews/one.jpg', '/uploads/reviews/two.jpg'])

    // An account has a profile to link to. A guest has a name and nothing else.
    expect(first!.person.handle).toMatch(/^maya-okafor-[a-z0-9]+$/)
    expect(guest!.person.name).toBe('Passing Guest')
    expect(guest!.person.handle).toBeNull()
  })

  test('never shows a review that moderation took down', async () => {
    const scene = await seedScene()
    const feed = await recentActivity({ limit: 10 })
    expect(feed.items.some(item => item.id === `review-${scene.hidden}`)).toBe(false)
  })

  test('filters by the kind of place and pages without repeating', async () => {
    const scene = await seedScene()

    const cafes = await recentActivity({ type: 'cafe', limit: 10 })
    expect(cafes.items.map(item => item.id)).toEqual([`review-${scene.newer}`])

    const pageOne = await recentActivity({ limit: 2 })
    expect(pageOne.items).toHaveLength(2)
    expect(pageOne.nextOffset).toBe(2)

    const pageTwo = await recentActivity({ limit: 2, offset: pageOne.nextOffset! })
    expect(pageTwo.items.map(item => item.id)).toEqual([`review-${scene.older}`])
    expect(pageTwo.nextOffset).toBeNull()
  })

  test('keeps a long review to an excerpt and says so', async () => {
    const scene = await seedScene()
    database.connection().query('UPDATE business_reviews SET body = ? WHERE id = ?').run('word '.repeat(120).trim(), scene.older)

    const feed = await recentActivity({ limit: 10 })
    const item = feed.items.find(entry => entry.id === `review-${scene.older}`)!
    expect(item.excerpt.length).toBeLessThanOrEqual(281)
    expect(item.truncated).toBe(true)
  })

  test('scopes the feed to followed tasters, includes market lists, and marks viewer helpful votes', async () => {
    const scene = await seedScene()
    await ensureProfile(scene.mayaId)
    await followTaster(scene.noorId, scene.mayaId)

    const created = await createCuratedList(scene.mayaId, {
      title: 'Westside Coffee & Tacos',
      description: 'Two stops worth the walk.',
      city: 'Santa Monica',
      isPublic: true,
    })
    expect(created.ok).toBe(true)
    if (!created.ok)
      return

    await addBusinessToList(scene.mayaId, created.list.slug, 'fog-and-filter', {
      note: 'Sit by the window.',
      recommendedDish: 'Flat white',
    })

    await voteOnReview(scene.newer, undefined, true, scene.noorId)

    const followingFeed = await recentActivity({
      market: scene.marketSlug,
      followingUserId: scene.noorId,
      viewerUserId: scene.noorId,
      limit: 10,
    })
    // Includes Maya's public list in the market AND her reviews, excludes Passing Guest.
    expect(followingFeed.items.some(item => item.kind === 'list' && item.list?.slug === created.list.slug)).toBe(true)
    expect(followingFeed.items.some(item => item.id === `review-${scene.guestReview}`)).toBe(false)

    const votedReview = followingFeed.items.find(item => item.id === `review-${scene.newer}`)!
    expect(votedReview.reviewId).toBe(scene.newer)
    expect(votedReview.voted).toBe(true)
    expect(votedReview.helpfulCount).toBe(1)

    const tasters = await featuredTasters({ market: scene.marketSlug, viewerUserId: scene.noorId, limit: 6 })
    expect(tasters.length).toBeGreaterThanOrEqual(1)
    expect(tasters[0]!.name).toBe('Maya Okafor')
    expect(tasters[0]!.isFollowing).toBe(true)
    expect(tasters[0]!.counts.lists).toBe(1)

    const lists = await featuredCuratedLists({ market: scene.marketSlug, limit: 6 })
    expect(lists.map(list => list.slug)).toContain(created.list.slug)
    expect(lists[0]!.previewPlaces.map(place => place.slug)).toContain('fog-and-filter')

    const removed = await removeBusinessFromList(scene.mayaId, created.list.slug, 'fog-and-filter')
    expect(removed.ok).toBe(true)
    if (removed.ok)
      expect(removed.list.items).toHaveLength(0)
  })
})

describe('a public profile', () => {
  test('gathers what a person has already said in public', async () => {
    const scene = await seedScene()
    const mine = await ensureProfile(scene.mayaId)
    await followTaster(scene.noorId, scene.mayaId)

    const profile = await publicProfile(mine!.handle, scene.noorId)
    expect(profile).not.toBeNull()
    expect(profile!.name).toBe('Maya Okafor')
    expect(profile!.counts).toMatchObject({ reviews: 2, photos: 2, followers: 1, following: 0 })
    // Five stars down to one: the moderated one-star review is not counted.
    expect(profile!.ratings).toEqual([1, 1, 0, 0, 0])
    expect(profile!.isFollowing).toBe(true)
    expect(profile!.isMe).toBe(false)
    expect(profile!.saved).toEqual([])

    expect(profile!.photos.map(photo => photo.url)).toEqual(['/uploads/reviews/one.jpg', '/uploads/reviews/two.jpg'])
    expect(profile!.photos[0]!.placeSlug).toBe('fog-and-filter')
    // Noor never opened her profile; it is made the first time she is listed.
    expect(profile!.followers.map(person => person.name)).toEqual(['Noor Haddad'])
    expect(profile!.following).toEqual([])

    const timeline = await recentActivity({ authorUserId: scene.mayaId, limit: 10 })
    expect(timeline.items.map(item => item.id)).toEqual([`review-${scene.newer}`, `review-${scene.older}`])
  })

  test('is closed to everyone but its owner once made private, and drops out of the feed as a link', async () => {
    const scene = await seedScene()
    const mine = await ensureProfile(scene.mayaId)

    const saved = await updateProfile(scene.mayaId, { bio: '  Eats late.  ', city: 'Santa Monica', isPublic: false })
    expect(saved.ok).toBe(true)

    expect(await publicProfile(mine!.handle, scene.noorId)).toBeNull()
    expect(await publicProfile(mine!.handle, null)).toBeNull()

    const own = await publicProfile(mine!.handle, scene.mayaId)
    expect(own!.isMe).toBe(true)
    expect(own!.bio).toBe('Eats late.')
    expect(own!.city).toBe('Santa Monica')

    // The reviews stay on the places they were written about, under the same
    // name. What goes is the way from them to everything else she wrote.
    const feed = await recentActivity({ limit: 10 })
    expect(feed.items.find(item => item.id === `review-${scene.newer}`)!.person.handle).toBeNull()
  })

  test('shows saved places only when the owner asked for that', async () => {
    const scene = await seedScene()
    const mine = await ensureProfile(scene.mayaId)
    const customerId = await customerForAccount(scene.mayaId)
    database.seed('favorites', [{ uuid: crypto.randomUUID(), business_id: scene.cafeId, customer_id: customerId, note: '' }])

    expect((await publicProfile(mine!.handle, null))!.saved).toEqual([])

    await updateProfile(scene.mayaId, { showsSaved: true })
    const open = await publicProfile(mine!.handle, null)
    expect(open!.saved.map(place => place.slug)).toEqual(['fog-and-filter'])
  })

  test('refuses a bio that is too long', async () => {
    const scene = await seedScene()
    const result = await updateProfile(scene.mayaId, { bio: 'x'.repeat(400) })
    expect(result.ok).toBe(false)
  })
})
