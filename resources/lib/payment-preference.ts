/**
 * How a buyer said they would pay, carried from the checkout to the payment
 * form that opens once the order is placed.
 *
 * Kept for the tab's life and per order: it is a hint about which way of
 * paying to show first, and the form still offers every way the order can be
 * paid. The order itself records the choice too (`orders.payment_preference`).
 */
const KEY = 'tipami.pay.'

export type PaymentPreference = 'card' | 'wallet'

export function rememberPaymentPreference(orderId: number, preference: PaymentPreference): void {
  try {
    sessionStorage.setItem(KEY + orderId, preference)
  }
  catch {}
}

/**
 * The Payment Element's options for an order: wallets first for a buyer who
 * chose one, cards first otherwise.
 */
export function paymentElementOptions(orderId: number): { paymentMethodOrder: string[] } {
  let preference: string | null = null
  try {
    preference = sessionStorage.getItem(KEY + orderId)
  }
  catch {}

  return {
    paymentMethodOrder: preference === 'wallet' ? ['apple_pay', 'google_pay', 'card'] : ['card', 'apple_pay', 'google_pay'],
  }
}
