import type { DeliveryPinPoint, DeliveryPins } from '@stacksjs/commerce/delivery-pins'
import {
  encodeStoredPins,
  parseStoredPins,
  PIN_RANGE_METERS,
  readDeliveryPins,
} from '@stacksjs/commerce/delivery-pins'

/**
 * The pins a buyer places for the courier.
 *
 * Delegated to `@stacksjs/commerce/delivery-pins`.
 */

export type { DeliveryPins, DeliveryPinPoint as Point }
export {
  parseStoredPins,
  PIN_RANGE_METERS,
  encodeStoredPins as storedPins,
}

/** The pins from a request, each kept only if it is a real point near the verified address. */
export function readPins(body: unknown, anchor: DeliveryPinPoint | null): DeliveryPins {
  return readDeliveryPins(body as Record<string, unknown> | null | undefined, anchor)
}
