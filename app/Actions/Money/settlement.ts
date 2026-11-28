export type SettlementStatus = 'available' | 'pending' | 'unearned'

/** Shared by the courier's completed delivery count and the payout ledger. */
export const completedDropoff = `
  dropoff.type = 'dropoff'
  AND dropoff.status = 'completed'
  AND orders.status = 'DELIVERED'
  AND NOT EXISTS (
    SELECT 1 FROM delivery_stops AS pickup
    WHERE pickup.order_id = dropoff.order_id
      AND pickup.delivery_route_id = dropoff.delivery_route_id
      AND pickup.type = 'pickup' AND pickup.status <> 'completed'
  )
`

/** Project settlement from delivery state. Replaying a stop cannot add a ledger credit. */
export const ledgerSettlement = `
  CASE
    WHEN ledger.party_type <> 'courier' OR ledger.kind NOT IN ('delivery_fee', 'tip')
      OR ledger.order_id IS NULL THEN 'available'
    WHEN EXISTS (
      SELECT 1 FROM delivery_stops AS dropoff
      JOIN delivery_routes AS route ON route.id = dropoff.delivery_route_id
      JOIN orders ON orders.id = dropoff.order_id
      WHERE dropoff.order_id = ledger.order_id AND route.courier_id = ledger.party_id
        AND ${completedDropoff}
    ) THEN 'available'
    WHEN EXISTS (
      SELECT 1 FROM orders WHERE orders.id = ledger.order_id AND orders.status = 'CANCELLED'
    ) OR EXISTS (
      SELECT 1 FROM delivery_stops AS stop
      JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
      WHERE stop.order_id = ledger.order_id AND route.courier_id = ledger.party_id
        AND stop.status IN ('failed', 'skipped')
        AND NOT EXISTS (
          SELECT 1 FROM delivery_stops AS later
          JOIN delivery_routes AS next_route ON next_route.id = later.delivery_route_id
          WHERE later.order_id = stop.order_id AND later.delivery_route_id > stop.delivery_route_id
            AND next_route.courier_id = ledger.party_id
        )
    ) THEN 'unearned'
    ELSE 'pending'
  END
`
