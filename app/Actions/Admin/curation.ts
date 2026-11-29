import { createHash } from 'node:crypto'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { businessPhone, businessWebsite } from '../Business/contact'
import { hidesAddress } from '../Business/privacy'
import { t } from '../Locale/translate'

/**
 * Taking a listing down.
 *
 * The most likely message this demo will ever receive is somebody asking why
 * their restaurant is on it, so removing a listing has to be one click and has
 * to actually work everywhere: the discover page, the search API, the place
 * page, and the map.
 *
 * Hidden rather than deleted, using the `deleted_at` column the model already
 * carries. A row that is gone cannot be restored when the request turns out to
 * have come from somebody who did not run the place after all, and it cannot be
 * kept out of the next import either.
 */

export interface CurationRow {
  id: number
  slug: string
  name: string
  city: string
  type: string
  isPartner: boolean
  isClaimed: boolean
  hidden: boolean
  merged: boolean
  mergeEligible: boolean
  source: string
}

export async function listings(query = '', limit = 60): Promise<CurationRow[]> {
  const rows = await db.selectFrom('businesses')
    .leftJoin('listing_merges', 'listing_merges.source_business_id', '=', 'businesses.id')
    .select([
      'businesses.id as id', 'businesses.slug as slug', 'businesses.name as name', 'businesses.city as city',
      'businesses.type as type', 'businesses.is_partner as is_partner', 'businesses.is_claimed as is_claimed',
      'businesses.deleted_at as deleted_at', 'businesses.source as source', 'businesses.team_id as team_id',
      'businesses.market_id as market_id', 'listing_merges.id as merge_id',
    ])
    .orderBy('businesses.name', 'asc')
    .execute()

  const term = String(query).trim().toLowerCase()

  return rows
    .filter((row) => {
      if (!term)
        return true

      return `${row.name} ${row.city} ${row.slug}`.toLowerCase().includes(term)
    })
    .slice(0, limit)
    .map(row => ({
      id: Number(row.id),
      slug: String(row.slug),
      name: String(row.name),
      city: String(row.city ?? ''),
      type: String(row.type ?? ''),
      isPartner: Number(row.is_partner) === 1,
      isClaimed: Number(row.is_claimed) === 1,
      hidden: Boolean(row.deleted_at),
      merged: row.merge_id != null,
      mergeEligible: !row.deleted_at && row.merge_id == null && !Number(row.is_partner) && !Number(row.is_claimed)
        && row.team_id == null && row.market_id != null && row.type !== 'home_kitchen',
      source: String(row.source ?? ''),
    }))
}

export async function setHidden(slug: string, hidden: boolean): Promise<{ ok: boolean, reason?: string }> {
  return await db.transaction(async () => {
    const business = await db.selectFrom('businesses')
      .where('slug', '=', String(slug))
      .select(['id', 'is_partner'])
      .executeTakeFirst() as { id: number, is_partner: number } | undefined

    if (!business)
      return { ok: false, reason: 'No such business.' }

    const merged = await db.selectFrom('listing_merges').select('id')
      .where('source_business_id', '=', business.id).executeTakeFirst()
    if (merged)
      return { ok: false, reason: t('listing_merge.archived') }

    /*
     * A partner is part of the demonstration rather than somebody's livelihood,
     * and hiding one would empty the ordering, kitchen and courier screens that
     * the whole site exists to show. If one really has to go, it goes from the
     * seed data.
     */
    if (Number(business.is_partner) === 1 && hidden)
      return { ok: false, reason: 'That is one of the invented partners. Hiding it would empty half the demo; remove it from the seed instead.' }

    await db.updateTable('businesses')
      .set({ deleted_at: hidden ? new Date().toISOString() : null } as never)
      .where('id', '=', Number(business.id))
      .execute()

    return { ok: true }
  }, sqliteWriteOptions())
}

const limits = { name: 160, description: 2000, cuisine: 200, phone: 40, website: 255 } as const
const fields = ['name', 'description', 'cuisine', 'phone', 'website'] as const
type ListingDetails = Record<typeof fields[number], string>

export async function listingDetails(slug: string) {
  const row = await db.selectFrom('businesses').where('businesses.slug', '=', slug)
    .leftJoin('listing_merges', 'listing_merges.source_business_id', '=', 'businesses.id')
    .where('listing_merges.id', 'is', null)
    .select(['businesses.id as id', 'businesses.slug as slug', 'businesses.type as type', 'businesses.source as source', ...fields])
    .executeTakeFirst()
  if (!row || hidesAddress(row.type))
    return null

  const details = {
    name: row.name,
    description: row.description ?? '',
    cuisine: row.cuisine ?? '',
    phone: row.phone ?? '',
    website: row.website ?? '',
  }
  const revision = createHash('sha256').update(JSON.stringify([row.id, details])).digest('hex')
  return { slug: row.slug, source: row.source, details, revision }
}

/** Correct the public profile without changing attribution or marketplace ownership. */
export async function saveListingDetails(slug: string, revision: unknown, input: unknown) {
  if (typeof revision !== 'string' || !input || typeof input !== 'object')
    return { reason: 'invalid' } as const

  const details = {} as ListingDetails
  const candidate = input as Partial<ListingDetails>
  for (const field of fields) {
    const value = candidate[field]
    if (typeof value !== 'string' || value.length > limits[field])
      return { reason: 'invalid' } as const
    details[field] = value.trim()
  }
  if (!details.name)
    return { reason: 'invalid' } as const
  if (details.phone && !businessPhone(details.phone))
    return { reason: 'phone' } as const
  if (details.website && !businessWebsite(details.website))
    return { reason: 'website' } as const

  return await db.transaction(async () => {
    const listing = await listingDetails(slug)
    if (!listing)
      return { reason: 'missing' } as const
    if (listing.revision !== revision)
      return { reason: 'conflict' } as const

    await db.updateTable('businesses').set({ ...details, updated_at: new Date().toISOString() })
      .where('slug', '=', listing.slug).execute()
    return { data: { ok: true } } as const
  }, sqliteWriteOptions())
}
