import { db } from '@stacksjs/database/runtime'

export interface OrderLoyaltyReward {
  cardId: number
  stamps: number
  discountCents: number
}

/** Called in the same transaction that writes the discounted order. */
export async function spendOrderLoyaltyReward(orderId: number, reward: OrderLoyaltyReward): Promise<boolean> {
  const changed = await db.unsafe(`
    UPDATE loyalty_cards
    SET stamps = stamps - ?, lifetime_redemptions = lifetime_redemptions + 1
    WHERE id = ? AND stamps >= ?
    RETURNING id
  `, [reward.stamps, reward.cardId, reward.stamps]).execute()
  if (!changed.length)
    return false

  await db.insertInto('order_loyalty_redemptions').values({
    order_id: orderId,
    loyalty_card_id: reward.cardId,
    stamps_spent: reward.stamps,
    discount_cents: reward.discountCents,
  } as never).execute()
  return true
}

/** Called inside cancellation so the order and its stamp restoration agree. */
export async function restoreOrderLoyaltyReward(orderId: number): Promise<void> {
  const [redemption] = await db.unsafe(`
    UPDATE order_loyalty_redemptions SET restored_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE order_id = ? AND restored_at IS NULL
    RETURNING loyalty_card_id, stamps_spent
  `, [orderId]).execute() as { loyalty_card_id: number, stamps_spent: number }[]
  if (!redemption)
    return

  await db.unsafe(`
    UPDATE loyalty_cards SET stamps = stamps + ?, lifetime_redemptions = lifetime_redemptions - 1
    WHERE id = ?
  `, [redemption.stamps_spent, redemption.loyalty_card_id]).execute()
}

export async function orderLoyaltyDiscount(orderId: number): Promise<number> {
  const row = await db.selectFrom('order_loyalty_redemptions')
    .where('order_id', '=', orderId)
    .select('discount_cents')
    .executeTakeFirst()
  return Number(row?.discount_cents ?? 0)
}
