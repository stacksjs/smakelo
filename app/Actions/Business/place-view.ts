import type { BusinessDiningProfile } from '../Dine/reservations'
import { diningProfileFor } from '../Dine/reservations'
import { popularDishIds, placeFacts as sharedPlaceFacts } from '../../../resources/functions/place-details'
import { translateFor } from '../Locale/translate'
import { businessPhone, businessWebsite } from './contact'
import { formatMinuteOfDay, MINUTES_PER_DAY, waitLabel } from './hours'
import { visualFor } from './identity'
import { hidesAddress, publicAddress, publicCoordinates, publicLocation } from './privacy'

/**
 * Everything a place page renders, computed once.
 *
 * The template does no arithmetic and calls no functions: it reads strings and
 * arrays off this object. That is not a style preference. The generated place
 * pages each include one shared partial, and a partial inherits the including
 * page's scope, so anything the markup needs must exist as a plain name in that
 * scope. Precomputing here keeps 35 generated pages down to four lines each.
 *
 * The locale is passed in rather than read from a global. The views server
 * resolves it per request and puts it in the template scope, so the generated
 * page hands it down here; a module-level `getLocale()` would answer with
 * whatever the last request happened to set, which is the classic way a server
 * renders one visitor's page in another visitor's language.
 */

/**
 * Weekday names, in the language being served.
 *
 * From `Intl` rather than from the locale files. Seven weekday names per
 * language is exactly the sort of thing every platform already knows, and
 * translating them by hand invites the language where somebody stopped after
 * five. Indexed from Sunday to match the rest of the app, which stores day 0
 * as Sunday.
 */
const weekdayNamesByLocale = new Map<string, string[]>()

function dayNames(locale: string): string[] {
  const cached = weekdayNamesByLocale.get(locale)
  if (cached)
    return cached

  // UTC, explicitly. Without it the formatter uses the server's zone, and a
  // box in Los Angeles reads a UTC midnight as the evening before - so every
  // row in the opening-hours table was labelled with the wrong day.
  const formatter = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' })

  // 2024-01-07 was a Sunday, so this walks Sunday through Saturday.
  const names = Array.from({ length: 7 }, (_, day) => formatter.format(new Date(Date.UTC(2024, 0, 7 + day))))
  weekdayNamesByLocale.set(locale, names)
  return names
}

export interface PlaceViewModel {
  found: boolean
  pageTitle: string
  pageDescription: string
  canonicalPath: string
  name: string
  slug: string
  type: string
  /**
   * The type as the badge shows it: the column value with its underscores
   * opened out. See `typeLabel`.
   */
  typeLabel: string
  /** The photograph and the colour behind it; see Business/identity.ts. */
  photoId: string
  /** Smallest variant, for `src`. */
  photo: string
  /** Every variant, for `srcset`. */
  photoSrcset: string
  /** SplatHash, base64 - decoded in the browser to fill the frame. */
  photoBlur: string
  photoWidth: number
  photoHeight: number
  hue: number
  hueEnd: number
  icon: string
  /** The full class, so the template never builds one: Crosswind generates an
   * icon's CSS from literals it can find in source, and a class assembled in
   * the template is applied but never generated. */
  iconClass: string
  monogram: string
  /** How much of the five stars to fill, so the template does no arithmetic. */
  ratingPercent: number
  description: string
  cuisine: string
  phone: string
  phoneLink: string
  website: string
  address: string
  city: string
  /** Address and city, joined by what is actually there. */
  location: string
  /**
   * Whether the street line is being held back because this is somebody's
   * home. See `hidesAddress` in ./privacy.
   */
  addressWithheld: boolean
  priceLabel: string
  priceTier: number
  diningProfile: BusinessDiningProfile
  offersDelivery: boolean
  offersPickup: boolean
  offersDineIn: boolean
  ratingAverage: number
  ratingCount: number
  /** "12 reviews", in the language being served. */
  ratingLabel: string
  /*
   * Three sentences that name the business.
   *
   * Built here rather than by a helper the markup calls, because a `{{ }}`
   * holding a function call is compiled as a client binding - and `vm` is a
   * server value that does not exist in the browser, so the call returned
   * nothing and the paragraph rendered empty. A plain property does resolve
   * server-side, which is what these are.
   */
  notPartnerBody: string
  claimBody: string
  reviewsClosed: string
  hasRating: boolean
  localFiveStarCount: number
  localsRecommended: boolean
  story: {
    ownerName: string
    headline: string
    body: string
    teamPhotoUrl: string
    favoriteDish: string
  } | null
  isPartner: boolean
  ordersPaused: boolean
  acceptsWaitlist: boolean
  effectivePrepMinutes: number
  loyaltyLabel: string
  loyaltyTargetStamps: number
  loyaltyRewardCents: number
  loyaltyRewardPercent: number
  rescueBagsEnabled: boolean
  groupOrderingEnabled: boolean
  currency: string
  photos: Array<{ url: string, caption: string, alt: string }>
  topDishes: Array<{
    productId: number
    name: string
    orderCount: number
    approvalPercent: number | null
    approvalLabel: string
    orderCountLabel: string
  }>
  statusLabel: string
  prepTimeMinutes: number
  fulfilment: string[]
  /** What people order here, with what it costs: the most ordered first, then the menu's favourites. */
  popularItems: Array<{ id: number, name: string, price: string }>
  /** Plain facts about the place, each a yes or a no, from what is actually stored. */
  facts: Array<{ label: string, yes: boolean }>
  week: Array<{ name: string, text: string }>
  menu: Array<{
    section: string
    items: Array<{
      id: number
      name: string
      description: string
      price: string
      /** In cents, for the basket - the string above is for reading. */
      priceCents: number
      timed: boolean
      availableAtMenuTime: boolean
      photo: string
      photoSrcset: string
      photoBlur: string
      dietaryTags: string[]
      approvalPercent: number | null
      approvalLabel: string
    orderCountLabel: string
    }>
  }>
  reviews: Array<{
    title: string
    body: string
    rating: number
    dishes: string
    ownerResponse: string
    helpful: number
  }>
  mapPoint: string
}

export function placeViewModel(found: any, locale = 'en'): PlaceViewModel {
  const vm = baseViewModel(found, locale)
  return { ...vm, popularItems: popularItems(vm), facts: placeFacts(found, vm, locale) }
}

function baseViewModel(found: any, locale: string): Omit<PlaceViewModel, 'popularItems' | 'facts'> {
  const business = found?.business ?? {}
  const hours = found?.hours ?? []
  const status = found?.status ?? { state: 'unknown' }
  const currency = String(found?.currency ?? 'usd')
  const name = String(business.name ?? say('place.not_found', locale))

  const uploadedPhotos = Array.isArray(found?.photos)
    ? found.photos.map((p: any) => ({
        url: String(p.url ?? ''),
        caption: String(p.caption ?? ''),
        alt: String(p.alt ?? name),
      })).filter((p: { url: string }) => p.url.length > 0)
    : []
  const baseVisual = withIconClass(visualFor({ name: business.name, slug: business.slug, type: business.type, cuisine: business.cuisine }))
  const heroVisual = uploadedPhotos[0]
    ? { ...baseVisual, photo: uploadedPhotos[0].url, photoSrcset: '' }
    : baseVisual

  return {
    found: Boolean(found),
    pageTitle: found ? `${name} - Tipami` : `${say('place.not_found', locale)} - Tipami`,
    pageDescription: found
      ? String(business.description || `${name} in ${business.city}`)
      : say('place.not_found_body', locale),
    canonicalPath: `/places/${String(business.slug ?? '')}`,
    name,
    slug: String(business.slug ?? ''),
    ...heroVisual,
    ratingPercent: Math.round((Number(business.rating_average ?? 0) / 5) * 100),
    type: String(business.type ?? ''),
    typeLabel: typeLabel(business.type, locale),
    description: String(business.description ?? ''),
    cuisine: String(business.cuisine ?? ''),
    phone: String(business.phone ?? ''),
    phoneLink: hidesAddress(business.type) ? '' : businessPhone(business.phone),
    website: hidesAddress(business.type) ? '' : businessWebsite(business.website),
    address: publicAddress(business.address, business.type),
    city: String(business.city ?? ''),
    location: publicLocation(business.address, business.city, business.type),
    /* Whether the door number is being withheld, so the page can say why. */
    addressWithheld: hidesAddress(business.type),
    priceLabel: symbolFor(currency).repeat(Math.max(1, Math.min(4, Number(business.price_tier) || 2))),
    priceTier: Math.max(1, Math.min(4, Number(business.price_tier) || 2)),
    diningProfile: found?.diningProfile ?? diningProfileFor(business, currency),
    offersDelivery: Number(business.offers_delivery ?? 0) === 1,
    offersPickup: Number(business.offers_pickup ?? 0) === 1,
    offersDineIn: Number(business.offers_dine_in ?? 0) === 1,
    ratingAverage: Number(business.rating_average ?? 0),
    ratingCount: Number(business.rating_count ?? 0),
    ratingLabel: say('business.rating_count', locale, { count: Number(business.rating_count ?? 0) }),
    notPartnerBody: say('place.not_partner_body', locale, { name }),
    claimBody: say('place.claim_body', locale, { name }),
    reviewsClosed: say('place.reviews_closed', locale, { name }),
    hasRating: Number(business.rating_count ?? 0) > 0,
    localFiveStarCount: Number(found?.localFiveStarCount ?? 0),
    localsRecommended: found?.localsRecommended === true,
    story: found?.story
      ? {
          ownerName: String(found.story.ownerName ?? ''),
          headline: String(found.story.headline ?? ''),
          body: String(found.story.body ?? ''),
          teamPhotoUrl: String(found.story.teamPhotoUrl ?? ''),
          favoriteDish: String(found.story.favoriteDish ?? ''),
        }
      : null,
    isPartner: Number(business.is_partner) === 1,
    ordersPaused: Number(business.is_partner) === 1 && found?.ordersPaused === true,
    acceptsWaitlist: found?.acceptsWaitlist === true || Number(business.accepts_waitlist ?? 0) === 1,
    effectivePrepMinutes: Number(found?.effectivePrepMinutes ?? business.prep_time_minutes ?? 20),
    loyaltyTargetStamps: Number(found?.loyaltyProgram?.targetStamps ?? 0),
    loyaltyRewardCents: Number(found?.loyaltyProgram?.rewardCents ?? 0),
    loyaltyRewardPercent: Number(found?.loyaltyProgram?.rewardPercent ?? 0),
    rescueBagsEnabled: found?.features?.rescueBagsEnabled !== false,
    groupOrderingEnabled: found?.features?.groupOrderingEnabled !== false,
    currency,
    loyaltyLabel: found?.loyaltyProgram
      ? say('storefront_refresh.loyalty', locale, {
          count: Number(found.loyaltyProgram.targetStamps),
          reward: Number(found.loyaltyProgram.rewardPercent ?? 0) > 0
            ? `${Number(found.loyaltyProgram.rewardPercent)}%`
            : new Intl.NumberFormat(locale, { style: 'currency', currency }).format(found.loyaltyProgram.rewardCents / 100),
        })
      : '',
    photos: uploadedPhotos,
    topDishes: Array.isArray(found?.topDishes)
      ? found.topDishes.map((d: any) => ({
          productId: Number(d.productId ?? 0),
          name: String(d.name ?? ''),
          orderCount: Number(d.orderCount ?? 0),
          approvalPercent: d.approvalPercent == null ? null : Number(d.approvalPercent),
          approvalLabel: d.approvalPercent == null ? '' : say('storefront_refresh.dish_liked', locale, { count: Number(d.approvalPercent) }),
          orderCountLabel: say('storefront_refresh.dish_ordered', locale, { count: Number(d.orderCount ?? 0) }),
        }))
      : [],
    statusLabel: statusLabel(status, locale),
    prepTimeMinutes: Number(business.prep_time_minutes ?? 0),
    fulfilment: fulfilment(business, locale),
    week: weekTable(hours, locale),
    menu: (found?.menu ?? []).map((section: any) => ({
      section: String(section.section),
      items: section.items.map((item: any) => ({
        id: Number(item.id ?? 0),
        name: String(item.name),
        description: String(item.description ?? ''),
        price: money(item.price, currency),
        priceCents: Number(item.price ?? 0),
        timed: item.timed === true,
        availableAtMenuTime: item.availableAtMenuTime !== false,
        photo: String(item.photo ?? ''),
        photoSrcset: String(item.photoSrcset ?? ''),
        photoBlur: String(item.photoBlur ?? ''),
        dietaryTags: Array.isArray(item.dietaryTags) ? item.dietaryTags.map(String) : [],
        approvalPercent: item.approvalPercent == null ? null : Number(item.approvalPercent),
        badge: item.badge === 'crowd_favorite' || item.badge === 'most_ordered' ? item.badge : null,
      })),
    })),
    reviews: (found?.reviews ?? []).map((review: any) => ({
      title: String(review.title ?? ''),
      body: String(review.body ?? ''),
      rating: Number(review.rating ?? 0),
      dishes: String(review.dishes ?? ''),
      ownerResponse: String(review.owner_response ?? ''),
      helpful: Number(review.helpful_count ?? 0),
    })),
    // Map and interaction data share the public coordinates and canonical slug.
    mapPoint: (() => {
      const point = publicCoordinates(business.latitude, business.longitude, business.type)

      return JSON.stringify({
        lat: point.latitude,
        lng: point.longitude,
        name,
        slug: String(business.slug ?? ''),
        /* Draw an area rather than a pin; see `publicCoordinates`. */
        approximate: point.approximate,
      })
    })(),
  }
}

/**
 * Up to six dishes with their prices. The ones people order most come first,
 * because "what should I get?" is the question this panel is for; the rest of
 * the places are filled from the menu's own favourites, then the menu's order.
 */
function popularItems(vm: Omit<PlaceViewModel, 'popularItems' | 'facts'>): PlaceViewModel['popularItems'] {
  const items = vm.menu.flatMap(section => section.items)
  const byId = new Map(items.map(item => [item.id, item]))
  const ids = popularDishIds(
    vm.topDishes.map(dish => dish.productId),
    items.map(item => ({ id: item.id, favourite: Boolean((item as { badge?: string | null }).badge) })),
    { fill: true },
  )
  return ids.map(id => byId.get(id)!).map(item => ({ id: item.id, name: item.name, price: item.price }))
}

/**
 * Yes-or-no facts, each read off a column or the menu. Nothing here is
 * guessed: a place that never said whether it takes cards is not listed as
 * taking them, so the panel only carries what Tipami itself knows.
 */
function placeFacts(found: any, vm: Omit<PlaceViewModel, 'popularItems' | 'facts'>, locale: string): PlaceViewModel['facts'] {
  const business = found?.business ?? {}
  const flag = (value: unknown) => Number(value ?? 0) === 1
  return sharedPlaceFacts({
    offersDelivery: flag(business.offers_delivery),
    offersPickup: flag(business.offers_pickup),
    offersDineIn: flag(business.offers_dine_in),
    ordersOnline: vm.isPartner && vm.menu.length > 0,
    acceptsWaitlist: vm.acceptsWaitlist,
    hasLoyalty: Boolean(vm.loyaltyLabel),
    dietaryTags: vm.menu.flatMap(section => section.items.flatMap(item => item.dietaryTags)),
  }).map(fact => ({ label: say(fact.key, locale), yes: fact.yes }))
}

/**
 * A price, in the currency of the market the business belongs to.
 *
 * The symbol used to be a literal dollar sign, which was true of every
 * business on the site until there were businesses in Germany. A euro menu
 * priced in dollars is not a cosmetic slip - it is the page stating the wrong
 * amount of money.
 */
function money(cents: unknown, currency: string): string {
  return symbolFor(currency) + (Number(cents ?? 0) / 100).toFixed(2)
}

function symbolFor(currency: string): string {
  return currency.toLowerCase() === 'eur' ? '€' : '$'
}

/**
 * One string, in the language of this render.
 *
 * Through `Actions/Locale/translate` rather than straight to the framework's
 * `t`, because that module loads the translation files on its first call. Calling
 * `t` directly worked only when something else had already loaded them - which
 * the generated place pages happen to do on the line above this module's
 * import, and nothing else does. A caller who imported this module on its own
 * got a view model full of key names.
 */
function say(key: string, locale: string, values?: Record<string, string | number>): string {
  return translateFor(key, locale, values)
}

/**
 * The type, as the badge above the name shows it.
 *
 * The singular `type.*` strings, not the plural `types.*` the category tiles
 * use. A type with no string falls back to its own name, capitalised.
 */
function typeLabel(type: unknown, locale: string): string {
  const key = String(type ?? '')
  const translated = say(`type.${key}`, locale)

  if (translated !== `type.${key}`)
    return translated

  const plain = key.replace(/_/g, ' ')

  return `${plain.charAt(0).toUpperCase()}${plain.slice(1)}`
}

function statusLabel(status: any, locale: string): string {
  if (status.state === 'unknown')
    return say('business.hours_unknown', locale)

  if (status.state === 'closed') {
    return typeof status.opensInMinutes === 'number' && status.opensInMinutes < 240
      ? say('place.closed_opens_in', locale, { duration: waitLabel(status.opensInMinutes) })
      : say('place.closed_now', locale)
  }

  return typeof status.closesInMinutes === 'number' && status.closesInMinutes < 90
    ? say('place.open_closing_in', locale, { minutes: status.closesInMinutes })
    : say('place.open_now', locale)
}

/** How you can actually get the food, in the order a customer would ask. */
function fulfilment(business: any, locale: string): string[] {
  if (Number(business.is_partner) !== 1)
    return []

  const options: string[] = []

  if (Number(business.offers_delivery) === 1) {
    const minutes = Number(business.prep_time_minutes)
    options.push(Number.isFinite(minutes) && minutes > 0
      ? say('place.fulfilment_delivery', locale, { minutes })
      : say('order.delivery', locale))
  }

  if (Number(business.offers_pickup) === 1)
    options.push(say('place.fulfilment_pickup', locale))

  if (Number(business.offers_dine_in) === 1)
    options.push(say('place.fulfilment_dine_in', locale))

  if (Number(business.offers_shop) === 1)
    options.push(say('place.fulfilment_shop', locale))

  return options
}

/**
 * One row per weekday, Monday first.
 *
 * A day the business is shut still gets a line: a table that silently omits
 * Sunday reads as an oversight rather than as "closed on Sunday".
 */
function weekTable(hours: any[], locale: string): Array<{ name: string, text: string }> {
  const names = dayNames(locale)

  return [1, 2, 3, 4, 5, 6, 0].map((day) => {
    const intervals = hours
      .filter(hour => hour.dayOfWeek === day && !hour.isClosed)
      .sort((a, b) => a.opensAt - b.opensAt)

    const labels = intervals.map((hour) => {
      if (hour.opensAt === 0 && hour.closesAt === MINUTES_PER_DAY)
        return say('place.hours_all_day', locale)

      const key = hour.closesAt >= MINUTES_PER_DAY ? 'place.hours_range_next_day' : 'place.hours_range'
      return say(key, locale, { open: formatMinuteOfDay(hour.opensAt), close: formatMinuteOfDay(hour.closesAt) })
    })

    return { name: names[day] ?? '', text: labels.join(', ') || say('business.closed', locale) }
  })
}

/** Attach the full icon class; see `iconClass` on PlaceView for why. */
function withIconClass<T extends { icon: string }>(visual: T): T & { iconClass: string } {
  return { ...visual, iconClass: `i-hugeicons-${visual.icon}` }
}
