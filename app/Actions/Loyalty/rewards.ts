import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'

/**
 * Retention and loyalty flywheel built to keep diners coming back without
 * taxing restaurants:
 * - Merchant punch cards (e.g. "8 orders -> $10 off your 9th") funded by the
 *   merchant voluntarily, owned directly with their regulars.
 * - Instant Tipami store credit wallet (used by self-serve partial refunds,
 *   substitutions, loyalty redemptions, and referrals).
 * - Local Co-op Membership Pass ($7.99/mo): waives Tipami's platform service
 *   and priority fees while keeping 100% of menu revenue for restaurants and
 *   100% of delivery fees + tips for couriers.
 * - Dual-sided referrals ("Give $10, Get $10") on a friend's first qualifying order.
 * - Neighborhood multi-stop / CSA add-on bundles (second stop rides with the
 *   same courier at zero extra delivery fee).
 */

export interface LoyaltyCardView {
  businessId: number
  businessSlug: string
  businessName: string
  stamps: number
  targetStamps: number
  rewardCents: number
  minOrderCents: number
  readyToRedeem: boolean
  lifetimeRedemptions: number
}

export interface MembershipPassView {
  active: boolean
  planCode: string
  monthlyCents: number
  currency: string
  waiveServiceFee: boolean
  waivePriorityFee: boolean
  currentPeriodEnd: string | null
}

export async function configureLoyaltyProgram(
  businessSlug: string,
  input: { targetStamps: number, rewardCents: number, minOrderCents?: number },
): Promise<{ ok: true, targetStamps: number, rewardCents: number, minOrderCents: number } | { ok: false, status: 404 | 422, reason: string }> {
  const targetStamps = Math.max(0, Math.min(30, Math.round(Number(input.targetStamps) || 0)))
  const rewardCents = Math.max(0, Math.min(10000, Math.round(Number(input.rewardCents) || 0)))
  const minOrderCents = Math.max(0, Math.min(20000, Math.round(Number(input.minOrderCents ?? 0) || 0)))

  if (targetStamps > 0 && rewardCents < 100)
    return { ok: false, status: 422, reason: 'Loyalty reward must be at least 1.00 when enabled.' }

  const biz = await db.selectFrom('businesses').where('slug', '=', businessSlug).select(['id']).executeTakeFirst() as { id: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  await db.updateTable('businesses').set({
    loyalty_target_stamps: targetStamps,
    loyalty_reward_cents: rewardCents,
    loyalty_min_order_cents: minOrderCents,
    updated_at: new Date().toISOString(),
  } as never).where('id', '=', Number(biz.id)).execute()

  return { ok: true, targetStamps, rewardCents, minOrderCents }
}

export async function recordLoyaltyStamp(
  businessId: number,
  customerId: number,
  orderSubtotalCents: number,
): Promise<{ awarded: boolean, stamps: number, targetStamps: number, readyToRedeem: boolean }> {
  const biz = await db.selectFrom('businesses')
    .where('id', '=', businessId)
    .select(['loyalty_target_stamps', 'loyalty_reward_cents', 'loyalty_min_order_cents'])
    .executeTakeFirst() as { loyalty_target_stamps?: number, loyalty_reward_cents?: number, loyalty_min_order_cents?: number } | undefined

  const target = Number(biz?.loyalty_target_stamps ?? 0)
  const reward = Number(biz?.loyalty_reward_cents ?? 0)
  const minOrder = Number(biz?.loyalty_min_order_cents ?? 0)

  if (target <= 0 || reward <= 0 || orderSubtotalCents < minOrder)
    return { awarded: false, stamps: 0, targetStamps: target, readyToRedeem: false }

  return await db.transaction(async () => {
    const card = await db.selectFrom('loyalty_cards')
      .where('business_id', '=', businessId)
      .where('customer_id', '=', customerId)
      .select(['id', 'stamps'])
      .executeTakeFirst() as { id: number, stamps: number } | undefined

    let nextStamps = 1
    if (card) {
      nextStamps = Number(card.stamps ?? 0) + 1
      await db.updateTable('loyalty_cards')
        .set({ stamps: nextStamps, updated_at: new Date().toISOString() } as never)
        .where('id', '=', Number(card.id))
        .execute()
    }
    else {
      await db.insertInto('loyalty_cards').values({
        uuid: crypto.randomUUID(),
        business_id: businessId,
        customer_id: customerId,
        stamps: 1,
        lifetime_redemptions: 0,
      } as never).executeTakeFirst()
    }

    return {
      awarded: true,
      stamps: nextStamps,
      targetStamps: target,
      readyToRedeem: nextStamps >= target,
    }
  }, sqliteWriteOptions())
}

export async function redeemLoyaltyCard(
  businessSlug: string,
  buyer: { visitorToken: unknown, userId: number | null },
): Promise<{ ok: true, creditCents: number, remainingStamps: number } | { ok: false, status: 403 | 404 | 409, reason: string }> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return { ok: false, status: 403, reason: 'Sign in to redeem your punch card.' }

  const biz = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', businessSlug)
    .select(['businesses.id', 'businesses.name', 'businesses.loyalty_target_stamps', 'businesses.loyalty_reward_cents', 'markets.currency'])
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const target = Number(biz.loyalty_target_stamps ?? 0)
  const reward = Number(biz.loyalty_reward_cents ?? 0)
  if (target <= 0 || reward <= 0)
    return { ok: false, status: 409, reason: 'This business does not have an active punch card.' }

  return await db.transaction(async () => {
    const card = await db.selectFrom('loyalty_cards')
      .where('business_id', '=', Number(biz.id))
      .where('customer_id', 'in', customerIds)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined

    if (!card || Number(card.stamps ?? 0) < target)
      return { ok: false as const, status: 409 as const, reason: `Collect ${target} stamps before redeeming.` }

    const remaining = Number(card.stamps) - target
    await db.updateTable('loyalty_cards').set({
      stamps: remaining,
      lifetime_redemptions: Number(card.lifetime_redemptions ?? 0) + 1,
      updated_at: new Date().toISOString(),
    } as never).where('id', '=', Number(card.id)).execute()

    await db.insertInto('store_credits').values({
      uuid: crypto.randomUUID(),
      customer_id: Number(card.customer_id),
      business_id: Number(biz.id),
      amount_cents: reward,
      currency: String(biz.currency ?? 'usd'),
      reason: `${biz.name} punch card reward`,
    } as never).executeTakeFirst()

    return { ok: true as const, creditCents: reward, remainingStamps: remaining }
  }, sqliteWriteOptions())
}

export async function walletCreditBalance(
  customerIds: number[],
  currency = 'usd',
  businessId?: number | null,
): Promise<number> {
  if (customerIds.length === 0)
    return 0

  const placeholders = customerIds.map(() => '?').join(',')
  const params: unknown[] = [...customerIds, currency.toLowerCase()]
  let scopeSql = 'AND business_id IS NULL'
  if (businessId) {
    scopeSql = 'AND (business_id IS NULL OR business_id = ?)'
    params.push(businessId)
  }

  const [row] = await db.unsafe(`
    SELECT COALESCE(SUM(amount_cents), 0) AS balance
    FROM store_credits
    WHERE customer_id IN (${placeholders})
      AND LOWER(currency) = ?
      ${scopeSql}
      AND (expires_at IS NULL OR expires_at > datetime('now'))
  `, params).execute() as Array<{ balance: number }>

  return Math.max(0, Number(row?.balance ?? 0))
}

export async function applyWalletCredit(
  customerId: number,
  amountCents: number,
  currency: string,
  orderId: number,
  businessId: number | null = null,
): Promise<{ ok: true, appliedCents: number, remainingCents: number } | { ok: false, reason: string }> {
  const requested = Math.max(0, Math.round(amountCents))
  if (requested <= 0)
    return { ok: false, reason: 'Credit amount must be positive.' }

  return await db.transaction(async () => {
    const balance = await walletCreditBalance([customerId], currency, businessId)
    const applied = Math.min(balance, requested)
    if (applied <= 0)
      return { ok: false as const, reason: 'No store credit available.' }

    await db.insertInto('store_credits').values({
      uuid: crypto.randomUUID(),
      customer_id: customerId,
      business_id: businessId,
      amount_cents: -applied,
      currency: currency.toLowerCase(),
      reason: `Applied to Order #${orderId}`,
      order_id: orderId,
    } as never).executeTakeFirst()

    return { ok: true as const, appliedCents: applied, remainingCents: Math.max(0, balance - applied) }
  }, sqliteWriteOptions())
}

export async function activateMembershipPass(
  userId: number,
  currency = 'usd',
): Promise<{ ok: true, pass: MembershipPassView }> {
  const normalizedCurrency = currency.toLowerCase() === 'eur' ? 'eur' : 'usd'
  const monthlyCents = normalizedCurrency === 'eur' ? 699 : 799
  const periodEnd = new Date(Date.now() + 30 * 86_400_000).toISOString()

  await db.transaction(async () => {
    const existing = await db.selectFrom('membership_passes')
      .where('user_id', '=', userId)
      .where('status', '=', 'active')
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    if (existing) {
      await db.updateTable('membership_passes').set({
        current_period_end: periodEnd,
        updated_at: new Date().toISOString(),
      } as never).where('id', '=', Number(existing.id)).execute()
    }
    else {
      await db.insertInto('membership_passes').values({
        uuid: crypto.randomUUID(),
        user_id: userId,
        plan_code: 'local_coop_monthly',
        status: 'active',
        currency: normalizedCurrency,
        monthly_cents: monthlyCents,
        waive_service_fee: 1,
        waive_priority_fee: 1,
        current_period_end: periodEnd,
      } as never).executeTakeFirst()
    }
  }, sqliteWriteOptions())

  return {
    ok: true,
    pass: {
      active: true,
      planCode: 'local_coop_monthly',
      monthlyCents,
      currency: normalizedCurrency,
      waiveServiceFee: true,
      waivePriorityFee: true,
      currentPeriodEnd: periodEnd,
    },
  }
}

export async function cancelMembershipPass(userId: number): Promise<{ ok: true }> {
  await db.updateTable('membership_passes')
    .set({ status: 'cancelled', updated_at: new Date().toISOString() } as never)
    .where('user_id', '=', userId)
    .where('status', '=', 'active')
    .execute()
  return { ok: true }
}

export async function activeMembershipBenefits(
  userId: number | null,
  fees: { serviceFeeCents: number, priorityFeeCents?: number },
): Promise<{ active: boolean, waivedServiceFeeCents: number, waivedPriorityFeeCents: number, totalSavedCents: number }> {
  if (!userId)
    return { active: false, waivedServiceFeeCents: 0, waivedPriorityFeeCents: 0, totalSavedCents: 0 }

  const pass = await db.selectFrom('membership_passes')
    .where('user_id', '=', userId)
    .where('status', '=', 'active')
    .select(['waive_service_fee', 'waive_priority_fee', 'current_period_end'])
    .executeTakeFirst() as { waive_service_fee: number, waive_priority_fee: number, current_period_end: string | null } | undefined

  if (!pass)
    return { active: false, waivedServiceFeeCents: 0, waivedPriorityFeeCents: 0, totalSavedCents: 0 }

  if (pass.current_period_end && Date.parse(pass.current_period_end) < Date.now())
    return { active: false, waivedServiceFeeCents: 0, waivedPriorityFeeCents: 0, totalSavedCents: 0 }

  const waivedService = Number(pass.waive_service_fee) === 1 ? Math.max(0, fees.serviceFeeCents) : 0
  const waivedPriority = Number(pass.waive_priority_fee) === 1 ? Math.max(0, fees.priorityFeeCents ?? 0) : 0

  return {
    active: true,
    waivedServiceFeeCents: waivedService,
    waivedPriorityFeeCents: waivedPriority,
    totalSavedCents: waivedService + waivedPriority,
  }
}

export async function getOrCreateReferralCode(
  buyer: { visitorToken: unknown, userId: number | null },
  currency = 'usd',
): Promise<{ ok: true, code: string, rewardCents: number, currency: string } | { ok: false, status: 403, reason: string }> {
  const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId, 'Local Member')
  if (!customerId)
    return { ok: false, status: 403, reason: 'Sign in or enable cookies to get your referral code.' }

  const existing = await db.selectFrom('order_referrals' as never)
    .where('referrer_customer_id' as never, '=', customerId as never)
    .where('referee_customer_id' as never, 'is', null as never)
    .select(['code', 'reward_cents', 'currency'] as never)
    .executeTakeFirst() as { code: string, reward_cents: number, currency: string } | undefined

  if (existing)
    return { ok: true, code: String(existing.code), rewardCents: Number(existing.reward_cents), currency: String(existing.currency) }

  const code = `TIP-${crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase()}`
  const rewardCents = 1000
  await db.insertInto('order_referrals' as never).values({
    uuid: crypto.randomUUID(),
    referrer_customer_id: customerId,
    referee_customer_id: null,
    code,
    status: 'pending',
    reward_cents: rewardCents,
    currency: currency.toLowerCase(),
  } as never).executeTakeFirst()

  return { ok: true, code, rewardCents, currency: currency.toLowerCase() }
}

export async function redeemReferralCode(
  code: string,
  refereeBuyer: { visitorToken: unknown, userId: number | null },
  orderId: number,
  orderSubtotalCents: number,
): Promise<{ ok: true, rewardCents: number } | { ok: false, status: 403 | 404 | 409 | 422, reason: string }> {
  const cleanCode = String(code ?? '').trim().toUpperCase()
  if (!cleanCode)
    return { ok: false, status: 422, reason: 'Enter a referral code.' }
  if (orderSubtotalCents < 2000)
    return { ok: false, status: 422, reason: 'Referral rewards require a qualifying order of at least 20.00.' }

  const refereeCustomerId = await customerForBuyer(refereeBuyer.visitorToken, refereeBuyer.userId, 'New Diner')
  if (!refereeCustomerId)
    return { ok: false, status: 403, reason: 'Sign in to redeem a referral.' }

  return await db.transaction(async () => {
    const ref = await db.selectFrom('order_referrals' as never)
      .where('code' as never, '=', cleanCode as never)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined
    if (!ref)
      return { ok: false as const, status: 404 as const, reason: 'Referral code not found.' }
    if (ref.status !== 'pending' || ref.referee_customer_id != null)
      return { ok: false as const, status: 409 as const, reason: 'This referral code has already been used.' }
    if (Number(ref.referrer_customer_id) === refereeCustomerId)
      return { ok: false as const, status: 409 as const, reason: 'You cannot redeem your own referral code.' }

    const rewardCents = Number(ref.reward_cents ?? 1000)
    const currency = String(ref.currency ?? 'usd')

    await db.updateTable('order_referrals' as never).set({
      referee_customer_id: refereeCustomerId,
      status: 'rewarded',
      order_id: orderId,
      updated_at: new Date().toISOString(),
    } as never).where('id' as never, '=', Number(ref.id) as never).execute()

    // Dual-sided credit: both friend and referrer get instant Tipami wallet credit
    for (const targetCustomerId of [Number(ref.referrer_customer_id), refereeCustomerId]) {
      await db.insertInto('store_credits').values({
        uuid: crypto.randomUUID(),
        customer_id: targetCustomerId,
        business_id: null,
        amount_cents: rewardCents,
        currency,
        reason: targetCustomerId === refereeCustomerId ? `Welcome referral reward (${cleanCode})` : `Friend referral reward (${cleanCode})`,
        order_id: orderId,
      } as never).executeTakeFirst()
    }

    return { ok: true as const, rewardCents }
  }, sqliteWriteOptions())
}

export async function linkBundleAddOnOrder(
  parentOrderId: number,
  addOnOrderId: number,
  buyer: { visitorToken: unknown, userId: number | null },
): Promise<{ ok: true, waivedDeliveryFeeCents: number } | { ok: false, status: 403 | 404 | 409, reason: string }> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return { ok: false, status: 403, reason: 'Not authorized.' }

  const [rawParent, rawAddOn] = await Promise.all([
    db.selectFrom('orders').where('id', '=', parentOrderId).select(['id', 'customer_id', 'status', 'order_type']).executeTakeFirst(),
    db.selectFrom('orders').where('id', '=', addOnOrderId).select(['id', 'customer_id', 'status', 'delivery_fee', 'total_amount']).executeTakeFirst(),
  ])
  const parent = rawParent as unknown as Record<string, unknown> | undefined
  const addOn = rawAddOn as unknown as Record<string, unknown> | undefined

  if (!parent || !addOn)
    return { ok: false, status: 404, reason: 'Order not found.' }
  if (!customerIds.includes(Number(parent.customer_id)) || !customerIds.includes(Number(addOn.customer_id)))
    return { ok: false, status: 403, reason: 'Both orders must belong to the same buyer.' }
  if (!['PENDING', 'PROCESSING'].includes(String(parent.status)))
    return { ok: false, status: 409, reason: 'The parent delivery has already left the neighborhood.' }

  const waived = Math.max(0, Number(addOn.delivery_fee ?? 0))
  const nextTotal = Math.max(0, Number(addOn.total_amount ?? 0) - waived)

  await db.updateTable('orders').set({
    bundle_parent_order_id: parentOrderId,
    delivery_fee: 0,
    total_amount: nextTotal,
  } as never).where('id', '=', addOnOrderId).execute()

  return { ok: true, waivedDeliveryFeeCents: waived }
}

export async function buyerLoyaltyOverview(
  buyer: { visitorToken: unknown, userId: number | null },
  currency = 'usd',
): Promise<{
  walletBalanceCents: number
  currency: string
  cards: LoyaltyCardView[]
  membership: MembershipPassView | null
  referralCode: string | null
}> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  const walletBalanceCents = await walletCreditBalance(customerIds, currency)

  const cards: LoyaltyCardView[] = []
  if (customerIds.length > 0) {
    const rows = await db.unsafe(`
      SELECT
        lc.business_id, lc.stamps, lc.lifetime_redemptions,
        b.slug, b.name, b.loyalty_target_stamps, b.loyalty_reward_cents, b.loyalty_min_order_cents
      FROM loyalty_cards lc
      JOIN businesses b ON b.id = lc.business_id
      WHERE lc.customer_id IN (${customerIds.map(() => '?').join(',')})
        AND b.loyalty_target_stamps > 0
        AND b.deleted_at IS NULL
      ORDER BY lc.updated_at DESC
    `, customerIds).execute() as Array<Record<string, unknown>>

    for (const r of rows) {
      const target = Number(r.loyalty_target_stamps ?? 0)
      const stamps = Number(r.stamps ?? 0)
      cards.push({
        businessId: Number(r.business_id),
        businessSlug: String(r.slug),
        businessName: String(r.name),
        stamps,
        targetStamps: target,
        rewardCents: Number(r.loyalty_reward_cents ?? 0),
        minOrderCents: Number(r.loyalty_min_order_cents ?? 0),
        readyToRedeem: target > 0 && stamps >= target,
        lifetimeRedemptions: Number(r.lifetime_redemptions ?? 0),
      })
    }
  }

  let membership: MembershipPassView | null = null
  if (buyer.userId) {
    const pass = await db.selectFrom('membership_passes')
      .where('user_id', '=', buyer.userId)
      .where('status', '=', 'active')
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined
    if (pass) {
      membership = {
        active: true,
        planCode: String(pass.plan_code ?? 'local_coop_monthly'),
        monthlyCents: Number(pass.monthly_cents ?? 799),
        currency: String(pass.currency ?? 'usd'),
        waiveServiceFee: Number(pass.waive_service_fee) === 1,
        waivePriorityFee: Number(pass.waive_priority_fee) === 1,
        currentPeriodEnd: pass.current_period_end ? String(pass.current_period_end) : null,
      }
    }
  }

  const refRes = customerIds.length > 0 ? await getOrCreateReferralCode(buyer, currency) : null

  return {
    walletBalanceCents,
    currency: currency.toLowerCase(),
    cards,
    membership,
    referralCode: refRes && refRes.ok ? refRes.code : null,
  }
}
