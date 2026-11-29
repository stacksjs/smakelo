import { t } from './translate'

/**
 * The words `orderProgress` and the Live Activity write, already translated.
 *
 * The tracking page and the home page's order card both say where an order
 * is, through the same client module, so they are handed the same strings.
 * A page spreads this into the object it publishes on `data-i18n-strings`.
 */
export function orderProgressStrings(): Record<string, string> {
  return {
    'status.pending': t('status.pending'),
    'status.processing': t('status.processing'),
    'status.out_for_delivery': t('status.out_for_delivery'),
    'status.delivered': t('status.delivered'),
    'status.cancelled': t('status.cancelled'),
    'tracking.pickup_ready': t('tracking.pickup_ready'),
    'tracking.picked_up': t('tracking.picked_up'),
    'tracking.served': t('tracking.served'),
    'tracking.courier_ready': t('tracking.courier_ready'),
    'tracking.arriving_now': t('tracking.arriving_now'),
    'tracking.preparing': t('tracking.preparing'),
    'tracking.heading_your_way': t('tracking.heading_your_way'),
    'tracking.cancelled_title': t('tracking.cancelled_title'),
    'tracking.courier_arrived': t('tracking.courier_arrived'),
    'tracking.ready_window': t('tracking.ready_window', { window: '{window}' }),
    'tracking.arrives_window': t('tracking.arrives_window', { window: '{window}' }),
    'tracking.minutes_range': t('tracking.minutes_range', { from: '{from}', to: '{to}' }),
    'tracking.activity_view': t('tracking.activity_view'),
    'tracking.activity_instructions': t('tracking.activity_instructions'),
    'tracking.activity_stale': t('tracking.activity_stale'),
    'tracking.activity_now': t('tracking.activity_now'),
    'tracking.activity_call': t('tracking.activity_call'),
    'tracking.activity_message': t('tracking.activity_message'),
    'tracking.activity_delivered_at': t('tracking.activity_delivered_at', { time: '{time}' }),
    'tracking.activity_rate': t('tracking.activity_rate', { place: '{place}' }),
    'courier_card.almost_here': t('courier_card.almost_here'),
    'courier_card.on_time': t('courier_card.on_time'),
    'courier_card.running_late': t('courier_card.running_late'),
  }
}
