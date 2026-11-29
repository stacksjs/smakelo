import type { OrderProgress, TrackedOrder } from './order-progress'
import type { NativeLiveActivityOptions } from '@stacksjs/stx/native/live-activity'

/**
 * What an order's Live Activity says, worked out from the order alone.
 *
 * Apart from `order-activity.ts`, which talks to the phone, because two
 * things build this state: the page, while the app is open, and the server,
 * when the order changes with the phone locked. Both have to write the same
 * lock screen, so both call this, and nothing in it needs a browser.
 */

/** What Craft draws as a staged activity, beyond the fields stx already types. */
export interface OrderActivityOptions extends NativeLiveActivityOptions {
  steps: number
  step: number
  stepProgress: number | null
  trailingText: string | null
  actions: Array<{ label: string, deepLink: string }> | null
  /** Ask Apple for a push token, so the server can keep the activity current. */
  remoteUpdates?: boolean
}

export const APP_SCHEME = 'tipami'

/** Tipami's orange, as the island's tint. */
const TINT = '#d1541f'

/** How long after its window an activity may still be read as current. */
const STALE_AFTER_MS = 10 * 60_000

type Say = (key: string, english: string) => string

export function trackingLink(code: string, edit = false): string {
  return `${APP_SCHEME}://track?code=${encodeURIComponent(code)}${edit ? '&edit=delivery' : ''}`
}

/** The id an order's activity is started under, which is how it is found again. */
export function orderActivityId(code: string): string {
  return `${APP_SCHEME}:order:${code}`
}

/** The activity for an order, or null when it has ended and there is nothing left to show. */
export function orderActivity(order: TrackedOrder & { delivery?: { editable?: boolean } | null }, progress: OrderProgress, code: string, say: Say, now = Date.now()): OrderActivityOptions | null {
  if (progress.finished || !order.business || progress.step < 1)
    return null

  const actions = [{ label: say('tracking.activity_view', 'View order'), deepLink: trackingLink(code) }]
  if (order.delivery?.editable)
    actions.push({ label: say('tracking.activity_instructions', 'Instructions'), deepLink: trackingLink(code, true) })

  const latest = order.arrival ? Date.parse(order.arrival.latest) : Number.NaN

  return {
    // One activity per order: starting it again from another page reattaches.
    activityId: orderActivityId(code),
    title: order.business.name.slice(0, 160),
    status: progress.headline,
    detail: progress.arrival,
    symbol: order.orderType === 'PICKUP' ? 'bag.fill' : 'bicycle',
    tint: TINT,
    deepLink: trackingLink(code),
    steps: progress.stages.length,
    step: progress.step,
    // The stage it is in is under way, not done: half a segment says so.
    stepProgress: 0.5,
    trailingText: progress.minutes ? progress.minutes.slice(0, 16) : null,
    actions,
    staleAt: Number.isFinite(latest) ? Math.max(latest, now) + STALE_AFTER_MS : now + 60 * 60_000,
    staleStatus: say('tracking.activity_stale', 'Open Tipami for the latest'),
  }
}
