import { divIcon, Marker, Polyline, TsMap, vectorTileLayer } from 'ts-maps'
import { basemap } from '../functions/map'

export interface CrawlStop {
  number: number
  slug: string
  name: string
  path: string
  meta: string
  dish: string
  latitude: number
  longitude: number
}

export function mountListCrawlMap(element: HTMLElement, stops: CrawlStop[]): TsMap | null {
  const valid = stops.filter(stop => Number.isFinite(stop.latitude) && Number.isFinite(stop.longitude))
  if (!valid.length)
    return null

  const avgLat = valid.reduce((sum, s) => sum + s.latitude, 0) / valid.length
  const avgLng = valid.reduce((sum, s) => sum + s.longitude, 0) / valid.length

  const map = new TsMap(element, {
    center: [avgLat, avgLng],
    zoom: 13,
    maxZoom: 18,
    zoomControl: true,
    attributionControl: false,
    fadeAnimation: false,
  })
  basemap(vectorTileLayer, map, element)

  const points: Array<[number, number]> = []
  for (const stop of valid) {
    points.push([stop.latitude, stop.longitude])

    const popup = document.createElement('div')
    popup.style.fontFamily = 'var(--font-sans)'
    const link = document.createElement('a')
    link.href = stop.path
    link.textContent = `${stop.number}. ${stop.name}`
    link.style.fontWeight = '600'
    link.style.color = 'var(--ink)'
    link.style.textDecoration = 'underline'
    popup.append(link)

    if (stop.meta) {
      const meta = document.createElement('p')
      meta.textContent = stop.meta
      meta.style.margin = '4px 0 0'
      meta.style.fontSize = '12px'
      meta.style.color = 'var(--ink-soft)'
      popup.append(meta)
    }

    if (stop.dish) {
      const dish = document.createElement('p')
      dish.textContent = stop.dish
      dish.style.margin = '4px 0 0'
      dish.style.fontSize = '12px'
      dish.style.fontWeight = '600'
      dish.style.color = 'var(--action)'
      popup.append(dish)
    }

    new Marker([stop.latitude, stop.longitude], {
      title: `${stop.number}. ${stop.name}`,
      icon: divIcon({
        className: 'discover-group-marker',
        html: String(stop.number),
        iconSize: [34, 34],
        iconAnchor: [17, 17],
      }),
    })
      .bindPopup(popup, { minWidth: 170, maxWidth: 240, offset: [0, -16] })
      .addTo(map)
  }

  if (points.length > 1) {
    new Polyline(points, {
      color: '#fa5f2c',
      weight: 3,
      opacity: 0.82,
      dashArray: '6 8',
    }).addTo(map)
    const lats = points.map(p => p[0])
    const lngs = points.map(p => p[1])
    map.fitBounds(
      [[Math.min(...lats), Math.min(...lngs)], [Math.max(...lats), Math.max(...lngs)]],
      { padding: [36, 36], maxZoom: 15 },
    )
  }

  return map
}

export function crawlRouteDistanceKm(stops: Array<{ latitude: number, longitude: number }>): number {
  const valid = stops.filter(s => Number.isFinite(s.latitude) && Number.isFinite(s.longitude))
  if (valid.length < 2)
    return 0
  const toRad = (deg: number) => (deg * Math.PI) / 180
  let total = 0
  for (let i = 1; i < valid.length; i++) {
    const a = valid[i - 1]!
    const b = valid[i]!
    const dLat = toRad(b.latitude - a.latitude)
    const dLng = toRad(b.longitude - a.longitude)
    const sinLat = Math.sin(dLat / 2)
    const sinLng = Math.sin(dLng / 2)
    const h = sinLat * sinLat + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * sinLng * sinLng
    total += 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))
  }
  return Math.round(total * 10) / 10
}

export function mountListCrawlMapById(containerId: string): () => void {
  const container = globalThis.document?.getElementById(containerId)
  if (!container)
    return () => {}
  const raw = container.dataset.stops
  if (!raw)
    return () => {}
  try {
    const stops = JSON.parse(raw) as CrawlStop[]
    const map = mountListCrawlMap(container, stops)
    return () => { map?.remove() }
  }
  catch {
    return () => {}
  }
}

export async function copyCurrentPageUrl(): Promise<boolean> {
  const href = globalThis.location?.href
  if (!href)
    return false
  try {
    await globalThis.navigator?.clipboard?.writeText(href)
    return true
  }
  catch {
    return false
  }
}

export function readDomJsonPayload<T>(elementId: string, fallback: T): T {
  try {
    const el = globalThis.document?.getElementById(elementId)
    if (!el?.dataset.payload)
      return fallback
    return JSON.parse(el.dataset.payload) as T
  }
  catch {
    return fallback
  }
}
