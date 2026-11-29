import { db } from '@stacksjs/database/runtime'
import { storeJob } from '@stacksjs/queue/utils'
import { createBroadcastHub, createBroadcastResponse, emit, getServer } from '@stacksjs/realtime'

const orderChanged = 'order:changed'

export function newTrackingCode(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 24)
}

function trackingChannel(orderId: number): string {
  return `private-order.${orderId}.tracking`
}

export async function trackOrderChanges(token: string, signal: AbortSignal): Promise<Response | null> {
  if (!/^[a-f0-9]{24}$/.test(token))
    return null

  const order = await db.selectFrom('orders').where('tracking_token', '=', token).select('id').executeTakeFirst()
  if (!order)
    return null

  const orderId = Number(order.id)
  createBroadcastHub()
  const stream = await createBroadcastResponse({
    channels: [trackingChannel(orderId)],
    authorize: async () => Boolean(await db.selectFrom('orders')
      .where('id', '=', orderId).where('tracking_token', '=', token).select('id').executeTakeFirst()),
    heartbeatMs: 8000,
    signal,
  })

  stream.headers.set('Cache-Control', 'private, no-store, no-transform')
  return stream
}

/**
 * Notify after a write commits. The tracking endpoint remains the source of customer-visible data.
 *
 * Awaited by every caller: queueing the lock screen's push reads the
 * database, and work left running behind a request that has already answered
 * is work nobody is waiting for when it fails.
 */
export async function publishTrackingChange(orderId: number | null | undefined): Promise<void> {
  if (!orderId)
    return
  if (getServer())
    emit(trackingChannel(orderId), orderChanged)
  // An open page hears the line above. A locked phone is told through Apple.
  await queueActivityPush(orderId)
}

/** How long a queued push waits before it reads the order, so a burst of changes is one push. */
const ACTIVITY_PUSH_DELAY_SECONDS = 2

/** Orders with a push already queued and not yet due: order id to the moment it runs. */
const activityPushDue = new Map<number, number>()

/**
 * Queue telling an order's Live Activities where it is now.
 *
 * A courier's position changes an order every few seconds, and the job reads
 * the order when it runs, not when it was queued. So one that is already
 * waiting covers every change made before it runs, and nothing more is
 * queued until then. An order no phone follows costs one indexed query.
 */
export async function queueActivityPush(orderId: number, now = Date.now()): Promise<boolean> {
  const due = activityPushDue.get(orderId)
  if (due !== undefined && now < due)
    return false

  try {
    const followed = await db.selectFrom('order_activity_tokens').where('order_id', '=', orderId).select('id').executeTakeFirst()
    if (!followed)
      return false

    if (activityPushDue.size > 500) {
      for (const [id, at] of activityPushDue) {
        if (at <= now)
          activityPushDue.delete(id)
      }
    }
    activityPushDue.set(orderId, now + ACTIVITY_PUSH_DELAY_SECONDS * 1000)
    await storeJob('PushOrderActivity', {
      queue: 'order-activity',
      payload: { orderId },
      delay: ACTIVITY_PUSH_DELAY_SECONDS,
      maxTries: 3,
      backoff: [5, 30],
    })
    return true
  }
  catch {
    // A lock screen that is a change behind must never fail the change itself.
    activityPushDue.delete(orderId)
    return false
  }
}

export async function publishTrackingChangeForStop(stopId: number | null | undefined): Promise<void> {
  if (!stopId || !getServer())
    return

  const stop = await db.selectFrom('delivery_stops').where('id', '=', stopId).select('order_id').executeTakeFirst()
  await publishTrackingChange(stop?.order_id == null ? null : Number(stop.order_id))
}
