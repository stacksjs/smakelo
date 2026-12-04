import { db } from '@stacksjs/database/runtime'
import { visualFor } from '../Business/identity'
import { personMark } from './profile'

/**
 * Fast unified typeahead for the header search bar (`/` or `Cmd+K`).
 * Returns matching places, dishes, public curated lists, and local tasters in
 * one lightweight query.
 */

export interface TypeaheadResult {
  places: Array<{ slug: string, name: string, cuisine: string, city: string, ratingAverage: number, icon: string }>
  dishes: Array<{ name: string, businessSlug: string, businessName: string, priceCents: number }>
  lists: Array<{ slug: string, title: string, city: string, itemCount: number }>
  tasters: Array<{ handle: string, name: string, city: string, initials: string, hue: number }>
}

async function rows(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  return await db.unsafe(sql, params).execute() as unknown as Array<Record<string, unknown>>
}

export async function globalTypeahead(
  rawQuery: string,
  options: { market?: string, limit?: number } = {},
): Promise<TypeaheadResult> {
  const q = String(rawQuery ?? '').trim()
  if (q.length < 2)
    return { places: [], dishes: [], lists: [], tasters: [] }

  const like = `%${q.replace(/[%_]/g, '')}%`
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || 5), 1), 10)
  const market = options.market?.trim() || ''

  const [placeRows, dishRows, listRows, tasterRows] = await Promise.all([
    rows(`
      SELECT b.slug, b.name, b.type, b.cuisine, b.city, b.rating_average
      FROM businesses b
      ${market ? 'JOIN markets m ON m.id = b.market_id' : ''}
      WHERE b.deleted_at IS NULL
        ${market ? 'AND m.slug = ?' : ''}
        AND (b.name LIKE ? OR b.cuisine LIKE ? OR b.city LIKE ?)
      ORDER BY b.is_partner DESC, b.rating_count DESC, b.name ASC
      LIMIT ?
    `, market ? [market, like, like, like, limit] : [like, like, like, limit]),
    rows(`
      SELECT p.name, p.price AS price_cents, b.slug AS business_slug, b.name AS business_name
      FROM products p
      JOIN businesses b ON b.id = p.business_id
      ${market ? 'JOIN markets m ON m.id = b.market_id' : ''}
      WHERE b.deleted_at IS NULL
        AND b.is_partner = 1
        AND COALESCE(p.is_available, 1) = 1
        ${market ? 'AND m.slug = ?' : ''}
        AND (p.name LIKE ? OR p.description LIKE ?)
      ORDER BY p.name ASC
      LIMIT ?
    `, market ? [market, like, like, limit] : [like, like, limit]),
    rows(`
      SELECT cl.slug, cl.title, cl.city,
        (SELECT COUNT(*) FROM curated_list_items cli WHERE cli.curated_list_id = cl.id) AS item_count
      FROM curated_lists cl
      WHERE cl.is_public = 1
        AND (cl.title LIKE ? OR cl.description LIKE ? OR cl.city LIKE ?)
      ORDER BY item_count DESC, cl.id DESC
      LIMIT ?
    `, [like, like, like, Math.min(limit, 4)]),
    rows(`
      SELECT p.handle, p.city, u.name
      FROM profiles p
      JOIN users u ON u.id = p.user_id
      WHERE p.is_public = 1
        AND (u.name LIKE ? OR p.city LIKE ? OR p.bio LIKE ?)
      ORDER BY p.id ASC
      LIMIT ?
    `, [like, like, like, Math.min(limit, 4)]),
  ])

  return {
    places: placeRows.map((row) => {
      const visual = visualFor({ name: row.name, slug: row.slug, type: row.type, cuisine: row.cuisine })
      return {
        slug: String(row.slug),
        name: String(row.name),
        cuisine: String(row.cuisine ?? ''),
        city: String(row.city ?? ''),
        ratingAverage: Number(row.rating_average ?? 0),
        icon: visual.icon,
      }
    }),
    dishes: dishRows.map(row => ({
      name: String(row.name),
      businessSlug: String(row.business_slug),
      businessName: String(row.business_name),
      priceCents: Number(row.price_cents ?? 0),
    })),
    lists: listRows.map(row => ({
      slug: String(row.slug),
      title: String(row.title),
      city: String(row.city ?? ''),
      itemCount: Number(row.item_count ?? 0),
    })),
    tasters: tasterRows.map((row) => {
      const name = String(row.name ?? '')
      return {
        handle: String(row.handle),
        name,
        city: String(row.city ?? ''),
        ...personMark(name),
      }
    }),
  }
}
