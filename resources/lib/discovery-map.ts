import type { ClusterPoint } from 'ts-maps'
import { divIcon, GeoJSONClusterSource, Marker, TsMap, vectorTileLayer } from 'ts-maps'
import { say } from '../functions/i18n'
import { basemap } from '../functions/map'

interface MapListing {
  slug: string
  name: string
  lat: number
  lng: number
  acceptsOrders: boolean
  rating?: number
  ratingCount?: number
  hasPromo?: boolean
  offersPickup?: boolean
}

const mapMaxZoom = 19

export function setupDiscoveryMap<Listing extends MapListing>(
  element: HTMLElement,
  centre: { latitude: number, longitude: number },
  options: {
    locale: string
    placeBase: string
    popupFor: (listing: Listing) => HTMLElement
    onSelectListing?: (slug: string) => void
  },
): { map: TsMap, setListings: (listings: Listing[]) => void, setHighlightedSlug: (slug: string | null) => void } {
  const map = new TsMap(element, {
    center: [centre.latitude, centre.longitude],
    zoom: 12,
    maxZoom: mapMaxZoom,
    zoomControl: false,
    zoomAnimation: !matchMedia('(prefers-reduced-motion: reduce)').matches,
    attributionControl: false,
    fadeAnimation: false,
  })
  basemap(vectorTileLayer, map, element)

  const index = new GeoJSONClusterSource({ radius: 58, extent: 256, maxZoom: mapMaxZoom })
  const formatCount = new Intl.NumberFormat(options.locale)
  const listingsBySlug = new Map<string, Listing>()
  const markers = new Map<string, Marker>()

  function groupPopup(groupId: number, count: number): HTMLElement {
    const content = document.createElement('section')
    content.className = 'discover-group-popup'
    const heading = document.createElement('h3')
    heading.textContent = say('discover.map_group_title', 'Places here')
    const list = document.createElement('ul')

    for (const point of index.getLeaves(groupId, count)) {
      const listing = listingsBySlug.get(String(point.properties.slug))
      if (!listing)
        continue

      const item = document.createElement('li')
      const link = document.createElement('a')
      link.href = options.placeBase + encodeURIComponent(listing.slug)
      link.textContent = listing.name
      item.append(link)
      list.append(item)
    }

    content.append(heading, list)
    return content
  }

  function groupMarker(point: ClusterPoint, groupId: number): Marker {
    const [lng, lat] = point.geometry.coordinates
    const count = Number(point.properties.point_count)
    const formattedCount = formatCount.format(count)
    const nextZoom = index.getClusterExpansionZoom(groupId)
    const popup = nextZoom > mapMaxZoom ? groupPopup(groupId, count) : null
    const title = (popup
      ? say('discover.map_group_browse', 'Browse {count} places here')
      : say('discover.map_group_expand', 'Zoom in on {count} places')).replace('{count}', formattedCount)

    const marker = new Marker([lat, lng], {
      title,
      icon: divIcon({
        className: 'discover-group-marker',
        html: formattedCount,
        iconSize: [44, 44],
        iconAnchor: [22, 22],
      }),
    })

    if (popup)
      marker.bindPopup(popup, { minWidth: 180, maxWidth: 250, offset: [0, -22] })
    else
      marker.on('click', () => map.setView([lat, lng], nextZoom, { animate: false }))

    marker.on('keydown', (event: { originalEvent: KeyboardEvent }) => {
      const key = event.originalEvent
      if (key.key !== 'Enter' && key.key !== ' ')
        return

      key.preventDefault()
      if (popup) {
        marker.openPopup()
        popup.querySelector('a')?.focus({ preventScroll: true })
      }
      else {
        map.setView([lat, lng], nextZoom, { animate: false })
        map.getContainer().focus({ preventScroll: true })
      }
    })
    return marker
  }

  function placeMarker(point: ClusterPoint, listing: Listing): Marker {
    const [lng, lat] = point.geometry.coordinates
    const hasRating = typeof listing.rating === 'number' && listing.rating > 0 && Number(listing.ratingCount ?? 0) > 0
    const promoText = listing.hasPromo ? '$5 off' : (listing.acceptsOrders && listing.offersPickup && Number(listing.rating ?? 0) >= 4.7 ? '5% pickup' : '')
    const useRatingPill = listing.acceptsOrders && hasRating
    const html = useRatingPill
      ? `<span class="inline-flex relative">${promoText ? `<span class="pin-promo-callout">${promoText}</span>` : ''}<span class="pin-rating-pill">${Number(listing.rating).toFixed(1)}</span></span>`
      : `<span class="pin${listing.acceptsOrders ? ' pin-partner' : ''}"></span>`
    const marker = new Marker([lat, lng], {
      title: listing.name,
      icon: divIcon({
        className: 'pin-wrap discover-place-marker',
        html,
        iconSize: useRatingPill ? [44, 28] : [32, 32],
        iconAnchor: useRatingPill ? [22, 14] : [16, 16],
      }),
    }).bindPopup(options.popupFor(listing), { minWidth: 208, maxWidth: 208, offset: [0, -6] })
    if (options.onSelectListing)
      marker.on('click', () => options.onSelectListing?.(listing.slug))
    return marker
  }

  function renderMarkers(): void {
    const bounds = map.getBounds().pad(0.2)
    const points = index.getClusters([bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()], map.getZoom())
    const visible = new Set<string>()

    for (const point of points) {
      const groupId = point.properties.cluster_id
      const slug = String(point.properties.slug)
      const key = typeof groupId === 'number' ? `group:${groupId}` : `place:${slug}`
      visible.add(key)
      if (markers.has(key))
        continue

      const marker = typeof groupId === 'number'
        ? groupMarker(point, groupId)
        : placeMarker(point, listingsBySlug.get(slug)!)
      marker.addTo(map)
      marker.getElement()?.setAttribute('aria-label', marker.options?.title ?? '')
      markers.set(key, marker)
    }

    for (const [key, marker] of markers) {
      if (!visible.has(key)) {
        marker.remove()
        markers.delete(key)
      }
    }
  }

  function setListings(listings: Listing[]): void {
    listingsBySlug.clear()
    const points: ClusterPoint[] = []
    for (const listing of listings) {
      if (!Number.isFinite(listing.lat) || !Number.isFinite(listing.lng))
        continue

      listingsBySlug.set(listing.slug, listing)
      points.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [listing.lng, listing.lat] },
        properties: { slug: listing.slug },
      })
    }

    for (const marker of markers.values())
      marker.remove()
    markers.clear()
    index.load(points)
    renderMarkers()
  }

  let highlightedSlug: string | null = null

  function setHighlightedSlug(slug: string | null): void {
    if (highlightedSlug) {
      const prev = markers.get(`place:${highlightedSlug}`)?.getElement()
      prev?.classList.remove('is-highlighted')
    }
    highlightedSlug = slug
    if (slug) {
      const next = markers.get(`place:${slug}`)?.getElement()
      next?.classList.add('is-highlighted')
    }
  }

  map.on('moveend', renderMarkers)
  return { map, setListings, setHighlightedSlug }
}

export function scrollCardIntoView(slug: string): void {
  const doc = globalThis.document
  if (!doc || !slug)
    return
  const card = doc.querySelector(`[data-discover-slug="${CSS.escape(slug)}"]`) as HTMLElement | null
  card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
}
