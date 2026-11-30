import type { Cancellation } from '../Order/cancel'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { findCancellation, recordOrderCancellation, retryCancellationPayment } from '../Order/cancel'
import { offerReadyDeliveries } from './dispatch'
import { currentInterruptedStop, orderHasNoOpenStops, marketplaceDeliveryOrder } from './issues'

export async function cancelFailedDelivery(stopId: number, userId: number): Promise<Cancellation | undefined> {
  return await db.transaction(async () => {
    const existing = await findCancellation('delivery_stop_id', stopId)
    if (existing)
      return existing

    const [failed] = await db.unsafe(`
      SELECT orders.id AS order_id
      FROM delivery_stops AS failed
      JOIN orders ON orders.id = failed.order_id
      JOIN businesses ON businesses.id = orders.business_id
      WHERE failed.id = ? AND ${currentInterruptedStop} AND ${orderHasNoOpenStops}
        AND orders.order_type = 'DELIVERY' AND orders.status IN ('SHIPPED', 'OUT_FOR_DELIVERY')
        AND ${marketplaceDeliveryOrder}
    `, [stopId]).execute() as Array<{ order_id: number }>
    if (!failed)
      return

    const cancellation = await recordOrderCancellation(failed.order_id, userId, stopId)
    await offerReadyDeliveries()
    return cancellation
  }, sqliteWriteOptions())
}

export async function retryDeliveryCancellationPayment(stopId: number): Promise<boolean> {
  const cancellation = await findCancellation('delivery_stop_id', stopId)
  return cancellation ? await retryCancellationPayment(cancellation.id) : false
}
