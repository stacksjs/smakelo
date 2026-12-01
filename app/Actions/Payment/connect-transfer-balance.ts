import type { Stripe } from '@stacksjs/payments'
import { merchantConnectEnabled } from './merchant-connect'
import { orderStripeWebhookSecret } from './order-connect'

type TransferBalance = Pick<Stripe.Balance, 'livemode' | 'available' | 'pending'>

export function stripeCardBalance(entries: Stripe.Balance['available'], currency: string): number {
  return entries.find(entry => entry.currency === currency)?.source_types?.card ?? 0
}

async function readStripeBalance(): Promise<TransferBalance> {
  const { stripe } = await import('@stacksjs/payments')
  return stripe.balance.retrieve({}, { timeout: 3500, maxNetworkRetries: 0 })
}

export async function connectTransferBalance(
  read = readStripeBalance,
  enabled = merchantConnectEnabled(),
  configured = Boolean(orderStripeWebhookSecret()),
) {
  if (!enabled)
    return { state: 'disabled' } as const
  if (!configured)
    return { state: 'unconfigured' } as const

  const balance = await read().catch(() => null)
  if (balance?.livemode !== false)
    return { state: 'unavailable' } as const

  const rows = ['usd', 'eur'].map(currency => ({
    currency,
    availableCents: stripeCardBalance(balance.available, currency),
    pendingCents: stripeCardBalance(balance.pending, currency),
  }))
  return { state: 'current', rows } as const
}
