import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { getMarketplaceConfig, parseBusinessFeatures } from '../Config/marketplace'
import { orderInstant } from '../Order/arrival-window'
import { marketTimezone } from './business-hours'
import { localTime } from './hours'

export function parsePickupMinutes(hhmm: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim())
  if (!match)
    return null
  const h = Number(match[1])
  const m = Number(match[2])
  if (h < 0 || h > 23 || m < 0 || m > 59)
    return null
  return h * 60 + m
}

export function parseRecurringDays(raw: unknown): number[] {
  if (Array.isArray(raw))
    return [...new Set(raw.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b)
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed))
        return parseRecurringDays(parsed)
    }
    catch {}
  }
  return []
}

export function surplusScheduleFor(row: Record<string, unknown>, now: Date) {
  const timezone = marketTimezone(row.timezone)
  const local = localTime(now, timezone)
  const days = parseRecurringDays(row.recurring_days)
  const endMinute = parsePickupMinutes(String(row.pickup_end ?? ''))
  const latestLegacyChange = orderInstant(row.updated_at ?? row.created_at)
  const publishedOn = typeof row.published_on === 'string' ? row.published_on
    : latestLegacyChange === null ? null : localTime(new Date(latestLegacyChange), timezone).date

  return {
    date: local.date,
    publishedOn,
    runsToday: days.length === 0 || days.includes(local.dayOfWeek),
    beforeClose: endMinute !== null && local.minuteOfDay < endMinute,
    passedClose: endMinute !== null && local.minuteOfDay >= endMinute,
  }
}

/** Publish each recurring bag once per scheduled market day and close expired stock. */
export async function syncRecurringSurplusBags(now = new Date()): Promise<{ republished: number, expired: number }> {
  const config = await getMarketplaceConfig()
  if (!config.features.rescueBags)
    return { republished: 0, expired: 0 }

  return await db.transaction(async () => {
    const rows = await db.unsafe(`
      SELECT sb.id, sb.pickup_end, sb.is_active, sb.is_recurring, sb.recurring_days,
        sb.published_on, sb.created_at, sb.updated_at, b.features_json, m.timezone
      FROM surplus_bags sb
      JOIN businesses b ON b.id = sb.business_id
      LEFT JOIN markets m ON m.id = b.market_id
      WHERE b.deleted_at IS NULL AND (sb.is_active = 1 OR sb.is_recurring = 1)
    `).execute() as unknown as Array<Record<string, unknown>>

    let republished = 0
    let expired = 0
    const updatedAt = now.toISOString()
    for (const row of rows) {
      const { date, publishedOn, runsToday, beforeClose, passedClose } = surplusScheduleFor(row, now)
      const recurring = Number(row.is_recurring) === 1
      const active = Number(row.is_active) === 1
      const canPublish = runsToday && beforeClose && parseBusinessFeatures(row.features_json).rescueBagsEnabled
      if (recurring && canPublish && (!publishedOn || publishedOn < date)) {
        await db.unsafe(
          'UPDATE surplus_bags SET is_active = 1, quantity_remaining = quantity_total, published_on = ?, updated_at = ? WHERE id = ?',
          [date, updatedAt, Number(row.id)],
        ).execute()
        republished += 1
      }
      else if (active && (recurring ? !canPublish || publishedOn !== date : config.surplus.autoExpirePastWindow && passedClose)) {
        await db.unsafe(
          'UPDATE surplus_bags SET is_active = 0, published_on = ?, updated_at = ? WHERE id = ?',
          [recurring ? publishedOn : null, updatedAt, Number(row.id)],
        ).execute()
        expired += 1
      }
      else if (recurring && !row.published_on && publishedOn) {
        await db.unsafe('UPDATE surplus_bags SET published_on = ? WHERE id = ?', [publishedOn, Number(row.id)]).execute()
      }
    }

    return { republished, expired }
  }, sqliteWriteOptions())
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
