import type { CourierTransferProvider, WalletTransfer } from '../../app/Actions/Payment/wallet-transfer-provider'
import { expect, test } from 'bun:test'
import { courierStripeTransferTotals, reconcilePendingCourierTransfers, settleCourierTransfer } from '../../app/Actions/Courier/transfer'
import { statementFor } from '../../app/Actions/Money/statements'
import { assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()
const account = 'acct_TestCourier'

function completedDelivery(courierId: number, currency: 'usd' | 'eur', stripePaid: boolean, cents: number) {
  const total = 2000
  const [order] = database.seed('orders', [{
    uuid: crypto.randomUUID(), status: 'DELIVERED', order_type: 'DELIVERY', total_amount: total,
    requires_checkout_payment: Number(stripePaid), currency,
  }])
  const [route] = database.seed('delivery_routes', [{
    uuid: crypto.randomUUID(), courier_id: courierId, courier: 'Courier', vehicle: 'Bike', stops: 1,
    delivery_time: 10, total_distance: 1, last_active: new Date().toISOString(), status: 'completed',
  }])
  database.seed('delivery_stops', [{
    uuid: crypto.randomUUID(), order_id: order, delivery_route_id: route, address: 'Example', type: 'dropoff', status: 'completed',
  }])
  if (stripePaid) {
    database.seed('payments', [{
      uuid: crypto.randomUUID(), order_id: order, status: 'succeeded', payment_provider: 'stripe',
      transaction_id: 'pi_' + crypto.randomUUID().replaceAll('-', ''), currency, amount: total, method: 'creditCard',
    }])
  }
  database.seed('ledger_entries', [{
    uuid: crypto.randomUUID(), order_id: order, party_type: 'courier', party_id: courierId,
    kind: 'delivery_fee', currency, amount_cents: cents,
  }])
}

function setup(currency: 'usd' | 'eur' = 'usd') {
  const [courier] = database.seed('couriers', [factory.courier()])
  const courierId = courier!
  completedDelivery(courierId, currency, true, 1000)
  completedDelivery(courierId, currency, false, 200)
  const transfers = new Map<string, WalletTransfer>()
  const readiness = async () => ({ state: 'ready' as const, stripeAccountId: account, payoutsEnabled: true, settlementCurrency: currency })
  const controls = { funds: 1000, sends: 0, loseResponse: false, recipientCents: 1000, sourceCurrency: currency, failBeforeCreate: false }
  const provider: CourierTransferProvider = {
    funding: async (_account, _currency, cents) => controls.funds ? ({
      currency: controls.sourceCurrency, cents,
      fxQuote: controls.sourceCurrency === currency ? null : 'fxq_Test',
      fxExpiresAt: controls.sourceCurrency === currency ? null : 1500,
    }) : null,
    available: async () => controls.funds,
    list: async group => ({ has_more: false, data: transfers.has(group) ? [transfers.get(group)!] : [] }),
    createCourier: async (destination, group, request, funding) => {
      controls.sends++
      expect(destination).toBe(account)
      if (controls.failBeforeCreate)
        throw new Error('request outcome unknown')
      const transfer = {
        id: 'tr_TestCourier', livemode: false, amount: funding.cents, amount_reversed: 0,
        currency: funding.currency, destination, destination_payment: 'py_TestCourier',
        metadata: { tipamiCourierTransfer: request }, reversed: false, source_transaction: null, source_type: 'card',
        transfer_group: group,
      }
      transfers.set(group, transfer)
      if (controls.loseResponse)
        throw new Error('connection closed after Stripe stored the transfer')
      return transfer
    },
    recipientPayment: async (_account, id) => ({
      id, livemode: false, amount: 1000, currency: controls.sourceCurrency, paid: true, source_transfer: 'tr_TestCourier',
      balance_transaction: { source: id, currency, net: controls.recipientCents },
    }),
  }
  const send = (requestId: string, cents = 1000, now = 1000) => settleCourierTransfer(
    courierId, cents, currency, requestId, async () => provider, readiness, () => now,
  )
  const reconcile = (now: number) => reconcilePendingCourierTransfers(async () => provider, readiness, () => now)
  return { controls, courierId, send, provider, reconcile }
}

test('moves only eligible paid delivery earnings and records one verified Stripe transfer across retries', async () => {
  const { controls, courierId, send } = setup()
  const request = crypto.randomUUID()
  expect((await statementFor('courier', courierId, 'usd'))?.courierTransfer).toEqual({ eligibleCents: 1000, pending: null })
  expect(await send(request, 1200)).toEqual({ ok: false, reason: 'limit' })
  controls.loseResponse = true
  expect(await send(request)).toEqual({ ok: true, state: 'awaiting_confirmation' })
  expect(await courierStripeTransferTotals(courierId)).toEqual([{ currency: 'usd', pendingCents: 1000, sentCents: 0 }])
  expect(await statementFor('courier', courierId, 'usd')).toMatchObject({
    outstandingCents: 1200, paidOutCents: 0, courierTransfer: { eligibleCents: 0, pending: { requestId: request, amountCents: 1000 } },
  })
  expect(await send(crypto.randomUUID())).toEqual({ ok: false, reason: 'conflict' })
  expect(await send(request, 999)).toEqual({ ok: false, reason: 'conflict' })

  // Even after the safely replayable window, the stored Stripe transfer can be recovered.
  const results = await Promise.all([send(request, 1000, 90000), send(request, 1000, 90000)])
  expect(results).toEqual([{ ok: true, state: 'settled' }, { ok: true, state: 'settled' }])
  expect(controls.sends).toBe(1)
  expect(await courierStripeTransferTotals(courierId)).toEqual([{ currency: 'usd', pendingCents: 0, sentCents: 1000 }])
  expect(await statementFor('courier', courierId, 'usd')).toMatchObject({
    outstandingCents: 200, paidOutCents: 1000, courierTransfer: { eligibleCents: 0, pending: null },
  })
  assertDatabaseHas('ledger_entries', {
    party_id: courierId, kind: 'payout', amount_cents: -1000, currency: 'usd',
    description_key: 'stripe_courier_transfer', external_reference: 'tr_TestCourier',
  })
})

test('checks the exact amount and currency credited to a EUR courier before writing the ledger', async () => {
  const { controls, courierId, send } = setup('eur')
  controls.sourceCurrency = 'usd'
  controls.recipientCents = 999
  const request = crypto.randomUUID()
  expect(await send(request)).toEqual({ ok: true, state: 'review' })
  expect((await statementFor('courier', courierId, 'eur'))?.paidOutCents).toBe(0)
  controls.recipientCents = 1000
  expect(await send(request)).toEqual({ ok: true, state: 'settled' })
  expect(controls.sends).toBe(1)
  expect((await statementFor('courier', courierId, 'eur'))?.paidOutCents).toBe(1000)
})

test('holds the same request while Stripe balance is insufficient and prevents transfers to an unready account', async () => {
  const { controls, courierId, send, provider } = setup()
  const request = crypto.randomUUID()
  expect(await settleCourierTransfer(courierId, 1000, 'usd', request, async () => provider, async () => ({
    state: 'onboarding', stripeAccountId: account, payoutsEnabled: false,
  }))).toEqual({ ok: false, reason: 'unavailable' })
  expect(await settleCourierTransfer(courierId, 1000, 'usd', request, async () => provider, async () => ({
    state: 'ready', stripeAccountId: account, payoutsEnabled: true, settlementCurrency: 'eur',
  }))).toEqual({ ok: false, reason: 'unavailable' })
  controls.funds = 0
  expect(await send(request)).toEqual({ ok: true, state: 'awaiting_balance' })
  expect(controls.sends).toBe(0)
  controls.funds = 1000
  expect(await send(request)).toEqual({ ok: true, state: 'settled' })
  expect(controls.sends).toBe(1)
})

test('does not resend an uncertain transfer after the Stripe replay window', async () => {
  const { controls, courierId, send, reconcile } = setup()
  const request = crypto.randomUUID()
  controls.failBeforeCreate = true
  expect(await send(request)).toEqual({ ok: true, state: 'awaiting_confirmation' })
  controls.failBeforeCreate = false
  expect(await reconcile(90000)).toBe(1)
  expect(await reconcile(91000)).toBe(0)
  expect(controls.sends).toBe(1)
  expect(await statementFor('courier', courierId, 'usd')).toMatchObject({
    paidOutCents: 0, courierTransfer: { pending: { needsReview: true } },
  })
})

test('a scheduled check finds a transfer after the HTTP response is lost', async () => {
  const { controls, courierId, send, reconcile } = setup()
  controls.loseResponse = true
  expect(await send(crypto.randomUUID())).toEqual({ ok: true, state: 'awaiting_confirmation' })
  expect(await reconcile(1059)).toBe(0)
  expect(await reconcile(1060)).toBe(1)
  expect(controls.sends).toBe(1)
  expect(await courierStripeTransferTotals(courierId)).toEqual([{ currency: 'usd', pendingCents: 0, sentCents: 1000 }])
})

test('widening the Stripe funding balance lets the scheduled job finish a reserved request', async () => {
  const { controls, courierId, send, reconcile } = setup()
  controls.funds = 0
  expect(await send(crypto.randomUUID())).toEqual({ ok: true, state: 'awaiting_balance' })
  expect(await reconcile(1299)).toBe(0)
  expect(await reconcile(1300)).toBe(1)
  expect(controls.sends).toBe(0)
  controls.funds = 1000
  expect(await reconcile(1600)).toBe(1)
  expect(controls.sends).toBe(1)
  expect(await courierStripeTransferTotals(courierId)).toEqual([{ currency: 'usd', pendingCents: 0, sentCents: 1000 }])
})

test('resumes a durable reservation after the initiating process exits and overlapping jobs claim it once', async () => {
  const { controls, courierId, reconcile } = setup()
  database.seed('courier_transfers', [{
    request_id: crypto.randomUUID(), courier_id: courierId, currency: 'usd', amount_cents: 1000, stripe_account_id: account,
    next_reconcile_at: 1120,
  }])
  expect(await reconcile(1119)).toBe(0)
  const processed = await Promise.all([reconcile(1120), reconcile(1120)])
  expect(processed.reduce((sum, count) => sum + count, 0)).toBe(1)
  expect(controls.sends).toBe(1)
  expect(await courierStripeTransferTotals(courierId)).toEqual([{ currency: 'usd', pendingCents: 0, sentCents: 1000 }])
})
