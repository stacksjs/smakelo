import { db } from '@stacksjs/database/runtime'
import { evaluatePunchCard as coreEvaluatePunchCard } from '@stacksjs/commerce/loyalty'
import type { MarketplaceConfig, MarketplaceFeatureKey } from '../../../config/marketplace'
import { marketplaceConfigDefaults } from '../../../config/marketplace'

/**
 * Runtime marketplace configuration & per-business feature flags.
 *
 * Reads typed defaults from `config/marketplace.ts`, overlays any ops-level
 * overrides persisted in `marketplace_settings`, and lets individual kitchens
 * configure their own enabled modules in `businesses.features_json`.
 */

export interface BusinessFeatureSettings {
  loyaltyEnabled: boolean
  rescueBagsEnabled: boolean
  storyEnabled: boolean
  groupOrderingEnabled: boolean
  waitlistEnabled: boolean
}

export const DEFAULT_BUSINESS_FEATURES: BusinessFeatureSettings = {
  loyaltyEnabled: true,
  rescueBagsEnabled: true,
  storyEnabled: true,
  groupOrderingEnabled: true,
  waitlistEnabled: false,
}

let cachedOverride: { at: number, patch: Partial<MarketplaceConfig> } | null = null
const CACHE_TTL_MS = 10_000

export function invalidateMarketplaceConfigCache(): void {
  cachedOverride = null
}

function deepMergeConfig(base: MarketplaceConfig, patch: Partial<MarketplaceConfig>): MarketplaceConfig {
  return {
    features: { ...base.features, ...(patch.features ?? {}) },
    loyalty: {
      ...base.loyalty,
      ...(patch.loyalty ?? {}),
      presets: Array.isArray(patch.loyalty?.presets) && patch.loyalty.presets.length > 0
        ? patch.loyalty.presets
        : base.loyalty.presets,
    },
    surplus: { ...base.surplus, ...(patch.surplus ?? {}) },
    localsSeal: { ...base.localsSeal, ...(patch.localsSeal ?? {}) },
    referrals: {
      ...base.referrals,
      ...(patch.referrals ?? {}),
      consumerRewardCents: { ...base.referrals.consumerRewardCents, ...(patch.referrals?.consumerRewardCents ?? {}) },
      merchantBonusCents: { ...base.referrals.merchantBonusCents, ...(patch.referrals?.merchantBonusCents ?? {}) },
    },
    membershipPass: {
      ...base.membershipPass,
      ...(patch.membershipPass ?? {}),
      monthlyCents: { ...base.membershipPass.monthlyCents, ...(patch.membershipPass?.monthlyCents ?? {}) },
    },
    autonomousDelivery: {
      ...base.autonomousDelivery,
      ...(patch.autonomousDelivery ?? {}),
    },
    taxonomies: base.taxonomies,
  }
}

export async function getMarketplaceConfig(): Promise<MarketplaceConfig> {
  const now = Date.now()
  if (cachedOverride && (now - cachedOverride.at) < CACHE_TTL_MS)
    return deepMergeConfig(marketplaceConfigDefaults, cachedOverride.patch)

  try {
    const rows = await db.unsafe(
      'SELECT value_json FROM marketplace_settings WHERE key = ? LIMIT 1',
      ['marketplace_config'],
    ).execute() as unknown as Array<{ value_json?: string }>
    const raw = rows[0]?.value_json
    const patch = raw ? (JSON.parse(raw) as Partial<MarketplaceConfig>) : {}
    cachedOverride = { at: now, patch }
    return deepMergeConfig(marketplaceConfigDefaults, patch)
  }
  catch {
    return marketplaceConfigDefaults
  }
}

export async function saveMarketplaceConfigOverride(
  patch: Partial<MarketplaceConfig>,
): Promise<MarketplaceConfig> {
  const current = await getMarketplaceConfig()
  const merged = deepMergeConfig(current, patch)
  const serialized = JSON.stringify({
    features: merged.features,
    loyalty: merged.loyalty,
    surplus: merged.surplus,
    localsSeal: merged.localsSeal,
    referrals: merged.referrals,
    membershipPass: merged.membershipPass,
    autonomousDelivery: merged.autonomousDelivery,
  })

  await db.unsafe(`
    INSERT INTO marketplace_settings (key, value_json, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
  `, ['marketplace_config', serialized]).execute()

  invalidateMarketplaceConfigCache()
  return merged
}

export function isGlobalFeatureEnabled(config: MarketplaceConfig, key: MarketplaceFeatureKey): boolean {
  return config.features[key] !== false
}

export function parseBusinessFeatures(raw: unknown): BusinessFeatureSettings {
  if (!raw)
    return { ...DEFAULT_BUSINESS_FEATURES }
  let parsed: Record<string, unknown> | null = null
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>
    }
    catch {}
  }
  else if (typeof raw === 'object' && raw !== null) {
    parsed = raw as Record<string, unknown>
  }
  if (!parsed)
    return { ...DEFAULT_BUSINESS_FEATURES }

  return {
    loyaltyEnabled: parsed.loyaltyEnabled === undefined ? true : Boolean(parsed.loyaltyEnabled),
    rescueBagsEnabled: parsed.rescueBagsEnabled === undefined ? true : Boolean(parsed.rescueBagsEnabled),
    storyEnabled: parsed.storyEnabled === undefined ? true : Boolean(parsed.storyEnabled),
    groupOrderingEnabled: parsed.groupOrderingEnabled === undefined ? true : Boolean(parsed.groupOrderingEnabled),
    waitlistEnabled: parsed.waitlistEnabled === undefined ? false : Boolean(parsed.waitlistEnabled),
  }
}

export async function saveBusinessFeatureSettings(
  businessSlug: string,
  input: Partial<BusinessFeatureSettings>,
): Promise<{ ok: true, features: BusinessFeatureSettings } | { ok: false, status: 404, reason: string }> {
  const rows = await db.unsafe(
    'SELECT id, features_json FROM businesses WHERE slug = ? AND deleted_at IS NULL LIMIT 1',
    [businessSlug],
  ).execute() as unknown as Array<{ id: number, features_json?: string }>
  const biz = rows[0]
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const existing = parseBusinessFeatures(biz.features_json)
  const next: BusinessFeatureSettings = {
    loyaltyEnabled: input.loyaltyEnabled === undefined ? existing.loyaltyEnabled : Boolean(input.loyaltyEnabled),
    rescueBagsEnabled: input.rescueBagsEnabled === undefined ? existing.rescueBagsEnabled : Boolean(input.rescueBagsEnabled),
    storyEnabled: input.storyEnabled === undefined ? existing.storyEnabled : Boolean(input.storyEnabled),
    groupOrderingEnabled: input.groupOrderingEnabled === undefined ? existing.groupOrderingEnabled : Boolean(input.groupOrderingEnabled),
    waitlistEnabled: input.waitlistEnabled === undefined ? existing.waitlistEnabled : Boolean(input.waitlistEnabled),
  }

  await db.unsafe(
    'UPDATE businesses SET features_json = ?, accepts_waitlist = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [JSON.stringify(next), next.waitlistEnabled ? 1 : 0, Number(biz.id)],
  ).execute()

  return { ok: true, features: next }
}

/**
 * Evaluate a punch card against an order subtotal using `@stacksjs/commerce/loyalty`
 * plus configurable percentage discounts, discount caps, and stamp expiry.
 */
export function evaluateConfigurablePunchCard(
  state: {
    currentStamps: number
    targetStamps: number
    rewardCents: number
    rewardPercent?: number
    minimumOrderCents?: number
    lastStampAt?: string | null
  },
  orderSubtotalCents: number,
  config: MarketplaceConfig = marketplaceConfigDefaults,
  now = new Date(),
): {
  currentStamps: number
  targetStamps: number
  stampsRemaining: number
  canRedeem: boolean
  expired: boolean
  discountCents: number
  rewardPercent: number
  nextStampsAfterOrder: number
} {
  const expiryDays = config.loyalty.stampExpiryDays
  const lastMs = state.lastStampAt ? new Date(state.lastStampAt).getTime() : Number.NaN
  const expired = expiryDays > 0 && Number.isFinite(lastMs) && (now.getTime() - lastMs) > expiryDays * 86_400_000
  const effectiveStamps = expired ? 0 : Math.max(0, Math.trunc(state.currentStamps))
  const rewardPercent = Math.max(0, Math.min(100, Math.round(state.rewardPercent ?? 0)))
  const safeSubtotal = Math.max(0, Math.round(orderSubtotalCents))

  const baseEval = coreEvaluatePunchCard({
    currentStamps: effectiveStamps,
    targetStamps: state.targetStamps,
    rewardCents: rewardPercent > 0
      ? Math.min(config.loyalty.maxDiscountCapCents || safeSubtotal, Math.round((safeSubtotal * rewardPercent) / 100))
      : state.rewardCents,
    minimumOrderCents: state.minimumOrderCents,
  }, safeSubtotal)

  const hasReward = rewardPercent > 0 || state.rewardCents > 0
  return {
    currentStamps: baseEval.currentStamps,
    targetStamps: baseEval.targetStamps,
    stampsRemaining: baseEval.stampsRemaining,
    canRedeem: hasReward && baseEval.canRedeem,
    expired,
    discountCents: hasReward ? baseEval.rewardCents : 0,
    rewardPercent,
    nextStampsAfterOrder: baseEval.nextStampsAfterOrder,
  }
}

export function evaluateConfigurableSurplusBag(
  draft: { originalPriceCents: number, rescuePriceCents: number, quantityTotal: number },
  config: MarketplaceConfig = marketplaceConfigDefaults,
): { ok: true, savingsPercent: number, originalPriceCents: number, rescuePriceCents: number, quantityTotal: number } | { ok: false, reason: string } {
  const minOrig = config.surplus.minOriginalPriceCents
  const minRescue = config.surplus.minRescuePriceCents
  const minDiscount = config.surplus.minDiscountPercent

  const original = Math.round(Number(draft.originalPriceCents) || 0)
  const rescue = Math.round(Number(draft.rescuePriceCents) || 0)
  const qty = Math.max(1, Math.min(100, Math.round(Number(draft.quantityTotal) || 1)))

  if (original < minOrig)
    return { ok: false, reason: `Original value must be at least ${(minOrig / 100).toFixed(2)}.` }
  if (rescue < minRescue || rescue >= original)
    return { ok: false, reason: `Rescue price must be at least ${(minRescue / 100).toFixed(2)} and lower than original value.` }

  const savingsPercent = Math.max(1, Math.min(95, Math.round(((original - rescue) / original) * 100)))
  if (savingsPercent < minDiscount)
    return { ok: false, reason: `Rescue bags must offer at least ${minDiscount}% off.` }

  return { ok: true, savingsPercent, originalPriceCents: original, rescuePriceCents: rescue, quantityTotal: qty }
}

export function evaluateConfigurableLocalsSeal(
  fiveStarCount: number,
  ratingAverage: number,
  ratingCount: number,
  config: MarketplaceConfig = marketplaceConfigDefaults,
): boolean {
  if (!config.features.localsSeal)
    return false
  return fiveStarCount >= config.localsSeal.minFiveStarReviews
    || (!config.localsSeal.requireVerifiedOrLocal
      && ratingAverage >= config.localsSeal.minRatingAverage
      && ratingCount >= config.localsSeal.minRatingCount)
}
