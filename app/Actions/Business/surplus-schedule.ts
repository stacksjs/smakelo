import { db } from '@stacksjs/database/runtime'
import { getMarketplaceConfig } from '../Config/marketplace'
import { marketTimezone } from '../Business/business-hours'
import { localTime } from '../Business/hours'

function parsePickupMinutes(hhmm: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim())
  if (!match)
    return null
  const h = Number(match[1])
  const m = Number(match[2])
  if (h < 0 || h > 23 || m < 0 || m > 59)
    return null
  return h * 60 + m
}

function parseRecurringDays(raw: unknown): number[] {
  if (Array.isArray(raw))
    return raw.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6)
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed))
        return parsed.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6)
    }
    catch {}
  }
  return []
}

/**
 * Refresh daily recurring Rescue Bags for today's weekday and expire any
 * non-recurring bags whose pickup window has closed.
 */
export async function syncRecurringSurplusBags(now = new Date()): Promise<{ republished: number, expired: number }> {
  const config = await getMarketplaceConfig()
  if (!config.features.rescueBags)
    return { republished: 0, expired: 0 }

  const rows = await db.unsafe(`
    SELECT
      sb.id, sb.quantity_total, sb.quantity_remaining, sb.pickup_start, sb.pickup_end,
      sb.is_active, sb.is_recurring, sb.recurring_days, sb.updated_at,
      m.timezone
    FROM surplus_bags sb
    JOIN businesses b ON b.id = sb.business_id
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.deleted_at IS NULL
  `).execute() as unknown as Array<Record<string, unknown>>

  let republished = 0
  let expired = 0

  for (const row of rows) {
    const tz = marketTimezone(row.timezone ? String(row.timezone) : null)
    const local = localTime(now, tz)
    const endMin = parsePickupMinutes(String(row.pickup_end ?? '21:00'))
    const isRecurring = Number(row.is_recurring ?? 0) === 1
    const isActive = Number(row.is_active ?? 1) === 1

    if (isRecurring) {
      const days = parseRecurringDays(row.recurring_days)
      const runsToday = days.length === 0 || days.includes(local.dayOfWeek)
      const beforeWindowEnd = endMin === null || local.minuteOfDay <= endMin
      const updatedToday = String(row.updated_at ?? '').slice(0, 10) === now.toISOString().slice(0, 10)

      if (runsToday && beforeWindowEnd && (!isActive || (!updatedToday && Number(row.quantity_remaining ?? 0) === 0))) {
        await db.unsafe(
          'UPDATE surplus_bags SET is_active = 1, quantity_remaining = quantity_total, updated_at = ? WHERE id = ?',
          [now.toISOString(), Number(row.id)],
        ).execute()
        republished += 1
        continue
      }
    }

    if (config.surplus.autoExpirePastWindow && isActive && endMin !== null && local.minuteOfDay > endMin) {
      await db.unsafe(
        'UPDATE surplus_bags SET is_active = 0, updated_at = ? WHERE id = ?',
        [now.toISOString(), Number(row.id)],
      ).execute()
      expired += 1
    }
  }

  return { republished, expired }
}

/**
 * Notify signed-in diners who saved a business that fresh Rescue Bags just dropped.
 */
export async function notifySaversOfSurplusDrop(businessId: number, bagId: number): Promise<number> {
  const savers = await db.unsafe(`
    SELECT DISTINCT c.user_id
    FROM favorites f
    JOIN customers c ON c.id = f.customer_id
    WHERE f.business_id = ? AND c.user_id IS NOT NULL
    LIMIT 100
  `, [businessId]).execute() as unknown as Array<{ user_id: number }>

  let notified = 0
  for (const saver of savers) {
    await db.unsafe(`
      INSERT INTO social_notifications (user_id, actor_user_id, kind, entity_type, entity_id, is_read)
      VALUES (?, ?, 'surplus_drop', 'surplus_bag', ?, 0)
    `, [Number(saver.user_id), Number(saver.user_id), bagId]).execute()
    notified += 1
  }
  return notified
}
