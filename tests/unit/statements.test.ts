import { describe, expect, test } from 'bun:test'
import { outstandingBalances, recordPayout, statementFor } from '../../app/Actions/Money/statements'
import { balancesByCurrency, ledgerAmount, loadOlderStatement } from '../../resources/functions/ledger'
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

  test('returns display keys for earlier and new system entries while preserving recorded descriptions', async () => {
    const [businessId] = database.seed('businesses', [factory.business()])
    const [orderId] = database.seed('orders', [{ uuid: crypto.randomUUID(), business_id: businessId, status: 'DELIVERED', order_type: 'PICKUP', total_amount: 900 }])
    const entries = [
      { kind: 'order_revenue', amount_cents: 900, description: 'Food and drink' },
      { kind: 'refund', amount_cents: -100, description: 'Dine-in share refund' },
      { kind: 'payout', amount_cents: -200, description: 'Stripe transfer to merchant balance', description_key: 'stripe_merchant_transfer' },
      { kind: 'payout', amount_cents: 200, description: 'Stripe transfer reversal', description_key: 'stripe_transfer_reversal' },
      { kind: 'adjustment', amount_cents: 50, description: 'Food and drink' },
      { kind: 'adjustment', amount_cents: 25, description: 'Reimbursement for bottled water' },
    ]
    database.seed('ledger_entries', entries.map(entry => ({
      uuid: crypto.randomUUID(), order_id: orderId, party_type: 'business', party_id: businessId, currency: 'usd', ...entry,
    })))

    const statement = await statementFor('business', businessId!, 'usd')
    expect(statement?.outstandingCents).toBe(875)
    expect(statement?.lines.map(({ description, descriptionKey, settlement }) => ({ description, descriptionKey, settlement }))).toEqual([
      { description: 'Reimbursement for bottled water', descriptionKey: null, settlement: 'available' },
      { description: 'Food and drink', descriptionKey: null, settlement: 'available' },
      { description: 'Stripe transfer reversal', descriptionKey: 'stripe_transfer_reversal', settlement: 'available' },
      { description: 'Stripe transfer to merchant balance', descriptionKey: 'stripe_merchant_transfer', settlement: 'available' },
      { description: 'Dine-in share refund', descriptionKey: 'dine_share_refund', settlement: 'available' },
      { description: 'Food and drink', descriptionKey: 'food_and_drink', settlement: 'available' },
    ])
    assertDatabaseHas('ledger_entries', { order_id: orderId, kind: 'order_revenue', description: 'Food and drink', description_key: null })
  })

  test('pages through a currency without duplicates after a deposit and totals the full ledger', async () => {
    for (let index = 1; index <= 105; index++) {
      credit('platform', 0, index % 2 ? 'EUR' : 'eur', index, 'service_fee')
      credit('platform', 0, 'usd', 9, 'service_fee')
    }

    const first = (await statementFor('platform', 0, 'eur'))!
    expect(first.outstandingCents).toBe(5565)
    expect(first.lines).toHaveLength(50)
    expect(first.nextCursor).not.toBeNull()
    credit('platform', 0, 'eur', 106, 'service_fee')
    credit('platform', 0, 'eur', -5, 'payout')

    const second = await loadOlderStatement(first, async (path) => {
      const params = new URL(path, 'https://tipami.test').searchParams
      expect(params.get('currency')).toBe('eur')
      expect(params.get('before')).toBe(first.nextCursor)
      return (await statementFor('platform', 0, 'eur', Number(params.get('before'))))!
    })
    expect(second.lines).toHaveLength(100)
    expect(second.outstandingCents).toBe(5666)
    expect(second.paidOutCents).toBe(5)
    expect(second.byKind).toEqual({ service_fee: 5671, payout: -5 })

    const last = (await statementFor('platform', 0, 'eur', Number(second.nextCursor)))!
    expect(last.nextCursor).toBeNull()
    expect(last.balanceCents).toBe(second.balanceCents)
    expect([...second.lines, ...last.lines].map(line => line.amountCents))
      .toEqual(Array.from({ length: 105 }, (_, index) => 105 - index))
    expect((await statementFor('platform', 0, 'usd'))?.outstandingCents).toBe(945)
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
    assertDatabaseHas('ledger_entries', { party_id: courier, kind: 'payout', currency: 'eur', amount_cents: -250, description_key: 'demo_payout' })
  })

  test('preserves an old single-stop delivery and an old payout while holding an in-flight order', async () => {
    const [courier] = database.seed('couriers', [factory.courier()])
    const [orderDelivered, orderPending] = database.seed('orders', [
      { uuid: crypto.randomUUID(), status: 'DELIVERED', order_type: 'DELIVERY', total_amount: 2000 },
      { uuid: crypto.randomUUID(), status: 'SHIPPED', order_type: 'DELIVERY', total_amount: 2000 },
    ])
    const [route] = database.seed('delivery_routes', [{ uuid: crypto.randomUUID(), courier_id: courier, courier: 'Courier', vehicle: 'Bike', stops: 1, delivery_time: 10, total_distance: 1, last_active: new Date().toISOString(), status: 'completed' }])
    database.seed('delivery_stops', [{
      uuid: crypto.randomUUID(), order_id: orderDelivered, delivery_route_id: route, address: 'Example', type: 'dropoff', status: 'completed',
    }])
    database.seed('ledger_entries', [
      { order_id: orderDelivered, kind: 'delivery_fee', amount_cents: 400 },
      { order_id: orderPending, kind: 'delivery_fee', amount_cents: 700 },
      { order_id: null, kind: 'payout', amount_cents: -250 },
    ].map(row => ({ ...row, uuid: crypto.randomUUID(), party_type: 'courier', party_id: courier, currency: 'usd' })))

    expect(await statementFor('courier', courier!, 'usd')).toMatchObject({
      outstandingCents: 150, paidOutCents: 250, pendingCents: 700,
      lines: [{ settlement: 'available' }, { settlement: 'pending' }, { settlement: 'available' }],
    })
    expect(await outstandingBalances()).toMatchObject([{ partyId: courier, balanceCents: 150, pendingCents: 700 }])
    expect(await recordPayout('courier', courier!, 151, { currency: 'usd' })).toEqual({ ok: false, reason: 'limit' })
  })

  test('a failed required pickup or a different completing courier cannot release a fee', async () => {
    const [assignee, other] = database.seed('couriers', [factory.courier(), factory.courier()])
    const [order] = database.seed('orders', [{ uuid: crypto.randomUUID(), status: 'DELIVERED', order_type: 'DELIVERY', total_amount: 2000 }])
    const [route, otherRoute] = database.seed('delivery_routes', [assignee, other].map(courier => ({
      uuid: crypto.randomUUID(), courier_id: courier, courier: 'Courier', vehicle: 'Bike', stops: 1, delivery_time: 10, total_distance: 1, last_active: new Date().toISOString(), status: 'completed',
    })))
    database.seed('delivery_stops', [
      { delivery_route_id: route, type: 'pickup', status: 'failed' },
      { delivery_route_id: route, type: 'dropoff', status: 'completed' },
      { delivery_route_id: otherRoute, type: 'dropoff', status: 'completed' },
    ].map(row => ({ ...row, uuid: crypto.randomUUID(), order_id: order, address: 'Example' })))
    database.seed('ledger_entries', [{
      uuid: crypto.randomUUID(), order_id: order, party_type: 'courier', party_id: assignee, kind: 'delivery_fee', amount_cents: 400, currency: 'usd',
    }])

    expect(await statementFor('courier', assignee!, 'usd')).toMatchObject({
      outstandingCents: 0, pendingCents: 0, lines: [{ settlement: 'unearned' }],
    })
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
