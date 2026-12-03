import { createHash, randomUUID } from 'node:crypto'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import type { DatabaseSchema } from '@stacksjs/database'
import { IMPORTED_LISTINGS } from '../../../database/data/businesses'
import { isRetiredOsmListing } from '../../../database/data/retired-osm-listings'
import { distanceInMeters } from '../Business/geo'
import { regionBySlug } from '../Business/regions'

const types = ['restaurant', 'cafe', 'bakery', 'grocery', 'farm'] as const
type DirectoryType = typeof types[number]
type Hour = { day: number, open: number, close: number }
interface Listing {
  sourceId: string
  slug: string
  name: string
  type: DirectoryType
  cuisine: string
  address: string
  city: string
  postalCode: string
  latitude: number
  longitude: number
  hours: Hour[]
}

interface Snapshot { region: string, listings: Listing[] }

function boundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && value === value.trim() && !/[\u0000-\u001F\u007F]/.test(value)
}

function hourIsValid(hour: Hour): boolean {
  return Boolean(hour) && Number.isInteger(hour.day) && hour.day >= 0 && hour.day <= 6
    && Number.isInteger(hour.open) && Number.isInteger(hour.close)
    && hour.open >= 0 && hour.open < 1440 && hour.close > hour.open && hour.close <= hour.open + 1440
}

export function readDirectorySnapshot(input: unknown): Snapshot {
  const snapshot = input as Partial<Snapshot> | null
  const region = typeof snapshot?.region === 'string' ? regionBySlug(snapshot.region) : null
  if (!region || !Array.isArray(snapshot?.listings) || snapshot.listings.length < 1 || snapshot.listings.length > 400)
    throw new Error('A snapshot must name one supported region and contain 1 to 400 listings.')

  const { south, west, north, east } = region.box
  const ids = new Set<string>()
  const slugs = new Set<string>()
  const listings = snapshot.listings.map((entry) => {
    if (!entry || !boundedText(entry.sourceId, 120) || !/^node\/[1-9]\d*$/.test(entry.sourceId)
      || !boundedText(entry.slug, 100) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.slug)
      || (region.slug !== 'los-angeles' && !entry.slug.startsWith(region.slug + '-'))
      || !boundedText(entry.name, 160) || !entry.name || !types.includes(entry.type)
      || !boundedText(entry.cuisine, 200) || !boundedText(entry.address, 500)
      || !boundedText(entry.city, 120) || !entry.city || !boundedText(entry.postalCode, 30)
      || !Number.isFinite(entry.latitude) || entry.latitude < south || entry.latitude > north
      || !Number.isFinite(entry.longitude) || entry.longitude < west || entry.longitude > east
      || !Array.isArray(entry.hours) || entry.hours.length > 7 || !entry.hours.every(hourIsValid)
      || new Set(entry.hours.map(hour => hour.day)).size !== entry.hours.length)
      throw new Error('The snapshot contains an invalid directory listing or opening interval.')
    if (ids.has(entry.sourceId) || slugs.has(entry.slug))
      throw new Error(`The snapshot repeats a provider ID or slug for "${entry.slug}".`)
    ids.add(entry.sourceId)
    slugs.add(entry.slug)

    // Keep only provider fields that the import is allowed to manage.
    const { sourceId, slug, name, type, cuisine, address, city, postalCode, latitude, longitude } = entry
    const hours = entry.hours.map(({ day, open, close }) => ({ day, open, close })).sort((a, b) => a.day - b.day)
    return { sourceId, slug, name, type, cuisine, address, city, postalCode, latitude, longitude, hours }
  })
  return { region: region.slug, listings }
}

const fields = ['id', 'slug', 'name', 'address', 'city', 'postal_code', 'latitude', 'longitude', 'type', 'market_id',
  'source', 'source_id', 'source_name', 'is_partner', 'is_claimed', 'team_id', 'deleted_at', 'updated_at'] as const
type DirectoryRow = Pick<DatabaseSchema['businesses'], typeof fields[number]>
const legacySlugs = new Set(IMPORTED_LISTINGS.map(listing => listing.slug))

function near(row: DirectoryRow, listing: Listing, meters: number) {
  return row.latitude != null && row.longitude != null && distanceInMeters(row, listing) <= meters
}

function nameKey(name: string) {
  return name.normalize('NFKD').toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, '')
}

function reviewMatch(listing: Listing, candidates: DirectoryRow[], marketId: number, locked: Set<number>) {
  const sourceMatches = candidates.filter(row => row.source === 'osm' && row.source_id === listing.sourceId)
  const named = candidates.find(row => row.slug === listing.slug)
  if (sourceMatches.length > 1 || (sourceMatches.length && named && sourceMatches[0]?.id !== named.id))
    return { reason: 'conflicting identities' } as const

  const row = sourceMatches[0] ?? named
  if (!row) {
    const nearby = candidates.find(row => row.market_id === marketId && near(row, listing, 100)
      && (nameKey(row.name) === nameKey(listing.name) || (Boolean(row.deleted_at) && near(row, listing, 25))))
    return nearby ? { reason: 'nearby existing listing', row: nearby } as const : { row: undefined } as const
  }

  if (row.market_id !== marketId || row.is_partner || row.is_claimed || row.team_id != null || row.deleted_at || locked.has(row.id))
    return { reason: 'protected listing', row } as const
  if (row.type === 'home_kitchen')
    return { reason: 'protected listing', row } as const

  if (sourceMatches.length) {
    // A map node can be edited when a different business moves into the same premises.
    const previousName = nameKey(row.source_name || row.name)
    if (!previousName || previousName !== nameKey(listing.name))
      return { reason: 'provider name changed', row } as const
    return { row } as const
  }

  const legacy = !row.source_id && (row.source === 'osm' || (row.source === 'curated' && legacySlugs.has(row.slug)))
    && nameKey(row.name) === nameKey(listing.name) && near(row, listing, 100)
  return legacy ? { row } as const : { reason: 'unconfirmed identity', row } as const
}

async function directoryPlan(snapshot: Snapshot, only: string[]) {
  const region = regionBySlug(snapshot.region)
  if (!region)
    throw new Error('Unknown import region.')
  const market = await db.selectFrom('markets').select(['id', 'slug']).where('slug', '=', region.market).executeTakeFirst()
  if (!market)
    throw new Error('The selected region does not have a market in this database.')
  const selected = new Set(only)
  const listings = snapshot.listings.filter(listing => !selected.size || selected.has(listing.sourceId))
  if (selected.size && selected.size !== listings.length)
    throw new Error('At least one selected provider ID is missing from the snapshot.')

  const candidates = await db.selectFrom('businesses').select([...fields]).execute()
  const pending = await db.selectFrom('claims').select('business_id').where('status', '=', 'pending').execute()
  const merges = await db.selectFrom('listing_merges').select(['source_business_id', 'target_business_id']).execute()
  const locked = new Set([...pending.map(claim => Number(claim.business_id)), ...merges.flatMap(merge => [Number(merge.source_business_id), Number(merge.target_business_id)])])
  const existingHours = await db.selectFrom('business_hours')
    .select(['business_id', 'day_of_week', 'opens_at', 'closes_at', 'is_closed'])
    .orderBy('day_of_week').orderBy('opens_at').orderBy('closes_at').execute()

  const rows = listings.map((listing) => {
    if (isRetiredOsmListing(region.slug, listing.sourceId, listing.slug))
      return { status: 'skipped', reason: 'retired listing', listing, row: undefined } as const
    const { row, reason } = reviewMatch(listing, candidates, market.id, locked)
    if (reason)
      return { status: 'skipped', reason, listing, row } as const
    if (!row) {
      const similar = snapshot.listings.some(other => other.sourceId !== listing.sourceId
        && nameKey(other.name) === nameKey(listing.name) && distanceInMeters(other, listing) <= 100)
      return similar
        ? { status: 'skipped', reason: 'nearby duplicate in snapshot', listing, row: undefined } as const
        : { status: 'add', listing } as const
    }

    const location = {
      address: listing.address || row.address,
      // Keep an existing address's city and postal code when the provider has no street.
      city: listing.address ? listing.city : row.city,
      postal_code: listing.address && listing.postalCode ? listing.postalCode : row.postal_code,
      latitude: listing.latitude,
      longitude: listing.longitude,
      source: 'osm' as const,
      source_id: listing.sourceId,
      source_name: listing.name,
    }
    const oldHours = existingHours.filter(hour => hour.business_id === row.id)
      .map(hour => ({ day: hour.day_of_week, open: hour.opens_at, close: hour.closes_at, closed: Boolean(hour.is_closed) }))
    const hours = listing.hours.length ? listing.hours : null
    const hoursChange = Boolean(hours && JSON.stringify(hours.map(hour => ({ ...hour, closed: false }))) !== JSON.stringify(oldHours))
    const changes = Object.entries(location).flatMap(([key, after]) => {
      const before = row[key as keyof DirectoryRow]
      return before === after ? [] : [{ field: key, before, after }]
    })

    return { status: changes.length || hoursChange ? 'change' : 'unchanged', listing, row, location, changes,
      hoursChange, oldHours, hours } as const
  })
  const revision = createHash('sha256').update(JSON.stringify([snapshot.region, market, rows])).digest('hex')
  return { market, rows, revision }
}

export async function reviewDirectoryImport(snapshot: Snapshot, only: string[]) {
  const plan = await db.transaction(() => directoryPlan(snapshot, only))
  return {
    region: snapshot.region,
    market: plan.market.slug,
    revision: plan.revision,
    rows: plan.rows.map((entry) => ({
      sourceId: entry.listing.sourceId,
      slug: entry.row?.slug ?? entry.listing.slug,
      name: entry.listing.name,
      status: entry.status,
      ...(entry.status === 'skipped' ? { reason: entry.reason } : {}),
      ...(entry.status === 'add' ? { listing: entry.listing } : {}),
      ...(entry.status === 'change' ? {
        changes: entry.changes,
        ...(entry.hoursChange ? { hours: { before: entry.oldHours, after: entry.hours } } : {}),
      } : {}),
    })),
  }
}

async function saveHours(id: number, hours: Hour[]) {
  await db.insertInto('business_hours').values(hours.map(hour => ({
    uuid: randomUUID(), business_id: id, day_of_week: hour.day, opens_at: hour.open, closes_at: hour.close, is_closed: 0,
  }))).execute()
}

export async function applyDirectoryImport(snapshot: Snapshot, only: string[], reviewedRevision: string) {
  if (!only.length || !/^[a-f0-9]{64}$/.test(reviewedRevision))
    throw new Error('Apply requires an explicit selection and its reviewed revision.')

  return await db.transaction(async () => {
    const plan = await directoryPlan(snapshot, only)
    if (plan.revision !== reviewedRevision)
      throw new Error('The snapshot or database changed. Review the same selection again before applying.')
    if (plan.rows.some(row => row.status === 'skipped'))
      throw new Error('The selection includes protected or unresolved listings.')

    let added = 0
    let updated = 0
    for (const entry of plan.rows) {
      if (entry.status === 'add') {
        const { slug, name, type, cuisine, address, city, postalCode, latitude, longitude, hours, sourceId } = entry.listing
        const row = await db.insertInto('businesses').values({
          uuid: randomUUID(), market_id: plan.market.id, slug, name, type, cuisine, address, city,
          postal_code: postalCode, latitude, longitude, source: 'osm', source_id: sourceId, source_name: name,
          price_tier: 2, description: '', is_partner: 0, is_claimed: 0,
          offers_delivery: 0, offers_pickup: 0, offers_dine_in: 0, offers_shop: 0,
        }).returning('id').executeTakeFirstOrThrow()
        if (hours.length)
          await saveHours(Number(row.id), hours)
        added++
      }
      else if (entry.status === 'change') {
        await db.updateTable('businesses').set({ ...entry.location, updated_at: new Date().toISOString() })
          .where('id', '=', entry.row.id).execute()
        if (entry.hoursChange && entry.hours) {
          await db.deleteFrom('business_hours').where('business_id', '=', entry.row.id).execute()
          await saveHours(entry.row.id, entry.hours)
        }
        updated++
      }
    }
    return { added, updated }
  }, sqliteWriteOptions())
}
