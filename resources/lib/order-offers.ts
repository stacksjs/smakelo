/**
 * Shared ordering offers, Co-op Pass savings, and delivery privacy primitives.
 *
 * Used identically by server pricing (`app/Actions/Order/place.ts`, `menu.ts`),
 * web storefront (`resources/partials/place-body.stx`, `views/track.stx`, `views/index.stx`),
 * and Craft native screens (`Place.stx`, `Checkout.stx`, `Track.stx`, `Home.stx`).
 */

export type ItemOfferKind = 'bogo' | 'percent_off' | 'amount_off'

export interface ItemOffer {
  kind: ItemOfferKind
  /** Percentage off (1-90) when kind === 'percent_off'. */
  percent?: number
  /** Fixed cents off per unit when kind === 'amount_off'. */
  amountCents?: number
  /** Short badge text such as "Buy 1, get 1 free" or "20% off". */
  label: string
  /** Whether Co-op Pass / member exclusive styling applies. */
  memberExclusive?: boolean
}

export interface EvaluatedLineOffer {
  originalCents: number
  discountedCents: number
  savingsCents: number
  freeUnits: number
  applied: boolean
  hintAddOneMore: boolean
}

export interface PassFeeWaiverInput {
  active: boolean
  fulfilment: 'delivery' | 'pickup' | 'dine_in'
  subtotalCents: number
  deliveryFeeCents: number
  distanceFeeCents: number
  serviceFeeCents: number
  priorityFeeCents: number
  minOrderCents: number
  waiveServiceFee?: boolean
  serviceFeeDiscountPercent?: number
  waivePriorityFee?: boolean
}

export interface PassFeeWaiverResult {
  qualified: boolean
  deliveryFeeSavedCents: number
  serviceFeeSavedCents: number
  priorityFeeSavedCents: number
  membershipSavingsCents: number
  netDeliveryFeeCents: number
  netServiceFeeCents: number
  netPriorityFeeCents: number
}

export interface OfferEligibleItem {
  id: number
  name: string
  description?: string
  priceCents: number
  photo?: string
  photoBlur?: string
  iconClass?: string
  popular?: boolean
  availableAtMenuTime?: boolean
  offer?: ItemOffer | null
  approvalPercent?: number | null
  approvalCount?: number
}

/** Format a human-readable badge for an item offer. */
export function formatOfferBadge(offer: Pick<ItemOffer, 'kind' | 'percent' | 'amountCents'>, currencySymbol = '$'): string {
  if (offer.kind === 'bogo')
    return 'Buy 1, get 1 free'
  if (offer.kind === 'percent_off' && Number(offer.percent) > 0)
    return `${Math.round(Number(offer.percent))}% off`
  if (offer.kind === 'amount_off' && Number(offer.amountCents) > 0)
    return `${currencySymbol}${(Math.round(Number(offer.amountCents)) / 100).toFixed(2).replace(/\.00$/, '')} off`
  return 'Special offer'
}

/**
 * Evaluate exact original vs discounted line price for an item offer.
 * - `bogo`: every pair of 2 yields 1 free unit (qty 2 -> pay for 1; qty 3 -> pay for 2; qty 4 -> pay for 2).
 * - `percent_off`: percentage applied cleanly to the line total.
 * - `amount_off`: capped so a line never goes below zero.
 */
export function evaluateLineOffer(
  unitCents: number,
  quantity: number,
  offer: ItemOffer | null | undefined,
): EvaluatedLineOffer {
  const unit = Math.max(0, Math.round(Number(unitCents) || 0))
  const qty = Math.max(0, Math.round(Number(quantity) || 0))
  const originalCents = unit * qty

  if (!offer || originalCents <= 0) {
    return {
      originalCents,
      discountedCents: originalCents,
      savingsCents: 0,
      freeUnits: 0,
      applied: false,
      hintAddOneMore: false,
    }
  }

  if (offer.kind === 'bogo') {
    const freeUnits = Math.floor(qty / 2)
    const savingsCents = freeUnits * unit
    return {
      originalCents,
      discountedCents: Math.max(0, originalCents - savingsCents),
      savingsCents,
      freeUnits,
      applied: freeUnits > 0,
      hintAddOneMore: qty % 2 === 1,
    }
  }

  if (offer.kind === 'percent_off') {
    const pct = Math.max(0, Math.min(90, Math.round(Number(offer.percent) || 0)))
    const savingsCents = Math.round((originalCents * pct) / 100)
    return {
      originalCents,
      discountedCents: Math.max(0, originalCents - savingsCents),
      savingsCents,
      freeUnits: 0,
      applied: savingsCents > 0,
      hintAddOneMore: false,
    }
  }

  if (offer.kind === 'amount_off') {
    const perUnit = Math.max(0, Math.round(Number(offer.amountCents) || 0))
    const savingsCents = Math.min(originalCents, perUnit * qty)
    return {
      originalCents,
      discountedCents: Math.max(0, originalCents - savingsCents),
      savingsCents,
      freeUnits: 0,
      applied: savingsCents > 0,
      hintAddOneMore: false,
    }
  }

  return {
    originalCents,
    discountedCents: originalCents,
    savingsCents: 0,
    freeUnits: 0,
    applied: false,
    hintAddOneMore: false,
  }
}

/**
 * Compute audited Co-op Pass (Tipami Plus) delivery, service, and priority fee waivers.
 * Only applies when the buyer holds an active pass and meets the qualifying subtotal minimum.
 */
export function computePassFeeSavings(input: PassFeeWaiverInput): PassFeeWaiverResult {
  const delivery = Math.max(0, Math.round(Number(input.deliveryFeeCents) || 0))
  const distance = Math.max(0, Math.round(Number(input.distanceFeeCents) || 0))
  const service = Math.max(0, Math.round(Number(input.serviceFeeCents) || 0))
  const priority = Math.max(0, Math.round(Number(input.priorityFeeCents) || 0))
  const minOrder = Math.max(0, Math.round(Number(input.minOrderCents) || 0))
  const subtotal = Math.max(0, Math.round(Number(input.subtotalCents) || 0))

  const qualified = Boolean(input.active && input.fulfilment !== 'dine_in' && subtotal >= minOrder)
  if (!qualified) {
    return {
      qualified: false,
      deliveryFeeSavedCents: 0,
      serviceFeeSavedCents: 0,
      priorityFeeSavedCents: 0,
      membershipSavingsCents: 0,
      netDeliveryFeeCents: delivery,
      netServiceFeeCents: service,
      netPriorityFeeCents: priority,
    }
  }

  // Co-op Pass waives the base delivery fee while keeping long-range distance fees transparent.
  const baseDelivery = Math.max(0, delivery - distance)
  const deliveryFeeSavedCents = input.fulfilment === 'delivery' ? baseDelivery : 0

  const servicePct = input.waiveServiceFee
    ? Math.max(0, Math.min(100, Math.round(Number(input.serviceFeeDiscountPercent ?? 100))))
    : 0
  const serviceFeeSavedCents = Math.round((service * servicePct) / 100)
  const priorityFeeSavedCents = input.waivePriorityFee ? priority : 0
  const membershipSavingsCents = deliveryFeeSavedCents + serviceFeeSavedCents + priorityFeeSavedCents

  return {
    qualified: true,
    deliveryFeeSavedCents,
    serviceFeeSavedCents,
    priorityFeeSavedCents,
    membershipSavingsCents,
    netDeliveryFeeCents: Math.max(0, delivery - deliveryFeeSavedCents),
    netServiceFeeCents: Math.max(0, service - serviceFeeSavedCents),
    netPriorityFeeCents: Math.max(0, priority - priorityFeeSavedCents),
  }
}

/**
 * Parse merchant-configured item offers from `businesses.features_json` (`itemOffers`),
 * returning a map keyed by product ID.
 */
export function parseMerchantItemOffers(rawFeatures: unknown, currencySymbol = '$'): Map<number, ItemOffer> {
  const result = new Map<number, ItemOffer>()
  if (!rawFeatures)
    return result

  let parsed: Record<string, unknown> | null = null
  if (typeof rawFeatures === 'string' && rawFeatures.trim().startsWith('{')) {
    try {
      parsed = JSON.parse(rawFeatures) as Record<string, unknown>
    }
    catch {
      return result
    }
  }
  else if (typeof rawFeatures === 'object') {
    parsed = rawFeatures as Record<string, unknown>
  }

  const rawOffers = parsed?.itemOffers
  if (!rawOffers || typeof rawOffers !== 'object')
    return result

  const entries = Array.isArray(rawOffers)
    ? rawOffers.map(entry => [Number((entry as Record<string, unknown>)?.productId), entry] as const)
    : Object.entries(rawOffers as Record<string, unknown>).map(([k, v]) => [Number(k), v] as const)

  for (const [productId, value] of entries) {
    if (!Number.isFinite(productId) || productId <= 0 || !value || typeof value !== 'object')
      continue
    const rec = value as Record<string, unknown>
    const kind = rec.kind === 'bogo' || rec.kind === 'percent_off' || rec.kind === 'amount_off' ? rec.kind : null
    if (!kind)
      continue
    const percent = kind === 'percent_off' ? Math.max(5, Math.min(80, Math.round(Number(rec.percent ?? 20)))) : undefined
    const amountCents = kind === 'amount_off' ? Math.max(50, Math.min(5000, Math.round(Number(rec.amountCents ?? 200)))) : undefined
    const offer: ItemOffer = {
      kind,
      ...(percent !== undefined ? { percent } : {}),
      ...(amountCents !== undefined ? { amountCents } : {}),
      label: typeof rec.label === 'string' && rec.label.trim()
        ? rec.label.trim().slice(0, 48)
        : formatOfferBadge({ kind, percent, amountCents }, currencySymbol),
      memberExclusive: rec.memberExclusive === true,
    }
    result.set(productId, offer)
  }

  return result
}

/**
 * Pick up to `limit` "Offers for you" cards for the Cart & Storefront upsell rail:
 * prioritizes items with active deals (`bogo` / `percent_off` / `amount_off`),
 * then fills with popular store dishes not yet in the basket.
 */
export function selectOffersForYou<T extends OfferEligibleItem>(
  items: readonly T[],
  inCartProductIds: ReadonlySet<number> = new Set(),
  limit = 6,
): T[] {
  const available = items.filter(item => item.availableAtMenuTime !== false && item.priceCents > 0)
  const withOffers = available.filter(item => Boolean(item.offer))
  const popularExtras = available.filter(item => !item.offer && item.popular && !inCartProductIds.has(item.id))
  const fallbackExtras = available.filter(item => !item.offer && !item.popular && !inCartProductIds.has(item.id))

  const ordered: T[] = []
  const seen = new Set<number>()
  for (const bucket of [withOffers, popularExtras, fallbackExtras]) {
    for (const item of bucket) {
      if (seen.has(item.id))
        continue
      seen.add(item.id)
      ordered.push(item)
      if (ordered.length >= limit)
        return ordered
    }
  }
  return ordered
}

/**
 * Structured privacy guarantees shown in the "What delivery people see" sheet
 * on both Web and Native live order tracking screens.
 */
export const COURIER_PRIVACY_KEYS = [
  'tracking.privacy_point_address',
  'tracking.privacy_point_phone',
  'tracking.privacy_point_expiry',
  'tracking.privacy_point_payment',
] as const
