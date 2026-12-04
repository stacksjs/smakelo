import { db } from '@stacksjs/database/runtime'
import { marketplaceConfigDefaults } from '../../../config/marketplace'
import { visualFor } from '../Business/identity'

/**
 * A person's public profile.
 *
 * Everything on it is something they already said in public: a review is on
 * the page of the place it is about, under their name, the moment it is
 * written. The profile gathers those in one place and adds the little a person
 * says about themselves. What was private stays private unless they open it:
 * saved places are shown only when `shows_saved` is on, and `is_public` off
 * closes the page to everyone but its owner.
 *
 * Only an account has one. Somebody who reviewed as a guest has a name on a
 * review and nothing to gather, so there is nothing to link to.
 */

export interface PersonMark {
  /** One or two letters. There is no portrait: nobody uploaded one. */
  initials: string
  /** 0-359, derived from the name, so a person is the same colour everywhere. */
  hue: number
}

export const ALLOWED_DIETARY_TAGS: readonly string[] = marketplaceConfigDefaults.taxonomies.dietaryTags.map(o => o.value)
export const ALLOWED_ALLERGENS: readonly string[] = marketplaceConfigDefaults.taxonomies.allergens.map(o => o.value)
export const ALLOWED_FAVORITE_CUISINES: readonly string[] = marketplaceConfigDefaults.taxonomies.favoriteCuisines.map(o => o.value)

export interface ProfileRow {
  userId: number
  handle: string
  bio: string
  city: string
  isPublic: boolean
  showsSaved: boolean
  dietaryTags: string[]
  allergenExclusions: string[]
  favoriteCuisines: string[]
  createdAt: string | null
}

export interface ProfilePlace {
  slug: string
  name: string
  city: string
  cuisine: string
  type: string
  ratingAverage: number
  ratingCount: number
  hue: number
  hueEnd: number
  icon: string
  photo: string
  photoSrcset: string
  photoBlur: string
}

export interface PublicProfile extends PersonMark {
  handle: string
  name: string
  bio: string
  city: string
  joinedAt: string | null
  isPublic: boolean
  showsSaved: boolean
  dietaryTags: string[]
  allergenExclusions: string[]
  favoriteCuisines: string[]
  /** The viewer is looking at their own page. */
  isMe: boolean
  isFollowing: boolean
  counts: { reviews: number, photos: number, followers: number, following: number, lists: number, checkins: number }
  /** How many of their reviews gave five stars, then four, down to one. */
  ratings: [number, number, number, number, number]
  topCuisines: Array<{ name: string, count: number }>
  lists: Array<{
    slug: string
    title: string
    city: string
    itemCount: number
    coverPhoto: string
    coverHue: number
    coverHueEnd: number
  }>
  /** Empty unless the owner chose to show them. */
  saved: ProfilePlace[]
  /** The most recent photographs from their reviews, with the place each was taken at. */
  photos: Array<{ url: string, alt: string, placeSlug: string, placeName: string }>
  /** A few of the people they follow and who follow them, with public profiles only. */
  following: ProfilePerson[]
  followers: ProfilePerson[]
}

export interface ProfilePerson extends PersonMark {
  name: string
  handle: string
}

const BIO_LIMIT = 280
const CITY_LIMIT = 80

/** Initials and a colour from a name, the same pair a review's author carries. */
export function personMark(name: string): PersonMark {
  let hash = 5381

  for (let index = 0; index < name.length; index++)
    hash = ((hash << 5) + hash + name.charCodeAt(index)) >>> 0

  const words = name.split(/\s+/).filter(Boolean)
  const initials = words.length > 1
    ? `${words[0]![0]}${words[1]![0]}`.toUpperCase()
    : name.slice(0, 2).toUpperCase()

  return { hue: hash % 360, initials: initials || '??' }
}

function handleBase(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'guest'
}

function parseTagList(raw: unknown, allowlist: readonly string[]): string[] {
  const allowed = new Set(allowlist)
  let list: unknown[] = []
  if (Array.isArray(raw)) {
    list = raw
  }
  else if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed))
        list = parsed
    }
    catch {}
  }
  return [...new Set(list.map(v => String(v).trim().toLowerCase()).filter(v => allowed.has(v)))]
}

function toProfile(row: Record<string, unknown>): ProfileRow {
  return {
    userId: Number(row.user_id),
    handle: String(row.handle),
    bio: String(row.bio ?? ''),
    city: String(row.city ?? ''),
    isPublic: Number(row.is_public) === 1,
    showsSaved: Number(row.shows_saved) === 1,
    dietaryTags: parseTagList(row.dietary_tags, ALLOWED_DIETARY_TAGS),
    allergenExclusions: parseTagList(row.allergen_exclusions, ALLOWED_ALLERGENS),
    favoriteCuisines: parseTagList(row.favorite_cuisines, ALLOWED_FAVORITE_CUISINES),
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

async function rows(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  return await db.unsafe(sql, params).execute() as unknown as Array<Record<string, unknown>>
}

/**
 * The profile of an account, made if it has none yet.
 *
 * The handle is the name with a few characters of the account's own uuid, so
 * two people called Sam Lee get two addresses and neither is a number that can
 * be counted up from.
 */
export async function ensureProfile(userId: number): Promise<ProfileRow | null> {
  if (!userId)
    return null

  const [existing] = await rows('SELECT * FROM profiles WHERE user_id = ? LIMIT 1', [userId])
  if (existing)
    return toProfile(existing)

  const [user] = await rows('SELECT id, name, uuid FROM users WHERE id = ? LIMIT 1', [userId])
  if (!user)
    return null

  const salt = String(user.uuid ?? crypto.randomUUID()).replace(/[^a-z0-9]/gi, '').toLowerCase()
  const base = handleBase(String(user.name ?? ''))

  // Six characters of the uuid, then more of it on the rare collision.
  for (const length of [6, 10, 16]) {
    await db.unsafe('INSERT OR IGNORE INTO profiles (user_id, handle) VALUES (?, ?)', [userId, `${base}-${salt.slice(0, length)}`]).execute()
    const [made] = await rows('SELECT * FROM profiles WHERE user_id = ? LIMIT 1', [userId])
    if (made)
      return toProfile(made)
  }

  return null
}

/** Handles for a set of accounts, creating the ones that are missing. Private profiles are left out. */
export async function publicHandles(userIds: number[]): Promise<Map<number, string>> {
  const wanted = [...new Set(userIds.filter(Boolean))]
  const handles = new Map<number, string>()

  for (const userId of wanted) {
    const profile = await ensureProfile(userId)
    if (profile?.isPublic)
      handles.set(userId, profile.handle)
  }

  return handles
}

export async function updateProfile(
  userId: number,
  input: { bio?: unknown, city?: unknown, isPublic?: unknown, showsSaved?: unknown, dietaryTags?: unknown, allergenExclusions?: unknown, favoriteCuisines?: unknown },
): Promise<{ ok: true, profile: ProfileRow } | { ok: false, reason: string }> {
  const profile = await ensureProfile(userId)
  if (!profile)
    return { ok: false, reason: 'Sign in first.' }

  const bio = input.bio === undefined ? profile.bio : String(input.bio ?? '').trim()
  const city = input.city === undefined ? profile.city : String(input.city ?? '').trim()

  if (bio.length > BIO_LIMIT)
    return { ok: false, reason: `Keep the line about you to ${BIO_LIMIT} characters.` }
  if (city.length > CITY_LIMIT)
    return { ok: false, reason: `Keep the city to ${CITY_LIMIT} characters.` }

  const isPublic = input.isPublic === undefined ? profile.isPublic : Boolean(input.isPublic)
  const showsSaved = input.showsSaved === undefined ? profile.showsSaved : Boolean(input.showsSaved)
  const dietaryTags = input.dietaryTags === undefined ? profile.dietaryTags : parseTagList(input.dietaryTags, ALLOWED_DIETARY_TAGS)
  const allergenExclusions = input.allergenExclusions === undefined ? profile.allergenExclusions : parseTagList(input.allergenExclusions, ALLOWED_ALLERGENS)
  const favoriteCuisines = input.favoriteCuisines === undefined ? profile.favoriteCuisines : parseTagList(input.favoriteCuisines, ALLOWED_FAVORITE_CUISINES)

  await db.unsafe(
    'UPDATE profiles SET bio = ?, city = ?, is_public = ?, shows_saved = ?, dietary_tags = ?, allergen_exclusions = ?, favorite_cuisines = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?',
    [bio, city, isPublic ? 1 : 0, showsSaved ? 1 : 0, JSON.stringify(dietaryTags), JSON.stringify(allergenExclusions), JSON.stringify(favoriteCuisines), userId],
  ).execute()

  return { ok: true, profile: { ...profile, bio, city, isPublic, showsSaved, dietaryTags, allergenExclusions, favoriteCuisines } }
}

/** The account behind a handle, whatever its visibility. For the follow routes, which check that themselves. */
export async function profileByHandle(handle: string): Promise<ProfileRow | null> {
  const [row] = await rows('SELECT * FROM profiles WHERE handle = ? LIMIT 1', [String(handle ?? '').toLowerCase()])
  return row ? toProfile(row) : null
}

async function count(sql: string, params: unknown[]): Promise<number> {
  const [row] = await rows(sql, params)
  return Number(row?.n ?? 0)
}

/**
 * A profile as somebody else sees it.
 *
 * Null when there is none, and null when it is private and the viewer is not
 * its owner: a closed page and a missing one look the same from outside.
 */
export async function publicProfile(handle: string, viewerUserId: number | null): Promise<PublicProfile | null> {
  const profile = await profileByHandle(handle)
  if (!profile)
    return null

  const isMe = viewerUserId != null && Number(viewerUserId) === profile.userId
  if (!profile.isPublic && !isMe)
    return null

  const [user] = await rows('SELECT name, created_at FROM users WHERE id = ? LIMIT 1', [profile.userId])
  if (!user)
    return null

  const name = String(user.name ?? '')
  const published = `
    FROM business_reviews br
    JOIN customers c ON c.id = br.customer_id
    JOIN businesses b ON b.id = br.business_id
    WHERE c.user_id = ? AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL`

  const [ratingRows, photos, followers, following, listRows, followingThem, checkinCount, cuisineRows] = await Promise.all([
    rows(`SELECT br.rating AS rating, COUNT(*) AS n ${published} GROUP BY br.rating`, [profile.userId]),
    count(`SELECT COUNT(*) AS n FROM review_photos rp WHERE rp.business_review_id IN (SELECT br.id ${published})`, [profile.userId]),
    count('SELECT COUNT(*) AS n FROM taster_follows WHERE followed_user_id = ?', [profile.userId]),
    count('SELECT COUNT(*) AS n FROM taster_follows WHERE follower_user_id = ?', [profile.userId]),
    rows(`
      SELECT
        cl.slug, cl.title, cl.city,
        (SELECT COUNT(*) FROM curated_list_items cli WHERE cli.curated_list_id = cl.id) AS item_count,
        (SELECT b2.slug FROM curated_list_items cli2 JOIN businesses b2 ON b2.id = cli2.business_id WHERE cli2.curated_list_id = cl.id AND b2.deleted_at IS NULL ORDER BY cli2.position ASC, cli2.id ASC LIMIT 1) AS first_slug,
        (SELECT b2.name FROM curated_list_items cli2 JOIN businesses b2 ON b2.id = cli2.business_id WHERE cli2.curated_list_id = cl.id AND b2.deleted_at IS NULL ORDER BY cli2.position ASC, cli2.id ASC LIMIT 1) AS first_name,
        (SELECT b2.cuisine FROM curated_list_items cli2 JOIN businesses b2 ON b2.id = cli2.business_id WHERE cli2.curated_list_id = cl.id AND b2.deleted_at IS NULL ORDER BY cli2.position ASC, cli2.id ASC LIMIT 1) AS first_cuisine
      FROM curated_lists cl
      WHERE cl.user_id = ? AND cl.is_public = 1
      ORDER BY cl.id DESC
      LIMIT 12`, [profile.userId]),
    viewerUserId && !isMe
      ? count('SELECT COUNT(*) AS n FROM taster_follows WHERE follower_user_id = ? AND followed_user_id = ?', [viewerUserId, profile.userId])
      : Promise.resolve(0),
    count('SELECT COUNT(*) AS n FROM place_checkins WHERE user_id = ?', [profile.userId]),
    rows(`
      SELECT b.cuisine AS cuisine, COUNT(*) AS n
      ${published}
      AND b.cuisine IS NOT NULL AND TRIM(b.cuisine) != ''
      GROUP BY b.cuisine
      ORDER BY n DESC
      LIMIT 8`, [profile.userId]),
  ])

  const cuisineCounts = new Map<string, number>()
  for (const row of cuisineRows) {
    const primary = String(row.cuisine ?? '').split(',')[0]?.trim()
    if (!primary)
      continue
    cuisineCounts.set(primary, (cuisineCounts.get(primary) ?? 0) + Number(row.n ?? 0))
  }
  const topCuisines = [...cuisineCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([cuisineName, n]) => ({ name: cuisineName, count: n }))

  const ratings: [number, number, number, number, number] = [0, 0, 0, 0, 0]
  let reviews = 0
  for (const row of ratingRows) {
    const stars = Math.round(Number(row.rating))
    const n = Number(row.n ?? 0)
    reviews += n
    if (stars >= 1 && stars <= 5)
      ratings[5 - stars] = n
  }

  const saved = profile.showsSaved ? await savedPlaces(profile.userId) : []

  const [photoRows, followingRows, followerRows] = await Promise.all([
    rows(`
      SELECT rp.url, rp.alt, b.slug, b.name AS business_name
      FROM review_photos rp
      JOIN business_reviews br ON br.id = rp.business_review_id
      JOIN customers c ON c.id = br.customer_id
      JOIN businesses b ON b.id = br.business_id
      WHERE c.user_id = ? AND br.is_published = 1 AND br.deleted_at IS NULL AND b.deleted_at IS NULL
      ORDER BY br.created_at DESC, rp.position ASC
      LIMIT 9`, [profile.userId]),
    rows(`
      SELECT u.id, u.name FROM taster_follows f
      JOIN users u ON u.id = f.followed_user_id
      LEFT JOIN profiles p ON p.user_id = u.id
      WHERE f.follower_user_id = ? AND (p.id IS NULL OR p.is_public = 1) ORDER BY f.id DESC LIMIT 8`, [profile.userId]),
    rows(`
      SELECT u.id, u.name FROM taster_follows f
      JOIN users u ON u.id = f.follower_user_id
      LEFT JOIN profiles p ON p.user_id = u.id
      WHERE f.followed_user_id = ? AND (p.id IS NULL OR p.is_public = 1) ORDER BY f.id DESC LIMIT 8`, [profile.userId]),
  ])
  const peopleHandles = await publicHandles([...followingRows, ...followerRows].map(row => Number(row.id)))
  const people = (list: Array<Record<string, unknown>>): ProfilePerson[] => list
    .filter(row => peopleHandles.has(Number(row.id)))
    .map(row => ({ name: String(row.name ?? ''), handle: peopleHandles.get(Number(row.id))!, ...personMark(String(row.name ?? '')) }))

  return {
    handle: profile.handle,
    name,
    ...personMark(name),
    bio: profile.bio,
    city: profile.city,
    joinedAt: user.created_at ? String(user.created_at) : profile.createdAt,
    isPublic: profile.isPublic,
    showsSaved: profile.showsSaved,
    dietaryTags: isMe ? profile.dietaryTags : [],
    allergenExclusions: isMe ? profile.allergenExclusions : [],
    favoriteCuisines: isMe ? profile.favoriteCuisines : [],
    isMe,
    isFollowing: followingThem > 0,
    counts: { reviews, photos, followers, following, lists: listRows.length, checkins: checkinCount },
    ratings,
    topCuisines,
    lists: listRows.map((row) => {
      const visual = visualFor({
        slug: row.first_slug || row.slug,
        name: row.first_name || row.title,
        cuisine: row.first_cuisine || '',
      })
      return {
        slug: String(row.slug),
        title: String(row.title),
        city: String(row.city ?? ''),
        itemCount: Number(row.item_count ?? 0),
        coverPhoto: visual.photo,
        coverHue: visual.hue,
        coverHueEnd: visual.hueEnd,
      }
    }),
    saved,
    photos: photoRows.map(row => ({
      url: String(row.url),
      alt: String(row.alt ?? ''),
      placeSlug: String(row.slug),
      placeName: String(row.business_name),
    })),
    following: people(followingRows),
    followers: people(followerRows),
  }
}

async function savedPlaces(userId: number): Promise<ProfilePlace[]> {
  const saved = await rows(`
    SELECT b.slug, b.name, b.city, b.cuisine, b.type, b.rating_average, b.rating_count
    FROM favorites f
    JOIN customers c ON c.id = f.customer_id
    JOIN businesses b ON b.id = f.business_id
    WHERE c.user_id = ? AND b.deleted_at IS NULL
    GROUP BY b.id
    ORDER BY MAX(f.id) DESC
    LIMIT 12`, [userId])

  return saved.map((row) => {
    const visual = visualFor({ name: row.name, slug: row.slug, type: row.type, cuisine: row.cuisine })
    return {
      slug: String(row.slug),
      name: String(row.name),
      city: String(row.city ?? ''),
      cuisine: String(row.cuisine ?? ''),
      type: String(row.type ?? ''),
      ratingAverage: Number(row.rating_average ?? 0),
      ratingCount: Number(row.rating_count ?? 0),
      hue: visual.hue,
      hueEnd: visual.hueEnd,
      icon: visual.icon,
      photo: visual.photo,
      photoSrcset: visual.photoSrcset,
      photoBlur: visual.photoBlur,
    }
  })
}
