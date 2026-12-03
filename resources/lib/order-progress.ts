import { arrivalWindow } from '../../app/Actions/Order/arrival-window'
import { timeWindowLabel } from './order-time'

/**
 * Where an order is, said the same way everywhere it is said.
 *
 * The tracking page, the card on the home page and the Live Activity on the
 * lock screen all answer one question: what is happening to my order, and when
 * will I have it. Three answers worked out three times would disagree the
 * first time one of them was changed, so the stages, the headline and the
 * arrival line come from here.
 */

export interface TrackedOrder {
  status: string
  orderType: string
  timeZone: string
  arrival?: { earliest: string, latest: string } | null
  deliveryIssue?: string | null
  stop?: { type?: string, status?: string, nearby?: boolean, etaAt?: unknown } | null
  business?: { name: string, slug: string } | null
  /** What the first promise was made from, to say whether a courier at the corner is on time. */
  placedAt?: unknown
  estimatedMinutes?: number
  scheduledFor?: string | null
}

export interface OrderStage {
  status: string
  /** The short name of the stage, for the list of them. */
  label: string
  /** What the page says in large type while the order is at this stage. */
  headline: string
}

export interface OrderProgress {
  stages: Array<OrderStage & { done: boolean, current: boolean }>
  /** 1-based, for anything that counts segments. Zero before the first stage is known. */
  step: number
  headline: string
  /** "Arrives 12:09-12:36 PM", or empty when there is nothing honest to say. */
  arrival: string
  /** The same window without the verb, for a space that only fits the time. */
  window: string
  /** Minutes until the window opens and closes: "49-76 min". Empty once it is here. */
  minutes: string
  finished: boolean
  cancelled: boolean
  /** The courier is around the corner: the page says "Almost here!" and stops counting minutes. */
  arriving: boolean
  /** Arriving, and later than first promised. Said nowhere before the courier is close. */
  late: boolean
}

type Say = (key: string, english: string) => string

const CLOSED = ['CANCELLED', 'REFUNDED']
type OrderStageInput = Pick<TrackedOrder, 'status' | 'orderType'>

function stageStatus(order: OrderStageInput): string {
  // A shipped table order is still with the kitchen until it is served.
  return order.orderType === 'DINE_IN' && order.status === 'SHIPPED' ? 'PROCESSING' : order.status
}

function stagesFor(orderType: string, say: Say): OrderStage[] {
  const received = { status: 'PENDING', label: say('status.pending', 'Order received'), headline: say('status.pending', 'Order received') }
  const preparing = { status: 'PROCESSING', label: say('status.processing', 'Being prepared'), headline: say('tracking.preparing', 'Preparing your order…') }

  if (orderType === 'PICKUP') {
    return [
      received,
      preparing,
      { status: 'SHIPPED', label: say('tracking.pickup_ready', 'Ready for pickup'), headline: say('tracking.pickup_ready', 'Ready for pickup') },
      { status: 'DELIVERED', label: say('tracking.picked_up', 'Picked up'), headline: say('tracking.picked_up', 'Picked up') },
    ]
  }

  if (orderType === 'DINE_IN') {
    return [received, preparing, { status: 'DELIVERED', label: say('tracking.served', 'Served'), headline: say('tracking.served', 'Served') }]
  }

  return [
    received,
    preparing,
    { status: 'SHIPPED', label: say('tracking.courier_ready', 'Ready for the courier'), headline: say('tracking.courier_ready', 'Ready for the courier') },
    { status: 'OUT_FOR_DELIVERY', label: say('status.out_for_delivery', 'On the way'), headline: say('tracking.heading_your_way', 'Heading your way') },
    { status: 'DELIVERED', label: say('status.delivered', 'Delivered'), headline: say('status.delivered', 'Delivered') },
  ]
}

export function orderHistoryStatus(order: OrderStageInput, say: Say): string {
  if (order.status === 'REFUNDED')
    return say('status.refunded', 'Refunded')
  if (order.status === 'CANCELLED')
    return say('status.cancelled', 'Cancelled')

  return stagesFor(order.orderType, say).find(stage => stage.status === stageStatus(order))?.label
    ?? say('status.unavailable', 'Status unavailable')
}

export function orderHistorySchedule(order: Pick<TrackedOrder, 'status' | 'scheduledFor'>): string | null {
  return CLOSED.includes(order.status) ? null : order.scheduledFor ?? null
}

/**
 * Whether the courier is close enough that minutes have stopped meaning anything.
 *
 * On the way, near the door, not yet at it, and with nothing gone wrong.
 */
export function isArriving(order: TrackedOrder): boolean {
  return order.status === 'OUT_FOR_DELIVERY' && order.stop?.type === 'dropoff' && Boolean(order.stop.nearby)
    && order.stop.status !== 'arrived' && !order.deliveryIssue
}

/**
 * Whether an order is later than it was first said to be.
 *
 * Measured against the window the buyer was given when they ordered, not the
 * one on the page now: that one moves to stay ahead of the clock, so nothing
 * would ever be late by it.
 */
function runningLate(order: TrackedOrder, now: number): boolean {
  const promised = arrivalWindow({
    orderType: order.orderType,
    placedAt: order.placedAt,
    estimatedMinutes: Number(order.estimatedMinutes ?? 0),
    scheduledFor: order.scheduledFor ?? null,
    etaAt: null,
    // The window as it was at the start: read from long before, nothing slides.
    now: new Date(0),
  })
  return promised !== null && now > Date.parse(promised.latest)
}

/** Whole minutes from now to an instant, never negative. */
function minutesUntil(instant: string, now: number): number {
  return Math.max(0, Math.round((Date.parse(instant) - now) / 60_000))
}

export function orderProgress(order: TrackedOrder, say: Say, now = Date.now(), locale?: string): OrderProgress {
  const cancelled = CLOSED.includes(order.status)
  const stages = stagesFor(order.orderType, say)
  const status = stageStatus(order)
  const reached = stages.findIndex(stage => stage.status === status)
  const finished = cancelled || status === 'DELIVERED'
  const here = order.stop?.type === 'dropoff' && order.stop.status === 'arrived' && !order.deliveryIssue

  let headline = stages[reached]?.headline ?? ''
  if (cancelled)
    headline = say('tracking.cancelled_title', 'Order cancelled')
  else if (here && status === 'OUT_FOR_DELIVERY')
    headline = say('tracking.courier_arrived', 'Your courier is here.')

  const showArrival = Boolean(order.arrival) && !finished && !here && !order.deliveryIssue
    // Food waiting on a counter has no "arrives".
    && !(order.orderType === 'PICKUP' && status === 'SHIPPED')
  const window = showArrival ? timeWindowLabel(order.arrival!.earliest, order.arrival!.latest, order.timeZone, locale) : ''
  const verb = order.orderType === 'PICKUP' ? say('tracking.ready_window', 'Ready {window}') : say('tracking.arrives_window', 'Arrives {window}')

  const arriving = !finished && isArriving(order)
  const late = arriving && runningLate(order, now)
  if (arriving)
    headline = say('courier_card.almost_here', 'Almost here!')

  let minutes = ''
  if (arriving) {
    minutes = say('tracking.arriving_now', 'Arriving now')
  }
  else if (showArrival) {
    const from = minutesUntil(order.arrival!.earliest, now)
    const to = minutesUntil(order.arrival!.latest, now)
    minutes = to < 1
      ? say('tracking.arriving_now', 'Arriving now')
      : say('tracking.minutes_range', '{from}-{to} min').replace('{from}', String(Math.min(from, to))).replace('{to}', String(to))
  }

  return {
    stages: stages.map((stage, index) => ({ ...stage, done: reached >= index, current: reached === index && !finished })),
    step: reached + 1,
    headline,
    arrival: arriving
      ? `${late ? say('courier_card.running_late', 'Running late') : say('courier_card.on_time', 'On-time')} · ${minutes}`
      : window ? verb.replace('{window}', window) : '',
    window: arriving ? '' : window,
    minutes,
    finished,
    cancelled,
    arriving,
    late,
  }
}

/** The orders worth showing as "in progress": everything that has not ended. */
export const LIVE_STATUSES = ['PENDING', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY']
