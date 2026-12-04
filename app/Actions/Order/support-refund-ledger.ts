import { db } from '@stacksjs/database/runtime'

interface RefundAllocation {
  uuid: string
  order_id: number
  approved_cents: number
  tax_refund_cents: number
  fault_party: string
}

interface RefundOrder {
  business_id: number
  currency: string
}

function supportReference(uuid: string, part: string) {
  return `support-refund:${uuid}:${part}`
}

export function supportRefundLedgerEntries(issue: RefundAllocation, order: RefundOrder, walletCents: number) {
  const merchantFunds = issue.fault_party === 'merchant'
  const fundingParty = merchantFunds ? 'business' : 'platform'
  const allocations = [
    { part: fundingParty, party: fundingParty, partyId: merchantFunds ? order.business_id : 0, amount: issue.approved_cents - issue.tax_refund_cents },
    { part: 'tax', party: 'tax', partyId: 0, amount: issue.tax_refund_cents },
    { part: 'wallet', party: 'platform', partyId: 0, amount: walletCents },
  ] as const
  return allocations.filter(allocation => allocation.amount > 0).map(allocation => ({
    order_id: issue.order_id,
    party_type: allocation.party,
    party_id: allocation.partyId,
    kind: 'refund' as const,
    amount_cents: allocation.part === 'wallet' ? allocation.amount : -allocation.amount,
    currency: order.currency.toLowerCase(),
    description: allocation.part === 'wallet' ? 'Wallet credit restored' : walletCents ? 'Order support refund' : 'Order support card refund',
    external_reference: supportReference(issue.uuid, allocation.part),
  }))
}

export async function supportRefundLedgerMatches(issue: RefundAllocation, order: RefundOrder, walletCents: number): Promise<boolean> {
  const { approved_cents: approved, tax_refund_cents: tax } = issue
  if (![approved, tax, walletCents].every(Number.isSafeInteger) || approved <= 0 || tax < 0 || tax > approved
    || walletCents < 0 || walletCents >= approved)
    return false

  const references = ['business', 'platform', 'tax', 'wallet'].map(part => supportReference(issue.uuid, part))
  const recorded = await db.selectFrom('ledger_entries').where('external_reference', 'in', references)
    .select(['external_reference', 'order_id', 'party_type', 'party_id', 'kind', 'amount_cents', 'currency']).execute()
  const expected = supportRefundLedgerEntries(issue, order, walletCents)
  return recorded.length === expected.length && expected.every(entry => recorded.some(row =>
    row.external_reference === entry.external_reference && row.order_id === entry.order_id
    && row.kind === entry.kind && row.party_type === entry.party_type && row.party_id === entry.party_id
    && row.currency === entry.currency && row.amount_cents === entry.amount_cents))
}
