import type { Region } from '../Business/regions'
import { db } from '@stacksjs/database/runtime'
import { visualFor } from '../Business/identity'
import { followedTasterIds } from './lists'
import { personMark, publicHandles } from './profile'
import { regionalBusinessCondition, regionalBusinessIds } from './region'

/**
 * Social discovery helpers: active local tasters to follow and neighborhood
 * curated lists worth browsing. Read directly from the existing profile,
 * review, follow, and list tables so Web, iOS, Android, and macOS Desktop all
 * render the exact same live social graph.
 */

export interface FeaturedTaster {
  handle: string
  name: string
  initials: string
  hue: number
  city: string
  bio: string
  counts: { reviews: number, photos: number, lists: number, followers: number }
  isFollowing: boolean
  isMe: boolean
}

export interface FeaturedListPlace {
  slug: string
  name: string
  cuisine: string
  city: string
  hue: number
  hueEnd: number
  icon: string
  photo: string
  photoSrcset: string
  photoBlur: string
}

export interface FeaturedCuratedList {
  slug: string
  title: string
  description: string
  city: string
  itemCount: number
  author: {
    name: string
    handle: string | null
    initials: string
    hue: number
  }
  previewPlaces: FeaturedListPlace[]
}

async function rows(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  return await db.unsafe(sql, params).execute() as unknown as Array<Record<string, unknown>>
}

/**
 * Public local tasters who have shared reviews or curated lists.
 *
 * When `market` is supplied, tasters active in that market come first, falling
 * back to all active public tasters if a market is brand new.
 */
export async function featuredTasters(options: {
  region?: Region
  market?: string
  viewerUserId?: number | null
  limit?: number
} = {}): Promise<FeaturedTaster[]> {
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || 8), 1), 24)
  const market = options.region ? '' : options.market?.trim() || ''
  const regionPlaces = options.region && await regionalBusinessIds(options.region)

  const marketScoreSql = market
    ? `EXISTS (
        SELECT 1 FROM business_reviews br
        JOIN customers c ON c.id = br.customer_id
        JOIN businesses b ON b.id = br.business_id
        JOIN markets m ON m.id = b.market_id
        WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL AND m.slug = ?
      )`
    : '1'

  const queryParams: unknown[] = []
  if (market)
    queryParams.push(market)
  if (regionPlaces)
    queryParams.push(regionPlaces, regionPlaces)
  queryParams.push(limit)

  const tasterRows = await rows(`
    SELECT
      p.user_id,
      p.handle,
      p.bio,
      p.city,
      u.name,
      (${marketScoreSql}) AS in_market,
      (
        SELECT COUNT(*) FROM business_reviews br
        JOIN customers c ON c.id = br.customer_id
        JOIN businesses b ON b.id = br.business_id
        WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL
      ) AS review_count,
      (
        SELECT COUNT(*) FROM review_photos rp
        JOIN business_reviews br ON br.id = rp.business_review_id
        JOIN customers c ON c.id = br.customer_id
        JOIN businesses b ON b.id = br.business_id
        WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL
      ) AS photo_count,
      (
        SELECT COUNT(*) FROM curated_lists cl
        WHERE cl.user_id = p.user_id AND cl.is_public = 1
      ) AS list_count,
      (
        SELECT COUNT(*) FROM taster_follows tf
        WHERE tf.followed_user_id = p.user_id
      ) AS follower_count
    FROM profiles p
    JOIN users u ON u.id = p.user_id
    WHERE p.is_public = 1
      AND (
        EXISTS (
          SELECT 1 FROM business_reviews br
          JOIN customers c ON c.id = br.customer_id
          ${regionPlaces ? 'JOIN businesses b ON b.id = br.business_id' : ''}
          WHERE c.user_id = p.user_id AND br.is_published = 1 AND br.deleted_at IS NULL
            ${regionPlaces ? `AND b.deleted_at IS NULL AND ${regionalBusinessCondition}` : ''}
        )
        OR EXISTS (
          SELECT 1 FROM curated_lists cl
          ${regionPlaces ? 'JOIN curated_list_items cli ON cli.curated_list_id = cl.id JOIN businesses b ON b.id = cli.business_id' : ''}
          WHERE cl.user_id = p.user_id AND cl.is_public = 1
            ${regionPlaces ? `AND b.deleted_at IS NULL AND ${regionalBusinessCondition}` : ''}
        )
      )
    ORDER BY in_market DESC, (review_count * 2 + list_count * 3 + follower_count) DESC, p.user_id ASC
    LIMIT ?
  `, queryParams)

  const followed = options.viewerUserId
    ? new Set(await followedTasterIds(options.viewerUserId))
    : new Set<number>()

  return tasterRows.map((row) => {
    const userId = Number(row.user_id)
    const name = String(row.name ?? '')
    return {
      handle: String(row.handle),
      name,
      ...personMark(name),
      city: String(row.city ?? ''),
      bio: String(row.bio ?? ''),
      counts: {
        reviews: Number(row.review_count ?? 0),
        photos: Number(row.photo_count ?? 0),
        lists: Number(row.list_count ?? 0),
        followers: Number(row.follower_count ?? 0),
      },
      isFollowing: followed.has(userId),
      isMe: options.viewerUserId != null && Number(options.viewerUserId) === userId,
    }
  })
}

/**
 * Public curated neighborhood food lists with cover previews.
 */
export async function featuredCuratedLists(options: {
  region?: Region
  market?: string
  limit?: number
} = {}): Promise<FeaturedCuratedList[]> {
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || 6), 1), 24)
  const market = options.region ? '' : options.market?.trim() || ''
  const regionPlaces = options.region && await regionalBusinessIds(options.region)

  const inMarketSql = market
    ? `EXISTS (
        SELECT 1 FROM curated_list_items cli
        JOIN businesses b ON b.id = cli.business_id
        JOIN markets m ON m.id = b.market_id
        WHERE cli.curated_list_id = cl.id AND m.slug = ? AND b.deleted_at IS NULL
      )`
    : '1'

  const queryParams: unknown[] = []
  if (market)
    queryParams.push(market)
  if (regionPlaces)
    queryParams.push(regionPlaces)
  queryParams.push(limit)

  const listRows = await rows(`
    SELECT
      cl.id,
      cl.slug,
      cl.title,
      cl.description,
      cl.city,
      cl.user_id,
      u.name AS author_name,
      (${inMarketSql}) AS in_market,
      (
        SELECT COUNT(*) FROM curated_list_items cli
        JOIN businesses b ON b.id = cli.business_id
        WHERE cli.curated_list_id = cl.id AND b.deleted_at IS NULL
      ) AS item_count
    FROM curated_lists cl
    JOIN users u ON u.id = cl.user_id
    WHERE cl.is_public = 1
      AND EXISTS (
        SELECT 1 FROM curated_list_items cli
        JOIN businesses b ON b.id = cli.business_id
        WHERE cli.curated_list_id = cl.id AND b.deleted_at IS NULL
          ${regionPlaces ? `AND ${regionalBusinessCondition}` : ''}
      )
    ORDER BY in_market DESC, item_count DESC, cl.id DESC
    LIMIT ?
  `, queryParams)

  if (listRows.length === 0)
    return []

  const listIds = listRows.map(row => Number(row.id))
  const placeholders = listIds.map(() => '?').join(',')

  const [itemRows, handles] = await Promise.all([
    rows(`
      SELECT
        cli.curated_list_id,
        b.slug, b.name, b.type, b.cuisine, b.city
      FROM curated_list_items cli
      JOIN businesses b ON b.id = cli.business_id
      WHERE cli.curated_list_id IN (${placeholders})
        AND b.deleted_at IS NULL
      ORDER BY ${regionPlaces ? `${regionalBusinessCondition} DESC, ` : ''}cli.position ASC, cli.id ASC
    `, regionPlaces ? [...listIds, regionPlaces] : listIds),
    publicHandles(listRows.map(row => Number(row.user_id))),
  ])

  const placesByList = new Map<number, FeaturedListPlace[]>()
  for (const item of itemRows) {
    const listId = Number(item.curated_list_id)
    const bucket = placesByList.get(listId) ?? []
    if (bucket.length >= 3)
      continue
    const visual = visualFor({ name: item.name, slug: item.slug, type: item.type, cuisine: item.cuisine })
    bucket.push({
      slug: String(item.slug),
      name: String(item.name),
      cuisine: String(item.cuisine ?? ''),
      city: String(item.city ?? ''),
      hue: visual.hue,
      hueEnd: visual.hueEnd,
      icon: visual.icon,
      photo: visual.photo,
      photoSrcset: visual.photoSrcset,
      photoBlur: visual.photoBlur,
    })
    placesByList.set(listId, bucket)
  }

  return listRows.map((row) => {
    const id = Number(row.id)
    const userId = Number(row.user_id)
    const authorName = String(row.author_name ?? 'Local Taster')
    return {
      slug: String(row.slug),
      title: String(row.title),
      description: String(row.description ?? ''),
      city: String(row.city ?? ''),
      itemCount: Number(row.item_count ?? 0),
      author: {
        name: authorName,
        handle: handles.get(userId) ?? null,
        ...personMark(authorName),
      },
      previewPlaces: placesByList.get(id) ?? [],
    }
  })
}
