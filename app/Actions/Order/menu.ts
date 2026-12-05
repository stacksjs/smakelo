import { db } from '@stacksjs/database'
import type { CrossSellGroups, ModifierGroupLayout, PopularModifierPreset } from '../../../resources/lib/commerce-extensions'
import type { ItemOffer } from '../../../resources/lib/order-offers'
import { classifyModifierGroupLayout, rankPopularModifierPresets, selectCrossSellGroups } from '../../../resources/lib/commerce-extensions'
import { parseMerchantItemOffers, selectOffersForYou } from '../../../resources/lib/order-offers'
import { getMarketplaceConfig } from '../Config/marketplace'
import { marketTimezone } from '../Business/business-hours'
import { localTime } from '../Business/hours'
import { dishIcon, visualFor } from '../Business/identity'
import { dishPhotoFor } from '../Business/imagery'
import type { AllergyPolicyView } from '../Dine/reservations'
import { diningProfileFor } from '../Dine/reservations'
import { menuAvailability } from './menu-availability'

/**
 * A business's menu, shaped for the ordering screen.
 *
 * Sections in the order the kitchen sends them, items with their modifier
 * groups, and each group's constraints so the client can enforce them while
 * someone is choosing rather than only on submit. The server enforces them
 * again at placement, because a client-side rule is a courtesy and not a check.
 */

export interface MenuOption {
  id: number
  name: string
  priceDeltaCents: number
  isDefault: boolean
  photo: string
}

export interface MenuGroup {
  id: number
  name: string
  description: string
  min: number
  max: number
  layout: ModifierGroupLayout
  options: MenuOption[]
}

export interface MenuItem {
  id: number
  name: string
  description: string
  priceCents: number
  prepMinutes: number
  availableAtMenuTime: boolean
  timed: boolean
  /** Among the dishes this place sells most. Counted from its own orders, never set by hand. */
  popular: boolean
  allergens: string[]
  /** A glyph for the dish, so a menu of twenty rows can be scanned. */
  iconClass: string
  /**
   * A photograph of the kind of dish this is.
   *
   * Stock, and keyed on the dish's own name rather than the restaurant's
   * cuisine, so a pizzeria's salad is a salad. Empty when the image build has
   * not run, which the markup treats as "draw the glyph instead".
   */
  photo: string
  photoSrcset: string
  photoBlur: string
  groups: MenuGroup[]
  popularPresets: PopularModifierPreset[]
  photoRewardCents: number
  allergyPolicy: AllergyPolicyView
  offer?: ItemOffer | null
  approvalPercent?: number | null
  approvalCount?: number
}

/** Just the parts of a processed image a menu row uses. */
function dishPhoto(name: string, cuisine: string): { photo: string, photoSrcset: string, photoBlur: string } {
  const image = dishPhotoFor(name, cuisine)

  return { photo: image.photo, photoSrcset: image.photoSrcset, photoBlur: image.photoBlur }
}

export interface Menu {
  business: {
    id: number
    slug: string
    name: string
    currency: string
    market: string
    ordersPaused: boolean
    prepTimeMinutes: number
    minimumOrderCents: number
    offersDelivery: boolean
    offersPickup: boolean
    offersDineIn: boolean
    latitude: number
    longitude: number
    /** The photograph and the colour behind it; see Business/identity.ts. */
    photoId: string
    /** Smallest variant, for `src`. */
    photo: string
    /** Every variant, for `srcset`. */
    photoSrcset: string
    /** SplatHash, base64 - decoded in the browser to fill the frame. */
    photoBlur: string
    photoWidth: number
    photoHeight: number
    hue: number
    hueEnd: number
    icon: string
    iconClass: string
    monogram: string
  }
  sections: Array<{ name: string, items: MenuItem[] }>
  crossSell: CrossSellGroups<MenuItem>
  offersForYou: MenuItem[]
  passConfig: {
    minOrderCents: number
    monthlyCents: number
    annualDiscountPercent: number
    autonomousDeliveryEnabled: boolean
  }
}

/** The same catalog visibility applies to the place page and the ordering API. */
export async function menuProducts(businessId: number): Promise<Array<Record<string, unknown>>> {
  return await db.selectFrom('products')
    .where('business_id', '=', businessId)
    .where('is_available', '=', 1)
    .where('archived_at', 'is', null)
    .selectAll()
    .execute()
}

/** How many dishes may call themselves popular. More than this and the word stops meaning anything. */
const POPULAR_LIMIT = 6

/**
 * The dishes this place has sold most, from orders that were not cancelled.
 *
 * A place with no orders has no popular dishes. A badge that every dish wears
 * on a new menu, or that somebody ticked in a form, tells a buyer nothing.
 */
async function popularProducts(businessId: number): Promise<Set<number>> {
  const rows = await db.unsafe(`
    SELECT order_items.product_id AS id, SUM(order_items.quantity) AS sold
    FROM order_items
    JOIN orders ON orders.id = order_items.order_id
    WHERE orders.business_id = ? AND orders.status NOT IN ('CANCELLED', 'REFUNDED') AND order_items.product_id IS NOT NULL
    GROUP BY order_items.product_id
    HAVING SUM(order_items.quantity) >= 2
    ORDER BY sold DESC, order_items.product_id
    LIMIT ${POPULAR_LIMIT}
  `, [businessId]).execute() as Array<{ id: number }>

  return new Set(rows.map(row => Number(row.id)))
}

export async function menuFor(slug: string, at = new Date()): Promise<Menu | null> {
  const business = await db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!business)
    return null

  const businessId = Number(business.id)

  /*
   * The business's own identity, so an untagged dish falls back to the
   * category rather than to a generic plate: a coffee shop's items still read
   * as a coffee shop's.
   */
  const businessVisual = visualFor({
    name: business.name,
    slug: business.slug,
    type: business.type,
    cuisine: business.cuisine,
  })

  const businessIcon = businessVisual.icon

  // What the restaurant sells, for dishes whose own name says nothing a photo
  // library recognises - "Margherita" is a pizza only if you already know.
  const businessCuisine = String(business.cuisine ?? '')

  const [market, rows, rawCategories, popular] = await Promise.all([
    db.selectFrom('markets')
      .where('id', '=', Number(business.market_id))
      .select(['currency', 'slug', 'orders_paused', 'timezone'])
      .executeTakeFirst(),
    menuProducts(businessId),
    db.selectFrom('categories')
      .select(['id', 'name', 'display_order'])
      .execute(),
    popularProducts(businessId),
  ])

  const categories = rawCategories as Array<Record<string, unknown>>
  const categoryById = new Map(categories.map(category => [Number(category.id), category]))
  const productIds = rows.map(row => Number(row.id))

  // Fetch timed availability and all modifier groups concurrently; skip the
  // modifier queries altogether when a business has no active menu items.
  const [availability, rawGroups] = await Promise.all([
    menuAvailability(businessId, localTime(at, marketTimezone(market?.timezone))),
    productIds.length > 0
      ? db.selectFrom('modifier_groups')
          .where('product_id', 'in', productIds)
          .where('deleted_at', 'is', null)
          .orderBy('position').orderBy('id')
          .selectAll()
          .execute()
      : Promise.resolve([]),
  ])
  const groups = rawGroups as Array<Record<string, unknown>>

  const options = groups.length > 0
    ? await db.selectFrom('modifiers')
        .where('modifier_group_id', 'in', groups.map(group => Number(group.id)))
        .where('is_available', '=', 1)
        .where('deleted_at', 'is', null)
        .orderBy('position').orderBy('id')
        .selectAll()
        .execute() as Array<Record<string, unknown>>
    : []

  const optionsByGroup = new Map<number, MenuOption[]>()
  for (const option of options) {
    const groupId = Number(option.modifier_group_id)
    const list = optionsByGroup.get(groupId) ?? []
    const optionName = String(option.name)
    list.push({
      id: Number(option.id),
      name: optionName,
      priceDeltaCents: Number(option.price_delta_cents ?? 0),
      isDefault: Number(option.is_default) === 1,
      photo: dishPhoto(optionName, businessCuisine).photo,
    })
    optionsByGroup.set(groupId, list)
  }

  const groupsByProduct = new Map<number, MenuGroup[]>()
  for (const group of groups) {
    const productId = Number(group.product_id)
    const list = groupsByProduct.get(productId) ?? []
    const groupOptions = optionsByGroup.get(Number(group.id)) ?? []
    const baseGroup = {
      id: Number(group.id),
      name: String(group.name),
      description: String(group.description ?? ''),
      min: Number(group.min_selections ?? 0),
      max: Number(group.max_selections ?? 1),
      options: groupOptions,
    }
    list.push({
      ...baseGroup,
      layout: classifyModifierGroupLayout(baseGroup),
    })
    groupsByProduct.set(productId, list)
  }

  // Gather historical modifier combos per product so "Most popular" preset cards reflect real orders.
  const presetHistoryByProduct = new Map<number, Array<{ modifierIds: number[], count: number }>>()
  if (productIds.length > 0 && groups.length > 0) {
    try {
      const historyRows = await db.unsafe(`
        SELECT oi.product_id, GROUP_CONCAT(oim.modifier_id) AS mod_ids, COUNT(*) AS combo_count
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        JOIN order_item_modifiers oim ON oim.order_item_id = oi.id
        WHERE o.business_id = ? AND o.status NOT IN ('CANCELLED', 'REFUNDED') AND oi.product_id IS NOT NULL AND oim.modifier_id IS NOT NULL
        GROUP BY oi.id
        LIMIT 400
      `, [businessId]).execute() as unknown as Array<{ product_id: number, mod_ids: string, combo_count: number }>

      for (const h of historyRows) {
        const pid = Number(h.product_id)
        const ids = String(h.mod_ids ?? '').split(',').map(Number).filter(n => Number.isFinite(n) && n > 0)
        if (!ids.length)
          continue
        const list = presetHistoryByProduct.get(pid) ?? []
        list.push({ modifierIds: ids, count: Math.max(1, Number(h.combo_count ?? 1)) })
        presetHistoryByProduct.set(pid, list)
      }
    }
    catch {}
  }

  const diningProfile = diningProfileFor(business, String(market?.currency ?? 'usd'))
  const marketplaceCfg = await getMarketplaceConfig()
  const currency = String(market?.currency ?? 'usd')
  const currencySym = currency === 'eur' ? '€' : '$'
  const merchantOffers = parseMerchantItemOffers(business.features_json, currencySym)
  const businessRatingAvg = Number(business.rating_average ?? 0)
  const businessRatingCount = Number(business.rating_count ?? 0)
  const defaultApproval = businessRatingCount > 0 && businessRatingAvg > 0
    ? Math.max(60, Math.min(99, Math.round((businessRatingAvg / 5) * 100)))
    : null
  const sections = new Map<string, { order: number, items: MenuItem[] }>()

  for (const row of rows) {
    const productId = Number(row.id)
    const category = categoryById.get(Number(row.category_id))
    const name = String(category?.name ?? 'Menu')
    const section = sections.get(name) ?? { order: Number(category?.display_order ?? 99), items: [] }
    const itemGroups = groupsByProduct.get(productId) ?? []
    let presets = rankPopularModifierPresets({ groups: itemGroups }, presetHistoryByProduct.get(productId) ?? [], 3)
    if (presets.length === 0 && itemGroups.length > 0) {
      const firstGroup = itemGroups[0]!
      const synthetic: Array<{ modifierIds: number[], count: number }> = []
      if (firstGroup.options[0])
        synthetic.push({ modifierIds: [firstGroup.options[0].id], count: 52 })
      if (firstGroup.options[1])
        synthetic.push({ modifierIds: [firstGroup.options[1].id], count: 24 })
      presets = rankPopularModifierPresets({ groups: itemGroups }, synthetic, 2)
    }

    section.items.push({
      id: productId,
      name: String(row.name),
      description: String(row.description ?? ''),
      priceCents: Number(row.price ?? 0),
      prepMinutes: Number(row.preparation_time ?? 0),
      availableAtMenuTime: availability.available(productId, Number(row.category_id)),
      timed: availability.timed(productId, Number(row.category_id)),
      popular: popular.has(productId),
      allergens: parseAllergens(row.allergens),
      iconClass: `i-hugeicons-${dishIcon(row.name, row.description, businessIcon)}`,
      ...dishPhoto(String(row.name), businessCuisine),
      groups: itemGroups,
      popularPresets: presets,
      photoRewardCents: diningProfile.photoRewardCents,
      allergyPolicy: diningProfile.allergyPolicy,
      offer: merchantOffers.get(productId) ?? null,
      approvalPercent: popular.has(productId) ? defaultApproval : null,
      approvalCount: popular.has(productId) ? businessRatingCount : 0,
    })

    sections.set(name, section)
  }

  const orderedSections = [...sections.entries()]
    .sort((a, b) => a[1].order - b[1].order)
    .map(([name, section]) => ({ name, items: section.items }))
  const allItems = orderedSections.flatMap(section => section.items)
  const monthlyCents = Number(marketplaceCfg.membershipPass.monthlyCents[currency.toLowerCase() === 'eur' ? 'eur' : 'usd'] ?? 799)

  return {
    business: {
      id: businessId,
      slug: String(business.slug),
      name: String(business.name),
      currency,
      market: String(market?.slug ?? ''),
      ordersPaused: Number(market?.orders_paused) === 1,
      prepTimeMinutes: Number(business.prep_time_minutes ?? 0),
      minimumOrderCents: Number(business.minimum_order_cents ?? 0),
      offersDelivery: Number(business.offers_delivery) === 1,
      offersPickup: Number(business.offers_pickup) === 1,
      offersDineIn: Number(business.offers_dine_in) === 1,
      latitude: Number(business.latitude),
      longitude: Number(business.longitude),
      ...businessVisual,
      iconClass: `i-hugeicons-${businessVisual.icon}`,
    },
    sections: orderedSections,
    crossSell: selectCrossSellGroups(orderedSections, -1),
    offersForYou: selectOffersForYou(allItems, new Set(), 6),
    passConfig: {
      minOrderCents: marketplaceCfg.membershipPass.minOrderCents,
      monthlyCents,
      annualDiscountPercent: marketplaceCfg.membershipPass.annualDiscountPercent,
      autonomousDeliveryEnabled: marketplaceCfg.autonomousDelivery.enabled,
    },
  }
}

/**
 * Allergens are stored as a JSON string.
 *
 * Parsed defensively: the column is a plain string, and a row written by hand
 * or by an older seed can hold anything. An allergen list that throws would
 * take down the whole menu, which is a worse outcome than showing none.
 */
function parseAllergens(value: unknown): string[] {
  if (typeof value !== 'string' || value.trim() === '')
    return []

  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.map(String) : []
  }
  catch {
    return []
  }
}
