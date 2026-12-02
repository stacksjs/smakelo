import { db, sqliteWriteOptions } from '@stacksjs/database'
import { validAddressPoint } from '../Customer/address-registry'
import { distanceToDestination } from '../Customer/delivery-destination'
import { newTrackingCode } from '../Order/tracking-stream'
import { farmDate, nextPackingCycle, nextPackingDate } from './calendar'

interface PackingShare extends Record<string, unknown> {
  id: number
  customer_id: number
  business_id: number
  market_id: number
  farm_name: string
  market_name: string
  billed_subscription: string | null
  status: 'active' | 'paused' | 'cancelled'
  next_box_at: string | null
  paused_until: string | null
  fulfilment: 'pickup' | 'delivery'
  note: string | null
  delivery_address: string | null
  delivery_latitude: number | null
  delivery_longitude: number | null
  offers_delivery: number
  self_delivery: number
  plan_offers_delivery: number
  offers_pickup: number
  latitude: number | null
  longitude: number | null
  delivery_radius_meters: number | null
  currency: string
  timezone: string
  plan_name: string
  cadence: 'weekly' | 'biweekly' | 'monthly'
  feeds: string | null
  day_of_week: number
}

const packingShares = `
  SELECT s.id, s.customer_id, s.status, s.next_box_at, s.paused_until, s.fulfilment,
    s.note, s.delivery_address, s.delivery_latitude, s.delivery_longitude,
    COALESCE(e.plan_name, p.name) AS plan_name, COALESCE(e.cadence, p.cadence) AS cadence, p.feeds, p.day_of_week,
    p.offers_delivery AS plan_offers_delivery, b.offers_delivery, b.offers_pickup, b.self_delivery,
    b.id AS business_id, b.name AS farm_name, b.latitude, b.longitude, b.delivery_radius_meters,
    m.id AS market_id, m.name AS market_name, COALESCE(e.currency, m.currency) AS currency, m.timezone,
    e.stripe_subscription_id AS billed_subscription
  FROM csa_subscriptions AS s
  JOIN csa_plans AS p ON p.id = s.csa_plan_id
  JOIN businesses AS b ON b.id = p.business_id
  JOIN markets AS m ON m.id = b.market_id
  LEFT JOIN csa_enrollments AS e ON e.csa_subscription_id = s.id AND e.status = 'completed'
  WHERE (s.status IN ('active', 'paused') OR (s.status = 'cancelled' AND e.stripe_subscription_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM csa_invoices i WHERE i.csa_subscription_id = s.id AND i.csa_box_id IS NULL)))
    AND p.is_active = 1 AND b.is_partner = 1
    AND b.deleted_at IS NULL AND m.is_active = 1
`

export const packingHoldReasons = [
  'address_unconfirmed',
  'address_outside_radius',
  'farm_pickup_disabled',
  'farm_delivery_disabled',
  'plan_delivery_disabled',
  'farm_location_missing',
] as const

type PackingHoldReason = typeof packingHoldReasons[number]

export interface PackingHold {
  reason: PackingHoldReason
  packingDate: string
}

interface FarmPackingHold extends PackingHold {
  farm: string
  market: string
  count: number
}

function holdReason(share: PackingShare): PackingHoldReason | null {
  if (share.fulfilment === 'pickup')
    return share.offers_pickup ? null : 'farm_pickup_disabled'
  if (!share.offers_delivery)
    return 'farm_delivery_disabled'
  if (!share.plan_offers_delivery)
    return 'plan_delivery_disabled'

  const point = { latitude: share.delivery_latitude, longitude: share.delivery_longitude }
  if (!share.delivery_address || !validAddressPoint(point))
    return 'address_unconfirmed'

  const distance = distanceToDestination(share, point)
  if (distance === null)
    return 'farm_location_missing'
  return distance <= Number(share.delivery_radius_meters ?? 0) ? null : 'address_outside_radius'
}

function dueCycle(share: PackingShare, day: ReturnType<typeof farmDate>) {
  const due = share.next_box_at
  if (day.hour < 5 || !due || due > day.date || !Number.isFinite(Date.parse(due)))
    return null

  // Resume at the current cycle when several packing days elapsed.
  let packingDate = due
  let nextBoxAt = nextPackingCycle(packingDate, share.cadence)
  while (nextBoxAt <= day.date) {
    packingDate = nextBoxAt
    nextBoxAt = nextPackingCycle(packingDate, share.cadence)
  }
  return { packingDate, nextBoxAt }
}

function marketClock(now: Date) {
  const days = new Map<string, ReturnType<typeof farmDate>>()
  return (timezone: string) => {
    const day = days.get(timezone) ?? farmDate(now, timezone)
    days.set(timezone, day)
    return day
  }
}

async function sharesOnHold(now: Date, businessId?: number) {
  const filter = businessId === undefined ? '' : ' AND b.id = ?'
  const shares = await db.unsafe(`${packingShares} AND s.status = 'active'${filter}`,
    businessId === undefined ? [] : [businessId]).execute() as PackingShare[]
  const localDay = marketClock(now)

  return shares.flatMap((share) => {
    const cycle = dueCycle(share, localDay(share.timezone))
    const reason = cycle && holdReason(share)
    if (!cycle || !reason)
      return []

    return [{
      membershipId: share.id,
      businessId: share.business_id,
      farm: share.farm_name,
      market: share.market_name,
      packingDate: cycle.packingDate,
      reason,
    }]
  })
}

export async function marketplacePackingHolds(now = new Date()): Promise<FarmPackingHold[]> {
  const groups = new Map<string, FarmPackingHold>()
  for (const hold of await sharesOnHold(now)) {
    const { businessId, farm, market, packingDate, reason } = hold
    const key = `${businessId}:${packingDate}:${reason}`
    const group = groups.get(key)
    if (group)
      group.count += 1
    else
      groups.set(key, { farm, market, packingDate, reason, count: 1 })
  }
  return [...groups.values()].sort((left, right) => left.packingDate.localeCompare(right.packingDate)
    || left.market.localeCompare(right.market) || left.farm.localeCompare(right.farm) || left.reason.localeCompare(right.reason))
}

export async function packingHoldsForFarm(businessId: number, now: Date): Promise<Map<number, PackingHold>> {
  return new Map((await sharesOnHold(now, businessId)).map(({ membershipId, packingDate, reason }) => [membershipId, { packingDate, reason }]))
}

export async function packCsaBoxes(now = new Date()): Promise<{ packed: number, resumed: number }> {
  const candidates = await db.unsafe(`${packingShares} ORDER BY s.id`).execute() as PackingShare[]
  const localDay = marketClock(now)
  let packed = 0
  let resumed = 0
  for (const candidate of candidates) {
    const day = localDay(candidate.timezone)
    const pauseDue = candidate.status === 'paused' && candidate.paused_until && candidate.paused_until <= day.date
    const scheduled = pauseDue || (candidate.status === 'paused' && !candidate.billed_subscription)
      ? candidate.paused_until
      : candidate.next_box_at
    if (day.hour < 5 || !scheduled || scheduled > day.date)
      continue

    const outcome = await db.transaction(async () => {
      const [share] = await db.unsafe(`${packingShares} AND s.id = ?`, [candidate.id]).execute() as PackingShare[]
      if (!share || share.timezone !== candidate.timezone)
        return null
      if (share.status === 'paused' && share.paused_until && share.paused_until <= day.date) {
        await db.updateTable('csa_subscriptions').set({
          status: 'active', paused_until: '',
          next_box_at: share.billed_subscription ? share.next_box_at : nextPackingDate(share.day_of_week, day.date),
        }).where('id', '=', share.id).execute()
        return 'resumed'
      }
      if (share.status === 'paused' && !share.billed_subscription)
        return null

      const cycle = dueCycle(share, day)
      if (!cycle || holdReason(share))
        return null

      const { packingDate, nextBoxAt } = cycle
      const existing = await db.selectFrom('csa_boxes').where('csa_subscription_id', '=', share.id)
        .where('packing_date', '=', packingDate).select('id').executeTakeFirst()
      if (!existing) {
        const invoice = share.billed_subscription
          ? await db.selectFrom('csa_invoices').where('csa_subscription_id', '=', share.id)
            .where('csa_box_id', 'is', null).where('paid_at', '<=', Math.floor(now.getTime() / 1000))
            .orderBy('period_start', 'asc').select('id').executeTakeFirst()
          : null
        if (share.billed_subscription && !invoice)
          return null

        const boxId = await createBox(share, packingDate)
        if (invoice)
          await db.updateTable('csa_invoices').set({ csa_box_id: boxId }).where('id', '=', invoice.id).execute()
      }

      await db.updateTable('csa_subscriptions').set({ next_box_at: nextBoxAt })
        .where('id', '=', share.id).execute()
      return existing ? null : 'packed'
    }, sqliteWriteOptions())

    if (outcome === 'packed')
      packed += 1
    if (outcome === 'resumed')
      resumed += 1
  }
  return { packed, resumed }
}

async function createBox(share: PackingShare, packingDate: string): Promise<number> {
  const delivery = share.fulfilment === 'delivery'
  // The membership owns billing. This order records one box's physical fulfilment.
  const order = await db.insertInto('orders').values({
    uuid: crypto.randomUUID(),
    business_id: share.business_id,
    market_id: share.market_id,
    customer_id: share.customer_id,
    status: 'PENDING',
    order_type: delivery ? 'DELIVERY' : 'PICKUP',
    merchant_delivery: delivery ? Number(share.self_delivery) : null,
    currency: share.currency,
    total_amount: 0,
    tracking_token: newTrackingCode(),
    special_instructions: share.note,
    delivery_address: delivery ? share.delivery_address : '',
    delivery_latitude: delivery ? share.delivery_latitude : null,
    delivery_longitude: delivery ? share.delivery_longitude : null,
  } as never).returning('id').executeTakeFirstOrThrow()

  const box = await db.insertInto('csa_boxes').values({
    uuid: crypto.randomUUID(),
    order_id: Number(order.id),
    csa_subscription_id: share.id,
    packing_date: packingDate,
    plan_name: share.plan_name,
    feeds: share.feeds,
    cadence: share.cadence,
  } as never).returning('id').executeTakeFirstOrThrow()
  return Number(box.id)
}

/** Called within the transaction that completes the pickup or drop-off. */
export async function recordCsaBoxHandoff(orderId: number): Promise<void> {
  const box = await db.updateTable('csa_boxes').set({ completed_at: new Date().toISOString() })
    .where('order_id', '=', orderId).where('completed_at', 'is', null)
    .returning('csa_subscription_id').executeTakeFirst()
  if (box?.csa_subscription_id)
    await db.unsafe('UPDATE csa_subscriptions SET boxes_delivered = COALESCE(boxes_delivered, 0) + 1 WHERE id = ?', [Number(box.csa_subscription_id)]).execute()
}
