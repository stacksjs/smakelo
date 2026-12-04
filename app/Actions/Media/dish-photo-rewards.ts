import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'
import { diningProfileFor } from '../Dine/reservations'

/**
 * Menu dish photo rewards ("Earn $3 Tipami Cash when your photo is selected
 * for the menu. Upload your photo after delivery.").
 */

export interface MenuPhotoSubmissionView {
  id: number
  uuid: string
  businessSlug: string
  productId: number
  orderId: number | null
  photoUrl: string
  caption: string
  status: 'pending' | 'selected' | 'rejected'
  rewardCents: number
  createdAt: string | null
}

export async function submitMenuPhotoReward(
  buyer: { visitorToken: unknown, userId: number | null },
  input: {
    businessSlug: string
    productId: number
    orderId?: number | null
    photoUrl?: string
    caption?: string
  },
): Promise<{ ok: true, submission: MenuPhotoSubmissionView } | { ok: false, status: 403 | 404 | 409 | 422, reason: string }> {
  const slug = String(input.businessSlug ?? '').trim()
  const productId = Math.round(Number(input.productId))
  if (!slug || !Number.isSafeInteger(productId) || productId < 1)
    return { ok: false, status: 422, reason: 'Choose a valid dish to submit a menu photo for.' }

  const biz = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', slug)
    .where('businesses.deleted_at', 'is', null)
    .select(['businesses.id', 'businesses.slug', 'businesses.is_partner', 'businesses.dining_details_json', 'markets.currency'] as never)
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const product = await db.selectFrom('products')
    .where('id', '=', productId)
    .where('business_id', '=', Number(biz.id))
    .select(['id', 'name'])
    .executeTakeFirst() as { id: number, name: string } | undefined
  if (!product)
    return { ok: false, status: 404, reason: 'Dish not found on this menu.' }

  const profile = diningProfileFor(biz, String(biz.currency ?? 'usd'))
  if (profile.photoRewardCents <= 0)
    return { ok: false, status: 409, reason: 'This restaurant does not currently offer menu photo rewards.' }

  const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId)
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!customerId && customerIds.length === 0)
    return { ok: false, status: 403, reason: 'Sign in or place an order first to earn menu photo credit.' }

  const existing = await db.selectFrom('menu_photo_submissions')
    .where('product_id', '=', productId)
    .where('customer_id', 'in', customerIds.length ? customerIds : [customerId!])
    .select(['id'])
    .executeTakeFirst()
  if (existing)
    return { ok: false, status: 409, reason: 'You already submitted a menu photo for this dish.' }

  const uuid = crypto.randomUUID()
  const photoUrl = String(input.photoUrl ?? '').trim().slice(0, 500)
  const caption = String(input.caption ?? '').trim().slice(0, 240)
  const orderId = Number.isSafeInteger(Number(input.orderId)) && Number(input.orderId) > 0 ? Number(input.orderId) : null

  const inserted = await db.transaction(async () => {
    await db.insertInto('menu_photo_submissions').values({
      uuid,
      business_id: Number(biz.id),
      product_id: productId,
      order_id: orderId,
      customer_id: customerId,
      photo_url: photoUrl,
      caption,
      status: 'pending',
      reward_cents: profile.photoRewardCents,
    } as never).executeTakeFirst()

    return await db.selectFrom('menu_photo_submissions')
      .where('uuid', '=', uuid)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown>
  }, sqliteWriteOptions())

  return {
    ok: true,
    submission: {
      id: Number(inserted.id),
      uuid: String(inserted.uuid),
      businessSlug: String(biz.slug),
      productId: Number(inserted.product_id),
      orderId: inserted.order_id ? Number(inserted.order_id) : null,
      photoUrl: String(inserted.photo_url ?? ''),
      caption: String(inserted.caption ?? ''),
      status: String(inserted.status ?? 'pending') as 'pending' | 'selected' | 'rejected',
      rewardCents: Number(inserted.reward_cents ?? profile.photoRewardCents),
      createdAt: inserted.created_at ? String(inserted.created_at) : null,
    },
  }
}
