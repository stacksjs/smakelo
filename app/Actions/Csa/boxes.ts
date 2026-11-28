import { db, sqliteWriteOptions } from '@stacksjs/database'
import { validAddressPoint } from '../Customer/address-registry'
import { distanceToDestination } from '../Customer/delivery-destination'
import { newTrackingCode } from '../Order/tracking-stream'
import { farmDate, nextPackingCycle, nextPackingDate } from './calendar'

interface PackingShare extends Record<string, unknown> {
  id: number
  customer_id: number
  business_id: number
  status: 'active' | 'paused'
  next_box_at: string | null
  paused_until: string | null
  fulfilment: 'pickup' | 'delivery'
  note: string | null
  delivery_address: string | null
  delivery_latitude: number | null
  delivery_longitude: number | null
  offers_delivery: number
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
    p.name AS plan_name, p.cadence, p.feeds, p.day_of_week,
    p.offers_delivery AND b.offers_delivery AS offers_delivery, b.offers_pickup,
    b.id AS business_id, b.latitude, b.longitude, b.delivery_radius_meters, m.currency, m.timezone
  FROM csa_subscriptions AS s
  JOIN csa_plans AS p ON p.id = s.csa_plan_id
  JOIN businesses AS b ON b.id = p.business_id
  JOIN markets AS m ON m.id = b.market_id
  WHERE s.status IN ('active', 'paused') AND p.is_active = 1 AND b.is_partner = 1
    AND b.deleted_at IS NULL AND m.is_active = 1
`

function canPack(share: PackingShare): boolean {
  if (share.fulfilment === 'pickup')
    return Boolean(share.offers_pickup)

  const point = { latitude: share.delivery_latitude, longitude: share.delivery_longitude }
  if (!share.offers_delivery || !share.delivery_address || !validAddressPoint(point))
    return false
  const distance = distanceToDestination({ latitude: share.latitude, longitude: share.longitude }, point)
  return distance !== null && distance <= Number(share.delivery_radius_meters ?? 0)
}

export async function packCsaBoxes(now = new Date()): Promise<{ packed: number, resumed: number }> {
  const candidates = await db.unsafe(`${packingShares} ORDER BY s.id`).execute() as PackingShare[]
  const dayByTimezone = new Map<string, ReturnType<typeof farmDate>>()
  let packed = 0
  let resumed = 0
  for (const candidate of candidates) {
    const day = dayByTimezone.get(candidate.timezone) ?? farmDate(now, candidate.timezone)
    dayByTimezone.set(candidate.timezone, day)
    const scheduled = candidate.status === 'paused' ? candidate.paused_until : candidate.next_box_at
    if (day.hour < 5 || !scheduled || scheduled > day.date)
      continue

    const outcome = await db.transaction(async () => {
      const [share] = await db.unsafe(`${packingShares} AND s.id = ?`, [candidate.id]).execute() as PackingShare[]
      if (!share || share.timezone !== candidate.timezone)
        return null
      if (share.status === 'paused') {
        if (!share.paused_until || share.paused_until > day.date)
          return null
        await db.updateTable('csa_subscriptions').set({
          status: 'active', paused_until: '', next_box_at: nextPackingDate(share.day_of_week, day.date),
        }).where('id', '=', share.id).execute()
        return 'resumed'
      }

      const due = share.next_box_at
      if (!due || due > day.date || !canPack(share))
        return null

      if (!Number.isFinite(Date.parse(due)))
        return null
      // Resume at the current cycle when several packing days elapsed during downtime.
      let packingDate = due
      let nextBoxAt = nextPackingCycle(packingDate, share.cadence)
      while (nextBoxAt <= day.date) {
        packingDate = nextBoxAt
        nextBoxAt = nextPackingCycle(packingDate, share.cadence)
      }

      const existing = await db.selectFrom('csa_boxes').where('csa_subscription_id', '=', share.id)
        .where('packing_date', '=', packingDate).select('id').executeTakeFirst()
      if (!existing)
        await createBox(share, packingDate)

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

async function createBox(share: PackingShare, packingDate: string): Promise<void> {
  const delivery = share.fulfilment === 'delivery'
  // The membership owns billing. This order records one box's physical fulfilment.
  const order = await db.insertInto('orders').values({
    uuid: crypto.randomUUID(),
    business_id: share.business_id,
    customer_id: share.customer_id,
    status: 'PENDING',
    order_type: delivery ? 'DELIVERY' : 'PICKUP',
    currency: share.currency,
    total_amount: 0,
    tracking_token: newTrackingCode(),
    special_instructions: share.note,
    delivery_address: delivery ? share.delivery_address : '',
    delivery_latitude: delivery ? share.delivery_latitude : null,
    delivery_longitude: delivery ? share.delivery_longitude : null,
  } as never).returning('id').executeTakeFirstOrThrow()

  await db.insertInto('csa_boxes').values({
    uuid: crypto.randomUUID(),
    order_id: Number(order.id),
    csa_subscription_id: share.id,
    packing_date: packingDate,
    plan_name: share.plan_name,
    feeds: share.feeds,
    cadence: share.cadence,
  } as never).execute()
}

/** Called within the transaction that completes the pickup or drop-off. */
export async function recordCsaBoxHandoff(orderId: number): Promise<void> {
  const box = await db.updateTable('csa_boxes').set({ completed_at: new Date().toISOString() })
    .where('order_id', '=', orderId).where('completed_at', 'is', null)
    .returning('csa_subscription_id').executeTakeFirst()
  if (box?.csa_subscription_id)
    await db.unsafe('UPDATE csa_subscriptions SET boxes_delivered = COALESCE(boxes_delivered, 0) + 1 WHERE id = ?', [Number(box.csa_subscription_id)]).execute()
}
