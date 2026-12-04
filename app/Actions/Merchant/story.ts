import { db } from '@stacksjs/database/runtime'

/**
 * Restaurant Story ("Restaurant-Geschichte"): owner profile, team photo,
 * personal story, and the owner's favorite dish on the menu.
 */

export interface BusinessStory {
  ownerName: string
  headline: string
  body: string
  teamPhotoUrl: string
  favoriteDish: string
}

export interface SaveBusinessStoryInput {
  ownerName?: unknown
  headline?: unknown
  body?: unknown
  teamPhotoUrl?: unknown
  favoriteDish?: unknown
}

function safeImageUrl(raw: unknown): string {
  const value = String(raw ?? '').trim().slice(0, 500)
  if (!value)
    return ''
  if (value.startsWith('/') || value.startsWith('https://') || value.startsWith('http://'))
    return value
  return ''
}

export function storyFromRow(business: Record<string, unknown>): BusinessStory | null {
  const ownerName = String(business.owner_name ?? '').trim()
  const headline = String(business.story_headline ?? '').trim()
  const body = String(business.story_body ?? '').trim()
  const teamPhotoUrl = safeImageUrl(business.team_photo_url)
  const favoriteDish = String(business.owner_favorite_dish ?? '').trim()

  if (!ownerName && !headline && !body && !favoriteDish)
    return null

  return { ownerName, headline, body, teamPhotoUrl, favoriteDish }
}

export async function saveBusinessStory(
  businessSlug: string,
  input: SaveBusinessStoryInput,
): Promise<{ ok: true, story: BusinessStory } | { ok: false, status: 404 | 422, reason: string }> {
  const ownerName = String(input.ownerName ?? '').trim().slice(0, 100)
  const headline = String(input.headline ?? '').trim().slice(0, 160)
  const body = String(input.body ?? '').trim().slice(0, 1200)
  const teamPhotoUrl = safeImageUrl(input.teamPhotoUrl)
  const favoriteDish = String(input.favoriteDish ?? '').trim().slice(0, 120)

  if (!headline && !body && !ownerName && !favoriteDish)
    return { ok: false, status: 422, reason: 'Add at least your owner name, story, or favorite dish.' }

  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .where('deleted_at', 'is', null)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  await db.unsafe(`
    UPDATE businesses
    SET owner_name = ?,
        story_headline = ?,
        story_body = ?,
        team_photo_url = ?,
        owner_favorite_dish = ?,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `, [ownerName, headline, body, teamPhotoUrl, favoriteDish, Number(biz.id)]).execute()

  return {
    ok: true,
    story: { ownerName, headline, body, teamPhotoUrl, favoriteDish },
  }
}
