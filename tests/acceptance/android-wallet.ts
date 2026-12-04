import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import { nativeMoney } from '../../resources/functions/native-api'
import { acceptanceCopy, acceptanceLocales, buyerSchedule, restaurant, reviewBuyerCheckout, slug } from './android-checkout'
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
let previousOrderId = db.query<{ id: number }, []>('SELECT COALESCE(MAX(id), 0) AS id FROM orders').get()!.id
let availableCents = fixtureCreditCents

const device = await startAndroidDevice(sdk, artifactsDirectory)
let walletReview: { locale: typeof acceptanceLocales[number], stage: string, labels: RegExp[] } | undefined
try {
  await device.adb('reverse', 'tcp:47227', 'tcp:47227')
  await device.adb('install', apk)
  await device.open('account')
  await device.enterText('native-account-email', email)
  await device.enterText('native-account-password', DEMO_PASSWORD, false)
  await device.press('Sign in')
  try {
    await device.visible('Sign out', 'up')
  }
  catch (error) {
    const copy = acceptanceCopy('en')
    const nodes = await device.uiNodes()
    const signInStates = [
      'account.sign_in', 'account.one_moment', 'nav.sign_out', 'native.account.credentials_required',
      'native.account.credentials_rejected', 'native.account.sign_in_failed', 'native.account.secure_sign_in_failed',
      'native.account.secure_session_unavailable', 'native.account.load_failed',
    ]
    // Keep the screen state without recording the email, password, or accessibility values.
    const reportedStates = signInStates.filter(key => nodes.some(node =>
      node.text === copy.t(key) || node['content-desc'] === copy.t(key),
    ))
    await Bun.write(resolve(artifactsDirectory, 'wallet-sign-in.json'), JSON.stringify({ reportedStates }, null, 2))
      .catch(() => {})
    throw error
  }

  for (const locale of acceptanceLocales) {
    const copy = acceptanceCopy(locale)
    const language = nativeLanguageOptions.find(entry => entry.code === locale)
    assert(language)
    if (locale !== 'en')
      await device.open('account')
    await device.press(`native-language-${locale}`, 'down')
    await device.visible(copy.t('native.account.language_selected', { language: language.label }))
    const amount = (cents: number) => nativeMoney(cents, '€', locale)

    const schedule = await buyerSchedule(origin)
    await reviewBuyerCheckout(device, 'pickup', schedule, undefined, locale)
    await device.visible(copy.t('checkout.wallet_credit_balance', { amount: amount(availableCents) }), 'down')
    const template = copy.t('checkout.wallet_credit_apply', { amount: '{amount}' })
    const apply = new RegExp(`^${template.split('{amount}').map(RegExp.escape).join('.+')}$`)
    const remove = copy.t('checkout.wallet_credit_remove')
    const due = `${copy.t('checkout.wallet_cash_due')} · ${amount(0)}`
    const id = 'native-checkout-credit'
    walletReview = { locale, stage: 'initial-apply', labels: [apply, new RegExp(`^${RegExp.escape(remove)}$`), new RegExp(`^${RegExp.escape(copy.t('checkout.wallet_cash_due'))} · `)] }
    const credit = (direction: 'up' | 'down', label: RegExp) => device.visible(id, direction, true, undefined, async () =>
      (await device.uiNodes()).some(node => [node.text, node['content-desc']].some(text => text && label.test(text.replace(/\s+/g, ' ').trim()))))
    await device.tapNode(await credit('down', apply))
    walletReview.stage = 'first-applied-quote'
    await device.visible(due, 'down')
    walletReview.stage = 'remove'
    await device.press(remove, 'up')
    walletReview.stage = 'removed-quote'
    const restored = await credit('down', apply)
    assert(!(await device.uiNodes()).some(node => node['resource-id'] === 'native-checkout-credit-summary'), 'Removing credit clears its cash-due breakdown')
    await device.tapNode(restored)
    walletReview.stage = 'second-applied-quote'
    await device.visible(due, 'down')
    walletReview.stage = 'wallet-payment-copy'
    await device.visible(copy.t('checkout.pay_row_wallet_covered'), 'up')
    walletReview = undefined
    await device.screenshot(`pickup-review-${locale}`)
    await device.press('native-place-order', 'down')
    await device.visible(copy.t('status.pending'))
    await device.visible(`${copy.t('checkout.wallet_card_amount')} · ${amount(0)}`, 'down')
    await device.visible(copy.t('tracking.track_order'), 'down')

    const orders = db.query<{
      id: number, total_cents: number, wallet_cents: number, captured_cents: number, card_payments: number, currency: string, scheduled_for: string
    }, [number, number, number]>(`
      SELECT orders.id, orders.currency, orders.scheduled_for, total_amount AS total_cents, checkout_wallet_cents AS wallet_cents,
        (SELECT COALESCE(SUM(amount_cents), 0) FROM order_wallet_allocations
          WHERE order_id = orders.id AND captured_at IS NOT NULL AND released_at IS NULL) AS captured_cents,
        (SELECT COUNT(*) FROM payments WHERE order_id = orders.id) AS card_payments
      FROM orders WHERE id > ? AND customer_id = ? AND business_id = ? AND order_type = 'PICKUP'
    `).all(previousOrderId, customerId, business.id)
    assert.equal(orders.length, 1)
    const order = orders[0]!
    assert(order.total_cents > 0 && order.total_cents <= availableCents)
    assert.equal(order.wallet_cents, order.total_cents)
    assert.equal(order.captured_cents, order.total_cents)
    assert.equal(order.card_payments, 0)
    assert.equal(order.currency, 'eur')
    assert.equal(order.scheduled_for, schedule.slot)
    availableCents -= order.captured_cents
    previousOrderId = order.id

    await device.press(copy.t('tracking.track_order'), 'down')
    await device.visible('native-track-scroll')
    await device.visible(restaurant)
    await device.visible(amount(order.total_cents), 'down')
    await device.screenshot(`pickup-tracking-${locale}`)
    await device.press(copy.t('nav.orders'))
    await device.visible('native-orders-scroll')
    await device.visible(restaurant, 'down')
    console.log(JSON.stringify({ locale, ...order }))
  }
}
catch (error) {
  if (walletReview) {
    const { locale, stage, labels } = walletReview
    const nodes = await device.uiNodes()
    const controls = nodes.flatMap((node) => {
      const id = node['resource-id'] ?? ''
      const texts = [node.text, node['content-desc']].map(text => text?.replace(/\s+/g, ' ').trim() || '')
      const summary = texts.find(text => labels.some(label => label.test(text)))
      return summary || id.startsWith('native-checkout-') ? [{ id, summary, enabled: node.enabled === 'true', bounds: node.bounds }] : []
    })
    await Bun.write(resolve(artifactsDirectory, 'wallet-review.json'), JSON.stringify({ locale, stage, controls }, null, 2)).catch(() => {})
  }
  throw error
}
finally {
  await device.dispose()
}
