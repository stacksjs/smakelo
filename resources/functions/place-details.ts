/**
 * The rules behind a place page's side panels, shared by the web view model
 * (`app/Actions/Business/place-view.ts`) and the native place screen, so the
 * phone and the site never disagree about what a place offers.
 *
 * Pure functions only: each side does its own fetching and translating, and
 * hands these the plain values it already has.
 */

export interface PlaceFactInput {
  offersDelivery: boolean
  offersPickup: boolean
  offersDineIn: boolean
  /** A partner with a menu, so it can be ordered from on Tipami. */
  ordersOnline: boolean
  acceptsWaitlist: boolean
  hasLoyalty: boolean
  /** Every dietary tag on every dish, in any case. */
  dietaryTags: string[]
}

/** A yes or a no, named by its translation key under `place_info`. */
export interface PlaceFact {
  key: string
  yes: boolean
}

/**
 * Yes-or-no facts, each read off something stored. Nothing is guessed: a place
 * that never said it does pickup is not listed as doing it.
 */
export function placeFacts(input: PlaceFactInput): PlaceFact[] {
  const facts: PlaceFact[] = [
    { key: 'place_info.fact_delivery', yes: input.offersDelivery },
    { key: 'place_info.fact_pickup', yes: input.offersPickup },
    { key: 'place_info.fact_dine_in', yes: input.offersDineIn },
    { key: 'place_info.fact_order_online', yes: input.ordersOnline },
    { key: 'place_info.fact_waitlist', yes: input.acceptsWaitlist },
    { key: 'place_info.fact_loyalty', yes: input.hasLoyalty },
  ]

  // Only a menu that tags its dishes can say there are none of a kind; an
  // untagged one says nothing, so neither does the panel.
  const tags = new Set(input.dietaryTags.map(tag => tag.toLowerCase()))
  if (tags.size > 0) {
    facts.push({ key: 'place_info.fact_vegetarian', yes: tags.has('vegetarian') || tags.has('vegan') })
    facts.push({ key: 'place_info.fact_vegan', yes: tags.has('vegan') })
    facts.push({ key: 'place_info.fact_gluten_free', yes: tags.has('gluten-free') || tags.has('gluten_free') || tags.has('glutenfree') })
  }

  return facts
}

/**
 * Up to `limit` dish ids, the ones people order most first, then the ones the
 * place's own numbers mark as favourites. With `fill`, the rest of the slots
 * come from the menu's order; without it the list holds only earned picks and
 * may be empty, which is right beside a menu that is already on screen.
 */
export function popularDishIds(
  topDishIds: number[],
  items: Array<{ id: number, favourite: boolean }>,
  options: { limit?: number, fill?: boolean } = {},
): number[] {
  const limit = options.limit ?? 6
  const known = new Set(items.map(item => item.id))
  const chosen: number[] = []
  const take = (id: number) => {
    if (known.has(id) && chosen.length < limit && !chosen.includes(id))
      chosen.push(id)
  }

  topDishIds.forEach(take)
  items.filter(item => item.favourite).forEach(item => take(item.id))
  if (options.fill)
    items.forEach(item => take(item.id))

  return chosen
}

export type ReviewSort = 'newest' | 'highest' | 'lowest' | 'helpful'

export const REVIEW_SORTS: ReviewSort[] = ['newest', 'highest', 'lowest', 'helpful']

interface SortableReview {
  id: number
  rating: number
  title?: string
  body?: string
  dishes?: string
  authorName?: string
  helpfulCount?: number
}

/** The reviews that mention `query`, in the chosen order. Newest is the order they came in. */
export function shownReviews<T extends SortableReview>(reviews: T[], sort: ReviewSort, query: string): T[] {
  const needle = query.trim().toLowerCase()
  const list = needle
    ? reviews.filter(review => [review.title, review.body, review.dishes, review.authorName].join(' ').toLowerCase().includes(needle))
    : [...reviews]

  if (sort === 'highest')
    return list.sort((a, b) => b.rating - a.rating || b.id - a.id)
  if (sort === 'lowest')
    return list.sort((a, b) => a.rating - b.rating || b.id - a.id)
  if (sort === 'helpful')
    return list.sort((a, b) => (b.helpfulCount ?? 0) - (a.helpfulCount ?? 0) || b.id - a.id)
  return list
}
