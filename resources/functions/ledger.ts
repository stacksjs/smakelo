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

export function statementPagePath(party: Parameters<typeof ledgerPartyPath>[0], currency: string, before?: string): string {
  const params = new URLSearchParams()
  if (currency)
    params.set('currency', currency)
  if (before)
    params.set('before', before)
  const query = params.toString()
  const path = ledgerPartyPath(party)
  return query ? `${path}?${query}` : path
}

export async function loadOlderStatement(current: Statement, read: (path: string) => Promise<Statement>): Promise<Statement> {
  if (!current.nextCursor)
    return current

  const page = await read(statementPagePath(current.party, current.currency, current.nextCursor))
  return { ...page, lines: [...current.lines, ...page.lines] }
}

export function payoutFor(statement: Statement) {
  const transfer = statement.party.partyType === 'courier' ? statement.courierTransfer : undefined
  return {
    path: `${ledgerPartyPath(statement.party)}/payout`,
    amountCents: transfer?.pending?.amountCents ?? transfer?.eligibleCents ?? statement.outstandingCents,
    currency: statement.currency,
    requestId: transfer?.pending?.requestId ?? crypto.randomUUID(),
  }
}

export function isLedgerPayee(party: Statement['party']): boolean {
  return party.partyId > 0 && (party.partyType === 'business' || party.partyType === 'courier')
}

export function isPayableStatement(statement: Statement | null): boolean {
  return Boolean(statement?.party.partyType === 'business' && isLedgerPayee(statement.party) && statement.outstandingCents > 0)
}
