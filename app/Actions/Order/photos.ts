import { db, sqliteWriteOptions } from '@stacksjs/database'
import { Storage } from '@stacksjs/storage'
import { decode, encode, resize } from 'ts-images'
import type { Viewer } from '../Account/access'
import { canActOnBusiness } from '../Account/access'
import { openCourierStops } from '../Courier/console'
import { t } from '../Locale/translate'
import { customerIdsForBuyer } from '../Visitor/identity'
import { isMerchantDelivery, KITCHEN_ACTIVE_STATUSES } from './merchant-delivery'
import { publishTrackingChange } from './tracking-stream'

/**
 * Photographs attached to an order.
 *
 * Three kinds, and the difference between them is who may look:
 *
 *   - `dropoff` is the courier's picture of where they left it. It is for the
 *     buyer, and for a later courier when the buyer kept it as a guide to the
 *     door (see `guidePhotoFor`).
 *   - `instruction` is the buyer showing the delivery team which door. It is for
 *     the buyer and for the team carrying that order, and nobody after.
 *   - `dish` is the buyer's picture of the food. It is theirs until a review
 *     of that order is published, and public from then on.
 *
 * Every upload in the app goes through `storeOrderPhoto`, so there is one
 * place that decides what a photograph is. It never trusts a file name or a
 * declared type: the bytes say what they are, and they are decoded and encoded
 * again before anything is kept. That bounds the size, and it leaves behind
 * whatever the camera wrote beside the pixels, which on a phone is where the
 * picture was taken.
 */

export type PhotoKind = 'dropoff' | 'instruction' | 'dish'

export interface Buyer {
  visitorToken: unknown
  userId: number | null
}

export interface PhotoRef {
  id: string
  url: string
  kind: PhotoKind
}

export type PhotoAnswer<T = PhotoRef> = { ok: true, data: T } | { ok: false, status: 403 | 404 | 409 | 413 | 415 | 422, reason: string }

/** What an upload may weigh before it is looked at. Phone cameras write three to six megabytes. */
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024

/** The longest edge a stored photograph keeps. Enough for a full-screen phone, small enough to send on one. */
export const PHOTO_MAX_EDGE = 1600

/** How many photographs of one kind an order holds. */
export const PHOTOS_PER_KIND = 4

/** How long after the hand-over a buyer can still add to it or reach the courier. */
export const AFTER_DELIVERY_MS = 2 * 60 * 60 * 1000

type ImageType = 'jpeg' | 'png' | 'webp' | 'heic'

/**
 * What a file is, read off its first bytes.
 *
 * The name and the type a browser sends are whatever the sender typed. A PNG
 * starts with eight fixed bytes, a JPEG with three, WebP is a RIFF container
 * that names itself, and HEIC is an ISO media file whose brand says so.
 */
export function sniffImage(bytes: Uint8Array): ImageType | null {
  const at = (offset: number, text: string) => text.split('').every((char, index) => bytes[offset + index] === char.charCodeAt(0))

  if (bytes.length < 12)
    return null
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF)
    return 'jpeg'
  if (bytes[0] === 0x89 && at(1, 'PNG') && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A)
    return 'png'
  if (at(0, 'RIFF') && at(8, 'WEBP'))
    return 'webp'
  if (at(4, 'ftyp') && ['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1'].some(brand => at(8, brand)))
    return 'heic'

  return null
}

export interface PreparedPhoto {
  bytes: Uint8Array
  width: number
  height: number
  mime: 'image/jpeg'
}

export class PhotoRefused extends Error {
  constructor(readonly status: 413 | 415 | 422, message: string) {
    super(message)
  }
}

/**
 * Turn an upload into the photograph that is kept.
 *
 * Decoded to pixels, turned upright the way the camera meant, scaled down to
 * `PHOTO_MAX_EDGE` and written out as a JPEG. Only pixels survive the trip, so
 * the stored file carries no EXIF: no location, no device, no time.
 */
export async function preparePhoto(input: Uint8Array): Promise<PreparedPhoto> {
  if (input.length === 0)
    throw new PhotoRefused(422, t('order_photos.missing'))
  if (input.length > PHOTO_MAX_BYTES)
    throw new PhotoRefused(413, t('order_photos.too_large'))

  const type = sniffImage(input)
  if (!type)
    throw new PhotoRefused(415, t('order_photos.not_an_image'))

  let pixels
  try {
    pixels = await decode(input, { applyOrientation: true })
  }
  catch {
    // HEIC comes in more flavours than one decoder reads. An image that cannot
    // be decoded cannot be cleaned either, so it is refused, not kept as it came.
    throw new PhotoRefused(415, type === 'heic' ? t('order_photos.heic_unreadable') : t('order_photos.unreadable'))
  }

  if (!(pixels.width > 0 && pixels.height > 0))
    throw new PhotoRefused(415, t('order_photos.unreadable'))

  const scaled = Math.max(pixels.width, pixels.height) > PHOTO_MAX_EDGE
    ? resize(pixels, { width: PHOTO_MAX_EDGE, height: PHOTO_MAX_EDGE, fit: 'inside', kernel: 'bilinear' })
    : pixels
  const bytes = await encode(scaled, 'jpeg', { quality: 82 })

  return { bytes, width: scaled.width, height: scaled.height, mime: 'image/jpeg' }
}

function photoUrl(uuid: string): string {
  return `/api/orders/photos/${uuid}`
}

function refFor(row: { uuid: unknown, kind: unknown }): PhotoRef {
  return { id: String(row.uuid), url: photoUrl(String(row.uuid)), kind: String(row.kind) as PhotoKind }
}

/** Decode, store and record one photograph. The file is written before the row, so a row never names a missing file. */
async function storeOrderPhoto(orderId: number, kind: PhotoKind, uploader: 'buyer' | 'courier', input: Uint8Array): Promise<PhotoRef> {
  const prepared = await preparePhoto(input)
  const uuid = crypto.randomUUID()
  const path = `orders/${orderId}/${uuid}.jpg`

  await Storage.put(path, prepared.bytes)
  await db.insertInto('order_photos').values({
    uuid,
    order_id: orderId,
    kind,
    uploader,
    path,
    mime: prepared.mime,
    bytes: prepared.bytes.length,
    width: prepared.width,
    height: prepared.height,
  } as never).executeTakeFirst()

  return { id: uuid, url: photoUrl(uuid), kind }
}

async function discard(row: { id: unknown, path: unknown }): Promise<void> {
  await db.deleteFrom('order_photos').where('id', '=', Number(row.id)).execute()
  // The row is what makes a photograph reachable. A file that outlives it is
  // clutter, not a leak, so a storage hiccup here is not worth failing over.
  await Storage.delete(String(row.path)).catch(() => undefined)
}

interface BuyerOrder {
  id: number
  status: string
  order_type: string
  customer_id: number | null
  delivered_at: unknown
}

/** The order behind a tracking code, when whoever is asking is the one who placed it. */
export async function buyerOrder(token: string, buyer: Buyer): Promise<BuyerOrder | null> {
  if (!/^[a-f0-9]{24}$/.test(token))
    return null

  const order = await db.selectFrom('orders').where('tracking_token', '=', token)
    .select(['id', 'status', 'order_type', 'customer_id', 'delivered_at']).executeTakeFirst() as BuyerOrder | undefined
  if (!order || order.customer_id == null)
    return null

  const mine = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  return mine.includes(Number(order.customer_id)) ? order : null
}

const CLOSED = ['DELIVERED', 'CANCELLED', 'REFUNDED']

/** Whether the buyer can still tell the courier something about the door: nobody has handed it over or given up. */
async function deliveryStillOpen(order: BuyerOrder): Promise<boolean> {
  if (order.order_type !== 'DELIVERY' || CLOSED.includes(String(order.status)))
    return false

  const arrived = await db.selectFrom('delivery_stops').where('order_id', '=', Number(order.id)).where('type', '=', 'dropoff')
    .where('status', '=', 'arrived').select(['id']).executeTakeFirst()
  return !arrived
}

/**
 * The buyer adds a photograph: of the door before it arrives, or of the dish
 * once it has.
 */
export async function addBuyerPhoto(token: string, buyer: Buyer, kind: unknown, input: Uint8Array | null): Promise<PhotoAnswer> {
  const order = await buyerOrder(token, buyer)
  if (!order)
    return { ok: false, status: 404, reason: t('order_photos.no_order') }
  if (kind !== 'instruction' && kind !== 'dish')
    return { ok: false, status: 422, reason: t('order_photos.kind') }
  if (!input)
    return { ok: false, status: 422, reason: t('order_photos.missing') }

  if (kind === 'instruction' && !await deliveryStillOpen(order))
    return { ok: false, status: 409, reason: t('order_photos.instructions_closed') }
  if (kind === 'dish' && order.status !== 'DELIVERED')
    return { ok: false, status: 409, reason: t('order_photos.dish_too_early') }

  const held = await db.selectFrom('order_photos').where('order_id', '=', Number(order.id)).where('kind', '=', kind)
    .select(['id']).execute() as unknown[]
  if (held.length >= PHOTOS_PER_KIND)
    return { ok: false, status: 409, reason: t('order_photos.too_many', { count: PHOTOS_PER_KIND }) }

  try {
    const stored = await storeOrderPhoto(Number(order.id), kind, 'buyer', input)
    await publishTrackingChange(Number(order.id))
    return { ok: true, data: stored }
  }
  catch (error) {
    if (error instanceof PhotoRefused)
      return { ok: false, status: error.status, reason: error.message }
    throw error
  }
}

/** The buyer takes one of their own photographs back. Never the courier's proof: that is not theirs to remove. */
export async function removeBuyerPhoto(token: string, buyer: Buyer, uuid: string): Promise<PhotoAnswer<{ id: string }>> {
  const order = await buyerOrder(token, buyer)
  if (!order)
    return { ok: false, status: 404, reason: t('order_photos.no_order') }

  const row = await db.selectFrom('order_photos').where('uuid', '=', uuid).where('order_id', '=', Number(order.id))
    .where('uploader', '=', 'buyer').select(['id', 'path', 'kind']).executeTakeFirst() as { id: number, path: string, kind: string } | undefined
  if (!row)
    return { ok: false, status: 404, reason: t('order_photos.no_photo') }
  // A picture already shown under a published review is part of that review.
  if (row.kind === 'dish' && await reviewIsPublished(Number(order.id)))
    return { ok: false, status: 409, reason: t('order_photos.in_review') }

  await discard(row)
  await publishTrackingChange(Number(order.id))
  return { ok: true, data: { id: uuid } }
}

/**
 * The courier's proof of where they left it.
 *
 * For the drop-off they are serving and no other, one per order, and taken
 * again as often as they like until the stop is marked done.
 */
export async function addDropoffPhoto(courierId: number, stopId: number, input: Uint8Array | null): Promise<PhotoAnswer> {
  const [current] = await openCourierStops(courierId)
  if (!current || Number(current.id) !== stopId || current.type !== 'dropoff' || current.order_id == null)
    return { ok: false, status: 404, reason: t('order_photos.no_stop') }
  if (!input)
    return { ok: false, status: 422, reason: t('order_photos.missing') }

  const orderId = Number(current.order_id)
  try {
    const stored = await storeOrderPhoto(orderId, 'dropoff', 'courier', input)
    // The new one is safely kept before the old one goes.
    const earlier = await db.selectFrom('order_photos').where('order_id', '=', orderId).where('kind', '=', 'dropoff')
      .where('uuid', '<>', stored.id).select(['id', 'path']).execute() as Array<{ id: number, path: string }>
    for (const row of earlier)
      await discard(row)

    return { ok: true, data: stored }
  }
  catch (error) {
    if (error instanceof PhotoRefused)
      return { ok: false, status: error.status, reason: error.message }
    throw error
  }
}

async function reviewIsPublished(orderId: number): Promise<boolean> {
  const review = await db.selectFrom('business_reviews').where('order_id', '=', orderId).where('is_published', '=', 1)
    .where('deleted_at', 'is', null).select(['id']).executeTakeFirst()
  return Boolean(review)
}

/** The buyer's own saved address this order went to, matched on where it is and not on how it was typed. */
async function savedAddressFor(order: { customer_id: unknown, delivery_latitude: unknown, delivery_longitude: unknown }): Promise<{ id: number, guide_photo: string } | null> {
  if (order.customer_id == null || order.delivery_latitude == null || order.delivery_longitude == null)
    return null

  const addresses = await db.selectFrom('addresses').where('customer_id', '=', Number(order.customer_id))
    .select(['id', 'latitude', 'longitude', 'guide_photo']).execute() as Array<{ id: number, latitude: number | null, longitude: number | null, guide_photo: string | null }>
  const same = (a: unknown, b: unknown) => Math.abs(Number(a) - Number(b)) < 0.00001
  const match = addresses.find(address => address.latitude != null && address.longitude != null
    && same(address.latitude, order.delivery_latitude) && same(address.longitude, order.delivery_longitude))

  return match ? { id: Number(match.id), guide_photo: String(match.guide_photo ?? '') } : null
}

/**
 * The photograph a buyer kept to show the next courier the spot, for the
 * address an order is going to. Empty when there is none.
 */
export async function guidePhotoFor(orderId: number): Promise<string> {
  const order = await db.selectFrom('orders').where('id', '=', orderId)
    .select(['customer_id', 'delivery_latitude', 'delivery_longitude']).executeTakeFirst() as Record<string, unknown> | undefined
  const address = order ? await savedAddressFor(order as never) : null
  if (!address?.guide_photo)
    return ''

  // Only a photograph that still exists, and that was taken for this buyer.
  const photo = await db.selectFrom('order_photos').innerJoin('orders', 'orders.id', '=', 'order_photos.order_id')
    .where('order_photos.uuid', '=', address.guide_photo).where('order_photos.kind', '=', 'dropoff')
    .where('orders.customer_id', '=', Number(order!.customer_id)).select(['order_photos.uuid']).executeTakeFirst()
  return photo ? address.guide_photo : ''
}

export async function deliveryInstructionPhotos(orderId: number): Promise<PhotoRef[]> {
  const rows = await db.selectFrom('order_photos').where('order_id', '=', orderId).where('kind', '=', 'instruction')
    .orderBy('id').select(['uuid', 'kind']).execute()
  return rows.map(refFor)
}

export interface OrderPhotos {
  dropoff: PhotoRef | null
  instruction: PhotoRef[]
  dish: PhotoRef[]
  /** Whether this order's address is one the buyer saved, so its drop-off photo can be kept as a guide. */
  canSaveGuide: boolean
  guideSaved: boolean
}

export const NO_PHOTOS: OrderPhotos = { dropoff: null, instruction: [], dish: [], canSaveGuide: false, guideSaved: false }

/** Everything photographed for an order, as its buyer sees it. */
export async function photosForBuyer(order: { id: unknown, customer_id: unknown, delivery_latitude: unknown, delivery_longitude: unknown }): Promise<OrderPhotos> {
  const rows = await db.selectFrom('order_photos').where('order_id', '=', Number(order.id)).orderBy('id')
    .select(['uuid', 'kind']).execute() as Array<{ uuid: string, kind: string }>
  const dropoff = rows.filter(row => row.kind === 'dropoff').at(-1)
  const address = dropoff ? await savedAddressFor(order as never) : null

  return {
    dropoff: dropoff ? refFor(dropoff) : null,
    instruction: rows.filter(row => row.kind === 'instruction').map(refFor),
    dish: rows.filter(row => row.kind === 'dish').map(refFor),
    canSaveGuide: Boolean(address),
    guideSaved: Boolean(dropoff && address && address.guide_photo === dropoff.uuid),
  }
}

/**
 * Keep, or stop keeping, the courier's photograph as the guide for this
 * address. The next courier sent there sees it beside the instructions.
 */
export async function setGuidePhoto(token: string, buyer: Buyer, save: unknown): Promise<PhotoAnswer<{ saved: boolean }>> {
  const order = await buyerOrder(token, buyer)
  if (!order)
    return { ok: false, status: 404, reason: t('order_photos.no_order') }

  const full = await db.selectFrom('orders').where('id', '=', Number(order.id))
    .select(['id', 'customer_id', 'delivery_latitude', 'delivery_longitude']).executeTakeFirst() as Record<string, unknown>
  const photos = await photosForBuyer(full as never)
  const address = await savedAddressFor(full as never)
  if (!photos.dropoff || !address)
    return { ok: false, status: 409, reason: t('order_photos.no_guide') }

  const keep = save === true
  // Unticking only clears the guide when it is this photograph: a newer one,
  // kept from a later order, is not this page's to remove.
  if (keep || address.guide_photo === photos.dropoff.id) {
    await db.transaction(async () => {
      await db.updateTable('addresses').set({ guide_photo: keep ? photos.dropoff!.id : '' } as never)
        .where('id', '=', address.id).execute()
    }, sqliteWriteOptions())
  }

  return { ok: true, data: { saved: keep } }
}

export interface PhotoViewer extends Buyer {
  /** The courier the signed-in account is, when it is one. */
  courierId: number | null
  merchant?: Viewer | null
  deliveryOrderId?: number
}

export type ServedPhoto = { ok: true, bytes: Uint8Array, mime: string, public: boolean } | { ok: false, status: 403 | 404 }

/**
 * A photograph's bytes, for somebody allowed to see them.
 *
 * A stranger gets the same answer for a photograph that does not exist and
 * one that is not theirs, so the address cannot be used to find out which
 * orders have pictures.
 */
export async function readOrderPhoto(uuid: string, viewer: PhotoViewer): Promise<ServedPhoto> {
  if (!/^[a-f0-9-]{36}$/.test(uuid))
    return { ok: false, status: 404 }

  const photo = await db.selectFrom('order_photos').innerJoin('orders', 'orders.id', '=', 'order_photos.order_id')
    .where('order_photos.uuid', '=', uuid)
    .select(['order_photos.path', 'order_photos.mime', 'order_photos.kind', 'order_photos.order_id', 'orders.customer_id'])
    .executeTakeFirst() as { path: string, mime: string, kind: PhotoKind, order_id: number, customer_id: number | null } | undefined
  if (!photo)
    return { ok: false, status: 404 }

  const published = photo.kind === 'dish' && await reviewIsPublished(Number(photo.order_id))
  const allowed = published || await mayView(photo, uuid, viewer)
  if (!allowed)
    return { ok: false, status: 404 }

  try {
    return { ok: true, bytes: await Storage.disk().readToUint8Array(photo.path), mime: photo.mime, public: published }
  }
  catch {
    return { ok: false, status: 404 }
  }
}

async function mayView(photo: { kind: PhotoKind, order_id: number, customer_id: number | null }, uuid: string, viewer: PhotoViewer): Promise<boolean> {
  if (photo.customer_id != null && (await customerIdsForBuyer(viewer.visitorToken, viewer.userId)).includes(Number(photo.customer_id)))
    return true
  if (photo.kind === 'dish')
    return false
  if (viewer.merchant && await mayViewMerchantPhoto(photo, uuid, viewer.merchant, viewer.deliveryOrderId))
    return true
  if (!viewer.courierId)
    return false

  // A courier sees what belongs to a stop they are serving right now: the
  // buyer's pictures of the door, their own proof, and a guide the buyer kept
  // from an earlier delivery to the same address.
  const stops = await openCourierStops(viewer.courierId)
  const orderIds = stops.filter(stop => stop.order_id != null).map(stop => Number(stop.order_id))
  if (orderIds.includes(Number(photo.order_id)))
    return true
  if (photo.kind !== 'dropoff')
    return false

  for (const orderId of orderIds) {
    if (await guidePhotoFor(orderId) === uuid)
      return true
  }
  return false
}

async function mayViewMerchantPhoto(photo: { kind: PhotoKind, order_id: number }, uuid: string, viewer: Viewer, deliveryOrderId?: number): Promise<boolean> {
  const orderId = photo.kind === 'instruction' ? Number(photo.order_id) : deliveryOrderId
  if (!orderId || !Number.isSafeInteger(orderId) || orderId <= 0)
    return false

  const order = await db.selectFrom('orders').innerJoin('businesses', 'businesses.id', '=', 'orders.business_id')
    .where('orders.id', '=', orderId).where('orders.status', 'in', KITCHEN_ACTIVE_STATUSES)
    .select(['orders.order_type', 'orders.merchant_delivery', 'businesses.self_delivery', 'businesses.slug']).executeTakeFirst()
  if (!order || !isMerchantDelivery(order, order.self_delivery) || !await canActOnBusiness(viewer, String(order.slug), 'business.board'))
    return false

  return photo.kind === 'instruction' || await guidePhotoFor(orderId) === uuid
}
