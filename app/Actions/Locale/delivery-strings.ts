import { t } from './translate'

/**
 * The words the delivery's own components write in the browser, already
 * translated.
 *
 * The courier's card, the thread, the photographs and the delivered screen
 * are separate components that share a page, and the page publishes one
 * `data-i18n-strings` holder. It spreads this into that holder, the way it
 * spreads `orderProgressStrings`.
 */
export function deliveryStrings(): Record<string, string> {
  return {
    'courier_card.give_moment': t('courier_card.give_moment', { name: '{name}' }),
    'courier_card.liked': t('courier_card.liked', { percent: '{percent}' }),
    'delivered.at': t('delivered.at', { time: '{time}' }),
    'delivered.handed_over_at': t('delivered.handed_over_at', { time: '{time}' }),
    'delivered.by': t('delivered.by', { courier: '{courier}' }),
    'delivered.call_if_missing': t('delivered.call_if_missing', { courier: '{courier}' }),
    'delivered.guide_failed': t('delivered.guide_failed'),
    'delivered.thanks': t('delivered.thanks', { courier: '{courier}', place: '{place}' }),
    'delivered.thanks_pickup': t('delivered.thanks_pickup', { place: '{place}' }),
    'delivered.thanks_public': t('delivered.thanks_public'),
    ...threadStrings(),
    'order_messages.title': t('order_messages.title', { name: '{name}' }),
    'order_messages.quick_gate': t('order_messages.quick_gate'),
    'order_messages.quick_door': t('order_messages.quick_door'),
    'order_messages.quick_call': t('order_messages.quick_call'),
    'order_photos.failed': t('order_photos.failed'),
    'order_photos.remove_failed': t('order_photos.remove_failed'),
  }
}

/**
 * The same for the courier's side of a hand-over.
 *
 * The component that needs them carries its own holder
 * (resources/components/CourierHandover.stx), so the console it sits in does
 * not have to list what is said inside it.
 */
export function courierHandoverStrings(): Record<string, string> {
  return {
    ...threadStrings(),
    'order_messages.quick_on_my_way': t('order_messages.quick_on_my_way'),
    'order_messages.quick_outside': t('order_messages.quick_outside'),
    'order_messages.quick_left': t('order_messages.quick_left'),
    'order_photos.failed': t('order_photos.failed'),
    'order_photos.sending': t('order_photos.sending'),
    'order_photos.proof_take': t('order_photos.proof_take'),
    'order_photos.proof_retake': t('order_photos.proof_retake'),
  }
}

/** What a thread says on either side of it. */
function threadStrings(): Record<string, string> {
  return {
    'order_messages.unread': t('order_messages.unread', { count: '{count}' }),
    'order_messages.failed': t('order_messages.failed'),
    'order_messages.send_failed': t('order_messages.send_failed'),
  }
}
