/**
 * "Open now", which is harder than it looks.
 *
 * Three things make it awkward, and all three are ordinary rather than exotic:
 *
 *   1. The answer is in the business's timezone, not the visitor's. Someone
 *      browsing Los Angeles from Berlin must see what is open there.
 *   2. A bar that closes at 2am is open on Friday at 1am under *Thursday's*
 *      row, not Friday's. Intervals cross midnight, so checking only today's
 *      rows says a place is shut while people are still inside it.
 *   3. Unknown hours are not closed hours. A listing nobody has recorded hours
 *      for should not be filtered out as though it were shut for the night.
 */

export interface OpeningInterval {
  dayOfWeek: number
  /** Minutes after local midnight. */
  opensAt: number
  /** Minutes after local midnight; may exceed 1440 when it closes after midnight. */
  closesAt: number
  isClosed: boolean
}

export type OpenState = 'open' | 'closed' | 'unknown'

export interface OpenStatus {
  state: OpenState
  /** Minutes until it closes, when open and the closing time is known. */
  closesInMinutes?: number
  /** Minutes until it opens, when closed and a next opening is known. */
  opensInMinutes?: number
}

export const MINUTES_PER_DAY = 1440
const localClocks = new Map<string, Intl.DateTimeFormat>()
const localTimeCache = new Map<string, { date: string, dayOfWeek: number, minuteOfDay: number }>()
const MAX_LOCAL_TIME_CACHE = 256

/** Older merchant edits stored an overnight close as a same-day clock value. */
export function overnightClose(opensAt: number, closesAt: number): number {
  return closesAt < opensAt ? closesAt + MINUTES_PER_DAY : closesAt
}

/**
 * Local weekday and minute-of-day for a moment in a given IANA timezone.
 *
 * Uses `Intl` rather than offset arithmetic so daylight saving is handled by
 * the platform's tz database. Hand-rolled offsets are wrong twice a year, and
 * wrong in the direction that says a restaurant is closed while it is open.
 */
export function localTime(at: Date, timezone: string): { date: string, dayOfWeek: number, minuteOfDay: number } {
  const minuteBucket = Math.floor(at.getTime() / 60_000)
  const cacheKey = `${timezone}:${minuteBucket}`
  const cached = localTimeCache.get(cacheKey)
  if (cached)
    return cached

  let clock = localClocks.get(timezone)
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    localClocks.set(timezone, clock)
  }

  const parts = clock.formatToParts(at)
  const lookup = (type: string): string => parts.find(part => part.type === type)?.value ?? ''
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const result = {
    date: `${lookup('year')}-${lookup('month')}-${lookup('day')}`,
    dayOfWeek: days.indexOf(lookup('weekday')),
    minuteOfDay: Number(lookup('hour')) * 60 + Number(lookup('minute')),
  }
  if (localTimeCache.size >= MAX_LOCAL_TIME_CACHE)
    localTimeCache.clear()
  localTimeCache.set(cacheKey, result)
  return result
}

/**
 * Whether a business is open at `at`, and for how much longer.
 *
 * Yesterday's intervals are re-checked with today's clock shifted forward a
 * day, which is what catches the after-midnight case: Thursday 22:00-26:00
 * contains Friday 01:00 once Friday's 60 becomes 1500.
 */
export function openStatus(intervals: OpeningInterval[], timezone: string, at: Date = new Date()): OpenStatus {
  if (intervals.length === 0)
    return { state: 'unknown' }

  const clock = localTime(at, timezone)
  let remaining = openMinutesRemaining(intervals, clock)
  if (remaining > 0) {
    // Adjacent shifts can meet at midnight or during the same day. The first
    // closing worth showing is the boundary that is followed by an actual gap.
    while (remaining < 7 * MINUTES_PER_DAY) {
      const boundary = clock.minuteOfDay + remaining
      const nextShift = openMinutesRemaining(intervals, {
        dayOfWeek: (clock.dayOfWeek + Math.floor(boundary / MINUTES_PER_DAY)) % 7,
        minuteOfDay: boundary % MINUTES_PER_DAY,
      })
      if (nextShift === 0)
        return { state: 'open', closesInMinutes: remaining }
      remaining += nextShift
    }
    return { state: 'open' }
  }

  const next = minutesUntilNextOpening(intervals, clock.dayOfWeek, clock.minuteOfDay)
  return next == null ? { state: 'closed' } : { state: 'closed', opensInMinutes: next }
}

export function openMinutesRemaining(intervals: OpeningInterval[], { dayOfWeek, minuteOfDay }: { dayOfWeek: number, minuteOfDay: number }): number {
  const yesterday = (dayOfWeek + 6) % 7

  for (const interval of intervals) {
    if (interval.isClosed)
      continue

    if (interval.dayOfWeek === dayOfWeek && minuteOfDay >= interval.opensAt && minuteOfDay < interval.closesAt)
      return interval.closesAt - minuteOfDay

    // Still inside an interval that began yesterday and runs past midnight.
    if (interval.dayOfWeek === yesterday && interval.closesAt > MINUTES_PER_DAY) {
      const shifted = minuteOfDay + MINUTES_PER_DAY
      if (shifted >= interval.opensAt && shifted < interval.closesAt)
        return interval.closesAt - shifted
    }
  }

  return 0
}

/**
 * How long until the next opening, searching forward a week.
 *
 * A week rather than a day because a place open only on Saturdays - farm stands
 * and markets, which this app has - would otherwise report no next opening at
 * all from a Sunday.
 */
function minutesUntilNextOpening(intervals: OpeningInterval[], dayOfWeek: number, minuteOfDay: number): number | null {
  let best: number | null = null

  for (let offset = 0; offset <= 7; offset++) {
    const day = (dayOfWeek + offset) % 7

    for (const interval of intervals) {
      if (interval.dayOfWeek !== day || interval.isClosed || interval.opensAt >= interval.closesAt)
        continue

      const until = offset * MINUTES_PER_DAY + interval.opensAt - minuteOfDay
      if (until >= 0 && (best == null || until < best))
        best = until
    }
  }

  return best
}

/** Minutes after midnight as `HH:MM`, for display. */
export function formatMinuteOfDay(minutes: number): string {
  const wrapped = minutes % MINUTES_PER_DAY
  const hour = Math.floor(wrapped / 60)
  const minute = wrapped % 60

  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/**
 * A wait in minutes, written the way somebody would say it.
 *
 * "Opens in 193 min" is arithmetic left for the reader. Under an hour stays in
 * minutes; past it, hours first. `h` and `min` are the unit symbols in every
 * language this site is served in, so this needs no translation.
 */
export function waitLabel(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes))

  if (whole < 60)
    return `${whole} min`

  const hours = Math.floor(whole / 60)
  const rest = whole % 60

  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}
