import { db } from '@stacksjs/database/runtime'

// A new attempt supersedes the failure without removing its stop history.
export const currentFailedStop = `
  failed.status = 'failed'
  AND failed.delivery_route_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM delivery_stops AS later
    WHERE later.order_id = failed.order_id AND later.delivery_route_id > failed.delivery_route_id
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
}

export async function openDeliveryIssues(): Promise<DeliveryIssue[]> {
  return await db.unsafe(`
    SELECT failed.id AS stopId, orders.id AS orderId, businesses.name AS businessName,
      markets.name AS marketName, delivery.courier AS courierName, failed.type,
      failed.notes AS reason, delivery.completed_at AS reportedAt
    FROM delivery_stops AS failed
    JOIN orders ON orders.id = failed.order_id
    JOIN businesses ON businesses.id = orders.business_id
    LEFT JOIN markets ON markets.id = businesses.market_id
    JOIN delivery_routes AS delivery ON delivery.id = failed.delivery_route_id
    WHERE ${currentFailedStop}
      AND orders.order_type = 'DELIVERY' AND orders.status IN ('SHIPPED', 'OUT_FOR_DELIVERY')
    ORDER BY delivery.completed_at DESC, failed.id DESC
  `).execute() as DeliveryIssue[]
}
