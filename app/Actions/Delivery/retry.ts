import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { offerReadyDeliveries } from './dispatch'
import { currentFailedStop, orderHasNoOpenStops } from './issues'

type RetryConfirmation = 'pickup_ready' | 'replacement_ready'
type RetryResult = { ok: true, retryId: number } | { ok: false, reason: 'confirmation' | 'unavailable' }

export async function retryDelivery(stopId: number, userId: number, confirmation: unknown): Promise<RetryResult> {
  if (confirmation !== 'pickup_ready' && confirmation !== 'replacement_ready')
    return { ok: false, reason: 'confirmation' }

  return await db.transaction(async () => {
    const existing = await db.selectFrom('delivery_retries')
      .where('delivery_stop_id', '=', stopId)
      .select(['id', 'confirmation'])
      .executeTakeFirst()

    if (existing)
      return existing.confirmation === confirmation
        ? { ok: true, retryId: Number(existing.id) }
        : { ok: false, reason: 'confirmation' }

    const [failed] = await db.unsafe(`
      SELECT failed.type, orders.id AS order_id
      FROM delivery_stops AS failed
      JOIN orders ON orders.id = failed.order_id
      JOIN businesses ON businesses.id = orders.business_id
      WHERE failed.id = ? AND ${currentFailedStop} AND ${orderHasNoOpenStops}
        AND orders.order_type = 'DELIVERY' AND orders.status = 'SHIPPED' AND businesses.self_delivery = 0
    `, [stopId]).execute() as Array<{ type: 'pickup' | 'dropoff', order_id: number }>

    if (!failed)
      return { ok: false, reason: 'unavailable' }

    const required: RetryConfirmation = failed.type === 'pickup' ? 'pickup_ready' : 'replacement_ready'
    if (confirmation !== required)
      return { ok: false, reason: 'confirmation' }

    const { id } = await db.insertInto('delivery_retries')
      .values({ delivery_stop_id: stopId, user_id: userId, confirmation })
      .returning('id')
      .executeTakeFirstOrThrow()

    await offerReadyDeliveries(failed.order_id)
    return { ok: true, retryId: Number(id) }
  }, sqliteWriteOptions())
}
