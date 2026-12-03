import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { courierTransferSummary } from '../Courier/transfer'
import type { LedgerDescriptionKey } from './entry-description'
import { ledgerDescription, statementDescriptionKey } from './entry-description'
import type { SettlementStatus } from './settlement'
import { ledgerSettlement } from './settlement'

export type PartyType = 'business' | 'courier' | 'platform' | 'tax'

interface Party {
  partyType: PartyType
  partyId: number
  name: string
}

export interface Balance extends Party {
  currency: string
  balanceCents: number
  pendingCents: number
}

export interface StatementLine {
  orderId: number
  orderType: string | null
  kind: string
  amountCents: number
  description: string
  descriptionKey: LedgerDescriptionKey | null
  createdAt: unknown
  settlement: SettlementStatus
}

export interface Statement {
  party: Party
  currency: string
  currencies: string[]
  balanceCents: number
  paidOutCents: number
  outstandingCents: number
  pendingCents: number
  byKind: Record<string, number>
  courierTransfer?: Awaited<ReturnType<typeof courierTransferSummary>>
  lines: StatementLine[]
  nextCursor: string | null
}

type PayoutFailure = 'invalid' | 'party' | 'select_currency' | 'currency' | 'limit' | 'conflict'
type PayoutResult = { ok: false, reason: PayoutFailure } | { ok: true, paidCents: number, currency: string }

export function ledgerCurrency(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z]{3}$/i.test(value) ? value.toLowerCase() : undefined
}

const statementPageSize = 50

export function statementCursor(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value))
    return undefined

  const cursor = Number(value)
  return Number.isSafeInteger(cursor) ? cursor : undefined
}

const partyLedger = `
  SELECT ledger.*, ${ledgerSettlement} AS settlement
  FROM ledger_entries AS ledger
  WHERE ledger.party_type = ? AND ledger.party_id = ?
`

async function ledgerBalances(partyType: PartyType, partyId: number): Promise<Array<{ currency: string, cents: number, pending: number }>> {
  return await db.unsafe(`
    WITH settled AS (${partyLedger})
    SELECT lower(currency) AS currency,
      SUM(CASE WHEN settlement = 'available' THEN amount_cents ELSE 0 END) AS cents,
      SUM(CASE WHEN settlement = 'pending' THEN amount_cents ELSE 0 END) AS pending
    FROM settled
    GROUP BY lower(currency)
    ORDER BY lower(currency)
  `, [partyType, partyId]).execute() as Array<{ currency: string, cents: number, pending: number }>
}

async function marketCurrencies(partyType: PartyType, partyId: number): Promise<string[]> {
  const rows = partyType === 'business'
    ? await db.unsafe(`
        SELECT lower(markets.currency) AS currency
        FROM businesses JOIN markets ON markets.id = businesses.market_id
        WHERE businesses.id = ?
      `, [partyId]).execute() as Array<{ currency: string }>
    : partyType === 'courier'
      ? await db.unsafe(`
          SELECT DISTINCT lower(markets.currency) AS currency
          FROM courier_markets JOIN markets ON markets.id = courier_markets.market_id
          WHERE courier_markets.courier_id = ?
          ORDER BY currency
        `, [partyId]).execute() as Array<{ currency: string }>
      : []

  return rows.length > 0 ? rows.map(row => row.currency) : ['usd']
}

export async function statementFor(partyType: PartyType, partyId: number, currency?: string, before?: number): Promise<Statement | null> {
  // Keep the selected currency, totals, and page on one ledger snapshot.
  return await db.transaction(async () => {
    const name = await partyName(partyType, partyId)
    if (name === null)
      return null

    const totals = await ledgerBalances(partyType, partyId)
    const currencies = totals.length > 0
      ? totals.map(row => row.currency)
      : await marketCurrencies(partyType, partyId)
    const selected = currency === undefined ? currencies[0]! : ledgerCurrency(currency)

    if (!selected || !currencies.includes(selected))
      return null

    const entries = await db.unsafe(`
      WITH settled AS (${partyLedger})
      SELECT kind, SUM(amount_cents) AS cents
      FROM settled
      WHERE lower(currency) = ? AND settlement = 'available'
      GROUP BY kind
    `, [partyType, partyId, selected]).execute() as Array<{ kind: string, cents: number }>

    const rows = await db.unsafe(`
      WITH page AS (
        SELECT * FROM ledger_entries
        WHERE party_type = ? AND party_id = ? AND lower(currency) = ? ${before === undefined ? '' : 'AND id < ?'}
        ORDER BY id DESC LIMIT ?
      )
      SELECT ledger.id, ledger.order_id, ledger.kind, ledger.amount_cents, ledger.description, ledger.description_key, ledger.created_at,
        ${ledgerSettlement} AS settlement, related_order.order_type
      FROM page AS ledger
      LEFT JOIN orders AS related_order ON related_order.id = ledger.order_id
      ORDER BY ledger.id DESC
    `, [partyType, partyId, selected, ...(before === undefined ? [] : [before]), statementPageSize + 1]).execute() as Array<{
      id: number
      order_id: number | null
      order_type: string | null
      kind: string
      amount_cents: number
      description: string | null
      description_key: string | null
      created_at: unknown
      settlement: SettlementStatus
    }>

    const byKind = Object.fromEntries(entries.map(row => [row.kind, row.cents]))
    const selectedBalance = totals.find(row => row.currency === selected)
    const balanceCents = selectedBalance?.cents ?? 0

    return {
      party: { partyType, partyId, name },
      currency: selected,
      currencies,
      balanceCents,
      paidOutCents: byKind.payout ? -byKind.payout : 0,
      outstandingCents: balanceCents,
      pendingCents: selectedBalance?.pending ?? 0,
      byKind,
      ...(partyType === 'courier' && partyId > 0 ? { courierTransfer: await courierTransferSummary(partyId, selected) } : {}),
      lines: rows.slice(0, statementPageSize).map(row => ({
        orderId: row.order_id ?? 0,
        orderType: row.order_type,
        kind: row.kind,
        amountCents: row.amount_cents,
        description: row.description ?? '',
        descriptionKey: statementDescriptionKey(row),
        createdAt: row.created_at,
        settlement: row.settlement,
      })),
      nextCursor: rows.length > statementPageSize ? String(rows[statementPageSize - 1]!.id) : null,
    }
  })
}

/** Record a demo payout in the named currency as a negative ledger entry. */
export async function recordPayout(
  partyType: 'business' | 'courier',
  partyId: number,
  amountCents: number,
  options: { currency?: string, requestId?: string } = {},
): Promise<PayoutResult> {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0)
    return { ok: false, reason: 'invalid' }

  if (!Number.isSafeInteger(partyId) || partyId <= 0)
    return { ok: false, reason: 'party' }

  const selected = ledgerCurrency(options.currency)
  if (options.currency !== undefined && !selected)
    return { ok: false, reason: 'currency' }

  const id = options.requestId?.toLowerCase()
  if (id !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id))
    return { ok: false, reason: 'invalid' }

  return await db.transaction(async () => {
    if (id) {
      const existing = await db.selectFrom('ledger_entries')
        .where('uuid', '=', id)
        .select(['party_type', 'party_id', 'kind', 'amount_cents', 'currency'])
        .executeTakeFirst() as { party_type: string, party_id: number, kind: string, amount_cents: number, currency: string } | undefined

      if (existing) {
        if (existing.kind !== 'payout' || existing.party_type !== partyType || existing.party_id !== partyId
          || existing.amount_cents !== -amountCents || (selected && existing.currency !== selected))
          return { ok: false, reason: 'conflict' }

        return { ok: true, paidCents: amountCents, currency: existing.currency }
      }
    }

    if (await partyName(partyType, partyId) === null)
      return { ok: false, reason: 'party' }

    const balances = await ledgerBalances(partyType, partyId)
    if (!selected && balances.length > 1)
      return { ok: false, reason: 'select_currency' }

    const balance = selected ? balances.find(row => row.currency === selected) : balances[0]
    if (selected && !balance)
      return { ok: false, reason: 'currency' }

    if (!balance || amountCents > balance.cents)
      return { ok: false, reason: 'limit' }

    await db.insertInto('ledger_entries').values({
      uuid: id ?? crypto.randomUUID(),
      order_id: null,
      party_type: partyType,
      party_id: partyId,
      kind: 'payout',
      amount_cents: -amountCents,
      currency: balance.currency,
      ...ledgerDescription('demo_payout'),
      external_reference: '',
    }).execute()

    return { ok: true, paidCents: amountCents, currency: balance.currency }
  }, sqliteWriteOptions())
}

export async function outstandingBalances(): Promise<Balance[]> {
  const rows = await db.unsafe(`
    WITH settled AS (SELECT ledger.*, ${ledgerSettlement} AS settlement FROM ledger_entries AS ledger)
    SELECT ledger.party_type AS partyType, ledger.party_id AS partyId, lower(ledger.currency) AS currency,
      COALESCE(businesses.name, couriers.name) AS name,
      SUM(CASE WHEN settlement = 'available' THEN ledger.amount_cents ELSE 0 END) AS balanceCents,
      SUM(CASE WHEN settlement = 'pending' THEN ledger.amount_cents ELSE 0 END) AS pendingCents
    FROM settled AS ledger
    LEFT JOIN businesses ON ledger.party_type = 'business' AND businesses.id = ledger.party_id
    LEFT JOIN couriers ON ledger.party_type = 'courier' AND couriers.id = ledger.party_id
    GROUP BY ledger.party_type, ledger.party_id, lower(ledger.currency)
    ORDER BY lower(ledger.currency), balanceCents DESC, ledger.party_type, ledger.party_id
  `).execute() as Array<Omit<Balance, 'name'> & { name: string | null }>

  return rows.map(row => ({
    ...row,
    name: specialPartyName(row.partyType, row.partyId) ?? row.name ?? `#${row.partyId}`,
  }))
}

function specialPartyName(partyType: PartyType, partyId: number): string | undefined {
  if (partyType === 'platform')
    return 'Tipami'

  if (partyType === 'tax')
    return 'Sales tax held for remittance'

  if (partyType === 'courier' && partyId === 0)
    return 'Awaiting a courier'
}

async function partyName(partyType: PartyType, partyId: number): Promise<string | null> {
  const special = specialPartyName(partyType, partyId)
  if (special)
    return special

  const table = partyType === 'business' ? 'businesses' : 'couriers'
  const row = await db.selectFrom(table)
    .where('id', '=', partyId)
    .select('name')
    .executeTakeFirst()

  return row?.name ? String(row.name) : null
}
