import type { OrderProgress, TrackedOrder } from './order-progress'
import type { NativeLiveActivityController, NativeLiveActivityOptions } from '@stacksjs/stx/native/live-activity'
import { craftRoot, hasNativeMobileHost, whenBridgeReady } from '@stacksjs/mobile'
import { createLiveActivity } from '@stacksjs/stx/native/live-activity'

/**
 * An order on the lock screen and in the Dynamic Island.
 *
 * In the iPhone app, an order that is on its way is a Live Activity: the name
 * of the place, what is happening, when it arrives, and how far along it is,
 * without opening anything. It is the tracking page said in one line, so it is
 * built from the same `orderProgress` the page reads.
 *
 * The app keeps it in step while it is open or was recently. An order whose
 * status changes with the phone locked is marked stale at the end of its
 * arrival window, and says to open Tipami, instead of showing an estimate that
 * stopped being true.
 */

/** What Craft draws as a staged activity, beyond the fields stx already types. */
export interface OrderActivityOptions extends NativeLiveActivityOptions {
  steps: number
  step: number
  stepProgress: number | null
  trailingText: string | null
  actions: Array<{ label: string, deepLink: string }> | null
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
    activityId: `${APP_SCHEME}:order:${code}`,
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

let controller: NativeLiveActivityController | null | undefined

/** The phone's Live Activity service, once per page, or null where there is none. */
async function activityController(): Promise<NativeLiveActivityController | null> {
  if (controller !== undefined)
    return controller
  if (!hasNativeMobileHost() || !await whenBridgeReady())
    return controller = null

  const root = craftRoot()
  const bridge = root?.platform === 'ios' ? root.liveActivity : null
  if (!bridge || !await bridge.isAvailable().catch(() => false))
    return controller = null

  // A failure here must never reach the page: the order is fine either way.
  return controller = createLiveActivity(bridge, () => {})
}

/**
 * Bring the phone's activity in step with an order, or end it.
 *
 * Safe to call from any page on every refresh, and a no-op in a browser.
 */
export async function syncOrderActivity(options: OrderActivityOptions | null): Promise<void> {
  const live = await activityController()
  if (!live)
    return
  await (options ? live.update(options) : live.end())
}

/** End an activity left by an order this page no longer shows as live. */
export async function endOrderActivity(code: string): Promise<void> {
  if (!hasNativeMobileHost() || !await whenBridgeReady())
    return

  const bridge = craftRoot()?.liveActivity
  const activities = await bridge?.list?.().catch(() => []) ?? []
  await Promise.all(activities
    .filter((activity: { activityId: string }) => activity.activityId === `${APP_SCHEME}:order:${code}`)
    .map((activity: { id: string }) => bridge.end(activity.id).catch(() => {})))
}
