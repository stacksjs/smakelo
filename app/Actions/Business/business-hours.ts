import type { OpeningInterval } from './hours'
import { db } from '@stacksjs/database'
import { isTimeZone } from '@stacksjs/datetime'
import { overnightClose } from './hours'

/** Discovery and checkout interpret every business's schedule on the same clock. */
export function marketTimezone(timezone?: unknown): string {
  return isTimeZone(timezone) ? timezone as string : 'America/Los_Angeles'
}

/** Batch the schedule read so discovery does not issue a query per listing. */
export async function loadHours(businessIds: number[]): Promise<Map<number, OpeningInterval[]>> {
  const byBusiness = new Map<number, OpeningInterval[]>()
  if (businessIds.length === 0)
    return byBusiness

  const rows = await db.selectFrom('business_hours')
    .where('business_id', 'in', businessIds)
    .select(['business_id', 'day_of_week', 'opens_at', 'closes_at', 'is_closed'])
    .execute()

  for (const row of rows) {
    const businessId = Number(row.business_id)
    const intervals = byBusiness.get(businessId) ?? []
    const opensAt = Number(row.opens_at)
    intervals.push({
      dayOfWeek: Number(row.day_of_week),
      opensAt,
      closesAt: overnightClose(opensAt, Number(row.closes_at)),
      isClosed: Number(row.is_closed) === 1,
    })
    byBusiness.set(businessId, intervals)
  }

  return byBusiness
}
