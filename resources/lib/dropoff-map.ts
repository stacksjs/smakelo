import { Marker, pinIcon, TsMap, vectorTileLayer } from 'ts-maps'
import { basemap } from '../functions/map'

/**
 * A small, still map of where an order was left.
 *
 * It sits in the corner of the courier's photograph: the picture shows the
 * doorstep, this shows which doorstep. It answers one question and takes no
 * input, so everything a map usually lets a finger do is turned off; a tile
 * this size that scrolled when brushed would only be in the way.
 */
export function dropoffMap(element: HTMLElement, point: { latitude: number | null, longitude: number | null } | null, label: string): { dispose: () => void } | null {
  const latitude = point?.latitude
  const longitude = point?.longitude
  if (latitude == null || longitude == null || !Number.isFinite(latitude) || !Number.isFinite(longitude))
    return null

  const map = new TsMap(element, {
    center: [latitude, longitude],
    zoom: 16,
    zoomControl: false,
    attributionControl: false,
    dragging: false,
    pinchZoom: false,
    scrollWheelZoom: false,
    doubleClickZoom: false,
    boxZoom: false,
    keyboard: false,
    zoomAnimation: false,
  })
  basemap(vectorTileLayer, map, element)
  new Marker([latitude, longitude], { title: label, icon: pinIcon({ variant: 'pin' }), interactive: false, keyboard: false }).addTo(map)

  return {
    dispose() {
      map.remove()
    },
  }
}
