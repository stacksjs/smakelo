import { describe, expect, test } from 'bun:test'
import { orderActivity, trackingLink } from '../../resources/lib/order-activity'
import { orderProgress } from '../../resources/lib/order-progress'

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
      deepLink: `tipami://track?code=${code}`,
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

  test('ends with the order', () => {
    const done = delivery({ status: 'DELIVERED' })
    const cancelled = delivery({ status: 'CANCELLED' })

    expect(orderActivity(done, orderProgress(done, say, now), code, say, now)).toBe(null)
    expect(orderActivity(cancelled, orderProgress(cancelled, say, now), code, say, now)).toBe(null)
  })
})
