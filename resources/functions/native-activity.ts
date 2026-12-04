import type { I18n } from '@stacksjs/i18n/client'
import type { ActivityItem } from '../../app/Actions/Social/activity'
import { agoLabel } from './activity'

/**
 * The activity feed on a phone: the words under a person's name, and the path
 * a tap on them opens. Shared by Home and a profile's timeline, which draw the
 * same entry.
 */

/** "wrote a review for Fog & Filter · 3 days ago", in the reader's language. */
export function nativeActivityLine(copy: I18n, item: ActivityItem): string {
  const when = agoLabel(item.at, copy.t('activity.just_now'), copy.locale)
  const what = item.kind === 'list'
    ? [copy.t('activity.list_before'), item.list?.title].filter(Boolean).join(' ')
    : item.kind === 'checkin'
      ? [copy.t('social.ate_here'), item.place?.name, item.dishName ? `(${item.dishName})` : ''].filter(Boolean).join(' ')
      : [copy.t('activity.reviewed_before'), item.place?.name, copy.t('activity.reviewed_after')].filter(Boolean).join(' ')

  return [what, when].filter(Boolean).join(' · ')
}

/**
 * When it happened, and nothing else: "8 hours ago". On a profile the person
 * is the page and the place is the entry's own title, so the sentence Home
 * writes would say both of them twice. A list adds how long it is.
 */
export function nativeActivityWhen(copy: I18n, item: ActivityItem): string {
  const when = agoLabel(item.at, copy.t('activity.just_now'), copy.locale)
  const size = item.kind === 'list' ? copy.t('activity.list_places', { count: item.list?.itemCount ?? 0 }) : ''

  return [size, when].filter(Boolean).join(' · ')
}

/** The feed as an answer from `/api/activity`, or nothing when the answer is not one. */
export function nativeActivityItems(body: unknown): ActivityItem[] {
  const data = (body as { data?: { items?: unknown, timeline?: { items?: unknown } } } | null)?.data
  const items = data?.timeline?.items ?? data?.items
  return Array.isArray(items) ? items as ActivityItem[] : []
}

export function nativePersonPath(handle: string): string {
  return `/people/${encodeURIComponent(handle)}`
}

export function nativeListPath(slug: string): string {
  return `/lists/${encodeURIComponent(slug)}`
}
