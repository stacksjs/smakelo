import type { BusinessResult } from '../../app/Actions/Business/search'
import { formatDistance } from '../../app/Actions/Business/geo'
import { waitLabel } from '../../app/Actions/Business/hours'
import { deliveryFee } from '../../app/Actions/Order/pricing'

type Translate = (key: string, fallback: string) => string

function openingHours(business: BusinessResult, translate: Translate): string {
  if (business.openState === 'unknown')
    return translate('business.hours_unknown', 'Hours not recorded')

  if (business.openState === 'closed') {
    if (typeof business.opensInMinutes === 'number' && business.opensInMinutes < 180)
      return translate('discover.opens_in', 'Opens in {duration}').replace('{duration}', waitLabel(business.opensInMinutes))

    return translate('business.closed', 'Closed')
  }

  if (typeof business.closesInMinutes === 'number' && business.closesInMinutes < 60)
    return translate('discover.closing_in', 'Closing in {minutes} min').replace('{minutes}', String(business.closesInMinutes))

  return translate('place.open_now', 'Open now')
}

function deliveryEstimate(business: BusinessResult): string {
  if (!business.isPartner || business.ordersPaused || !business.offersDelivery || business.distanceMeters === null)
    return ''

  const prep = Number(business.prepTimeMinutes)
  if (!Number.isFinite(prep) || prep <= 0)
    return ''

  const ride = Math.round((Math.max(0, business.distanceMeters) / 22_000) * 60)
  const low = Math.max(10, Math.round((prep + ride) / 5) * 5)

  return `${low}-${low + 15} min`
}

export function discoveryListing(business: BusinessResult, currency: string, locale: string, translate: Translate) {
  const eta = deliveryEstimate(business)

  return {
    slug: business.slug,
    name: business.name,
    type: business.type,
    cuisine: business.cuisine,
    price: currency.repeat(Math.max(1, Math.min(4, Number(business.priceTier) || 2))),
    rating: business.ratingAverage,
    ratingCount: business.ratingCount,
    localsRecommended: Boolean(business.localsRecommended),
    activeSurplusCount: Number(business.activeSurplusCount ?? 0),
    distance: business.distanceMeters === null ? '' : formatDistance(business.distanceMeters, locale),
    distanceMeters: business.distanceMeters,
    openLabel: openingHours(business, translate),
    openState: business.openState,
    acceptsOrders: business.isPartner && !business.ordersPaused,
    ordersPaused: business.isPartner && business.ordersPaused,
    offersDelivery: business.offersDelivery,
    offersPickup: business.offersPickup,
    offersDineIn: business.offersDineIn,
    eta,
    deliveryFee: eta ? currency + (deliveryFee(business.distanceMeters ?? 0) / 100).toFixed(2) : '',
    haystack: `${business.name} ${business.cuisine} ${business.city} ${business.description}`.toLowerCase(),
    lat: business.latitude,
    lng: business.longitude,
    photoId: business.photoId,
    hue: business.hue,
    hueEnd: business.hueEnd,
    icon: business.icon,
  }
}
