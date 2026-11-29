import type { OpeningInterval, OpenState } from '../Business/hours'
import { db, parseSqlDateTime } from '@stacksjs/database/runtime'
import { addDays, zonedTimeToUtc } from '@stacksjs/datetime'
import { loadHours, marketTimezone } from '../Business/business-hours'
import { localTime, openMinutesRemaining, openStatus } from '../Business/hours'

export const MINUTE_MS = 60_000
const SLOT_MS = 15 * MINUTE_MS
const BOOKING_DAYS = 7

interface OrderSchedule {
  hours: OpeningInterval[]
  timeZone: string
  prepMinutes: number
}

export interface OrderTimes {
  state: OpenState
  timeZone: string
  days: Array<{ date: string, slots: string[] }>
}

export async function orderSchedule(businessId: number, timezone: unknown, prep: unknown): Promise<OrderSchedule> {
  return {
    hours: (await loadHours([businessId])).get(businessId) ?? [],
    timeZone: marketTimezone(timezone),
    prepMinutes: preparationMinutes(prep),
  }
}

export function preparationMinutes(value: unknown): number {
  const minutes = Number(value ?? 20)
  return Number.isFinite(minutes) ? Math.max(0, Math.min(600, Math.ceil(minutes))) : 20
}

/** Times sent by checkout are concrete UTC instants, including on a DST fold. */
function requestedTime(value: string): Date | null {
  const timestamp = new Date(value)
  return Number.isFinite(timestamp.valueOf()) && timestamp.toISOString() === value ? timestamp : null
}

function earliestSlot(now: Date, prepMinutes: number): number {
  return Math.max(
    (Math.floor(now.valueOf() / SLOT_MS) + 1) * SLOT_MS,
    Math.ceil((now.valueOf() + prepMinutes * MINUTE_MS) / SLOT_MS) * SLOT_MS,
  )
}

export function isOrderTimeAvailable(schedule: OrderSchedule, value: string, now: Date): boolean {
  const time = requestedTime(value)
  if (!time || time.valueOf() % SLOT_MS !== 0 || time.valueOf() < earliestSlot(now, schedule.prepMinutes))
    return false

  const clock = localTime(time, schedule.timeZone)
  return clock.date <= addDays(localTime(now, schedule.timeZone).date, BOOKING_DAYS)
    && openMinutesRemaining(schedule.hours, clock) > 0
}

export function availableOrderTimes(schedule: OrderSchedule, now: Date): OrderTimes {
  const { hours, timeZone, prepMinutes } = schedule
  const { state } = openStatus(hours, timeZone, now)
  const days: OrderTimes['days'] = []
  if (!hours.some(interval => !interval.isClosed && interval.closesAt > interval.opensAt))
    return { state, timeZone, days }

  const endDate = addDays(localTime(now, timeZone).date, BOOKING_DAYS + 1)
  const end = zonedTimeToUtc(`${endDate}T00:00`, timeZone).valueOf()

  // Step through real instants so skipped local times are never offered and
  // both occurrences of a repeated clock time retain their distinct offsets.
  for (let time = earliestSlot(now, prepMinutes); time < end; time += SLOT_MS) {
    const instant = new Date(time)
    const clock = localTime(instant, timeZone)
    if (openMinutesRemaining(hours, clock) === 0)
      continue

    const previous = days.at(-1)
    if (previous?.date === clock.date)
      previous.slots.push(instant.toISOString())
    else
      days.push({ date: clock.date, slots: [instant.toISOString()] })
  }

  return { state, timeZone, days }
}

export async function orderScheduleFor(slug: string): Promise<OrderSchedule | null> {
  const business = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', slug)
    .where('businesses.deleted_at', 'is', null)
    .where('businesses.is_partner', '=', 1)
    .select(['businesses.id', 'businesses.prep_time_minutes', 'businesses.offers_pickup', 'businesses.offers_delivery', 'markets.timezone', 'markets.orders_paused'])
    .executeTakeFirst()

  if (!business || Number(business.orders_paused) === 1 || (!Number(business.offers_pickup) && !Number(business.offers_delivery)))
    return null

  return await orderSchedule(Number(business.id), business.timezone, business.prep_time_minutes)
}

export async function orderTimesFor(slug: string): Promise<OrderTimes | null> {
  const schedule = await orderScheduleFor(slug)
  return schedule ? availableOrderTimes(schedule, new Date()) : null
}

/** Stored times are only used for kitchen handoffs for ordinary orders. */
export function scheduledHandoff(value: unknown, orderType: unknown): string | null {
  if (value == null || (orderType !== 'PICKUP' && orderType !== 'DELIVERY'))
    return null

  return parseSqlDateTime(value)?.toISOString() ?? null
}
