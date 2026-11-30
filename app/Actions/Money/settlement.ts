import { unconfirmedOrderPayment } from '../Payment/order-payment-state'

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

const unsettledDineOrder = `
  SELECT CASE WHEN dine_order.status IN ('CANCELLED', 'REFUNDED') THEN 'unearned' ELSE 'pending' END
  FROM orders AS dine_order
  WHERE dine_order.id = ledger.order_id AND dine_order.order_type = 'DINE_IN'
    AND NOT EXISTS (
      SELECT 1 FROM tabs AS tab
      WHERE tab.id = dine_order.tab_id AND tab.business_id = dine_order.business_id
        AND tab.status = 'closed' AND tab.total_cents > 0 AND tab.paid_cents = tab.total_cents
        AND tab.total_cents = (
          SELECT SUM(share.amount_cents) FROM dine_tab_shares AS share
          WHERE share.tab_id = tab.id AND share.paid_at IS NOT NULL
            AND substr(share.stripe_payment_id, 1, 3) = 'pi_' AND share.currency = lower(dine_order.currency)
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM payments AS payment
      WHERE payment.order_id = dine_order.id
        AND payment.payment_provider = 'stripe' AND substr(payment.transaction_id, 1, 3) = 'pi_'
        AND payment.status IN ('succeeded', 'completed', 'partiallyRefunded')
        AND payment.amount = dine_order.total_amount AND lower(payment.currency) = lower(dine_order.currency)
    )
`

/** Derive availability from verified bill payments and completed courier handoffs. */
export const ledgerSettlement = `
  COALESCE((${unsettledDineOrder}), CASE
    WHEN EXISTS (
      SELECT 1 FROM orders
      LEFT JOIN order_connect_payments AS stripe ON stripe.order_id = orders.id
      WHERE orders.id = ledger.order_id AND orders.status NOT IN ('CANCELLED', 'REFUNDED')
        AND ((stripe.id IS NOT NULL AND stripe.stripe_transfer_id IS NULL) OR (${unconfirmedOrderPayment}))
    ) THEN 'pending'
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
  END)
`
