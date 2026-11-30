import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { customerIdsForBuyer } from '../Visitor/identity'
import { publishTrackingChange } from './tracking-stream'
import { notifyBuyerOrderMilestone } from '../Notify/dispatch'

/**
 * Kitchen out-of-stock substitution and single-item removal flow.
 *
 * Instead of cancelling an entire order when one dish runs out mid-rush,
 * the kitchen proposes a replacement item (or removes that single line) and
 * the buyer accepts or declines directly from live tracking.
 */

export interface OrderSubstitutionRecord {
  id: number
  uuid: string
  orderId: number
  orderItemId: number
  replacementProductId: number | null
  replacementName: string
  deltaCents: number
  status: 'proposed' | 'accepted' | 'removed' | 'declined'
  note: string
  createdAt: string | null
}

function shape(row: Record<string, unknown>): OrderSubstitutionRecord {
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    orderId: Number(row.order_id),
    orderItemId: Number(row.order_item_id),
    replacementProductId: row.replacement_product_id == null ? null : Number(row.replacement_product_id),
    replacementName: String(row.replacement_name ?? ''),
    deltaCents: Number(row.delta_cents ?? 0),
    status: String(row.status ?? 'proposed') as OrderSubstitutionRecord['status'],
    note: String(row.note ?? ''),
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

export async function orderSubstitutionsFor(orderId: number): Promise<OrderSubstitutionRecord[]> {
  const rows = await db.selectFrom('order_substitutions')
    .where('order_id', '=', orderId)
    .orderBy('id', 'desc')
    .selectAll()
    .execute() as Array<Record<string, unknown>>
  return rows.map(shape)
}

export async function proposeSubstitution(input: {
  businessSlug: string
  orderId: number
  orderItemId: number
  replacementProductId?: number | null
  note?: string
}): Promise<{ ok: true, substitution: OrderSubstitutionRecord } | { ok: false, status: 404 | 409 | 422, reason: string }> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', input.businessSlug)
    .select(['id', 'name'])
    .executeTakeFirst() as { id: number, name: string } | undefined
  if (!business)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const order = await db.selectFrom('orders')
    .where('id', '=', input.orderId)
    .where('business_id', '=', business.id)
    .select(['id', 'status', 'customer_id', 'tracking_token'])
    .executeTakeFirst() as { id: number, status: string, customer_id: number | null, tracking_token: string } | undefined
  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }
  if (!['PENDING', 'PROCESSING'].includes(String(order.status)))
    return { ok: false, status: 409, reason: 'Substitutions can only be proposed before the order is packed.' }

  const item = await db.selectFrom('order_items')
    .where('id', '=', input.orderItemId)
    .where('order_id', '=', order.id)
    .select(['id', 'product_name', 'price', 'quantity'])
    .executeTakeFirst() as { id: number, product_name: string | null, price: number, quantity: number } | undefined
  if (!item)
    return { ok: false, status: 404, reason: 'Order item not found.' }

  const originalTotal = Number(item.price ?? 0) * Math.max(1, Number(item.quantity ?? 1))
  let replacementId: number | null = null
  let replacementName = ''
  let replacementTotal = 0

  if (input.replacementProductId) {
    const replacement = await db.selectFrom('products')
      .where('id', '=', Number(input.replacementProductId))
      .where('business_id', '=', business.id)
      .where('is_available', '=', 1)
      .where('archived_at', 'is', null)
      .select(['id', 'name', 'price'])
      .executeTakeFirst() as { id: number, name: string, price: number } | undefined
    if (!replacement)
      return { ok: false, status: 422, reason: 'Replacement dish is not available.' }
    replacementId = Number(replacement.id)
    replacementName = String(replacement.name)
    replacementTotal = Number(replacement.price ?? 0) * Math.max(1, Number(item.quantity ?? 1))
  }

  const deltaCents = replacementTotal - originalTotal
  const uuid = crypto.randomUUID()

  const row = await db.transaction(async () => {
    await db.insertInto('order_substitutions').values({
      uuid,
      order_id: order.id,
      order_item_id: item.id,
      replacement_product_id: replacementId,
      replacement_name: replacementName,
      delta_cents: deltaCents,
      status: 'proposed',
      note: String(input.note ?? '').trim().slice(0, 300),
    } as never).executeTakeFirst()

    return await db.selectFrom('order_substitutions').where('uuid', '=', uuid).selectAll().executeTakeFirst() as Record<string, unknown>
  }, sqliteWriteOptions())

  await publishTrackingChange(order.id)
  await notifyBuyerOrderMilestone({
    orderId: order.id,
    customerId: order.customer_id,
    trackingToken: String(order.tracking_token ?? ''),
    businessName: business.name,
    stage: `sub_${uuid.slice(0, 8)}`,
    headline: replacementName ? `${business.name} proposed a swap` : `${business.name} is out of an item`,
    detail: replacementName
      ? `Replace ${item.product_name ?? 'item'} with ${replacementName}? Confirm on your tracking page.`
      : `${item.product_name ?? 'An item'} is sold out. Confirm removal for an instant credit.`,
  })

  return { ok: true, substitution: shape(row) }
}

export async function respondToSubstitution(
  trackingToken: string,
  buyer: { visitorToken: unknown, userId: number | null },
  substitutionUuid: string,
  accept: boolean,
): Promise<{ ok: true, substitution: OrderSubstitutionRecord, creditIssuedCents: number } | { ok: false, status: 403 | 404 | 409, reason: string }> {
  const order = await db.selectFrom('orders')
    .where('tracking_token', '=', trackingToken)
    .select(['id', 'customer_id', 'currency', 'business_id'])
    .executeTakeFirst() as { id: number, customer_id: number | null, currency: string, business_id: number } | undefined
  if (!order)
    return { ok: false, status: 404, reason: 'Order not found.' }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!order.customer_id || !customerIds.includes(Number(order.customer_id)))
    return { ok: false, status: 403, reason: 'Only the buyer can respond to a substitution.' }

  const result = await db.transaction(async () => {
    const sub = await db.selectFrom('order_substitutions')
      .where('uuid', '=', substitutionUuid)
      .where('order_id', '=', order.id)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined
    if (!sub)
      return { ok: false as const, status: 404 as const, reason: 'Substitution request not found.' }
    if (sub.status !== 'proposed')
      return { ok: false as const, status: 409 as const, reason: 'This substitution has already been answered.' }

    let creditIssuedCents = 0
    const nextStatus = accept
      ? (sub.replacement_product_id ? 'accepted' : 'removed')
      : 'declined'

    if (accept && sub.replacement_product_id) {
      await db.updateTable('order_items').set({
        product_id: Number(sub.replacement_product_id),
        product_name: String(sub.replacement_name),
      } as never).where('id', '=', Number(sub.order_item_id)).execute()

      // If the replacement is cheaper, issue an instant wallet credit for the difference.
      if (Number(sub.delta_cents) < 0)
        creditIssuedCents = Math.abs(Number(sub.delta_cents))
    }
    else if (accept && !sub.replacement_product_id) {
      // Single-item 86 removal: issue instant credit for that item's price.
      creditIssuedCents = Math.abs(Number(sub.delta_cents))
    }

    if (creditIssuedCents > 0) {
      await db.insertInto('store_credits').values({
        uuid: crypto.randomUUID(),
        customer_id: Number(order.customer_id),
        business_id: null,
        amount_cents: creditIssuedCents,
        currency: String(order.currency ?? 'usd'),
        reason: `Order #${order.id} item substitution credit`,
        order_id: order.id,
      } as never).executeTakeFirst()
    }

    await db.updateTable('order_substitutions').set({
      status: nextStatus,
      updated_at: new Date().toISOString(),
    } as never).where('id', '=', Number(sub.id)).execute()

    const updated = await db.selectFrom('order_substitutions').where('id', '=', Number(sub.id)).selectAll().executeTakeFirst() as Record<string, unknown>
    return { ok: true as const, substitution: shape(updated), creditIssuedCents }
  }, sqliteWriteOptions())

  if (result.ok)
    await publishTrackingChange(order.id)

  return result
}
