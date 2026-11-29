/**
 * The short lists a buyer picks words from when rating an order.
 *
 * Keys, never sentences. A tag is stored as its key and translated wherever it
 * is shown, so a German buyer's "Gut verpackt" and an English reader's "Well
 * packed" are the same answer, and counting them later is counting one thing.
 *
 * Which list is offered depends on what was already said: a thumb up and a
 * thumb down ask different follow-up questions, and so do five stars and two.
 * The server checks a tag against the list its rating allows, so nobody can
 * file "late" under a thumb up by writing the request by hand.
 *
 * No imports, on purpose: the page offers these lists and the server checks
 * against them, and both read this one file.
 */

export const COURIER_TAGS = {
  up: ['efficient', 'friendly', 'easy_handoff', 'communication', 'careful'],
  down: ['late', 'wrong_place', 'damaged', 'unfriendly', 'ignored_instructions'],
} as const

export const STORE_TAGS = {
  high: ['perfect_portions', 'great_value', 'sustainable_packaging', 'fresh', 'worth_the_wait', 'well_packed'],
  low: ['small_portions', 'cold', 'missing_items', 'not_as_described', 'poor_packaging', 'long_wait'],
} as const

export type CourierThumbs = keyof typeof COURIER_TAGS

/** Four and five stars are praise. Three and under are something to fix. */
export function storeTagsFor(stars: number): readonly string[] {
  if (!(stars >= 1 && stars <= 5))
    return []
  return stars >= 4 ? STORE_TAGS.high : STORE_TAGS.low
}

export function courierTagsFor(thumbs: unknown): readonly string[] {
  return thumbs === 'up' || thumbs === 'down' ? COURIER_TAGS[thumbs] : []
}

/** Every key there is, for showing a stored tag whatever list it came from. */
export const ALL_RATING_TAGS: readonly string[] = [...COURIER_TAGS.up, ...COURIER_TAGS.down, ...STORE_TAGS.high, ...STORE_TAGS.low]

/** The tags from `chosen` that `allowed` contains, once each, in the list's own order. */
export function allowedTags(chosen: unknown, allowed: readonly string[]): string[] {
  const wanted = new Set(Array.isArray(chosen) ? chosen.map(String) : [])
  return allowed.filter(tag => wanted.has(tag))
}

/** A stored JSON array of keys, read back as the keys that still exist. */
export function storedTags(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value || '[]'))
    return Array.isArray(parsed) ? parsed.map(String).filter(tag => ALL_RATING_TAGS.includes(tag)) : []
  }
  catch {
    return []
  }
}
