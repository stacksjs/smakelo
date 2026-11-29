import { createHash } from 'node:crypto'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { statsFor } from '../Review/write'

const listingFields = [
  'id', 'slug', 'name', 'address', 'city', 'postal_code', 'source', 'type', 'market_id',
  'is_partner', 'is_claimed', 'team_id', 'updated_at', 'deleted_at',
] as const

function listingBySlug(slug: string) {
  return db.selectFrom('businesses').select([...listingFields]).where('slug', '=', slug).executeTakeFirst()
}

type MergeListing = NonNullable<Awaited<ReturnType<typeof listingBySlug>>>

function eligible(listing: MergeListing) {
  return !listing.deleted_at && !Number(listing.is_partner) && !Number(listing.is_claimed)
    && listing.team_id == null && listing.market_id != null && listing.type !== 'home_kitchen'
}

function compareCard(listing: MergeListing) {
  const { slug, name, address, city, postal_code: postalCode, source, type } = listing
  const revision = createHash('sha256').update(JSON.stringify(listingFields.map(field => listing[field]))).digest('hex')
  return { slug, name, address, city, postalCode, source, type, revision }
}

export async function mergeCandidates(slug: string, query: string) {
  const source = await listingBySlug(slug)
  if (!source)
    return { reason: 'missing' } as const
  if (!eligible(source) || source.market_id == null)
    return { reason: 'ineligible' } as const

  const term = query.trim().toLowerCase().slice(0, 100)
  if (!term)
    return { data: { source: compareCard(source), candidates: [] } } as const

  const rows = await db.selectFrom('businesses').select([...listingFields])
    .where('market_id', '=', source.market_id).where('id', '!=', source.id)
    .where('deleted_at', 'is', null).orderBy('name').orderBy('id').execute()
  const candidates = rows.filter(row => eligible(row)
    && [row.name, row.address, row.city, row.slug].some(value => value?.toLowerCase().includes(term)))
    .slice(0, 20).map(compareCard)
  return { data: { source: compareCard(source), candidates } } as const
}

/** Keep the source record for its import attribution and move public and buyer-owned content atomically. */
export async function mergeListing(sourceSlug: string, targetSlug: string, sourceRevision: unknown, targetRevision: unknown, operatorId: number) {
  if (!sourceSlug || !targetSlug || sourceSlug === targetSlug || typeof sourceRevision !== 'string' || typeof targetRevision !== 'string')
    return { reason: 'invalid' } as const

  return await db.transaction(async () => {
    const source = await listingBySlug(sourceSlug)
    const target = await listingBySlug(targetSlug)
    if (!source || !target)
      return { reason: 'missing' } as const

    const previous = await db.selectFrom('listing_merges').select('target_business_id')
      .where('source_business_id', '=', source.id).executeTakeFirst()
    if (previous)
      return previous.target_business_id === target.id ? { data: { targetSlug } } as const : { reason: 'conflict' } as const

    if (compareCard(source).revision !== sourceRevision || compareCard(target).revision !== targetRevision)
      return { reason: 'conflict' } as const
    if (!eligible(source) || !eligible(target) || source.market_id !== target.market_id)
      return { reason: 'ineligible' } as const

    const businessIds = [source.id, target.id]
    const claim = await db.selectFrom('claims').where('business_id', 'in', businessIds)
      .where('status', '=', 'pending').select('id').executeTakeFirst()
    if (claim)
      return { reason: 'claim' } as const
    const order = await db.selectFrom('orders').where('business_id', 'in', businessIds).select('id').executeTakeFirst()
    const linkedReview = await db.selectFrom('business_reviews').where('business_id', 'in', businessIds)
      .where('order_id', 'is not', null).select('id').executeTakeFirst()
    const product = await db.selectFrom('products').where('business_id', 'in', businessIds).select('id').executeTakeFirst()
    const table = await db.selectFrom('tables').where('business_id', 'in', businessIds).select('id').executeTakeFirst()
    const tab = await db.selectFrom('tabs').where('business_id', 'in', businessIds).select('id').executeTakeFirst()
    const sharePlan = await db.selectFrom('csa_plans').where('business_id', 'in', businessIds).select('id').executeTakeFirst()
    if (order || linkedReview || product || table || tab || sharePlan)
      return { reason: 'ineligible' } as const

    await db.insertInto('listing_merges').values({
      source_business_id: source.id, target_business_id: target.id, user_id: operatorId,
    }).execute()
    await db.updateTable('favorites').set({ business_id: target.id }).where('business_id', '=', source.id).execute()
    await db.updateTable('business_photos').set({ business_id: target.id }).where('business_id', '=', source.id).execute()
    const review = await db.selectFrom('business_reviews').where('business_id', '=', source.id).select('id').executeTakeFirst()
    if (review) {
      await db.updateTable('business_reviews').set({ business_id: target.id }).where('business_id', '=', source.id).execute()
      const stats = await statsFor(target.id)
      await db.updateTable('businesses').set({ rating_average: stats.average, rating_count: stats.count }).where('id', '=', target.id).execute()
    }
    const now = new Date().toISOString()
    await db.updateTable('businesses').set({ deleted_at: now, updated_at: now }).where('id', '=', source.id).execute()
    await db.updateTable('businesses').set({ updated_at: now }).where('id', '=', target.id).execute()
    return { data: { targetSlug } } as const
  }, sqliteWriteOptions())
}
