import type { NativePaymentGrant } from './checkout'
import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { config } from '@stacksjs/config'

const lifetimeMs = 30 * 60 * 1000
const context = 'tipami:native-order-payment:v1'

interface ExpiringGrant extends NativePaymentGrant {
  expiresAt: number
}

function signature(payload: string, key: string): Buffer {
  return createHmac('sha256', key).update(context).update('\0').update(payload).digest()
}

/** A bearer link scoped to one order and its existing buyer, for Stripe in the system browser. */
export function signNativePayment(grant: NativePaymentGrant, now = Date.now()): string | null {
  const key = config.app?.key
  if (!key)
    return null
  const payload = Buffer.from(JSON.stringify({ ...grant, expiresAt: now + lifetimeMs })).toString('base64url')
  return `${payload}.${signature(payload, key).toString('base64url')}`
}

export function readNativePayment(token: unknown, now = Date.now()): NativePaymentGrant | null {
  const key = config.app?.key
  if (!key || typeof token !== 'string' || token.length > 512 || !/^[\w-]+\.[\w-]{43}$/.test(token))
    return null

  const [payload, encoded] = token.split('.') as [string, string]
  const supplied = Buffer.from(encoded, 'base64url')
  const expected = signature(payload, key)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    return null

  try {
    const grant = JSON.parse(Buffer.from(payload, 'base64url').toString()) as ExpiringGrant
    if (!Number.isSafeInteger(grant.orderId) || grant.orderId < 1 || !Number.isSafeInteger(grant.customerId) || grant.customerId < 1
      || typeof grant.uuid !== 'string' || !grant.uuid || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now)
      return null
    const change = typeof grant.changeId === 'string' && /^[\w-]{1,64}$/.test(grant.changeId)
      && typeof grant.trackingToken === 'string' && /^[\w-]{1,128}$/.test(grant.trackingToken)
      ? { trackingToken: grant.trackingToken, changeId: grant.changeId }
      : {}
    return { orderId: grant.orderId, customerId: grant.customerId, uuid: grant.uuid, ...change }
  }
  catch {
    return null
  }
}
