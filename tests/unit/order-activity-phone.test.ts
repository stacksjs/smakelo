import type { OrderActivityFarewell, OrderActivityOptions } from '../../resources/lib/order-activity-state'
import { beforeEach, describe, expect, mock, test } from 'bun:test'

/*
 * An order's Live Activity, from the phone's side.
 *
 * `order-activity-state.ts` decides what the lock screen says and is tested
 * as plain data. This is the part that talks to the phone: which activity a
 * page ends, on what state, and for how long that state stays. The phone is
 * a fake that writes down what it was asked, standing where Craft's bridge
 * stands in the app.
 */

interface Call { name: string, id?: string, state?: Record<string, unknown> }

const calls: Call[] = []
let running: Array<{ id: string, activityId: string, title: string }> = []

const bridge = {
  isAvailable: async () => true,
  list: async () => running.map(activity => ({ ...activity })),
  start: async (options: OrderActivityOptions) => {
    const id = `native-${options.activityId}`
    running.push({ id, activityId: options.activityId, title: options.title })
    calls.push({ name: 'start', id, state: options as never })
    return { id }
  },
  update: async (id: string, state: Record<string, unknown>) => {
    calls.push({ name: 'update', id, state })
  },
  end: async (id: string, state?: Record<string, unknown>) => {
    // Ended activities leave the list even while their last word is on screen.
    running = running.filter(activity => activity.id !== id)
    calls.push(state ? { name: 'end', id, state } : { name: 'end', id })
  },
  pushToken: async () => null,
}

// A module mock is the whole process's, so everything else the package
// exports stays as it is for whichever test file runs next.
const mobile = await import('@stacksjs/mobile')

mock.module('@stacksjs/mobile', () => ({
  ...mobile,
  craftRoot: () => ({ platform: 'ios', liveActivity: bridge }),
  hasNativeMobileHost: () => true,
  whenBridgeReady: async () => true,
}))

const { finishOrderActivity, orderActivityId, settleOrderActivities, syncOrderActivity } = await import('../../resources/lib/order-activity')

const CODE = 'abc123def456abc123def456'

function live(code = CODE): OrderActivityOptions {
  return {
    activityId: orderActivityId(code),
    title: 'Lupes Burritos',
    status: 'Heading your way',
    detail: 'Arrives 12:09-12:36 PM',
    steps: 5,
    step: 4,
    stepProgress: 0.5,
    trailingText: '12 min',
    actions: [{ label: 'View order', deepLink: `tipami://track?code=${code}` }],
  }
}

function delivered(minutesAgo: number, now: number): OrderActivityFarewell {
  return {
    state: { status: 'Order delivered at 12:27 PM', detail: 'Tap to rate Lupes Burritos', steps: 5, step: 5, stepProgress: 1, trailingText: 'Delivered', rating: { max: 5 } },
    dismissAt: now - minutesAgo * 60_000 + 30 * 60_000,
    timed: true,
  }
}

beforeEach(async () => {
  // Whatever an earlier test left held or running.
  await syncOrderActivity(null)
  calls.length = 0
  running = []
})

describe('an order ending on the lock screen', () => {
  test('the page that watched it end leaves its last word for what remains of the half hour', async () => {
    const now = Date.now()
    await syncOrderActivity(live())
    await finishOrderActivity(CODE, delivered(5, now))

    const ending = calls.at(-1)!
    expect(ending.name).toBe('end')
    expect(ending.id).toBe(`native-${orderActivityId(CODE)}`)
    expect(ending.state).toMatchObject({
      status: 'Order delivered at 12:27 PM',
      detail: 'Tap to rate Lupes Burritos',
      rating: { max: 5 },
      // What the live state had and the ending has not is cleared, not left behind.
      actions: null,
      detailAccent: null,
      staleAt: null,
    })
    // Twenty-five minutes left of thirty, give or take the test's own milliseconds.
    expect(ending.state!.dismissAfterSeconds).toBeGreaterThan(25 * 60 - 5)
    expect(ending.state!.dismissAfterSeconds).toBeLessThanOrEqual(25 * 60)

    // Finished once: reading the delivered order again must not end it a second time and clear the screen.
    await finishOrderActivity(CODE, delivered(5, now))
    expect(calls.filter(call => call.name === 'end').length).toBe(1)
  })

  test('a page opened afterwards finds the activity an earlier visit left', async () => {
    const now = Date.now()
    running = [{ id: 'left-behind', activityId: orderActivityId(CODE), title: 'Lupes Burritos' }]

    await finishOrderActivity(CODE, delivered(10, now))

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ name: 'end', id: 'left-behind', state: { rating: { max: 5 } } })
  })

  test('long after the delivery it only clears', async () => {
    running = [{ id: 'yesterday', activityId: orderActivityId(CODE), title: 'Lupes Burritos' }]

    await finishOrderActivity(CODE, delivered(12 * 60, Date.now()))

    expect(calls).toEqual([{ name: 'end', id: 'yesterday' }])
  })

  test('an ending with no recorded moment lingers only for whoever saw it happen', async () => {
    const cancelled: OrderActivityFarewell = {
      state: { status: 'Order cancelled', detail: '', steps: 5, step: 2, stepProgress: 1, trailingText: null, rating: null },
      dismissAt: Date.now() + 15 * 60_000,
      timed: false,
    }

    // Watched: fifteen minutes to notice.
    await syncOrderActivity(live())
    await finishOrderActivity(CODE, cancelled)
    expect(calls.at(-1)).toMatchObject({ name: 'end', state: { status: 'Order cancelled', rating: null } })

    // Found later: nobody knows when it was cancelled, so it does not start a new quarter of an hour.
    calls.length = 0
    running = [{ id: 'stray', activityId: orderActivityId(CODE), title: 'Lupes Burritos' }]
    await finishOrderActivity(CODE, cancelled)
    expect(calls).toEqual([{ name: 'end', id: 'stray' }])
  })

  test('the home page settles other orders\' activities and leaves the one it follows, and live ones, alone', async () => {
    const now = Date.now()
    const followed = 'f'.repeat(24)
    const done = 'd'.repeat(24)
    const stillLive = 'e'.repeat(24)
    const gone = '0'.repeat(24)
    running = [
      { id: 'n-followed', activityId: orderActivityId(followed), title: 'A' },
      { id: 'n-done', activityId: orderActivityId(done), title: 'B' },
      { id: 'n-live', activityId: orderActivityId(stillLive), title: 'C' },
      { id: 'n-gone', activityId: orderActivityId(gone), title: 'D' },
      // Another feature's activity is not this module's to end.
      { id: 'n-other', activityId: 'tipami:booking:42', title: 'E' },
    ]
    const asked: string[] = []

    await settleOrderActivities(followed, async (code) => {
      asked.push(code)
      if (code === done)
        return delivered(3, now)
      // No such order any more: clear it. Still on its way: leave it.
      return code === gone ? null : undefined
    })

    expect(asked.sort()).toEqual([gone, done, stillLive].sort())
    expect(calls.map(call => call.id).sort()).toEqual(['n-done', 'n-gone'])
    expect(calls.find(call => call.id === 'n-done')!.state).toMatchObject({ rating: { max: 5 } })
    expect(calls.find(call => call.id === 'n-gone')!.state).toBeUndefined()
    expect(running.map(activity => activity.id).sort()).toEqual(['n-followed', 'n-live', 'n-other'])
  })
})
