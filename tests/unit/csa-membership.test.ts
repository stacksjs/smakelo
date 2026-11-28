import { describe, expect, test } from 'bun:test'
import { marketplacePackingHolds, packCsaBoxes } from '../../app/Actions/Csa/boxes'
import { join, membershipsFor, plansFor, seasonFor, setMembershipState, updateMembershipAddress } from '../../app/Actions/Csa/membership'
import { advanceOrder, boardFor } from '../../app/Actions/Merchant/board'
import { updateFulfilment } from '../../app/Actions/Merchant/manage'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/**
 * Joining and leaving a farm share.
 *
 * A subscription rather than an order: it recurs, it can be paused, and the
 * only identity behind it is a browser token. That last part is why the
 * ownership checks here matter more than they look - `setMembershipState`
 * takes a subscription id from a request, and without checking whose it is,
 * anybody could pause or cancel anybody's box by counting upwards.
 *
 * `nextPackingDay` already has tests in csa.test.ts, which is where the
 * calendar arithmetic lives. This is the half that reads and writes rows.
 */

const database = refreshDatabase()

/** A visitor token has to look like one; see Visitor/identity.ts. */
const VISITOR = 'aaaabbbbccccdddd'
const SOMEBODY_ELSE = 'eeeeffffgggghhhh'

function seedFarm(plan: Record<string, unknown> = {}): { businessId: number, planId: number } {
  const [marketId] = database.seed('markets', [factory.market()])
  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'a-farm',
    name: 'A Farm',
    type: 'farm',
    is_partner: 1,
    market_id: marketId,
    offers_pickup: 1,
    offers_delivery: 1,
    delivery_radius_meters: 8000,
  })])

  const [planId] = database.seed('csa_plans', [factory.csaPlan({ business_id: businessId, ...plan })])

  return { businessId, planId }
}

describe('the shares on offer', () => {
  test('are the ones a farm has open', async () => {
    const { businessId } = seedFarm({ name: 'Weekly Box' })
    database.seed('csa_plans', [factory.csaPlan({ name: 'Closed Box', business_id: businessId, is_active: 0 })])

    const plans = await plansFor('a-farm')

    expect(plans.map(plan => plan.name)).toEqual(['Weekly Box'])
  })

  test('are nothing for a farm nobody has', async () => {
    expect(await plansFor('nowhere')).toEqual([])
  })
})

describe('joining', () => {
  test('creates a membership and says when the first box comes', async () => {
    const { planId } = seedFarm()

    const result = await join({ planId, visitorToken: VISITOR, name: 'A Member', fulfilment: 'pickup' })

    expect(result.ok).toBe(true)
    expect(result.nextBoxAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    assertDatabaseHas('csa_subscriptions', { id: result.subscriptionId, status: 'active', fulfilment: 'pickup' })
  })

  test('a share that is not open cannot be joined', async () => {
    const { planId } = seedFarm({ is_active: 0 })

    const result = await join({ planId, visitorToken: VISITOR, name: 'A Member', fulfilment: 'pickup' })

    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/not open/)
    assertDatabaseCount('csa_subscriptions', 0)
  })

  test('a plan that does not exist cannot be joined', async () => {
    const result = await join({ planId: 999_999, visitorToken: VISITOR, name: 'A Member', fulfilment: 'pickup' })

    expect(result.ok).toBe(false)
    assertDatabaseCount('csa_subscriptions', 0)
  })

  test('delivery cannot be chosen from a farm that only lets you collect', async () => {
    // Most of them do not deliver. Accepting it here would promise a box to a
    // door nobody is driving to.
    const { planId } = seedFarm({ offers_delivery: 0 })

    const result = await join({ planId, visitorToken: VISITOR, name: 'A Member', fulfilment: 'delivery' })

    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/does not deliver/)
    assertDatabaseCount('csa_subscriptions', 0)
  })

  test('delivery without an address is refused', async () => {
    const { planId } = seedFarm({ offers_delivery: 1 })

    const result = await join({ planId, visitorToken: VISITOR, name: 'A Member', fulfilment: 'delivery' })

    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/Confirm your delivery address/)
  })

  test('a browser that cannot be identified gets nothing', async () => {
    // The token is the only identity here, and one that does not look like a
    // token cannot be turned into a customer to hang the membership off.
    const { planId } = seedFarm()

    const result = await join({ planId, visitorToken: 'nope', name: 'A Member', fulfilment: 'pickup' })

    expect(result.ok).toBe(false)
    assertDatabaseCount('csa_subscriptions', 0)
  })

  test('joining the same share twice is refused', async () => {
    // Two memberships means two boxes and two charges for somebody who
    // pressed the button twice.
    const { planId } = seedFarm()

    expect((await join({ planId, visitorToken: VISITOR, name: 'A Member', fulfilment: 'pickup' })).ok).toBe(true)

    const second = await join({ planId, visitorToken: VISITOR, name: 'A Member', fulfilment: 'pickup' })

    expect(second.ok).toBe(false)
    expect(second.reason).toMatch(/already a member/)
    assertDatabaseCount('csa_subscriptions', 1)
  })

  test('but rejoining after cancelling is allowed', async () => {
    // A cancelled membership is a decision that has been made and unmade;
    // refusing to let somebody come back would be a shop that locks the door
    // behind anyone who leaves.
    const { planId } = seedFarm()

    const first = await join({ planId, visitorToken: VISITOR, name: 'A Member', fulfilment: 'pickup' })
    await setMembershipState(first.subscriptionId!, VISITOR, 'cancel')

    const again = await join({ planId, visitorToken: VISITOR, name: 'A Member', fulfilment: 'pickup' })

    expect(again.ok).toBe(true)
    assertDatabaseCount('csa_subscriptions', 2)
  })

  test('two different people may join the same share', async () => {
    const { planId } = seedFarm()

    expect((await join({ planId, visitorToken: VISITOR, name: 'One', fulfilment: 'pickup' })).ok).toBe(true)
    expect((await join({ planId, visitorToken: SOMEBODY_ELSE, name: 'Two', fulfilment: 'pickup' })).ok).toBe(true)

    assertDatabaseCount('csa_subscriptions', 2)
  })
})

describe('what a member can see', () => {
  test('their own memberships and nobody else\'s', async () => {
    const { planId } = seedFarm()

    const mine = await join({ planId, visitorToken: VISITOR, name: 'One', fulfilment: 'pickup' })
    await join({ planId, visitorToken: SOMEBODY_ELSE, name: 'Two', fulfilment: 'pickup' })

    const rows = await membershipsFor(VISITOR)

    expect(rows.map(row => row.id)).toEqual([mine.subscriptionId!])
  })

  test('nothing at all for a browser that has joined nothing', async () => {
    seedFarm()

    expect(await membershipsFor(VISITOR)).toEqual([])
  })
})

describe('pausing, resuming and leaving', () => {
  async function seedMembership(): Promise<{ subscriptionId: number, planId: number }> {
    const { planId } = seedFarm()
    const result = await join({ planId, visitorToken: VISITOR, name: 'A Member', fulfilment: 'pickup' })

    return { subscriptionId: result.subscriptionId!, planId }
  }

  test('somebody else\'s membership is not yours to touch', async () => {
    // The id comes from a request and the ids are sequential. Without this
    // check, counting upwards cancels the whole farm's members one at a time.
    //
    // The other browser joins a share of its own first, so it has a customer
    // row: an unknown browser is turned away one step earlier, and this test
    // is about the ownership check rather than that one.
    const { subscriptionId, planId } = await seedMembership()
    await join({ planId, visitorToken: SOMEBODY_ELSE, name: 'Two', fulfilment: 'pickup' })

    const result = await setMembershipState(subscriptionId, SOMEBODY_ELSE, 'cancel')

    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/belongs to someone else/)
    assertDatabaseHas('csa_subscriptions', { id: subscriptionId, status: 'active' })
  })

  test('a browser that cannot be identified changes nothing', async () => {
    const { subscriptionId } = await seedMembership()

    const result = await setMembershipState(subscriptionId, 'nope', 'cancel')

    expect(result.ok).toBe(false)
    assertDatabaseHas('csa_subscriptions', { id: subscriptionId, status: 'active' })
  })

  test('pausing takes the next box off without ending the membership', async () => {
    const { subscriptionId } = await seedMembership()

    const result = await setMembershipState(subscriptionId, VISITOR, 'pause', '2026-10-01')

    expect(result.ok).toBe(true)
    assertDatabaseHas('csa_subscriptions', { id: subscriptionId, status: 'paused', paused_until: '2026-10-01', next_box_at: '' })
  })

  test('pausing needs a date that is one', async () => {
    // "until when" with no answer is a membership paused forever, which is a
    // cancellation nobody agreed to.
    const { subscriptionId } = await seedMembership()

    for (const until of ['', 'next spring', '01-10-2026']) {
      const result = await setMembershipState(subscriptionId, VISITOR, 'pause', until)

      expect(result.ok).toBe(false)
      expect(result.reason).toMatch(/A date, please/)
    }

    assertDatabaseHas('csa_subscriptions', { id: subscriptionId, status: 'active' })
  })

  test('resuming puts the next box back on the calendar', async () => {
    const { subscriptionId } = await seedMembership()

    await setMembershipState(subscriptionId, VISITOR, 'pause', '2026-10-01')
    const result = await setMembershipState(subscriptionId, VISITOR, 'resume')

    expect(result.ok).toBe(true)
    expect(result.nextBoxAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    assertDatabaseHas('csa_subscriptions', { id: subscriptionId, status: 'active', paused_until: '' })
  })

  test('cancelling clears the schedule with it', async () => {
    // A cancelled membership with a date still on it shows up in a farm's
    // packing list for a box nobody is collecting.
    const { subscriptionId } = await seedMembership()

    const result = await setMembershipState(subscriptionId, VISITOR, 'cancel')

    expect(result.ok).toBe(true)
    assertDatabaseHas('csa_subscriptions', { id: subscriptionId, status: 'cancelled', next_box_at: '', paused_until: '' })
  })

  test('a cancelled membership cannot be resumed', async () => {
    // Coming back is a new membership, which is what `join` is for. Reviving
    // this one would skip the check that the share is still open.
    const { subscriptionId } = await seedMembership()

    await setMembershipState(subscriptionId, VISITOR, 'cancel')
    const result = await setMembershipState(subscriptionId, VISITOR, 'resume')

    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/already ended/)
    assertDatabaseHas('csa_subscriptions', { id: subscriptionId, status: 'cancelled' })
  })

  test('a membership nobody has', async () => {
    // A known browser asking about an id that is not there - otherwise the
    // unknown-browser refusal answers first and this proves nothing.
    await seedMembership()

    const result = await setMembershipState(999_999, VISITOR, 'cancel')

    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/No such membership/)
  })
})

describe('packing and handing off real boxes', () => {
  const packingAt = new Date('2026-08-26T12:30:00Z')

  test('the scheduler creates one packing ticket and staff count the box at pickup', async () => {
    const { planId } = seedFarm({ name: 'Weekly harvest', feeds: 'For two', day_of_week: 3 })
    const joined = await join({ planId, visitorToken: VISITOR, name: 'A member', fulfilment: 'pickup' })
    database.connection().query("UPDATE csa_subscriptions SET next_box_at = ? WHERE id = ?").run('2026-08-26', joined.subscriptionId!)
    expect((await packCsaBoxes(new Date('2026-08-26T11:00:00Z'))).packed).toBe(0)
    const runs = await Promise.all([packCsaBoxes(packingAt), packCsaBoxes(packingAt)])
    expect(runs.reduce((total, run) => total + run.packed, 0)).toBe(1)
    assertDatabaseCount('csa_boxes', 1)
    assertDatabaseCount('orders', 1)
    assertDatabaseCount('ledger_entries', 0)

    const board = await boardFor('a-farm')
    const order = board!.active[0]!
    expect(order.csaBox).toEqual({ planName: 'Weekly harvest', feeds: 'For two', packingDate: '2026-08-26' })
    expect((await seasonFor('a-farm'))?.boxesNext).toBe(1)
    expect((await membershipsFor(VISITOR))[0]).toMatchObject({ boxesDelivered: 0, nextBoxAt: '2026-09-02' })
    expect((await membershipsFor(VISITOR))[0]?.latestBox?.trackingToken).toMatch(/^[a-f0-9]{24}$/)
    expect((await membershipsFor(SOMEBODY_ELSE)).length).toBe(0)

    for (const status of ['PROCESSING', 'SHIPPED', 'DELIVERED'])
      expect((await advanceOrder(order.id, status)).ok).toBe(true)
    await advanceOrder(order.id, 'DELIVERED')
    expect((await seasonFor('a-farm'))?.boxesNext).toBe(0)
    expect((await membershipsFor(VISITOR))[0]).toMatchObject({ boxesDelivered: 1, latestBox: { packingDate: '2026-08-26' } })
  })

  test('a paused share skips a packing day and resumes on its next farm-local date', async () => {
    const { planId } = seedFarm({ day_of_week: 3 })
    const joined = await join({ planId, visitorToken: VISITOR, name: 'A member', fulfilment: 'pickup' })
    await setMembershipState(joined.subscriptionId!, VISITOR, 'pause', '2026-08-26')
    const run = await packCsaBoxes(packingAt)
    expect(run).toEqual({ resumed: 1, packed: 0 })
    assertDatabaseCount('csa_boxes', 0)
    expect((await membershipsFor(VISITOR))[0]).toMatchObject({ status: 'active', nextBoxAt: '2026-09-02', boxesDelivered: 0 })
  })

  test('a legacy delivery waits for the buyer to confirm an in-range point', async () => {
    const { planId, businessId } = seedFarm({ offers_delivery: 1 })
    const joined = await join({ planId, visitorToken: VISITOR, name: 'A member', fulfilment: 'pickup' })
    const connection = database.connection()
    connection.query("UPDATE csa_subscriptions SET fulfilment = 'delivery', delivery_address = 'Legacy address', next_box_at = '2026-08-26' WHERE id = ?").run(joined.subscriptionId!)
    const membership = connection.query<{ customer: number, market: string }, [number, number]>(`
      SELECT s.customer_id AS customer, m.slug AS market
      FROM csa_subscriptions AS s, businesses AS b JOIN markets AS m ON m.id = b.market_id
      WHERE s.id = ? AND b.id = ?
    `).get(joined.subscriptionId!, businessId)!
    const [deliveryAddressId] = database.seed('addresses', [{
      customer_id: membership.customer, verified_market: membership.market, line: '10 Sample Avenue',
      city: 'Santa Monica', postal_code: '90401', latitude: 34.0245, longitude: -118.4912,
    }])
    expect((await packCsaBoxes(packingAt)).packed).toBe(0)
    expect(await marketplacePackingHolds(new Date('2026-08-26T11:00:00Z'))).toEqual([])
    expect(await marketplacePackingHolds(packingAt)).toMatchObject([{
      farm: 'A Farm', packingDate: '2026-08-26', reason: 'address_unconfirmed', count: 1,
    }])
    expect((await seasonFor('a-farm', packingAt))?.members[0]).toMatchObject({
      hold: { packingDate: '2026-08-26', reason: 'address_unconfirmed' },
    })
    expect((await membershipsFor(VISITOR))[0]?.addressNeedsConfirmation).toBe(true)
    expect((await updateMembershipAddress(joined.subscriptionId!, { visitorToken: SOMEBODY_ELSE, deliveryAddressId })).ok).toBe(false)
    expect((await updateMembershipAddress(joined.subscriptionId!, { visitorToken: VISITOR, deliveryAddressId })).ok).toBe(true)
    expect(await marketplacePackingHolds(packingAt)).toEqual([])
    expect((await seasonFor('a-farm', packingAt))?.members[0]?.hold).toBeNull()
    expect((await packCsaBoxes(packingAt)).packed).toBe(1)
    assertDatabaseHas('orders', {
      order_type: 'DELIVERY', delivery_address: '10 Sample Avenue, Santa Monica, 90401',
      delivery_latitude: 34.0245, delivery_longitude: -118.4912,
    })
    expect((await membershipsFor(VISITOR))[0]).toMatchObject({ boxesDelivered: 0, addressNeedsConfirmation: false })
  })

  test('farm settings take precedence, and restoring pickup clears only its hold', async () => {
    const { businessId, planId } = seedFarm({ offers_delivery: 1 })
    const pickup = await join({ planId, visitorToken: VISITOR, name: 'Pickup member', fulfilment: 'pickup' })
    const delivery = await join({ planId, visitorToken: SOMEBODY_ELSE, name: 'Delivery member', fulfilment: 'pickup' })
    const connection = database.connection()
    connection.query('UPDATE csa_subscriptions SET next_box_at = ?').run('2026-08-19')
    connection.query(`
      UPDATE csa_subscriptions SET fulfilment = 'delivery', delivery_address = 'Far away',
        delivery_latitude = 34.599, delivery_longitude = -118.4912 WHERE id = ?
    `).run(delivery.subscriptionId!)
    expect((await updateFulfilment('a-farm', { pickup: false })).ok).toBe(true)

    const holds = await marketplacePackingHolds(packingAt)
    expect(holds.map(hold => hold.reason)).toEqual(['address_outside_radius', 'farm_pickup_disabled'])
    expect(holds.every(hold => hold.packingDate === '2026-08-26')).toBe(true)
    const season = await seasonFor('a-farm', packingAt)
    expect(season?.members.find(member => member.id === pickup.subscriptionId)?.hold?.reason).toBe('farm_pickup_disabled')
    expect(await packCsaBoxes(packingAt)).toEqual({ packed: 0, resumed: 0 })

    expect((await updateFulfilment('a-farm', { pickup: true, delivery: false })).ok).toBe(true)
    expect(await marketplacePackingHolds(packingAt)).toMatchObject([{ reason: 'farm_delivery_disabled', count: 1 }])
    expect((await updateFulfilment('a-farm', { delivery: true })).ok).toBe(true)
    expect(await marketplacePackingHolds(packingAt)).toMatchObject([{ reason: 'address_outside_radius', count: 1 }])
    expect((await seasonFor('a-farm', packingAt))?.members.find(member => member.id === pickup.subscriptionId)?.hold).toBeNull()
    expect(await packCsaBoxes(packingAt)).toEqual({ packed: 1, resumed: 0 })
    assertDatabaseHas('orders', { business_id: businessId, order_type: 'PICKUP' })
  })

  test('a farm cannot change who delivers while its box is ready for handoff', async () => {
    const { businessId } = seedFarm()
    expect((await updateFulfilment('a-farm', { selfDelivery: true })).ok).toBe(true)
    const [orderId] = database.seed('orders', [{
      business_id: businessId, status: 'SHIPPED', order_type: 'DELIVERY', total_amount: 0, currency: 'usd',
    }])
    expect((await updateFulfilment('a-farm', { selfDelivery: false })).ok).toBe(false)
    assertDatabaseHas('businesses', { id: businessId, self_delivery: 1 })
    database.connection().query("UPDATE orders SET status = 'DELIVERED' WHERE id = ?").run(orderId)
    expect((await updateFulfilment('a-farm', { selfDelivery: false })).ok).toBe(true)
    assertDatabaseHas('businesses', { id: businessId, self_delivery: 0 })
  })
})
