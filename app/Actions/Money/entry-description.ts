const descriptions = {
  food_and_drink: { kind: 'order_revenue', text: 'Food and drink' },
  kitchen_tip: { kind: 'order_revenue', text: 'Tip for the kitchen' },
  service_fee: { kind: 'service_fee', text: 'Service fee' },
  delivery: { kind: 'delivery_fee', text: 'Delivery' },
  tip: { kind: 'tip', text: 'Tip' },
  dine_staff_tip: { kind: 'tip', text: 'Dine-in staff tip' },
  party_tax: { kind: 'tax_collected', text: 'Sales tax held for remittance' },
  tax_inside: { kind: 'tax_withheld', text: 'Tax inside the menu price' },
  order_cancellation: { kind: 'refund', text: 'Order cancellation' },
  checkout_wallet_funding: { kind: 'adjustment', text: 'Wallet credit applied' },
  dine_share_refund: { kind: 'refund', text: 'Dine-in share refund' },
  dine_refund_failed: { kind: 'refund', text: 'Dine-in refund failed' },
  stripe_merchant_transfer: { kind: 'payout', text: 'Stripe transfer to merchant balance' },
  stripe_courier_transfer: { kind: 'payout', text: 'Stripe transfer to courier balance' },
  stripe_transfer_reversal: { kind: 'payout', text: 'Stripe transfer reversal' },
  demo_payout: { kind: 'payout', text: 'Payout' },
} as const

export type LedgerDescriptionKey = keyof typeof descriptions

export const ledgerDescriptionKeys = Object.keys(descriptions) as LedgerDescriptionKey[]

const legacyDescriptions = new Map<string, LedgerDescriptionKey>(ledgerDescriptionKeys.map(key => {
  const { kind, text } = descriptions[key]
  return [`${kind}:${text}`, key] as const
}))

export function ledgerDescription(key: LedgerDescriptionKey) {
  return { description: descriptions[key].text, description_key: key }
}

export function statementDescriptionKey(entry: {
  kind: string, description: string | null, description_key: string | null, order_id: number | null
}): LedgerDescriptionKey | null {
  if (entry.description_key !== null) {
    const key = entry.description_key as LedgerDescriptionKey
    return Object.hasOwn(descriptions, key) && descriptions[key].kind === entry.kind ? key : null
  }

  // Historical system entries used fixed text and were attached to an order,
  // apart from demo payouts. Leave other descriptions as entered.
  const key = legacyDescriptions.get(`${entry.kind}:${entry.description}`)
  return key && (key === 'demo_payout' ? entry.order_id === null : entry.order_id !== null) ? key : null
}
