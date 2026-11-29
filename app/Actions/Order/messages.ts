import { db } from '@stacksjs/database'
import { openCourierStops } from '../Courier/console'
import { t } from '../Locale/translate'
import type { Buyer } from './photos'
import { buyerOrder } from './photos'
import { publishTrackingChange } from './tracking-stream'

/**
 * A few lines between a buyer and the courier carrying their order.
 *
 * "The gate is open." "I am at the side door." It exists for the last few
 * minutes of a delivery and for the two people in it: the buyer by their
 * tracking code and their own browser or account, the courier by the stop
 * they are serving. Once the order is handed over the thread closes, and
 * nobody else ever reads it.
 */

export interface OrderMessage {
  id: number
  /** Whether the person asking wrote it. */
  mine: boolean
  body: string
  at: string
}

export interface OrderThread {
  /** Whether a line can still be sent. */
  open: boolean
  messages: OrderMessage[]
}

export type MessageAnswer = { ok: true, data: OrderThread } | { ok: false, status: 403 | 404 | 409 | 422 | 429, reason: string }

type Side = 'buyer' | 'courier'

export const MESSAGE_MAX_LENGTH = 500

/** How many lines one side may send in `MESSAGE_WINDOW_MS`. A conversation at a door is a handful. */
export const MESSAGE_LIMIT = 12
export const MESSAGE_WINDOW_MS = 5 * 60 * 1000

/** The courier carrying an order right now, or null when nobody is. */
export async function courierCarrying(orderId: number): Promise<{ courierId: number, stopStatus: string } | null> {
  const [row] = await db.unsafe(`
    SELECT route.courier_id AS courier_id, stop.status AS stop_status
    FROM delivery_stops AS stop
    JOIN delivery_routes AS route ON route.id = stop.delivery_route_id
    WHERE stop.order_id = ? AND stop.type = 'dropoff'
      AND route.status IN ('planned', 'active') AND stop.status IN ('pending', 'en_route', 'arrived')
      AND route.courier_id IS NOT NULL
    ORDER BY route.id DESC
    LIMIT 1
  `, [orderId]).execute() as Array<{ courier_id: number, stop_status: string }>

  return row ? { courierId: Number(row.courier_id), stopStatus: String(row.stop_status) } : null
}

function timestamp(value: unknown): string {
  const text = String(value ?? '')
  // SQLite's CURRENT_TIMESTAMP is UTC without saying so.
  const parsed = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString()
}

async function thread(orderId: number, side: Side, open: boolean): Promise<OrderThread> {
  // Whatever the other side wrote has now been shown to this one.
  await db.updateTable('order_messages').set({ read_at: new Date().toISOString() } as never)
    .where('order_id', '=', orderId).where('sender', '<>', side).where('read_at', 'is', null).execute()

  const rows = await db.selectFrom('order_messages').where('order_id', '=', orderId).orderBy('id')
    .select(['id', 'sender', 'body', 'created_at']).execute() as Array<{ id: number, sender: Side, body: string, created_at: unknown }>

  return {
    open,
    messages: rows.slice(-60).map(row => ({ id: Number(row.id), mine: row.sender === side, body: String(row.body), at: timestamp(row.created_at) })),
  }
}

/** How many lines from the other side this one has not been shown yet. */
export async function unreadMessages(orderId: number, side: Side): Promise<number> {
  const rows = await db.selectFrom('order_messages').where('order_id', '=', orderId).where('sender', '<>', side)
    .where('read_at', 'is', null).select(['id']).execute() as unknown[]
  return rows.length
}

/** A line as it is kept: trimmed, with runs of blank lines folded, or empty when there is nothing to send. */
export function cleanMessage(body: unknown): string {
  return typeof body === 'string' ? body.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim() : ''
}

async function write(orderId: number, side: Side, body: unknown): Promise<{ ok: true } | { ok: false, status: 422 | 429, reason: string }> {
  const text = cleanMessage(body)
  if (!text)
    return { ok: false, status: 422, reason: t('order_messages.empty') }
  if (text.length > MESSAGE_MAX_LENGTH)
    return { ok: false, status: 422, reason: t('order_messages.too_long', { max: MESSAGE_MAX_LENGTH }) }

  const since = new Date(Date.now() - MESSAGE_WINDOW_MS).toISOString().replace('T', ' ').slice(0, 19)
  const recent = await db.selectFrom('order_messages').where('order_id', '=', orderId).where('sender', '=', side)
    .where('created_at', '>=', since).select(['id']).execute() as unknown[]
  if (recent.length >= MESSAGE_LIMIT)
    return { ok: false, status: 429, reason: t('order_messages.slow_down') }

  await db.insertInto('order_messages').values({ uuid: crypto.randomUUID(), order_id: orderId, sender: side, body: text } as never).executeTakeFirst()
  return { ok: true }
}

/** The buyer's side: by tracking code, and only for whoever placed the order. */
export async function buyerThread(token: string, buyer: Buyer): Promise<MessageAnswer> {
  const order = await buyerOrder(token, buyer)
  if (!order)
    return { ok: false, status: 404, reason: t('order_messages.no_order') }

  return { ok: true, data: await thread(Number(order.id), 'buyer', Boolean(await courierCarrying(Number(order.id)))) }
}

export async function sendBuyerMessage(token: string, buyer: Buyer, body: unknown): Promise<MessageAnswer> {
  const order = await buyerOrder(token, buyer)
  if (!order)
    return { ok: false, status: 404, reason: t('order_messages.no_order') }
  if (!await courierCarrying(Number(order.id)))
    return { ok: false, status: 409, reason: t('order_messages.closed') }

  const written = await write(Number(order.id), 'buyer', body)
  if (!written.ok)
    return written

  return { ok: true, data: await thread(Number(order.id), 'buyer', true) }
}

/** Whether an order is one of the stops this courier is serving right now. */
async function carriedBy(courierId: number, orderId: number): Promise<boolean> {
  const stops = await openCourierStops(courierId)
  return stops.some(stop => Number(stop.order_id) === orderId)
}

/** The courier's side: only for an order they are carrying. */
export async function courierThread(courierId: number, orderId: number): Promise<MessageAnswer> {
  if (!await carriedBy(courierId, orderId))
    return { ok: false, status: 404, reason: t('order_messages.no_order') }

  return { ok: true, data: await thread(orderId, 'courier', true) }
}

export async function sendCourierMessage(courierId: number, orderId: number, body: unknown): Promise<MessageAnswer> {
  if (!await carriedBy(courierId, orderId))
    return { ok: false, status: 404, reason: t('order_messages.no_order') }

  const written = await write(orderId, 'courier', body)
  if (!written.ok)
    return written

  // The buyer's tracking page is listening for changes to this order.
  await publishTrackingChange(orderId)
  return { ok: true, data: await thread(orderId, 'courier', true) }
}
