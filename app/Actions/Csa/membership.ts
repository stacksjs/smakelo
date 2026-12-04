import { db, sqliteWriteOptions } from '@stacksjs/database'
import { visualFor } from '../Business/identity'
import { validAddressPoint } from '../Customer/address-registry'
import { deliveryAddressLine, distanceToDestination, resolveDeliveryAddress } from '../Customer/delivery-destination'
import { t } from '../Locale/translate'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'
import type { PackingHold } from './boxes'
import { packingHoldsForFarm } from './boxes'
import { nextPackingDay } from './calendar'

export { nextPackingDay } from './calendar'

/**
 * Joining, pausing and leaving a farm's season.
 *
 * The whole feature turns on one question: is a box coming this week. Members
 * go away in August, and a farm that reads a holiday as a cancellation loses
 * the member and packs a box nobody collects. So pausing is a real state with
 * a date on it, and every screen reads `nextBoxAt` rather than recomputing a
 * schedule it would get subtly wrong.
 */

export interface PlanRow {
  id: number
  name: string
  description: string
  priceCents: number
  cadence: string
  feeds: string
  /*
    * The day as a number, and no name for it.
    *
    * This used to also carry `dayName`, built from an English constant, which
    * put the language on the wrong side of the wire: the same payload is read
    * by a page that may be rendering in German. The screen names the day from
    * this number and its own locale.
    */
  dayOfWeek: number
  offersPickup: boolean
  offersDelivery: boolean
  ordersPaused: boolean
  market: string
}

export async function plansFor(businessSlug: string): Promise<PlanRow[]> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', String(businessSlug))
    .select(['id', 'market_id', 'offers_delivery', 'offers_pickup'])
    .executeTakeFirst()

  if (!business)
    return []
  const market = await db.selectFrom('markets').where('id', '=', Number(business.market_id))
    .select(['slug', 'orders_paused']).executeTakeFirst()

  const rows = await db.selectFrom('csa_plans')
    .where('business_id', '=', Number(business.id))
    .where('is_active', '=', 1)
    .orderBy('price_cents', 'asc')
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  return rows.map(row => ({
    id: Number(row.id),
    name: String(row.name),
    description: String(row.description ?? ''),
    priceCents: Number(row.price_cents ?? 0),
    cadence: String(row.cadence),
    feeds: String(row.feeds ?? ''),
    dayOfWeek: Number(row.day_of_week ?? 3),
    offersPickup: Number(business.offers_pickup) === 1,
    offersDelivery: Number(row.offers_delivery) === 1 && Number(business.offers_delivery) === 1,
    ordersPaused: Number(market?.orders_paused) === 1,
    market: String(market?.slug ?? ''),
  }))
}

export interface PublicFarmPlan {
  id: number
  planName: string
  description: string
  priceCents: number
  currency: string
  cadence: string
  feeds: string
  dayOfWeek: number
  offersPickup: boolean
  offersDelivery: boolean
  farmSlug: string
  farmName: string
  city: string
  market: string
  hue: number
  hueEnd: number
  photo: string
  photoSrcset: string
  photoBlur: string
}

/** Public catalog of active seasonal CSA farm boxes for the /shares discovery showcase. */
export async function publicFarmPlans(options: { market?: string, limit?: number } = {}): Promise<PublicFarmPlan[]> {
  const limit = Math.min(24, Math.max(1, Number(options.limit) || 12))
  const params: unknown[] = []
  let marketClause = ''
  if (options.market) {
    marketClause = ' AND m.slug = ?'
    params.push(String(options.market))
  }
  params.push(limit)

  const rawRows = await db.unsafe(`
    SELECT
      cp.id, cp.name AS plan_name, cp.description, cp.price_cents, cp.cadence,
      cp.feeds, cp.day_of_week, cp.offers_delivery AS plan_delivery,
      b.slug AS farm_slug, b.name AS farm_name, b.city, b.cuisine, b.type,
      b.offers_pickup, b.offers_delivery AS farm_delivery,
      m.slug AS market_slug, m.currency
    FROM csa_plans cp
    JOIN businesses b ON b.id = cp.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE cp.is_active = 1
      AND b.deleted_at IS NULL
      ${marketClause}
    ORDER BY cp.price_cents ASC, cp.id ASC
    LIMIT ?
  `, params).execute() as unknown as Array<Record<string, unknown>>

  return rawRows.map((row) => {
    const visual = visualFor({ name: row.farm_name, slug: row.farm_slug, type: 'farm', cuisine: row.cuisine })
    return {
      id: Number(row.id),
      planName: String(row.plan_name ?? ''),
      description: String(row.description ?? ''),
      priceCents: Number(row.price_cents ?? 0),
      currency: String(row.currency ?? 'usd'),
      cadence: String(row.cadence ?? 'weekly'),
      feeds: String(row.feeds ?? ''),
      dayOfWeek: Number(row.day_of_week ?? 3),
      offersPickup: Number(row.offers_pickup) === 1,
      offersDelivery: Number(row.plan_delivery) === 1 && Number(row.farm_delivery) === 1,
      farmSlug: String(row.farm_slug ?? ''),
      farmName: String(row.farm_name ?? ''),
      city: String(row.city ?? ''),
      market: String(row.market_slug ?? ''),
      hue: visual.hue,
      hueEnd: visual.hueEnd,
      photo: visual.photo,
      photoSrcset: visual.photoSrcset,
      photoBlur: visual.photoBlur,
    }
  })
}

export interface JoinInput {
  planId: number
  visitorToken: unknown
  userId?: number | null
  name: string
  fulfilment: 'pickup' | 'delivery'
  deliveryAddressId?: number
  deliveryAddressToken?: string
  note?: string
}

export async function join(input: JoinInput): Promise<{ ok: boolean, subscriptionId?: number, nextBoxAt?: string, reason?: string }> {
  return await db.transaction(async () => {
    const prepared = await prepareEnrollment(input)
    if ('reason' in prepared)
      return { ok: false, reason: prepared.reason }

    const { plan, farm, delivery, customerId } = prepared
    const nextBoxAt = nextPackingDay(Number(plan.day_of_week ?? 3), new Date(), farm.timezone)

    await db.insertInto('csa_subscriptions').values({
      uuid: crypto.randomUUID(),
      csa_plan_id: Number(plan.id),
      customer_id: customerId,
      status: 'active',
      fulfilment: input.fulfilment,
      delivery_address: delivery ? deliveryAddressLine(delivery) : '',
      delivery_latitude: delivery?.latitude ?? null,
      delivery_longitude: delivery?.longitude ?? null,
      next_box_at: nextBoxAt,
      paused_until: '',
      boxes_delivered: 0,
      note: String(input.note ?? '').slice(0, 500),
    } as never).executeTakeFirst()

    const created = await db.selectFrom('csa_subscriptions')
      .where('csa_plan_id', '=', Number(plan.id))
      .where('customer_id', '=', customerId)
      .orderBy('id', 'desc')
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    return { ok: true, subscriptionId: Number(created?.id ?? 0), nextBoxAt }
  }, sqliteWriteOptions())
}

/** Validate the plan, delivery and buyer inside the transaction that records the enrollment. */
export async function prepareEnrollment(input: JoinInput) {
  const plan = await db.selectFrom('csa_plans').where('id', '=', Number(input.planId)).selectAll().executeTakeFirst()
  if (!plan || Number(plan.is_active) !== 1)
    return { reason: 'That share is not open.' }

  const farm = await membershipFarm(Number(plan.business_id))
  if (!farm)
    return { reason: 'That share is not open.' }
  if (Number(farm.orders_paused) === 1)
    return { reason: t('shares.market_signups_paused') }
  if (input.fulfilment === 'pickup' && Number(farm.offers_pickup) !== 1)
    return { reason: t('shares.pickup_unavailable') }

  const delivery = input.fulfilment === 'delivery' ? await membershipDelivery(plan, farm, input) : null
  if (delivery && 'reason' in delivery)
    return { reason: delivery.reason }

  const customerId = await customerForBuyer(input.visitorToken, input.userId, input.name)
  if (!customerId)
    return { reason: 'Could not identify this browser.' }

  const customerIds = input.userId ? await customerIdsForBuyer(input.visitorToken, input.userId) : [customerId]
  const existing = await db.selectFrom('csa_subscriptions')
    .where('csa_plan_id', '=', Number(plan.id))
    .where('customer_id', 'in', customerIds)
    .where('status', '!=', 'cancelled')
    .select('id')
    .executeTakeFirst()
  if (existing)
    return { reason: 'You are already a member of this share.' }

  return { plan, farm, delivery, customerId, customerIds }
}

interface MembershipFarm extends Record<string, unknown> {
  slug: string
  market: string
  timezone: string
  currency: string
}

async function membershipFarm(businessId: number): Promise<MembershipFarm | undefined> {
  const [farm] = await db.unsafe(`
    SELECT b.*, m.slug AS market, m.timezone, m.currency, m.orders_paused FROM businesses AS b
    JOIN markets AS m ON m.id = b.market_id WHERE b.id = ? AND b.is_partner = 1
      AND b.deleted_at IS NULL AND m.is_active = 1
  `, [businessId]).execute() as MembershipFarm[]
  return farm
}

async function membershipDelivery(
  plan: Record<string, unknown>, farm: MembershipFarm,
  input: Pick<JoinInput, 'deliveryAddressId' | 'deliveryAddressToken' | 'visitorToken' | 'userId'>,
) {
  if (Number(plan.offers_delivery) !== 1 || Number(farm.offers_delivery) !== 1)
    return { reason: 'This farm does not deliver. The box is collected.' }
  const destination = await resolveDeliveryAddress(input, farm.market)
  if (!destination)
    return { reason: t('checkout.address_unconfirmed') }
  const distance = distanceToDestination(farm, destination)
  if (distance === null)
    return { reason: t('checkout.address_lookup_unavailable') }
  if (distance > Number(farm.delivery_radius_meters ?? 0))
    return { reason: t('checkout.address_outside_delivery', { business: String(farm.name) }) }
  return destination
}

export async function updateMembershipAddress(
  subscriptionId: number, input: Pick<JoinInput, 'deliveryAddressId' | 'deliveryAddressToken' | 'visitorToken' | 'userId'>,
): Promise<{ ok: boolean, reason?: string }> {
  return await db.transaction(async () => {
    const customerIds = await customerIdsForBuyer(input.visitorToken, input.userId)
    if (customerIds.length === 0)
      return { ok: false, reason: 'No such membership.' }
    const share = await db.selectFrom('csa_subscriptions').where('id', '=', subscriptionId)
      .where('customer_id', 'in', customerIds).where('fulfilment', '=', 'delivery')
      .select(['csa_plan_id', 'status']).executeTakeFirst()
    if (!share)
      return { ok: false, reason: 'No such membership.' }
    if (share.status === 'cancelled' && !await hasPaidBoxPending(subscriptionId))
      return { ok: false, reason: 'No such membership.' }
    const plan = await db.selectFrom('csa_plans').where('id', '=', Number(share.csa_plan_id)).selectAll().executeTakeFirst()
    const farm = plan && await membershipFarm(Number(plan.business_id))
    if (!plan || !farm)
      return { ok: false, reason: 'That share is not open.' }
    const delivery = await membershipDelivery(plan, farm, input)
    if ('reason' in delivery)
      return { ok: false, reason: delivery.reason }
    await db.updateTable('csa_subscriptions').set({
      delivery_address: deliveryAddressLine(delivery),
      delivery_latitude: delivery.latitude,
      delivery_longitude: delivery.longitude,
    }).where('id', '=', subscriptionId).execute()
    return { ok: true }
  }, sqliteWriteOptions())
}

export interface MembershipRow {
  id: number
  status: string
  planName: string
  farmName: string
  farmSlug: string
  market: string
  priceCents: number
  currency: string
  cadence: string
  fulfilment: string
  nextBoxAt: string
  pausedUntil: string
  boxesDelivered: number
  addressNeedsConfirmation: boolean
  paidBoxPending: boolean
  latestBox: { packingDate: string, trackingToken: string } | null
}

async function hasPaidBoxPending(membershipId: number): Promise<boolean> {
  return Boolean(await db.selectFrom('csa_invoices').select('id').where('csa_subscription_id', '=', membershipId)
    .where('csa_box_id', 'is', null).executeTakeFirst())
}

export async function membershipsFor(visitorToken: unknown, userId?: number | null): Promise<MembershipRow[]> {
  const customerIds = await customerIdsForBuyer(visitorToken, userId)

  if (customerIds.length === 0)
    return []

  const rows = await db.selectFrom('csa_subscriptions')
    .where('customer_id', 'in', customerIds)
    .orderBy('id', 'desc')
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  const out: MembershipRow[] = []
  const enrollments = rows.length ? await db.selectFrom('csa_enrollments')
    .select(['csa_subscription_id', 'plan_name', 'amount_cents', 'currency', 'cadence'])
    .where('csa_subscription_id', 'in', rows.map(row => Number(row.id))).execute() : []
  const billing = new Map(enrollments.map(row => [Number(row.csa_subscription_id), row]))

  for (const row of rows) {
    const plan = await db.selectFrom('csa_plans')
      .where('id', '=', Number(row.csa_plan_id))
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined

    const farm = plan ? await membershipFarm(Number(plan.business_id)) : undefined
    const [latestBox] = await db.unsafe(`
      SELECT b.packing_date AS packingDate, o.tracking_token AS trackingToken
      FROM csa_boxes AS b JOIN orders AS o ON o.id = b.order_id
      WHERE b.csa_subscription_id = ? AND o.customer_id = ?
      ORDER BY b.packing_date DESC LIMIT 1
    `, [Number(row.id), Number(row.customer_id)]).execute() as Array<NonNullable<MembershipRow['latestBox']>>
    const point = { latitude: row.delivery_latitude, longitude: row.delivery_longitude }
    const distance = farm && validAddressPoint(point) ? distanceToDestination(farm, point) : null
    const enrollment = billing.get(Number(row.id))

    out.push({
      id: Number(row.id),
      status: String(row.status),
      planName: String(enrollment?.plan_name ?? plan?.name ?? ''),
      farmName: String(farm?.name ?? ''),
      farmSlug: String(farm?.slug ?? ''),
      market: String(farm?.market ?? ''),
      priceCents: Number(enrollment?.amount_cents ?? plan?.price_cents ?? 0),
      currency: String(enrollment?.currency ?? farm?.currency ?? 'usd'),
      cadence: String(enrollment?.cadence ?? plan?.cadence ?? ''),
      fulfilment: String(row.fulfilment),
      nextBoxAt: String(row.next_box_at ?? ''),
      pausedUntil: String(row.paused_until ?? ''),
      boxesDelivered: Number(row.boxes_delivered ?? 0),
      addressNeedsConfirmation: row.fulfilment === 'delivery'
        && (distance === null || distance > Number(farm?.delivery_radius_meters ?? 0)),
      paidBoxPending: Boolean(enrollment) && row.status === 'cancelled' && await hasPaidBoxPending(Number(row.id)),
      latestBox: latestBox ?? null,
    })
  }

  return out
}

/**
 * Pause, resume, or leave.
 *
 * Pausing takes a date because "pause indefinitely" is how a farm ends up
 * holding a share nobody has told them about. Resuming clears the date and
 * moves the next box to the following packing day, so a member coming back
 * mid-week is not told their box arrived yesterday.
 */
export async function setMembershipState(
  subscriptionId: number,
  visitorToken: unknown,
  action: 'pause' | 'resume' | 'cancel',
  until = '',
  userId?: number | null,
): Promise<{ ok: boolean, status?: string, nextBoxAt?: string, reason?: string }> {
  if (action !== 'pause' && action !== 'resume' && action !== 'cancel')
    return { ok: false, reason: 'That membership action is unavailable.' }
  return await db.transaction(async () => {
    const customerIds = await customerIdsForBuyer(visitorToken, userId)
    if (customerIds.length === 0)
      return { ok: false, reason: 'Could not identify this browser.' }

    const row = await db.selectFrom('csa_subscriptions').where('id', '=', subscriptionId)
      .selectAll().executeTakeFirst()
    if (!row)
      return { ok: false, reason: 'No such membership.' }
    if (!customerIds.includes(Number(row.customer_id)))
      return { ok: false, reason: 'That membership belongs to someone else.' }
    if (row.status === 'cancelled')
      return { ok: false, reason: 'That membership has already ended.' }

    if (action === 'cancel') {
      await db.updateTable('csa_subscriptions').set({ status: 'cancelled', next_box_at: '', paused_until: '' })
        .where('id', '=', subscriptionId).execute()
      return { ok: true, status: 'cancelled' }
    }
    if (action === 'pause') {
      const date = until.slice(0, 10)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)))
        return { ok: false, reason: 'Pause until when? A date, please.' }
      await db.updateTable('csa_subscriptions').set({ status: 'paused', paused_until: date, next_box_at: '' })
        .where('id', '=', subscriptionId).execute()
      return { ok: true, status: 'paused' }
    }
    if (row.status === 'active')
      return { ok: true, status: 'active', nextBoxAt: row.next_box_at }

    const plan = await db.selectFrom('csa_plans').where('id', '=', Number(row.csa_plan_id))
      .select(['business_id', 'day_of_week']).executeTakeFirst()
    const farm = plan && await membershipFarm(Number(plan.business_id))
    if (!plan || !farm)
      return { ok: false, reason: 'That share is not open.' }
    const nextBoxAt = nextPackingDay(Number(plan.day_of_week), new Date(), farm.timezone)
    await db.updateTable('csa_subscriptions').set({ status: 'active', paused_until: '', next_box_at: nextBoxAt })
      .where('id', '=', subscriptionId).execute()
    return { ok: true, status: 'active', nextBoxAt }
  }, sqliteWriteOptions())
}

export interface SeasonPlan {
  id: number
  name: string
  description: string
  feeds: string
  priceCents: number
  cadence: string
  dayOfWeek: number
  offersDelivery: boolean
  isActive: boolean
  /** Members on this plan, by state. */
  active: number
  paused: number
  cancelled: number
  /** What the active members are worth per box, in cents. */
  perBoxCents: number
}

export interface SeasonMember {
  id: number
  name: string
  planName: string
  status: string
  fulfilment: string
  nextBoxAt: string
  pausedUntil: string
  boxesDelivered: number
  hold: PackingHold | null
}

export interface Season {
  market: string
  plans: SeasonPlan[]
  members: SeasonMember[]
  /** Boxes to pack for the next packing day, which is the number a farm acts on. */
  boxesNext: number
  activeMembers: number
  pausedMembers: number
}

/**
 * A farm's own view of its season.
 *
 * The customer side of this feature has been here since the shares page: who
 * has a box, when the next one comes, and whether it is paused. The farm side
 * was not, which made `shares.manage` a permission that opened nothing - and
 * left the one operator on this platform whose business is a subscription with
 * no way to see the subscriptions.
 *
 * The number a farm actually acts on is at the top: how many boxes to pack.
 * Everything else on the screen explains that number.
 */
export async function seasonFor(businessSlug: string, now = new Date()): Promise<Season | null> {
  const business = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', String(businessSlug))
    .select(['businesses.id', 'markets.name as market'])
    .executeTakeFirst()

  if (!business)
    return null

  const plans = await db.selectFrom('csa_plans')
    .where('business_id', '=', Number(business.id))
    .orderBy('price_cents', 'asc')
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  const market = String(business.market ?? '')
  if (plans.length === 0)
    return { market, plans: [], members: [], boxesNext: 0, activeMembers: 0, pausedMembers: 0 }

  const byPlan = new Map(plans.map(plan => [Number(plan.id), plan]))

  const subscriptions = await db.selectFrom('csa_subscriptions')
    .where('csa_plan_id', 'in', [...byPlan.keys()])
    .orderBy('id', 'desc')
    .selectAll()
    .execute() as Array<Record<string, unknown>>

  /*
   * The member's name, from the customer row.
   *
   * One query for the lot rather than one per subscription: a farm with a
   * hundred members is a farm this screen should still open for.
   */
  const customerIds = [...new Set(subscriptions.map(row => Number(row.customer_id)).filter(Boolean))]

  const customers = customerIds.length === 0
    ? []
    : await db.selectFrom('customers')
        .where('id', 'in', customerIds)
        .select(['id', 'name'])
        .execute() as Array<{ id: number, name: string }>

  const nameById = new Map(customers.map(row => [Number(row.id), String(row.name ?? '')]))

  const counts = new Map<number, { active: number, paused: number, cancelled: number }>()

  for (const id of byPlan.keys())
    counts.set(id, { active: 0, paused: 0, cancelled: 0 })

  const holds = await packingHoldsForFarm(Number(business.id), now)
  const members: SeasonMember[] = []

  for (const row of subscriptions) {
    const plan = byPlan.get(Number(row.csa_plan_id))
    const status = String(row.status)
    const tally = counts.get(Number(row.csa_plan_id))

    if (tally && (status === 'active' || status === 'paused' || status === 'cancelled'))
      tally[status]++

    members.push({
      id: Number(row.id),
      name: nameById.get(Number(row.customer_id)) || '',
      planName: String(plan?.name ?? ''),
      status,
      fulfilment: String(row.fulfilment),
      nextBoxAt: String(row.next_box_at ?? ''),
      pausedUntil: String(row.paused_until ?? ''),
      boxesDelivered: Number(row.boxes_delivered ?? 0),
      hold: holds.get(Number(row.id)) ?? null,
    })
  }

  const planRows: SeasonPlan[] = plans.map((plan) => {
    const tally = counts.get(Number(plan.id)) ?? { active: 0, paused: 0, cancelled: 0 }

    return {
      id: Number(plan.id),
      name: String(plan.name),
      description: String(plan.description ?? ''),
      feeds: String(plan.feeds ?? ''),
      priceCents: Number(plan.price_cents ?? 0),
      cadence: String(plan.cadence),
      dayOfWeek: Number(plan.day_of_week ?? 3),
      offersDelivery: Number(plan.offers_delivery) === 1,
      isActive: Number(plan.is_active ?? 1) === 1,
      active: tally.active,
      paused: tally.paused,
      cancelled: tally.cancelled,
      perBoxCents: tally.active * Number(plan.price_cents ?? 0),
    }
  })

  const [packing] = await db.unsafe(`
    SELECT COUNT(*) AS count FROM csa_boxes AS box JOIN orders ON orders.id = box.order_id
    WHERE orders.business_id = ? AND orders.status IN ('PENDING', 'PROCESSING')
  `, [Number(business.id)]).execute() as Array<{ count: number }>
  return {
    market,
    plans: planRows,
    members: members.filter(member => member.status !== 'cancelled'),
    boxesNext: Number(packing?.count ?? 0),
    activeMembers: planRows.reduce((total, plan) => total + plan.active, 0),
    pausedMembers: planRows.reduce((total, plan) => total + plan.paused, 0),
  }
}
