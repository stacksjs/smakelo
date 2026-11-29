import type { OpeningInterval } from '../Business/hours'
import { db } from '@stacksjs/database'
import { MINUTES_PER_DAY, openMinutesRemaining, overnightClose } from '../Business/hours'

export type MenuWindow = Omit<OpeningInterval, 'isClosed'>
export type MenuClock = { dayOfWeek: number, minuteOfDay: number }

export function menuWindows(input: unknown): MenuWindow[] | null {
  if (!Array.isArray(input) || input.length > 7 * MINUTES_PER_DAY)
    return null

  const windows: MenuWindow[] = []
  for (const value of input) {
    if (!value || typeof value !== 'object')
      return null
    const { dayOfWeek, opensAt, closesAt } = value as Record<string, unknown>
    if (typeof dayOfWeek !== 'number' || !Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6
      || typeof opensAt !== 'number' || !Number.isInteger(opensAt) || opensAt < 0 || opensAt >= MINUTES_PER_DAY
      || typeof closesAt !== 'number' || !Number.isInteger(closesAt) || closesAt < 0 || closesAt > opensAt + MINUTES_PER_DAY || opensAt === closesAt)
      return null
    windows.push({ dayOfWeek, opensAt, closesAt: overnightClose(opensAt, closesAt) })
  }
  return windows.sort((left, right) => left.dayOfWeek - right.dayOfWeek || left.opensAt - right.opensAt || left.closesAt - right.closesAt)
}

export function decodeMenuWindows(value: unknown): MenuWindow[] {
  if (typeof value !== 'string')
    return []
  try {
    return menuWindows(JSON.parse(value)) ?? []
  }
  catch {
    return []
  }
}

export async function menuAvailability(businessId: number, clock: MenuClock) {
  const rows = await db.selectFrom('menu_availabilities')
    .where('business_id', '=', businessId)
    .select(['product_id', 'category_id', 'windows'])
    .execute()

  const items = new Map<number, boolean>()
  const sections = new Map<number, boolean>()
  for (const row of rows) {
    const intervals = decodeMenuWindows(row.windows).map(window => ({ ...window, isClosed: false }))
    const available = openMinutesRemaining(intervals, clock) > 0

    if (row.product_id != null)
      items.set(Number(row.product_id), available)
    if (row.category_id != null)
      sections.set(Number(row.category_id), available)
  }

  return {
    available: (id: number, categoryId: number) => items.get(id) !== false && sections.get(categoryId) !== false,
    timed: (id: number, categoryId: number) => items.has(id) || sections.has(categoryId),
  }
}
