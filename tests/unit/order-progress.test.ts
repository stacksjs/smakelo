import { describe, expect, test } from 'bun:test'
import { orderActivity, orderActivityEnd, trackingLink } from '../../resources/lib/order-activity'
import { orderHistorySchedule, orderHistoryStatus, orderProgress } from '../../resources/lib/order-progress'
import { placedOrderDate } from '../../resources/lib/order-time'

/** English, as a page with no strings would say it. */
const say = (_key: string, english: string) => english
const now = Date.parse('2026-11-29T19:20:00Z')

function delivery(overrides: Record<string, unknown> = {}): any {
  return {
    status: 'PROCESSING',
    orderType: 'DELIVERY',
    timeZone: 'America/Los_Angeles',
    arrival: { earliest: '2026-11-29T20:09:00.000Z', latest: '2026-11-29T20:36:00.000Z' },
    deliveryIssue: null,
    stop: null,
    business: { name: 'Lupes Burritos', slug: 'lupes-burritos' },
    delivery: { editable: true },
    ...overrides,
  }
}

describe('where an order is', () => {
  test('a delivery being cooked: the headline, the window and the second of five segments', () => {
    const progress = orderProgress(delivery(), say, now)

    expect(progress.headline).toBe('Preparing your order…')
    expect(progress.arrival).toBe('Arrives 12:09-12:36 PM')
    expect(progress.minutes).toBe('49-76 min')
    expect(progress.step).toBe(2)
    expect(progress.stages.map(stage => [stage.done, stage.current])).toEqual([[true, false], [true, true], [false, false], [false, false], [false, false]])
    expect(progress.finished).toBe(false)
  })

  test('a pickup has four stages, is ready and not arriving, and stops promising a time once it waits on the counter', () => {
    const cooking = orderProgress(delivery({ orderType: 'PICKUP' }), say, now)
    const waiting = orderProgress(delivery({ orderType: 'PICKUP', status: 'SHIPPED' }), say, now)

    expect(cooking.stages.length).toBe(4)
    expect(cooking.arrival).toBe('Ready 12:09-12:36 PM')
    expect(waiting.headline).toBe('Ready for pickup')
    expect(waiting.arrival).toBe('')
    expect(waiting.minutes).toBe('')
  })

  test('a table order is the kitchen\'s until it is served', () => {
    const progress = orderProgress(delivery({ orderType: 'DINE_IN', status: 'SHIPPED', arrival: null }), say, now)

    expect(progress.stages.map(stage => stage.label)).toEqual(['Order received', 'Being prepared', 'Served'])
    expect(progress.step).toBe(2)
    expect(progress.arrival).toBe('')
  })

  test('a courier at the door is said in the headline, with no window left to give', () => {
    const progress = orderProgress(delivery({ status: 'OUT_FOR_DELIVERY', stop: { type: 'dropoff', status: 'arrived' } }), say, now)

    expect(progress.headline).toBe('Your courier is here.')
    expect(progress.arrival).toBe('')
  })

  test('a window that has all but passed says so instead of counting to zero', () => {
    const progress = orderProgress(delivery({ status: 'OUT_FOR_DELIVERY' }), say, Date.parse('2026-11-29T20:35:50Z'))

    expect(progress.headline).toBe('Heading your way')
    expect(progress.minutes).toBe('Arriving now')
  })

  test('a problem with the delivery makes no promise about when', () => {
    expect(orderProgress(delivery({ deliveryIssue: 'retrying' }), say, now).arrival).toBe('')
  })

  test('delivered and cancelled orders are finished, every segment or none', () => {
    const done = orderProgress(delivery({ status: 'DELIVERED' }), say, now)
    const cancelled = orderProgress(delivery({ status: 'CANCELLED' }), say, now)

    expect(done).toMatchObject({ finished: true, headline: 'Delivered', arrival: '' })
    expect(done.stages.every(stage => stage.done && !stage.current)).toBe(true)
    expect(cancelled).toMatchObject({ finished: true, cancelled: true, headline: 'Order cancelled', step: 0 })
  })
})

describe('a buyer looking through order history', () => {
  test('cancellation and refund clear the scheduled fulfilment label', () => {
    const scheduledFor = '2026-12-03T16:00:00.000Z'
    expect(orderHistorySchedule({ status: 'CANCELLED', scheduledFor })).toBeNull()
    expect(orderHistorySchedule({ status: 'REFUNDED', scheduledFor })).toBeNull()
    expect(orderHistorySchedule({ status: 'PENDING', scheduledFor })).toBe(scheduledFor)
    expect(orderHistorySchedule({ status: 'DELIVERED', scheduledFor })).toBe(scheduledFor)
    expect(orderHistorySchedule({ status: 'PENDING' })).toBeNull()
  })

  test('shows the right short status for the fulfilment mode', () => {
    expect(orderHistoryStatus({ status: 'SHIPPED', orderType: 'PICKUP' }, say)).toBe('Ready for pickup')
    expect(orderHistoryStatus({ status: 'SHIPPED', orderType: 'DELIVERY' }, say)).toBe('Ready for the courier')
    expect(orderHistoryStatus({ status: 'SHIPPED', orderType: 'DINE_IN' }, say)).toBe('Being prepared')
    expect(orderHistoryStatus({ status: 'DELIVERED', orderType: 'PICKUP' }, say)).toBe('Picked up')
    expect(orderHistoryStatus({ status: 'DELIVERED', orderType: 'DINE_IN' }, say)).toBe('Served')
    expect(orderHistoryStatus({ status: 'CANCELLED', orderType: 'DELIVERY' }, say)).toBe('Cancelled')
    expect(orderHistoryStatus({ status: 'REFUNDED', orderType: 'DELIVERY' }, say)).toBe('Refunded')
    expect(orderHistoryStatus({ status: 'unknown', orderType: 'DELIVERY' }, say)).toBe('Status unavailable')
  })

  test('uses the order market’s date for existing UTC timestamps', () => {
    const date = { datetime: '2026-11-30T02:05:00.000Z', label: 'Nov 29, 2026' }
    expect(placedOrderDate('2026-11-30 02:05:00', 'America/Los_Angeles', 'en-US')).toEqual(date)
    expect(placedOrderDate('2026-11-30T02:05:00Z', 'America/Los_Angeles', 'en-US')).toEqual(date)
    expect(placedOrderDate(null, 'America/Los_Angeles', 'en-US')).toBeNull()
  })
})

describe('an order on the lock screen', () => {
  const code = 'abc123def456abc123def456'

  test('says what the tracking page says, in the shape Craft draws', () => {
    const order = delivery()
    const activity = orderActivity(order, orderProgress(order, say, now), code, say, now)!

    expect(activity).toMatchObject({
      activityId: `tipami:order:${code}`,
      title: 'Lupes Burritos',
      status: 'Preparing your order…',
      detail: 'Arrives 12:09-12:36 PM',
      steps: 5,
      step: 2,
      trailingText: '49-76 min',
      // The card's own link says where it came from: the page sends a delivered order on to its rating.
      deepLink: `tipami://track?code=${code}&from=activity`,
      actions: [
        { label: 'View order', deepLink: `tipami://track?code=${code}` },
        { label: 'Instructions', deepLink: `tipami://track?code=${code}&edit=delivery` },
      ],
      staleStatus: 'Open Tipami for the latest',
    })
    // Stale ten minutes after the window closes: the phone may be locked when the status changes.
    expect(activity.staleAt).toBe(Date.parse('2026-11-29T20:46:00.000Z'))
    expect(activity.trailingText!.length).toBeLessThanOrEqual(16)
    expect(activity.actions!.every(action => action.label.length <= 24)).toBe(true)
  })

  test('offers no instructions button once they can no longer be changed, or on a pickup', () => {
    const locked = delivery({ delivery: { editable: false } })
    const pickup = delivery({ orderType: 'PICKUP', delivery: null })

    expect(orderActivity(locked, orderProgress(locked, say, now), code, say, now)!.actions).toEqual([{ label: 'View order', deepLink: trackingLink(code) }])
    expect(orderActivity(pickup, orderProgress(pickup, say, now), code, say, now)).toMatchObject({ symbol: 'bag.fill', steps: 4 })
  })

  test('around the corner it says so in two tones, and its buttons reach the courier', () => {
    const near = delivery({
      status: 'OUT_FOR_DELIVERY',
      stop: { type: 'dropoff', status: 'en_route', nearby: true },
      handoff: { courier: { name: 'Rosa M.' } },
      placedAt: '2026-11-29T19:00:00.000Z',
      estimatedMinutes: 40,
    })
    const onTime = orderActivity(near, orderProgress(near, say, now), code, say, now)!

    expect(onTime).toMatchObject({
      status: 'Almost here!',
      detailAccent: 'On-time',
      detailAccentTone: 'positive',
      detail: 'Arriving now',
      trailingText: 'Now',
      step: 4,
      actions: [
        { label: 'Call', deepLink: `tipami://track?code=${code}&call=1` },
        { label: 'Message', deepLink: `tipami://track?code=${code}&message=1` },
      ],
    })

    // Long past what was first promised, the same line owns up to it.
    const later = Date.parse('2026-11-29T21:30:00Z')
    expect(orderActivity(near, orderProgress(near, say, later), code, say, later)).toMatchObject({ detailAccent: 'Running late', detailAccentTone: 'warning' })

    // Nobody to reach: the buttons stay the order's own.
    const alone = { ...near, handoff: { courier: null } }
    expect(orderActivity(alone, orderProgress(alone, say, now), code, say, now)!.actions![0]).toEqual({ label: 'View order', deepLink: trackingLink(code) })

    // Before the corner there is no accent to clear away later.
    const far = delivery()
    expect(orderActivity(far, orderProgress(far, say, now), code, say, now)).toMatchObject({ detailAccent: null, detailAccentTone: null })
  })

  test('ends with the order', () => {
    const done = delivery({ status: 'DELIVERED' })
    const cancelled = delivery({ status: 'CANCELLED' })

    expect(orderActivity(done, orderProgress(done, say, now), code, say, now)).toBe(null)
    expect(orderActivity(cancelled, orderProgress(cancelled, say, now), code, say, now)).toBe(null)
    // And has no last word while it is still coming.
    expect(orderActivityEnd(delivery(), orderProgress(delivery(), say, now), say, now)).toBe(null)
  })

  test('a delivery leaves when it arrived and stars to tap, for half an hour from then', () => {
    const done = delivery({ status: 'DELIVERED', rateable: true, handoff: { courier: null, deliveredAt: '2026-11-29T20:27:00.000Z' } })
    const farewell = orderActivityEnd(done, orderProgress(done, say, now), say, now, 'en')!

    expect(farewell).toEqual({
      state: {
        status: 'Order delivered at 12:27 PM',
        detail: 'Tap to rate Lupes Burritos',
        steps: 5,
        step: 5,
        stepProgress: 1,
        trailingText: 'Delivered',
        rating: { max: 5 },
      },
      dismissAt: Date.parse('2026-11-29T20:57:00.000Z'),
      timed: true,
    })
  })

  test('nothing to rate means no stars, and a cancelled order claims only what it reached', () => {
    const rated = delivery({ status: 'DELIVERED', rateable: false, handoff: { deliveredAt: '2026-11-29T20:27:00.000Z' } })
    const pickup = delivery({ status: 'DELIVERED', orderType: 'PICKUP', rateable: true, handoff: { deliveredAt: null } })
    const cancelled = delivery({ status: 'CANCELLED' })

    expect(orderActivityEnd(rated, orderProgress(rated, say, now), say, now, 'en')!.state).toMatchObject({ detail: '', rating: null })
    // A pickup was not "delivered", and with no recorded moment the half hour counts from now.
    expect(orderActivityEnd(pickup, orderProgress(pickup, say, now), say, now, 'en')).toMatchObject({
      state: { status: 'Picked up', trailingText: 'Picked up', steps: 4, step: 4, rating: { max: 5 } },
      dismissAt: now + 30 * 60_000,
      timed: false,
    })
    expect(orderActivityEnd(cancelled, orderProgress(cancelled, say, now), say, now)).toMatchObject({
      state: { status: 'Order cancelled', step: 0, rating: null, trailingText: null },
      dismissAt: now + 15 * 60_000,
      timed: false,
    })
  })
})
