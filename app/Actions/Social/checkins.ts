import { db } from '@stacksjs/database/runtime'
import { personMark, publicHandles } from './profile'

/**
 * Lightweight 1-tap "Ate here" / dish recommendation check-ins.
 *
 * Lower friction than writing a full review: diners tap once on a place (or a
 * favorite dish there) so friends who follow them see where they actually ate.
 */

export interface PlaceCheckinView {
  id: number
  at: string
  dishName: string
  note: string
  person: {
    name: string
    initials: string
    hue: number
    handle: string | null
  }
}

async function rows(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  return await db.unsafe(sql, params).execute() as unknown as Array<Record<string, unknown>>
}

export async function createPlaceCheckin(
  userId: number,
  businessSlug: string,
  input: { dishName?: string, note?: string } = {},
): Promise<{ ok: true, checkin: PlaceCheckinView } | { ok: false, status: 404 | 422, reason: string }> {
  const [biz] = await rows(
    'SELECT id FROM businesses WHERE slug = ? AND deleted_at IS NULL LIMIT 1',
    [businessSlug],
  )
  if (!biz)
    return { ok: false, status: 404, reason: 'That place is not listed.' }

  const businessId = Number(biz.id)
  const dishName = String(input.dishName ?? '').trim().slice(0, 120)
  const note = String(input.note ?? '').trim().slice(0, 240)

  const [recent] = await rows(`
    SELECT id FROM place_checkins
    WHERE user_id = ? AND business_id = ?
      AND created_at >= datetime('now', '-6 hours')
    LIMIT 1
  `, [userId, businessId])

  let checkinId: number
  if (recent) {
    checkinId = Number(recent.id)
    await db.unsafe(
      'UPDATE place_checkins SET dish_name = ?, note = ?, created_at = CURRENT_TIMESTAMP WHERE id = ?',
      [dishName, note, checkinId],
    ).execute()
  }
  else {
    await db.unsafe(
      'INSERT INTO place_checkins (user_id, business_id, dish_name, note) VALUES (?, ?, ?, ?)',
      [userId, businessId, dishName, note],
    ).execute()
    const [created] = await rows(
      'SELECT id FROM place_checkins WHERE user_id = ? AND business_id = ? ORDER BY id DESC LIMIT 1',
      [userId, businessId],
    )
    checkinId = Number(created?.id ?? 0)
  }

  const [row] = await rows(`
    SELECT pc.id, pc.dish_name, pc.note, pc.created_at, u.name
    FROM place_checkins pc
    JOIN users u ON u.id = pc.user_id
    WHERE pc.id = ? LIMIT 1
  `, [checkinId])

  const handles = await publicHandles([userId])
  const name = String(row?.name ?? 'Taster')
  return {
    ok: true,
    checkin: {
      id: checkinId,
      at: String(row?.created_at ?? new Date().toISOString()),
      dishName: String(row?.dish_name ?? ''),
      note: String(row?.note ?? ''),
      person: {
        name,
        ...personMark(name),
        handle: handles.get(userId) ?? null,
      },
    },
  }
}

export async function placeCheckinsFor(businessSlug: string, limit = 10): Promise<PlaceCheckinView[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 10), 1), 30)
  const items = await rows(`
    SELECT pc.id, pc.user_id, pc.dish_name, pc.note, pc.created_at, u.name
    FROM place_checkins pc
    JOIN businesses b ON b.id = pc.business_id
    JOIN users u ON u.id = pc.user_id
    WHERE b.slug = ? AND b.deleted_at IS NULL
    ORDER BY pc.created_at DESC, pc.id DESC
    LIMIT ?
  `, [businessSlug, safeLimit]).catch(() => [])

  const handles = await publicHandles(items.map(r => Number(r.user_id)))

  return items.map((r) => {
    const name = String(r.name ?? 'Taster')
    return {
      id: Number(r.id),
      at: String(r.created_at ?? ''),
      dishName: String(r.dish_name ?? ''),
      note: String(r.note ?? ''),
      person: {
        name,
        ...personMark(name),
        handle: handles.get(Number(r.user_id)) ?? null,
      },
    }
  })
}
