import { describe, expect, test } from 'bun:test'
import { outstandingBalances, recordPayout, statementFor } from '../../app/Actions/Money/statements'
import { balancesByCurrency, ledgerAmount } from '../../resources/functions/ledger'
import { assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

function credit(partyType: string, partyId: number, currency: string, cents: number, kind = 'delivery_fee') {
  database.seed('ledger_entries', [{
    uuid: crypto.randomUUID(),
    party_type: partyType,
    party_id: partyId,
    kind,
    currency,
    amount_cents: cents,
  }])
}

describe('currency-scoped settlement', () => {
  test('groups merchant, courier, platform and tax balances without exchanging currencies', async () => {
    const [courier] = database.seed('couriers', [factory.courier()])
    const [us, de] = database.seed('markets', [factory.market(), factory.market({ currency: 'eur' })])
    database.seed('courier_markets', [{ courier_id: courier, market_id: us }, { courier_id: courier, market_id: de }])
    const [business] = database.seed('businesses', [factory.business({ market_id: us })])
    credit('courier', courier!, 'usd', 400)
    credit('courier', courier!, 'EUR', 500)
    credit('courier', courier!, 'eur', 50, 'tip')
    credit('business', business!, 'usd', 1200, 'order_revenue')
    credit('platform', 0, 'usd', 150, 'service_fee')
    credit('platform', 0, 'eur', 168, 'service_fee')
    credit('tax', 0, 'usd', 162, 'tax_collected')
    credit('tax', 0, 'eur', 230, 'tax_collected')

    const groups = balancesByCurrency(await outstandingBalances())
    expect(groups.map(({ currency, owedCents, platformCents, taxCents }) => ({ currency, owedCents, platformCents, taxCents }))).toEqual([
      { currency: 'eur', owedCents: 550, platformCents: 168, taxCents: 230 },
      { currency: 'usd', owedCents: 1600, platformCents: 150, taxCents: 162 },
    ])
    expect((await statementFor('platform', 0, 'usd'))?.lines.map(line => line.amountCents)).toEqual([150])
    expect((await statementFor('tax', 0, 'eur'))?.outstandingCents).toBe(230)
    expect(await statementFor('courier', courier!, 'EUR')).toMatchObject({
      currency: 'eur',
      currencies: ['eur', 'usd'],
      balanceCents: 550,
      paidOutCents: 0,
      byKind: { tip: 50, delivery_fee: 500 },
      lines: [{ amountCents: 50 }, { amountCents: 500 }],
    })
    expect(await statementFor('courier', courier!, 'gbp')).toBeNull()
    expect(ledgerAmount(-250, 'eur', 'en-US')).toBe('-€2.50')
  })

  test('uses the market currency for an empty statement', async () => {
    const [market] = database.seed('markets', [factory.market({ currency: 'eur' })])
    const [business] = database.seed('businesses', [factory.business({ market_id: market })])
    expect(await statementFor('business', business!)).toMatchObject({
      currency: 'eur',
      currencies: ['eur'],
      outstandingCents: 0,
      lines: [],
    })
  })

  test('returns the latest fifty lines of the selected currency and totals the full ledger', async () => {
    for (let index = 0; index < 55; index++) {
      credit('platform', 0, 'eur', 1, 'service_fee')
      credit('platform', 0, 'usd', 9, 'service_fee')
    }

    const statement = await statementFor('platform', 0, 'eur')
    expect(statement?.balanceCents).toBe(55)
    expect(statement?.lines).toHaveLength(50)
    expect(statement?.lines.every(line => line.amountCents === 1)).toBe(true)
  })

  test('requires a currency for mixed balances and refuses to borrow from a second currency', async () => {
    const [courier] = database.seed('couriers', [factory.courier()])
    credit('courier', courier!, 'usd', 400)
    credit('courier', courier!, 'eur', 550)

    expect(await recordPayout('courier', courier!, 200)).toEqual({ ok: false, reason: 'select_currency' })
    expect(await recordPayout('courier', courier!, 800, { currency: 'eur' })).toEqual({ ok: false, reason: 'limit' })
    expect(await recordPayout('courier', courier!, 100, { currency: 'gbp' })).toEqual({ ok: false, reason: 'currency' })
    expect(await recordPayout('courier', courier!, 100.5, { currency: 'eur' })).toEqual({ ok: false, reason: 'invalid' })
    expect(await recordPayout('courier', courier!, 250, { currency: 'EUR' })).toEqual({ ok: true, currency: 'eur', paidCents: 250 })

    expect((await statementFor('courier', courier!, 'usd'))?.outstandingCents).toBe(400)
    expect(await statementFor('courier', courier!, 'eur')).toMatchObject({ outstandingCents: 300, paidOutCents: 250 })
    assertDatabaseHas('ledger_entries', { party_id: courier, kind: 'payout', currency: 'eur', amount_cents: -250 })
  })

  test('cannot pay the unassigned courier balance', async () => {
    credit('courier', 0, 'usd', 500)
    expect(await recordPayout('courier', 0, 500, { currency: 'usd' })).toEqual({ ok: false, reason: 'party' })
    expect((await statementFor('courier', 0, 'usd'))?.outstandingCents).toBe(500)
  })

  test('serializes two concurrent payouts against the same limit', async () => {
    const [courier] = database.seed('couriers', [factory.courier()])
    credit('courier', courier!, 'usd', 1000)

    const results = await Promise.all([
      recordPayout('courier', courier!, 700, { currency: 'usd' }),
      recordPayout('courier', courier!, 700, { currency: 'usd' }),
    ])

    expect(results).toContainEqual({ ok: true, currency: 'usd', paidCents: 700 })
    expect(results).toContainEqual({ ok: false, reason: 'limit' })
    expect((await statementFor('courier', courier!, 'usd'))?.outstandingCents).toBe(300)
  })

  test('a retry returns the same result even after the balance is spent', async () => {
    const [courier] = database.seed('couriers', [factory.courier()])
    credit('courier', courier!, 'usd', 700)
    credit('courier', courier!, 'eur', 500)

    const request = { currency: 'usd', requestId: crypto.randomUUID() }
    const results = await Promise.all([
      recordPayout('courier', courier!, 700, request),
      recordPayout('courier', courier!, 700, request),
    ])
    expect(results).toEqual(Array.from({ length: 2 }, () => ({ ok: true, currency: 'usd', paidCents: 700 })))
    expect(await recordPayout('courier', courier!, 700, { ...request, currency: 'eur' })).toEqual({ ok: false, reason: 'conflict' })
    expect(await recordPayout('courier', courier!, 600, request)).toEqual({ ok: false, reason: 'conflict' })
    expect((await statementFor('courier', courier!, 'usd'))?.outstandingCents).toBe(0)
    expect((await statementFor('courier', courier!, 'eur'))?.outstandingCents).toBe(500)
  })
})
