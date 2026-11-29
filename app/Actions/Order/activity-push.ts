import type { ActivityOrder } from '../../../resources/lib/order-activity-state'
import { db } from '@stacksjs/database'
import site from '../../../config/site'
import { orderActivity, orderActivityEnd } from '../../../resources/lib/order-activity-state'
import { LIVE_STATUSES, orderProgress } from '../../../resources/lib/order-progress'
import { translateFor } from '../Locale/translate'
import { trackOrder } from './api'

/**
 * Keeping an order's Live Activity current while the phone is locked.
 *
 * The app starts the activity and updates it for as long as it is open. Once
 * it is closed nothing on the phone runs, so the app leaves the activity's
 * push token here and the server takes over: when an order changes, the
 * activity is sent its whole new state through Apple.
 *
 * What it is sent is not written here. It is the same reading of the order
 * the tracking page shows (`orderProgress`) turned into the same activity the
 * app would have built (`orderActivity`), in the language the buyer was
 * reading. A lock screen that says something the page does not is worse than
 * one that has gone quiet.
 *
 * Sending itself is handed in (`ActivitySender`), so this module decides what
 * to say and to whom, and never opens a connection.
 */

/** A token is hex, and ActivityKit's are longer than a device's. The column holds 400. */
const TOKEN = /^[a-f\d]{64,400}$/

/** Phones following one order. More than a household's worth is not somebody following their dinner. */
const TOKENS_PER_ORDER = 4

/** The placeholders the lock screen's lines fill in themselves, left in place by the translation. */
const PLACEHOLDERS = { window: '{window}', from: '{from}', to: '{to}', time: '{time}', place: '{place}' }

/** What the activity is told: Craft's staged state, in this app's terms. */
export interface OrderActivityUpdate {
  /** `end` finishes the activity; it is the last thing an order says. */
  event: 'update' | 'end'
  state: {
    status: string
    detail?: string
    staleStatus?: string
    steps: number
    step: number
    stepProgress?: number
    trailingText?: string
    actions?: Array<{ label: string, deepLink: string }>
    /** "On-time" or "Running late", before the detail and in its own colour. */
    detailAccent?: string
    detailAccentTone?: 'positive' | 'warning'
    /** Stars in place of the bar: a delivered order asking to be rated. */
    rating?: { max: number }
  }
  /** Epoch milliseconds: when this state stops being current. */
  staleAt: number | null
  /** Epoch milliseconds, with `end`: when the finished activity leaves the lock screen. */
  dismissAt: number | null
  /** Epoch milliseconds: when this state was read. Apple shows the newest. */
  at: number
  /**
   * Whether the order moved on (another stage, the courier at the corner, the
   * end) since this phone was last told. Apple delivers those at once and
   * budgets them; a state that only counted its minutes down is not urgent.
   */
  urgent: boolean
}

/**
 * Delivers one update to one activity.
 *
 * `gone` means Apple says the activity no longer exists (a 410, or a token it
 * does not know): the token is forgotten. `delivered: false` means it did
 * not go out at all (no credentials, Apple unreachable), so the phone is
 * still owed this state and the next change sends it again.
 */
export type ActivitySender = (token: string, update: OrderActivityUpdate) => Promise<{ gone: boolean, delivered?: boolean }>

function localeOf(value: unknown): string {
  const wanted = typeof value === 'string' ? value.trim().toLowerCase().split('-')[0]! : ''
  return (site.i18n.locales as readonly string[]).includes(wanted) ? wanted : site.i18n.defaultLocale
}

/** The words of the lock screen, in one language, falling back to the English the caller names. */
function sayIn(locale: string): (key: string, english: string) => string {
  return (key, english) => {
    const text = translateFor(key, locale, PLACEHOLDERS)
    return text && text !== key ? text : english
  }
}

/**
 * Keep a token for an order's activity.
 *
 * The tracking code says which order, as it does for the page the activity
 * mirrors: whoever can follow the order can have it on their lock screen. A
 * token already known is kept and brought up to date, since the app sends it
 * again on every visit, and an order that has ended keeps none.
 */
export async function registerActivityToken(trackingToken: string, body: any): Promise<{ ok: true } | { ok: false, status: number, reason: string }> {
  const order = /^[a-f0-9]{24}$/.test(trackingToken)
    ? await db.selectFrom('orders').where('tracking_token', '=', trackingToken).select(['id', 'status']).executeTakeFirst() as { id: number, status: string } | undefined
    : undefined
  if (!order)
    return { ok: false, status: 404, reason: 'No order with that tracking code.' }

  const orderId = Number(order.id)
  if (!LIVE_STATUSES.includes(String(order.status))) {
    await forgetActivityTokens(orderId)
    return { ok: false, status: 409, reason: 'That order has ended.' }
  }

  // `pushToken`, not `token`: the route's own `{token}` is the tracking code,
  // and the router folds path parameters into the body it hands over.
  const token = typeof body?.pushToken === 'string' ? body.pushToken.trim().toLowerCase() : ''
  if (!TOKEN.test(token) || token.length % 2 !== 0)
    return { ok: false, status: 422, reason: 'That is not a Live Activity token.' }

  const locale = localeOf(body?.locale)
  const known = await db.selectFrom('order_activity_tokens')
    .where('order_id', '=', orderId).where('token', '=', token).select(['id']).executeTakeFirst() as { id: number } | undefined

  if (known) {
    await db.updateTable('order_activity_tokens').set({ locale, updated_at: timestamp() } as never)
      .where('id', '=', Number(known.id)).execute()
    return { ok: true }
  }

  await db.insertInto('order_activity_tokens').values({
    uuid: crypto.randomUUID(), order_id: orderId, token, locale,
  } as never).executeTakeFirst()

  // Apple replaces a token now and then and the old one is never heard of
  // again until a send to it fails. The newest few are the live ones.
  const rows = await db.selectFrom('order_activity_tokens').where('order_id', '=', orderId)
    .select(['id']).orderBy('id', 'desc').execute() as Array<{ id: number }>
  const surplus = rows.slice(TOKENS_PER_ORDER).map(row => Number(row.id))
  if (surplus.length > 0)
    await db.deleteFrom('order_activity_tokens').where('id', 'in', surplus).execute()

  return { ok: true }
}

export async function forgetActivityTokens(orderId: number): Promise<void> {
  await db.deleteFrom('order_activity_tokens').where('order_id', '=', orderId).execute()
}

function timestamp(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ')
}

/**
 * Whether the delivery details can still be corrected, from the public reading.
 *
 * The page asks the server as the buyer. Nobody is asking here, so this reads
 * the same facts the public snapshot carries: a delivery, still live, with no
 * courier at the door yet. The button it decides only opens the tracking
 * page, which checks again for whoever tapped it.
 */
function stillEditable(order: ActivityOrder): boolean {
  return order.orderType === 'DELIVERY' && Boolean(order.delivery)
    && LIVE_STATUSES.includes(order.status) && order.stop?.status !== 'arrived'
}

/**
 * What an order's activity should say now, in one language.
 *
 * Null when there is nothing to say: no such order, or one that never had a
 * stage to show. A pushed state replaces the whole of the last one, so only
 * what this state has is sent, and what it lacks is gone from the lock screen.
 */
export function orderActivityUpdate(order: ActivityOrder, code: string, locale: string, now = Date.now()): OrderActivityUpdate | null {
  const say = sayIn(locale)
  const progress = orderProgress(order, say, now, locale)

  const farewell = orderActivityEnd(order, progress, say, now, locale)
  if (farewell) {
    const last = farewell.state
    return {
      event: 'end',
      state: {
        status: last.status,
        ...(last.detail ? { detail: last.detail } : {}),
        steps: last.steps,
        step: last.step,
        stepProgress: last.stepProgress,
        ...(last.trailingText ? { trailingText: last.trailingText } : {}),
        ...(last.rating ? { rating: last.rating } : {}),
      },
      staleAt: null,
      // Never in the past: Apple reads that as "at once", which is what it means.
      dismissAt: Math.max(farewell.dismissAt, now),
      at: now,
      urgent: true,
    }
  }

  const activity = orderActivity({ ...order, delivery: { editable: stillEditable(order) } }, progress, code, say, now)
  if (!activity)
    return null

  return {
    event: 'update',
    state: {
      status: String(activity.status),
      ...(activity.detail ? { detail: activity.detail } : {}),
      ...(activity.detailAccent ? { detailAccent: activity.detailAccent, detailAccentTone: activity.detailAccentTone ?? 'positive' } : {}),
      ...(activity.staleStatus ? { staleStatus: activity.staleStatus } : {}),
      steps: activity.steps,
      step: activity.step,
      ...(activity.stepProgress == null ? {} : { stepProgress: activity.stepProgress }),
      ...(activity.trailingText ? { trailingText: activity.trailingText } : {}),
      ...(activity.actions?.length ? { actions: activity.actions } : {}),
    },
    staleAt: activity.staleAt ?? null,
    dismissAt: null,
    at: now,
    urgent: true,
  }
}

/** What a phone was last told, read back from its row. Anything unreadable is "nothing yet". */
function lastTold(value: unknown): OrderActivityUpdate['state'] | null {
  try {
    const state = typeof value === 'string' && value ? JSON.parse(value) : null
    return state && typeof state.status === 'string' ? state : null
  }
  catch {
    return null
  }
}

/**
 * Tell every phone following an order where it is now.
 *
 * Run from a job, never from the request that changed the order: Apple may
 * take seconds to answer, and an order must not wait on a lock screen. An
 * order with nobody following costs one query. A phone that already shows
 * this state is not told it again. A token Apple no longer knows is dropped,
 * and an order that has ended says so once and keeps no tokens.
 */
export async function pushOrderActivity(orderId: number, send: ActivitySender, now = Date.now()): Promise<{ sent: number, removed: number, ended: boolean }> {
  const outcome = { sent: 0, removed: 0, ended: false }
  const tokens = await db.selectFrom('order_activity_tokens').where('order_id', '=', orderId)
    .select(['id', 'token', 'locale', 'last_state']).orderBy('id').execute() as Array<{ id: number, token: string, locale: string | null, last_state: string | null }>
  if (tokens.length === 0)
    return outcome

  const order = await db.selectFrom('orders').where('id', '=', orderId).select(['tracking_token']).executeTakeFirst() as { tracking_token: string | null } | undefined
  const code = String(order?.tracking_token ?? '')
  const tracked = code ? await trackOrder(code) : null
  if (!tracked) {
    await forgetActivityTokens(orderId)
    return { ...outcome, removed: tokens.length }
  }

  const updates = new Map<string, OrderActivityUpdate | null>()
  const gone: number[] = []

  for (const row of tokens) {
    const locale = localeOf(row.locale)
    if (!updates.has(locale))
      updates.set(locale, orderActivityUpdate(tracked as ActivityOrder, code, locale, now))
    const update = updates.get(locale)
    if (!update)
      continue

    const ending = update.event === 'end'
    const told = lastTold(row.last_state)
    const saying = JSON.stringify(update.state)
    // The same words as last time are not news, unless they are the last ones.
    if (!ending && told && JSON.stringify(told) === saying)
      continue

    try {
      const answer = await send(row.token, { ...update, urgent: ending || !told || told.status !== update.state.status })
      outcome.sent += 1
      if (answer.gone)
        gone.push(Number(row.id))
      else if (answer.delivered !== false && !ending)
        await db.updateTable('order_activity_tokens').set({ last_state: saying } as never).where('id', '=', Number(row.id)).execute()
    }
    catch {
      // One phone that cannot be reached is no reason to skip the next.
    }
    outcome.ended ||= ending
  }

  if (outcome.ended) {
    await forgetActivityTokens(orderId)
    outcome.removed = tokens.length
  }
  else if (gone.length > 0) {
    await db.deleteFrom('order_activity_tokens').where('id', 'in', gone).execute()
    outcome.removed = gone.length
  }

  return outcome
}
