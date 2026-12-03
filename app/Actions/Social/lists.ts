import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'

/**
 * Local Taster social graph and shareable curated neighborhood food lists.
 *
 * Unlike anonymous star aggregators, Tipami lets diners follow friends and
 * trusted local tasters, build shareable city guides ("Best Late-Night Tacos
 * in Santa Monica"), and see recommendations from people whose palate they
 * actually trust.
 */

export interface CuratedListItemView {
  businessId: number
  slug: string
  name: string
  cuisine: string
  city: string
  ratingAverage: number
  priceTier: number
  note: string
  recommendedDish: string
  position: number
}

export interface CuratedListView {
  id: number
  uuid: string
  slug: string
  title: string
  description: string
  city: string
  isPublic: boolean
  authorUserId: number
  authorName: string
  items: CuratedListItemView[]
}

function slugifyList(title: string): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'list'
  return `${base}-${crypto.randomUUID().slice(0, 6)}`
}

export async function followTaster(
  followerUserId: number,
  followedUserId: number,
): Promise<{ ok: true, following: boolean } | { ok: false, reason: string }> {
  if (!followerUserId || !followedUserId)
    return { ok: false, reason: 'Both accounts are required.' }
  if (followerUserId === followedUserId)
    return { ok: false, reason: 'You cannot follow yourself.' }

  const target = await db.selectFrom('users').where('id', '=', followedUserId).select(['id']).executeTakeFirst()
  if (!target)
    return { ok: false, reason: 'Taster account not found.' }

  await db.unsafe(
    'INSERT OR IGNORE INTO taster_follows (follower_user_id, followed_user_id) VALUES (?, ?)',
    [followerUserId, followedUserId],
  ).execute()

  return { ok: true, following: true }
}

export async function unfollowTaster(followerUserId: number, followedUserId: number): Promise<{ ok: true, following: boolean }> {
  await db.deleteFrom('taster_follows')
    .where('follower_user_id', '=', followerUserId)
    .where('followed_user_id', '=', followedUserId)
    .execute()
  return { ok: true, following: false }
}

export async function followedTasterIds(followerUserId: number): Promise<number[]> {
  const rows = await db.selectFrom('taster_follows')
    .where('follower_user_id', '=', followerUserId)
    .select(['followed_user_id'])
    .execute() as unknown as Array<{ followed_user_id: number }>
  return rows.map(r => Number(r.followed_user_id))
}

export async function createCuratedList(
  userId: number,
  input: { title: string, description?: string, city?: string, isPublic?: boolean },
): Promise<{ ok: true, list: CuratedListView } | { ok: false, status: 422, reason: string }> {
  const title = String(input.title ?? '').trim().slice(0, 100)
  if (title.length < 3)
    return { ok: false, status: 422, reason: 'Give your list a title of at least 3 characters.' }

  const uuid = crypto.randomUUID()
  const slug = slugifyList(title)
  const description = String(input.description ?? '').trim().slice(0, 500)
  const city = String(input.city ?? '').trim().slice(0, 80)
  const isPublic = input.isPublic !== false

  const created = await db.insertInto('curated_lists').values({
    uuid,
    user_id: userId,
    slug,
    title,
    description,
    city,
    is_public: isPublic ? 1 : 0,
  } as never).returning(['id']).executeTakeFirst() as { id: number }

  const author = await db.selectFrom('users').where('id', '=', userId).select(['name']).executeTakeFirst() as { name?: string } | undefined

  return {
    ok: true,
    list: {
      id: Number(created.id),
      uuid,
      slug,
      title,
      description,
      city,
      isPublic,
      authorUserId: userId,
      authorName: String(author?.name ?? 'Local Taster'),
      items: [],
    },
  }
}

export async function addBusinessToList(
  userId: number,
  listSlug: string,
  businessSlug: string,
  input: { note?: string, recommendedDish?: string } = {},
): Promise<{ ok: true, list: CuratedListView } | { ok: false, status: 403 | 404, reason: string }> {
  const list = await db.selectFrom('curated_lists')
    .where('slug', '=', listSlug)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!list)
    return { ok: false, status: 404, reason: 'List not found.' }
  if (Number(list.user_id) !== userId)
    return { ok: false, status: 403, reason: 'Only the list creator can add places.' }

  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .where('deleted_at', 'is', null)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  await db.transaction(async () => {
    const existing = await db.selectFrom('curated_list_items')
      .where('curated_list_id', '=', Number(list.id))
      .where('business_id', '=', Number(biz.id))
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    const note = String(input.note ?? '').trim().slice(0, 300)
    const recommendedDish = String(input.recommendedDish ?? '').trim().slice(0, 120)

    if (existing) {
      await db.updateTable('curated_list_items')
        .set({ note, recommended_dish: recommendedDish } as never)
        .where('id', '=', Number(existing.id))
        .execute()
    }
    else {
      const current = await db.selectFrom('curated_list_items')
        .where('curated_list_id', '=', Number(list.id))
        .select(['position'])
        .execute() as unknown as Array<{ position: number }>
      const nextPos = current.reduce((m, r) => Math.max(m, Number(r.position ?? 0)), 0) + 1
      await db.insertInto('curated_list_items').values({
        curated_list_id: Number(list.id),
        business_id: Number(biz.id),
        note,
        recommended_dish: recommendedDish,
        position: nextPos,
      } as never).executeTakeFirst()
    }
  }, sqliteWriteOptions())

  const full = await loadListView(listSlug, userId)
  return { ok: true, list: full! }
}

export async function removeBusinessFromList(
  userId: number,
  listSlug: string,
  businessSlug: string,
): Promise<{ ok: true, list: CuratedListView } | { ok: false, status: 403 | 404, reason: string }> {
  const list = await db.selectFrom('curated_lists')
    .where('slug', '=', listSlug)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!list)
    return { ok: false, status: 404, reason: 'List not found.' }
  if (Number(list.user_id) !== userId)
    return { ok: false, status: 403, reason: 'Only the list creator can edit places.' }

  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  await db.deleteFrom('curated_list_items')
    .where('curated_list_id', '=', Number(list.id))
    .where('business_id', '=', Number(biz.id))
    .execute()

  const full = await loadListView(listSlug, userId)
  return { ok: true, list: full! }
}

async function loadListView(listSlug: string, viewerUserId: number | null): Promise<CuratedListView | null> {
  const list = await db.selectFrom('curated_lists')
    .where('slug', '=', listSlug)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!list)
    return null
  if (Number(list.is_public) !== 1 && Number(list.user_id) !== viewerUserId)
    return null

  const author = await db.selectFrom('users').where('id', '=', Number(list.user_id)).select(['name']).executeTakeFirst() as { name?: string } | undefined

  const items = await db.unsafe(`
    SELECT
      cli.business_id, cli.note, cli.recommended_dish, cli.position,
      b.slug, b.name, b.cuisine, b.city, b.rating_average, b.price_tier
    FROM curated_list_items cli
    JOIN businesses b ON b.id = cli.business_id
    WHERE cli.curated_list_id = ?
      AND b.deleted_at IS NULL
    ORDER BY cli.position ASC, cli.id ASC
  `, [Number(list.id)]).execute() as Array<Record<string, unknown>>

  return {
    id: Number(list.id),
    uuid: String(list.uuid),
    slug: String(list.slug),
    title: String(list.title),
    description: String(list.description ?? ''),
    city: String(list.city ?? ''),
    isPublic: Number(list.is_public) === 1,
    authorUserId: Number(list.user_id),
    authorName: String(author?.name ?? 'Local Taster'),
    items: items.map(i => ({
      businessId: Number(i.business_id),
      slug: String(i.slug),
      name: String(i.name),
      cuisine: String(i.cuisine ?? ''),
      city: String(i.city ?? ''),
      ratingAverage: Number(i.rating_average ?? 0),
      priceTier: Number(i.price_tier ?? 2),
      note: String(i.note ?? ''),
      recommendedDish: String(i.recommended_dish ?? ''),
      position: Number(i.position ?? 0),
    })),
  }
}

export async function publicCuratedList(listSlug: string, viewerUserId: number | null = null): Promise<CuratedListView | null> {
  return await loadListView(listSlug, viewerUserId)
}

export async function userCuratedLists(userId: number): Promise<Array<{ slug: string, title: string, city: string, itemCount: number }>> {
  const rows = await db.unsafe(`
    SELECT cl.slug, cl.title, cl.city,
      (SELECT COUNT(*) FROM curated_list_items WHERE curated_list_id = cl.id) AS item_count
    FROM curated_lists cl
    WHERE cl.user_id = ?
    ORDER BY cl.id DESC
    LIMIT 30
  `, [userId]).execute() as Array<Record<string, unknown>>

  return rows.map(r => ({
    slug: String(r.slug),
    title: String(r.title),
    city: String(r.city ?? ''),
    itemCount: Number(r.item_count ?? 0),
  }))
}

export async function followedTasterRecommendations(userId: number, limit = 12): Promise<Array<{
  source: 'review' | 'list'
  tasterName: string
  businessSlug: string
  businessName: string
  rating: number | null
  note: string
  recommendedDish: string
  createdAt: string | null
}>> {
  const followed = await followedTasterIds(userId)
  if (followed.length === 0)
    return []

  const placeholders = followed.map(() => '?').join(',')

  const [rawReviewRows, rawListRows] = await Promise.all([
    db.unsafe(`
      SELECT u.name AS taster_name, b.slug AS business_slug, b.name AS business_name,
        br.rating, br.title AS note, br.dishes AS recommended_dish, br.created_at
      FROM business_reviews br
      JOIN customers c ON c.id = br.customer_id
      JOIN users u ON u.id = c.user_id
      JOIN businesses b ON b.id = br.business_id
      WHERE c.user_id IN (${placeholders})
        AND br.is_published = 1
        AND br.rating >= 4
        AND b.deleted_at IS NULL
      ORDER BY br.id DESC
      LIMIT ?
    `, [...followed, limit]).execute(),
    db.unsafe(`
      SELECT u.name AS taster_name, b.slug AS business_slug, b.name AS business_name,
        cli.note, cli.recommended_dish, cli.created_at
      FROM curated_list_items cli
      JOIN curated_lists cl ON cl.id = cli.curated_list_id
      JOIN users u ON u.id = cl.user_id
      JOIN businesses b ON b.id = cli.business_id
      WHERE cl.user_id IN (${placeholders})
        AND cl.is_public = 1
        AND b.deleted_at IS NULL
      ORDER BY cli.id DESC
      LIMIT ?
    `, [...followed, limit]).execute(),
  ])
  const reviewRows = rawReviewRows as unknown as Array<Record<string, unknown>>
  const listRows = rawListRows as unknown as Array<Record<string, unknown>>

  const combined = [
    ...reviewRows.map(r => ({
      source: 'review' as const,
      tasterName: String(r.taster_name ?? 'Taster'),
      businessSlug: String(r.business_slug),
      businessName: String(r.business_name),
      rating: Number(r.rating ?? 5),
      note: String(r.note ?? ''),
      recommendedDish: String(r.recommended_dish ?? ''),
      createdAt: r.created_at ? String(r.created_at) : null,
    })),
    ...listRows.map(r => ({
      source: 'list' as const,
      tasterName: String(r.taster_name ?? 'Taster'),
      businessSlug: String(r.business_slug),
      businessName: String(r.business_name),
      rating: null,
      note: String(r.note ?? ''),
      recommendedDish: String(r.recommended_dish ?? ''),
      createdAt: r.created_at ? String(r.created_at) : null,
    })),
  ]

  combined.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
  return combined.slice(0, limit)
}
