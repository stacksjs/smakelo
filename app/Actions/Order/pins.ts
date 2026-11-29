import { distanceInMeters } from '../Business/geo'

/**
 * The pins a buyer places for the courier.
 *
 * An address is verified against a public register, and the fee, the delivery
 * range and the route are all worked out from that verified point. But the
 * register's point is the middle of a parcel, and the door may be round the
 * back. So the buyer can say where exactly to leave it, where the entrance
 * is, and where to park.
 *
 * A pin guides the last few metres and decides nothing. It is accepted only
 * near the verified address, so a pin cannot turn an order for one street into
 * a delivery to another at the first street's price.
 */

export interface Point {
  latitude: number
  longitude: number
}

export interface DeliveryPins {
  dropoff: Point | null
  entrance: Point | null
  parking: Point | null
}

/** How far from the verified address a pin may be. Enough for a large building, a courtyard or a car park. */
export const PIN_RANGE_METERS = 250

function point(value: any, anchor: Point): Point | null {
  const latitude = Number(value?.latitude)
  const longitude = Number(value?.longitude)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180)
    return null

  // Six decimals is about ten centimetres, which is more than a thumb on a map knows.
  const placed = { latitude: Number(latitude.toFixed(6)), longitude: Number(longitude.toFixed(6)) }
  return distanceInMeters(anchor, placed) <= PIN_RANGE_METERS ? placed : null
}

/** The pins from a request, each kept only if it is a real point near the verified address. */
export function readPins(body: any, anchor: Point | null): DeliveryPins {
  if (!anchor)
    return { dropoff: null, entrance: null, parking: null }

  return {
    dropoff: point(body?.dropoff, anchor),
    entrance: point(body?.entrance, anchor),
    parking: point(body?.parking, anchor),
  }
}

/** The entrance and parking pins as the order stores them. */
export function storedPins(pins: DeliveryPins): string {
  return JSON.stringify({
    ...(pins.entrance ? { entrance: [pins.entrance.latitude, pins.entrance.longitude] } : {}),
    ...(pins.parking ? { parking: [pins.parking.latitude, pins.parking.longitude] } : {}),
  })
}

/** Read them back, tolerating whatever an older row holds. */
export function parseStoredPins(value: unknown): { entrance: Point | null, parking: Point | null } {
  let stored: any = {}
  try {
    stored = JSON.parse(String(value || '{}'))
  }
  catch {}

  const read = (pair: unknown): Point | null => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite)
    ? { latitude: Number(pair[0]), longitude: Number(pair[1]) }
    : null

  return { entrance: read(stored?.entrance), parking: read(stored?.parking) }
}
