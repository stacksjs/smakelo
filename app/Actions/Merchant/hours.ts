import { createHash } from 'node:crypto'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { MINUTES_PER_DAY, overnightClose } from '../Business/hours'

interface Shift {
  opensAt: number
  closesAt: number
}

interface HourRow extends Shift {
  id: number
  dayOfWeek: number
  isClosed: boolean
}

interface HoursDraft {
  dayOfWeek?: unknown
  isClosed?: unknown
  intervals?: unknown
  revision?: unknown
  opensAt?: unknown
  closesAt?: unknown
}

export async function merchantHourRows(businessId: number): Promise<HourRow[]> {
  const rows = await db.selectFrom('business_hours')
    .where('business_id', '=', businessId)
    .select(['id', 'day_of_week', 'opens_at', 'closes_at', 'is_closed'])
    .orderBy('opens_at', 'asc')
    .orderBy('id', 'asc')
    .execute()

  return rows.map(row => ({
    id: Number(row.id),
    dayOfWeek: Number(row.day_of_week),
    opensAt: Number(row.opens_at),
    closesAt: overnightClose(Number(row.opens_at), Number(row.closes_at)),
    isClosed: Number(row.is_closed) === 1,
  }))
}

export function merchantHourDay(dayOfWeek: number, rows: HourRow[]) {
  const day = rows.filter(row => row.dayOfWeek === dayOfWeek)
  const intervals = day.filter(row => !row.isClosed).map(({ opensAt, closesAt }) => ({ opensAt, closesAt }))

  return {
    dayOfWeek,
    ...(intervals[0] ?? { opensAt: 0, closesAt: 0 }),
    isClosed: intervals.length === 0,
    recorded: day.length > 0,
    intervals,
    revision: createHash('sha256').update(JSON.stringify(day)).digest('hex'),
  }
}

type HoursDay = ReturnType<typeof merchantHourDay>
type HoursResult = { day: HoursDay } | { reason: 'invalid' | 'overlap' | 'missing' } | { reason: 'conflict', day: HoursDay }

function normalizeShift(input: unknown): Shift | null {
  if (typeof input !== 'object' || input === null || !('opensAt' in input) || !('closesAt' in input))
    return null
  const { opensAt, closesAt } = input
  if (typeof opensAt !== 'number' || !Number.isInteger(opensAt) || opensAt < 0 || opensAt >= MINUTES_PER_DAY
    || typeof closesAt !== 'number' || !Number.isInteger(closesAt) || closesAt < 0 || closesAt > opensAt + MINUTES_PER_DAY || closesAt === opensAt)
    return null

  return { opensAt, closesAt: overnightClose(opensAt, closesAt) }
}

function intersects(left: Shift, right: Shift, offset = 0): boolean {
  return left.opensAt < right.closesAt + offset && right.opensAt + offset < left.closesAt
}

function overlaps(day: number, intervals: Shift[], rows: HourRow[]): boolean {
  const previous = rows.filter(row => row.dayOfWeek === (day + 6) % 7 && !row.isClosed)
  const next = rows.filter(row => row.dayOfWeek === (day + 1) % 7 && !row.isClosed)
  return intervals.some((shift, index) =>
    (index > 0 && intersects(shift, intervals[index - 1]!))
    || previous.some(other => intersects(shift, other, -MINUTES_PER_DAY))
    || next.some(other => intersects(shift, other, MINUTES_PER_DAY)),
  )
}

export async function updateHours(businessSlug: string, draft: HoursDraft): Promise<HoursResult> {
  const { dayOfWeek, isClosed, revision } = draft
  const legacy = draft.intervals === undefined && revision === undefined
  const input = legacy ? (isClosed ? [] : [{ opensAt: draft.opensAt, closesAt: draft.closesAt }]) : draft.intervals
  if (typeof dayOfWeek !== 'number' || !Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6
    || typeof isClosed !== 'boolean' || (!legacy && typeof revision !== 'string')
    || !Array.isArray(input) || input.length > MINUTES_PER_DAY || isClosed !== (input.length === 0))
    return { reason: 'invalid' }

  const intervals: Shift[] = []
  for (const item of input) {
    const shift = normalizeShift(item)
    if (!shift)
      return { reason: 'invalid' }
    intervals.push(shift)
  }
  intervals.sort((left, right) => left.opensAt - right.opensAt)

  return await db.transaction(async () => {
    const business = await db.selectFrom('businesses').where('slug', '=', businessSlug)
      .where('is_partner', '=', true).select('id').executeTakeFirst()
    if (!business)
      return { reason: 'missing' }

    const rows = await merchantHourRows(Number(business.id))
    const current = merchantHourDay(dayOfWeek, rows)
    const saved = rows.filter(row => row.dayOfWeek === dayOfWeek)
    const desired = isClosed ? [{ opensAt: 0, closesAt: 0 }] : intervals

    // A stale tab may safely retry an already applied save.
    if (saved.length === desired.length && saved.every((row, index) =>
      row.isClosed === isClosed && row.opensAt === desired[index]!.opensAt && row.closesAt === desired[index]!.closesAt,
    ))
      return { day: current }

    if (legacy ? current.intervals.length > 1 : revision !== current.revision)
      return { reason: 'conflict', day: current }
    if (overlaps(dayOfWeek, intervals, rows))
      return { reason: 'overlap' }

    // Keep untouched intervals and replace the remaining rows in one write transaction.
    const kept = new Set<number>()
    const added = desired.filter(shift => {
      const match = saved.find(row => !kept.has(row.id) && row.isClosed === isClosed
        && row.opensAt === shift.opensAt && row.closesAt === shift.closesAt)
      if (!match)
        return true
      kept.add(match.id)
      return false
    })
    const removed = saved.filter(row => !kept.has(row.id)).map(row => row.id)
    if (removed.length)
      await db.deleteFrom('business_hours').where('id', 'in', removed).execute()
    if (added.length) {
      await db.insertInto('business_hours').values(added.map(shift => ({
        uuid: crypto.randomUUID(),
        business_id: Number(business.id),
        day_of_week: dayOfWeek,
        opens_at: shift.opensAt,
        closes_at: shift.closesAt,
        is_closed: isClosed ? 1 : 0,
      }))).execute()
    }

    return { day: merchantHourDay(dayOfWeek, await merchantHourRows(Number(business.id))) }
  }, sqliteWriteOptions())
}
