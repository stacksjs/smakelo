import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { nativeMoney } from '../../resources/functions/native-api'
import { buyerSchedule, restaurant, reviewBuyerCheckout, slug } from './android-checkout'
import { startAndroidDevice } from './android-device'

const [apk, databasePath, artifactsDirectory] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
const origin = 'http://localhost:47227'
assert(apk && databasePath && artifactsDirectory && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')
assert(process.env.APP_ENV === 'development' && process.env.APP_URL === origin
  && resolve(process.env.DB_DATABASE_PATH ?? '') === resolve(databasePath), 'Use the isolated wallet acceptance environment')

const response = await fetch(origin + '/api/payment/notice', { signal: AbortSignal.timeout(20_000) })
assert.equal(response.status, 200)
assert.equal((await response.json()).data?.sandbox, true)

using db = new Database(databasePath)
db.exec('PRAGMA busy_timeout = 5000')
const email = 'customer@tipami.test'
const buyer = db.query<{ id: number, name: string }, [string]>(
  'SELECT id, name FROM users WHERE email = ?',
).get(email)
assert(buyer, 'The isolated demo buyer must be seeded')
const business = db.query<{ id: number }, [string]>(
  'SELECT id FROM businesses WHERE slug = ? AND is_partner = 1',
).get(slug)
assert(business, 'The isolated restaurant must be seeded')
const fixtureCreditCents = 2500
const customerId = db.transaction(() => {
  const address = `account-${buyer.id}@demo.tipami.invalid`
  const customer = db.query<{ id: number }, [string, number]>(
    'SELECT id FROM customers WHERE email = ? AND user_id = ?',
  ).get(address, buyer.id) ?? db.query<{ id: number }, [string, string, string, number]>(
    "INSERT INTO customers (uuid, name, email, user_id, avatar) VALUES (?, ?, ?, ?, '') RETURNING id",
  ).get(crypto.randomUUID(), buyer.name, address, buyer.id)
  assert(customer)
  db.query("INSERT INTO store_credits (uuid, customer_id, business_id, currency, amount_cents) VALUES (?, ?, ?, 'eur', ?)")
    .run(crypto.randomUUID(), customer.id, business.id, fixtureCreditCents)
  return customer.id
})()
const firstOrderId = db.query<{ id: number }, []>('SELECT COALESCE(MAX(id), 0) AS id FROM orders').get()!.id
const amount = (cents: number) => nativeMoney(cents, '€', 'en')

const device = await startAndroidDevice(sdk, artifactsDirectory)
try {
  await device.adb('reverse', 'tcp:47227', 'tcp:47227')
  await device.adb('install', apk)
  await device.open('account')
  await device.enterText('native-account-email', email)
  await device.enterText('native-account-password', DEMO_PASSWORD, false)
  await device.press('Sign in')
  await device.visible('Sign out', 'down')

  await reviewBuyerCheckout(device, 'pickup', await buyerSchedule(origin))
  await device.visible(`${amount(fixtureCreditCents)} available`, 'down')
  await device.press('native-checkout-credit', 'down')
  await device.visible(`Amount due · ${amount(0)}`, 'down')
  await device.press('Remove credit', 'up')
  await device.press('native-checkout-credit', 'down')
  await device.visible(`Amount due · ${amount(0)}`, 'down')
  await device.press('native-place-order', 'down')
  await device.visible('Order received')
  await device.visible(`Card amount · ${amount(0)}`, 'down')
  await device.visible('Track order', 'down')

  const orders = db.query<{
    id: number, total_cents: number, wallet_cents: number, captured_cents: number, card_payments: number
  }, [number, number, number]>(`
    SELECT orders.id, total_amount AS total_cents, checkout_wallet_cents AS wallet_cents,
      (SELECT COALESCE(SUM(amount_cents), 0) FROM order_wallet_allocations
        WHERE order_id = orders.id AND captured_at IS NOT NULL AND released_at IS NULL) AS captured_cents,
      (SELECT COUNT(*) FROM payments WHERE order_id = orders.id) AS card_payments
    FROM orders WHERE id > ? AND customer_id = ? AND business_id = ? AND order_type = 'PICKUP'
  `).all(firstOrderId, customerId, business.id)
  assert.equal(orders.length, 1)
  const order = orders[0]!
  assert(order.total_cents > 0 && order.total_cents <= fixtureCreditCents)
  assert.equal(order.wallet_cents, order.total_cents)
  assert.equal(order.captured_cents, order.total_cents)
  assert.equal(order.card_payments, 0)
  await device.press('Track order', 'down')
  await device.visible('native-track-scroll')
  await device.visible(restaurant)
  await device.visible(amount(order.total_cents), 'down')
  console.log(JSON.stringify(order))
}
finally {
  await device.dispose()
}
