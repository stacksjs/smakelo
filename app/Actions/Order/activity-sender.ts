import type { ActivitySender } from './activity-push'
import { craftActivityState, isUnregisteredApplePush, sendLiveActivity } from '@stacksjs/push'

/**
 * An order's Live Activity update, handed to Apple.
 *
 * `activity-push.ts` decides what a phone is told. This is the one place that
 * says it: the state becomes the content state Craft's widget decodes, and
 * the times become Apple's. The signing key, team and bundle ID are the app's
 * push credentials (`config/services.ts`, `apns`). Without them nothing is
 * sent and the phone is still owed the state, which is what a development
 * machine wants.
 */
export const sendToApple: ActivitySender = async (token, update) => {
  const result = await sendLiveActivity(token, {
    event: update.event,
    contentState: craftActivityState(update.state),
    timestamp: new Date(update.at),
    ...(update.staleAt ? { staleDate: new Date(update.staleAt) } : {}),
    ...(update.dismissAt ? { dismissalDate: new Date(update.dismissAt) } : {}),
    priority: update.urgent ? 'high' : 'normal',
  })

  const answer = (result.data as { results?: Array<{ success: boolean, status: number, reason?: string }> } | undefined)?.results?.[0]
  return { gone: Boolean(answer && isUnregisteredApplePush(answer)), delivered: Boolean(answer?.success) }
}
