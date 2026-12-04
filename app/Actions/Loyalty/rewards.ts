import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { evaluateMembershipPass } from '@stacksjs/commerce/loyalty'
import { evaluateConfigurablePunchCard, getMarketplaceConfig, parseBusinessFeatures } from '../Config/marketplace'
import { t } from '../Locale/translate'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'
import { walletCreditBalance } from './wallet-credit'

export { walletCreditBalance } from './wallet-credit'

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
  rewardPercent: number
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
  input: { targetStamps: number, rewardCents: number, rewardPercent?: number, minOrderCents?: number },
): Promise<{ ok: true, targetStamps: number, rewardCents: number, rewardPercent: number, minOrderCents: number } | { ok: false, status: 403 | 404 | 422, reason: string }> {
  const config = await getMarketplaceConfig()
  if (!config.features.loyalty)
    return { ok: false, status: 403, reason: 'Loyalty stamp cards are currently disabled in marketplace settings.' }

  const maxStamps = Math.max(1, config.loyalty.maxTargetStamps)
  const targetStamps = Math.max(0, Math.min(maxStamps, Math.round(Number(input.targetStamps) || 0)))
  const rewardCents = Math.max(0, Math.min(10000, Math.round(Number(input.rewardCents) || 0)))
  const rewardPercent = Math.max(0, Math.min(100, Math.round(Number(input.rewardPercent ?? 0) || 0)))
  const minOrderCents = Math.max(0, Math.min(20000, Math.round(Number(input.minOrderCents ?? 0) || 0)))

  if (targetStamps > 0 && rewardCents < 100 && rewardPercent < 5)
    return { ok: false, status: 422, reason: 'Set either a fixed reward (at least 1.00) or a percentage discount (at least 5%).' }

  const biz = await db.selectFrom('businesses').where('slug', '=', businessSlug).select(['id']).executeTakeFirst() as { id: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  await db.updateTable('businesses').set({
    loyalty_target_stamps: targetStamps,
    loyalty_reward_cents: rewardCents,
    loyalty_reward_percent: rewardPercent,
    loyalty_min_order_cents: minOrderCents,
    updated_at: new Date().toISOString(),
  } as never).where('id', '=', Number(biz.id)).execute()

  return { ok: true, targetStamps, rewardCents, rewardPercent, minOrderCents }
}

export async function recordLoyaltyStamp(
  businessId: number,
  customerId: number,
  orderSubtotalCents: number,
): Promise<{ awarded: boolean, stamps: number, targetStamps: number, readyToRedeem: boolean }> {
  const config = await getMarketplaceConfig()
  if (!config.features.loyalty)
    return { awarded: false, stamps: 0, targetStamps: 0, readyToRedeem: false }

  const biz = await db.selectFrom('businesses')
    .where('id', '=', businessId)
    .select(['loyalty_target_stamps', 'loyalty_reward_cents', 'loyalty_reward_percent', 'loyalty_min_order_cents', 'features_json'] as never)
    .executeTakeFirst() as { loyalty_target_stamps?: number, loyalty_reward_cents?: number, loyalty_reward_percent?: number, loyalty_min_order_cents?: number, features_json?: string } | undefined

  if (!parseBusinessFeatures(biz?.features_json).loyaltyEnabled)
    return { awarded: false, stamps: 0, targetStamps: 0, readyToRedeem: false }

  const target = Number(biz?.loyalty_target_stamps ?? 0)
  const reward = Number(biz?.loyalty_reward_cents ?? 0)
  const rewardPercent = Number(biz?.loyalty_reward_percent ?? 0)
  const minOrder = Number(biz?.loyalty_min_order_cents ?? 0)

  if (target <= 0 || (reward <= 0 && rewardPercent <= 0) || orderSubtotalCents < minOrder)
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
): Promise<{ ok: true, creditCents: number, rewardPercent: number, remainingStamps: number } | { ok: false, status: 403 | 404 | 409, reason: string }> {
  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (customerIds.length === 0)
    return { ok: false, status: 403, reason: 'Sign in to redeem your punch card.' }

  const biz = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', businessSlug)
    .select(['businesses.id', 'businesses.name', 'businesses.loyalty_target_stamps', 'businesses.loyalty_reward_cents', 'businesses.loyalty_reward_percent', 'markets.currency'] as never)
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const target = Number(biz.loyalty_target_stamps ?? 0)
  const rewardCents = Number(biz.loyalty_reward_cents ?? 0)
  const rewardPercent = Number(biz.loyalty_reward_percent ?? 0)
  if (target <= 0 || (rewardCents <= 0 && rewardPercent <= 0))
    return { ok: false, status: 409, reason: 'This business does not have an active punch card.' }

  const config = await getMarketplaceConfig()
  const basisCents = Math.max(500, config.loyalty.percentageCreditBasisCents)
  const creditEval = evaluateConfigurablePunchCard({
    currentStamps: target,
    targetStamps: target,
    rewardCents,
    rewardPercent,
  }, basisCents, config)
  const creditAmount = rewardCents > 0 ? rewardCents : Math.max(500, creditEval.discountCents)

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
      amount_cents: creditAmount,
      currency: String(biz.currency ?? 'usd'),
      reason: rewardPercent > 0
        ? `${biz.name} stamp card reward (${rewardPercent}% off)`
        : `${biz.name} punch card reward`,
    } as never).executeTakeFirst()

    return { ok: true as const, creditCents: creditAmount, rewardPercent, remainingStamps: remaining }
  }, sqliteWriteOptions())
}

export async function previewCheckoutLoyaltyDiscount(
  businessSlug: string,
  buyer: { visitorToken: unknown, userId: number | null },
  orderSubtotalCents: number,
): Promise<{
  eligible: boolean
  stamps: number
  targetStamps: number
  discountCents: number
  rewardPercent: number
  expired: boolean
}> {
  const config = await getMarketplaceConfig()
  if (!config.features.loyalty)
    return { eligible: false, stamps: 0, targetStamps: 0, discountCents: 0, rewardPercent: 0, expired: false }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!customerIds.length)
    return { eligible: false, stamps: 0, targetStamps: 0, discountCents: 0, rewardPercent: 0, expired: false }

  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .where('deleted_at', 'is', null)
    .select(['id', 'loyalty_target_stamps', 'loyalty_reward_cents', 'loyalty_reward_percent', 'loyalty_min_order_cents', 'features_json'] as never)
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz || !parseBusinessFeatures(biz.features_json).loyaltyEnabled)
    return { eligible: false, stamps: 0, targetStamps: 0, discountCents: 0, rewardPercent: 0, expired: false }

  const target = Number(biz.loyalty_target_stamps ?? 0)
  if (target <= 0)
    return { eligible: false, stamps: 0, targetStamps: 0, discountCents: 0, rewardPercent: 0, expired: false }

  const card = await db.selectFrom('loyalty_cards')
    .where('business_id', '=', Number(biz.id))
    .where('customer_id', 'in', customerIds)
    .select(['stamps', 'updated_at'] as never)
    .executeTakeFirst() as { stamps?: number, updated_at?: string } | undefined

  const evaluated = evaluateConfigurablePunchCard({
    currentStamps: Number(card?.stamps ?? 0),
    targetStamps: target,
    rewardCents: Number(biz.loyalty_reward_cents ?? 0),
    rewardPercent: Number(biz.loyalty_reward_percent ?? 0),
    minimumOrderCents: Number(biz.loyalty_min_order_cents ?? 0),
    lastStampAt: card?.updated_at ?? null,
  }, orderSubtotalCents, config)

  return {
    eligible: evaluated.canRedeem,
    stamps: evaluated.currentStamps,
    targetStamps: evaluated.targetStamps,
    discountCents: evaluated.discountCents,
    rewardPercent: evaluated.rewardPercent,
    expired: evaluated.expired,
  }
}

/**
 * Consume a buyer's completed stamp card directly on a checkout subtotal
 * (applying the exact percentage or fixed reward instead of a generic voucher).
 */
export async function applyCheckoutLoyaltyDiscount(
  businessSlug: string,
  buyer: { visitorToken: unknown, userId: number | null },
  orderSubtotalCents: number,
): Promise<{ ok: true, discountCents: number, rewardPercent: number, remainingStamps: number } | { ok: false, status: 403 | 404 | 409, reason: string }> {
  const preview = await previewCheckoutLoyaltyDiscount(businessSlug, buyer, orderSubtotalCents)
  if (!preview.eligible || preview.discountCents <= 0)
    return { ok: false, status: 409, reason: `Collect ${preview.targetStamps || 5} stamps to apply this reward at checkout.` }

  const customerIds = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  if (!customerIds.length)
    return { ok: false, status: 403, reason: 'Sign in to apply your stamp card.' }

  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .select(['id', 'loyalty_target_stamps'] as never)
    .executeTakeFirst() as { id: number, loyalty_target_stamps: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  return await db.transaction(async () => {
    const card = await db.selectFrom('loyalty_cards')
      .where('business_id', '=', Number(biz.id))
      .where('customer_id', 'in', customerIds)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined

    const target = Number(biz.loyalty_target_stamps ?? 0)
    if (!card || Number(card.stamps ?? 0) < target)
      return { ok: false as const, status: 409 as const, reason: `Collect ${target} stamps before redeeming.` }

    const remaining = Number(card.stamps) - target
    await db.updateTable('loyalty_cards').set({
      stamps: remaining,
      lifetime_redemptions: Number(card.lifetime_redemptions ?? 0) + 1,
      updated_at: new Date().toISOString(),
    } as never).where('id', '=', Number(card.id)).execute()

    return {
      ok: true as const,
      discountCents: preview.discountCents,
      rewardPercent: preview.rewardPercent,
      remainingStamps: remaining,
    }
  }, sqliteWriteOptions())
}

export async function activateMembershipPass(
  userId: number,
  currency = 'usd',
): Promise<{ ok: true, pass: MembershipPassView }> {
  const config = await getMarketplaceConfig()
  const normalizedCurrency = currency.toLowerCase() === 'eur' ? 'eur' : 'usd'
  const monthlyCents = Number(config.membershipPass.monthlyCents[normalizedCurrency] ?? (normalizedCurrency === 'eur' ? 699 : 799))
  const planCode = config.membershipPass.planCode || 'local_coop_monthly'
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
        plan_code: planCode,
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
      planCode,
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

  const adjustment = evaluateMembershipPass({
    subtotalCents: Math.max(0, fees.serviceFeeCents) * 100,
    platformFeePercent: 1,
    priorityFeeCents: fees.priorityFeeCents ?? 0,
    pass: {
      active: true,
      waiveServiceFee: Number(pass.waive_service_fee) === 1,
      waivePriorityFee: Number(pass.waive_priority_fee) === 1,
    },
  })

  return {
    active: true,
    waivedServiceFeeCents: adjustment.serviceFeeWaivedCents,
    waivedPriorityFeeCents: adjustment.priorityFeeWaivedCents,
    totalSavedCents: adjustment.totalSavingsCents,
  }
}

const referralCurrencies = ['usd', 'eur'] as const
type ReferralCurrency = typeof referralCurrencies[number]
const referralRewardCents = 1000
const minimumReferralSubtotal = 2000

function referralCurrency(value: string): value is ReferralCurrency {
  return value === 'usd' || value === 'eur'
}

function openReferralCodes(customerIds: number[]) {
  return db.selectFrom('order_referrals')
    .where('referrer_customer_id', 'in', customerIds)
    .where('status', '=', 'pending')
    .where('referee_customer_id', 'is', null)
    .orderBy('id', 'asc')
    .select(['code', 'reward_cents', 'currency'])
}

function firstReferralOrder(customerIds: number[]) {
  return db.selectFrom('orders')
    .leftJoin('businesses', 'businesses.id', '=', 'orders.business_id')
    .where('orders.customer_id', 'in', customerIds)
    .where('orders.status', '=', 'DELIVERED')
    .where('orders.subtotal_cents', '>=', minimumReferralSubtotal)
    .orderBy('orders.id', 'asc')
    .select(['orders.id', 'orders.currency', 'businesses.name as businessName'])
    .executeTakeFirst()
}

function priorReferralReward(customerIds: number[]) {
  return db.selectFrom('order_referrals').where('referee_customer_id', 'in', customerIds)
    .where('status', '=', 'rewarded').select('id').executeTakeFirst()
}

export async function referralOverview(buyer: { visitorToken: unknown, userId: number | null }) {
  const ids = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
  const [codes, order, rewarded] = ids.length
    ? await Promise.all([openReferralCodes(ids).execute(), firstReferralOrder(ids), priorReferralReward(ids)])
    : [[], undefined, undefined] as const
  const currency = String(order?.currency ?? '').toLowerCase()
  return {
    rewarded: Boolean(rewarded),
    minimumSubtotalCents: minimumReferralSubtotal,
    offers: await Promise.all(referralCurrencies.map(async currency => {
      const pending = codes.find(row => row.currency.toLowerCase() === currency)
      return {
        currency,
        code: pending?.code ?? null,
        rewardCents: pending?.reward_cents ?? referralRewardCents,
        walletBalanceCents: await walletCreditBalance(ids, currency),
      }
    })),
    eligibleOrder: order && currency && referralCurrency(currency) && !rewarded
      ? { id: Number(order.id), currency, businessName: String(order.businessName ?? '') }
      : null,
  }
}

export async function getOrCreateReferralCode(
  buyer: { visitorToken: unknown, userId: number | null },
  currency = 'usd',
): Promise<{ ok: true, code: string, rewardCents: number, currency: string } | { ok: false, status: 403 | 422, reason: string }> {
  const chosen = currency.toLowerCase()
  if (!referralCurrency(chosen))
    return { ok: false, status: 422, reason: t('referrals.wrong_currency') }
  const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId, 'Local Member')
  if (!customerId)
    return { ok: false, status: 403, reason: t('referrals.session_required') }

  return await db.transaction(async () => {
    const ids = await customerIdsForBuyer(buyer.visitorToken, buyer.userId)
    if (!ids.includes(customerId))
      return { ok: false, status: 403, reason: t('referrals.session_required') }
    const pending = (await openReferralCodes(ids).execute()).find(row => row.currency.toLowerCase() === chosen)
    if (pending)
      return { ok: true, code: pending.code, rewardCents: pending.reward_cents, currency: chosen }

    const code = `TIP-${crypto.randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`
    await db.insertInto('order_referrals').values({
      uuid: crypto.randomUUID(),
      referrer_customer_id: customerId,
      referee_customer_id: null,
      code,
      status: 'pending',
      reward_cents: referralRewardCents,
      currency: chosen,
    }).execute()
    return { ok: true, code, rewardCents: referralRewardCents, currency: chosen }
  }, sqliteWriteOptions())
}

export async function redeemReferralCode(
  code: string,
  refereeBuyer: { visitorToken: unknown, userId: number | null },
  orderId: number,
): Promise<{ ok: true, rewardCents: number } | { ok: false, status: 403 | 404 | 409 | 422, reason: string }> {
  const cleanCode = String(code ?? '').trim().toUpperCase()
  if (!cleanCode)
    return { ok: false, status: 422, reason: t('referrals.code_required') }
  if (!Number.isSafeInteger(orderId) || orderId < 1)
    return { ok: false, status: 422, reason: t('referrals.choose_order') }

  return await db.transaction(async () => {
    const buyerIds = await customerIdsForBuyer(refereeBuyer.visitorToken, refereeBuyer.userId)
    if (!buyerIds.length)
      return { ok: false as const, status: 403 as const, reason: t('referrals.choose_order') }

    const order = await db.selectFrom('orders')
      .where('id', '=', orderId)
      .where('customer_id', 'in', buyerIds)
      .select(['customer_id', 'status', 'subtotal_cents', 'currency'])
      .executeTakeFirst()
    if (order?.customer_id == null)
      return { ok: false as const, status: 404 as const, reason: t('referrals.order_missing') }
    const subtotal = Number(order.subtotal_cents)
    if (order.status !== 'DELIVERED' || !Number.isSafeInteger(subtotal) || subtotal < minimumReferralSubtotal)
      return { ok: false as const, status: 422 as const, reason: t('referrals.order_not_eligible') }

    const ref = await db.selectFrom('order_referrals').where('code', '=', cleanCode).selectAll().executeTakeFirst()
    if (!ref)
      return { ok: false as const, status: 404 as const, reason: t('referrals.code_missing') }
    if (ref.status !== 'pending' || ref.referee_customer_id != null)
      return { ok: false as const, status: 409 as const, reason: t('referrals.code_used') }
    if (buyerIds.includes(ref.referrer_customer_id))
      return { ok: false as const, status: 409 as const, reason: t('referrals.own_code') }

    const currency = ref.currency.toLowerCase()
    if (order.currency?.toLowerCase() !== currency)
      return { ok: false as const, status: 422 as const, reason: t('referrals.wrong_currency') }

    const firstOrder = await firstReferralOrder(buyerIds)
    if (firstOrder?.id !== orderId || await priorReferralReward(buyerIds))
      return { ok: false as const, status: 409 as const, reason: t('referrals.first_order') }

    await db.updateTable('order_referrals').set({
      referee_customer_id: order.customer_id,
      status: 'rewarded',
      order_id: orderId,
      updated_at: new Date().toISOString(),
    }).where('id', '=', ref.id).execute()

    for (const targetCustomerId of [ref.referrer_customer_id, order.customer_id]) {
      await db.insertInto('store_credits').values({
        uuid: crypto.randomUUID(),
        customer_id: targetCustomerId,
        business_id: null,
        amount_cents: ref.reward_cents,
        currency,
        reason: targetCustomerId === order.customer_id ? `Welcome referral reward (${cleanCode})` : `Friend referral reward (${cleanCode})`,
        order_id: orderId,
      }).executeTakeFirst()
    }

    return { ok: true as const, rewardCents: ref.reward_cents }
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
        b.slug, b.name, b.loyalty_target_stamps, b.loyalty_reward_cents, b.loyalty_reward_percent, b.loyalty_min_order_cents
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
        rewardPercent: Number(r.loyalty_reward_percent ?? 0),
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

  const pendingReferral = customerIds.length
    ? (await openReferralCodes(customerIds).execute()).find(row => row.currency.toLowerCase() === currency.toLowerCase())
    : undefined

  return {
    walletBalanceCents,
    currency: currency.toLowerCase(),
    cards,
    membership,
    referralCode: pendingReferral?.code ?? null,
  }
}
