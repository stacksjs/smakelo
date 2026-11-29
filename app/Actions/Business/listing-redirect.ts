import { db } from '@stacksjs/database'

/** Follow the recorded merges to the current public listing. */
export async function mergedListingSlug(slug: string): Promise<string | null> {
  let business = await db.selectFrom('businesses').select(['id', 'slug', 'deleted_at'])
    .where('slug', '=', slug).executeTakeFirst()
  const visited = new Set<number>()
  while (business?.deleted_at && !visited.has(business.id)) {
    visited.add(business.id)
    business = await db.selectFrom('listing_merges')
      .innerJoin('businesses', 'businesses.id', '=', 'listing_merges.target_business_id')
      .select(['businesses.id as id', 'businesses.slug as slug', 'businesses.deleted_at as deleted_at'])
      .where('listing_merges.source_business_id', '=', business.id).executeTakeFirst() as typeof business
  }
  return business && !business.deleted_at && visited.size ? business.slug : null
}
