/**
 * When an order will be in the buyer's hands, as a window.
 *
 * A single minute count reads as a promise, and a kitchen and a road keep
 * neither to the minute. A window says the same thing honestly: this early if
 * everything goes well, this late if it does not. The same window is shown on
 * the tracking page, on the home page's order card and in the Live Activity,
 * so it is worked out here once.
 */

export interface ArrivalWindow {
  /** ISO instants. */
  earliest: string
  latest: string
}

export interface ArrivalInput {
  /** 'DELIVERY' | 'PICKUP' | 'DINE_IN', as the order stores it. */
  orderType: string
  placedAt: unknown
  /** The first estimate, in minutes from placement. */
  estimatedMinutes: number
  /** The buyer's chosen time, when there is one. */
  scheduledFor: string | null
  /** The courier's live estimate for the drop-off, once a courier is riding. */
  etaAt: unknown
  now?: Date
}

const MINUTE = 60_000

/**
 * The ride, in minutes, before a courier's own estimate replaces it.
 *
 * A priority courier carries one order and goes straight there. A standard
 * one may collect a second on the way.
 */
export const RIDE_MINUTES = { standard: 12, priority: 8 } as const

/** The first estimate for an order: the kitchen, then the ride if somebody carries it. */
export function firstEstimateMinutes(prepMinutes: number, fulfilment: string, speed: 'standard' | 'priority' = 'standard'): number {
  return prepMinutes + (fulfilment === 'delivery' ? RIDE_MINUTES[speed] : 0)
}

/** How far either side of a point estimate the window opens, by how much is still unknown. */
const LIVE_SPREAD = { before: 3 * MINUTE, after: 7 * MINUTE }
const SCHEDULED_SPREAD = 30 * MINUTE

export function orderInstant(value: unknown): number | null {
  if (value == null || value === '')
    return null
  const text = String(value)
  // SQLite's CURRENT_TIMESTAMP is UTC without saying so.
  const parsed = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? parsed : null
}

export function arrivalWindow(input: ArrivalInput): ArrivalWindow | null {
  if (input.orderType === 'DINE_IN')
    return null

  const now = (input.now ?? new Date()).valueOf()
  const window = (earliest: number, latest: number): ArrivalWindow => {
    // A window that has passed helps nobody. Slide it so it never ends before
    // now, keeping its width: late is still a range, not a single apology.
    const shift = Math.max(0, now - latest + MINUTE)
    return { earliest: new Date(earliest + shift).toISOString(), latest: new Date(latest + shift).toISOString() }
  }

  const eta = orderInstant(input.etaAt)
  if (eta !== null)
    return window(eta - LIVE_SPREAD.before, eta + LIVE_SPREAD.after)

  const scheduled = orderInstant(input.scheduledFor)
  if (scheduled !== null)
    return window(scheduled, scheduled + SCHEDULED_SPREAD)

  const placed = orderInstant(input.placedAt)
  if (placed === null || !(input.estimatedMinutes > 0))
    return null

  const expected = placed + input.estimatedMinutes * MINUTE
  // The further out the estimate, the less it knows: a quarter of it, between
  // ten minutes and half an hour.
  const spread = Math.min(30 * MINUTE, Math.max(10 * MINUTE, Math.round(input.estimatedMinutes / 4) * MINUTE))
  return window(expected, expected + spread)
}
