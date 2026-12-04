import { divIcon, Marker, TsMap, vectorTileLayer } from 'ts-maps'
import { basemap } from '../functions/map'

/**
 * A small map for one question: where exactly.
 *
 * Used twice at checkout. As a picture of where the order is going, with the
 * pin on it and nothing to press. And as the editor a buyer opens to move the
 * pin: there the pin stays in the middle of the frame and the map moves under
 * it, which is how a thumb finds a doorway. Dragging a small marker with the
 * finger that is covering it is the other way to do it, and the worse one.
 */

export interface PinPoint {
  latitude: number
  longitude: number
}

export interface PinMap {
  /** Where the middle of the map is now. In the editor, that is where the pin points. */
  center: () => PinPoint
  /** Move the map so the pin is at this point. */
  show: (point: PinPoint) => void
  dispose: () => void
}

const PIN = '<span class="pin-shadow"></span><span class="pin-marker"></span>'

export function setupPinMap(element: HTMLElement, point: PinPoint, options: { editable: boolean }): PinMap {
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches
  const map = new TsMap(element, {
    center: [point.latitude, point.longitude],
    zoom: options.editable ? 18 : 17,
    zoomControl: false,
    attributionControl: false,
    fadeAnimation: false,
    zoomAnimation: !reducedMotion,
    inertia: !reducedMotion,
    // The picture is a picture. A map that scrolls with the page it sits in
    // traps the scroll, and nobody meant to move it.
    dragging: options.editable,
    touchZoom: options.editable,
    scrollWheelZoom: options.editable,
    doubleClickZoom: options.editable,
    boxZoom: false,
    keyboard: options.editable,
  })

  basemap(vectorTileLayer, map, element)

  let marker: Marker | null = null
  let fixedPin: HTMLElement | null = null

  if (options.editable) {
    // Drawn over the map, not on it: it marks the middle of the frame.
    fixedPin = document.createElement('span')
    fixedPin.className = 'pin-fixed pin-wrap'
    fixedPin.setAttribute('aria-hidden', 'true')
    fixedPin.innerHTML = PIN
    element.append(fixedPin)
  }
  else {
    marker = new Marker([point.latitude, point.longitude], {
      icon: divIcon({ className: 'pin-wrap', html: PIN, iconSize: [30, 38], iconAnchor: [15, 38] }),
      interactive: false,
      keyboard: false,
    }).addTo(map)
  }

  return {
    center() {
      const middle = map.getCenter()
      return { latitude: middle.lat, longitude: middle.lng }
    },
    show(next) {
      map.setView([next.latitude, next.longitude], map.getZoom(), { animate: false })
      marker?.setLatLng([next.latitude, next.longitude])
    },
    dispose() {
      fixedPin?.remove()
      map.remove()
    },
  }
}
