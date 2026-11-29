import type { OrderActivityOptions } from './order-activity-state'
import type { NativeLiveActivityController } from '@stacksjs/stx/native/live-activity'
import { craftRoot, hasNativeMobileHost, whenBridgeReady } from '@stacksjs/mobile'
import { createLiveActivity } from '@stacksjs/stx/native/live-activity'
import { send } from '../functions/session'
import { orderActivityId } from './order-activity-state'

// The state itself is built in a module with no phone in it, which the server
// shares. Exported from here too, where the pages have always found it.
export { APP_SCHEME, orderActivity, orderActivityId, trackingLink } from './order-activity-state'
export type { OrderActivityOptions } from './order-activity-state'

/**
 * An order on the lock screen and in the Dynamic Island.
 *
 * In the iPhone app, an order that is on its way is a Live Activity: the name
 * of the place, what is happening, when it arrives, and how far along it is,
 * without opening anything. It is the tracking page said in one line, so it is
 * built from the same `orderProgress` the page reads.
 *
 * The app keeps it in step while it is open. For the rest of the time it
 * asks Apple for a push token for the activity and leaves it with the server,
 * which then tells the lock screen itself when the order changes
 * (`app/Actions/Order/activity-push.ts`). An activity nobody could reach is
 * marked stale at the end of its arrival window, and says to open Tipami,
 * instead of showing an estimate that stopped being true.
 */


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
  if (!options) {
    await live.end()
    return
  }

  await live.update({ ...options, remoteUpdates: true } as OrderActivityOptions)
  void registerActivityToken(options.activityId)
}

/** The token each activity last left with the server, so an unchanged one is not sent again. */
const registered = new Map<string, string>()

/**
 * Leave the activity's push token with the server.
 *
 * Read again on every sync, since Apple may replace a token while the
 * activity lives, and posted only when it differs from the last one posted.
 * The tracking code in the activity's id says which order. Nothing here may
 * disturb the page: no token, no network or an older shell all mean the
 * activity simply stays one the app updates while it is open.
 */
async function registerActivityToken(activityId: string): Promise<void> {
  try {
    const bridge = craftRoot()?.liveActivity
    if (typeof bridge?.pushToken !== 'function')
      return

    const activities: Array<{ id: string, activityId: string }> = await bridge.list()
    const activity = activities.find(entry => entry.activityId === activityId)
    const token = activity ? await bridge.pushToken(activity.id) : null
    if (typeof token !== 'string' || !token || registered.get(activityId) === token)
      return

    const code = activityId.slice(orderActivityId('').length)
    const response = await send(`/api/orders/track/${encodeURIComponent(code)}/activity`, {
      pushToken: token,
      locale: globalThis.document?.documentElement?.lang || 'en',
    })
    if (response.ok)
      registered.set(activityId, token)
  }
  catch {
    // The order is fine either way.
  }
}

/** End an activity left by an order this page no longer shows as live. */
export async function endOrderActivity(code: string): Promise<void> {
  if (!hasNativeMobileHost() || !await whenBridgeReady())
    return

  const bridge = craftRoot()?.liveActivity
  const activities = await bridge?.list?.().catch(() => []) ?? []
  await Promise.all(activities
    .filter((activity: { activityId: string }) => activity.activityId === orderActivityId(code))
    .map((activity: { id: string }) => bridge.end(activity.id).catch(() => {})))
}
