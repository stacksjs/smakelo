import type { Balance, Statement } from '../../app/Actions/Money/statements'

interface CurrencyBalances {
  currency: string
  owedCents: number
  platformCents: number
  taxCents: number
  pendingCents: number
  rows: Balance[]
}

export function balancesByCurrency(balances: Balance[]): CurrencyBalances[] {
  const groups = new Map<string, CurrencyBalances>()

  for (const row of balances) {
    const group = groups.get(row.currency) ?? { currency: row.currency, owedCents: 0, platformCents: 0, taxCents: 0, pendingCents: 0, rows: [] }
    group.rows.push(row)
    group.pendingCents += row.pendingCents
    if (row.partyType === 'platform')
      group.platformCents += row.balanceCents
    else if (row.partyType === 'tax')
      group.taxCents += row.balanceCents
    else
      group.owedCents += row.balanceCents

    groups.set(row.currency, group)
  }

  return [...groups.values()]
}

export function ledgerAmount(cents: number, currency: string, locale?: string): string {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(cents / 100)
}

export function ledgerPartyPath(party: { partyType: string | undefined, partyId: string | number | undefined }): string {
  return `/api/money/${encodeURIComponent(party.partyType ?? '')}/${encodeURIComponent(party.partyId ?? '')}`
}

export function payoutFor(statement: Statement) {
  return {
    path: `${ledgerPartyPath(statement.party)}/payout`,
    amountCents: statement.outstandingCents,
    currency: statement.currency,
    requestId: crypto.randomUUID(),
  }
}

export function isLedgerPayee(party: Statement['party']): boolean {
  return party.partyId > 0 && (party.partyType === 'business' || party.partyType === 'courier')
}

export function isPayableStatement(statement: Statement | null): boolean {
  return Boolean(statement && isLedgerPayee(statement.party) && statement.outstandingCents > 0)
}
