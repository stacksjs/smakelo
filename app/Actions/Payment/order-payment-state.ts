/** SQL predicate over `orders` for a card checkout without a verified payment. */
export const unconfirmedOrderPayment = `
  orders.requires_checkout_payment = 1 AND orders.total_amount > 0 AND NOT EXISTS (
    SELECT 1 FROM payments
    WHERE payments.order_id = orders.id AND payments.payment_provider = 'stripe'
      AND payments.status IN ('succeeded', 'completed')
      AND substr(payments.transaction_id, 1, 3) = 'pi_'
      AND lower(payments.currency) = lower(orders.currency)
  )
`
