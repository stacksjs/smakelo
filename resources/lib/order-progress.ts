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
}

type Say = (key: string, english: string) => string

const CLOSED = ['CANCELLED', 'REFUNDED']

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

/** Whole minutes from now to an instant, never negative. */
function minutesUntil(instant: string, now: number): number {
  return Math.max(0, Math.round((Date.parse(instant) - now) / 60_000))
}

export function orderProgress(order: TrackedOrder, say: Say, now = Date.now(), locale?: string): OrderProgress {
  const cancelled = CLOSED.includes(order.status)
  const stages = stagesFor(order.orderType, say)
  // A table order is brought out, not handed over a counter: 'SHIPPED' there is still the kitchen's.
  const status = order.orderType === 'DINE_IN' && order.status === 'SHIPPED' ? 'PROCESSING' : order.status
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

  let minutes = ''
  if (showArrival) {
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
    arrival: window ? verb.replace('{window}', window) : '',
    window,
    minutes,
    finished,
    cancelled,
  }
}

/** The orders worth showing as "in progress": everything that has not ended. */
export const LIVE_STATUSES = ['PENDING', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY']
