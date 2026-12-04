import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { MerchantBoard } from '../../app/Actions/Merchant/board'
import { strict as assert } from 'node:assert'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { generateXcodeProject, resolveXcodegen } from '@stacksjs/actions/build/ios-toolchain'
import { prepareIosSimulatorDriver, serializeSimulatorSteps } from '@stacksjs/mobile/testing'
import { waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import mobile from '../../config/mobile'
import { createNativeApi, nativeMoney } from '../../resources/functions/native-api'
import { buyerSchedule, city, confirmation, dish, restaurant, slug, street } from './android-checkout'
import { reportPaymentAccessibility, reportPaymentConsent } from './ios-payment-accessibility'

const [appPath, artifactPath] = Bun.argv.slice(2)
const simulator = Bun.env.TIPAMI_IOS_TEST_DEVICE
assert(appPath && artifactPath && simulator, 'Supply the hosted app, artifact directory, and a dedicated simulator ID')
const artifacts = resolve(artifactPath)
await mkdir(artifacts, { recursive: true })
const origin = 'https://tipami.org'
const total = 1_103
const tip = 200
const buyerEmail = 'customer@tipami.test'
const note = 'iOS checkout QA ' + crypto.randomUUID().slice(0, 8)
const schedule = await buyerSchedule(origin)
const notice = await fetch(origin + '/api/payment/notice', { redirect: 'error', signal: AbortSignal.timeout(20_000) })
assert.equal(notice.status, 200)
assert.equal((await notice.json()).data?.sandbox, true, 'Use the hosted Stripe sandbox')

async function signIn(email: string) {
  const storage = new Map<string, string>()
  const client = createNativeApi({
    crypto: { randomUUID: async () => crypto.randomUUID() },
    secureStorage: {
      get: key => storage.get(key),
      set: (key, value) => { storage.set(key, value) },
      setIfAbsent(key, value) {
        if (storage.has(key))
          return false
        storage.set(key, value)
        return true
      },
    },
  }, origin)
  const result = await client.send('/login', 'POST', { email, password: DEMO_PASSWORD })
  assert(result.ok && typeof result.body?.access_token === 'string', 'Sign into the demo fixture')
  await client.saveToken(result.body.access_token)
  return client
}

const merchant = await signIn('laterne@tipami.test')
const buyer = await signIn(buyerEmail)
async function fixtureOrder() {
  const result = await merchant.send(`/api/merchant/${slug}/board`)
  assert(result.ok)
  const board: MerchantBoard = result.body.data
  assert.equal(board.business.slug, slug)
  const matches = [...board.active, ...board.completed].filter(order => order.note === note)
  assert(matches.length <= 1, 'At most one order matches the unique kitchen note')
  return matches[0]
}

assert.equal(await fixtureOrder(), undefined)
let orderId: number | undefined
let trackingPath: string | undefined
let adjustmentId: string | undefined
let submitted = false
const verified: string[] = []
const amount = nativeMoney(total, '€', 'en')
const tipAmount = nativeMoney(tip, '€', 'en')

const enter = (id: string, text: string): SimulatorStep[] => [
  { command: 'scrollto', text: id },
  { command: 'typeid', id, text },
  { command: 'return' },
]
const press = (id: string): SimulatorStep[] => [
  { command: 'scrollto', text: id },
  { command: 'tapid', text: id },
]
const consentStages = ['initial', 'first-tip', 'resumed-tip'] as const
const openSheet = (stage: typeof consentStages[number]): SimulatorStep[] => [
  { command: 'tree', name: stage + '-consent-app' },
  { command: 'systemtree', name: stage + '-consent-springboard' },
  { command: 'systemexpect', text: 'tipami.org', seconds: 20 },
  { command: 'systemtap', text: 'Continue' },
  { command: 'expect', text: 'Stripe test mode', seconds: 40 },
]
const fillCard: SimulatorStep[] = [
  { command: 'expect', text: 'Card number', seconds: 40 },
  { command: 'tap', text: 'Card number' },
  { command: 'type', text: '4242424242424242' },
  { command: 'tap', text: 'Expiration' },
  { command: 'type', text: `12${String(new Date().getUTCFullYear() + 3).slice(-2)}` },
  { command: 'tap', text: 'Security code' },
  { command: 'type', text: '123' },
  { command: 'scrollto', text: 'ZIP code' },
  { command: 'tap', text: 'ZIP code' },
  { command: 'type', text: '10001' },
  { command: 'scrollto', text: 'Pay in test mode' },
  { command: 'tapexact', text: 'Pay in test mode' },
  { command: 'expect', text: 'Paid, in test mode', seconds: 75 },
  { command: 'tapexact', text: 'Return to Tipami' },
]
const steps: SimulatorStep[] = [
  { command: 'launch' },
  { command: 'expectid', text: 'native-home-scroll', seconds: 60 },
  { command: 'tab', text: 'Account' },
  { command: 'expectid', text: 'native-account-scroll', seconds: 20 },
  ...enter('native-account-email', buyerEmail),
  ...enter('native-account-password', DEMO_PASSWORD),
  { command: 'tapexact', text: 'Sign in' },
  { command: 'expectexact', text: buyerEmail, seconds: 30 },
  { command: 'openurl', url: `tipami://places/${slug}` },
  { command: 'expectexact', text: restaurant, seconds: 35 },
  ...enter('native-menu-search', dish),
  { command: 'scrollto', text: 'Add' },
  { command: 'tapexact', text: 'Add' },
  { command: 'labelid', id: 'native-dish-add-cta', text: 'Add to basket' },
  { command: 'tapid', text: 'native-dish-add-cta' },
  ...press('native-review-checkout'),
  { command: 'tapid', text: 'native-addons-continue' },
  { command: 'expectid', text: 'native-checkout-scroll', seconds: 35 },
  ...press('native-checkout-fulfilment-delivery'),
  { command: 'scrollto', text: 'Use another address' },
  { command: 'tapexact', text: 'Use another address' },
  ...enter('native-address-street', street),
  ...enter('native-address-city', city),
  { command: 'scrollto', text: 'Confirm address' },
  { command: 'tapexact', text: 'Confirm address' },
  { command: 'expectexact', text: confirmation, seconds: 25 },
  { command: 'scrollto', text: 'Schedule' },
  { command: 'tapexact', text: 'Schedule' },
  ...press(`native-schedule-day-${schedule.date}`),
  ...press(`native-schedule-slot-${schedule.slot}`),
  { command: 'tapid', text: 'native-schedule-save' },
  ...enter('native-order-note', note),
  ...press('native-quote-order'),
  { command: 'expectexact', text: 'Review your order', seconds: 35 },
  ...press('native-place-order'),
  { command: 'expectexact', text: 'Payment due', seconds: 40 },
  { command: 'expectexact', text: amount, seconds: 20 },
  { command: 'exec', name: 'verify-unpaid-order' },
  ...press('native-pay-order'),
  ...openSheet('initial'),
  { command: 'tree', name: 'initial-payment-tree' },
  ...fillCard,
  { command: 'scrollto', text: 'Track order' },
  { command: 'tapexact', text: 'Track order' },
  { command: 'expectid', text: 'native-track-scroll', seconds: 30 },
  { command: 'exec', name: 'verify-paid-order' },
  ...press('native-track-change-tip'),
  ...enter('native-track-change-tip-amount', '2.00'),
  ...press('native-track-change-confirm'),
  ...openSheet('first-tip'),
  { command: 'expect', text: 'Card number', seconds: 35 },
  { command: 'tapid', text: 'Close' },
  { command: 'expectexact', text: `Tip for your courier · ${tipAmount}`, seconds: 30 },
  { command: 'exec', name: 'verify-unpaid-tip' },
  { command: 'scrollto', text: 'Resume payment' },
  { command: 'tapexact', text: 'Resume payment' },
  ...openSheet('resumed-tip'),
  { command: 'tree', name: 'resumed-tip-tree' },
  { command: 'exec', name: 'verify-resumed-tip' },
  ...fillCard,
  { command: 'expectid', text: 'native-track-scroll', seconds: 35 },
  { command: 'scrollto', text: nativeMoney(total + tip, '€', 'en') },
  { command: 'exec', name: 'verify-paid-tip' },
]

async function pendingChanges() {
  assert(trackingPath)
  const result = await buyer.send(trackingPath)
  assert(result.ok)
  return result.body.data.pendingChanges as { id: string, kind: string, amountCents: number }[]
}

async function verify(name: string) {
  switch (name) {
    case 'verify-unpaid-order': {
      const order = await waitFor(fixtureOrder, 25_000, { label: 'Scheduled delivery reached the kitchen' })
      orderId = order.id
      assert.equal(order.status, 'PENDING')
      assert.equal(order.orderType, 'DELIVERY')
      assert.equal(order.totalCents, total)
      assert.equal(Date.parse(order.scheduledFor ?? ''), Date.parse(schedule.slot))
      assert.deepEqual(order.items.map(({ name, quantity }) => ({ name, quantity })), [{ name: dish, quantity: 1 }])
      assert(order.awaitingPayment && order.canCancel)
      const history = await buyer.send('/api/orders/mine')
      assert(history.ok)
      const receipt = history.body.data.find((row: { id: number }) => row.id === order.id)
      assert(receipt && /^[a-f0-9]{24}$/.test(receipt.trackingToken))
      trackingPath = '/api/orders/track/' + receipt.trackingToken
      break
    }
    case 'verify-paid-order':
      await waitFor(async () => {
        const order = await fixtureOrder()
        return order?.id === orderId && !order.awaitingPayment && order.totalCents === total
      }, 40_000, { label: 'Kitchen received the paid delivery' })
      break
    case 'verify-unpaid-tip':
    case 'verify-resumed-tip': {
      const order = await fixtureOrder()
      assert.equal(order?.totalCents, total)
      const changes = await pendingChanges()
      assert.equal(changes.length, 1)
      assert.equal(changes[0]?.kind, 'tip')
      assert.equal(changes[0]?.amountCents, tip)
      assert(changes[0]?.id)
      if (name === 'verify-unpaid-tip')
        adjustmentId = changes[0].id
      else
        assert.equal(changes[0].id, adjustmentId, 'Resume uses the same saved adjustment')
      break
    }
    case 'verify-paid-tip':
      await waitFor(async () => {
        const order = await fixtureOrder()
        return order?.id === orderId && order.totalCents === total + tip && (await pendingChanges()).length === 0
      }, 40_000, { label: 'The kitchen total includes exactly one tip and no pending adjustment' })
      break
    default:
      assert.fail('Unrecognized device checkpoint')
  }
  verified.push(name)
}

const script = serializeSimulatorSteps(steps)
type PaymentSnapshot = ReturnType<typeof reportPaymentAccessibility> & { consent: ReturnType<typeof reportPaymentConsent> }
const paymentSnapshots = new Map<string, PaymentSnapshot>()
const snapshotNames = new Set([
  'initial-payment-tree.txt',
  'resumed-tip-tree.txt',
  'failed-assertion-tree.txt',
  ...consentStages.flatMap(stage => [stage + '-consent-app.txt', stage + '-consent-springboard.txt']),
])
const controller = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  idleTimeout: 90,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/script')
      return new Response(script)
    if (url.pathname === '/note') {
      const line = (await request.text()).trim()
      if (line === 'tapid native-place-order: ok')
        submitted = true
      console.log(line)
      return new Response('ok')
    }
    if (url.pathname === '/exec') {
      try {
        await verify(url.searchParams.get('name') ?? '')
        return new Response('ok')
      }
      catch (error) {
        console.error(error)
        return new Response('Verification failed', { status: 422 })
      }
    }
    const snapshot = url.searchParams.get('name')
    if (url.pathname === '/save' && snapshot && snapshotNames.has(snapshot)) {
      // The raw tree can include account values or a signed payment URL.
      const raw = await request.text()
      paymentSnapshots.set(snapshot, { ...reportPaymentAccessibility(raw), consent: reportPaymentConsent(raw) })
      await Bun.write(join(artifacts, 'payment-accessibility.json'), JSON.stringify({
        runtime: Bun.env.TIPAMI_IOS_TEST_RUNTIME,
        snapshots: Object.fromEntries(paymentSnapshots),
      }, null, 2))
      return new Response('ok')
    }
    return new Response(null, { status: 404 })
  },
})

async function run(args: string[], timeout = 600_000) {
  const child = Bun.spawn(args, { stdout: 'inherit', stderr: 'inherit', signal: AbortSignal.timeout(timeout) })
  assert.equal(await child.exited, 0, `${args.slice(0, 3).join(' ')} failed`)
}

let booted = false
try {
  const { output, projectName } = prepareIosSimulatorDriver({
    ...mobile.ios,
    simulator: { output: join(artifacts, 'driver'), controlUrl: controller.url.origin },
  })
  generateXcodeProject(await resolveXcodegen(process.cwd()), output)
  const driver = [
    '-project', join(output, projectName + '.xcodeproj'), '-scheme', projectName,
    '-destination', `id=${simulator}`, '-derivedDataPath', join(artifacts, 'driver-build'),
    'CODE_SIGNING_ALLOWED=YES', 'CODE_SIGN_IDENTITY=-', 'ONLY_ACTIVE_ARCH=YES',
  ]
  await run(['xcodebuild', 'build-for-testing', ...driver])
  await run(['xcrun', 'simctl', 'boot', simulator])
  booted = true
  await run(['xcrun', 'simctl', 'bootstatus', simulator, '-b'])
  await run(['xcrun', 'simctl', 'install', simulator, resolve(appPath)])
  await run([
    'xcodebuild', 'test-without-building', ...driver, '-parallel-testing-enabled', 'NO',
    '-resultBundlePath', join(artifacts, 'payment.xcresult'),
  ], 1_200_000)
  assert.deepEqual(verified, steps.flatMap(step => step.command === 'exec' ? [step.name] : []))
}
catch (error) {
  if (booted)
    await run(['xcrun', 'simctl', 'io', simulator, 'screenshot', join(artifacts, 'failed-payment.png')], 15_000).catch(console.error)
  throw error
}
finally {
  controller.stop(true)
  if (booted)
    await run(['xcrun', 'simctl', 'shutdown', simulator], 25_000).catch(console.error)
  let order = await fixtureOrder()
  if (submitted && !order && !orderId)
    order = await waitFor(fixtureOrder, 15_000, { label: 'Possible submission reached the kitchen' }).catch(() => undefined)
  assert(!orderId || order?.id === orderId, 'Clean up the same order verified during checkout')
  let cleanup: string | null = null
  if (order) {
    if (order.canCancel) {
      const cancel = await merchant.send(`/api/merchant/orders/${order.id}/status`, 'POST', { status: 'CANCELLED' })
      assert(cancel.ok, 'Cancel the unique test order')
    }
    const settled = await waitFor(async () => {
      const current = await fixtureOrder()
      if (current?.id === order.id && current.status === 'CANCELLED'
        && (current.cancellationPayment === 'refunded' || (!verified.includes('verify-paid-order') && current.cancellationPayment === 'none')))
        return current
    }, 90_000, { label: 'The sandbox fixture was cancelled and its payment resolved' })
    cleanup = settled.cancellationPayment
  }
  await Bun.write(join(artifacts, 'payment-evidence.json'), JSON.stringify({ orderId: order?.id, verified, cleanup }, null, 2))
}
