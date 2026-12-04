import type { PlaceOrderInput, PlacedOrder } from './place'
import { createHash } from 'node:crypto'
import { db } from '@stacksjs/database'
import { customerIdsForBuyer } from '../Visitor/identity'

const KEY_PATTERN = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i
const KEY_PREFIX = 'tipami:checkout:'

type Buyer = Pick<PlaceOrderInput, 'visitorToken' | 'userId'>
type Receipt = Pick<PlacedOrder, 'fulfilment' | 'pricing' | 'scheduledFor' | 'timeZone' | 'walletPaymentExpiresAt'>

export function normalizePlacementKey(value: unknown): string | null {
  return typeof value === 'string' && KEY_PATTERN.test(value) ? value.toLowerCase() : null
}

/** Fingerprint the submitted choices, never the current catalogue or the buyer credential. */
export function placementFingerprint(input: PlaceOrderInput): string {
  return createHash('sha256').update(JSON.stringify({
    businessSlug: input.businessSlug,
    fulfilment: input.fulfilment,
    lines: input.lines.map(line => ({
      productId: line.productId,
      quantity: line.quantity,
      modifierIds: line.modifierIds ?? [],
      notes: line.notes ?? '',
    })),
    customerName: input.customerName ?? '',
    deliveryAddressId: input.deliveryAddressId ?? null,
    deliveryAddressToken: input.deliveryAddressToken ?? '',
    tipCents: input.tipCents ?? 0,
    scheduledFor: input.scheduledFor ?? null,
    tableCode: input.tableCode ?? '',
    tabId: input.tabId ?? null,
    notes: input.notes ?? '',
    // Only when chosen. An attempt begun before these existed has to hash to
    // what it hashed to then, or its retry reads as a different order.
    ...(input.dropoffOption === 'hand' ? { dropoffOption: 'hand' } : {}),
    ...(input.deliveryInstructions ? { deliveryInstructions: input.deliveryInstructions } : {}),
    ...(input.contactPhone ? { contactPhone: input.contactPhone } : {}),
    ...(input.deliverySpeed === 'priority' ? { deliverySpeed: 'priority' } : {}),
    ...(input.giftMessage ? { giftMessage: input.giftMessage } : {}),
    ...(input.giftRecipient ? { giftRecipient: input.giftRecipient } : {}),
    ...(input.storeTipCents ? { storeTipCents: input.storeTipCents } : {}),
    ...(input.promoCode ? { promoCode: input.promoCode } : {}),
    ...(input.useLoyaltyReward ? { useLoyaltyReward: true } : {}),
    ...(input.pins ? { pins: input.pins } : {}),
    ...(input.paymentPreference === 'wallet' ? { paymentPreference: 'wallet' } : {}),
    ...(input.walletCreditCents ? { walletCreditCents: input.walletCreditCents } : {}),
    ...(input.groupCode ? { groupCode: input.groupCode } : {}),
    ...(input.expectedTotalCents === undefined ? {} : { expectedTotalCents: input.expectedTotalCents }),
  })).digest('hex')
}

export async function placementAttempt(key: string, buyer: Buyer, fingerprint?: string): Promise<PlacedOrder | 'conflict' | null> {
  const row = await db.selectFrom('order_idempotency')
    .innerJoin('orders', 'orders.id', '=', 'order_idempotency.order_id')
    .where('idempotency_key', '=', KEY_PREFIX + key)
    .select(['orders.id', 'orders.customer_id', 'orders.tracking_token', 'orders.currency', 'order_idempotency.request_fingerprint', 'order_idempotency.receipt'])
    .executeTakeFirst()

  if (!row)
    return null

  const owners = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!owners.includes(Number(row.customer_id))
    || typeof row.receipt !== 'string' || typeof row.tracking_token !== 'string' || !row.tracking_token
    || (fingerprint !== undefined && row.request_fingerprint !== fingerprint))
    return 'conflict'

  const receipt = JSON.parse(row.receipt) as Receipt
  return { ...receipt, ok: true, orderId: Number(row.id), trackingToken: row.tracking_token, currency: String(row.currency ?? 'usd'), replayed: true }
}

/** Call from the same write transaction as the order, lines and ledger. */
export async function savePlacementAttempt(key: string, requestFingerprint: string, order: PlacedOrder): Promise<void> {
  const { orderId, fulfilment, pricing, scheduledFor, timeZone, walletPaymentExpiresAt } = order
  await db.insertInto('order_idempotency').values({
    idempotency_key: KEY_PREFIX + key,
    order_id: orderId,
    request_fingerprint: requestFingerprint,
    receipt: JSON.stringify({ fulfilment, pricing, scheduledFor, timeZone, walletPaymentExpiresAt } satisfies Receipt),
  }).execute()
}
