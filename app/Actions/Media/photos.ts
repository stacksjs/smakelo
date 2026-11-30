import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { Storage } from '@stacksjs/storage'
import { PhotoRefused, preparePhoto } from '../Order/photos'
import { customerIdsForBuyer } from '../Visitor/identity'

/**
 * Real merchant and diner photography pipeline.
 *
 * Replaces stock photography with authentic uploaded restaurant hero shots,
 * gallery photos, dish photos, and verified diner review photos. Every image
 * is decoded, EXIF-stripped, resized, and re-encoded to clean JPEG via
 * `ts-images` (`preparePhoto`) and stored safely via `@stacksjs/storage`.
 */

export interface MediaPhotoRecord {
  id: number
  uuid: string
  url: string
  caption: string
  alt: string
  position: number
  productId: number | null
  width: number
  height: number
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function mediaKey(kind: 'businesses' | 'reviews', uuid: string): string {
  return `media/${kind}/${uuid}.jpg`
}

export async function uploadBusinessPhoto(
  businessSlug: string,
  bytes: Uint8Array,
  meta: { caption?: string, alt?: string, credit?: string, productId?: number | null, isHero?: boolean } = {},
): Promise<{ ok: true, photo: MediaPhotoRecord } | { ok: false, status: 404 | 413 | 415 | 422, reason: string }> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .where('deleted_at', 'is', null)
    .select(['id', 'name'])
    .executeTakeFirst() as { id: number, name: string } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  let prepared
  try {
    prepared = await preparePhoto(bytes)
  }
  catch (err) {
    if (err instanceof PhotoRefused)
      return { ok: false, status: err.status, reason: err.message }
    return { ok: false, status: 422, reason: 'Could not process the uploaded image.' }
  }

  let productId: number | null = null
  if (meta.productId) {
    const product = await db.selectFrom('products')
      .where('id', '=', Number(meta.productId))
      .where('business_id', '=', Number(biz.id))
      .select(['id'])
      .executeTakeFirst()
    if (!product)
      return { ok: false, status: 404, reason: 'Menu item not found for this business.' }
    productId = Number(meta.productId)
  }

  const uuid = crypto.randomUUID()
  const key = mediaKey('businesses', uuid)
  const url = `/api/media/businesses/${uuid}`

  await Storage.put(key, prepared.bytes)

  const record = await db.transaction(async () => {
    const existing = await db.selectFrom('business_photos')
      .where('business_id', '=', Number(biz.id))
      .select(['id', 'position'])
      .execute() as unknown as Array<{ id: number, position: number }>

    const position = meta.isHero
      ? 0
      : existing.reduce((max, row) => Math.max(max, Number(row.position ?? 0)), 0) + 1

    if (meta.isHero && existing.length > 0) {
      await db.unsafe(
        'UPDATE business_photos SET position = position + 1 WHERE business_id = ?',
        [Number(biz.id)],
      ).execute()
    }

    const inserted = await db.insertInto('business_photos').values({
      uuid,
      business_id: Number(biz.id),
      url,
      caption: String(meta.caption ?? '').trim().slice(0, 240),
      credit: String(meta.credit ?? biz.name).trim().slice(0, 120),
      alt: String(meta.alt ?? meta.caption ?? biz.name).trim().slice(0, 200),
      position,
      product_id: productId,
      storage_path: key,
      width: prepared.width,
      height: prepared.height,
    } as never).returning(['id']).executeTakeFirst() as { id: number }

    if (productId) {
      await db.updateTable('products')
        .set({ image_url: url } as never)
        .where('id', '=', productId)
        .execute()
    }

    return {
      id: Number(inserted.id),
      uuid,
      url,
      caption: String(meta.caption ?? '').trim().slice(0, 240),
      alt: String(meta.alt ?? meta.caption ?? biz.name).trim().slice(0, 200),
      position,
      productId,
      width: prepared.width,
      height: prepared.height,
    }
  }, sqliteWriteOptions())

  return { ok: true, photo: record }
}

export async function uploadReviewPhoto(
  reviewId: number,
  buyer: { visitorToken: unknown, userId: number | null },
  bytes: Uint8Array,
  meta: { alt?: string, productId?: number | null } = {},
): Promise<{ ok: true, photo: MediaPhotoRecord } | { ok: false, status: 403 | 404 | 413 | 415 | 422, reason: string }> {
  const review = await db.selectFrom('business_reviews')
    .where('id', '=', reviewId)
    .select(['id', 'customer_id', 'business_id'])
    .executeTakeFirst() as { id: number, customer_id: number | null, business_id: number } | undefined
  if (!review)
    return { ok: false, status: 404, reason: 'Review not found.' }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!review.customer_id || !customerIds.includes(Number(review.customer_id)))
    return { ok: false, status: 403, reason: 'Only the review author can attach photos.' }

  let prepared
  try {
    prepared = await preparePhoto(bytes)
  }
  catch (err) {
    if (err instanceof PhotoRefused)
      return { ok: false, status: err.status, reason: err.message }
    return { ok: false, status: 422, reason: 'Could not process the uploaded image.' }
  }

  const uuid = crypto.randomUUID()
  const key = mediaKey('reviews', uuid)
  const url = `/api/media/reviews/${uuid}`

  await Storage.put(key, prepared.bytes)

  const record = await db.transaction(async () => {
    const existing = await db.selectFrom('review_photos')
      .where('business_review_id', '=', reviewId)
      .select(['position'])
      .execute() as unknown as Array<{ position: number }>
    const position = existing.reduce((max, row) => Math.max(max, Number(row.position ?? 0)), 0) + 1

    const inserted = await db.insertInto('review_photos').values({
      uuid,
      business_review_id: reviewId,
      url,
      alt: String(meta.alt ?? 'Diner photo').trim().slice(0, 200),
      position,
      product_id: meta.productId ? Number(meta.productId) : null,
      storage_path: key,
      width: prepared.width,
      height: prepared.height,
    } as never).returning(['id']).executeTakeFirst() as { id: number }

    return {
      id: Number(inserted.id),
      uuid,
      url,
      caption: '',
      alt: String(meta.alt ?? 'Diner photo').trim().slice(0, 200),
      position,
      productId: meta.productId ? Number(meta.productId) : null,
      width: prepared.width,
      height: prepared.height,
    }
  }, sqliteWriteOptions())

  return { ok: true, photo: record }
}

export async function listBusinessPhotos(businessId: number): Promise<MediaPhotoRecord[]> {
  const rows = await db.selectFrom('business_photos')
    .where('business_id', '=', businessId)
    .orderBy('position', 'asc')
    .orderBy('id', 'asc')
    .selectAll()
    .execute() as unknown as Array<Record<string, unknown>>

  return rows.map(row => ({
    id: Number(row.id),
    uuid: String(row.uuid ?? ''),
    url: String(row.url),
    caption: String(row.caption ?? ''),
    alt: String(row.alt ?? ''),
    position: Number(row.position ?? 0),
    productId: row.product_id == null ? null : Number(row.product_id),
    width: Number(row.width ?? 0),
    height: Number(row.height ?? 0),
  }))
}

export async function readMediaPhoto(
  kind: 'businesses' | 'reviews',
  uuid: string,
): Promise<{ ok: true, bytes: Uint8Array, mime: 'image/jpeg' } | { ok: false, status: 404 }> {
  if (!UUID_RE.test(uuid))
    return { ok: false, status: 404 }

  const table = kind === 'businesses' ? 'business_photos' : 'review_photos'
  const row = await db.selectFrom(table)
    .where('uuid', '=', uuid)
    .select(['storage_path'])
    .executeTakeFirst() as { storage_path?: string | null } | undefined

  const key = row?.storage_path ? String(row.storage_path) : mediaKey(kind, uuid)
  try {
    const content = await Storage.disk().readToUint8Array(key)
    return { ok: true, bytes: content, mime: 'image/jpeg' }
  }
  catch {
    return { ok: false, status: 404 }
  }
}
