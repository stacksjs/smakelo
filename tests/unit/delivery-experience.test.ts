import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { route } from '@stacksjs/router'
import { Storage } from '@stacksjs/storage'
import { createImageData, decode, encode } from 'ts-images'
import { courierStanding } from '../../app/Actions/Order/handoff'
import { MESSAGE_LIMIT, MESSAGE_MAX_LENGTH } from '../../app/Actions/Order/messages'
import { PHOTO_MAX_EDGE, PhotoRefused, PHOTOS_PER_KIND, preparePhoto, sniffImage } from '../../app/Actions/Order/photos'
import { advanceOrder } from '../../app/Actions/Merchant/board'
import { cleanVehicleModel } from '../../app/Actions/Courier/console'
import { assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/**
 * The delivery, as the buyer lives it.
 *
 * Who is bringing the order and how to reach them, the few lines the buyer
 * and the courier write each other, and the photographs: the buyer's of the
 * door and of the dish, the courier's of where they left it.
 *
 * Nearly every test here is about who may see what. A tracking link is a
 * thing people forward, so a stranger holding one must learn where the order
 * is and nothing else: not the courier's number, not the thread, not a
 * picture of somebody's porch. Real requests through the real router, like
 * `api-routes.test.ts`, because the rules live in the routes as much as in
 * the actions behind them.
 */

const database = refreshDatabase({ auth: true })
const photoRoot = mkdtempSync(join(tmpdir(), 'tipami-photos-'))

beforeAll(async () => {
  await import('../../routes/api')
  // Photographs go to a directory of this file's own, never to the checkout.
  Storage.configure('test-photos', { driver: 'local', root: photoRoot } as never)
  Storage.setDefaultDisk('test-photos')
})

afterAll(() => {
  rmSync(photoRoot, { recursive: true, force: true })
})

const CSRF = 'test-csrf-token-0123456789abcdef'
const BUYER = 'deliverybuyerbrowser1234'
const STRANGER = 'someotherbrowser12345678'
const buyer = { 'x-visitor': BUYER }
const stranger = { 'x-visitor': STRANGER }

async function read(response: any): Promise<{ status: number, body: any, headers: Headers }> {
  const text = await response?.text?.()
  try {
    return { status: Number(response?.status ?? 0), body: JSON.parse(String(text)), headers: response.headers }
  }
  catch {
    return { status: Number(response?.status ?? 0), body: text, headers: response.headers }
  }
}

function request(method: string, path: string, headers: Record<string, string>, body?: BodyInit, json = true): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: {
      ...(method === 'GET' ? {} : { 'x-csrf-token': CSRF, 'cookie': `X-CSRF-Token=${CSRF}` }),
      ...(json && body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body,
  })
}

const get = async (path: string, headers: Record<string, string> = {}) => read(await route.handleRequest(request('GET', path, headers)))
const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => read(await route.handleRequest(request('POST', path, headers, JSON.stringify(body ?? {}))))
const remove = async (path: string, headers: Record<string, string> = {}) => read(await route.handleRequest(request('DELETE', path, headers)))

/** A photo upload, as a browser sends one: a file in `photo`, and a `kind` beside it. */
async function upload(path: string, bytes: Uint8Array | null, headers: Record<string, string>, kind?: string, name = 'IMG_0001.jpg') {
  const form = new FormData()
  if (bytes)
    form.append('photo', new File([bytes as unknown as BlobPart], name, { type: 'application/octet-stream' }))
  if (kind)
    form.append('kind', kind)
  return read(await route.handleRequest(request('POST', path, headers, form, false)))
}

/** A photograph of nothing in particular, at the size asked for. */
async function picture(width = 320, height = 240, format = 'jpeg'): Promise<Uint8Array> {
  const image = createImageData(width, height)
  for (let index = 0; index < image.data.length; index += 4) {
    image.data[index] = (index / 4) % 251
    image.data[index + 1] = 120
    image.data[index + 2] = 60
    image.data[index + 3] = 255
  }
  return await encode(image, format, { quality: 80 })
}

/** The same JPEG with an EXIF block after its first marker, as a phone camera writes one. */
function withExif(jpeg: Uint8Array, secret: string): Uint8Array {
  const payload = new TextEncoder().encode(`Exif\0\0MM\0*\0\0\0\b${secret}`)
  const segment = new Uint8Array(4 + payload.length)
  segment.set([0xFF, 0xE1, ((payload.length + 2) >> 8) & 0xFF, (payload.length + 2) & 0xFF])
  segment.set(payload, 4)
  const out = new Uint8Array(jpeg.length + segment.length)
  out.set(jpeg.subarray(0, 2))
  out.set(segment, 2)
  out.set(jpeg.subarray(2), 2 + segment.length)
  return out
}

async function signIn(roles: string[]): Promise<{ token: string, userId: number }> {
  const [userId] = database.seed('users', [{
    name: 'A User', email: `user-${Math.random().toString(36).slice(2, 10)}@example.invalid`, password: 'x', uuid: crypto.randomUUID(),
  }])
  database.seed('oauth_clients', [{
    name: 'Personal Access Client', secret: 'test', provider: 'users', redirect: '', personal_access_client: 1, password_client: 0, revoked: 0,
  }])
  for (const name of roles) {
    const role = database.connection().query<{ id: number }, [string]>("SELECT id FROM roles WHERE name = ? AND guard_name = 'web'").get(name)
    const roleId = role?.id ?? database.seed('roles', [{ name, guard_name: 'web', description: '' }])[0]
    database.seed('user_roles', [{ user_id: userId, role_id: roleId }])
  }
  const { createToken } = await import('@stacksjs/auth')
  const token: any = await createToken(userId!, 'test', ['*'])
  return { token: String(token?.plainTextToken ?? token?.plainText ?? token?.token ?? token), userId: userId! }
}

interface Delivery {
  orderId: number
  code: string
  track: string
  courierId: number
  courier: Record<string, string>
  pickup: string
  dropoff: string
  dropoffStopId: number
  businessId: number
  marketId: number
  customerId: number
}

/**
 * An order a courier has accepted, placed by the buyer's browser.
 *
 * `stage` walks the courier on: 'assigned' has not set off, 'carrying' has
 * collected and is on the way to the door, 'delivered' has handed it over.
 */
async function delivery(stage: 'assigned' | 'carrying' | 'delivered' = 'carrying', options: { courier?: Record<string, unknown>, shop?: { businessId: number, marketId: number }, customerId?: number } = {}): Promise<Delivery> {
  const marketId = options.shop?.marketId ?? database.seed('markets', [factory.market()])[0]!
  const businessId = options.shop?.businessId ?? database.seed('businesses', [factory.business({
    slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_pickup: 1, offers_delivery: 1, market_id: marketId,
  })])[0]!
  const customerId = options.customerId ?? database.seed('customers', [{ name: 'Buyer', email: `visitor-${BUYER}@demo.tipami.invalid`, avatar: '' }])[0]!
  const code = crypto.randomUUID().replace(/-/g, '').slice(0, 24)
  const [orderId] = database.seed('orders', [{
    uuid: crypto.randomUUID(), tracking_token: code, business_id: businessId, customer_id: customerId, status: 'SHIPPED', total_amount: 2000,
    order_type: 'DELIVERY', currency: 'eur', delivery_address: '12 Main Street', delivery_latitude: 34.02, delivery_longitude: -118.49,
  }])

  const { token, userId } = await signIn(['courier'])
  const [courierId] = database.seed('couriers', [factory.courier({ user_id: userId, name: 'Rosa Delgado', phone: '+1 310 555 0188', vehicle_number: 'EV89G51', ...options.courier })])
  database.seed('courier_markets', [{ courier_id: courierId, market_id: marketId }])
  const courier = { authorization: `Bearer ${token}` }

  const { dispatchReadyDeliveries } = await import('../../app/Actions/Delivery/dispatch')
  await dispatchReadyDeliveries()
  const offered = await get(`/courier/${courierId}/console`, courier)
  expect((await post(`/delivery-offers/${offered.body.data.offer.id}/respond`, { accept: true }, courier)).status).toBe(200)
  const accepted = await get(`/courier/${courierId}/console`, courier)
  const pickup = `/courier/stops/${accepted.body.data.current.stopId}`
  const dropoffStopId = Number(accepted.body.data.remaining[0].stopId)
  const dropoff = `/courier/stops/${dropoffStopId}`

  if (stage !== 'assigned') {
    expect((await post(`${pickup}/start`, {}, courier)).status).toBe(200)
    expect((await post(`${pickup}/complete`, {}, courier)).status).toBe(200)
    expect((await post(`${dropoff}/start`, {}, courier)).status).toBe(200)
  }
  if (stage === 'delivered')
    expect((await post(`${dropoff}/complete`, {}, courier)).status).toBe(200)

  return { orderId: orderId!, code, track: `/orders/track/${code}`, courierId: courierId!, courier, pickup, dropoff, dropoffStopId, businessId, marketId, customerId }
}

describe('a photograph before it is kept', () => {
  test('is what its bytes say it is, whatever it is called', async () => {
    expect(sniffImage(await picture(8, 8, 'jpeg'))).toBe('jpeg')
    expect(sniffImage(await picture(8, 8, 'png'))).toBe('png')
    expect(sniffImage(await picture(8, 8, 'webp'))).toBe('webp')
    expect(sniffImage(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0]))).toBe('heic')
    expect(sniffImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe(null)
    expect(sniffImage(new TextEncoder().encode('%PDF-1.7 not a picture at all'))).toBe(null)
    expect(sniffImage(new Uint8Array(4))).toBe(null)
  })

  test('is scaled to a size a phone can show and send', async () => {
    const prepared = await preparePhoto(await picture(2400, 1200))

    expect([prepared.width, prepared.height]).toEqual([PHOTO_MAX_EDGE, 800])
    expect(prepared.mime).toBe('image/jpeg')
    expect(sniffImage(prepared.bytes)).toBe('jpeg')

    const small = await preparePhoto(await picture(320, 240, 'png'))
    expect([small.width, small.height]).toEqual([320, 240])
    expect(sniffImage(small.bytes)).toBe('jpeg')
  })

  test('leaves behind where it was taken', async () => {
    const taken = withExif(await picture(), 'GPS 34.0195N 118.4912W')
    expect(new TextDecoder('latin1').decode(taken)).toContain('GPS 34.0195N')

    const kept = new TextDecoder('latin1').decode((await preparePhoto(taken)).bytes)

    expect(kept).not.toContain('GPS 34.0195N')
    expect(kept).not.toContain('Exif')
  })

  test('is refused when it is not a picture, cannot be read, or is far too large', async () => {
    const refusal = async (bytes: Uint8Array) => await preparePhoto(bytes).then(() => null, error => error)

    expect(await refusal(new TextEncoder().encode('<script>alert(1)</script> padded out'))).toMatchObject({ status: 415 })
    // HEIC by its first bytes, and nothing a decoder can open: refused, never stored as it came.
    const heic = await refusal(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0, 0, 0, 0, 1, 2, 3, 4]))
    expect(heic).toBeInstanceOf(PhotoRefused)
    expect(heic.status).toBe(415)
    expect(await refusal(new Uint8Array(0))).toMatchObject({ status: 422 })
    const huge = new Uint8Array(10 * 1024 * 1024 + 1)
    huge.set([0xFF, 0xD8, 0xFF])
    expect(await refusal(huge)).toMatchObject({ status: 413 })
  })
})

describe('the buyer shows the courier the door', () => {
  test('with a photograph only they and that courier can open', async () => {
    const { track, courier, courierId } = await delivery('carrying')
    const elsewhere = await signIn(['courier'])
    database.seed('couriers', [factory.courier({ user_id: elsewhere.userId, name: 'Somebody Else' })])
    const other = { authorization: `Bearer ${elsewhere.token}` }

    const added = await upload(`${track}/photos`, await picture(), buyer, 'instruction', 'totally-a.pdf')

    expect(added.status).toBe(201)
    expect(added.body.data).toEqual({ id: expect.stringMatching(/^[a-f0-9-]{36}$/), url: `/api/orders/photos/${added.body.data.id}`, kind: 'instruction' })
    const path = `/orders/photos/${added.body.data.id}`

    const mine = await route.handleRequest(request('GET', path, buyer))
    expect(mine.status).toBe(200)
    expect(mine.headers.get('content-type')).toBe('image/jpeg')
    expect(mine.headers.get('cache-control')).toBe('private, no-store')
    expect((await decode(new Uint8Array(await mine.arrayBuffer()))).width).toBe(320)

    expect((await get(path, courier)).status).toBe(200)
    // Not yours and not there are the same answer.
    expect((await get(path, stranger)).status).toBe(404)
    expect((await get(path, other)).status).toBe(404)
    expect((await get(path)).status).toBe(404)
    expect((await get('/orders/photos/00000000-0000-4000-8000-000000000000', buyer)).status).toBe(404)

    // The buyer sees it on their tracking page; a forwarded link does not.
    expect((await get(track, buyer)).body.data.handoff.photos.instruction).toEqual([added.body.data])
    expect((await get(track, stranger)).body.data.handoff.photos).toEqual({ dropoff: null, instruction: [], dish: [], canSaveGuide: false, guideSaved: false })
    // The courier reads it beside the instructions.
    expect((await get(`/courier/${courierId}/console`, courier)).body.data.current.instructionPhotos).toEqual([added.body.data])
  })

  test('up to a handful, their own to take back, and nobody else\'s to add', async () => {
    const { track, orderId } = await delivery('carrying')
    const image = await picture(64, 64)

    expect((await upload(`${track}/photos`, image, stranger, 'instruction')).status).toBe(404)
    expect((await upload(`${track}/photos`, image, buyer, 'dropoff')).status).toBe(422)
    expect((await upload(`${track}/photos`, image, buyer)).status).toBe(422)
    expect((await upload(`${track}/photos`, null, buyer, 'instruction')).status).toBe(422)
    expect((await upload(`${track}/photos`, new TextEncoder().encode('not a picture, whatever the name says'), buyer, 'instruction', 'door.jpg')).status).toBe(415)

    const ids: string[] = []
    for (let count = 0; count < PHOTOS_PER_KIND; count++)
      ids.push((await upload(`${track}/photos`, image, buyer, 'instruction')).body.data.id)
    expect((await upload(`${track}/photos`, image, buyer, 'instruction')).status).toBe(409)

    expect((await remove(`${track}/photos/${ids[0]}`, stranger)).status).toBe(404)
    expect((await remove(`${track}/photos/${ids[0]}`, buyer)).status).toBe(200)
    expect((await get(`/orders/photos/${ids[0]}`, buyer)).status).toBe(404)
    expect((await remove(`${track}/photos/${ids[0]}`, buyer)).status).toBe(404)
    expect(database.connection().query<{ n: number }, [number]>('SELECT COUNT(*) n FROM order_photos WHERE order_id = ?').get(orderId)!.n).toBe(PHOTOS_PER_KIND - 1)
  })

  test('only until it is handed over', async () => {
    const { track } = await delivery('delivered')

    expect((await upload(`${track}/photos`, await picture(64, 64), buyer, 'instruction')).status).toBe(409)
  })
})

test('the merchant delivery team sees current handoff details only while serving that delivery', async () => {
  const marketplace = await delivery('carrying')
  const [teamId, otherTeamId] = database.seed('teams', [
    { name: 'A Shop', uuid: crypto.randomUUID() },
    { name: 'Another Shop', uuid: crypto.randomUUID() },
  ])
  const kitchen = await signIn(['merchant'])
  const elsewhere = await signIn(['merchant'])
  const merchant = { authorization: `Bearer ${kitchen.token}` }
  const otherMerchant = { authorization: `Bearer ${elsewhere.token}` }
  database.seed('team_members', [
    { team_id: teamId, user_id: kitchen.userId, role: 'member' },
    { team_id: otherTeamId, user_id: elsewhere.userId, role: 'owner' },
  ])
  database.connection().query('UPDATE businesses SET team_id = ? WHERE id = ?').run(teamId!, marketplace.businessId)
  database.connection().query('UPDATE orders SET merchant_delivery = 0 WHERE id = ?').run(marketplace.orderId)
  const boardPath = '/merchant/a-shop/board'
  const marketplacePhoto = await upload(`${marketplace.track}/photos`, await picture(), buyer, 'instruction')
  expect(marketplacePhoto.status).toBe(201)
  expect((await get(`/orders/photos/${marketplacePhoto.body.data.id}`, merchant)).status).toBe(404)
  expect((await get(`/orders/photos/${marketplacePhoto.body.data.id}`, marketplace.courier)).status).toBe(200)
  expect((await get(boardPath, merchant)).body.data.active).toMatchObject([{ id: marketplace.orderId, deliveryHandoff: null }])

  database.seed('addresses', [{
    customer_id: marketplace.customerId, label: 'Back House', line: '12 Main Street', city: 'Santa Monica', postal_code: '90405',
    latitude: 34.02, longitude: -118.49,
  }])
  const proof = await upload(`/courier/${marketplace.courierId}/stops/${marketplace.dropoffStopId}/photo`, await picture(), marketplace.courier)
  expect(proof.status).toBe(201)
  expect((await post(`${marketplace.dropoff}/complete`, {}, marketplace.courier)).status).toBe(200)
  expect((await post(`${marketplace.track}/guide-photo`, { save: true }, buyer)).body.data).toEqual({ saved: true })

  const code = crypto.randomUUID().replace(/-/g, '').slice(0, 24)
  const [orderId] = database.seed('orders', [{
    uuid: crypto.randomUUID(), tracking_token: code, business_id: marketplace.businessId, customer_id: marketplace.customerId,
    status: 'SHIPPED', order_type: 'DELIVERY', merchant_delivery: 1, total_amount: 2000, currency: 'eur',
    delivery_address: '12 Main Street', delivery_latitude: 34.02, delivery_longitude: -118.49,
    dropoff_option: 'door', delivery_instructions: 'Front entrance',
  }])
  const track = `/orders/track/${code}`
  expect((await get(boardPath)).status).toBe(401)
  expect((await get(boardPath, buyer)).status).toBe(401)
  expect((await get(boardPath, otherMerchant)).status).toBe(403)
  const initial = await get(boardPath, merchant)
  expect(initial.headers.get('cache-control')).toBe('private, no-store')
  expect(initial.body.data.active).toMatchObject([{ id: orderId, deliveryHandoff: { address: '12 Main Street', dropoffOption: 'door', instructions: 'Front entrance' } }])

  expect((await post(`${track}/delivery`, { deliveryInstructions: 'Unauthorized edit' }, stranger)).status).toBe(409)
  assertDatabaseHas('orders', { id: orderId, delivery_instructions: 'Front entrance' })
  expect((await post(`${track}/delivery`, { dropoffOption: 'hand', deliveryInstructions: 'Use the side door', contactPhone: '+1 310 555 0142' }, buyer)).status).toBe(200)
  const added = await upload(`${track}/photos`, await picture(), buyer, 'instruction')
  expect(added.status).toBe(201)
  const photoPath = `/orders/photos/${added.body.data.id}`
  const guidePath = `/orders/photos/${proof.body.data.id}?delivery=${orderId}`
  expect((await get(boardPath, merchant)).body.data.active).toMatchObject([{ id: orderId, deliveryHandoff: {
    address: '12 Main Street', dropoffOption: 'hand', instructions: 'Use the side door', phone: '+1 310 555 0142',
    instructionPhotos: [added.body.data], guidePhoto: `/api${guidePath}`,
  } }])
  for (const path of [photoPath, guidePath]) {
    const allowed = await get(path, merchant)
    expect(allowed.status).toBe(200)
    expect(allowed.headers.get('cache-control')).toBe('private, no-store')
    expect((await get(path, otherMerchant)).status).toBe(404)
    expect((await get(path, stranger)).status).toBe(404)
    expect((await get(path, marketplace.courier)).status).toBe(404)
  }
  expect((await get(guidePath.split('?')[0]!, merchant)).status).toBe(404)
  expect((await get(`${photoPath}?delivery=${marketplace.orderId}`, merchant)).status).toBe(200)
  expect((await get(`/orders/photos/${marketplacePhoto.body.data.id}?delivery=${orderId}`, merchant)).status).toBe(404)

  const status = `/merchant/orders/${orderId}/status`
  expect((await post(status, { status: 'OUT_FOR_DELIVERY' }, merchant)).status).toBe(200)
  expect((await get(photoPath, merchant)).status).toBe(200)
  expect((await post(status, { status: 'DELIVERED' }, merchant)).status).toBe(200)
  expect((await get(boardPath, merchant)).body.data.completed).toEqual(expect.arrayContaining([expect.objectContaining({ id: orderId, deliveryHandoff: null })]))
  expect((await get(photoPath, merchant)).status).toBe(404)
  expect((await get(guidePath, merchant)).status).toBe(404)
  expect((await get(photoPath, buyer)).status).toBe(200)
})

describe('the courier shows where they left it', () => {
  test('to the buyer, with one photograph that a newer one replaces', async () => {
    const { track, courier, courierId, dropoffStopId, pickup } = await delivery('carrying')
    const path = `/courier/${courierId}/stops/${dropoffStopId}/photo`

    const first = await upload(path, await picture(), courier)
    expect(first.status).toBe(201)
    expect(first.body.data.kind).toBe('dropoff')
    const second = await upload(path, await picture(200, 200), courier)
    expect(second.status).toBe(201)

    expect((await get(`/orders/photos/${first.body.data.id}`, buyer)).status).toBe(404)
    expect((await get(`/orders/photos/${second.body.data.id}`, buyer)).status).toBe(200)
    expect((await get(`/orders/photos/${second.body.data.id}`, courier)).status).toBe(200)
    expect((await get(`/orders/photos/${second.body.data.id}`, stranger)).status).toBe(404)
    expect((await get(track, buyer)).body.data.handoff.photos.dropoff).toEqual(second.body.data)
    expect((await get(`/courier/${courierId}/console`, courier)).body.data.current.proofPhoto).toBe(second.body.data.url)

    // Only for the drop-off being served: not the pickup behind it, and not by somebody else.
    expect((await upload(`/courier/${courierId}/stops/${pickup.split('/').at(-1)}/photo`, await picture(), courier)).status).toBe(404)
    expect((await upload(path, await picture(), {})).status).toBe(401)
    // The buyer cannot remove the courier's proof.
    expect((await remove(`${track}/photos/${second.body.data.id}`, buyer)).status).toBe(404)
  })

  test('and once it is delivered the courier is done with it, while the buyer keeps it', async () => {
    const { track, courier, courierId, dropoffStopId, dropoff } = await delivery('carrying')
    const proof = await upload(`/courier/${courierId}/stops/${dropoffStopId}/photo`, await picture(), courier)
    expect((await post(`${dropoff}/complete`, {}, courier)).status).toBe(200)

    expect((await upload(`/courier/${courierId}/stops/${dropoffStopId}/photo`, await picture(), courier)).status).toBe(404)
    expect((await get(`/orders/photos/${proof.body.data.id}`, courier)).status).toBe(404)
    expect((await get(`/orders/photos/${proof.body.data.id}`, buyer)).status).toBe(200)
    expect((await get(track, buyer)).body.data.handoff.photos.dropoff).toEqual(proof.body.data)
  })
})

describe('the buyer\'s picture of the dish', () => {
  test('waits for the food, stays theirs, and is anybody\'s once a review of that order is published', async () => {
    const live = await delivery('carrying')
    expect((await upload(`${live.track}/photos`, await picture(), buyer, 'dish')).status).toBe(409)

    expect((await post(`${live.dropoff}/complete`, {}, live.courier)).status).toBe(200)
    const dish = await upload(`${live.track}/photos`, await picture(), buyer, 'dish')
    expect(dish.status).toBe(201)
    const path = `/orders/photos/${dish.body.data.id}`

    expect((await get(path, buyer)).status).toBe(200)
    expect((await get(path, stranger)).status).toBe(404)
    // A courier has no business with it, even the one who brought the order.
    expect((await get(path, live.courier)).status).toBe(404)

    database.seed('business_reviews', [{
      uuid: crypto.randomUUID(), business_id: live.businessId, customer_id: live.customerId, order_id: live.orderId, rating: 5, title: '', body: 'Good.', is_published: 0,
    }])
    expect((await get(path, stranger)).status).toBe(404)

    database.connection().query('UPDATE business_reviews SET is_published = 1 WHERE order_id = ?').run(live.orderId)
    const open = await route.handleRequest(request('GET', path, stranger))
    expect(open.status).toBe(200)
    expect(open.headers.get('cache-control')).toBe('public, max-age=86400')
    // Part of a published review now, so not removed from under it.
    expect((await remove(`${live.track}/photos/${dish.body.data.id}`, buyer)).status).toBe(409)
  })
})

describe('who is bringing it', () => {
  test('is said to anybody watching, and how to reach them only to the buyer while it matters', async () => {
    const { track, courier, courierId, dropoff, orderId } = await delivery('carrying', { courier: { vehicle_model: 'Toyota bZ', vehicle_type: 'motor_vehicle' } })

    const mine = (await get(track, buyer)).body.data.handoff
    const theirs = (await get(track, stranger)).body.data.handoff

    expect(mine.courier).toEqual({
      name: 'Rosa Delgado', plate: 'EV89G51', vehicle: 'Toyota bZ', vehicleType: 'motor_vehicle', likedPercent: null, topRated: false, phone: '+1 310 555 0188',
    })
    expect(mine.messaging).toBe(true)
    expect(theirs.courier).toEqual({ ...mine.courier, phone: '' })
    expect(theirs.messaging).toBe(false)
    expect(JSON.stringify((await get(track, stranger)).body)).not.toContain('555 0188')
    expect(JSON.stringify((await get(track)).body)).not.toContain('555 0188')

    // Handed over: still reachable for a while, for "I can't find it", then not.
    expect((await post(`${dropoff}/complete`, {}, courier)).status).toBe(200)
    const after = (await get(track, buyer)).body.data.handoff
    expect(after.courier.phone).toBe('+1 310 555 0188')
    expect(after.messaging).toBe(false)
    expect(Date.parse(after.deliveredAt)).toBeGreaterThan(Date.now() - 60_000)

    database.connection().query('UPDATE orders SET delivered_at = ? WHERE id = ?').run(new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(), orderId)
    const later = (await get(track, buyer)).body.data.handoff
    expect(later.courier).toMatchObject({ name: 'Rosa Delgado', phone: '' })
    expect((await get(`/courier/${courierId}/console`, courier)).body.data.current).toBe(null)
  })

  test('before anybody is assigned there is nobody to name', async () => {
    const marketId = database.seed('markets', [factory.market()])[0]!
    const [businessId] = database.seed('businesses', [factory.business({ slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_delivery: 1, market_id: marketId })])
    const [customerId] = database.seed('customers', [{ name: 'Buyer', email: `visitor-${BUYER}@demo.tipami.invalid`, avatar: '' }])
    const code = crypto.randomUUID().replace(/-/g, '').slice(0, 24)
    database.seed('orders', [{ uuid: crypto.randomUUID(), tracking_token: code, business_id: businessId, customer_id: customerId, status: 'PROCESSING', total_amount: 2000, order_type: 'DELIVERY', currency: 'eur' }])

    const handoff = (await get(`/orders/track/${code}`, buyer)).body.data.handoff

    expect(handoff).toMatchObject({ courier: null, messaging: false, unread: 0, deliveredAt: null, rated: false })
    expect((await post(`/orders/track/${code}/messages`, { body: 'Hello?' }, buyer)).status).toBe(409)
  })

  test('with a standing that waits for enough people to have said', async () => {
    const [courierId] = database.seed('couriers', [factory.courier()])
    const rate = (thumbs: string, count: number) => {
      for (let index = 0; index < count; index++) {
        const [orderId] = database.seed('orders', [{ uuid: crypto.randomUUID(), status: 'DELIVERED', total_amount: 100, order_type: 'DELIVERY', currency: 'eur' }])
        database.seed('courier_ratings', [{ uuid: crypto.randomUUID(), order_id: orderId, courier_id: courierId, thumbs, tags: '[]' }])
      }
    }

    rate('up', 4)
    expect(await courierStanding(courierId!)).toEqual({ likedPercent: null, topRated: false })
    rate('down', 1)
    expect(await courierStanding(courierId!)).toEqual({ likedPercent: 80, topRated: false })
    rate('up', 19)
    // 23 of 24: 96 percent, from enough deliveries to mean it.
    expect(await courierStanding(courierId!)).toEqual({ likedPercent: 96, topRated: true })
  })

  test('in a vehicle the courier describes in their own words', async () => {
    const { track, courier, courierId } = await delivery('carrying')

    expect(cleanVehicleModel('  Blue   cargo bike <script> 🚲 ')).toBe('Blue cargo bike script')
    expect(cleanVehicleModel('x'.repeat(200)).length).toBe(60)
    expect(cleanVehicleModel(42)).toBe('')

    const saved = await post(`/courier/${courierId}/vehicle`, { vehicleModel: ' Toyota bZ ' }, courier)
    expect(saved.status).toBe(200)
    expect(saved.body.data).toEqual({ vehicleModel: 'Toyota bZ' })
    expect((await get(`/courier/${courierId}/console`, courier)).body.data.courier.vehicleModel).toBe('Toyota bZ')
    expect((await get(track, stranger)).body.data.handoff.courier.vehicle).toBe('Toyota bZ')
    expect((await post(`/courier/${courierId}/vehicle`, { vehicleModel: 'x' }, {})).status).toBe(401)
    // The kind of vehicle is still its own question, answered as before.
    expect((await post(`/courier/${courierId}/vehicle`, { vehicleType: 'spaceship' }, courier)).status).toBe(422)
  })
})

describe('a few lines between the buyer and the courier', () => {
  test('reach the other side, and are marked seen when they are shown', async () => {
    const { track, courier, courierId, orderId } = await delivery('carrying')
    const thread = `/courier/${courierId}/orders/${orderId}/messages`

    expect((await get(`${track}/messages`, buyer)).body.data).toEqual({ open: true, messages: [] })

    const sent = await post(`${track}/messages`, { body: '  The gate is open.\r\n\r\n\r\n\r\nSide door.  ' }, buyer)
    expect(sent.status).toBe(201)
    expect(sent.body.data.messages).toEqual([{ id: expect.any(Number), mine: true, body: 'The gate is open.\n\nSide door.', at: expect.any(String) }])

    // The courier's screen says there is something to read before it is opened.
    expect((await get(`/courier/${courierId}/console`, courier)).body.data.current.unreadMessages).toBe(1)
    assertDatabaseHas('order_messages', { order_id: orderId, sender: 'buyer', read_at: null })

    const read = await get(thread, courier)
    expect(read.body.data.messages).toEqual([{ id: expect.any(Number), mine: false, body: 'The gate is open.\n\nSide door.', at: expect.any(String) }])
    expect((await get(`/courier/${courierId}/console`, courier)).body.data.current.unreadMessages).toBe(0)

    const reply = await post(thread, { body: 'I am outside.' }, courier)
    expect(reply.status).toBe(201)
    expect((await get(track, buyer)).body.data.handoff.unread).toBe(1)
    expect((await get(track, stranger)).body.data.handoff.unread).toBe(0)

    const both = (await get(`${track}/messages`, buyer)).body.data.messages
    expect(both.map((message: any) => [message.mine, message.body])).toEqual([[true, 'The gate is open.\n\nSide door.'], [false, 'I am outside.']])
    expect((await get(track, buyer)).body.data.handoff.unread).toBe(0)
  })

  test('are for those two people and nobody else', async () => {
    const { track, courierId, orderId } = await delivery('carrying')
    const { token, userId } = await signIn(['courier'])
    const [otherId] = database.seed('couriers', [factory.courier({ user_id: userId, name: 'Somebody Else' })])
    const other = { authorization: `Bearer ${token}` }

    expect((await get(`${track}/messages`, stranger)).status).toBe(404)
    expect((await post(`${track}/messages`, { body: 'Let me in.' }, stranger)).status).toBe(404)
    expect((await get(`${track}/messages`)).status).toBe(404)
    // Another courier asking as themselves, then as the one carrying it.
    expect((await get(`/courier/${otherId}/orders/${orderId}/messages`, other)).status).toBe(404)
    expect((await post(`/courier/${otherId}/orders/${orderId}/messages`, { body: 'Hi.' }, other)).status).toBe(404)
    expect((await get(`/courier/${courierId}/orders/${orderId}/messages`, other)).status).toBe(403)
    expect((await get(`/courier/${courierId}/orders/${orderId}/messages`)).status).toBe(401)
    expect(database.connection().query<{ n: number }, []>('SELECT COUNT(*) n FROM order_messages').get()!.n).toBe(0)
  })

  test('are short, are something, and do not come faster than a person writes', async () => {
    const { track } = await delivery('carrying')

    expect((await post(`${track}/messages`, { body: '   \n  ' }, buyer)).status).toBe(422)
    expect((await post(`${track}/messages`, { body: 42 }, buyer)).status).toBe(422)
    expect((await post(`${track}/messages`, { body: 'x'.repeat(MESSAGE_MAX_LENGTH + 1) }, buyer)).status).toBe(422)
    expect((await post(`${track}/messages`, { body: 'x'.repeat(MESSAGE_MAX_LENGTH) }, buyer)).status).toBe(201)

    for (let count = 1; count < MESSAGE_LIMIT; count++)
      expect((await post(`${track}/messages`, { body: `Line ${count}` }, buyer)).status).toBe(201)
    expect((await post(`${track}/messages`, { body: 'One more.' }, buyer)).status).toBe(429)
  })

  test('end with the delivery', async () => {
    const { track, courier, courierId, orderId, dropoff } = await delivery('carrying')
    expect((await post(`${track}/messages`, { body: 'Thank you!' }, buyer)).status).toBe(201)
    expect((await post(`${dropoff}/complete`, {}, courier)).status).toBe(200)

    expect((await post(`${track}/messages`, { body: 'Are you there?' }, buyer)).status).toBe(409)
    expect((await post(`/courier/${courierId}/orders/${orderId}/messages`, { body: 'Left it.' }, courier)).status).toBe(404)
    // What was said can still be read by the buyer; it just takes no more.
    expect((await get(`${track}/messages`, buyer)).body.data).toMatchObject({ open: false, messages: [{ body: 'Thank you!' }] })
  })
})

describe('when it arrived', () => {
  test('is written once, when a courier hands it over', async () => {
    const { orderId, courier, dropoff } = await delivery('carrying')
    const deliveredAt = () => database.connection().query<{ delivered_at: string | null, status: string }, [number]>('SELECT delivered_at, status FROM orders WHERE id = ?').get(orderId)!

    expect(deliveredAt()).toEqual({ delivered_at: null, status: 'OUT_FOR_DELIVERY' })
    expect((await post(`${dropoff}/complete`, {}, courier)).status).toBe(200)

    const first = deliveredAt()
    expect(first.status).toBe('DELIVERED')
    expect(Date.parse(first.delivered_at!)).toBeGreaterThan(Date.now() - 60_000)
    // Asking again, as a retried request does, does not move the moment.
    expect((await post(`${dropoff}/complete`, {}, courier)).status).toBe(200)
    expect(deliveredAt().delivered_at).toBe(first.delivered_at)
  })

  test('is written when a pickup is handed over the counter', async () => {
    const marketId = database.seed('markets', [factory.market()])[0]!
    const [businessId] = database.seed('businesses', [factory.business({ slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_pickup: 1, market_id: marketId })])
    const [orderId] = database.seed('orders', [{ uuid: crypto.randomUUID(), tracking_token: 'a'.repeat(24), business_id: businessId, status: 'SHIPPED', total_amount: 900, order_type: 'PICKUP', currency: 'eur' }])
    const at = new Date('2026-11-29T20:27:00.000Z')

    expect(await advanceOrder(orderId!, 'DELIVERED', null, at)).toMatchObject({ ok: true })

    assertDatabaseHas('orders', { id: orderId, status: 'DELIVERED', delivered_at: at.toISOString() })
    expect((await get(`/orders/track/${'a'.repeat(24)}`)).body.data.handoff).toMatchObject({ deliveredAt: at.toISOString(), courier: null })
  })
})

describe('a photograph kept to guide the next courier', () => {
  test('is the buyer\'s choice, for an address they saved, and reaches whoever is sent there next', async () => {
    const first = await delivery('carrying')
    const [addressId] = database.seed('addresses', [{
      customer_id: first.customerId, label: 'Back House', line: '12 Main Street', city: 'Santa Monica', postal_code: '90405', latitude: 34.02, longitude: -118.49,
    }])
    const proof = await upload(`/courier/${first.courierId}/stops/${first.dropoffStopId}/photo`, await picture(), first.courier)
    expect((await post(`${first.dropoff}/complete`, {}, first.courier)).status).toBe(200)

    expect((await get(first.track, buyer)).body.data.handoff.photos).toMatchObject({ canSaveGuide: true, guideSaved: false })
    expect((await post(`${first.track}/guide-photo`, { save: true }, stranger)).status).toBe(404)
    expect((await post(`${first.track}/guide-photo`, { save: true }, buyer)).body.data).toEqual({ saved: true })
    assertDatabaseHas('addresses', { id: addressId, guide_photo: proof.body.data.id })
    expect((await get(first.track, buyer)).body.data.handoff.photos.guideSaved).toBe(true)

    // The next order to that door, carried by somebody new: the first courier has gone home.
    database.connection().query("UPDATE couriers SET status = 'offline' WHERE id = ?").run(first.courierId)
    const next = await delivery('carrying', { shop: first, customerId: first.customerId, courier: { name: 'Tomas Neal', phone: '' } })
    const current = (await get(`/courier/${next.courierId}/console`, next.courier)).body.data.current
    expect(current.guidePhoto).toBe(proof.body.data.url)
    expect((await get(`/orders/photos/${proof.body.data.id}`, next.courier)).status).toBe(200)
    // The courier who took it has moved on, and so has their access.
    expect((await get(`/orders/photos/${proof.body.data.id}`, first.courier)).status).toBe(404)

    expect((await post(`${first.track}/guide-photo`, { save: false }, buyer)).body.data).toEqual({ saved: false })
    assertDatabaseHas('addresses', { id: addressId, guide_photo: '' })
    expect((await get(`/courier/${next.courierId}/console`, next.courier)).body.data.current.guidePhoto).toBe('')
    expect((await get(`/orders/photos/${proof.body.data.id}`, next.courier)).status).toBe(404)
  })

  test('cannot be kept for an address that was never saved, or without a photograph', async () => {
    const { track, courier, dropoff } = await delivery('carrying')
    expect((await post(`${dropoff}/complete`, {}, courier)).status).toBe(200)

    expect((await get(track, buyer)).body.data.handoff.photos).toMatchObject({ dropoff: null, canSaveGuide: false })
    expect((await post(`${track}/guide-photo`, { save: true }, buyer)).status).toBe(409)
  })
})
