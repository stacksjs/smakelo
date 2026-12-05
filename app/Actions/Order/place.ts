import type { DeliveryAddress } from '../Customer/address-registry'
import type { PricedLine } from './pricing'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { deliveryAddressLine, distanceToDestination, resolveDeliveryAddress } from '../Customer/delivery-destination'
import { tableTabForCode } from '../Dine/tables'
import { t } from '../Locale/translate'
import { marketTimezone } from '../Business/business-hours'
import { localTime, openStatus } from '../Business/hours'
import { getMarketplaceConfig } from '../Config/marketplace'
import { evaluateLineOffer, parseMerchantItemOffers } from '../../../resources/lib/order-offers'
import type { OrderLoyaltyReward } from '../Loyalty/order-redemptions'
import { spendOrderLoyaltyReward } from '../Loyalty/order-redemptions'
import { previewCheckoutLoyaltyDiscount } from '../Loyalty/rewards'
import { captureOrderWalletCredit, reserveOrderWalletCredit, walletCreditBalance } from '../Loyalty/wallet-credit'
import { ledgerDescription } from '../Money/entry-description'
import { destinationIsReady } from '../Payment/merchant-connect'
import { orderConnectDestination, saveOrderConnectPayment } from '../Payment/order-connect'
import { queueWalletTransfer } from '../Payment/wallet-transfer'
import { MIN_STRIPE_CHARGE_CENTS, sandboxKeys } from '../Payment/sandbox'
import { customerForBuyer, customerIdsForBuyer, isVisitorToken } from '../Visitor/identity'
import { orderLedgerShares } from './ledger-shares'
import { menuAvailability } from './menu-availability'
import { isOrderTimeAvailable, orderSchedule, preparationMinutes } from './order-times'
import { normalizePlacementKey, placementAttempt, placementFingerprint, savePlacementAttempt } from './placement-attempt'
import type { Promo } from './promo'
import { firstEstimateMinutes } from './arrival-window'
import { readPins, storedPins } from './pins'
import { groupOrderLines, markGroupOrdered } from './group'
import { redeemPromo, resolvePromo } from './promo'
import { lineTotalCents, platformFeePercent, priceOrder, promoDiscount } from './pricing'
import { newTrackingCode } from './tracking-stream'
import { enqueueWalletCheckoutExpiry, walletCheckoutSeconds } from './wallet-checkout'

/**
 * Placing an order.
 *
 * The prices are read from the database rather than taken from the request.
 * That is the whole security model of a checkout: a client that can name a
 * price can name zero, and no amount of validation elsewhere recovers from
 * trusting it. The request says what was chosen; the server says what it costs.
 *
 * Writes the order, its lines, the modifiers as chosen, and the ledger rows
 * that record who is owed what. The ledger is written in the same call because
 * an order whose money is not attributed is an order nobody can pay out.
 */

export interface OrderRequestLine {
  productId: number
  quantity: number
  /** Modifier ids, which are looked up and priced here. */
  modifierIds?: number[]
  notes?: string
}

export interface PlaceOrderInput {
  businessSlug: string
  lines: OrderRequestLine[]
  fulfilment: 'delivery' | 'pickup' | 'dine_in'
  customerName?: string
  customerEmail?: string
  deliveryAddressId?: number
  deliveryAddressToken?: string
  tipCents?: number
  visitorToken?: unknown
  placementKey?: string
  expectedTotalCents?: number
  /** Provided by the API after verifying the buyer's bearer token. */
  userId?: number | null
  scheduledFor?: string | null
  tableCode?: string
  tabId?: number | null
  notes?: string
  /** 'door' or 'hand'. Read for delivery only. */
  dropoffOption?: 'door' | 'hand'
  /** For the courier: the gate code, which door. */
  deliveryInstructions?: string
  contactPhone?: string
  deliverySpeed?: 'standard' | 'priority'
  autonomousDelivery?: boolean
  giftMessage?: string
  /** Who a delivered gift is for. */
  giftRecipient?: string
  /** A tip for the kitchen, in cents. */
  storeTipCents?: number
  /** The restaurant's promo code, as typed. */
  promoCode?: string
  useLoyaltyReward?: boolean
  /** Where to leave it, where the entrance is and where to park, as the buyer pinned them. Untrusted until checked against the address. */
  pins?: unknown
  /** How the buyer means to pay: by card, or with the phone's wallet. */
  paymentPreference?: 'card' | 'wallet'
  /** The amount of Tipami credit the buyer selected, in the order currency's minor units. */
  walletCreditCents?: number
  /**
   * The group order being checked out. When it is given, the order's lines are
   * the group's own rows and `lines` is not read: see `groupOrderLines`.
   */
  groupCode?: string
}

type CheckoutPricing = ReturnType<typeof priceOrder> & { walletCreditAppliedCents?: number, cashDueCents?: number, loyaltyRewardAppliedCents?: number, autonomousDelivery?: boolean }

export type CheckoutQuotePricing = CheckoutPricing & { walletCreditAvailableCents?: number, walletCreditUsableCents?: number, loyaltyRewardAvailableCents?: number }

export interface PlacedOrder {
  ok: true
  orderId: number
  trackingToken: string
  fulfilment: PlaceOrderInput['fulfilment']
  replayed?: true
  scheduledFor: string | null
  timeZone: string | null
  currency: string
  walletPaymentExpiresAt?: string
  pricing: CheckoutPricing
}

export interface RejectedOrder {
  ok: false
  reason: string
  code?: 'address_unconfirmed' | 'address_outside_delivery' | 'market_orders_paused' | 'order_closed' | 'order_time_unavailable' | 'order_attempt_conflict' | 'order_total_changed' | 'menu_item_time_unavailable' | 'promo_invalid' | 'loyalty_reward_unavailable' | 'group_unavailable' | 'destination_payment_unavailable' | 'wallet_credit_amount' | 'wallet_checkout_unavailable' | 'wallet_card_minimum'
}

interface PreparedOrder {
  ok: true
  business: Record<string, unknown>
  marketId: number | null
  lines: PricedLine[]
  pricing: ReturnType<typeof priceOrder>
  currency: string
  tableId: number | null
  deliveryAddress: DeliveryAddress | null
  scheduledFor: string | null
  timeZone: string | null
  promo: Promo | null
  loyaltyReward: OrderLoyaltyReward | null
  /** The lines as asked for, which for a group order are the group's and not the request's. */
  requested: OrderRequestLine[]
  /** The group this order checks out, or null for an order of one. */
  groupId: number | null
}

export async function previewOrder(input: PlaceOrderInput, now?: Date): Promise<{
  ok: true
  pricing: CheckoutQuotePricing
} | RejectedOrder> {
  const credit = input.walletCreditCents ?? 0
  if (!Number.isSafeInteger(credit) || credit < 0)
    return { ok: false, reason: t('checkout.wallet_credit_amount'), code: 'wallet_credit_amount' }
  if (credit && input.fulfilment === 'dine_in')
    return { ok: false, reason: t('checkout.wallet_checkout_unavailable'), code: 'wallet_checkout_unavailable' }

  const cardCheckout = cardCheckoutFor(input)
  const prepared = await prepareOrder(input, cardCheckout && credit === 0, now, true)

  if (!prepared.ok)
    return prepared
  const pricing: CheckoutQuotePricing = {
    ...prepared.pricing,
    ...(prepared.loyaltyReward ? { loyaltyRewardAvailableCents: prepared.loyaltyReward.discountCents } : {}),
    ...(input.useLoyaltyReward && prepared.loyaltyReward ? { loyaltyRewardAppliedCents: prepared.loyaltyReward.discountCents } : {}),
  }
  if (input.fulfilment === 'dine_in')
    return { ok: true, pricing }

  const customers = await customerIdsForBuyer(input.visitorToken, input.userId)
  const available = await walletCreditBalance(customers, prepared.currency, Number(prepared.business.id))
  if (credit > available || credit > prepared.pricing.totalCents)
    return { ok: false, reason: t('checkout.wallet_credit_amount'), code: 'wallet_credit_amount' }

  const totalCents = prepared.pricing.totalCents
  const walletUsable = available > 0 && cardCheckout
  if (credit > 0 && !walletUsable)
    return { ok: false, reason: t('checkout.wallet_checkout_unavailable'), code: 'wallet_checkout_unavailable' }

  const usableCents = walletUsable
    ? available >= totalCents ? totalCents : Math.min(available, Math.max(0, totalCents - MIN_STRIPE_CHARGE_CENTS))
    : 0
  const cashDueCents = totalCents - credit
  if (credit > 0 && cashDueCents > 0 && cashDueCents < MIN_STRIPE_CHARGE_CENTS)
    return { ok: false, reason: t('checkout.wallet_card_minimum'), code: 'wallet_card_minimum' }

  return {
    ok: true,
    pricing: {
      ...pricing,
      ...(available > 0 ? { walletCreditAvailableCents: available, walletCreditUsableCents: usableCents } : {}),
      ...(credit > 0 ? { walletCreditAppliedCents: credit, cashDueCents } : {}),
    },
  }
}

export async function placeOrder(input: PlaceOrderInput, now?: Date, checkDestination = destinationIsReady): Promise<PlacedOrder | RejectedOrder> {
  return await writeOrder(input, cardCheckoutFor(input), now, checkDestination)
}

function cardCheckoutFor(input: PlaceOrderInput): boolean {
  return input.fulfilment !== 'dine_in' && !('reason' in sandboxKeys())
}

class WalletReservationLost extends Error {}
class LoyaltyRewardLost extends Error {}

function loyaltyRewardUnavailable(): RejectedOrder {
  return { ok: false, reason: t('tipami_features.checkout_loyalty_unavailable'), code: 'loyalty_reward_unavailable' }
}

/** The demo seeder uses checkout pricing and accounting without opening Stripe checkout. */
export async function placeDemoOrder(input: PlaceOrderInput, now: Date): Promise<PlacedOrder | RejectedOrder> {
  return await writeOrder(input, false, now)
}

async function writeOrder(input: PlaceOrderInput, cardCheckout: boolean, now?: Date, checkDestination = destinationIsReady): Promise<PlacedOrder | RejectedOrder> {
  const credit = input.walletCreditCents ?? 0
  if (!Number.isSafeInteger(credit) || credit < 0)
    return { ok: false, reason: t('checkout.wallet_credit_amount'), code: 'wallet_credit_amount' }

  const key = normalizePlacementKey(input.placementKey)
  if ((input.placementKey !== undefined || credit > 0 || input.useLoyaltyReward) && !key)
    return { ok: false, reason: t('checkout.invalid_attempt') }
  if ((credit > 0 || input.useLoyaltyReward) && (!Number.isSafeInteger(input.expectedTotalCents) || Number(input.expectedTotalCents) < 0))
    return { ok: false, reason: t('checkout.total_changed'), code: 'order_total_changed' }
  if (key && !input.userId && !isVisitorToken(input.visitorToken))
    return { ok: false, reason: t('checkout.buyer_session_required') }
  const fingerprint = key ? placementFingerprint(input) : null

  const destination = cardCheckout ? await orderConnectDestination(input.businessSlug) : undefined
  if (destination && key && fingerprint) {
    const attempt = await placementAttempt(key, input, fingerprint)
    if (attempt === 'conflict')
      return { ok: false, reason: t('checkout.attempt_conflict'), code: 'order_attempt_conflict' }
    if (attempt)
      return attempt
  }

  // Stripe is checked outside the write transaction. The association is checked
  // again inside it to keep an order from using a destination that changed.
  const destinationReady = destination
    ? await checkDestination(destination.businessId, destination.id, destination.stripeAccountId).catch(() => false)
    : false

  return await db.transaction(async (): Promise<PlacedOrder | RejectedOrder> => {
    if (key && fingerprint) {
      const attempt = await placementAttempt(key, input, fingerprint)
      if (attempt === 'conflict')
        return { ok: false, reason: t('checkout.attempt_conflict'), code: 'order_attempt_conflict' }
      if (attempt)
        return attempt
    }
    if (credit && !cardCheckout)
      return { ok: false, reason: t('checkout.wallet_checkout_unavailable'), code: 'wallet_checkout_unavailable' }

    const prepared = await prepareOrder(input, cardCheckout && credit === 0, now)

    if (!prepared.ok)
      return prepared

    const { business, marketId, lines, pricing, currency, tableId, deliveryAddress, scheduledFor, timeZone, promo, loyaltyReward, requested, groupId } = prepared
    const redemption = input.useLoyaltyReward ? loyaltyReward : null

    if (input.expectedTotalCents !== undefined && input.expectedTotalCents !== pricing.totalCents)
      return { ok: false, reason: t('checkout.total_changed'), code: 'order_total_changed' }

    const requiresPayment = cardCheckout && pricing.totalCents > 0
    const paymentDestination = requiresPayment ? await orderConnectDestination(input.businessSlug) : undefined
    if (requiresPayment && (destination || paymentDestination)
      && (!destinationReady || !destination || !paymentDestination || paymentDestination.id !== destination.id
        || paymentDestination.stripeAccountId !== destination.stripeAccountId
        || paymentDestination.country !== destination.country
        || paymentDestination.businessId !== Number(business.id)))
      return { ok: false, reason: t('checkout.destination_payment_unavailable'), code: 'destination_payment_unavailable' }

    const cashDueCents = pricing.totalCents - credit
    if (credit > 0) {
      const buyers = await customerIdsForBuyer(input.visitorToken, input.userId)
      if (cashDueCents < 0 || credit > await walletCreditBalance(buyers, currency, Number(business.id)))
        return { ok: false, reason: t('checkout.wallet_credit_amount'), code: 'wallet_credit_amount' }
      if (cashDueCents > 0 && cashDueCents < MIN_STRIPE_CHARGE_CENTS)
        return { ok: false, reason: t('checkout.wallet_card_minimum'), code: 'wallet_card_minimum' }
    }

    const walletExpiresAt = credit > 0 && cashDueCents > 0 ? Date.now() + walletCheckoutSeconds * 1000 : null
    const customerId = await customerForBuyer(input.visitorToken, input.userId, input.customerName)
    if ((key || requiresPayment) && customerId === null)
      return { ok: false, reason: t('checkout.buyer_session_required') }

    // The last use of a code can be taken between the quote and the order.
    if (promo && !await redeemPromo(promo.couponId))
      return { ok: false, reason: t('checkout.promo_used_up'), code: 'promo_invalid' }

    const trackingToken = newTrackingCode()
    const uuid = crypto.randomUUID()
    const delivered = input.fulfilment === 'delivery'
    const pins = readPins(input.pins, deliveryAddress)

    await db.insertInto('orders').values({
      uuid,
      business_id: Number(business.id),
      market_id: marketId,
      status: 'PENDING',
      order_type: input.fulfilment.toUpperCase(),
      merchant_delivery: delivered ? Number(pricing.merchantDelivery) : null,
      subtotal_cents: pricing.subtotalCents,
      tax_amount: pricing.taxCents,
      delivery_fee: pricing.deliveryFeeCents,
      service_fee_cents: pricing.serviceFeeCents,
      tip_amount: pricing.tipCents,
      total_amount: pricing.totalCents,
      discount_amount: pricing.discountCents,
      coupon_id: promo?.couponId ?? null,
      applied_coupon_id: promo ? String(promo.couponId) : null,
      store_tip_cents: pricing.storeTipCents,
      currency,
      delivery_address: deliveryAddress ? deliveryAddressLine(deliveryAddress) : '',
      delivery_latitude: deliveryAddress?.latitude ?? null,
      delivery_longitude: deliveryAddress?.longitude ?? null,
      special_instructions: input.notes ?? '',
      // The courier's half of the order. Blank on anything nobody carries.
      dropoff_option: delivered && input.dropoffOption === 'hand' ? 'hand' : 'door',
      delivery_instructions: delivered
        ? [input.autonomousDelivery ? '[Autonomous delivery]' : '', input.deliveryInstructions ?? ''].filter(Boolean).join(' ').slice(0, 500)
        : '',
      contact_phone: delivered ? input.contactPhone ?? '' : '',
      delivery_speed: pricing.priorityFeeCents > 0 ? 'priority' : 'standard',
      priority_fee_cents: pricing.priorityFeeCents,
      gift_message: input.giftMessage ?? '',
      gift_recipient: delivered ? input.giftRecipient ?? '' : '',
      dropoff_pin_latitude: pins.dropoff?.latitude ?? null,
      dropoff_pin_longitude: pins.dropoff?.longitude ?? null,
      delivery_pins: storedPins(pins),
      payment_preference: input.paymentPreference === 'wallet' ? 'wallet' : 'card',
      requires_checkout_payment: Number(requiresPayment),
      checkout_wallet_cents: credit,
      checkout_wallet_expires_at: walletExpiresAt,
      tracking_token: trackingToken,
      scheduled_for: scheduledFor,
      customer_id: customerId,
      table_id: tableId,
      tab_id: tableId === null ? null : input.tabId,
      group_order_id: groupId,
      estimated_delivery_time: String(readyInMinutes(business, pricing)),
    } as never).executeTakeFirst()

    const order = await db.selectFrom('orders').where('uuid', '=', uuid).select(['id']).executeTakeFirst() as { id: number }
    const orderId = Number(order.id)

    if (redemption && !await spendOrderLoyaltyReward(orderId, redemption))
      throw new LoyaltyRewardLost()

    if (credit > 0) {
      const buyer = { visitorToken: input.visitorToken, userId: input.userId ?? null }
      if (await reserveOrderWalletCredit(orderId, buyer, credit) !== credit
        || (cashDueCents === 0 && !await captureOrderWalletCredit(orderId, credit)))
        throw new WalletReservationLost()
    }

    await writeLines(orderId, lines, requested)
    // Placed, so the group is closed: nobody adds a dish to an order the
    // kitchen already has, and the link now says so.
    if (groupId !== null)
      await markGroupOrdered(groupId)
    await writeLedger(orderId, Number(business.id), pricing, currency, credit)
    if (paymentDestination) {
      const plan = await saveOrderConnectPayment(orderId, paymentDestination, currency, pricing, credit)
      if (credit > 0 && cashDueCents === 0)
        await queueWalletTransfer(plan)
    }
    if (walletExpiresAt !== null)
      await enqueueWalletCheckoutExpiry(orderId)

    const placed: PlacedOrder = {
      ok: true, orderId, trackingToken, fulfilment: input.fulfilment, currency, scheduledFor, timeZone,
      pricing: {
        ...pricing,
        ...(credit > 0 ? { walletCreditAppliedCents: credit, cashDueCents } : {}),
        ...(redemption ? { loyaltyRewardAppliedCents: redemption.discountCents } : {}),
      },
      ...(walletExpiresAt !== null ? { walletPaymentExpiresAt: new Date(walletExpiresAt).toISOString() } : {}),
    }
    if (key && fingerprint)
      await savePlacementAttempt(key, fingerprint, placed)
    return placed
  }, sqliteWriteOptions()).catch((error: unknown): RejectedOrder => {
    if (error instanceof WalletReservationLost)
      return { ok: false, reason: t('checkout.wallet_credit_amount'), code: 'wallet_credit_amount' }
    if (error instanceof LoyaltyRewardLost)
      return loyaltyRewardUnavailable()
    throw error
  })
}

/** One validation and pricing path for the checkout preview and the saved order. */
async function prepareOrder(input: PlaceOrderInput, cardCheckout: boolean, now?: Date, includeLoyaltyReward = false): Promise<PreparedOrder | RejectedOrder> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', input.businessSlug)
    // A listing taken down cannot take an order, the same as it cannot be
    // found. Curation that stops at the search page is not curation.
    .where('deleted_at', 'is', null)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business)
    return { ok: false, reason: 'That business is not listed.' }

  // The listing half of the app cannot sell. A real business copied from open
  // data has agreed to nothing, and this is the last place that can be
  // enforced rather than assumed by a hidden button.
  if (Number(business.is_partner) !== 1)
    return { ok: false, reason: 'This business does not take orders through Tipami.' }

  const market = await db.selectFrom('markets')
    .where('id', '=', Number(business.market_id))
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (Number(market?.orders_paused) === 1)
    return { ok: false, reason: t('checkout.market_orders_paused'), code: 'market_orders_paused' }

  /*
   * A group order's lines are the group's.
   *
   * The request names the group and nothing else about it. What the others
   * chose is read from their own rows, so the person checking out cannot add
   * to, drop or reprice somebody else's lunch by editing what their browser
   * sends, and only the person who started the group can check it out.
   */
  let requested = input.lines ?? []
  let groupId: number | null = null
  if (input.groupCode) {
    if (input.fulfilment === 'dine_in')
      return { ok: false, reason: t('group_order.not_here'), code: 'group_unavailable' }

    const answer = await groupOrderLines(input.groupCode, Number(business.id), { visitorToken: input.visitorToken, userId: input.userId ?? null }, (now ?? new Date()).valueOf())
    if (!answer.ok)
      return { ok: false, reason: answer.reason, code: 'group_unavailable' }

    requested = answer.group.lines
    groupId = answer.group.groupId
  }

  if (!requested.length)
    return { ok: false, reason: 'An order needs at least one item.' }

  const capability = {
    delivery: Number(business.offers_delivery) === 1,
    pickup: Number(business.offers_pickup) === 1,
    dine_in: Number(business.offers_dine_in) === 1,
  }[input.fulfilment]

  if (!capability)
    return { ok: false, reason: `${business.name} does not offer ${input.fulfilment.replace('_', ' ')}.` }

  const scheduledFor = input.scheduledFor ?? null
  let tableId: number | null = null
  if (input.fulfilment === 'dine_in') {
    if (scheduledFor !== null)
      return { ok: false, reason: t('checkout.order_time_unavailable'), code: 'order_time_unavailable' }

    const table = await tableTabForCode(input.tableCode ?? '', Number(input.tabId))

    if (!table || table.businessId !== Number(business.id))
      return { ok: false, reason: 'Scan the table code again to order on its open tab.' }

    tableId = table.tableId
  }

  const at = now ?? new Date()
  const marketClock = marketTimezone(market?.timezone)
  let timeZone: string | null = null
  if (input.fulfilment !== 'dine_in') {
    const schedule = await orderSchedule(Number(business.id), marketClock, business.prep_time_minutes)
    timeZone = schedule.timeZone

    if (scheduledFor !== null) {
      if (!isOrderTimeAvailable(schedule, scheduledFor, at))
        return { ok: false, reason: t('checkout.order_time_unavailable'), code: 'order_time_unavailable' }
    }
    else if (openStatus(schedule.hours, schedule.timeZone, at).state === 'closed') {
      return { ok: false, reason: t('checkout.order_closed'), code: 'order_closed' }
    }
  }

  const serviceTime = scheduledFor ? new Date(scheduledFor) : at
  const availability = await menuAvailability(Number(business.id), localTime(serviceTime, marketClock))
  const priced = await priceLines(Number(business.id), requested, availability.available)
  if ('reason' in priced)
    return { ok: false, ...priced }

  let deliveryAddress: DeliveryAddress | null = null
  let distanceMeters = 0
  if (input.fulfilment === 'delivery') {
    const marketSlug = String(market?.slug ?? '')
    if (Number(market?.is_active) !== 1 || !marketSlug)
      return { ok: false, reason: t('checkout.address_lookup_unavailable') }

    deliveryAddress = await resolveDeliveryAddress(input, marketSlug)

    if (!deliveryAddress)
      return { ok: false, reason: t('checkout.address_unconfirmed'), code: 'address_unconfirmed' }

    const distance = distanceToDestination(business, deliveryAddress)
    if (distance === null)
      return { ok: false, reason: t('checkout.address_lookup_unavailable') }

    distanceMeters = distance
    if (distanceMeters > Number(business.delivery_radius_meters ?? 0))
      return {
        ok: false, code: 'address_outside_delivery',
        reason: t('checkout.address_outside_delivery', { business: String(business.name) }),
      }
  }

  // Checked against the food as priced here, never against a subtotal the
  // request claims: a code with a minimum is a code about the real bill.
  const subtotalCents = priced.lines.reduce((sum, line) => sum + lineTotalCents(line), 0)
  const promoAnswer = await resolvePromo(input.promoCode, Number(business.id), subtotalCents, at, marketClock)
  if (!promoAnswer.ok)
    return { ok: false, reason: promoAnswer.reason, code: 'promo_invalid' }

  let loyaltyReward: OrderLoyaltyReward | null = null
  if ((includeLoyaltyReward || input.useLoyaltyReward) && Number(business.loyalty_target_stamps) > 0) {
    const offer = await previewCheckoutLoyaltyDiscount(input.businessSlug, { visitorToken: input.visitorToken, userId: input.userId ?? null }, subtotalCents)
    const discount = promoAnswer.promo?.discount ?? null
    if (offer.cardId && (!discount || offer.allowStackingWithPromos)) {
      const discountCents = Math.min(offer.discountCents, subtotalCents - promoDiscount(subtotalCents, discount))
      if (discountCents > 0)
        loyaltyReward = { cardId: offer.cardId, stamps: offer.targetStamps, discountCents }
    }
  }
  if (input.useLoyaltyReward && !loyaltyReward)
    return loyaltyRewardUnavailable()

  const marketplaceConfig = await getMarketplaceConfig()
  const currency = String(market?.currency ?? 'usd')
  const itemOffers = parseMerchantItemOffers(business.features_json, currency === 'eur' ? '€' : '$')
  let itemDealsDiscountCents = 0
  for (let i = 0; i < priced.lines.length; i++) {
    const line = priced.lines[i]
    const req = requested[i]
    if (!line || !req)
      continue
    const offer = itemOffers.get(Number(req.productId))
    if (!offer)
      continue
    const unitCents = Math.round(lineTotalCents(line) / Math.max(1, line.quantity))
    itemDealsDiscountCents += evaluateLineOffer(unitCents, line.quantity, offer).savingsCents
  }

  let activePass: { waiveServiceFee: boolean, waivePriorityFee: boolean } | null = null
  if (input.userId) {
    try {
      const passRow = await db.selectFrom('membership_passes')
        .where('user_id', '=', input.userId)
        .where('status', '=', 'active')
        .select(['waive_service_fee', 'waive_priority_fee'])
        .executeTakeFirst() as { waive_service_fee?: number, waive_priority_fee?: number } | undefined
      if (passRow) {
        activePass = {
          waiveServiceFee: Number(passRow.waive_service_fee) === 1,
          waivePriorityFee: Number(passRow.waive_priority_fee) === 1,
        }
      }
    }
    catch {}
  }

  const autonomousRequested = Boolean(input.autonomousDelivery && input.fulfilment === 'delivery' && marketplaceConfig.autonomousDelivery.enabled)
  const effectiveTipCents = autonomousRequested && marketplaceConfig.autonomousDelivery.zeroTipWhenMatched ? 0 : input.tipCents

  const pricing = {
    ...priceOrder({
      lines: priced.lines,
      fulfilment: input.fulfilment,
      distanceMeters,
      taxRatePercent: Number(market?.default_tax_rate ?? 0),
      taxMode: String(market?.tax_mode ?? 'exclusive') as 'inclusive' | 'exclusive',
      platformFeePercent: platformFeePercent(),
      tipCents: effectiveTipCents,
      merchantDelivery: Number(business.self_delivery) === 1,
      deliverySpeed: input.deliverySpeed,
      // A dine-in tab tips its staff when the bill is paid, not per round.
      storeTipCents: input.fulfilment === 'dine_in' ? 0 : input.storeTipCents,
      discount: promoAnswer.promo?.discount ?? null,
      loyaltyDiscountCents: input.useLoyaltyReward ? loyaltyReward?.discountCents : undefined,
      itemDealsDiscountCents,
      passWaiver: activePass
        ? {
            active: true,
            minOrderCents: marketplaceConfig.membershipPass.minOrderCents,
            waiveServiceFee: activePass.waiveServiceFee,
            serviceFeeDiscountPercent: marketplaceConfig.membershipPass.serviceFeeDiscountPercent,
            waivePriorityFee: activePass.waivePriorityFee,
          }
        : undefined,
      minimumOrderCents: Number(business.minimum_order_cents ?? 0),
    }),
    autonomousDelivery: autonomousRequested,
  }

  if (pricing.belowMinimum) {
    const minimum = new Intl.NumberFormat('en', { style: 'currency', currency })
      .format(Number(business.minimum_order_cents) / 100)

    return { ok: false, reason: `Delivery from ${business.name} starts at ${minimum}.` }
  }

  if (cardCheckout && pricing.totalCents > 0 && pricing.totalCents < MIN_STRIPE_CHARGE_CENTS)
    return { ok: false, reason: t('checkout.card_minimum') }

  return { ok: true, business, marketId: market ? Number(market.id) : null, lines: priced.lines, pricing, currency, tableId, deliveryAddress, scheduledFor, timeZone, promo: promoAnswer.promo, loyaltyReward, requested, groupId }
}


/**
 * Look up every product and modifier named, and price them from the database.
 *
 * Also the validation pass: an item from another business, a modifier from
 * another item, or an unavailable option all fail here rather than becoming a
 * cheaper order.
 */
export async function priceLines(
  businessId: number,
  requested: OrderRequestLine[],
  available: (id: number, categoryId: number) => boolean,
): Promise<{ lines: PricedLine[] } | Pick<RejectedOrder, 'reason' | 'code'>> {
  const lines: PricedLine[] = []

  for (const line of requested) {
    const quantity = Math.max(1, Math.min(50, Math.round(Number(line.quantity) || 1)))

    const product = await db.selectFrom('products')
      .where('id', '=', Number(line.productId))
      .selectAll()
      .executeTakeFirst() as Record<string, unknown> | undefined

    if (!product)
      return { reason: 'One of those items is no longer on the menu.' }

    // A product belonging to another business would otherwise let someone
    // order a farm box at a coffee shop's prices.
    if (Number(product.business_id) !== businessId)
      return { reason: 'One of those items belongs to a different business.' }

    if (product.archived_at != null || Number(product.is_available) !== 1)
      return { reason: `${product.name} is not available right now.` }

    if (!available(Number(product.id), Number(product.category_id)))
      return { reason: t('menu_availability.checkout_issue', { name: String(product.name) }), code: 'menu_item_time_unavailable' }

    const groups = await db.selectFrom('modifier_groups').where('product_id', '=', Number(product.id))
      .where('deleted_at', 'is', null).selectAll().execute()
    const byGroupId = new Map(groups.map(group => [group.id, group]))
    const quantityByOption = new Map<number, number>()
    for (const rawId of line.modifierIds ?? []) {
      const id = Number(rawId)
      if (!Number.isSafeInteger(id) || id < 1)
        return { reason: 'One of those options is not available.' }
      quantityByOption.set(id, (quantityByOption.get(id) ?? 0) + 1)
    }

    const options = quantityByOption.size
      ? await db.selectFrom('modifiers').where('id', 'in', [...quantityByOption.keys()])
          .where('deleted_at', 'is', null).where('is_available', '=', 1).selectAll().execute()
      : []
    const byOptionId = new Map(options.map(option => [option.id, option]))
    const quantitiesByGroup = new Map<number, number>()
    const modifiers: PricedLine['modifiers'] = []
    for (const [id, count] of quantityByOption) {
      const modifier = byOptionId.get(id)
      if (!modifier)
        return { reason: 'One of those options is not available.' }

      const group = byGroupId.get(modifier.modifier_group_id)
      if (!group)
        return { reason: 'One of those options does not belong to that item.' }
      if (count > 1 && Number(group.allows_quantity) !== 1)
        return { reason: `Choose each option only once for "${group.name}".` }

      quantitiesByGroup.set(group.id, (quantitiesByGroup.get(group.id) ?? 0) + count)
      modifiers.push({
        modifierId: modifier.id,
        groupName: group.name,
        name: modifier.name,
        priceDeltaCents: modifier.price_delta_cents,
        quantity: count,
      })
    }

    for (const group of groups) {
      const chosen = quantitiesByGroup.get(group.id) ?? 0

      if (chosen < group.min_selections)
        return { reason: `${product.name} needs a choice for "${group.name}".` }

      if (chosen > group.max_selections)
        return { reason: `Too many choices for "${group.name}".` }
    }

    const unitPriceCents = Number(product.price ?? 0)
    if (unitPriceCents + modifiers.reduce((sum, option) => sum + option.priceDeltaCents * option.quantity, 0) < 1)
      return { reason: 'These options no longer have a valid price. Choose again from the current menu.' }

    lines.push({
      productId: Number(product.id),
      name: String(product.name),
      unitPriceCents,
      quantity,
      modifiers,
    })
  }

  return { lines }
}

/**
 * The order's lines, with each modifier's name and price copied onto them.
 *
 * Copied rather than referenced because the menu changes: guacamole goes up, an
 * option is renamed, a group is deleted, and none of that may retroactively
 * rewrite what somebody was charged.
 */
export async function writeLines(orderId: number, priced: PricedLine[], requested: OrderRequestLine[]): Promise<void> {
  for (let index = 0; index < priced.length; index++) {
    const line = priced[index]!
    const modifierTotal = line.modifiers.reduce((sum, modifier) => sum + modifier.priceDeltaCents * modifier.quantity, 0)

    // No uuid: the framework's OrderItem carries only `useTimestamps`, so the
    // column does not exist on this table.
    await db.insertInto('order_items').values({
      order_id: orderId,
      product_id: line.productId,
      product_name: line.name,
      quantity: line.quantity,
      price: line.unitPriceCents + modifierTotal,
      special_instructions: requested[index]?.notes ?? '',
    } as never).executeTakeFirst()

    const item = await db.selectFrom('order_items')
      .where('order_id', '=', orderId)
      .select(['id'])
      .orderBy('id', 'desc')
      .executeTakeFirst() as { id: number }

    for (const modifier of line.modifiers) {
      await db.insertInto('order_item_modifiers').values({
        uuid: crypto.randomUUID(),
        order_item_id: Number(item.id),
        modifier_id: modifier.modifierId,
        group_name: modifier.groupName,
        name: modifier.name,
        price_delta_cents: modifier.priceDeltaCents,
        quantity: modifier.quantity,
      } as never).executeTakeFirst()
    }
  }
}

/** Unassigned marketplace fees and tips use party ID zero until acceptance. */
async function writeLedger(
  orderId: number,
  businessId: number,
  pricing: ReturnType<typeof priceOrder>,
  currency: string,
  walletCents: number,
): Promise<void> {
  for (const row of orderLedgerShares(pricing)) {
    if (row.cents === 0)
      continue

    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      party_type: row.partyType,
      party_id: row.partyType === 'business' ? businessId : 0,
      kind: row.kind,
      amount_cents: row.cents,
      currency,
      ...ledgerDescription(row.key),
      external_reference: '',
    } as never).executeTakeFirst()
  }
  if (walletCents > 0) {
    await db.insertInto('ledger_entries').values({
      uuid: crypto.randomUUID(),
      order_id: orderId,
      party_type: 'platform',
      party_id: 0,
      kind: 'adjustment',
      amount_cents: -walletCents,
      currency,
      ...ledgerDescription('checkout_wallet_funding'),
      external_reference: `checkout-wallet:${orderId}`,
    }).execute()
  }
}

/** Prep time plus a rough ride, so the first estimate is not a lie by omission. */
function readyInMinutes(business: Record<string, unknown>, pricing: ReturnType<typeof priceOrder>): number {
  const prep = preparationMinutes(business.prep_time_minutes)

  return firstEstimateMinutes(prep, pricing.deliveryFeeCents > 0 ? 'delivery' : 'pickup', pricing.priorityFeeCents > 0 ? 'priority' : 'standard')
}
