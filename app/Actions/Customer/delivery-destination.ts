import type { DeliveryAddress } from './address-registry'
import { distanceInMeters } from '../Business/geo'
import { readConfirmedAddress } from './address-confirmation'
import { validAddressPoint } from './address-registry'
import { confirmedSavedAddress } from './addresses'

export async function resolveDeliveryAddress(
  input: { deliveryAddressId?: number, deliveryAddressToken?: string, userId?: number | null, visitorToken?: unknown },
  market: string,
): Promise<DeliveryAddress | null> {
  if (input.deliveryAddressId)
    return await confirmedSavedAddress(input.deliveryAddressId, market, input.visitorToken, input.userId)
  const confirmation = readConfirmedAddress(input.deliveryAddressToken, input)
  return confirmation?.market === market ? confirmation : null
}

export function distanceToDestination(business: Record<string, unknown>, destination: { latitude: number, longitude: number }): number | null {
  const origin = { latitude: business.latitude, longitude: business.longitude }
  return validAddressPoint(origin) ? distanceInMeters(origin, destination) : null
}

export function deliveryAddressLine(address: DeliveryAddress): string {
  return [address.line, address.city, address.postalCode].filter(Boolean).join(', ')
}
