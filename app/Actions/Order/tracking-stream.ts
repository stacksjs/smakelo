import { db } from '@stacksjs/database/runtime'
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

/** Notify after a write commits. The tracking endpoint remains the source of customer-visible data. */
export function publishTrackingChange(orderId: number | null | undefined): void {
  if (orderId && getServer())
    emit(trackingChannel(orderId), orderChanged)
}

export async function publishTrackingChangeForStop(stopId: number | null | undefined): Promise<void> {
  if (!stopId || !getServer())
    return

  const stop = await db.selectFrom('delivery_stops').where('id', '=', stopId).select('order_id').executeTakeFirst()
  publishTrackingChange(stop?.order_id == null ? null : Number(stop.order_id))
}
