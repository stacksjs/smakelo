/**
 * When an order will be in the buyer's hands, as a window.
 *
 * Delegated to `@stacksjs/commerce/arrival`.
 */

export type { ArrivalInput, ArrivalWindow } from '@stacksjs/commerce/arrival'
export {
  arrivalWindow,
  firstEstimateMinutes,
  parseOrderInstant as orderInstant,
  DEFAULT_RIDE_MINUTES as RIDE_MINUTES,
} from '@stacksjs/commerce/arrival'
