import { db } from '@stacksjs/database/runtime'
import type { CancellationPaymentState } from '../Order/cancel'

// A new attempt supersedes the interruption while keeping its stop history.
export const currentInterruptedStop = `
  (failed.status = 'failed' OR (failed.status = 'skipped' AND EXISTS (
    SELECT 1 FROM delivery_assignment_releases WHERE delivery_stop_id = failed.id
  )))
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

// Immediately after an assignment is released, offer the order to a different courier.
// Operations can reopen an exhausted round if the original courier is available again.
export const courierEligibleForRetry = `
  NOT EXISTS (
    SELECT 1 FROM delivery_assignment_releases AS release
    JOIN delivery_routes AS released_route ON released_route.id = release.delivery_route_id
    WHERE release.delivery_stop_id = retry.delivery_stop_id AND retry.round = 1
      AND released_route.courier_id = couriers.id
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
    WHERE courier_markets.market_id = markets.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM courier_markets
    JOIN couriers ON couriers.id = courier_markets.courier_id AND couriers.user_id IS NOT NULL
    WHERE courier_markets.market_id = markets.id AND ${courierEligibleForRetry}
      AND NOT EXISTS (SELECT 1 FROM delivery_offers AS offered WHERE offered.delivery_retry_id = retry.id
        AND offered.courier_id = couriers.id AND offered.status IN ('declined', 'expired', 'withdrawn'))
  )
`

// Older orders still read the business setting. New orders keep their checkout method.
export const marketplaceDeliveryOrder = 'COALESCE(orders.merchant_delivery, businesses.self_delivery) = 0'

export const dispatchableOrders = `
  SELECT orders.id AS order_id, retry.id AS retry_id, markets.id AS market_id, businesses.latitude, businesses.longitude
  FROM orders
  JOIN businesses ON businesses.id = orders.business_id
  JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id) AND markets.is_active = 1
  LEFT JOIN delivery_stops AS failed ON failed.order_id = orders.id AND ${currentInterruptedStop}
  LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND ${currentRetry}
  WHERE orders.order_type = 'DELIVERY' AND orders.status = 'SHIPPED' AND ${marketplaceDeliveryOrder}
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
  source: 'courier' | 'assignment'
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
      CASE WHEN release.id IS NULL THEN 'courier' ELSE 'assignment' END AS source,
      COALESCE(release.reason, failed.notes) AS reason, delivery.completed_at AS reportedAt,
      (retry.id IS NOT NULL AND cancellation.id IS NULL) AS retrying,
      cancellation.payment_state AS paymentState,
      (cancellation.id IS NULL AND ${marketplaceDeliveryOrder} AND ${orderHasNoOpenStops}) AS canCancel,
      (retry.id IS NULL AND orders.status = 'SHIPPED' AND ${marketplaceDeliveryOrder} AND ${orderHasNoOpenStops}) AS canRetry,
      (retry.id IS NOT NULL AND orders.status = 'SHIPPED' AND ${marketplaceDeliveryOrder}
        AND ${orderHasNoOpenStops} AND ${retryRoundExhausted}) AS canReopen,
      retry.id AS retryId
    FROM delivery_stops AS failed
    JOIN orders ON orders.id = failed.order_id
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = COALESCE(orders.market_id, businesses.market_id)
    JOIN delivery_routes AS delivery ON delivery.id = failed.delivery_route_id
    LEFT JOIN delivery_assignment_releases AS release ON release.delivery_stop_id = failed.id
    LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND ${currentRetry}
    LEFT JOIN delivery_cancellations AS cancellation ON cancellation.delivery_stop_id = failed.id
    WHERE ${currentInterruptedStop}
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
