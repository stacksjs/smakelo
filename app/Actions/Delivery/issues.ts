import { db } from '@stacksjs/database/runtime'
import type { CancellationPaymentState } from '../Order/cancel'

// A new attempt supersedes the failure without removing its stop history.
export const currentFailedStop = `
  failed.status = 'failed'
  AND failed.delivery_route_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM delivery_stops AS later
    WHERE later.order_id = failed.order_id AND (
      later.delivery_route_id > failed.delivery_route_id
      OR (later.delivery_route_id = failed.delivery_route_id AND later.status = 'failed' AND later.id > failed.id)
    )
  )
`

export const orderHasNoOpenStops = `
  NOT EXISTS (
    SELECT 1 FROM delivery_stops AS open
    WHERE open.order_id = orders.id AND open.status IN ('pending', 'en_route', 'arrived')
  )
`

export const currentRetry = `
  retry.delivery_route_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM delivery_retries AS later
    WHERE later.delivery_stop_id = retry.delivery_stop_id AND later.round > retry.round
  )
`

// An untried linked courier can still come on shift. A round only runs out
// after all current candidates have had an offer and the queue has closed it.
export const retryRoundExhausted = `
  markets.is_active = 1
  AND NOT EXISTS (
    SELECT 1 FROM delivery_offers
    WHERE order_id = orders.id AND status = 'pending'
  )
  AND EXISTS (
    SELECT 1 FROM courier_markets
    JOIN couriers ON couriers.id = courier_markets.courier_id AND couriers.user_id IS NOT NULL
    LEFT JOIN delivery_offers AS offered ON offered.delivery_retry_id = retry.id
      AND offered.courier_id = couriers.id AND offered.status IN ('declined', 'expired', 'withdrawn')
    WHERE courier_markets.market_id = businesses.market_id
    GROUP BY courier_markets.market_id
    HAVING COUNT(*) = COUNT(offered.id)
  )
`

export const dispatchableOrders = `
  SELECT orders.id AS order_id, retry.id AS retry_id, businesses.market_id, businesses.latitude, businesses.longitude
  FROM orders
  JOIN businesses ON businesses.id = orders.business_id
  JOIN markets ON markets.id = businesses.market_id AND markets.is_active = 1
  LEFT JOIN delivery_stops AS failed ON failed.order_id = orders.id AND ${currentFailedStop}
  LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND ${currentRetry}
  WHERE orders.order_type = 'DELIVERY' AND orders.status = 'SHIPPED' AND businesses.self_delivery = 0
    AND (
      NOT EXISTS (SELECT 1 FROM delivery_stops WHERE order_id = orders.id)
      OR (retry.id IS NOT NULL AND ${orderHasNoOpenStops})
    )
`

export type DeliveryIssue = {
  stopId: number
  orderId: number
  businessName: string
  marketName: string | null
  courierName: string
  type: 'pickup' | 'dropoff'
  reason: string | null
  reportedAt: string | null
  retrying: boolean
  canRetry: boolean
  canReopen: boolean
  canCancel: boolean
  paymentState: CancellationPaymentState | null
  retryId: number | null
}

export async function openDeliveryIssues(): Promise<DeliveryIssue[]> {
  const rows = await db.unsafe(`
    SELECT failed.id AS stopId, orders.id AS orderId, businesses.name AS businessName,
      markets.name AS marketName, delivery.courier AS courierName, failed.type,
      failed.notes AS reason, delivery.completed_at AS reportedAt, (retry.id IS NOT NULL AND cancellation.id IS NULL) AS retrying,
      cancellation.payment_state AS paymentState,
      (cancellation.id IS NULL AND businesses.self_delivery = 0 AND ${orderHasNoOpenStops}) AS canCancel,
      (retry.id IS NULL AND orders.status = 'SHIPPED' AND businesses.self_delivery = 0 AND ${orderHasNoOpenStops}) AS canRetry,
      (retry.id IS NOT NULL AND orders.status = 'SHIPPED' AND businesses.self_delivery = 0
        AND ${orderHasNoOpenStops} AND ${retryRoundExhausted}) AS canReopen,
      retry.id AS retryId
    FROM delivery_stops AS failed
    JOIN orders ON orders.id = failed.order_id
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = businesses.market_id
    JOIN delivery_routes AS delivery ON delivery.id = failed.delivery_route_id
    LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND ${currentRetry}
    LEFT JOIN delivery_cancellations AS cancellation ON cancellation.delivery_stop_id = failed.id
    WHERE ${currentFailedStop}
      AND orders.order_type = 'DELIVERY'
      AND (orders.status IN ('SHIPPED', 'OUT_FOR_DELIVERY') OR cancellation.payment_state IN ('pending', 'review'))
    ORDER BY delivery.completed_at DESC, failed.id DESC
  `).execute() as Array<Omit<DeliveryIssue, 'retrying' | 'canRetry' | 'canReopen' | 'canCancel'> & { retrying: number, canRetry: number, canReopen: number, canCancel: number }>
  return rows.map(row => ({
    ...row,
    retrying: Boolean(row.retrying),
    canRetry: Boolean(row.canRetry),
    canReopen: Boolean(row.canReopen),
    canCancel: Boolean(row.canCancel),
  }))
}
