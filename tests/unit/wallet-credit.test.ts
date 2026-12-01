import { expect, test } from 'bun:test'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { captureOrderWalletCredit, reserveOrderWalletCredit, walletCreditBalance } from '../../app/Actions/Loyalty/wallet-credit'
import { recordOrderCancellation } from '../../app/Actions/Order/cancel'
import { customerForVisitor, customerIdsForBuyer, linkVisitorToUser } from '../../app/Actions/Visitor/identity'
import { assertDatabaseCount, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()
const buyer = { visitorToken: 'walletcustomer123456', userId: null }

async function fixtures() {
  const customerId = (await customerForVisitor(buyer.visitorToken))!
  const [one, two] = database.seed('businesses', [factory.business({ slug: 'wallet-one' }), factory.business({ slug: 'wallet-two' })])
  const order = (businessId: number, id = customerId, currency = 'USD') => database.seed('orders', [{
    uuid: crypto.randomUUID(), customer_id: id, business_id: businessId,
    order_type: 'PICKUP', status: 'PENDING', total_amount: 800, currency,
  }])[0]!
  const credit = (cents: number, businessId: number | null, currency = 'usd', expiresAt: string | null = null) => {
    database.seed('store_credits', [{
      uuid: crypto.randomUUID(), customer_id: customerId, business_id: businessId,
      currency, amount_cents: cents, expires_at: expiresAt,
    }])
  }
  return { customerId, one: one!, two: two!, order, credit }
}

test('reserves the original grants once, across concurrent orders and merchants', async () => {
  const { customerId, one, two, order, credit } = await fixtures()
  credit(300, one)
  credit(500, null)
  credit(1100, two, 'eur')
  credit(1200, null, 'usd', '2000-01-01T00:00:00Z')
  const first = order(one)
  const second = order(two)
  const [left, right] = await Promise.all([
    reserveOrderWalletCredit(first, buyer, 800), reserveOrderWalletCredit(second, buyer, 800),
  ])
  expect((left ?? 0) + (right ?? 0)).toBe(800)
  expect(await reserveOrderWalletCredit(first, buyer, 800)).toBe(left)
  expect(await walletCreditBalance([customerId], 'usd', two)).toBe(0)
  expect(await walletCreditBalance([customerId], 'eur', two)).toBe(1100)
})

test('a signed-in buyer can spend linked guest credit and cancellation restores its original scope', async () => {
  const { one, two, order, credit } = await fixtures()
  credit(200, one)
  credit(100, null)
  const [userId] = database.seed('users', [{ name: 'Buyer', email: 'wallet@example.invalid', password: 'test' }])
  expect((await linkVisitorToUser(userId!, buyer.visitorToken)).linked).toBe(true)
  expect(await customerIdsForBuyer(buyer.visitorToken)).toEqual([])
  const id = order(one)
  expect(await reserveOrderWalletCredit(id, buyer, 300)).toBeNull()
  expect(await reserveOrderWalletCredit(id, { visitorToken: null, userId: userId! }, 300)).toBe(300)
  expect(await captureOrderWalletCredit(id, 299)).toBe(false)
  expect(await captureOrderWalletCredit(id, 300)).toBe(true)
  expect(await captureOrderWalletCredit(id, 300)).toBe(true)
  await db.transaction(() => recordOrderCancellation(id, null), sqliteWriteOptions())
  await db.transaction(() => recordOrderCancellation(id, null), sqliteWriteOptions())
  expect(await captureOrderWalletCredit(id, 300)).toBe(false)
  expect(await walletCreditBalance(await customerIdsForBuyer(null, userId), 'usd', one)).toBe(300)
  expect(await walletCreditBalance(await customerIdsForBuyer(null, userId), 'usd', two)).toBe(100)
})

test('concurrent reservations either preserve the exact reviewed tender or leave every grant untouched', async () => {
  const { customerId, one, two, credit, order } = await fixtures()
  credit(200, null)
  credit(700, null)
  const first = order(one)
  const second = order(two)
  const results = await Promise.all([
    reserveOrderWalletCredit(first, buyer, 600), reserveOrderWalletCredit(second, buyer, 600),
  ])

  expect(results.filter(result => result === 600)).toHaveLength(1)
  expect(results.filter(result => result === null)).toHaveLength(1)
  const winner = results[0] === 600 ? first : second
  expect(await reserveOrderWalletCredit(winner, buyer, 600)).toBe(600)
  expect(await reserveOrderWalletCredit(winner, buyer, 700)).toBeNull()
  expect(await walletCreditBalance([customerId], 'usd', two)).toBe(300)
  expect(await captureOrderWalletCredit(winner === first ? second : first, 300)).toBe(false)
})

test('legacy merchant debits reduce global funds available at other merchants', async () => {
  const { customerId, one, two, credit, order } = await fixtures()
  credit(300, one)
  credit(500, null)
  credit(-400, one)
  expect(await walletCreditBalance([customerId], 'usd', two)).toBe(400)
  expect(await reserveOrderWalletCredit(order(two, customerId, 'EUR'), buyer, 200)).toBeNull()
  assertDatabaseCount('order_wallet_allocations', 0)
})

test('release keeps a grant’s original expiry', async () => {
  const { customerId, one, order, credit } = await fixtures()
  credit(300, null)
  const id = order(one)
  expect(await reserveOrderWalletCredit(id, buyer, 300)).toBe(300)
  await db.updateTable('store_credits').set({ expires_at: '2000-01-01T00:00:00Z' })
    .where('customer_id', '=', customerId).execute()
  await db.transaction(() => recordOrderCancellation(id, null), sqliteWriteOptions())
  expect(await walletCreditBalance([customerId], 'usd', one)).toBe(0)
})
