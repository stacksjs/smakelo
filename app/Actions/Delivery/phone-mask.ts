import { createHmac } from 'node:crypto'
import { db } from '@stacksjs/database/runtime'

/**
 * Contact privacy masking and 4-digit dropoff confirmation PINs.
 *
 * Raw customer phone numbers should never be exposed directly on courier
 * screens when relay masking is enabled. Instead, Tipami renders a session
 * relay extension and masks personal digits, while high-value or disputed
 * orders can require a 4-digit handoff PIN before dropoff completes.
 */

function relaySecret(): string {
  return process.env.APP_KEY || 'tipami-delivery-relay-default'
}

export function maskPhoneNumber(rawPhone: string): string {
  const digits = String(rawPhone ?? '').replace(/\D/g, '')
  if (digits.length < 4)
    return ''
  return `***-***-${digits.slice(-4)}`
}

export function deliveryCallRelay(orderId: number, rawPhone: string): {
  maskedDisplay: string
  relayNumber: string
  extension: string
  hasContact: boolean
} {
  const digits = String(rawPhone ?? '').replace(/\D/g, '')
  if (digits.length < 4)
    return { maskedDisplay: '', relayNumber: '', extension: '', hasContact: false }

  const digest = createHmac('sha256', relaySecret()).update(`relay:${orderId}`).digest()
  const code = ((digest[0]! << 8) | digest[1]!) % 9000 + 1000
  const relayNumber = process.env.TIPAMI_CALL_RELAY_NUMBER || '+1-800-555-0199'

  return {
    maskedDisplay: maskPhoneNumber(rawPhone),
    relayNumber,
    extension: String(code),
    hasContact: true,
  }
}

export function generateDropoffPin(orderId: number): string {
  const digest = createHmac('sha256', relaySecret()).update(`pin:${orderId}`).digest()
  const pin = ((digest[2]! << 8) | digest[3]!) % 9000 + 1000
  return String(pin)
}

/**
 * Determine whether an order requires a 4-digit dropoff confirmation PIN
 * (high-value orders >= $75 / €75, or buyers with prior never-delivered claims).
 */
export async function requiresDropoffPin(orderTotalCents: number, customerId: number | null): Promise<boolean> {
  if (orderTotalCents >= 7500)
    return true
  if (!customerId)
    return false
  const prior = await db.selectFrom('order_issues')
    .where('customer_id', '=', customerId)
    .where('category', '=', 'never_delivered')
    .select(['id'])
    .limit(1)
    .execute() as unknown[]
  return prior.length > 0
}

export async function verifyDropoffPin(orderId: number, submittedPin: unknown): Promise<{ ok: boolean, reason?: string }> {
  const order = await db.selectFrom('orders')
    .where('id', '=', orderId)
    .select(['dropoff_pin_code'])
    .executeTakeFirst() as { dropoff_pin_code?: string | null } | undefined

  if (!order)
    return { ok: false, reason: 'No such order.' }

  const expected = String(order.dropoff_pin_code ?? '').trim()
  if (!expected)
    return { ok: true }

  const given = String(submittedPin ?? '').replace(/\D/g, '').trim()
  if (given !== expected)
    return { ok: false, reason: 'Dropoff PIN does not match the buyer confirmation code.' }

  return { ok: true }
}
