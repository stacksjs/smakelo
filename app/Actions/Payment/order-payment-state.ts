import { originalOrderCashCents } from '../Order/adjustment-charges'

/** SQL predicate over `orders` for checkout tender still awaiting settlement. */
export const unconfirmedOrderPayment = `
  (
    orders.checkout_wallet_cents > 0 AND (
      orders.checkout_wallet_cents > orders.total_amount
      OR orders.checkout_wallet_cents <> COALESCE((
        SELECT SUM(wallet.amount_cents) FROM order_wallet_allocations AS wallet
        WHERE wallet.order_id = orders.id AND wallet.captured_at IS NOT NULL AND wallet.released_at IS NULL
      ), 0)
    )
  ) OR (
    orders.requires_checkout_payment = 1
    AND (CASE WHEN orders.checkout_wallet_cents = 0 THEN orders.total_amount ELSE (${originalOrderCashCents}) END) > 0
    AND NOT EXISTS (
      SELECT 1 FROM payments
      WHERE payments.order_id = orders.id AND payments.payment_provider = 'stripe'
        AND payments.status IN ('succeeded', 'completed')
        AND substr(payments.transaction_id, 1, 3) = 'pi_'
        AND lower(payments.currency) = lower(orders.currency)
    )
  )
`
