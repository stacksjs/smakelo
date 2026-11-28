export function nextPackingDay(dayOfWeek: number, from = new Date(), timezone?: string): string {
  return nextPackingDate(dayOfWeek, farmDate(from, timezone).date)
}

export function nextPackingDate(dayOfWeek: number, after: string): string {
  const date = new Date(`${after}T12:00:00Z`)
  const ahead = (dayOfWeek - date.getUTCDay() + 7) % 7
  return addPackingDays(after, ahead || 7)
}

export function addPackingDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

export function nextPackingCycle(day: string, cadence: 'weekly' | 'biweekly' | 'monthly'): string {
  if (cadence !== 'monthly')
    return addPackingDays(day, cadence === 'biweekly' ? 14 : 7)

  const current = new Date(`${day}T12:00:00Z`)
  const first = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1, 12))
  const month = first.getUTCMonth()
  const weeks = Math.floor((current.getUTCDate() - 1) / 7)
  const weekdayOffset = (current.getUTCDay() - first.getUTCDay() + 7) % 7
  first.setUTCDate(1 + weekdayOffset + 7 * weeks)
  if (first.getUTCMonth() !== month)
    first.setUTCDate(first.getUTCDate() - 7)
  return first.toISOString().slice(0, 10)
}

export function farmDate(at: Date, timezone?: string): { date: string, hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at)
  const value = (type: string) => parts.find(part => part.type === type)?.value
  return { date: `${value('year')}-${value('month')}-${value('day')}`, hour: Number(value('hour')) }
}
