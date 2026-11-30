import { REGIONS } from './regions'
import { searchBusinessPage } from './search'

/**
 * Which regions have a farm listed.
 *
 * The header offers "Farms" on every page, and a link that leads to an empty
 * list is a promise the site does not keep: Los Angeles has growers, and a
 * region that has just opened may have none. So the link is shown where there
 * is something behind it.
 *
 * The header is drawn on every request and must not wait on the database, so
 * this is read from memory and never awaited there. What it knows is refreshed
 * in the background when it has gone old, and a page that has just counted a
 * region's farms itself says so (`noteFarmRegion`). Until a region has been
 * looked at, the answer is no: a missing link costs less than a wrong one.
 */

/** How long a count is believed before it is taken again. */
const BELIEVED_FOR_MS = 10 * 60_000

const withFarms = new Set<string>()
const checkedAt = new Map<string, number>()
let refreshing: Promise<void> | null = null

/** A page that has just queried a region tells the header what it found. */
export function noteFarmRegion(slug: string, hasFarms: boolean, now = Date.now()): void {
  if (hasFarms)
    withFarms.add(slug)
  else
    withFarms.delete(slug)
  checkedAt.set(slug, now)
}

/** Count every region again. Exported for the test and for a warm start. */
export async function refreshFarmRegions(now = Date.now()): Promise<void> {
  for (const region of REGIONS) {
    const page = await searchBusinessPage({
      latitude: region.latitude,
      longitude: region.longitude,
      radiusMeters: region.radiusMeters,
      type: 'farm',
      limit: 1,
    })
    noteFarmRegion(region.slug, page.data.length > 0, now)
  }
}

/**
 * Whether a region has a farm, as far as is known right now.
 *
 * Never waits. A stale or missing answer starts one refresh in the background
 * and this call returns what was known before it.
 */
export function regionHasFarms(slug: string, now = Date.now()): boolean {
  const checked = checkedAt.get(slug)
  if ((checked === undefined || now - checked > BELIEVED_FOR_MS) && !refreshing) {
    refreshing = refreshFarmRegions(now)
      // The database being away must not take the header with it.
      .catch(() => {})
      .finally(() => { refreshing = null })
  }
  return withFarms.has(slug)
}

/** Forget everything. For tests. */
export function forgetFarmRegions(): void {
  withFarms.clear()
  checkedAt.clear()
  refreshing = null
}
