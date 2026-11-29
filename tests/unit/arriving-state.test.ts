import { describe, expect, test } from 'bun:test'
import { deliveryStrings } from '../../app/Actions/Locale/delivery-strings'
import { orderProgressStrings } from '../../app/Actions/Locale/order-strings'
import { isArriving, orderProgress } from '../../resources/lib/order-progress'

/** English, as a page with no strings would say it. */
const say = (_key: string, english: string) => english

/** Ordered at 11:00 in Los Angeles, promised in 30 minutes: the first window closes at 11:45. */
function delivery(overrides: Record<string, unknown> = {}): any {
  return {
    status: 'OUT_FOR_DELIVERY',
    orderType: 'DELIVERY',
    timeZone: 'America/Los_Angeles',
    placedAt: '2026-11-29T19:00:00.000Z',
    estimatedMinutes: 30,
    scheduledFor: null,
    arrival: { earliest: '2026-11-29T19:31:00.000Z', latest: '2026-11-29T19:40:00.000Z' },
    deliveryIssue: null,
    stop: { type: 'dropoff', status: 'en_route', nearby: true },
    business: { name: 'Lupes Burritos', slug: 'lupes-burritos' },
    ...overrides,
  }
}

const onTime = Date.parse('2026-11-29T19:28:00Z')
const late = Date.parse('2026-11-29T19:58:00Z')

describe('the last minute of a delivery', () => {
  test('stops counting and says the courier is almost here', () => {
    const progress = orderProgress(delivery(), say, onTime)

    expect(progress.arriving).toBe(true)
    expect(progress.headline).toBe('Almost here!')
    expect(progress.arrival).toBe('On-time · Arriving now')
    expect(progress.minutes).toBe('Arriving now')
    expect(progress.window).toBe('')
    // Still the fourth of five segments: nothing has been handed over yet.
    expect(progress.step).toBe(4)
    expect(progress.finished).toBe(false)
  })

  test('says so when it is later than the buyer was first told', () => {
    expect(orderProgress(delivery(), say, late).arrival).toBe('Running late · Arriving now')
  })

  test('measures late against the first promise, not the window that slides to stay ahead of the clock', () => {
    // The page's own window has moved to 12:10; the first one closed at 11:45.
    const sliding = delivery({ arrival: { earliest: '2026-11-29T20:00:00.000Z', latest: '2026-11-29T20:10:00.000Z' } })

    expect(orderProgress(sliding, say, late).arrival).toBe('Running late · Arriving now')
  })

  test('an order scheduled for later is late against the time that was chosen', () => {
    const scheduled = delivery({ scheduledFor: '2026-11-29T21:00:00.000Z' })

    expect(orderProgress(scheduled, say, late).arrival).toBe('On-time · Arriving now')
  })

  test('is only a courier near the door: not one still far off, one already there, or one in trouble', () => {
    expect(isArriving(delivery())).toBe(true)
    expect(isArriving(delivery({ stop: { type: 'dropoff', status: 'en_route', nearby: false } }))).toBe(false)
    expect(isArriving(delivery({ stop: { type: 'dropoff', status: 'arrived', nearby: true } }))).toBe(false)
    expect(isArriving(delivery({ stop: { type: 'pickup', status: 'en_route', nearby: true } }))).toBe(false)
    expect(isArriving(delivery({ deliveryIssue: 'dropoff' }))).toBe(false)
    expect(isArriving(delivery({ status: 'PROCESSING' }))).toBe(false)
    expect(isArriving(delivery({ status: 'DELIVERED' }))).toBe(false)
  })

  test('leaves every other moment of the order saying what it said before', () => {
    const far = orderProgress(delivery({ stop: { type: 'dropoff', status: 'en_route', nearby: false } }), say, onTime)
    const delivered = orderProgress(delivery({ status: 'DELIVERED' }), say, onTime)

    expect(far.arriving).toBe(false)
    expect(far.headline).not.toBe('Almost here!')
    expect(far.arrival).toBe('Arrives 11:31-11:40 AM')
    expect(delivered.arriving).toBe(false)
    expect(delivered.finished).toBe(true)
  })
})

describe('the words the delivery writes in the browser', () => {
  test('are all handed to the page, with their blanks left for the script to fill', () => {
    const strings = { ...orderProgressStrings(), ...deliveryStrings() }

    expect(strings['courier_card.almost_here']).toBe('Almost here!')
    expect(strings['courier_card.on_time']).toBe('On-time')
    expect(strings['courier_card.give_moment']).toContain('{name}')
    expect(strings['delivered.thanks']).toContain('{courier}')
    expect(strings['delivered.thanks']).toContain('{place}')
    expect(strings['order_messages.unread']).toBe('{count} new')
    // A key with no translation comes back as its own name.
    for (const [key, value] of Object.entries(strings))
      expect(value, key).not.toBe(key)
  })

  test('never use a long dash', () => {
    for (const value of Object.values({ ...orderProgressStrings(), ...deliveryStrings() }))
      expect(value).not.toMatch(/[—–]/)
  })
})
