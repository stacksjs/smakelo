import { config } from '@stacksjs/config'

export const MIN_STRIPE_CHARGE_CENTS = 50

/**
 * A test key, and only a test key.
 *
 * Pure and exported so it can be tested directly. This is the one rule in the
 * app that must never quietly stop working: everything else in this file would
 * work perfectly well against a live Stripe account, and the only thing
 * standing between demonstrating a checkout and charging a stranger for food
 * from a restaurant that does not exist is this string comparison.
 */
export function assessKeys(secret: string, publishable: string): { secret: string, publishable: string } | { reason: string } {
  if (!secret || !publishable)
    return { reason: 'No payment provider is configured.' }

  if (secret.startsWith('sk_live_') || publishable.startsWith('pk_live_'))
    return { reason: 'Tipami refuses live Stripe keys. This is a demonstration and must never take a real payment.' }

  if (!secret.startsWith('sk_test_') || !publishable.startsWith('pk_test_'))
    return { reason: 'Those do not look like Stripe test keys.' }

  return { secret, publishable }
}

export function sandboxKeys(): { secret: string, publishable: string } | { reason: string } {
  const payment = config.payment as Record<string, any> | undefined

  return assessKeys(
    String(payment?.stripe?.secretKey ?? ''),
    String(payment?.stripe?.publishableKey ?? ''),
  )
}
