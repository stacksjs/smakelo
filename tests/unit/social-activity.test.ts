import { describe, expect, test } from 'bun:test'
import { recentActivity } from '../../app/Actions/Social/activity'
import { followTaster } from '../../app/Actions/Social/lists'
import { ensureProfile, publicProfile, updateProfile } from '../../app/Actions/Social/profile'
import { customerForAccount, customerForVisitor } from '../../app/Actions/Visitor/identity'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

/** Two places in one market, an account that reviews, and a guest who does too. */
async function seedScene() {
  const [marketId] = database.seed('markets', [factory.market()])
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

  return { marketId: marketId!, tacosId: tacosId!, cafeId: cafeId!, mayaId: mayaId!, noorId: noorId!, older: older!, newer: newer!, guestReview: guestReview!, hidden: hidden! }
}

describe('the activity feed', () => {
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
