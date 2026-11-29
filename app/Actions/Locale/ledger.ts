import { ledgerDescriptionKeys } from '../Money/entry-description'
import { t } from './translate'

const kindLabels = {
  order_revenue: 'food_and_drink',
  service_fee: 'service_fee',
  delivery_fee: 'delivery',
  tip: 'tips',
  tax_collected: 'sales_tax',
  tax_withheld: 'tax_inside',
  refund: 'refunds',
  payout: 'paid_out',
  adjustment: 'adjustments',
}

export function ledgerActivityCopy() {
  return {
    descriptions: Object.fromEntries(ledgerDescriptionKeys.map(key => [key, t(`earnings.${key}`)])),
    kinds: Object.fromEntries(Object.entries(kindLabels).map(([kind, key]) => [kind, t(`earnings.${key}`)])),
  }
}
