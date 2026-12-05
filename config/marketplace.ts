import process from 'node:process'

/**
 * **Marketplace Configuration**
 *
 * Central, typed configuration for every Tipami marketplace capability:
 * feature toggles, loyalty stamp cards & presets, Too Good To Go rescue bags,
 * Locals' Choice trust seals, consumer & B2B restaurant referrals, Co-op pass,
 * and shared dietary/allergen/cuisine taxonomies.
 *
 * Every value here can be overridden via environment variables, at runtime
 * through the Stacks Ops Dashboard (`marketplace_settings`), or per kitchen
 * via `businesses.features_json`.
 */

export type MarketplaceFeatureKey =
  | 'loyalty'
  | 'rescueBags'
  | 'localsSeal'
  | 'merchantReferrals'
  | 'groupOrdering'
  | 'restaurantStory'
  | 'readAloud'
  | 'tastePreferences'

export interface LoyaltyPreset {
  id: string
  label: string
  targetStamps: number
  rewardPercent: number
  rewardCents: number
  minOrderCents: number
}

export interface TaxonomyOption {
  value: string
  label: string
}

export interface MarketplaceConfig {
  features: Record<MarketplaceFeatureKey, boolean>
  loyalty: {
    defaultTargetStamps: number
    defaultRewardPercent: number
    defaultRewardCents: number
    /** Fallback basket size in cents when redeeming a percentage card into wallet credit. */
    percentageCreditBasisCents: number
    maxTargetStamps: number
    maxDiscountCapCents: number
    stampExpiryDays: number
    allowStackingWithPromos: boolean
    presets: LoyaltyPreset[]
  }
  surplus: {
    minDiscountPercent: number
    minOriginalPriceCents: number
    minRescuePriceCents: number
    maxQuantityPerReservation: number
    defaultPickupStart: string
    defaultPickupEnd: string
    autoExpirePastWindow: boolean
  }
  localsSeal: {
    minFiveStarReviews: number
    minRatingAverage: number
    minRatingCount: number
    requireVerifiedOrLocal: boolean
  }
  referrals: {
    consumerRewardCents: Record<string, number>
    consumerMinOrderCents: number
    merchantBonusCents: Record<string, number>
    merchantMinFirstOrderCents: number
    autoCreditLedger: boolean
  }
  membershipPass: {
    planCode: string
    monthlyCents: Record<string, number>
    minOrderCents: number
    serviceFeeDiscountPercent: number
    annualDiscountPercent: number
  }
  autonomousDelivery: {
    enabled: boolean
    zeroTipWhenMatched: boolean
  }
  taxonomies: {
    dietaryTags: TaxonomyOption[]
    allergens: TaxonomyOption[]
    favoriteCuisines: TaxonomyOption[]
  }
}

function boolEnv(key: string, fallback: boolean): boolean {
  const raw = process.env[key]
  if (raw === undefined || raw === '')
    return fallback
  return !['0', 'false', 'off', 'no'].includes(String(raw).toLowerCase())
}

function intEnv(key: string, fallback: number): number {
  const parsed = Number(process.env[key])
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : fallback
}

function floatEnv(key: string, fallback: number): number {
  const parsed = Number(process.env[key])
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export const marketplaceConfigDefaults: MarketplaceConfig = {
  features: {
    loyalty: boolEnv('TIPAMI_FEATURE_LOYALTY', true),
    rescueBags: boolEnv('TIPAMI_FEATURE_RESCUE_BAGS', true),
    localsSeal: boolEnv('TIPAMI_FEATURE_LOCALS_SEAL', true),
    merchantReferrals: boolEnv('TIPAMI_FEATURE_MERCHANT_REFERRALS', true),
    groupOrdering: boolEnv('TIPAMI_FEATURE_GROUP_ORDERING', true),
    restaurantStory: boolEnv('TIPAMI_FEATURE_RESTAURANT_STORY', true),
    readAloud: boolEnv('TIPAMI_FEATURE_READ_ALOUD', true),
    tastePreferences: boolEnv('TIPAMI_FEATURE_TASTE_PREFERENCES', true),
  },

  loyalty: {
    defaultTargetStamps: intEnv('TIPAMI_LOYALTY_TARGET_STAMPS', 5),
    defaultRewardPercent: intEnv('TIPAMI_LOYALTY_REWARD_PERCENT', 50),
    defaultRewardCents: intEnv('TIPAMI_LOYALTY_REWARD_CENTS', 0),
    percentageCreditBasisCents: intEnv('TIPAMI_LOYALTY_CREDIT_BASIS_CENTS', 2500),
    maxTargetStamps: intEnv('TIPAMI_LOYALTY_MAX_STAMPS', 30),
    maxDiscountCapCents: intEnv('TIPAMI_LOYALTY_MAX_DISCOUNT_CENTS', 5000),
    stampExpiryDays: intEnv('TIPAMI_LOYALTY_EXPIRY_DAYS', 0),
    allowStackingWithPromos: boolEnv('TIPAMI_LOYALTY_STACK_PROMOS', true),
    presets: [
      { id: 'five_50pct', label: '5 orders -> 50% off', targetStamps: 5, rewardPercent: 50, rewardCents: 0, minOrderCents: 0 },
      { id: 'eight_10off', label: '8 orders -> 10.00 off', targetStamps: 8, rewardPercent: 0, rewardCents: 1000, minOrderCents: 1500 },
      { id: 'ten_free', label: '10 orders -> 100% off (up to cap)', targetStamps: 10, rewardPercent: 100, rewardCents: 0, minOrderCents: 1200 },
    ],
  },

  surplus: {
    minDiscountPercent: intEnv('TIPAMI_SURPLUS_MIN_DISCOUNT_PCT', 30),
    minOriginalPriceCents: intEnv('TIPAMI_SURPLUS_MIN_ORIGINAL_CENTS', 300),
    minRescuePriceCents: intEnv('TIPAMI_SURPLUS_MIN_RESCUE_CENTS', 100),
    maxQuantityPerReservation: intEnv('TIPAMI_SURPLUS_MAX_QTY', 5),
    defaultPickupStart: String(process.env.TIPAMI_SURPLUS_DEFAULT_START || '19:30'),
    defaultPickupEnd: String(process.env.TIPAMI_SURPLUS_DEFAULT_END || '21:00'),
    autoExpirePastWindow: boolEnv('TIPAMI_SURPLUS_AUTO_EXPIRE', true),
  },

  localsSeal: {
    minFiveStarReviews: intEnv('TIPAMI_SEAL_MIN_FIVE_STARS', 3),
    minRatingAverage: floatEnv('TIPAMI_SEAL_MIN_RATING_AVG', 4.6),
    minRatingCount: intEnv('TIPAMI_SEAL_MIN_RATING_COUNT', 5),
    requireVerifiedOrLocal: boolEnv('TIPAMI_SEAL_REQUIRE_VERIFIED', false),
  },

  referrals: {
    consumerRewardCents: {
      usd: intEnv('TIPAMI_REFERRAL_CONSUMER_USD_CENTS', 1000),
      eur: intEnv('TIPAMI_REFERRAL_CONSUMER_EUR_CENTS', 1000),
    },
    consumerMinOrderCents: intEnv('TIPAMI_REFERRAL_CONSUMER_MIN_ORDER_CENTS', 2000),
    merchantBonusCents: {
      usd: intEnv('TIPAMI_REFERRAL_MERCHANT_USD_CENTS', 5000),
      eur: intEnv('TIPAMI_REFERRAL_MERCHANT_EUR_CENTS', 5000),
    },
    merchantMinFirstOrderCents: intEnv('TIPAMI_REFERRAL_MERCHANT_MIN_ORDER_CENTS', 0),
    autoCreditLedger: boolEnv('TIPAMI_REFERRAL_AUTO_LEDGER', true),
  },

  membershipPass: {
    planCode: 'local_coop_monthly',
    monthlyCents: {
      usd: intEnv('TIPAMI_COOP_PASS_USD_CENTS', 799),
      eur: intEnv('TIPAMI_COOP_PASS_EUR_CENTS', 699),
    },
    minOrderCents: intEnv('TIPAMI_COOP_PASS_MIN_ORDER_CENTS', 1500),
    serviceFeeDiscountPercent: intEnv('TIPAMI_COOP_PASS_SERVICE_DISCOUNT_PCT', 50),
    annualDiscountPercent: intEnv('TIPAMI_COOP_PASS_ANNUAL_DISCOUNT_PCT', 40),
  },

  autonomousDelivery: {
    enabled: boolEnv('TIPAMI_AUTONOMOUS_DELIVERY_ENABLED', true),
    zeroTipWhenMatched: boolEnv('TIPAMI_AUTONOMOUS_ZERO_TIP', true),
  },

  taxonomies: {
    dietaryTags: [
      { value: 'vegetarian', label: 'Vegetarian' },
      { value: 'vegan', label: 'Vegan' },
      { value: 'gluten_free', label: 'Gluten-free' },
      { value: 'halal', label: 'Halal' },
      { value: 'kosher', label: 'Kosher' },
      { value: 'dairy_free', label: 'Dairy-free' },
      { value: 'nut_free', label: 'Nut-free' },
      { value: 'spicy', label: 'Loves spice' },
    ],
    allergens: [
      { value: 'nuts', label: 'Nuts' },
      { value: 'dairy', label: 'Dairy' },
      { value: 'gluten', label: 'Gluten' },
      { value: 'shellfish', label: 'Shellfish' },
      { value: 'soy', label: 'Soy' },
      { value: 'eggs', label: 'Eggs' },
      { value: 'sesame', label: 'Sesame' },
    ],
    favoriteCuisines: [
      { value: 'italian', label: 'Italian & Pasta' },
      { value: 'ramen', label: 'Ramen & Japanese' },
      { value: 'tacos', label: 'Tacos & Mexican' },
      { value: 'bakery', label: 'Bakery & Sourdough' },
      { value: 'coffee', label: 'Coffee & Cafe' },
      { value: 'mediterranean', label: 'Mediterranean' },
      { value: 'farm_fresh', label: 'Farm Fresh' },
      { value: 'regional', label: 'Regional & Local' },
      { value: 'burgers', label: 'Burgers & Grill' },
      { value: 'asian', label: 'Asian' },
      { value: 'spicy', label: 'Spicy & Bold' },
      { value: 'desserts', label: 'Pastry & Desserts' },
    ],
  },
}

export default marketplaceConfigDefaults
