/**
 * Commerce primitives for dine-out reservations, multi-merchant carts,
 * popular modifier presets, visual modifier layouts, cross-sell rails,
 * and menu photo cashback rewards.
 *
 * Mirrors the exact exports contributed upstream to `@stacksjs/commerce`
 * (`reservations.ts`, `multi-cart.ts`, and `modifiers.ts`) in `~/Code/stacks`
 * so server, web storefront, and Craft native apps share one pure contract.
 */

import type { CatalogItem, ModifierGroup, ModifierOption } from '@stacksjs/commerce/modifiers'
import { defaultModifierChoices } from '@stacksjs/commerce/modifiers'

export interface ReservationCashbackOffer {
  percent: number
  capCents: number
  cadenceLabel?: string
}

export interface ReservationSlot {
  time: string
  label: string
  seatsAvailable: number
  cashbackPercent: number
}

export interface ReservationSlotInput {
  date: string
  partySize: number
  openMinute?: number
  closeMinute?: number
  stepMinutes?: number
  nowMinute?: number | null
  cashbackPercent?: number
  slotCapacity?: number
  bookedByTime?: Record<string, number>
  use24Hour?: boolean
}

export interface ReservationRequestInput {
  guestName: string
  partySize: number
  date: string
  time: string
  guestPhone?: string
  notes?: string
}

export type ReservationValidationResult =
  | {
    ok: true
    guestName: string
    partySize: number
    date: string
    time: string
    guestPhone: string
    notes: string
  }
  | {
    ok: false
    reason: string
  }

export interface DiningMetadataInput {
  priceTier?: number | null
  currency?: string
  priceRangeLabel?: string | null
  paymentOptions?: string[] | null
  cuisine?: string | null
  dressCode?: string | null
  diningStyle?: string | null
  parking?: string | null
  phone?: string | null
}

export interface DiningMetadata {
  priceRange: string
  paymentOptions: string[]
  cuisine: string
  dressCode: string
  diningStyle: string
  parking: string
  phone: string
}

export function formatReservationTime(minuteOfDay: number, use24Hour = false): { time: string, label: string } {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(minuteOfDay)))
  const hours = Math.floor(clamped / 60)
  const minutes = clamped % 60
  const time = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
  if (use24Hour)
    return { time, label: time }
  const period = hours >= 12 ? 'PM' : 'AM'
  const hour12 = hours % 12 === 0 ? 12 : hours % 12
  return { time, label: `${hour12}:${String(minutes).padStart(2, '0')} ${period}` }
}

export function generateReservationSlots(input: ReservationSlotInput): ReservationSlot[] {
  const partySize = Math.max(1, Math.min(20, Math.round(Number(input.partySize) || 2)))
  const openMinute = Math.max(0, Math.min(23 * 60, Math.round(input.openMinute ?? 11 * 60 + 30)))
  const closeMinute = Math.max(openMinute + 30, Math.min(24 * 60, Math.round(input.closeMinute ?? 21 * 60 + 30)))
  const step = Math.max(15, Math.min(60, Math.round(input.stepMinutes ?? 30)))
  const capacity = Math.max(partySize, Math.round(input.slotCapacity ?? 18))
  const cashbackPercent = Math.max(0, Math.min(50, Math.round(Number(input.cashbackPercent ?? 0))))
  const booked = input.bookedByTime ?? {}
  const minAllowedMinute = typeof input.nowMinute === 'number' && Number.isFinite(input.nowMinute)
    ? input.nowMinute + 30
    : -1

  const slots: ReservationSlot[] = []
  const lastSeating = Math.max(openMinute, closeMinute - 30)
  for (let m = openMinute; m <= lastSeating; m += step) {
    if (minAllowedMinute >= 0 && m < minAllowedMinute)
      continue
    const { time, label } = formatReservationTime(m, input.use24Hour)
    const used = Math.max(0, Number(booked[time] ?? 0))
    const remaining = Math.max(0, capacity - used)
    if (remaining >= partySize) {
      slots.push({ time, label, seatsAvailable: remaining, cashbackPercent })
    }
  }
  return slots
}

export function evaluateReservationCashback(
  billSubtotalCents: number,
  offer: ReservationCashbackOffer,
): { creditCents: number, appliedPercent: number, capped: boolean } {
  const subtotal = Math.max(0, Math.round(Number(billSubtotalCents) || 0))
  const percent = Math.max(0, Math.min(50, Math.round(Number(offer.percent) || 0)))
  const cap = Math.max(0, Math.round(Number(offer.capCents) || 0))
  if (subtotal <= 0 || percent <= 0)
    return { creditCents: 0, appliedPercent: 0, capped: false }

  const raw = Math.round((subtotal * percent) / 100)
  if (cap > 0 && raw > cap)
    return { creditCents: cap, appliedPercent: percent, capped: true }
  return { creditCents: raw, appliedPercent: percent, capped: false }
}

export function validateReservationRequest(input: ReservationRequestInput): ReservationValidationResult {
  const guestName = String(input.guestName ?? '').trim().slice(0, 80)
  if (guestName.length < 2)
    return { ok: false, reason: 'Enter a guest name for the reservation.' }

  const partySize = Math.round(Number(input.partySize))
  if (!Number.isFinite(partySize) || partySize < 1 || partySize > 20)
    return { ok: false, reason: 'Party size must be between 1 and 20 guests.' }

  const date = String(input.date ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    return { ok: false, reason: 'Choose a valid reservation date.' }

  const time = String(input.time ?? '').trim()
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    return { ok: false, reason: 'Choose a valid reservation time.' }

  const rawPhone = String(input.guestPhone ?? '').trim().slice(0, 32)
  const guestPhone = /^\+?[\d\s().-]{6,31}$/.test(rawPhone) ? rawPhone : ''
  const notes = String(input.notes ?? '').trim().slice(0, 300)

  return { ok: true, guestName, partySize, date, time, guestPhone, notes }
}

export function priceRangeForTier(priceTier: number | null | undefined, currency = 'usd'): string {
  const tier = Math.max(1, Math.min(4, Math.round(Number(priceTier) || 2)))
  const sym = currency.toLowerCase() === 'eur' ? '€' : '$'
  if (tier === 1)
    return `${sym}15 and under`
  if (tier === 2)
    return `${sym}16 to ${sym}30`
  if (tier === 3)
    return `${sym}31 to ${sym}50`
  return `${sym}51 and over`
}

export function resolveDiningMetadata(input: DiningMetadataInput): DiningMetadata {
  const currency = String(input.currency ?? 'usd')
  const tier = Math.max(1, Math.min(4, Math.round(Number(input.priceTier) || 2)))
  const defaultStyle = tier >= 4 ? 'Fine Dining' : tier === 3 ? 'Upscale Casual' : 'Casual Dining'
  const defaultDress = tier >= 4 ? 'Smart Elegant' : tier === 3 ? 'Business Casual' : 'Casual'
  const defaultPayments = ['AMEX', 'Visa', 'Mastercard', 'Apple Pay']

  return {
    priceRange: String(input.priceRangeLabel ?? '').trim() || priceRangeForTier(tier, currency),
    paymentOptions: Array.isArray(input.paymentOptions) && input.paymentOptions.length > 0
      ? input.paymentOptions.map(p => String(p).trim()).filter(Boolean)
      : defaultPayments,
    cuisine: String(input.cuisine ?? '').trim() || 'Local Kitchen',
    dressCode: String(input.dressCode ?? '').trim() || defaultDress,
    diningStyle: String(input.diningStyle ?? '').trim() || defaultStyle,
    parking: String(input.parking ?? '').trim() || 'Public Lot',
    phone: String(input.phone ?? '').trim(),
  }
}

export interface MerchantCartLine {
  productId: number
  name?: string
  quantity: number
  unitCents: number
  modifierDeltaCents?: number
}

export interface MerchantCartSnapshot {
  slug: string
  businessName?: string
  photo?: string
  currency?: string
  savedAt: number
  lines: MerchantCartLine[]
}

export interface MerchantCartSummary {
  slug: string
  businessName: string
  photo: string
  currency: string
  savedAt: number
  itemCount: number
  subtotalCents: number
  lineSummary: string
}

export function summarizeCartLines(lines: readonly MerchantCartLine[], maxItems = 2): string {
  const clean = lines.filter(line => Number(line?.quantity ?? 0) > 0 && String(line?.name ?? '').trim().length > 0)
  if (clean.length === 0)
    return ''
  const limit = Math.max(1, Math.round(maxItems))
  const shown = clean.slice(0, limit).map((line) => {
    const qty = Math.max(1, Math.round(Number(line.quantity)))
    const name = String(line.name ?? '').trim()
    return qty > 1 ? `${qty} × ${name}` : name
  })
  const overflow = clean.length - shown.length
  return overflow > 0 ? `${shown.join(', ')} + ${overflow} more` : shown.join(', ')
}

export const DEFAULT_CART_MAX_AGE_MS = 24 * 60 * 60 * 1000

export function summarizeMerchantCarts(
  carts: MerchantCartSnapshot[],
  options: { nowMs?: number, maxAgeMs?: number } = {},
): MerchantCartSummary[] {
  const now = options.nowMs ?? Date.now()
  const maxAge = options.maxAgeMs ?? DEFAULT_CART_MAX_AGE_MS
  const summaries: MerchantCartSummary[] = []

  for (const cart of carts) {
    const slug = String(cart.slug ?? '').trim()
    if (!slug)
      continue
    const savedAt = Number(cart.savedAt ?? 0)
    if (maxAge > 0 && savedAt > 0 && now - savedAt > maxAge)
      continue

    const lines = Array.isArray(cart.lines) ? cart.lines : []
    let itemCount = 0
    let subtotalCents = 0
    for (const line of lines) {
      const qty = Math.max(0, Math.round(Number(line?.quantity ?? 0)))
      if (qty <= 0)
        continue
      const unit = Math.max(0, Math.round(Number(line?.unitCents ?? 0)))
      const delta = Math.round(Number(line?.modifierDeltaCents ?? 0))
      itemCount += qty
      subtotalCents += Math.max(0, unit + delta) * qty
    }
    if (itemCount <= 0)
      continue

    summaries.push({
      slug,
      businessName: String(cart.businessName ?? '').trim() || slug,
      photo: String(cart.photo ?? ''),
      currency: String(cart.currency ?? 'usd'),
      savedAt,
      itemCount,
      subtotalCents,
      lineSummary: summarizeCartLines(lines),
    })
  }

  return summaries.sort((a, b) => b.savedAt - a.savedAt || a.slug.localeCompare(b.slug))
}

export function totalCartItemCount(carts: Array<Pick<MerchantCartSummary, 'itemCount'>>): number {
  let total = 0
  for (const cart of carts) {
    const count = Number(cart.itemCount ?? 0)
    if (Number.isFinite(count) && count > 0)
      total += count
  }
  return total
}

export function formatStoreNextAvailable(input: {
  openState: 'open' | 'closed' | 'unknown'
  opensInMinutes?: number | null
  nextOpenLabel?: string | null
}): string {
  if (input.openState === 'open')
    return ''
  const mins = typeof input.opensInMinutes === 'number' && Number.isFinite(input.opensInMinutes)
    ? Math.round(input.opensInMinutes)
    : null
  if (mins !== null && mins > 0 && mins <= 90)
    return `Closed · Available in ${mins} min`
  const nextLabel = String(input.nextOpenLabel ?? '').trim()
  if (nextLabel)
    return `Closed · Available at ${nextLabel}`
  return 'Closed'
}

export type ModifierGroupLayout = 'visual-grid' | 'checkbox-list' | 'radio-list'

export interface PopularModifierPreset {
  rank: number
  orderCount: number
  countLabel: string
  summary: string
  choices: Record<number, number[]>
}

export interface CrossSellGroups<TItem extends CatalogItem = CatalogItem> {
  sides: TItem[]
  desserts: TItem[]
  moreToExplore: TItem[]
}

export function classifyModifierGroupLayout(group: Pick<ModifierGroup, 'min' | 'max' | 'options'> & { name?: string, layout?: ModifierGroupLayout }): ModifierGroupLayout {
  if (group.layout)
    return group.layout
  if (group.min >= 1 && group.max === 1)
    return 'radio-list'

  const opts = (group.options ?? []) as Array<ModifierOption & { photo?: string | null }>
  const removalLike = opts.length > 0 && opts.every(o => /^(?:no|without|remove|omit|hold)\b/i.test(o.name.trim()))
  if (removalLike)
    return 'checkbox-list'

  const hasVisualPhotos = opts.filter(o => Boolean(o.photo)).length >= Math.min(3, opts.length)
  const hasPricedAddons = opts.some(o => o.priceDeltaCents > 0)
  if (group.max > 1 && opts.length >= 3 && (hasVisualPhotos || hasPricedAddons))
    return 'visual-grid'

  return group.max === 1 ? 'radio-list' : 'checkbox-list'
}

export function formatPopularPresetCount(count: number): string {
  const n = Math.max(0, Math.round(Number(count) || 0))
  if (n >= 100)
    return `${Math.floor(n / 50) * 50}+ people`
  if (n >= 50)
    return '50+ people'
  if (n >= 20)
    return '20+ people'
  if (n >= 10)
    return '10+ people'
  return `${Math.max(1, n)} ${n === 1 ? 'person' : 'people'}`
}

export function rankPopularModifierPresets(
  item: Pick<CatalogItem, 'groups'>,
  historicalModifierSets: Array<{ modifierIds: number[], count?: number }>,
  maxPresets = 3,
): PopularModifierPreset[] {
  const groups = item.groups ?? []
  if (groups.length === 0)
    return []

  const optionById = new Map<number, { groupId: number, name: string }>()
  for (const group of groups) {
    for (const option of group.options)
      optionById.set(option.id, { groupId: group.id, name: option.name })
  }

  const buckets = new Map<string, { ids: number[], count: number }>()
  for (const entry of historicalModifierSets) {
    const validIds = [...new Set((entry.modifierIds ?? []).filter(id => optionById.has(id)))].sort((a, b) => a - b)
    if (validIds.length === 0)
      continue
    const key = validIds.join(',')
    const add = Math.max(1, Math.round(Number(entry.count ?? 1)))
    const current = buckets.get(key)
    if (current)
      current.count += add
    else
      buckets.set(key, { ids: validIds, count: add })
  }

  const ranked = [...buckets.values()]
    .sort((a, b) => b.count - a.count || a.ids.length - b.ids.length)
    .slice(0, Math.max(1, maxPresets))

  return ranked.map((bucket, idx) => {
    const choices: Record<number, number[]> = {}
    for (const group of groups)
      choices[group.id] = []
    const names: string[] = []
    for (const id of bucket.ids) {
      const info = optionById.get(id)
      if (!info)
        continue
      choices[info.groupId] = [...(choices[info.groupId] ?? []), id]
      names.push(info.name)
    }
    return {
      rank: idx + 1,
      orderCount: bucket.count,
      countLabel: formatPopularPresetCount(bucket.count),
      summary: names.slice(0, 3).join(', '),
      choices,
    }
  })
}

export function applyModifierPreset(
  item: Pick<CatalogItem, 'groups'>,
  preset: Pick<PopularModifierPreset, 'choices'>,
): Record<number, number[]> {
  const base = defaultModifierChoices(item)
  for (const group of item.groups ?? []) {
    const picked = preset.choices[group.id]
    if (Array.isArray(picked) && picked.length > 0)
      base[group.id] = picked.slice(0, Math.max(1, group.max))
  }
  return base
}

export function selectCrossSellGroups<TItem extends CatalogItem & { popular?: boolean }>(
  sections: Array<{ name: string, items: TItem[] }>,
  currentItemId: number,
  limits: { sides?: number, desserts?: number, explore?: number } = {},
): CrossSellGroups<TItem> {
  const maxSides = limits.sides ?? 4
  const maxDesserts = limits.desserts ?? 4
  const maxExplore = limits.explore ?? 8
  const sides: TItem[] = []
  const desserts: TItem[] = []
  const explore: TItem[] = []
  const used = new Set<number>([currentItemId])

  const sidePattern = /\b(side|sides|fries|potato|rice|beans|salad|soup|bread|chips|guac|salsa|appetizer|starter|bacon)\b/i
  const dessertPattern = /\b(dessert|desserts|sweet|sweets|pastry|pastries|bakery|cake|cookie|muffin|croissant|brownie|churro|ice cream|pie|tart|donut)\b/i

  for (const section of sections) {
    const secName = String(section.name ?? '')
    for (const item of section.items) {
      if (used.has(item.id))
        continue
      const hay = `${secName} ${item.name}`
      if (dessertPattern.test(hay) && desserts.length < maxDesserts) {
        desserts.push(item)
        used.add(item.id)
      }
      else if (sidePattern.test(hay) && sides.length < maxSides) {
        sides.push(item)
        used.add(item.id)
      }
    }
  }

  for (const section of sections) {
    for (const item of section.items) {
      if (used.has(item.id) || explore.length >= maxExplore)
        continue
      explore.push(item)
      used.add(item.id)
    }
  }

  const byPop = (a: TItem, b: TItem) => Number(Boolean(b.popular)) - Number(Boolean(a.popular))
  sides.sort(byPop)
  desserts.sort(byPop)
  explore.sort(byPop)

  return { sides, desserts, moreToExplore: explore }
}

export interface ModifierGroupProgress {
  selectedCount: number
  min: number
  max: number
  required: boolean
  satisfied: boolean
  remainingToMin: number
  atMax: boolean
}

export function modifierGroupProgress(
  group: Pick<ModifierGroup, 'min' | 'max'>,
  chosenIds: readonly number[] | undefined,
): ModifierGroupProgress {
  const selectedCount = Array.isArray(chosenIds) ? chosenIds.length : 0
  const min = Math.max(0, Math.round(Number(group.min) || 0))
  const max = Math.max(1, Math.round(Number(group.max) || 1))
  const required = min > 0
  const satisfied = selectedCount >= min
  return {
    selectedCount,
    min,
    max,
    required,
    satisfied,
    remainingToMin: Math.max(0, min - selectedCount),
    atMax: max > 1 && selectedCount >= max,
  }
}

export interface ReservationLinkState {
  partySize: number
  dayOffset: number
}

export function buildReservationQuery(state: Partial<ReservationLinkState>): string {
  const party = Math.max(1, Math.min(20, Math.round(Number(state.partySize) || 2)))
  const day = Math.max(0, Math.min(14, Math.round(Number(state.dayOffset) || 0)))
  return `mode=dineout&party=${party}&day=${day}`
}

export function parseReservationQuery(input: { party?: string | number | null, day?: string | number | null }): ReservationLinkState {
  const rawParty = Number(input.party)
  const rawDay = Number(input.day)
  return {
    partySize: Number.isFinite(rawParty) && rawParty >= 1 && rawParty <= 20 ? Math.round(rawParty) : 2,
    dayOffset: Number.isFinite(rawDay) && rawDay >= 0 && rawDay <= 14 ? Math.round(rawDay) : 0,
  }
}

export function filterUpcomingReservations<T extends { status?: string, reservedDate?: string }>(
  reservations: readonly T[],
  todayIso?: string,
): T[] {
  const cutoff = (todayIso ?? new Date().toISOString().slice(0, 10)).slice(0, 10)
  return reservations.filter((r) => {
    const status = String(r.status ?? '').toLowerCase()
    if (status === 'cancelled' || status === 'canceled' || status === 'completed' || status === 'no_show')
      return false
    const date = String(r.reservedDate ?? '').slice(0, 10)
    return !date || date >= cutoff
  })
}
