import { db } from '@stacksjs/database/runtime'
import { personMark, publicHandles } from './profile'

/**
 * Derived social notifications inbox.
 *
 * Notifications are queried live from the underlying social tables so there is
 * never a stale notification row when a follow, answer, or helpful vote is
 * undone. Only the per-user read timestamp lives in `social_notifications_read`.
 */

export interface SocialNotification {
  id: string
  kind: 'follow' | 'answer' | 'helpful' | 'owner_reply'
  at: string
  unread: boolean
  actor: {
    name: string
    initials: string
    hue: number
    handle: string | null
  }
  placeSlug: string | null
  placeName: string | null
  excerpt: string
}

async function rows(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  return await db.unsafe(sql, params).execute() as unknown as Array<Record<string, unknown>>
}

export async function socialNotificationsFor(
  userId: number,
  limit = 20,
): Promise<{ items: SocialNotification[], unreadCount: number, lastReadAt: string | null }> {
  const safeLimit = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 50)

  const [readRow] = await rows(
    'SELECT last_read_at FROM social_notifications_read WHERE user_id = ? LIMIT 1',
    [userId],
  )
  const lastReadAt = readRow?.last_read_at ? String(readRow.last_read_at) : null

  const [followRows, answerRows, helpfulRows, ownerReplyRows] = await Promise.all([
    rows(`
      SELECT f.id, f.follower_user_id AS actor_user_id, u.name AS actor_name,
        COALESCE(f.created_at, CURRENT_TIMESTAMP) AS at
      FROM taster_follows f
      JOIN users u ON u.id = f.follower_user_id
      WHERE f.followed_user_id = ?
      ORDER BY f.id DESC
      LIMIT ?
    `, [userId, safeLimit]).catch(() => []),
    rows(`
      SELECT pa.id, pa.user_id AS actor_user_id, u.name AS actor_name,
        pa.body AS excerpt, pa.created_at AS at,
        b.slug AS place_slug, b.name AS place_name
      FROM place_answers pa
      JOIN place_questions pq ON pq.id = pa.place_question_id
      JOIN businesses b ON b.id = pq.business_id
      JOIN users u ON u.id = pa.user_id
      WHERE pq.user_id = ?
        AND pa.user_id != ?
        AND pa.deleted_at IS NULL
        AND pq.deleted_at IS NULL
        AND b.deleted_at IS NULL
      ORDER BY pa.id DESC
      LIMIT ?
    `, [userId, userId, safeLimit]).catch(() => []),
    rows(`
      SELECT rv.id, c_voter.user_id AS actor_user_id,
        COALESCE(u_voter.name, c_voter.name, 'A diner') AS actor_name,
        br.title AS excerpt, rv.created_at AS at,
        b.slug AS place_slug, b.name AS place_name
      FROM review_votes rv
      JOIN business_reviews br ON br.id = rv.business_review_id
      JOIN customers c_author ON c_author.id = br.customer_id
      JOIN businesses b ON b.id = br.business_id
      LEFT JOIN customers c_voter ON c_voter.id = rv.customer_id
      LEFT JOIN users u_voter ON u_voter.id = c_voter.user_id
      WHERE c_author.user_id = ?
        AND (c_voter.user_id IS NULL OR c_voter.user_id != ?)
        AND rv.helpful = 1
        AND br.deleted_at IS NULL
        AND b.deleted_at IS NULL
      ORDER BY rv.id DESC
      LIMIT ?
    `, [userId, userId, safeLimit]).catch(() => []),
    rows(`
      SELECT br.id, b.name AS actor_name, br.owner_response AS excerpt,
        COALESCE(br.updated_at, br.created_at) AS at,
        b.slug AS place_slug, b.name AS place_name
      FROM business_reviews br
      JOIN customers c ON c.id = br.customer_id
      JOIN businesses b ON b.id = br.business_id
      WHERE c.user_id = ?
        AND br.owner_response IS NOT NULL
        AND TRIM(br.owner_response) != ''
        AND br.deleted_at IS NULL
        AND b.deleted_at IS NULL
      ORDER BY br.updated_at DESC, br.id DESC
      LIMIT ?
    `, [userId, safeLimit]).catch(() => []),
  ])

  const raw: Array<{
    id: string
    kind: SocialNotification['kind']
    at: string
    actorUserId: number
    actorName: string
    placeSlug: string | null
    placeName: string | null
    excerpt: string
  }> = [
    ...followRows.map(r => ({
      id: `follow-${r.id}`,
      kind: 'follow' as const,
      at: String(r.at ?? ''),
      actorUserId: Number(r.actor_user_id ?? 0),
      actorName: String(r.actor_name ?? 'A taster'),
      placeSlug: null,
      placeName: null,
      excerpt: '',
    })),
    ...answerRows.map(r => ({
      id: `answer-${r.id}`,
      kind: 'answer' as const,
      at: String(r.at ?? ''),
      actorUserId: Number(r.actor_user_id ?? 0),
      actorName: String(r.actor_name ?? 'A diner'),
      placeSlug: r.place_slug ? String(r.place_slug) : null,
      placeName: r.place_name ? String(r.place_name) : null,
      excerpt: String(r.excerpt ?? '').slice(0, 140),
    })),
    ...helpfulRows.map(r => ({
      id: `helpful-${r.id}`,
      kind: 'helpful' as const,
      at: String(r.at ?? ''),
      actorUserId: Number(r.actor_user_id ?? 0),
      actorName: String(r.actor_name ?? 'A diner'),
      placeSlug: r.place_slug ? String(r.place_slug) : null,
      placeName: r.place_name ? String(r.place_name) : null,
      excerpt: String(r.excerpt ?? '').slice(0, 120),
    })),
    ...ownerReplyRows.map(r => ({
      id: `owner-reply-${r.id}`,
      kind: 'owner_reply' as const,
      at: String(r.at ?? ''),
      actorUserId: 0,
      actorName: String(r.actor_name ?? 'Kitchen'),
      placeSlug: r.place_slug ? String(r.place_slug) : null,
      placeName: r.place_name ? String(r.place_name) : null,
      excerpt: String(r.excerpt ?? '').slice(0, 140),
    })),
  ]

  raw.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
  const sliced = raw.slice(0, safeLimit)
  const handles = await publicHandles(sliced.map(item => item.actorUserId).filter(Boolean))

  let unreadCount = 0
  const items: SocialNotification[] = sliced.map((entry) => {
    const unread = !lastReadAt || entry.at > lastReadAt
    if (unread)
      unreadCount++
    return {
      id: entry.id,
      kind: entry.kind,
      at: entry.at,
      unread,
      actor: {
        name: entry.actorName,
        ...personMark(entry.actorName),
        handle: entry.actorUserId ? (handles.get(entry.actorUserId) ?? null) : null,
      },
      placeSlug: entry.placeSlug,
      placeName: entry.placeName,
      excerpt: entry.excerpt,
    }
  })

  return { items, unreadCount, lastReadAt }
}

export async function markSocialNotificationsRead(userId: number): Promise<{ ok: true, lastReadAt: string }> {
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
  await db.unsafe(
    `INSERT INTO social_notifications_read (user_id, last_read_at) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET last_read_at = excluded.last_read_at`,
    [userId, now],
  ).execute()
  return { ok: true, lastReadAt: now }
}
