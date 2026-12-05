import { calloutIcon, control, divIcon, Marker, pinIcon, TsMap, vectorTileLayer } from 'ts-maps'
import { basemap } from '../functions/map'
import { trackingRoadLine } from './tracking-road-line'

interface MapPosition {
  latitude: number | null
  longitude: number | null
}

interface CourierSnapshot extends MapPosition {
  assignment: number
  heading: number | null
  lastPingAt: string | null
  name: string
  positionValidForMs: number
}

type Point = [number, number]

function coordinates(position: MapPosition | null): Point | null {
  const latitude = position?.latitude
  const longitude = position?.longitude
  if (latitude == null || longitude == null || !Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180)
    return null

  return [latitude, longitude]
}

function difference(from: number, to: number): number {
  return ((to - from + 540) % 360) - 180
}

function popup(label: string): HTMLElement {
  const text = document.createElement('span')
  text.textContent = label
  return text
}

const SHOP_GLYPH = '<i class="h-4 w-4 i-hugeicons-restaurant-01" style="color: var(--accent)"></i>'

export function setupTrackingMap(
  element: HTMLElement,
  business: MapPosition & { name: string },
  destination: MapPosition | null,
  destinationLabel: string,
  roadEndpoint: string,
  onCourierVisible: (visible: boolean) => void,
  options?: {
    initialStatus?: string | null
    recenterLabel?: string
  },
) {
  const shop = coordinates(business)
  if (!shop)
    return null

  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const map = new TsMap(element, {
    center: shop,
    zoom: 16,
    maxZoom: 19,
    zoomControl: false,
    attributionControl: false,
    zoomAnimation: !reducedMotion.matches,
    inertia: !reducedMotion.matches,
  })
  basemap(vectorTileLayer, map, element)
  const road = trackingRoadLine(map, roadEndpoint)

  let businessStatus = options?.initialStatus ?? ''
  const buildShopIcon = (subtitle: string) => calloutIcon({
    title: business.name,
    subtitle: subtitle || undefined,
    iconHtml: subtitle ? SHOP_GLYPH : undefined,
    placement: subtitle ? 'top-left' : 'top-right',
    showPin: true,
    pinVariant: 'dot',
    className: 'tracking-map-callout',
  })

  const shopMarker = new Marker(shop, {
    title: business.name,
    zIndexOffset: 200,
    icon: buildShopIcon(businessStatus),
  }).addTo(map)

  const dropoff = coordinates(destination)
  let door: Marker | null = null
  let doorNote = ''
  if (dropoff) {
    door = new Marker(dropoff, {
      title: destinationLabel,
      icon: pinIcon({ variant: 'dot' }),
    }).addTo(map).bindPopup(popup(destinationLabel))
    map.fitBounds([shop, dropoff], { padding: [52, 52], maxZoom: 16, animate: false })
  }

  let cameraMoved = false
  let marker: Marker | null = null
  let fix: { assignment: number, recorded: number } | null = null
  let renderedHeading: number | null = null
  let expiry: ReturnType<typeof setTimeout> | undefined
  let animation = 0

  const shopPoint: Point = shop

  function recenterView(): void {
    const pts: Point[] = [shopPoint]
    if (dropoff)
      pts.push(dropoff)
    if (marker) {
      const pos = marker.getLatLng()
      pts.push([pos.lat, pos.lng])
    }
    if (pts.length > 1)
      map.fitBounds(pts, { padding: [52, 52], maxZoom: 16, animate: !reducedMotion.matches })
    else
      map.setView(shopPoint, 16, { animate: !reducedMotion.matches })
    cameraMoved = false
  }

  control.recenter({
    position: 'bottomright',
    shape: 'circle',
    title: options?.recenterLabel ?? 'Recenter map',
    onClick: recenterView,
  }).addTo(map)

  map.on('dragstart zoomstart', () => { cameraMoved = true })

  function draw(current: Marker, point: Point, heading: number | null): void {
    current.setLatLng(point)
    renderedHeading = heading
    const icon = current.getElement()
    icon?.classList.toggle('has-courier-heading', heading !== null)
    if (heading !== null)
      icon?.style.setProperty('--courier-heading', `${heading}deg`)
  }

  function stopAnimation(): void {
    cancelAnimationFrame(animation)
    animation = 0
  }

  function hide(): void {
    clearTimeout(expiry)
    stopAnimation()
    road.clear()
    if (marker) {
      marker.remove()
      marker = null
      onCourierVisible(false)
    }
  }

  function setCourier(courier: CourierSnapshot | null, roadLeg: number | null): void {
    const point = coordinates(courier)
    const recorded = Date.parse(courier?.lastPingAt ?? '')
    if (!courier || !point || !Number.isFinite(recorded) || !(courier.positionValidForMs > 0)) {
      hide()
      return
    }

    const previous = fix
    if (previous?.assignment !== courier.assignment)
      hide()
    if (previous?.assignment === courier.assignment && recorded < previous.recorded)
      return
    road.update(roadLeg, point)
    if (previous?.assignment === courier.assignment && recorded === previous.recorded)
      return

    const direction = courier.heading
    const heading = direction !== null && Number.isFinite(direction) && direction >= 0 && direction < 360 ? direction : null
    fix = { assignment: courier.assignment, recorded }
    clearTimeout(expiry)
    expiry = setTimeout(hide, courier.positionValidForMs)

    if (!marker) {
      marker = new Marker(point, {
        title: courier.name,
        zIndexOffset: 150,
        icon: divIcon({
          className: 'tracking-courier-pin',
          html: '<span class="tracking-courier-glyph i-hugeicons-navigation-03" aria-hidden="true"></span>',
          iconSize: [36, 36],
          iconAnchor: [18, 18],
        }),
      }).addTo(map).bindPopup(popup(courier.name))
      draw(marker, point, heading)
      onCourierVisible(true)
      if (!previous && !cameraMoved)
        map.fitBounds(dropoff ? [shop, dropoff, point] : [shop, point], { padding: [52, 52], maxZoom: 16, animate: false })
      return
    }

    const current = marker
    const from = current.getLatLng()
    const fromHeading = renderedHeading
    stopAnimation()
    if (reducedMotion.matches || (from.lat === point[0] && from.lng === point[1] && fromHeading === heading)) {
      draw(current, point, heading)
      return
    }

    const start = performance.now()
    const duration = Math.min(800, recorded - (previous?.recorded ?? recorded))
    const target = point
    function frame(now: number): void {
      const progress = Math.max(0, Math.min((now - start) / Math.max(duration, 1), 1))
      if (progress >= 1 || reducedMotion.matches) {
        draw(current, target, heading)
        animation = 0
        return
      }

      const step = 1 - (1 - progress) ** 3
      const [latitude, longitude] = target
      draw(current, [from.lat + (latitude - from.lat) * step, from.lng + difference(from.lng, longitude) * step],
        fromHeading === null || heading === null ? heading : fromHeading + difference(fromHeading, heading) * step)
      animation = requestAnimationFrame(frame)
    }

    animation = requestAnimationFrame(frame)
  }

  return {
    setCourier,
    /**
     * Update the marker-anchored status callout on the restaurant pin
     * (e.g. "Order received", "Preparing", "On the way").
     */
    setBusinessStatus(status: string | null): void {
      const next = (status ?? '').trim()
      if (next === businessStatus)
        return
      businessStatus = next
      shopMarker.setIcon(buildShopIcon(next))
    },
    setDestinationNote(note: string | null): void {
      const text = note ?? ''
      if (!door || text === doorNote)
        return
      doorNote = text
      door.unbindTooltip()
      if (text)
        door.bindTooltip(popup(text), { permanent: true, direction: 'top', offset: [0, -14], className: 'tracking-door-note' })
    },
    centerCourier() {
      if (marker)
        map.panTo(marker.getLatLng(), { animate: !reducedMotion.matches })
      else
        recenterView()
      cameraMoved = true
    },
    dispose() {
      hide()
      map.remove()
    },
  }
}
