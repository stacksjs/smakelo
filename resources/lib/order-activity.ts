import type { OrderActivityFarewell, OrderActivityOptions } from './order-activity-state'
import type { NativeLiveActivities, NativeLiveActivityController, NativeLiveActivityFinalState } from '@stacksjs/stx/native/live-activity'
import { craftRoot, hasNativeMobileHost, whenBridgeReady } from '@stacksjs/mobile'
import { createLiveActivity } from '@stacksjs/stx/native/live-activity'
import { send } from '../functions/session'
import { orderActivityId } from './order-activity-state'

// The state itself is built in a module with no phone in it, which the server
// shares. Exported from here too, where the pages have always found it.
export { APP_SCHEME, orderActivity, orderActivityEnd, orderActivityId, trackingLink } from './order-activity-state'
export type { OrderActivityFarewell, OrderActivityOptions } from './order-activity-state'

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
 *
 * An order that ends says so before it goes: a delivery stays on the lock
 * screen for half an hour as "Order delivered at 12:27 PM" with a row of
 * stars, and a tap on it opens the rating page (`finishOrderActivity`).
 */


interface PhoneActivities {
  bridge: NativeLiveActivities
  controller: NativeLiveActivityController
}

let phone: PhoneActivities | null | undefined

/** The activity this page's controller holds, by the id it was started under. */
let held: string | null = null

/** The phone's Live Activity service, once per page, or null where there is none. */
async function phoneActivities(): Promise<PhoneActivities | null> {
  if (phone !== undefined)
    return phone
  if (!hasNativeMobileHost() || !await whenBridgeReady())
    return phone = null

  const root = craftRoot()
  const bridge: NativeLiveActivities | null = root?.platform === 'ios' ? root.liveActivity : null
  if (!bridge || !await bridge.isAvailable().catch(() => false))
    return phone = null

  // A failure here must never reach the page: the order is fine either way.
  return phone = { bridge, controller: createLiveActivity(bridge, () => {}) }
}

/**
 * Bring the phone's activity in step with an order, or end it.
 *
 * Safe to call from any page on every refresh, and a no-op in a browser.
 */
export async function syncOrderActivity(options: OrderActivityOptions | null): Promise<void> {
  const live = await phoneActivities()
  if (!live)
    return
  if (!options) {
    held = null
    await live.controller.end()
    return
  }

  held = options.activityId
  await live.controller.update({ ...options, remoteUpdates: true })
  void registerActivityToken(live.bridge, options.activityId)
}

/**
 * The final state as the phone takes it, or undefined to leave at once.
 *
 * Every field the live state may have set is named, null where the ending
 * has none: the phone merges a state over the last one, and "Call" must not
 * outlive the delivery.
 */
function lastWord(farewell: OrderActivityFarewell | null, watched: boolean, now = Date.now()): NativeLiveActivityFinalState | undefined {
  // Counted from `now`, the time left is only true for a page that saw it end.
  if (!farewell || (!farewell.timed && !watched))
    return undefined

  const seconds = Math.round((farewell.dismissAt - now) / 1000)
  if (seconds <= 0)
    return undefined

  return {
    ...farewell.state,
    actions: null,
    detailAccent: null,
    detailAccentTone: null,
    staleAt: null,
    dismissAfterSeconds: seconds,
  }
}

/**
 * End an order's activity, on its last word where it has one.
 *
 * The page that watched the order end finishes the activity it holds. A page
 * opened afterwards holds none, and finds the one an earlier visit left by
 * the order's id. Either way a delivery's last word only stays for what is
 * left of its half hour, so an order opened the next morning just clears.
 */
export async function finishOrderActivity(code: string, farewell: OrderActivityFarewell | null): Promise<void> {
  const live = await phoneActivities()
  if (!live)
    return

  const activityId = orderActivityId(code)
  if (held === activityId) {
    held = null
    await live.controller.end(lastWord(farewell, true))
    return
  }

  const left = (await live.bridge.list().catch(() => [])).filter(activity => activity.activityId === activityId)
  const final = lastWord(farewell, false)
  await Promise.all(left.map(activity => (final ? live.bridge.end(activity.id, final) : live.bridge.end(activity.id)).catch(() => {})))
}

/**
 * Finish the activities of orders this page is not following.
 *
 * The home page follows the newest live order. One that ended while the app
 * was closed, with nobody to tell the lock screen, would sit there claiming
 * to be on its way. `read` answers for an order's code: its farewell, null to
 * clear it at once, or undefined to leave it alone (still live, or unknown
 * for now). Nothing is asked in a browser, or when the phone shows none.
 */
export async function settleOrderActivities(following: string | null, read: (code: string) => Promise<OrderActivityFarewell | null | undefined>): Promise<void> {
  const live = await phoneActivities()
  if (!live)
    return

  const prefix = orderActivityId('')
  const others = (await live.bridge.list().catch(() => []))
    .map(activity => activity.activityId)
    .filter(id => id.startsWith(prefix) && id !== orderActivityId(following ?? ''))

  for (const code of new Set(others.map(id => id.slice(prefix.length)))) {
    const farewell = await read(code).catch(() => undefined)
    if (farewell !== undefined)
      await finishOrderActivity(code, farewell)
  }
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
async function registerActivityToken(bridge: NativeLiveActivities, activityId: string): Promise<void> {
  try {
    if (typeof bridge.pushToken !== 'function')
      return

    const activities = await bridge.list()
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
