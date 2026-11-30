import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OrderTimes } from '../../app/Actions/Order/order-times'
import { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import process from 'node:process'
import { nativeMoney } from '../../resources/functions/native-api'
import { orderDayLabel, orderSlotLabel } from '../../resources/lib/order-time'
import { packageName, startAndroidDevice } from './android-device'

const [apk, databasePath, artifactsDirectory] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
assert(apk && databasePath && artifactsDirectory && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')

const origin = 'http://localhost:47227'
const slug = 'zur-schwebenden-laterne'
const restaurant = 'Zur Schwebenden Laterne'
const dish = 'Bergische Kartoffelsuppe'
const street = 'Neumarkt 10'
const city = 'Wuppertal'
const confirmation = `${street}, ${city}`
const storefront = `/api/businesses/${slug}`

const environment = await fetch(`${origin}/api/payment/notice`, { signal: AbortSignal.timeout(20_000) })
assert.equal(environment.status, 200)
assert.equal((await environment.json()).data?.sandbox, false, 'Use the isolated demo storefront for this acceptance run')

using database = new Database(databasePath, { readonly: true })
const business = database.query<{ id: number }, [string]>('SELECT id FROM businesses WHERE slug = ? AND is_partner = 1').get(slug)
assert(business, 'The demo restaurant must exist before checkout')
const firstOrderId = database.query<{ id: number }, []>('SELECT COALESCE(MAX(id), 0) AS id FROM orders').get()!.id
interface Order {
  id: number
  customer_id: number
  order_type: 'PICKUP' | 'DELIVERY'
  total_amount: number
  delivery_fee: number
  delivery_address: string
  scheduled_for: string
  tracking_token: string
  requires_checkout_payment: number
}
const buyerOrders = database.query<Order, [number, number]>(`
  SELECT id, customer_id, order_type, total_amount, delivery_fee, delivery_address, scheduled_for,
    tracking_token, requires_checkout_payment
  FROM orders WHERE business_id = ? AND id > ? ORDER BY id
`)
const attempts = database.query<{ count: number }, [number]>(
  'SELECT COUNT(*) AS count FROM order_idempotency WHERE order_id = ?',
)
const ownOrders = () => buyerOrders.all(business.id, firstOrderId)
const amount = (cents: number) => nativeMoney(cents, '€', 'en')

type Fulfilment = 'pickup' | 'delivery'
type Placement = { fulfilment: Fulfilment, key: string, orderId?: number }
type Quote = { fulfilment: Fulfilment, deliveryFeeCents: number, totalCents: number }
const submissions: Placement[] = []
const quotes: Quote[] = []
const recoveries: Array<{ key: string, orderId: number }> = []
const trackingReads = new Set<string>()
const traffic: Array<{ action: string, status: number }> = []
let dropDeliveryReply = false
let interrupted: Placement | undefined
let proxyError: string | undefined
let confirmedDeliveryAddress = false

// Route calls go to the real isolated storefront. Interrupt the armed delivery
// after the server commits and headers reach the device, leaving the body incomplete.
async function forward(request: IncomingMessage, reply: ServerResponse) {
  const incoming = new URL(request.url ?? '/', origin)
  const target = new URL(origin)
  target.pathname = incoming.pathname
  target.search = incoming.search
  const method = request.method ?? 'GET'
  const headers = new Headers()
  for (const [index, name] of request.rawHeaders.entries()) {
    if (index % 2 === 0)
      headers.append(name, request.rawHeaders[index + 1]!)
  }
  headers.set('accept-encoding', 'identity')
  for (const name of ['connection', 'content-length', 'transfer-encoding'])
    headers.delete(name)

  const chunks: Buffer[] = []
  for await (const chunk of request)
    chunks.push(Buffer.from(chunk))
  const body = chunks.length ? Buffer.concat(chunks) : undefined
  const placing = method === 'POST' && incoming.pathname === '/api/orders'
  const quoting = method === 'POST' && incoming.pathname === '/api/orders/quote'
  const recovering = method === 'GET' && incoming.pathname.startsWith('/api/orders/attempts/')
  const tracking = method === 'GET' && incoming.pathname.startsWith('/api/orders/track/')
  const verifyingAddress = method === 'POST' && incoming.pathname === '/api/addresses/confirm'
  const draft = placing || quoting ? JSON.parse(body?.toString('utf8') ?? '{}') : undefined
  const placement: Placement | undefined = placing ? { fulfilment: draft.fulfilment, key: draft.placementKey } : undefined
  if (placement)
    submissions.push(placement)

  const response = await fetch(target, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(25_000) })
  const result = Buffer.from(await response.arrayBuffer())
  const action = placing ? 'place' : quoting ? 'quote' : recovering ? 'recover' : tracking ? 'track' : verifyingAddress ? 'confirm address' : ''
  if (action)
    traffic.push({ action, status: response.status })

  response.headers.forEach((value, name) => {
    if (!['connection', 'content-encoding', 'content-length', 'set-cookie', 'transfer-encoding'].includes(name))
      reply.setHeader(name, value)
  })
  const cookies = response.headers.getSetCookie()
  if (cookies.length)
    reply.setHeader('set-cookie', cookies)

  if (response.ok && (placing || quoting || recovering || verifyingAddress)) {
    const data = JSON.parse(result.toString('utf8')).data
    if (verifyingAddress)
      confirmedDeliveryAddress = data.line === street && data.city === city && typeof data.confirmationToken === 'string'
    if (draft && quoting)
      quotes.push({ fulfilment: draft.fulfilment, deliveryFeeCents: data.deliveryFeeCents, totalCents: data.totalCents })
    if (recovering)
      recoveries.push({ key: incoming.pathname.split('/').at(-1)!, orderId: data.orderId })
    if (placement) {
      placement.orderId = data.orderId
      if (dropDeliveryReply && placement.fulfilment === 'delivery') {
        dropDeliveryReply = false
        interrupted = placement
        reply.setHeader('content-length', result.length)
        reply.writeHead(response.status)
        // Receiving headers prevents the Android HTTP client from treating this
        // as a connection failure it can transparently retry before any response.
        reply.write(result.subarray(0, Math.floor(result.length / 2)), () => reply.socket?.end())
        return
      }
    }
  }
  if (tracking && response.ok)
    trackingReads.add(incoming.pathname.split('/').at(-1)!)

  reply.writeHead(response.status)
  reply.end(result)
}

const device = await startAndroidDevice(sdk, artifactsDirectory)
const transport = createServer((request, reply) => {
  void forward(request, reply).catch((error) => {
    proxyError ??= error instanceof Error && error.name === 'TimeoutError' ? 'request timed out' : 'could not forward request'
    reply.destroy()
  })
})

async function schedule() {
  const response = await fetch(`${origin}${storefront}/order-times`, { signal: AbortSignal.timeout(20_000) })
  assert.equal(response.status, 200)
  const times: OrderTimes = (await response.json()).data
  const slot = times.days.flatMap(day => day.slots).find(time => Date.parse(time) > Date.now() + 24 * 60 * 60_000)
  assert(slot, 'The demo restaurant must have a scheduled slot at least one day away')
  return { slot, timeZone: times.timeZone }
}

async function review(fulfilment: Fulfilment, slot: string, timeZone: string) {
  await device.open(`places/${slug}`)
  await device.visible('native-place-scroll')
  await device.visible(restaurant)
  const search = await device.visible('native-menu-search', 'down')
  if (search.text !== dish)
    await device.enterText('native-menu-search', dish)
  await device.visible(dish, 'down')
  await device.press('Add', 'down')
  await device.press('Add to basket', 'down')
  await device.press('native-review-checkout')
  await device.visible('native-checkout-scroll')
  await device.press(fulfilment === 'pickup' ? 'Pickup' : 'Delivery', 'down')

  if (fulfilment === 'delivery') {
    await device.press('Use another address', 'down')
    await device.visible('native-address-street', 'down')
    await device.enterText('native-address-street', street)
    await device.enterText('native-address-city', city)
    await device.press('Confirm address', 'down')
    await device.visible(confirmation, 'up')
    assert.equal(confirmedDeliveryAddress, true, 'The registry confirmed the address on the device')
  }

  await device.press('Schedule', 'down')
  await device.press(orderDayLabel(slot, timeZone, 'en'), 'down')
  await device.press(orderSlotLabel(slot, timeZone, 'en'), 'down')
  await device.press('native-quote-order', 'down')
  await device.visible('Review your order', 'up')
  const quote = quotes.at(-1)
  assert(quote && quote.fulfilment === fulfilment && quote.totalCents > 0)
  await device.visible(`Total · ${amount(quote.totalCents)}`, 'down')
  return quote
}

async function track(order: Order) {
  await device.visible('Order received')
  await device.visible(amount(order.total_amount))
  await device.press('Track order', 'down')
  await device.visible('native-track-scroll')
  await device.visible('Order received')
  await device.visible(restaurant)
  await device.visible(order.order_type === 'DELIVERY' ? confirmation : 'Pickup address', 'down')
  await device.visible(`1 × ${dish}`, 'down')
  await device.visible(amount(order.total_amount), 'down')
  assert(trackingReads.has(order.tracking_token), 'Tracking opened the same order that checkout placed')
}

try {
  await new Promise<void>((resolve, reject) => transport.once('error', reject).listen(0, '127.0.0.1', resolve))
  const proxy = transport.address()
  assert(proxy && typeof proxy !== 'string')
  await device.adb('reverse', 'tcp:47227', `tcp:${proxy.port}`)
  await device.adb('install', apk)

  const { slot, timeZone } = await schedule()
  const pickupQuote = await review('pickup', slot, timeZone)
  await device.press('native-place-order', 'down')
  await device.visible('Track order')
  const [pickup] = ownOrders()
  assert(pickup && pickup.order_type === 'PICKUP')
  assert.equal(pickup.total_amount, pickupQuote.totalCents)
  assert.equal(new Date(pickup.scheduled_for).toISOString(), new Date(slot).toISOString())
  assert.equal(pickup.requires_checkout_payment, 0)
  await track(pickup)
  console.log('Android reviewed, placed and tracked the scheduled pickup.')

  const deliveryQuote = await review('delivery', slot, timeZone)
  assert(deliveryQuote.deliveryFeeCents > 0, 'The delivery quote includes delivery')
  dropDeliveryReply = true
  await device.press('native-place-order', 'down')
  await device.visible('Check submitted order')
  const [, delivery] = ownOrders()
  assert(interrupted && delivery && delivery.order_type === 'DELIVERY')
  assert.equal(interrupted.orderId, delivery.id)
  assert.equal(delivery.customer_id, pickup.customer_id)
  assert.equal(delivery.total_amount, deliveryQuote.totalCents)
  assert.equal(delivery.delivery_fee, deliveryQuote.deliveryFeeCents)
  assert.equal(delivery.delivery_address, confirmation)
  assert.equal(new Date(delivery.scheduled_for).toISOString(), new Date(slot).toISOString())

  await device.adb('shell', 'am', 'force-stop', packageName)
  await device.open(`places/${slug}`)
  await device.visible('Continue order')
  await device.press('native-review-checkout')
  await device.press('Check submitted order')
  await track(delivery)
  assert.deepEqual(ownOrders().map(order => order.id), [pickup.id, delivery.id])
  assert.equal(attempts.get(delivery.id)?.count, 1)
  assert.deepEqual(submissions.map(attempt => attempt.orderId), [pickup.id, delivery.id])
  assert(recoveries.some(receipt => receipt.key === interrupted?.key && receipt.orderId === delivery.id),
    'Checkout recovered the committed delivery by its original attempt key')
  console.log('Android recovered and tracked the same scheduled delivery after the response was lost and the app relaunched.')
}
catch (error) {
  const nodes = await device.uiNodes()
  await Bun.write(resolve(artifactsDirectory, 'buyer-ui.json'), JSON.stringify(nodes.map(node => ({
    packageName: node.package,
    id: node['resource-id'],
    label: node.package === packageName && node.class !== 'android.widget.EditText' ? node.text || node['content-desc'] : undefined,
    bounds: node.bounds,
    enabled: node.enabled,
  })), null, 2))
  if (proxyError)
    throw new Error(`The isolated checkout transport ${proxyError}`)
  throw error
}
finally {
  transport.close()
  try {
    await device.dispose()
  }
  finally {
    await Bun.write(resolve(artifactsDirectory, 'buyer-traffic.json'), JSON.stringify(traffic, null, 2))
  }
}
