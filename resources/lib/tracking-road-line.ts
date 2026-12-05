import type { LiveRouteLayer, LiveRoutePosition, TsMap } from 'ts-maps'
import { liveRouteLayer } from 'ts-maps'
import { distanceInMeters } from '../../app/Actions/Business/geo'

type Point = [latitude: number, longitude: number]

function distance(from: Point, to: Point): number {
  return distanceInMeters({ latitude: from[0], longitude: from[1] }, { latitude: to[0], longitude: to[1] })
}

const refreshDistance = 65
const retryDelay = 6000

export function trackingRoadLine(map: TsMap, endpoint: string) {
  let routeLayer: LiveRouteLayer | null = null
  let activeLeg: number | null = null
  let requestedAt = 0
  let request: AbortController | null = null
  let origin: Point | null = null
  let latest: Point | null = null

  function removeLine() {
    routeLayer?.remove()
    routeLayer = null
  }

  function clear() {
    request?.abort()
    request = null
    activeLeg = null
    requestedAt = 0
    origin = null
    latest = null
    removeLine()
  }

  async function draw(leg: number, from: Point) {
    const controller = new AbortController()
    request = controller
    requestedAt = Date.now()
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3000)])
      const response = await fetch(endpoint, { cache: 'no-store', signal })
      if (!response.ok) {
        if (request === controller)
          removeLine()
        return
      }

      const { data } = await response.json()
      if (request !== controller)
        return
      if (!data || data.leg !== leg || !latest || distance(latest, from) >= refreshDistance) {
        removeLine()
        return
      }

      origin = from
      const coords = Array.isArray(data.coordinates) ? (data.coordinates as LiveRoutePosition[]) : []
      if (!routeLayer) {
        routeLayer = liveRouteLayer({
          color: '#111215',
          casingColor: '#ffffff',
          weight: 4.5,
        }).addTo(map)
      }
      routeLayer.update([coords], null)
    }
    catch {
      if (request === controller)
        removeLine()
    }
    finally {
      if (request === controller)
        request = null
    }
  }

  function update(leg: number | null, point: Point) {
    if (leg !== activeLeg) {
      clear()
      activeLeg = leg
    }
    if (leg === null)
      return

    latest = point
    if (request || Date.now() - requestedAt < retryDelay || (routeLayer && origin && distance(origin, point) < refreshDistance))
      return

    void draw(leg, point)
  }

  return { update, clear }
}
