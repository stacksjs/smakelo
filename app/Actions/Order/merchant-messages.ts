import { db } from '@stacksjs/database/runtime'
import type { Buyer } from './photos'
import { buyerOrder } from './photos'
import { cleanMessage, MESSAGE_LIMIT, MESSAGE_MAX_LENGTH, MESSAGE_WINDOW_MS } from './messages'
import { publishTrackingChange } from './tracking-stream'

/**
 * Direct buyer-to-kitchen order messaging for active orders (allergy questions,
 * item substitutions, special prep requests) kept distinct from the courier
 * handoff thread.
 */

export interface KitchenChatMessage {
  id: number
  mine: boolean
  sender: 'buyer' | 'merchant'
  body: string
  at: string
}

export interface KitchenChatThread {
  open: boolean
  messages: KitchenChatMessage[]
}

const KITCHEN_CHAT_STATUSES = ['PENDING', 'PROCESSING', 'SHIPPED']

function isoTimestamp(value: unknown): string {
  const text = String(value ?? '')
  const parsed = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString()
}

async function loadThread(orderId: number, viewerSide: 'buyer' | 'merchant', open: boolean): Promise<KitchenChatThread> {
  const otherSide = viewerSide === 'buyer' ? 'merchant' : 'buyer'

  await db.updateTable('kitchen_messages' as never)
    .set({ read_at: new Date().toISOString() } as never)
    .where('order_id' as never, '=', orderId as never)
    .where('sender' as never, '=', otherSide as never)
    .where('read_at' as never, 'is', null as never)
    .execute()

  const rows = await db.selectFrom('kitchen_messages' as never)
    .where('order_id' as never, '=', orderId as never)
    .orderBy('id' as never)
    .select(['id', 'sender', 'body', 'created_at'] as never)
    .execute() as unknown as Array<{ id: number, sender: string, body: string, created_at: unknown }>

  return {
    open,
    messages: rows.slice(-60).map(row => ({
      id: Number(row.id),
      mine: row.sender === viewerSide,
      sender: row.sender === 'merchant' ? 'merchant' : 'buyer',
      body: String(row.body),
      at: isoTimestamp(row.created_at),
    })),
  }
}

async function postMessage(orderId: number, sender: 'buyer' | 'merchant', body: unknown): Promise<{ ok: true } | { ok: false, status: 422 | 429, reason: string }> {
  const text = cleanMessage(body)
  if (!text)
    return { ok: false, status: 422, reason: 'Write a message first.' }
  if (text.length > MESSAGE_MAX_LENGTH)
    return { ok: false, status: 422, reason: `Messages must be ${MESSAGE_MAX_LENGTH} characters or less.` }

  const since = new Date(Date.now() - MESSAGE_WINDOW_MS).toISOString().replace('T', ' ').slice(0, 19)
  const recent = await db.selectFrom('kitchen_messages' as never)
    .where('order_id' as never, '=', orderId as never)
    .where('sender' as never, '=', sender as never)
    .where('created_at' as never, '>=', since as never)
    .select(['id'] as never)
    .execute() as unknown[]
  if (recent.length >= MESSAGE_LIMIT)
    return { ok: false, status: 429, reason: 'Slow down a moment before sending another message.' }

  await db.insertInto('kitchen_messages' as never).values({
    uuid: crypto.randomUUID(),
    order_id: orderId,
    sender,
    body: text,
  } as never).executeTakeFirst()

  return { ok: true }
}

export async function buyerKitchenThread(token: string, buyer: Buyer): Promise<{ ok: true, data: KitchenChatThread } | { ok: false, status: 404, reason: string }> {
  const order = await buyerOrder(token, buyer)
  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }
  const open = KITCHEN_CHAT_STATUSES.includes(String(order.status))
  return { ok: true, data: await loadThread(Number(order.id), 'buyer', open) }
}

export async function sendBuyerKitchenMessage(token: string, buyer: Buyer, body: unknown): Promise<{ ok: true, data: KitchenChatThread } | { ok: false, status: 404 | 409 | 422 | 429, reason: string }> {
  const order = await buyerOrder(token, buyer)
  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }
  if (!KITCHEN_CHAT_STATUSES.includes(String(order.status)))
    return { ok: false, status: 409, reason: 'Kitchen messaging closes once the order leaves the restaurant.' }

  const posted = await postMessage(Number(order.id), 'buyer', body)
  if (!posted.ok)
    return posted

  await publishTrackingChange(Number(order.id))
  return { ok: true, data: await loadThread(Number(order.id), 'buyer', true) }
}

export async function merchantKitchenThread(businessSlug: string, orderId: number): Promise<{ ok: true, data: KitchenChatThread } | { ok: false, status: 404, reason: string }> {
  const order = await db.selectFrom('orders')
    .innerJoin('businesses', 'businesses.id', '=', 'orders.business_id')
    .where('orders.id', '=', orderId)
    .where('businesses.slug', '=', businessSlug)
    .select(['orders.id', 'orders.status'])
    .executeTakeFirst() as { id: number, status: string } | undefined

  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }

  return { ok: true, data: await loadThread(Number(order.id), 'merchant', KITCHEN_CHAT_STATUSES.includes(String(order.status))) }
}

export async function sendMerchantKitchenMessage(businessSlug: string, orderId: number, body: unknown): Promise<{ ok: true, data: KitchenChatThread } | { ok: false, status: 404 | 409 | 422 | 429, reason: string }> {
  const order = await db.selectFrom('orders')
    .innerJoin('businesses', 'businesses.id', '=', 'orders.business_id')
    .where('orders.id', '=', orderId)
    .where('businesses.slug', '=', businessSlug)
    .select(['orders.id', 'orders.status'])
    .executeTakeFirst() as { id: number, status: string } | undefined

  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }
  if (!KITCHEN_CHAT_STATUSES.includes(String(order.status)))
    return { ok: false, status: 409, reason: 'Order is no longer active in the kitchen.' }

  const posted = await postMessage(Number(order.id), 'merchant', body)
  if (!posted.ok)
    return posted

  await publishTrackingChange(Number(order.id))
  return { ok: true, data: await loadThread(Number(order.id), 'merchant', true) }
}
