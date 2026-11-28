import { db } from '@stacksjs/database/runtime'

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

export const dispatchableOrders = `
  SELECT orders.id AS order_id, retry.id AS retry_id, businesses.market_id, businesses.latitude, businesses.longitude
  FROM orders
  JOIN businesses ON businesses.id = orders.business_id
  JOIN markets ON markets.id = businesses.market_id AND markets.is_active = 1
  LEFT JOIN delivery_stops AS failed ON failed.order_id = orders.id AND ${currentFailedStop}
  LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND retry.delivery_route_id IS NULL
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
}

export async function openDeliveryIssues(): Promise<DeliveryIssue[]> {
  const rows = await db.unsafe(`
    SELECT failed.id AS stopId, orders.id AS orderId, businesses.name AS businessName,
      markets.name AS marketName, delivery.courier AS courierName, failed.type,
      failed.notes AS reason, delivery.completed_at AS reportedAt, retry.id IS NOT NULL AS retrying,
      (retry.id IS NULL AND orders.status = 'SHIPPED' AND businesses.self_delivery = 0 AND ${orderHasNoOpenStops}) AS canRetry
    FROM delivery_stops AS failed
    JOIN orders ON orders.id = failed.order_id
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = businesses.market_id
    JOIN delivery_routes AS delivery ON delivery.id = failed.delivery_route_id
    LEFT JOIN delivery_retries AS retry ON retry.delivery_stop_id = failed.id AND retry.delivery_route_id IS NULL
    WHERE ${currentFailedStop}
      AND orders.order_type = 'DELIVERY' AND orders.status IN ('SHIPPED', 'OUT_FOR_DELIVERY')
    ORDER BY delivery.completed_at DESC, failed.id DESC
  `).execute() as Array<Omit<DeliveryIssue, 'retrying' | 'canRetry'> & { retrying: number, canRetry: number }>
  return rows.map(row => ({ ...row, retrying: Boolean(row.retrying), canRetry: Boolean(row.canRetry) }))
}
