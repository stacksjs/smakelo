import { orderInstant } from '../../app/Actions/Order/arrival-window'

function orderTimeLocale(): string {
  return globalThis.document?.documentElement?.lang || 'en'
}

export function placedOrderDate(value: unknown, timeZone: string, locale = orderTimeLocale()): { datetime: string, label: string } | null {
  const instant = orderInstant(value)
  if (instant === null)
    return null

  return {
    datetime: new Date(instant).toISOString(),
    label: new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium' }).format(instant),
  }
}

export function scheduledTimeLabel(instant: string, timeZone: string, locale = orderTimeLocale()): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(instant))
}

export function orderDayLabel(instant: string, timeZone: string, locale = orderTimeLocale()): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  }).format(new Date(instant))
}

/** A pickup date is already in the merchant's calendar. Format it without shifting the day. */
export function pickupDayLabel(date: string | null | undefined, locale = orderTimeLocale()): string {
  return date ? orderDayLabel(`${date}T12:00:00Z`, 'UTC', locale) : ''
}

export function orderSlotLabel(instant: string, timeZone: string, locale = orderTimeLocale()): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(instant))
}

/** A time of day and nothing else: "11:30 AM". */
export function clockLabel(instant: string | number, timeZone: string, locale = orderTimeLocale()): string {
  return new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit' }).format(new Date(instant))
}

/**
 * A stretch of time: "12:05-12:35 PM", or "11:46 AM-12:15 PM" across noon.
 *
 * Built from parts rather than `formatRange`, which joins the two ends with a
 * dash this app does not print, and repeats "PM" where once is enough.
 *
 * The language is the page's. The server names it instead, since it writes
 * the same line for a lock screen and has no page to read it from.
 */
export function timeWindowLabel(start: string, end: string, timeZone: string, locale = orderTimeLocale()): string {
  const format = new Intl.DateTimeFormat(locale, { timeZone, hour: 'numeric', minute: '2-digit' })
  const parts = (instant: string) => format.formatToParts(new Date(instant))
  const from = parts(start)
  const to = parts(end)
  const period = (list: Intl.DateTimeFormatPart[]) => list.find(part => part.type === 'dayPeriod')?.value ?? ''
  const text = (list: Intl.DateTimeFormatPart[]) => list.map(part => part.value).join('')

  if (period(from) && period(from) === period(to)) {
    const bare = from.filter(part => part.type !== 'dayPeriod').map(part => part.value).join('').trim()
    return `${bare}-${text(to)}`
  }

  return `${text(from)}-${text(to)}`
}

/** The calendar day an instant falls on in a time zone, as `YYYY-MM-DD`. */
function dayKey(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant)
}

/**
 * A day as a chip says it: which day relative to now, and its date.
 *
 * `relative` is 'today', 'tomorrow' or null, left as a key for the caller to
 * translate. "Today" is today where the restaurant is, since that is whose
 * opening hours the slots come from.
 */
export function dayChip(instant: string, timeZone: string, now = new Date()): { relative: 'today' | 'tomorrow' | null, weekday: string, date: string } {
  const at = new Date(instant)
  const key = dayKey(at, timeZone)
  const relative = key === dayKey(now, timeZone)
    ? 'today'
    : key === dayKey(new Date(now.valueOf() + 24 * 60 * 60 * 1000), timeZone) ? 'tomorrow' : null

  return {
    relative,
    weekday: new Intl.DateTimeFormat(orderTimeLocale(), { timeZone, weekday: 'short' }).format(at),
    date: new Intl.DateTimeFormat(orderTimeLocale(), { timeZone, month: 'short', day: 'numeric' }).format(at),
  }
}
