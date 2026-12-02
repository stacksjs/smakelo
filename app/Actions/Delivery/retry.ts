import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { offerReadyDeliveries } from './dispatch'
import { currentInterruptedStop, currentRetry, orderHasNoOpenStops, retryRoundExhausted, marketplaceDeliveryOrder } from './issues'

type RetryConfirmation = 'pickup_ready' | 'replacement_ready'
type RetryResult = { ok: true, retryId: number } | { ok: false, reason: 'confirmation' | 'unavailable' }

export async function retryDelivery(stopId: number, userId: number, confirmation: unknown, priorRetryId?: number): Promise<RetryResult> {
  if (confirmation !== 'pickup_ready' && confirmation !== 'replacement_ready')
    return { ok: false, reason: 'confirmation' }

  return await db.transaction(async () => {
    const prior = priorRetryId === undefined
      ? undefined
      : await db.selectFrom('delivery_retries')
          .where('id', '=', priorRetryId)
          .where('delivery_stop_id', '=', stopId)
          .select('round')
          .executeTakeFirst()
    if (priorRetryId !== undefined && !prior)
      return { ok: false, reason: 'unavailable' }

    const round = Number(prior?.round ?? 0) + 1
    const existing = await db.selectFrom('delivery_retries')
      .where('delivery_stop_id', '=', stopId)
      .where('round', '=', round)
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
      LEFT JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
      LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND ${currentRetry}
      WHERE failed.id = ? AND ${currentInterruptedStop} AND ${orderHasNoOpenStops}
        AND orders.order_type = 'DELIVERY' AND orders.status = 'SHIPPED' AND ${marketplaceDeliveryOrder}
        AND (? IS NULL OR (retry.id = ? AND ${retryRoundExhausted}))
    `, [stopId, priorRetryId ?? null, priorRetryId ?? null]).execute() as Array<{ type: 'pickup' | 'dropoff', order_id: number }>

    if (!failed)
      return { ok: false, reason: 'unavailable' }

    const required: RetryConfirmation = failed.type === 'pickup' ? 'pickup_ready' : 'replacement_ready'
    if (confirmation !== required)
      return { ok: false, reason: 'confirmation' }

    const { id } = await db.insertInto('delivery_retries')
      .values({ delivery_stop_id: stopId, user_id: userId, confirmation, round })
      .returning('id')
      .executeTakeFirstOrThrow()

    await offerReadyDeliveries(failed.order_id)
    return { ok: true, retryId: Number(id) }
  }, sqliteWriteOptions())
}
