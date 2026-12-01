/**
 * Distance on the ground, for "what is near me".
 *
 * Delegated to `@stacksjs/commerce/geo`.
 */

export type { BoundingBox, Coordinates } from '@stacksjs/commerce/geo'
export {
  boundingBox,
  distanceInMeters,
  formatDistance,
  isWithinRadius as isWithin,
} from '@stacksjs/commerce/geo'
