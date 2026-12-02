import type { OrderProgress, TrackedOrder } from './order-progress'
import type { NativeLiveActivityOptions } from '@stacksjs/stx/native/live-activity'
import { clockLabel } from './order-time'

/**
 * What an order's Live Activity says, worked out from the order alone.
 *
 * Apart from `order-activity.ts`, which talks to the phone, because two
 * things build this state: the page, while the app is open, and the server,
 * when the order changes with the phone locked. Both have to write the same
 * lock screen, so both call this, and nothing in it needs a browser.
 */

/** A staged activity as this app always sends it: the bar, the island's text and the buttons are never left out. */
export interface OrderActivityOptions extends NativeLiveActivityOptions {
  steps: number
  step: number
  stepProgress: number | null
  trailingText: string | null
  actions: Array<{ label: string, deepLink: string }> | null
}

/** What the activity is built from: the tracking snapshot, as far as the lock screen reads it. */
export type ActivityOrder = TrackedOrder & {
  delivery?: { editable?: boolean } | null
  handoff?: { courier?: unknown, deliveredAt?: string | null } | null
  /** Delivered, at a place that takes reviews, and not rated yet. */
  rateable?: boolean
}

/** The last thing an order's activity says, and until when it is left to be read. */
export interface OrderActivityFarewell {
  state: {
    status: string
    detail: string
    steps: number
    step: number
    stepProgress: number
    trailingText: string | null
    rating: { max: number } | null
  }
  /** Epoch milliseconds: when the ended activity leaves the lock screen. */
  dismissAt: number
  /**
   * Whether `dismissAt` counts from a moment the order itself records. When it
   * does not, it counts from `now`, which is only right for whoever watched
   * the order end.
   */
  timed: boolean
}

export const APP_SCHEME = 'tipami'

/** Tipami's tangerine, as the island's tint. */
const TINT = '#fa5f2c'

/** How long after its window an activity may still be read as current. */
const STALE_AFTER_MS = 10 * 60_000

/** A delivered order stays long enough to be seen with the bag in hand, and rated. */
export const DELIVERED_LINGER_MS = 30 * 60_000

/** A cancelled one only has to be noticed. */
export const CLOSED_LINGER_MS = 15 * 60_000

type Say = (key: string, english: string) => string

/**
 * What a link into the tracking page asks it to do on arrival.
 *
 * A widget cannot dial or open a sheet. Its buttons are links into the app,
 * and the page does the rest: `call` dials the courier, `message` opens the
 * thread, `edit` opens the delivery details. `activity` is the card itself,
 * whose link is fixed when the activity starts: the page sends a delivered
 * order on to its rating, which is what "tap to rate" promises.
 */
export type TrackingIntent = 'edit' | 'call' | 'message' | 'activity'

const INTENT_QUERY: Record<TrackingIntent, string> = {
  edit: '&edit=delivery',
  call: '&call=1',
  message: '&message=1',
  activity: '&from=activity',
}

export function trackingLink(code: string, intent?: TrackingIntent): string {
  return `${APP_SCHEME}://track?code=${encodeURIComponent(code)}${intent ? INTENT_QUERY[intent] : ''}`
}

/** The id an order's activity is started under, which is how it is found again. */
export function orderActivityId(code: string): string {
  return `${APP_SCHEME}:order:${code}`
}

/** The activity for an order, or null when it has ended: `orderActivityEnd` has its last word. */
export function orderActivity(order: ActivityOrder, progress: OrderProgress, code: string, say: Say, now = Date.now()): OrderActivityOptions | null {
  if (progress.finished || !order.business || progress.step < 1)
    return null

  let actions = [{ label: say('tracking.activity_view', 'View order'), deepLink: trackingLink(code) }]
  if (progress.arriving && order.handoff?.courier) {
    // Around the corner, the two things worth a button are the courier's.
    actions = [
      { label: say('tracking.activity_call', 'Call'), deepLink: trackingLink(code, 'call') },
      { label: say('tracking.activity_message', 'Message'), deepLink: trackingLink(code, 'message') },
    ]
  }
  else if (order.delivery?.editable) {
    actions.push({ label: say('tracking.activity_instructions', 'Instructions'), deepLink: trackingLink(code, 'edit') })
  }

  const latest = order.arrival ? Date.parse(order.arrival.latest) : Number.NaN
  const trailing = progress.arriving ? say('tracking.activity_now', 'Now') : progress.minutes

  return {
    // One activity per order: starting it again from another page reattaches.
    activityId: orderActivityId(code),
    title: order.business.name.slice(0, 160),
    status: progress.headline,
    // Arriving, the line is "On-time" or "Running late" in its own colour, then "Arriving now".
    detail: progress.arriving ? progress.minutes : progress.arrival,
    detailAccent: progress.arriving
      ? (progress.late ? say('courier_card.running_late', 'Running late') : say('courier_card.on_time', 'On-time')).slice(0, 24)
      : null,
    detailAccentTone: progress.arriving ? (progress.late ? 'warning' : 'positive') : null,
    symbol: order.orderType === 'PICKUP' ? 'bag.fill' : 'bicycle',
    tint: TINT,
    deepLink: trackingLink(code, 'activity'),
    steps: progress.stages.length,
    step: progress.step,
    // The stage it is in is under way, not done: half a segment says so.
    stepProgress: 0.5,
    trailingText: trailing ? trailing.slice(0, 16) : null,
    actions,
    staleAt: Number.isFinite(latest) ? Math.max(latest, now) + STALE_AFTER_MS : now + 60 * 60_000,
    staleStatus: say('tracking.activity_stale', 'Open Tipami for the latest'),
  }
}

/**
 * The last word of an order's activity, or null while the order is live.
 *
 * A delivery says when it arrived and, where the place takes reviews, turns
 * its bar into stars: "Order delivered at 12:27 PM", "Tap to rate Lupes
 * Burritos". A pickup or a table says what the page says. A cancelled order
 * claims no more segments than it reached.
 */
export function orderActivityEnd(order: ActivityOrder, progress: OrderProgress, say: Say, now = Date.now(), locale?: string): OrderActivityFarewell | null {
  if (!progress.finished)
    return null

  const steps = progress.stages.length
  if (progress.cancelled) {
    return {
      state: { status: progress.headline, detail: '', steps, step: Math.max(0, progress.step), stepProgress: 1, trailingText: null, rating: null },
      dismissAt: now + CLOSED_LINGER_MS,
      timed: false,
    }
  }

  const arrived = Date.parse(order.handoff?.deliveredAt ?? '')
  const timed = Number.isFinite(arrived)
  const rateable = Boolean(order.rateable && order.business)
  const status = timed && order.orderType === 'DELIVERY'
    ? say('tracking.activity_delivered_at', 'Order delivered at {time}').replace('{time}', clockLabel(arrived, order.timeZone, locale))
    : progress.headline

  return {
    state: {
      status,
      detail: rateable ? say('tracking.activity_rate', 'Tap to rate {place}').replace('{place}', order.business!.name).slice(0, 96) : '',
      steps,
      step: steps,
      stepProgress: 1,
      trailingText: (progress.stages.at(-1)?.label ?? '').slice(0, 16) || null,
      rating: rateable ? { max: 5 } : null,
    },
    dismissAt: (timed ? arrived : now) + DELIVERED_LINGER_MS,
    timed,
  }
}
