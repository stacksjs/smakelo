import type { Region } from '../Business/regions'
import { db } from '@stacksjs/database/runtime'
import { visualFor } from '../Business/identity'
import { customerForBuyer } from '../Visitor/identity'
import { followedTasterIds } from './lists'
import { personMark, publicHandles } from './profile'
import { regionalBusinessCondition, regionalBusinessIds } from './region'

/**
 * What people have been doing, newest first.
 *
 * Nothing is recorded for this: there is no activity table to drift from what
 * actually happened. An entry is a published review (with the photographs
 * taken for it) or a list somebody made public, read off the rows those
 * already are. Take a review down and it is gone from here in the same moment,
 * because it was never copied anywhere.
 *
 * Saving a place is not on it. That is a note to yourself, and a feed that
 * announces it has stopped being one.
 */

export interface ActivityPerson {
  name: string
  initials: string
  hue: number
  /** The address of their profile, or null: a guest, or somebody who closed theirs. */
  handle: string | null
}

export interface ActivityPlace {
  slug: string
  name: string
  type: string
  cuisine: string
  city: string
  hue: number
  hueEnd: number
  icon: string
  photo: string
  photoSrcset: string
  photoBlur: string
}

export interface ActivityItem {
  /** Stable across pages: `review-12`, `list-4`, `checkin-7`. */
  id: string
  kind: 'review' | 'list' | 'checkin'
  /** Numeric id of the review when `kind === 'review'`, for helpful voting. */
  reviewId: number | null
  /** Recommended dish on a lightweight check-in, when provided. */
  dishName?: string
  /** When it happened, as the database wrote it. */
  at: string
  person: ActivityPerson
  place: ActivityPlace | null
  rating: number | null
  excerpt: string
  /** The review is longer than the excerpt. */
  truncated: boolean
  /** The reviewer ordered there through Tipami. */
  verified: boolean
  photos: Array<{ url: string, alt: string }>
  helpfulCount: number
  /** Whether the current viewer has already marked this review helpful. */
  voted: boolean
  list: { slug: string, title: string, city: string, itemCount: number } | null
}

export interface ActivityQuery {
  region?: Region
  /** Only places in this market (`markets.slug`). */
  market?: string
  /** Only this kind of place: `restaurant`, `cafe`, `farm`... */
  type?: string
  /** Only what this account did: a profile's timeline. */
  authorUserId?: number
  /** Only reviews and lists by people this user follows. */
  followingUserId?: number
  /** Current viewer user id for computing per-review helpful vote state. */
  viewerUserId?: number | null
  /** Current visitor token for computing guest helpful vote state. */
  viewerVisitorToken?: string | null
  offset?: number
  limit?: number
}

const EXCERPT = 280
const MAX_LIMIT = 30
const MAX_OFFSET = 600

function excerptOf(body: string): { excerpt: string, truncated: boolean } {
  const text = body.replace(/\s+/g, ' ').trim()
  if (text.length <= EXCERPT)
    return { excerpt: text, truncated: false }

  // Back to the last whole word, so the cut is not in the middle of one.
  const cut = text.slice(0, EXCERPT)
  const space = cut.lastIndexOf(' ')
  return { excerpt: `${(space > EXCERPT * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`, truncated: true }
}

async function rows(sql: string, params: unknown[]): Promise<Array<Record<string, unknown>>> {
  return await db.unsafe(sql, params).execute() as unknown as Array<Record<string, unknown>>
}

export async function recentActivity(query: ActivityQuery = {}): Promise<{ items: ActivityItem[], nextOffset: number | null }> {
  const limit = Math.min(Math.max(Math.trunc(Number(query.limit) || 10), 1), MAX_LIMIT)
  const offset = Math.min(Math.max(Math.trunc(Number(query.offset) || 0), 0), MAX_OFFSET)
  // One more than a page from each source, so the merge knows whether another page exists.
  const reach = offset + limit + 1

  let followedIds: number[] | null = null
  if (query.followingUserId) {
    followedIds = await followedTasterIds(query.followingUserId)
    if (followedIds.length === 0)
      return { items: [], nextOffset: null }
  }

  const where: string[] = ['br.is_published = 1', 'br.deleted_at IS NULL', 'b.deleted_at IS NULL']
  const params: unknown[] = []
  const regionPlaces = query.region && await regionalBusinessIds(query.region)

  if (regionPlaces) {
    where.push(regionalBusinessCondition)
    params.push(regionPlaces)
  }
  else if (query.market) {
    where.push('b.market_id IN (SELECT id FROM markets WHERE slug = ?)')
    params.push(query.market)
  }
  if (query.type) {
    where.push('b.type = ?')
    params.push(query.type)
  }
  if (query.authorUserId) {
    where.push('c.user_id = ?')
    params.push(query.authorUserId)
  }
  if (followedIds) {
    where.push(`c.user_id IN (${followedIds.map(() => '?').join(',')})`)
    params.push(...followedIds)
  }

  const reviewRows = await rows(`
    SELECT br.id, br.rating, br.body, br.helpful_count, br.order_id, br.created_at,
      c.name AS author_name, c.user_id AS author_user_id,
      b.slug, b.name AS business_name, b.type, b.cuisine, b.city
    FROM business_reviews br
    JOIN businesses b ON b.id = br.business_id
    LEFT JOIN customers c ON c.id = br.customer_id
    WHERE ${where.join(' AND ')}
    ORDER BY br.created_at DESC, br.id DESC
    LIMIT ?`, [...params, reach])

  // Public curated lists appear on the unfiltered feed, on profiles, on
  // following feeds, and on market-scoped feeds when at least one place in
  // the list sits in that market. Filtering by a single place type (e.g.
  // "Coffee") focuses on place reviews only.
  const listWhere: string[] = ['cl.is_public = 1']
  const listParams: unknown[] = []
  if (query.authorUserId) {
    listWhere.push('cl.user_id = ?')
    listParams.push(query.authorUserId)
  }
  if (followedIds) {
    listWhere.push(`cl.user_id IN (${followedIds.map(() => '?').join(',')})`)
    listParams.push(...followedIds)
  }
  if (regionPlaces || query.market) {
    listWhere.push(`EXISTS (
      SELECT 1 FROM curated_list_items cli
      JOIN businesses b ON b.id = cli.business_id
      WHERE cli.curated_list_id = cl.id AND b.deleted_at IS NULL
        AND ${regionPlaces ? regionalBusinessCondition : 'b.market_id IN (SELECT id FROM markets WHERE slug = ?)'}
    )`)
    listParams.push(regionPlaces || query.market)
  }

  const listRows = query.type
    ? []
    : await rows(`
      SELECT cl.id, cl.slug, cl.title, cl.city, cl.created_at, cl.user_id, u.name AS author_name,
        (SELECT COUNT(*) FROM curated_list_items cli WHERE cli.curated_list_id = cl.id) AS item_count
      FROM curated_lists cl
      JOIN users u ON u.id = cl.user_id
      WHERE ${listWhere.join(' AND ')}
      ORDER BY cl.created_at DESC, cl.id DESC
      LIMIT ?`, [...listParams, reach])

  const checkinWhere: string[] = ['b.deleted_at IS NULL']
  const checkinParams: unknown[] = []
  if (regionPlaces) {
    checkinWhere.push(regionalBusinessCondition)
    checkinParams.push(regionPlaces)
  }
  else if (query.market) {
    checkinWhere.push('b.market_id IN (SELECT id FROM markets WHERE slug = ?)')
    checkinParams.push(query.market)
  }
  if (query.type) {
    checkinWhere.push('b.type = ?')
    checkinParams.push(query.type)
  }
  if (query.authorUserId) {
    checkinWhere.push('pc.user_id = ?')
    checkinParams.push(query.authorUserId)
  }
  if (followedIds) {
    checkinWhere.push(`pc.user_id IN (${followedIds.map(() => '?').join(',')})`)
    checkinParams.push(...followedIds)
  }

  const checkinRows = await rows(`
    SELECT pc.id, pc.user_id, pc.dish_name, pc.note, pc.created_at, u.name AS author_name,
      b.slug, b.name AS business_name, b.type, b.cuisine, b.city
    FROM place_checkins pc
    JOIN businesses b ON b.id = pc.business_id
    JOIN users u ON u.id = pc.user_id
    WHERE ${checkinWhere.join(' AND ')}
    ORDER BY pc.created_at DESC, pc.id DESC
    LIMIT ?`, [...checkinParams, reach]).catch(() => [])

  const merged = [
    ...reviewRows.map(row => ({ kind: 'review' as const, at: String(row.created_at ?? ''), id: Number(row.id), row })),
    ...listRows.map(row => ({ kind: 'list' as const, at: String(row.created_at ?? ''), id: Number(row.id), row })),
    ...checkinRows.map(row => ({ kind: 'checkin' as const, at: String(row.created_at ?? ''), id: Number(row.id), row })),
  ].sort((a, b) => b.at.localeCompare(a.at) || a.kind.localeCompare(b.kind) || b.id - a.id)

  const page = merged.slice(offset, offset + limit)
  const hasMore = merged.length > offset + limit

  const reviewIds = page.filter(entry => entry.kind === 'review').map(entry => entry.id)
  const photosByReview = new Map<number, Array<{ url: string, alt: string }>>()
  const votedReviewIds = new Set<number>()

  if (reviewIds.length > 0) {
    const placeholders = reviewIds.map(() => '?').join(',')
    const photoRows = await rows(
      `SELECT business_review_id, url, alt FROM review_photos WHERE business_review_id IN (${placeholders}) ORDER BY position ASC, id ASC`,
      reviewIds,
    )
    for (const photo of photoRows) {
      const reviewId = Number(photo.business_review_id)
      const list = photosByReview.get(reviewId) ?? []
      list.push({ url: String(photo.url), alt: String(photo.alt ?? '') })
      photosByReview.set(reviewId, list)
    }

    if (query.viewerUserId || query.viewerVisitorToken) {
      const viewerCustomerId = await customerForBuyer(query.viewerVisitorToken || undefined, query.viewerUserId ?? undefined).catch(() => null)
      if (viewerCustomerId) {
        const voteRows = await rows(
          `SELECT business_review_id FROM review_votes WHERE customer_id = ? AND helpful = 1 AND business_review_id IN (${placeholders})`,
          [viewerCustomerId, ...reviewIds],
        )
        for (const vote of voteRows)
          votedReviewIds.add(Number(vote.business_review_id))
      }
    }
  }

  const handles = await publicHandles(page.map(entry => Number(entry.kind === 'review' ? entry.row.author_user_id : entry.row.user_id) || 0))

  const items = page.map(({ kind, id, at, row }): ActivityItem => {
    const name = String(row.author_name ?? 'Guest') || 'Guest'
    const userId = Number(kind === 'review' ? row.author_user_id : row.user_id) || 0
    const person: ActivityPerson = { name, ...personMark(name), handle: handles.get(userId) ?? null }

    if (kind === 'list') {
      return {
        id: `list-${id}`,
        kind,
        reviewId: null,
        at,
        person,
        place: null,
        rating: null,
        excerpt: '',
        truncated: false,
        verified: false,
        photos: [],
        helpfulCount: 0,
        voted: false,
        list: { slug: String(row.slug), title: String(row.title), city: String(row.city ?? ''), itemCount: Number(row.item_count ?? 0) },
      }
    }

    if (kind === 'checkin') {
      const visual = visualFor({ name: row.business_name, slug: row.slug, type: row.type, cuisine: row.cuisine })
      return {
        id: `checkin-${id}`,
        kind,
        reviewId: null,
        dishName: String(row.dish_name ?? ''),
        at,
        person,
        place: {
          slug: String(row.slug),
          name: String(row.business_name),
          type: String(row.type ?? ''),
          cuisine: String(row.cuisine ?? ''),
          city: String(row.city ?? ''),
          hue: visual.hue,
          hueEnd: visual.hueEnd,
          icon: visual.icon,
          photo: visual.photo,
          photoSrcset: visual.photoSrcset,
          photoBlur: visual.photoBlur,
        },
        rating: null,
        excerpt: String(row.note ?? ''),
        truncated: false,
        verified: false,
        photos: [],
        helpfulCount: 0,
        voted: false,
        list: null,
      }
    }

    const visual = visualFor({ name: row.business_name, slug: row.slug, type: row.type, cuisine: row.cuisine })

    return {
      id: `review-${id}`,
      kind,
      reviewId: id,
      at,
      person,
      place: {
        slug: String(row.slug),
        name: String(row.business_name),
        type: String(row.type ?? ''),
        cuisine: String(row.cuisine ?? ''),
        city: String(row.city ?? ''),
        hue: visual.hue,
        hueEnd: visual.hueEnd,
        icon: visual.icon,
        photo: visual.photo,
        photoSrcset: visual.photoSrcset,
        photoBlur: visual.photoBlur,
      },
      rating: Number(row.rating ?? 0),
      ...excerptOf(String(row.body ?? '')),
      verified: row.order_id != null,
      photos: photosByReview.get(id) ?? [],
      helpfulCount: Number(row.helpful_count ?? 0),
      voted: votedReviewIds.has(id),
      list: null,
    }
  })

  return { items, nextOffset: hasMore ? offset + limit : null }
}
