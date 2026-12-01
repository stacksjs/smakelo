/**
 * Business opening hours, timezone-aware open status, and wait labels.
 *
 * Delegated to `@stacksjs/commerce/hours`.
 */

export type { OpeningInterval, OpenState, OpenStatus } from '@stacksjs/commerce/hours'
export {
  formatMinuteOfDay,
  localTime,
  MINUTES_PER_DAY,
  openMinutesRemaining,
  openStatus,
  overnightClose,
  waitLabel,
} from '@stacksjs/commerce/hours'
