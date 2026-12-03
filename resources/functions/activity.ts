/**
 * What the activity feed and the profile page share on the client: how long
 * ago something happened, in the reader's language, and the address of a
 * person or a place under the locale the page was served in.
 */

type TipamiGlobal = typeof globalThis & { Tipami?: { locale?: string } }

function pageLocale(): string {
  return (globalThis as TipamiGlobal).Tipami?.locale || 'en'
}

/** `/de` for a German page, nothing for an English one. */
export function localePrefix(): string {
  const locale = pageLocale()
  return locale === 'en' ? '' : `/${locale}`
}

export function personPath(handle: string): string {
  return `${localePrefix()}/people/${encodeURIComponent(handle)}`
}

export function listPath(slug: string): string {
  return `${localePrefix()}/lists/${encodeURIComponent(slug)}`
}

export function communityPath(region?: string): string {
  return `${localePrefix()}/community${region ? `?region=${encodeURIComponent(region)}` : ''}`
}

export function placePath(slug: string): string {
  return `${localePrefix()}/places/${encodeURIComponent(slug)}`
}

/** SQLite writes `2026-11-20 09:30:00` in UTC, with no zone on it. */
function parseStored(at: string): Date {
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(at) ? at : `${at.replace(' ', 'T')}Z`
  return new Date(iso)
}

const STEPS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['minute', 60],
  ['hour', 3600],
  ['day', 86400],
  ['week', 604800],
  ['month', 2629800],
  ['year', 31557600],
]

/**
 * "3 days ago", "vor 3 Tagen". Under a minute is `justNow`, already translated.
 * A native screen passes its own language; a page is asked for the one it was
 * served in.
 */
export function agoLabel(at: string, justNow: string, locale = pageLocale()): string {
  const then = parseStored(at).getTime()
  if (Number.isNaN(then))
    return ''

  const seconds = Math.max(0, (Date.now() - then) / 1000)
  if (seconds < 60)
    return justNow

  let unit: Intl.RelativeTimeFormatUnit = 'minute'
  let size = 60
  for (const [name, length] of STEPS) {
    if (seconds >= length) {
      unit = name
      size = length
    }
  }

  // Not every engine a native shell runs on has relative time. A date is the
  // same fact, said less conversationally.
  if (typeof Intl.RelativeTimeFormat !== 'function')
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(then))

  return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-Math.floor(seconds / size), unit)
}

/** "March 2026", for the line that says how long somebody has been here. */
export function monthLabel(at: string | null, locale = pageLocale()): string {
  if (!at)
    return ''
  const date = parseStored(at)
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }).format(date)
}
