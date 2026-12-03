import { config } from '@stacksjs/config'

export const MIN_STRIPE_CHARGE_CENTS = 50

type SandboxKeys = { secret: string, publishable: string }
  | { reason: string, detailKey: 'no_provider' | 'live_key' | 'invalid_keys' }

/**
 * A test key, and only a test key.
 *
 * Pure and exported so it can be tested directly. This is the one rule in the
 * app that must never quietly stop working: everything else in this file would
 * work perfectly well against a live Stripe account, and the only thing
 * standing between demonstrating a checkout and charging a stranger for food
 * from a restaurant that does not exist is this string comparison.
 */
export function assessKeys(secret: string, publishable: string): SandboxKeys {
  const liveKey = /^\s*(?:sk|rk|pk)_live_/
  if (liveKey.test(secret) || liveKey.test(publishable))
    return { detailKey: 'live_key', reason: 'Tipami refuses live Stripe keys. This is a demonstration and must never take a real payment.' }

  if (!secret && !publishable)
    return { detailKey: 'no_provider', reason: 'No payment provider is configured.' }

  if (!/^sk_test_[A-Za-z0-9_]+$/.test(secret) || !/^pk_test_[A-Za-z0-9_]+$/.test(publishable))
    return { detailKey: 'invalid_keys', reason: 'Those do not look like a complete pair of Stripe test keys.' }

  return { secret, publishable }
}

export function sandboxKeys(): SandboxKeys {
  const payment = config.payment as Record<string, any> | undefined

  return assessKeys(
    String(payment?.stripe?.secretKey ?? ''),
    String(payment?.stripe?.publishableKey ?? ''),
  )
}
