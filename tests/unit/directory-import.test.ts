import { randomUUID } from 'node:crypto'
import { expect, test } from 'bun:test'
import { applyDirectoryImport, readDirectorySnapshot, reviewDirectoryImport } from '../../app/Actions/Admin/directory-import'
import { businessBySlug } from '../../app/Actions/Business/search'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase({ auth: true })

function entry(overrides: Record<string, unknown> = {}) {
  return {
    sourceId: 'node/1001', slug: 'reviewed-cafe', name: 'Reviewed Café', type: 'cafe', address: '19 Main Street',
    city: 'Venice', postalCode: '90291', cuisine: 'Coffee', latitude: 33.99, longitude: -118.47,
    hours: [{ day: 1, open: 600, close: 840 }], ...overrides,
  }
}

function snapshot(...listings: ReturnType<typeof entry>[]) {
  return readDirectorySnapshot({ region: 'los-angeles', listings })
}

test('imports only the reviewed rows without enabling ordering or replacing an existing URL', async () => {
  const [market] = database.seed('markets', [factory.market({ slug: 'los-angeles' })])
  const [existing] = database.seed('businesses', [factory.business({
    source: 'osm', source_id: 'node/1001', slug: 'original-cafe', market_id: market, address: '11 Main Street',
    name: 'Name corrected by the operator', source_name: 'Reviewed Cafe', description: 'An editorial description', latitude: 33.99, longitude: -118.47,
  })])
  database.seed('business_hours', [{ uuid: randomUUID(), business_id: existing, day_of_week: 1, opens_at: 540, closes_at: 900, is_closed: 0 }])
  const [customer] = database.seed('customers', [{ name: 'Diner', email: 'directory-diner@example.invalid', avatar: '' }])
  const [favorite] = database.seed('favorites', [{ customer_id: customer, business_id: existing, note: 'Lunch' }])
  const input = snapshot(entry(), entry({ sourceId: 'node/1002', slug: 'another-cafe', name: 'Another Cafe' }),
    entry({ sourceId: 'node/1003', slug: 'unselected', name: 'Unselected' }))
  const ids = ['node/1001', 'node/1002']
  const reviewed = await reviewDirectoryImport(input, ids)
  expect(reviewed.rows).toMatchObject([
    { status: 'change', slug: 'original-cafe', hours: { before: [{ day: 1, open: 540 }], after: [{ day: 1, open: 600 }] } },
    { status: 'add', slug: 'another-cafe' },
  ])
  expect(await applyDirectoryImport(input, ids, reviewed.revision)).toEqual({ added: 1, updated: 1 })
  assertDatabaseCount('businesses', 2)
  assertDatabaseHas('businesses', { id: existing, source_id: 'node/1001', source_name: 'Reviewed Café', slug: 'original-cafe', name: 'Name corrected by the operator', description: 'An editorial description', address: '19 Main Street' })
  assertDatabaseHas('business_hours', { business_id: existing, opens_at: 600, closes_at: 840 })
  assertDatabaseHas('favorites', { id: favorite, business_id: existing, note: 'Lunch' })
  assertDatabaseHas('businesses', { slug: 'another-cafe', source: 'osm', source_name: 'Another Cafe', is_partner: 0, offers_delivery: 0, offers_pickup: 0, offers_dine_in: 0, offers_shop: 0 })
  expect((await businessBySlug('original-cafe'))?.business.address).toBe('19 Main Street')
  expect(await businessBySlug('reviewed-cafe')).toBeNull()
  await expect(applyDirectoryImport(input, ids, reviewed.revision)).rejects.toThrow('changed')
  const retry = await reviewDirectoryImport(input, ids)
  expect(retry.rows.map(row => row.status)).toEqual(['unchanged', 'unchanged'])
  expect(await applyDirectoryImport(input, ids, retry.revision)).toEqual({ added: 0, updated: 0 })
})

test('an import respects takedowns, ownership, pending claims, curated profiles and merged listings', async () => {
  const [market] = database.seed('markets', [factory.market({ slug: 'los-angeles' })])
  const scenarios = [
    { slug: 'hidden', deleted_at: '2026-11-01' }, { slug: 'claimed', is_claimed: 1 }, { slug: 'partner', is_partner: 1 },
    { slug: 'pending' }, { slug: 'merged' }, { slug: 'survivor' },
    { slug: 'gjelina', source: 'curated', source_id: '' },
  ]
  const ids = database.seed('businesses', scenarios.map((values, i) => factory.business({
    market_id: market, source: 'osm', source_id: `node/${i + 1}`, name: values.slug, latitude: 33.99, longitude: -118.47, ...values,
  })))
  database.seed('claims', [{ uuid: randomUUID(), business_id: ids[3], status: 'pending', claimant_name: 'Operator', claimant_email: 'operator@example.test', message: '' }])
  database.seed('listing_merges', [{ source_business_id: ids[4], target_business_id: ids[5] }])
  const input = snapshot(...scenarios.map(({ slug }, i) => entry({ slug: i === 0 ? 'renamed-hidden' : slug, name: slug, sourceId: `node/${i + 1}` })))
  const reviewed = await reviewDirectoryImport(input, [])
  expect(reviewed.rows.map(row => row.status)).toEqual(scenarios.map(() => 'skipped'))
  const selected = ['node/1']
  const approval = await reviewDirectoryImport(input, selected)
  await expect(applyDirectoryImport(input, selected, approval.revision)).rejects.toThrow('protected or unresolved')
  assertDatabaseCount('businesses', scenarios.length)
  assertDatabaseHas('businesses', { id: ids[0], deleted_at: '2026-11-01' })
  assertDatabaseHas('listing_merges', { source_business_id: ids[4], target_business_id: ids[5] })
})

test('a reused provider ID cannot move an existing listing to a different business', async () => {
  const [market] = database.seed('markets', [factory.market({ slug: 'los-angeles' })])
  const [business] = database.seed('businesses', [factory.business({
    market_id: market, slug: 'former-cafe', name: 'Former Café', source: 'osm', source_id: 'node/1001',
    latitude: 33.99, longitude: -118.47, address: '11 Main Street',
  })])
  const input = snapshot(entry({ slug: 'new-cafe', name: 'New Café' }))
  const only = ['node/1001']
  const preview = await reviewDirectoryImport(input, only)
  expect(preview.rows).toMatchObject([{ status: 'skipped', slug: 'former-cafe', reason: 'provider name changed' }])
  await expect(applyDirectoryImport(input, only, preview.revision)).rejects.toThrow('protected or unresolved')
  assertDatabaseCount('businesses', 1)
  assertDatabaseHas('businesses', { id: business, name: 'Former Café', address: '11 Main Street' })
})

test('an old provider snapshot cannot republish the retired Surfside listing', async () => {
  database.seed('markets', [factory.market({ slug: 'los-angeles' })])
  const sourceId = 'node/5646833317'
  const input = snapshot(entry({ sourceId, slug: 'surfside', name: 'Surfside' }))
  const reviewed = await reviewDirectoryImport(input, [sourceId])
  expect(reviewed.rows).toMatchObject([{ slug: 'surfside', status: 'skipped', reason: 'retired listing' }])
  await expect(applyDirectoryImport(input, [sourceId], reviewed.revision)).rejects.toThrow('protected or unresolved')
  assertDatabaseCount('businesses', 0)

  const differentBusiness = snapshot(entry({ sourceId, slug: 'new-occupant', name: 'New Occupant' }))
  const successor = await reviewDirectoryImport(differentBusiness, [sourceId])
  expect(successor.rows).toMatchObject([{ slug: 'new-occupant', status: 'add' }])
})

test('the Surfside migration preserves the original listing and favorites', async () => {
  const [market] = database.seed('markets', [factory.market({ slug: 'los-angeles' })])
  const [listing] = database.seed('businesses', [factory.business({
    market_id: market, slug: 'surfside', name: 'Surfside', type: 'restaurant', source: 'curated', source_id: '',
    latitude: 33.987264, longitude: -118.473258,
  })])
  const [customer] = database.seed('customers', [{ name: 'Diner', email: 'surfside-diner@example.invalid', avatar: '' }])
  database.seed('favorites', [{ customer_id: customer, business_id: listing, note: 'Saved place' }])
  const sql = await Bun.file('database/migrations/1796265762000-hide-closed-surfside-directory-listing.sql').text()
  const connection = database.connection()
  const claim = randomUUID()
  database.seed('claims', [{ uuid: claim, business_id: listing, status: 'pending', claimant_name: 'Claimant', claimant_email: 'claimant@example.invalid', message: '' }])

  connection.exec(sql)
  expect(await businessBySlug('surfside')).not.toBeNull()

  connection.query("UPDATE claims SET status = 'rejected' WHERE uuid = ?").run(claim)
  connection.exec(sql)
  expect(await businessBySlug('surfside')).toBeNull()
  assertDatabaseHas('businesses', { id: listing, slug: 'surfside', name: 'Surfside', source: 'curated', source_id: '' })
  assertDatabaseHas('favorites', { customer_id: customer, business_id: listing, note: 'Saved place' })
})

test('directory review distinguishes the retired bakery from a different business at the same address', async () => {
  const [market] = database.seed('markets', [factory.market({ slug: 'nordrhein-westfalen' })])
  const location = { address: 'Ellenbeek 4', city: 'Wülfrath', postalCode: '42489', latitude: 51.284769, longitude: 7.049407 }
  const sourceId = 'node/2001'
  const input = readDirectorySnapshot({
    region: 'wuppertal',
    listings: [
      entry({ ...location, sourceId, slug: 'wuppertal-richrather-muhle', name: 'Richrather Mühle', type: 'bakery' }),
      entry({ ...location, sourceId: 'node/2002', slug: 'wuppertal-current-bakery', name: 'Current Bakery', type: 'bakery' }),
    ],
  })

  expect((await reviewDirectoryImport(input, [])).rows).toMatchObject([
    { slug: 'wuppertal-richrather-muhle', status: 'skipped', reason: 'retired listing' },
    { slug: 'wuppertal-current-bakery', status: 'add' },
  ])
  const reviewed = await reviewDirectoryImport(input, [sourceId])
  await expect(applyDirectoryImport(input, [sourceId], reviewed.revision)).rejects.toThrow('protected or unresolved')
  assertDatabaseCount('businesses', 0)

  database.seed('businesses', [factory.business({
    market_id: market, slug: 'wuppertal-richrather-muhle', name: 'Richrather Mühle', type: 'bakery',
    address: location.address, city: location.city, postal_code: location.postalCode,
    latitude: location.latitude, longitude: location.longitude, deleted_at: '2026-12-03',
  })])
  expect((await reviewDirectoryImport(input, ['node/2002'])).rows)
    .toMatchObject([{ status: 'skipped', reason: 'nearby existing listing' }])
})

test('the Ellenbeek migration hides only the historical bakery and preserves its saved references', async () => {
  const [market] = database.seed('markets', [factory.market({ slug: 'nordrhein-westfalen' })])
  const location = { market_id: market, address: 'Ellenbeek 4', city: 'Wülfrath', postal_code: '42489', latitude: 51.284769, longitude: 7.049407 }
  const slug = 'wuppertal-richrather-muhle'
  const [listing, neighbor] = database.seed('businesses', [
    factory.business({ ...location, slug, name: 'Richrather Mühle', type: 'bakery', source: 'curated', source_id: '' }),
    factory.business({ ...location, slug: 'wuppertal-current-bakery', name: 'Current Bakery', type: 'bakery', source: 'osm', source_id: 'node/2002' }),
  ])
  const [customer] = database.seed('customers', [{ name: 'Diner', email: 'ellenbeek-diner@example.invalid', avatar: '' }])
  database.seed('favorites', [{ customer_id: customer, business_id: listing, note: 'Saved place' }])
  const claim = randomUUID()
  database.seed('claims', [{ uuid: claim, business_id: listing, status: 'pending', claimant_name: 'Claimant', claimant_email: 'claimant@example.invalid', message: '' }])

  const sql = await Bun.file('database/migrations/1796274189008-hide-closed-ellenbeek-bakery.sql').text()
  const connection = database.connection()
  connection.exec(sql)
  expect(await businessBySlug(slug)).not.toBeNull()

  connection.query("UPDATE claims SET status = 'rejected' WHERE uuid = ?").run(claim)
  connection.query("UPDATE businesses SET source_id = 'node/2001' WHERE id = ?").run(listing)
  connection.exec(sql)
  expect(await businessBySlug(slug)).not.toBeNull()

  connection.query("UPDATE businesses SET source_id = '' WHERE id = ?").run(listing)
  connection.exec(sql)
  expect(await businessBySlug(slug)).toBeNull()
  assertDatabaseHas('businesses', { id: listing, slug, name: 'Richrather Mühle', source_id: '' })
  assertDatabaseHas('businesses', { id: neighbor, slug: 'wuppertal-current-bakery', deleted_at: null })
  assertDatabaseHas('favorites', { customer_id: customer, business_id: listing, note: 'Saved place' })
  const hidden = connection.query('SELECT deleted_at FROM businesses WHERE id = ?').get(listing)
  connection.exec(sql)
  expect(connection.query('SELECT deleted_at FROM businesses WHERE id = ?').get(listing)).toEqual(hidden)
})

test('The Mulberry gets its own listing while Plan Check retains its saved references', async () => {
  const [market] = database.seed('markets', [factory.market({ slug: 'los-angeles' })])
  const [previous] = database.seed('businesses', [factory.business({
    market_id: market, slug: 'plan-check', name: 'Plan Check', type: 'restaurant', source: 'curated', source_id: '',
    address: '1800 Sawtelle Boulevard', city: 'Los Angeles', postal_code: '90025', latitude: 34.043907, longitude: -118.445993,
  })])
  const [customer] = database.seed('customers', [{ name: 'Diner', email: 'sawtelle-favorite@example.invalid', avatar: '' }])
  database.seed('favorites', [{ customer_id: customer, business_id: previous, note: 'Saved place' }])
  const claim = randomUUID()
  database.seed('claims', [{ uuid: claim, business_id: previous, status: 'pending', claimant_name: 'Claimant', claimant_email: 'claimant@example.invalid', message: '' }])
  const sql = await Bun.file('database/migrations/1796274189000-publish-the-mulberry-at-former-plan-check-address.sql').text()
  const connection = database.connection()

  connection.exec(sql)
  expect(await businessBySlug('plan-check')).not.toBeNull()
  expect(await businessBySlug('the-mulberry')).toBeNull()

  connection.query("UPDATE claims SET status = 'rejected' WHERE uuid = ?").run(claim)
  const [conflict] = database.seed('businesses', [factory.business({ slug: 'the-mulberry', name: 'Unrelated listing' })])
  connection.exec(sql)
  expect(await businessBySlug('plan-check')).not.toBeNull()
  assertDatabaseHas('businesses', { id: conflict, name: 'Unrelated listing' })

  connection.query("UPDATE businesses SET slug = 'unrelated-listing' WHERE id = ?").run(conflict)
  connection.exec(sql)
  connection.exec(sql)
  expect(await businessBySlug('plan-check')).toBeNull()
  const current = (await businessBySlug('the-mulberry'))?.business
  expect(current).toMatchObject({
    name: 'The Mulberry', source_id: 'node/8356082493', is_partner: 0, is_claimed: 0,
    offers_delivery: 0, offers_pickup: 0, offers_dine_in: 0, offers_shop: 0,
  })
  expect(current!.id).not.toBe(previous)
  assertDatabaseHas('favorites', { customer_id: customer, business_id: previous, note: 'Saved place' })
  assertDatabaseHas('businesses', { id: previous, slug: 'plan-check', name: 'Plan Check', source_id: '' })
  assertDatabaseCount('businesses', 3)

  const stale = snapshot(entry({ sourceId: 'node/8356082493', slug: 'plan-check', name: 'Plan Check' }))
  const reviewed = await reviewDirectoryImport(stale, ['node/8356082493'])
  expect(reviewed.rows).toMatchObject([{ slug: 'plan-check', status: 'skipped', reason: 'retired listing' }])
})

test('publishes the reviewed West LA and Venice occupants independently of old claims', async () => {
  const [market] = database.seed('markets', [factory.market({ slug: 'los-angeles' })])
  const [greenOlive, cafeVenice] = database.seed('businesses', [
    factory.business({ market_id: market, slug: 'green-olive', name: 'Green Olive', type: 'restaurant', source: 'osm',
      address: '11086 Santa Monica Boulevard', latitude: 34.047406, longitude: -118.44365 }),
    factory.business({ market_id: market, slug: 'cafe-venice', name: 'Cafe Venice', type: 'cafe', source: 'osm',
      address: '', latitude: 33.990719, longitude: -118.476884 }),
  ])
  const [customer] = database.seed('customers', [{ name: 'Diner', email: 'saved-venice@example.invalid', avatar: '' }])
  database.seed('favorites', [greenOlive, cafeVenice].map(business_id => ({ customer_id: customer, business_id, note: 'Original occupant' })))
  const [claim] = database.seed('claims', [{
    uuid: randomUUID(), business_id: cafeVenice, status: 'pending', claimant_name: 'Claimant',
    claimant_email: 'claimant@example.invalid', message: '',
  }])
  const sql = await Bun.file('database/migrations/1796274189005-publish-reviewed-west-la-and-venice-replacements.sql').text()
  const connection = database.connection()
  connection.exec(sql)
  expect(await businessBySlug('green-olive')).toBeNull()
  expect(await businessBySlug('cafe-venice')).not.toBeNull()
  expect(await businessBySlug('ministry-of-coffee-venice')).toBeNull()
  const bbq = (await businessBySlug('bbq-rice-west-la'))!.business
  expect(bbq).toMatchObject({ source_id: 'node/5444430428', source_name: 'BBQ+Rice', is_partner: 0, is_claimed: 0 })
  expect(bbq.id).not.toBe(greenOlive)

  connection.query("UPDATE claims SET status = 'rejected' WHERE id = ?").run(claim!)
  const [conflict] = database.seed('businesses', [factory.business({ slug: 'unrelated-coffee', source: 'osm', source_id: 'node/5695534771' })])
  connection.exec(sql)
  expect(await businessBySlug('cafe-venice')).not.toBeNull()
  expect(await businessBySlug('ministry-of-coffee-venice')).toBeNull()
  connection.query("UPDATE businesses SET source_id = 'node/1234567' WHERE id = ?").run(conflict!)
  connection.exec(sql)
  connection.exec(sql)
  expect(await businessBySlug('cafe-venice')).toBeNull()
  const coffee = (await businessBySlug('ministry-of-coffee-venice'))!.business
  expect(coffee).toMatchObject({ source_id: 'node/5695534771', source_name: 'Ministry of Coffee', type: 'cafe', is_partner: 0, is_claimed: 0 })
  expect(coffee.id).not.toBe(cafeVenice)
  assertDatabaseHas('business_hours', { business_id: bbq.id, day_of_week: 0, opens_at: 660, closes_at: 1230 })
  assertDatabaseHas('business_hours', { business_id: coffee.id, day_of_week: 3, opens_at: 420, closes_at: 1020 })
  assertDatabaseCount('business_hours', 14)
  assertDatabaseHas('favorites', { customer_id: customer, business_id: greenOlive, note: 'Original occupant' })
  assertDatabaseHas('favorites', { customer_id: customer, business_id: cafeVenice, note: 'Original occupant' })
  assertDatabaseHas('claims', { id: claim, business_id: cafeVenice, status: 'rejected' })

  const stale = snapshot(
    entry({ sourceId: 'node/5444430428', slug: 'green-olive', name: 'Green Olive' }),
    entry({ sourceId: 'node/5695534771', slug: 'cafe-venice', name: 'Cafe Venice' }),
  )
  const review = await reviewDirectoryImport(stale, ['node/5444430428', 'node/5695534771'])
  expect(review.rows).toMatchObject([
    { slug: 'green-olive', status: 'skipped', reason: 'retired listing' },
    { slug: 'cafe-venice', status: 'skipped', reason: 'retired listing' },
  ])
})

test('a reviewed provider name can differ from the preserved display name', async () => {
  const [market] = database.seed('markets', [factory.market({ slug: 'los-angeles' })])
  const [original] = database.seed('businesses', [factory.business({
    market_id: market, slug: 'sushistop-sawtelle-north', name: 'SushiStop Sawtelle North', type: 'restaurant', source: 'curated',
    address: '2053 Sawtelle Boulevard', city: 'Los Angeles', postal_code: '90025', latitude: 34.039686, longitude: -118.442761,
  })])
  const [customer] = database.seed('customers', [{ name: 'Diner', email: 'sawtelle-diner@example.invalid', avatar: '' }])
  database.seed('favorites', [{ customer_id: customer, business_id: original, note: 'North' }])
  database.connection().exec(await Bun.file('database/migrations/1796265993000-link-reviewed-restaurant-map-identities.sql').text())

  const sourceId = 'node/6655857187'
  const input = snapshot(entry({ sourceId, slug: 'sushistop', name: 'SushiStop', type: 'restaurant', address: '2053 Sawtelle Boulevard',
    city: 'Los Angeles', postalCode: '90025', latitude: 34.039686, longitude: -118.442761, hours: [] }))
  const review = await reviewDirectoryImport(input, [sourceId])
  expect(review.rows).toMatchObject([{ slug: 'sushistop-sawtelle-north', status: 'unchanged' }])
  assertDatabaseHas('businesses', { id: original, slug: 'sushistop-sawtelle-north', name: 'SushiStop Sawtelle North', source_id: sourceId, source_name: 'SushiStop' })
  assertDatabaseHas('favorites', { customer_id: customer, business_id: original, note: 'North' })
})

test('a prior snapshot row can adopt its provider ID only while the reviewed database still matches', async () => {
  const [market] = database.seed('markets', [factory.market({ slug: 'los-angeles' })])
  const slug = 'danny-s-bistro-and-cafe'
  const name = "Danny's Bistro and Cafe"
  const [id] = database.seed('businesses', [factory.business({
    market_id: market, slug, name, source: 'curated', source_id: '', latitude: 33.987132, longitude: -118.473412,
  })])
  const input = snapshot(entry({ slug, name, latitude: 33.987132, longitude: -118.473412, hours: [] }))
  const only = ['node/1001']
  const initial = await reviewDirectoryImport(input, only)
  expect(initial.rows[0]?.status).toBe('change')
  database.connection().query('UPDATE businesses SET is_claimed = 1 WHERE id = ?').run(id)
  await expect(applyDirectoryImport(input, only, initial.revision)).rejects.toThrow('changed')
  assertDatabaseHas('businesses', { id, source_id: '', is_claimed: 1 })
  database.connection().query('UPDATE businesses SET is_claimed = 0 WHERE id = ?').run(id)
  const current = await reviewDirectoryImport(input, only)
  expect(await applyDirectoryImport(input, only, current.revision)).toEqual({ added: 0, updated: 1 })
  assertDatabaseHas('businesses', { id, slug, source: 'osm', source_id: 'node/1001', source_name: name })
})

test('validates provider IDs, coordinates, and opening intervals before reviewing', () => {
  expect(() => snapshot(entry({ sourceId: 'unknown' }))).toThrow('invalid')
  expect(() => snapshot(entry({ latitude: 51.27 }))).toThrow('invalid')
  expect(() => snapshot(entry({ hours: [{ day: 1, open: 600, close: 100 }] }))).toThrow('invalid')
  expect(() => snapshot(entry(), entry({ slug: 'second-place' }))).toThrow('repeats')
})
