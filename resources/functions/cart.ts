import type { CheckoutPromo } from '../../app/Actions/Merchant/promos'
import type { OrderTimes } from '../../app/Actions/Order/order-times'
import { arrivalWindow, firstEstimateMinutes } from '@stacksjs/commerce/arrival'
import {
  calculateDistanceDeliveryFee as deliveryFee,
  DEFAULT_PRIORITY_FEE_CENTS,
} from '@stacksjs/commerce/marketplace-pricing'
import {
  buildConfiguredLine as basketLine,
  configuredLineCents as basketLineCents,
  parseMoneyTextToCents as centsFrom,
  configuredSelectionCents as configuredCents,
  defaultModifierChoices as defaultChoices,
  firstUnansweredModifierGroup,
  indexCatalogItems as menuItems,
  toggleModifierChoice as toggledChoices,
} from '@stacksjs/commerce/modifiers'
import {
  applyModifierPreset,
  modifierGroupProgress,
  selectCrossSellGroups,
} from '../lib/commerce-extensions'
import { evaluateLineOffer, selectOffersForYou } from '../lib/order-offers'
import { clockLabel, dayChip, orderDayLabel, orderSlotLabel, timeWindowLabel } from '../lib/order-time'
import { uploadPhoto } from '../lib/order-photos'
import { apiGet, money, send } from './session'

const PRIORITY_FEE_CENTS: number = Number(DEFAULT_PRIORITY_FEE_CENTS)

/**
 * Ordering, on the restaurant's own page.
 *
 * This used to be a separate screen at `/order?business=<slug>`: you read a
 * menu on one page, then followed a link to a second copy of the same menu to
 * actually order from it. Two renderings of one list, one of them behind a
 * query string, and nothing on the first one you could press.
 *
 * So the menu on the place page is the menu you order from. The rows are
 * server-rendered - they are the same rows a reader and a search engine see -
 * and this module adds the parts that only make sense once somebody is
 * choosing: quantities, modifier groups, a note to the kitchen, and the basket
 * itself, which lives in a drawer rather than a column so the menu keeps the
 * width it was designed for.
 *
 * As with `placeHandlers`, the signals are declared by the page and passed in.
 * stx builds a page's setup from the signal declarations it can see in that
 * page's own script; a signal returned from a factory and destructured is
 * invisible to it, and every binding on the page then silently does nothing.
 *
 * Every price shown comes from the server. `/api/orders/quote` runs the same
 * `priceOrder` that placement runs, so the total somebody agrees to and the
 * total they are charged cannot drift apart. Nothing here adds up a bill.
 */

/**
 * Where a basket waits between visits.
 *
 * Keyed by slug, because two restaurants are two baskets: half an order from
 * one appearing under another's name is worse than having lost it.
 */
const CART_KEY_PREFIX = 'tipami.cart.'

/**
 * How long a basket is worth keeping.
 *
 * A basket is an intention to eat, and an intention has a shelf life. A
 * three-day-old one, priced off a menu that has since changed, is worse than
 * an empty one: it looks like a decision somebody made, and they did not make
 * this one. A day covers the walk home and the following morning, which is as
 * far as the intention usually survives anyway.
 */
const CART_MAX_AGE_MS = 24 * 60 * 60 * 1000

interface StoredBasket {
  savedAt: number
  lines: any[]
  placementKey?: string
  attemptPending?: boolean
  scheduledFor?: string
}

export interface CartSignals {
  slug: string
  /** The menu as the API gives it: modifier groups, allergens, defaults. */
  menu: any
  /** Chosen lines, in the order they were added. */
  cart: any
  cartOpen: any
  /** The item being configured, or null. See `openItem`. */
  config: any
  /** Fulfilment, tip, address and the note for the whole order. */
  checkout: any
  addresses: any
  quote: any
  placed: any
  cartError: any
  /**
   * Where in the checkout the buyer is: the step, the open sheet and what is
   * being typed into it, and the seconds left on the review. See `newFlow`.
   */
  flow: any
  /**
   * Photographs of the door, chosen at checkout: `DoorPhoto[]`. They are sent
   * once there is an order to attach them to. A page with no checkout of its
   * own leaves this out.
   */
  doorPhotos?: any
}

/** A photograph the buyer picked before the order exists: the file, and a way to show it. */
export interface DoorPhoto {
  id: string
  file: Blob
  src: string
}

/** As many as an order keeps of one kind (`PHOTOS_PER_KIND` on the server). */
export const MAX_DOOR_PHOTOS = 4

/**
 * Somewhere else the basket is kept, when it is not this browser's alone.
 *
 * The seam for a group order (see `group-order.ts`). A basket that is one
 * person's part of a group is written to the group, where the others can see
 * it, and the person who started the group checks out everybody's lines by
 * naming the group. Everything else about the basket stays as it is here.
 */
export interface BasketStore {
  /** Whether the basket is being kept elsewhere right now. */
  active: () => boolean
  /** Whether this person adds to somebody else's order, and so never checks out. */
  guest: () => boolean
  /** Keep these lines. Called wherever the basket would be written to storage. */
  save: (lines: any[]) => void
  /** How many lines the whole order holds, for deciding whether there is anything to price. */
  size: () => number
  /** What the checkout request carries in place of this browser's own lines. */
  request: () => Record<string, unknown>
  /** The order was placed, or refused for a reason the store should look at. */
  settled: () => void
}

/** The steps of a checkout, in the order they are walked. */
export type CheckoutStep = 'cart' | 'addons' | 'checkout' | 'tip' | 'review'

/** A sheet that slides over the checkout to edit one thing. Empty when none is open. */
export type CheckoutSheet = '' | 'note' | 'gift' | 'instructions' | 'schedule' | 'tip' | 'promo' | 'pins' | 'payment'

/** The pins a buyer may place for the courier. */
export type PinKind = 'dropoff' | 'entrance' | 'parking'

interface PinPoint { latitude: number, longitude: number }

/** The flow signal's starting value, declared by the page and by the tests alike. */
export function newFlow() {
  return {
    step: 'cart' as CheckoutStep,
    sheet: '' as CheckoutSheet,
    /** What a sheet's text field holds until it is saved. */
    draft: '',
    draftOption: 'door',
    draftPhone: '',
    /** Who a gift is for, while the gift sheet is open. */
    draftGiftTo: '',
    draftDay: '',
    draftSlot: '',
    draftError: '',
    /** Which pin the editor is moving, and where each has been put so far. */
    pinKind: 'dropoff' as PinKind,
    draftPins: { dropoff: null, entrance: null, parking: null } as Record<PinKind, PinPoint | null>,
    summaryOpen: false,
    /** Seconds until a reviewed order sends itself. Zero when no review is running. */
    countdown: 0,
    /** The add-ons offered on the way to checkout, fixed when the step opens. */
    addonIds: [] as number[],
    addonsSeen: false,
    /** The codes the restaurant lists at checkout, fetched when the promo sheet first opens. */
    promos: [] as CheckoutPromo[],
  }
}

/** How long a buyer has to say "wait" before a reviewed order is sent. */
export const REVIEW_SECONDS = 5

export const TIP_PERCENTS = [10, 15, 20, 25]

const NO_PINS: Record<PinKind, PinPoint | null> = { dropoff: null, entrance: null, parking: null }

/** The tip for the kitchen that one tap adds. A fixed, small amount: it is a thank-you, not a second bill. */
export const STORE_TIP_CENTS = 200

/* ------------------------------------------------------------ a basket -- */

/*
 * The parts of a basket that need no page.
 *
 * A dish is chosen, configured and turned into a line the same way wherever
 * that happens: on the restaurant's page before an order exists, and on the
 * tracking page when something is added to one already placed
 * (see order-changes.ts). So the rules are here once, as functions of the menu
 * and the choices, and `cartHandlers` below is one of two callers.
 */

/** Pure basket, modifier selection, and line-total helpers delegated to `@stacksjs/commerce/modifiers`. */
export {
  basketLine,
  basketLineCents,
  centsFrom,
  configuredCents,
  defaultChoices,
  menuItems,
  toggledChoices,
}

export function unansweredGroup(item: any, choices: Record<number, number[]>): any | null {
  return firstUnansweredModifierGroup(item, choices)
}

/** The lines as the server takes them: what was chosen, and nothing about what it costs. */
export function requestLines(lines: any[]): Array<Record<string, unknown>> {
  return lines.map((line: any) => ({
    productId: line.productId,
    quantity: line.quantity,
    modifierIds: line.modifierIds,
    notes: line.notes,
  }))
}

/** Whether a group must be answered, and how many it takes. */
export function groupRuleLabel(group: any, say: (key: string, english: string) => string): string {
  const rule = group.min > 0
    ? say('checkout.group_required', 'required')
    : say('checkout.group_optional', 'optional')

  if (!(group.max > 1))
    return rule

  return rule + say('checkout.group_up_to', ', up to {max}').replace('{max}', group.max)
}

/** What an option adds, when it adds anything. */
export function optionPriceLabel(option: any, price: (cents: number) => string): string {
  if (!option.priceDeltaCents)
    return ''

  return (option.priceDeltaCents > 0 ? ' +' : ' ') + price(option.priceDeltaCents)
}

export function cartHandlers(page: CartSignals) {
  const { slug } = page
  const search = new URLSearchParams(globalThis.location?.search)
  const tableCode = search.get('table') ?? ''
  const tabId = Number(search.get('tab'))
  const tableOrder = Boolean(tableCode) && Number.isSafeInteger(tabId) && tabId > 0

  /*
   * The words this module writes, in the language the server served.
   *
   * The English text is the second argument rather than a fallback to the key,
   * so a string no page carries reads as English rather than as its own name.
   */
  function say(key: string, english: string): string {
    const tipami = (globalThis as any).Tipami

    return tipami && tipami.t ? tipami.t(key, english) : english
  }

  /** Update one field of a grouped signal, keeping the rest. */
  function patch(signal: any, field: string, value: unknown): void {
    signal.set({ ...signal(), [field]: value })
  }

  let quoteVersion = 0
  let menuTimeVersion = 0
  let addressVersion = 0
  let orderTimesLoaded = false
  let orderTimesRequest: Promise<void> | null = null
  let placementKey: string | null = null
  let attemptRequest: Record<string, unknown> | null = null

  function setCheckout(field: string, value: unknown): void {
    if (field === 'addressLine' || field === 'addressCity' || field === 'addressPostalCode') {
      addressVersion += 1
      page.checkout.set({ ...page.checkout(), [field]: value, address: null, pins: NO_PINS, addressError: '', addressUnavailable: false, addressBusy: false })
      void refreshQuote()
      return
    }
    patch(page.checkout, field, value)
  }
  const setConfig = (field: string, value: unknown) => patch(page.config, field, value)

  function currency(): string {
    return page.menu() ? page.menu().business.currency : 'usd'
  }

  /** A price, in the currency this business trades in. */
  function price(cents: number): string {
    return money(cents, currency())
  }

  /*
   * Every item on the menu, by id.
   *
   * The rows on the page are rendered from the server's view model, which
   * carries a name, a price and a photograph - enough to read. Ordering needs
   * the parts a reader does not see: modifier groups, their minimums and
   * maximums, and the allergens. Those come from the menu API, which is
   * fetched once when the page loads, and this is how a row's id finds them.
   */
  function itemsById(): Map<number, any> {
    return menuItems(page.menu())
  }

  function itemById(id: number): any {
    return itemsById().get(Number(id)) ?? null
  }

  async function loadMenu(): Promise<void> {
    const response = await fetch(`/api/businesses/${encodeURIComponent(slug)}/menu`)

    if (!response.ok)
      return

    const { data } = await response.json()

    page.menu.set(data)

    /*
     * Start on whichever way of getting the food this place actually offers.
     * Defaulting to pickup at a delivery-only kitchen would show an address
     * field to nobody and hide it from everybody who needs it.
     */
    const fulfilment = data.business.offersPickup ? 'pickup' : 'delivery'
    setCheckout('fulfilment', tableOrder ? 'dine_in' : fulfilment)
  }

  function hasTimedItems(): boolean {
    return page.menu()?.sections.some((section: any) => section.items.some((item: any) => item.timed)) ?? false
  }

  function menuCanSchedule(): boolean {
    const business = page.menu()?.business
    return Boolean(!tableOrder && business && !business.ordersPaused
      && (business.offersPickup || business.offersDelivery) && hasTimedItems())
  }

  function itemCanBeAdded(id: number): boolean {
    const item = itemById(id)
    const draft = page.checkout()
    return Boolean(item && item.availableAtMenuTime !== false
      && (!item.timed || (!draft.menuTimingLoading && !draft.menuTimingFailed)))
  }

  function unavailableItemInCart(): boolean {
    return page.cart().some((line: any) => itemById(line.productId)?.availableAtMenuTime === false)
  }

  async function refreshMenuTime(force = false): Promise<void> {
    if (!force && !hasTimedItems())
      return

    const version = ++menuTimeVersion
    const scheduledFor = page.checkout().scheduledFor
    const query = scheduledFor ? '?' + new URLSearchParams({ scheduledFor }) : ''
    patch(page.checkout, 'menuTimingLoading', true)
    try {
      const response = await fetch(`/api/businesses/${encodeURIComponent(slug)}/menu${query}`)
      if (!response.ok)
        throw new Error('Menu availability failed')

      const { data } = await response.json()
      if (version === menuTimeVersion) {
        page.menu.set(data)
        patch(page.checkout, 'menuTimingFailed', false)
      }
    }
    catch {
      if (version === menuTimeVersion)
        patch(page.checkout, 'menuTimingFailed', true)
    }
    finally {
      if (version === menuTimeVersion)
        patch(page.checkout, 'menuTimingLoading', false)
    }
  }

  async function updateMenuAndQuote(): Promise<void> {
    page.quote.set(null)
    await refreshMenuTime()
    void refreshQuote()
  }

  async function loadAddresses(): Promise<void> {
    const response = await apiGet('/api/addresses').catch(() => null)

    if (!response?.ok)
      return

    const { data } = await response.json()

    const market = page.menu()?.business.market
    const available = data.filter((address: any) => !address.verifiedMarket || address.verifiedMarket === market)
    page.addresses.set(available)

    // Somebody with one address should never be asked to pick it.
    const preferred = available.find((address: any) => address.verifiedMarket === market)
      ?? available.find((address: any) => address.isDefault) ?? available[0]

    if (preferred && addressVersion === 0 && !page.checkout().addressLine.trim())
      chooseAddress(preferred)
  }

  /* ------------------------------------------------------------- keeping -- */

  /*
   * The basket, kept where a reload cannot reach it.
   *
   * It used to live only in the page: `const cart = state([])`, declared by
   * every generated place page, emptied by the first refresh or by following
   * a link to the reviews and coming back. Nothing said so - the drawer just
   * opened onto nothing, as if the last ten minutes had not happened.
   *
   * Store the draft key before checkout so a refresh can check its result.
   * Delivery confirmation and payment details stay out of browser storage.
   */

  function cartKey(): string {
    return tableOrder ? `${CART_KEY_PREFIX}${slug}.tab.${tabId}` : CART_KEY_PREFIX + slug
  }

  /* ---- the group-order seam: see `BasketStore` ---- */
  let basketStore: BasketStore | null = null

  function useBasketStore(store: BasketStore | null): void {
    basketStore = store
  }

  /** Lines as a store kept them, read against the menu like a restored basket. */
  function basketFrom(stored: any[]): any[] {
    const index = itemsById()
    return stored.map(line => [index.get(Number(line.productId)), line] as const)
      .filter(([item]) => Boolean(item))
      .map(([item, line]) => relineFrom(item, line))
  }

  /** How many lines there are to price: this basket's, or the whole group's. */
  function basketSize(): number {
    return basketStore?.active() ? basketStore.size() : page.cart().length
  }
  /* ---- end of the seam's own functions ---- */

  function remember(lines: any[]): void {
    if (lines.length > 0)
      placementKey ??= crypto.randomUUID()

    // Group seam: the group keeps the lines. A placement attempt is still
    // written here as well, since recovering it after a reload reads this copy.
    if (basketStore?.active()) {
      basketStore.save(lines)
      if (!page.checkout().attemptPending)
        return
    }

    try {
      if (lines.length === 0 && !page.checkout().attemptPending) {
        forget()
        placementKey = null
        return
      }

      const biz = page.menu()?.business
      localStorage.setItem(cartKey(), JSON.stringify({
        savedAt: Date.now(),
        businessName: biz?.name || slug,
        photo: biz?.photo || '',
        currency: biz?.currency || 'usd',
        lines,
        placementKey,
        attemptPending: Boolean(page.checkout().attemptPending),
        ...(page.checkout().scheduledFor ? { scheduledFor: page.checkout().scheduledFor } : {}),
      }))
      globalThis.dispatchEvent?.(new Event('tipami:cart-changed'))
    }
    catch {
      // The current page still has its draft and placement attempt in memory.
    }
  }

  function forget(): void {
    try {
      localStorage.removeItem(cartKey())
      globalThis.dispatchEvent?.(new Event('tipami:cart-changed'))
    }
    catch {}
  }

  /** Set the basket, and keep the written copy in step with it. */
  function setCart(lines: any[]): void {
    page.cart.set(lines)
    remember(lines)
  }

  function editCart(lines: any[]): void {
    if (page.checkout().placing || page.checkout().attemptPending)
      return

    setCart(lines)
    void refreshQuote()
  }

  function storedBasket(): StoredBasket | null {
    try {
      const raw = localStorage.getItem(cartKey())
      if (!raw)
        return null

      const stored = JSON.parse(raw)
      const savedAt = Number(stored?.savedAt)
      if (!Array.isArray(stored?.lines) || !(savedAt > 0) || (!stored.attemptPending && Date.now() - savedAt > CART_MAX_AGE_MS)) {
        forget()
        return null
      }

      return stored
    }
    catch {
      forget()
      return null
    }
  }

  /**
   * One stored line, read again against the menu as it stands today.
   *
   * The name, the photograph and the unit price come from the menu rather
   * than from the copy saved with the line, and an option that has since come
   * off the item goes with it. What the basket shows has to be what the
   * server would price, and the server prices from the menu it has.
   */
  function relineFrom(item: any, line: any): any {
    const wanted = (Array.isArray(line.modifierIds) ? line.modifierIds : []).map(Number)
    const modifierIds: number[] = []
    const labels: string[] = []

    for (const group of item.groups ?? []) {
      for (const option of group.options) {
        if (wanted.includes(option.id)) {
          modifierIds.push(option.id)
          labels.push(option.name)
        }
      }
    }

    return {
      productId: item.id,
      name: item.name,
      photo: item.photo,
      photoBlur: item.photoBlur,
      unitCents: item.priceCents,
      quantity: Math.max(1, Math.min(50, Math.floor(Number(line.quantity)) || 1)),
      modifierIds,
      labels,
      notes: String(line.notes ?? '').slice(0, 300),
    }
  }

  /**
   * Put the basket back.
   *
   * Only once the menu has answered: a row's price and its steppers are read
   * through `itemById`, so restoring first would put lines on the screen that
   * cannot say what they cost or be added to.
   *
   * A dish that has come off the menu is dropped rather than kept, and the
   * rest of the basket survives it. The alternative - refusing the whole
   * basket over one delisted side - throws away more than the kitchen did.
   * Whatever is left is re-quoted, so the total under it is today's.
   */
  function restoreCart(): void {
    if (!page.menu() || page.cart().length > 0)
      return

    const stored = storedBasket()

    if (!stored)
      return

    const index = itemsById()
    const lines: any[] = []

    for (const line of stored.lines) {
      const item = index.get(Number(line.productId))

      if (item)
        lines.push(relineFrom(item, line))
    }

    placementKey = typeof stored.placementKey === 'string' ? stored.placementKey : null
    if (stored.attemptPending && placementKey) {
      patch(page.checkout, 'attemptPending', true)
      page.cart.set(lines)
      return
    }

    if (!tableOrder && typeof stored.scheduledFor === 'string' && stored.scheduledFor) {
      patch(page.checkout, 'scheduledFor', stored.scheduledFor)
    }
    editCart(lines)
    if (search.get('openCart') === '1' && lines.length > 0)
      page.cartOpen.set(true)
  }

  /* ---------------------------------------------------------------- rows -- */

  /**
   * How many of this dish are in the basket, across every line of it.
   *
   * A margherita with olives and one without are two lines - they are two
   * different things to cook - but the row on the menu is one row, and the
   * number on it is the answer to "how many of these am I getting".
   */
  function qtyOf(id: number): number {
    return page.cart()
      .filter((line: any) => line.productId === Number(id))
      .reduce((total: number, line: any) => total + line.quantity, 0)
  }

  /**
   * The plus button on a menu row.
   *
   * An item with choices to make opens the drawer instead of going straight
   * in: adding a pizza that needs a size picked would put a line in the basket
   * that the server refuses at placement, and the refusal would arrive at the
   * end, on the order, rather than at the row that caused it.
   *
   * An item already in the basket takes the shortcut even when it has groups,
   * because the choices have already been made once and repeating the drawer
   * to say "the same again" is the slower answer to the more common question.
   */
  function addOne(id: number): void {
    if (page.checkout().attemptPending) {
      openCart()
      return
    }
    if (page.checkout().placing)
      return

    const item = itemById(id)

    if (!itemCanBeAdded(id))
      return

    const existing = lastLineFor(id)

    if (existing >= 0) {
      setLineQuantity(existing, page.cart()[existing].quantity + 1)
      return
    }

    if ((item.groups ?? []).length > 0) {
      openItem(id)
      return
    }

    addLine(item, 1, defaultChoices(item), '')
  }

  /**
   * The minus button.
   *
   * Takes one off the most recently added line of that dish rather than the
   * first, so pressing plus and then minus undoes what was just done instead
   * of quietly editing a different line configured some other way.
   */
  function removeOne(id: number): void {
    const index = lastLineFor(id)

    if (index < 0)
      return

    const line = page.cart()[index]

    if (line.quantity > 1)
      setLineQuantity(index, line.quantity - 1)
    else
      removeLine(index)
  }

  function lastLineFor(id: number): number {
    const lines = page.cart()

    for (let index = lines.length - 1; index >= 0; index--) {
      if (lines[index].productId === Number(id))
        return index
    }

    return -1
  }

  /* ------------------------------------------------------------- the item -- */

  /**
   * Open one dish to configure it.
   *
   * The drawer is built from a copy of the choices rather than editing the
   * basket in place: somebody who opens an item, changes their mind about the
   * toppings and closes it again has not ordered anything, and should not have
   * changed anything either.
   */
  function openItem(id: number): void {
    const item = itemById(id)

    if (!item)
      return

    page.config.set({
      item,
      quantity: 1,
      choices: defaultChoices(item),
      note: '',
      error: '',
    })
  }

  function closeItem(): void {
    page.config.set(null)
  }

  function chosenIn(groupId: number, optionId: number): boolean {
    const config = page.config()

    if (!config)
      return false

    return (config.choices[groupId] ?? []).includes(optionId)
  }

  /** Tick or untick one option, within the group's own rules. See `toggledChoices`. */
  function toggleChoice(group: any, optionId: number): void {
    const config = page.config()

    if (!config)
      return

    const next = toggledChoices(group, config.choices[group.id] ?? [], optionId)

    if (next)
      page.config.set({ ...config, choices: { ...config.choices, [group.id]: next }, error: '' })
  }

  /** Apply one of the "Most popular" preset combinations to the open dish drawer. */
  function applyPreset(preset: { choices: Record<number, number[]> }): void {
    const config = page.config()
    if (!config)
      return
    page.config.set({ ...config, choices: applyModifierPreset(config.item, preset), error: '' })
  }

  /** Live completion & count progress for one modifier group in the open dish drawer. */
  function groupProgress(group: any) {
    const config = page.config()
    return modifierGroupProgress(group, config?.choices?.[group.id])
  }

  /** First unanswered required modifier group on the currently open dish, if any. */
  function firstMissingGroup(): any | null {
    const config = page.config()
    if (!config)
      return null
    return unansweredGroup(config.item, config.choices)
  }

  /** Check whether the current dish drawer selections match a popular preset. */
  function isPresetActive(preset: { choices: Record<number, number[]> }): boolean {
    const config = page.config()
    if (!config)
      return false
    const entries = Object.entries(preset.choices)
    if (entries.length === 0)
      return false
    return entries.every(([gid, ids]) => {
      const current = [...(config.choices[Number(gid)] ?? [])].sort((a, b) => a - b)
      const target = [...ids].sort((a, b) => a - b)
      return target.length === 0 || (current.length === target.length && current.every((v, idx) => v === target[idx]))
    })
  }

  /** Cross-sell sides, desserts, and more-to-explore items for the open dish drawer. */
  function configCrossSell(): { sides: any[], desserts: any[], moreToExplore: any[] } {
    const config = page.config()
    const currentMenu = page.menu()
    if (!config || !currentMenu?.sections)
      return { sides: [], desserts: [], moreToExplore: [] }
    return selectCrossSellGroups(currentMenu.sections, config.item.id, { sides: 4, desserts: 4, explore: 6 })
  }

  /** Quick-add a complementary side/dessert/explore dish directly from inside the dish drawer. */
  function quickAddCrossSell(itemId: number): void {
    const item = itemById(itemId)
    if (!item || !itemCanBeAdded(itemId))
      return
    const defaults = defaultChoices(item)
    if (unansweredGroup(item, defaults)) {
      openItem(itemId)
      return
    }
    addLine(item, 1, defaults, '')
  }

  /** Decrement or remove one unit of a cross-sell side/dessert directly from inside the dish drawer. */
  function quickRemoveCrossSell(itemId: number): void {
    removeOne(itemId)
  }

  function setConfigQuantity(quantity: number): void {
    setConfig('quantity', Math.max(1, Math.min(50, quantity)))
  }

  /**
   * What one of these costs as currently configured.
   *
   * Shown on the drawer's button so the price moves as options are ticked. It
   * is not what anybody is charged: the quote endpoint prices the order, and
   * this is only the number on the button that made them press it.
   */
  function configPriceCents(): number {
    return configuredCents(page.config())
  }

  function configPrice(): string {
    return price(configPriceCents())
  }

  /** Add what the drawer is showing, if every required group has an answer. */
  function addConfigured(): void {
    const config = page.config()

    if (!config || !itemCanBeAdded(config.item.id))
      return

    const unanswered = unansweredGroup(config.item, config.choices)
    if (unanswered) {
      setConfig('error', say('cart.group_needs_choice', 'Pick an option for "{group}".').replace('{group}', unanswered.name))
      const el = globalThis.document?.getElementById?.(`dish-group-${unanswered.id}`)
      el?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
      return
    }

    addLine(config.item, config.quantity, config.choices, config.note)
    page.config.set(null)
  }

  /* ------------------------------------------------------------ the basket -- */

  /** Put a line in the basket. See `basketLine` for what a line carries. */
  function addLine(item: any, quantity: number, choices: Record<number, number[]>, note: string): void {
    editCart([...page.cart(), basketLine(item, quantity, choices, note)])
  }

  function setLineQuantity(index: number, quantity: number): void {
    const line = page.cart()[index]
    if (!line || (quantity > line.quantity && !itemCanBeAdded(line.productId)))
      return
    if (quantity < 1) {
      removeLine(index)
      return
    }

    editCart(page.cart().map((line: any, position: number) =>
      position === index ? { ...line, quantity: Math.min(50, quantity) } : line))
  }

  function setLineNote(index: number, note: string): void {
    if (!page.checkout().placing && !page.checkout().attemptPending) {
      setCart(page.cart().map((line: any, position: number) =>
        position === index ? { ...line, notes: note.slice(0, 300) } : line))
    }
  }

  function removeLine(index: number): void {
    editCart(page.cart().filter((_: any, position: number) => position !== index))
  }

  function clearCart(): void {
    editCart([])
  }

  function openCart(): void {
    page.placed.set(null)
    setFlow({ step: 'cart', sheet: '', countdown: 0 })
    page.cartOpen.set(true)
    if (!page.checkout().placing && !page.checkout().attemptPending)
      void reloadCheckoutTimes()
  }

  function closeCart(): void {
    // A review left running behind a closed drawer would place an order nobody
    // is looking at.
    stopCountdown()
    setFlow({ sheet: '', countdown: 0, step: page.flow().step === 'review' ? 'checkout' : page.flow().step })
    page.cartOpen.set(false)
    page.placed.set(null)
  }

  /** What one line costs, for the row in the basket. */
  function linePrice(line: any): string {
    return price(lineCents(line))
  }

  /**
   * The basket's lines added up, for the step before there is a quote.
   *
   * A sum of the row prices above it and nothing more: no fee, no tax. The
   * moment a quote exists the checkout shows the server's figures instead.
   */
  function cartSubtotal(): string {
    return price(page.cart().reduce((sum: number, line: any) => sum + lineCents(line), 0))
  }

  function lineCents(line: any): number {
    return basketLineCents(itemById(line.productId), line)
  }

  /* ---------------------------------------------------------- the checkout -- */

  function setFulfilment(value: string): void {
    // A tip here is the courier's. Nobody carries a pickup, so it has no owner.
    page.checkout.set({ ...page.checkout(), fulfilment: value, ...(value === 'delivery' ? {} : { tipCents: 0, tipPercent: 0, speed: 'standard' }) })
    refreshQuote()
  }

  function setOrderDay(day: string): void {
    page.checkout.set({ ...page.checkout(), orderDay: day, scheduledFor: '', timeError: '' })
    remember(page.cart())
    void updateMenuAndQuote()
  }

  function setOrderTime(slot: string): void {
    page.checkout.set({ ...page.checkout(), scheduledFor: slot, timeError: '' })
    remember(page.cart())
    void updateMenuAndQuote()
  }

  function orderDays(): Array<{ value: string, label: string }> {
    const times: OrderTimes | null = page.checkout().orderTimes
    return times?.days.map(day => ({ value: day.date, label: orderDayLabel(day.slots[0]!, times.timeZone) })) ?? []
  }

  function orderSlots(): Array<{ value: string, label: string }> {
    const { orderTimes, orderDay } = page.checkout() as { orderTimes: OrderTimes | null, orderDay: string }
    const day = orderTimes?.days.find(day => day.date === orderDay)
    return day?.slots.map(slot => ({ value: slot, label: orderSlotLabel(slot, orderTimes!.timeZone) })) ?? []
  }

  async function fetchOrderTimes(): Promise<void> {
    patch(page.checkout, 'timingLoading', true)
    try {
      const response = await fetch(`/api/businesses/${encodeURIComponent(slug)}/order-times`)
      if (!response.ok)
        throw new Error('Order times failed')

      const { data }: { data: OrderTimes | null } = await response.json()
      orderTimesLoaded = true
      const draft = page.checkout()
      const selectedDay = data?.days.find(day => day.date === draft.orderDay || day.slots.includes(draft.scheduledFor))
      const orderDay = selectedDay?.date ?? (data?.state === 'closed' ? data.days[0]?.date ?? '' : '')
      const scheduledFor = selectedDay?.slots.includes(draft.scheduledFor) ? draft.scheduledFor : ''
      page.checkout.set({ ...draft, orderTimes: data, orderDay, scheduledFor, timingFailed: false })
      if ((draft.scheduledFor && !scheduledFor) || (data?.state === 'closed' && !scheduledFor))
        page.quote.set(null)
      if (draft.scheduledFor !== scheduledFor)
        await refreshMenuTime()
    }
    catch {
      patch(page.checkout, 'timingFailed', true)
      page.quote.set(null)
    }
    finally {
      patch(page.checkout, 'timingLoading', false)
    }
  }

  async function refreshOrderTimes(): Promise<void> {
    if (!tableOrder) {
      orderTimesRequest ??= fetchOrderTimes().finally(() => { orderTimesRequest = null })
      await orderTimesRequest
    }
  }

  async function reloadCheckoutTimes(): Promise<void> {
    // Group seam: the host's own basket may be empty while the order is not.
    if (basketSize() === 0) {
      await refreshOrderTimes()
      await refreshMenuTime()
      return
    }
    await refreshQuote(true)
  }

  function setTip(cents: number, percent = 0): void {
    page.checkout.set({ ...page.checkout(), tipCents: Math.max(0, Math.round(cents)), tipPercent: percent })
    refreshQuote()
  }

  function chooseAddress(address: any): void {
    addressVersion += 1
    page.checkout.set({
      ...page.checkout(),
      // Pins belong to the address they were placed on.
      pins: page.checkout().address?.line === address.line ? page.checkout().pins ?? NO_PINS : NO_PINS,
      address: address.verifiedMarket === page.menu()?.business.market && address.verifiedMarket ? address : null,
      addressLine: address.line,
      addressCity: address.city,
      addressPostalCode: address.postalCode,
      addressLabel: address.label ?? page.checkout().addressLabel,
      addressError: '',
      addressUnavailable: false,
      addressBusy: false,
    })

    refreshQuote()
  }

  async function saveAddress(keep: boolean): Promise<void> {
    const draft = page.checkout()
    if (draft.addressBusy || (keep && !draft.address?.confirmationToken))
      return

    const version = ++addressVersion
    page.checkout.set({ ...draft, addressBusy: true, addressError: '', addressUnavailable: false })
    try {
      const response = keep ? await send('/api/addresses', {
        confirmationToken: draft.address.confirmationToken,
        label: draft.addressLabel,
      }) : await send('/api/addresses/confirm', {
        businessSlug: slug,
        line: draft.addressLine,
        city: draft.addressCity,
        postalCode: draft.addressPostalCode,
      })
      const payload = await response.json()
      if (version !== addressVersion)
        return
      if (!response.ok) {
        if (payload.message)
          patch(page.checkout, 'addressError', payload.message)
        else
          patch(page.checkout, 'addressUnavailable', true)
        return
      }
      chooseAddress(payload.data)
      if (keep)
        void loadAddresses()
    }
    catch {
      if (version === addressVersion)
        patch(page.checkout, 'addressUnavailable', true)
    }
    finally {
      if (version === addressVersion)
        patch(page.checkout, 'addressBusy', false)
    }
  }

  /**
   * The address travels with the quote as well as with the order.
   *
   * The delivery fee is worked out from the distance, so quoting without an
   * address and charging with one would move the total at the last step, which
   * is the one moment nobody forgives.
   */
  function deliveryFields(): Record<string, unknown> {
    const checkout = page.checkout()

    if (checkout.fulfilment !== 'delivery')
      return {}

    return {
      deliveryAddressId: checkout.address?.id,
      deliveryAddressToken: checkout.address?.confirmationToken,
      dropoffOption: checkout.dropoffOption === 'hand' ? 'hand' : 'door',
      deliveryInstructions: checkout.instructions ?? '',
      contactPhone: checkout.phone ?? '',
      // A scheduled order is carried at its time; priority is about now.
      deliverySpeed: checkout.speed === 'priority' && !checkout.scheduledFor ? 'priority' : 'standard',
      // Only what was placed. The server keeps a pin if it is near the verified address.
      ...(placedPins() ? { pins: placedPins() } : {}),
    }
  }

  function lines(): Array<Record<string, unknown>> {
    return requestLines(page.cart())
  }

  function walletCreditBalanceLabel(): string {
    return say('checkout.wallet_credit_balance', '{amount} available')
      .replace('{amount}', price(page.quote().walletCreditAvailableCents))
  }

  function walletCreditActionLabel(): string {
    const quote = page.quote()
    return quote.walletCreditAppliedCents
      ? say('checkout.wallet_credit_remove', 'Remove credit')
      : say('checkout.wallet_credit_apply', 'Apply {amount}').replace('{amount}', price(quote.walletCreditUsableCents))
  }

  async function toggleWalletCredit(): Promise<void> {
    const draft = page.checkout()
    const quote = page.quote()
    if (!quote || draft.placing || draft.quoting || draft.timingLoading || draft.attemptPending)
      return
    const cents = quote.walletCreditAppliedCents ? 0 : quote.walletCreditUsableCents
    if (!Number.isSafeInteger(cents) || cents < 0 || cents === (draft.walletCreditCents ?? 0))
      return
    patch(page.checkout, 'walletCreditCents', cents)
    await refreshQuote()
  }

  async function toggleLoyaltyReward(): Promise<void> {
    const draft = page.checkout()
    const quote = page.quote()
    if (!quote?.loyaltyRewardAvailableCents || draft.placing || draft.quoting || draft.timingLoading || draft.attemptPending)
      return
    patch(page.checkout, 'useLoyaltyReward', !quote.loyaltyRewardAppliedCents)
    await refreshQuote()
  }

  function loyaltyRewardLabel(pricing: { loyaltyRewardAppliedCents?: number, loyaltyRewardAvailableCents?: number }): string {
    if (pricing.loyaltyRewardAppliedCents) {
      return say('tipami_features.checkout_loyalty_applied', '{amount} stamp reward applied')
        .replace('{amount}', price(pricing.loyaltyRewardAppliedCents))
    }
    return say('tipami_features.checkout_loyalty_save', 'Save {amount} on this order')
      .replace('{amount}', price(pricing.loyaltyRewardAvailableCents ?? 0))
  }

  function loyaltyRewardActionLabel(): string {
    return page.quote()?.loyaltyRewardAppliedCents
      ? say('tipami_features.checkout_loyalty_remove', 'Remove reward')
      : say('tipami_features.checkout_loyalty_cta', 'Apply reward')
  }

  function walletQuoteRejected(code?: string): boolean {
    return code === 'wallet_credit_amount' || code === 'wallet_checkout_unavailable' || code === 'wallet_card_minimum'
  }

  function checkoutRequest(walletCreditCents: number = page.checkout().walletCreditCents ?? 0): Record<string, unknown> {
    return {
      businessSlug: slug,
      fulfilment: page.checkout().fulfilment,
      scheduledFor: page.checkout().scheduledFor || null,
      deliverySpeed: page.checkout().deliverySpeed === 'priority' ? 'priority' : 'standard',
      autonomousDelivery: Boolean(page.checkout().autonomousDelivery && page.checkout().fulfilment === 'delivery'),
      tipCents: page.checkout().fulfilment === 'delivery' && !page.checkout().autonomousDelivery ? page.checkout().tipCents : 0,
      notes: page.checkout().note,
      giftMessage: page.checkout().gift ?? '',
      giftRecipient: page.checkout().fulfilment === 'delivery' ? page.checkout().giftTo ?? '' : '',
      storeTipCents: page.checkout().storeTip && !tableOrder ? STORE_TIP_CENTS : 0,
      paymentPreference: page.checkout().payment === 'wallet' ? 'wallet' : 'card',
      promoCode: page.checkout().promo ?? '',
      ...(page.checkout().useLoyaltyReward ? { useLoyaltyReward: true } : {}),
      ...(walletCreditCents > 0 ? { walletCreditCents } : {}),
      lines: lines(),
      ...(tableOrder ? { tableCode, tabId } : {}),
      ...deliveryFields(),
      // Group seam: the group is named and the server reads its lines.
      ...(basketStore?.active() ? basketStore.request() : {}),
    }
  }

  function reportCheckoutError(payload: { code?: string, message?: string }, fallback = ''): void {
    if (payload.code === 'order_closed' || payload.code === 'order_time_unavailable') {
      patch(page.checkout, 'timeError', payload.message || fallback)
      if (page.cartOpen())
        void refreshOrderTimes()
      return
    }
    if (payload.code === 'address_unconfirmed' || payload.code === 'address_outside_delivery') {
      page.checkout.set({
        ...page.checkout(),
        address: payload.code === 'address_unconfirmed' ? null : page.checkout().address,
        addressError: payload.message || fallback,
      })
      return
    }
    if (payload.code === 'promo_invalid') {
      // The code comes off and the reason stays, so the total shown is one
      // the server would charge and the buyer knows why it went back up.
      page.checkout.set({ ...page.checkout(), promo: '', promoError: payload.message || fallback })
      void refreshQuote()
      return
    }
    if (payload.code === 'loyalty_reward_unavailable') {
      patch(page.checkout, 'useLoyaltyReward', false)
      void refreshQuote(false, payload.message || fallback)
      return
    }
    if (payload.code === 'group_unavailable')
      basketStore?.settled()
    if (payload.code === 'menu_item_time_unavailable')
      void refreshMenuTime(true)
    page.cartError.set(payload.message || fallback)
  }

  async function refreshQuote(reloadTimes = false, notice = ''): Promise<void> {
    if (page.checkout().attemptPending)
      return

    const version = ++quoteVersion
    if (page.flow().step === 'review') {
      stopCountdown()
      setFlow({ step: 'checkout', countdown: 0 })
    }
    patch(page.checkout, 'quoting', true)
    page.cartError.set('')

    if ((reloadTimes || !orderTimesLoaded) && basketSize() > 0)
      await refreshOrderTimes()
    if (reloadTimes && version === quoteVersion)
      await refreshMenuTime()
    if (version !== quoteVersion)
      return

    const draft = page.checkout()
    const needsTime = !tableOrder && (draft.timingLoading || draft.timingFailed
      || (!draft.scheduledFor && (draft.orderDay || draft.orderTimes?.state === 'closed')))
    // Group seam: a guest's lines are priced when the host checks out, not here.
    const empty = basketSize() === 0
    if (empty || basketStore?.guest() || needsTime || draft.menuTimingLoading || (draft.fulfilment === 'delivery' && !draft.address)) {
      page.quote.set(null)
      page.checkout.set({ ...page.checkout(), quoting: false, ...(empty ? { walletCreditCents: 0, useLoyaltyReward: false } : {}) })
      return
    }

    try {
      const response = await send('/api/orders/quote', checkoutRequest())
      const payload = await response.json()

      if (version === quoteVersion) {
        page.quote.set(response.ok ? payload.data : null)
        if (!response.ok) {
          if (draft.walletCreditCents && walletQuoteRejected(payload.code)) {
            patch(page.checkout, 'walletCreditCents', 0)
            await refreshQuote(false, payload.message || notice)
          }
          else {
            reportCheckoutError(payload)
          }
        }
        else {
          patch(page.checkout, 'timeError', '')
          if (notice)
            page.cartError.set(notice)
        }
      }
    }
    catch {
      if (version === quoteVersion) {
        page.quote.set(null)
        page.cartError.set(say('checkout.could_not_place', 'That order could not be placed.'))
      }
    }
    finally {
      if (version === quoteVersion)
        patch(page.checkout, 'quoting', false)
    }
  }

  function rememberAttempt(): void {
    const savedKey = storedBasket()?.placementKey
    if (!savedKey || savedKey === placementKey)
      remember(page.cart())
  }

  function clearAttempt(): void {
    attemptRequest = null
    patch(page.checkout, 'attemptPending', false)
    rememberAttempt()
  }

  function showReceipt(data: any): void {
    if (!Number.isSafeInteger(data?.orderId) || data.orderId < 1 || typeof data.trackingToken !== 'string' || !data.trackingToken)
      throw new Error('The checkout response did not contain a receipt')

    quoteVersion += 1
    const stored = storedBasket()
    if (stored?.placementKey === placementKey)
      forget()
    placementKey = null
    attemptRequest = null
    page.cart.set([])
    page.quote.set(null)
    const draft = page.checkout()
    page.checkout.set({
      ...draft,
      attemptPending: false,
      quoting: false,
      tipCents: 0,
      tipPercent: 0,
      speed: 'standard',
      gift: '',
      giftTo: '',
      promo: '',
      promoError: '',
      storeTip: false,
      walletCreditCents: 0,
      useLoyaltyReward: false,
      note: '',
      orderDay: draft.orderTimes?.state === 'closed' ? draft.orderTimes.days[0]?.date ?? '' : '',
      scheduledFor: '',
      timeError: '',
    })
    const tabUrl = tableOrder ? `/t/${encodeURIComponent(tableCode)}` : null
    if (draft.scheduledFor)
      void refreshMenuTime()
    stopCountdown()
    page.flow.set(newFlow())
    page.placed.set({ ...data, tabUrl, fulfilment: data.fulfilment ?? draft.fulfilment })
    // Group seam: a placed group is closed, and its page should say so.
    basketStore?.settled()
  }

  async function readReceipt(): Promise<boolean> {
    if (!placementKey)
      return false

    const response = await apiGet(`/api/orders/attempts/${encodeURIComponent(placementKey)}`, 'no-store')
    if (response.status === 404)
      return false
    if (!response.ok)
      throw new Error('Could not recover the checkout response')

    const { data } = await response.json()
    await finishPlacement(data)
    page.cartOpen.set(true)
    return true
  }

  /* --------------------------------------- photographs for the courier -- */

  function doorPhotos(): DoorPhoto[] {
    return page.doorPhotos?.() ?? []
  }

  /** Take the pictures a file input was just given, up to what an order keeps. */
  function addDoorPhotos(event: { target: { files?: ArrayLike<Blob> | null, value: string } }): void {
    const room = MAX_DOOR_PHOTOS - doorPhotos().length
    const picked = Array.from(event.target.files ?? []).slice(0, Math.max(0, room))
    // The same file can be chosen again after it was removed.
    event.target.value = ''
    if (!page.doorPhotos || picked.length === 0)
      return

    page.doorPhotos.set([
      ...doorPhotos(),
      ...picked.map(file => ({ id: crypto.randomUUID(), file, src: URL.createObjectURL(file) })),
    ])
  }

  function removeDoorPhoto(id: string): void {
    const gone = doorPhotos().find(photo => photo.id === id)
    if (!gone)
      return
    URL.revokeObjectURL(gone.src)
    page.doorPhotos.set(doorPhotos().filter(photo => photo.id !== id))
  }

  function doorPhotosLabel(): string {
    const count = doorPhotos().length
    return count === 1
      ? say('checkout.door_photos_one', '1 photo for the courier')
      : say('checkout.door_photos_many', '{count} photos for the courier').replace('{count}', String(count))
  }

  /**
   * Attach the chosen photographs to the order that now exists.
   *
   * Only a delivery has a door. The order is placed whatever happens here:
   * the answer is how many did not go, so the receipt can say where to add
   * them, and none is kept either way, since the checkout is over.
   */
  async function sendDoorPhotos(data: any): Promise<number> {
    const chosen = doorPhotos()
    if (chosen.length === 0)
      return 0

    let unsent = 0
    const wanted = data?.fulfilment === 'delivery' || (!data?.fulfilment && page.checkout().fulfilment === 'delivery')
    if (wanted && typeof data?.trackingToken === 'string' && data.trackingToken) {
      const url = `/api/orders/track/${encodeURIComponent(data.trackingToken)}/photos`
      for (const photo of chosen) {
        if (!(await uploadPhoto(url, photo.file, 'instruction')).ok)
          unsent += 1
      }
    }

    for (const photo of chosen)
      URL.revokeObjectURL(photo.src)
    page.doorPhotos.set([])
    return unsent
  }

  /** The order exists: send what was waiting for it, then show the receipt. */
  async function finishPlacement(data: any): Promise<void> {
    const photosUnsent = await sendDoorPhotos(data)
    showReceipt(photosUnsent > 0 ? { ...data, photosUnsent } : data)
  }

  async function placeOrder(): Promise<void> {
    const draft = page.checkout()
    const reviewedQuote = page.quote()
    if (draft.placing || page.placed() || (!draft.attemptPending && (draft.quoting || draft.timingLoading || !reviewedQuote)))
      return

    patch(page.checkout, 'placing', true)
    page.cartError.set('')

    try {
      if (draft.attemptPending && !attemptRequest) {
        if (!await readReceipt()) {
          // Keep the same key if the first request finishes after this check.
          clearAttempt()
          void refreshQuote(true)
        }
        return
      }

      if (!attemptRequest) {
        placementKey ??= crypto.randomUUID()
        attemptRequest = { ...checkoutRequest(reviewedQuote.walletCreditAppliedCents ?? 0), placementKey, expectedTotalCents: reviewedQuote.totalCents }
        patch(page.checkout, 'attemptPending', true)
        rememberAttempt()
      }

      const response = await send('/api/orders', attemptRequest)
      const payload = await response.json()
      if (response.ok) {
        await finishPlacement(payload.data)
        return
      }

      if (response.status === 409 && payload.code === 'order_attempt_conflict' && await readReceipt())
        return

      if (response.status === 422 || (response.status === 409 && payload.code === 'order_attempt_conflict')) {
        const attemptCredit = attemptRequest.walletCreditCents
        clearAttempt()
        // Back to where the reason can be read and the order put right.
        setFlow({ step: 'checkout', countdown: 0 })
        page.quote.set(null)
        if (attemptCredit && walletQuoteRejected(payload.code)) {
          patch(page.checkout, 'walletCreditCents', 0)
          await refreshQuote(false, payload.message)
          return
        }
        if (payload.code === 'order_total_changed') {
          const refreshedVersion = quoteVersion + 1
          await refreshQuote()
          if (quoteVersion !== refreshedVersion || !page.quote())
            return
        }
        reportCheckoutError(payload, say('checkout.could_not_place', 'That order could not be placed.'))
      }
    }
    catch {
      // A lost reply leaves the attempt pending, with the same key on retry.
      if (!page.checkout().attemptPending)
        page.cartError.set(say('checkout.could_not_place', 'That order could not be placed.'))
    }
    finally {
      patch(page.checkout, 'placing', false)
    }
  }


  /* -------------------------------------------------- the steps of checkout -- */

  function setFlow(fields: Record<string, unknown>): void {
    page.flow.set({ ...page.flow(), ...fields })
  }

  let countdownTimer: ReturnType<typeof setInterval> | null = null

  function stopCountdown(): void {
    if (countdownTimer !== null)
      clearInterval(countdownTimer)
    countdownTimer = null
  }

  function goToStep(step: CheckoutStep): void {
    stopCountdown()
    setFlow({ step, sheet: '', countdown: 0 })
    if (step === 'tip' && page.checkout().tipPercent)
      setTip(tipFor(page.checkout().tipPercent), page.checkout().tipPercent)
  }

  /**
   * What to offer on the way to checkout.
   *
   * The dishes this place sells most come first, since that is a fact about
   * the place. If it has not sold enough for that to mean anything, the list
   * is filled from the cheap end of the menu, which is where sides and drinks
   * live. Nothing already in the basket, and nothing that cannot be ordered at
   * the time chosen.
   */
  function addonSuggestions(): any[] {
    const chosen = new Set(page.cart().map((line: any) => line.productId))
    const open = [...itemsById().values()].filter(item => !chosen.has(item.id) && itemCanBeAdded(item.id))
    const popular = open.filter(item => item.popular)
    const rest = open.filter(item => !item.popular).sort((a, b) => a.priceCents - b.priceCents)

    return [...popular, ...rest].slice(0, 5)
  }

  /** The offered add-ons, read fresh so a row shows today's price and how many are in the basket. */
  function addonItems(): any[] {
    return (page.flow().addonIds as number[]).map(id => itemById(id)).filter(Boolean)
  }

  /** Whether anything offered was taken, which changes "No thanks" into "Continue". */
  function addonsTaken(): boolean {
    return (page.flow().addonIds as number[]).some(id => qtyOf(id) > 0)
  }

  function setSummaryOpen(open: boolean): void {
    setFlow({ summaryOpen: open })
  }

  /** From the basket towards paying: past the add-ons once, then to the checkout. */
  function startCheckout(): void {
    // Group seam: whoever adds to somebody else's order does not check it out.
    if (basketSize() === 0 || basketStore?.guest() || page.checkout().attemptPending || page.checkout().placing)
      return

    if (!page.flow().addonsSeen) {
      const addonIds = addonSuggestions().map(item => item.id)
      if (addonIds.length > 0) {
        stopCountdown()
        setFlow({ step: 'addons', sheet: '', addonIds, addonsSeen: true })
        return
      }
    }

    goToStep('checkout')
  }

  function carried(): boolean {
    return page.checkout().fulfilment === 'delivery'
  }

  function checkoutReady(): boolean {
    const draft = page.checkout()
    return Boolean(page.quote()) && !draft.quoting && !draft.placing && !draft.timingLoading
  }

  /** From the checkout: a tip is asked for when somebody will carry it, otherwise straight to the review. */
  function continueCheckout(): void {
    if (!checkoutReady())
      return
    if (carried())
      goToStep('tip')
    else
      startReview()
  }

  function backStep(): void {
    const step: CheckoutStep = page.flow().step
    if (step === 'review')
      cancelReview()
    else if (step === 'tip')
      goToStep('checkout')
    else
      goToStep('cart')
  }

  /**
   * The last look before an order is sent.
   *
   * It sends itself when the count runs out, and a press sends it sooner. The
   * point is the other button: for a few seconds after "Place order" there is
   * still a way to say "that is the wrong address", which is cheaper for
   * everybody than a cancelled order.
   */
  function startReview(): void {
    if (!checkoutReady())
      return

    stopCountdown()
    setFlow({ step: 'review', sheet: '', countdown: REVIEW_SECONDS })
    countdownTimer = setInterval(() => {
      const left = page.flow().countdown - 1
      if (left <= 0)
        confirmReview()
      else
        setFlow({ countdown: left })
    }, 1000)
  }

  function confirmReview(): void {
    if (page.flow().step !== 'review')
      return
    stopCountdown()
    setFlow({ countdown: 0 })
    void placeOrder()
  }

  function cancelReview(): void {
    stopCountdown()
    setFlow({ step: carried() ? 'tip' : 'checkout', countdown: 0 })
  }

  /** The count as a clock: "0:03". */
  function countdownLabel(): string {
    return `0:${String(Math.max(0, page.flow().countdown)).padStart(2, '0')}`
  }

  /* ------------------------------------------------------------ the sheets -- */

  function openSheet(sheet: CheckoutSheet): void {
    const draft = page.checkout()
    const times: OrderTimes | null = draft.orderTimes
    const day = times?.days.find(day => day.date === draft.orderDay) ?? times?.days[0]
    const text = { note: draft.note, gift: draft.gift, instructions: draft.instructions, promo: draft.promo, tip: draft.tipCents ? (draft.tipCents / 100).toFixed(2) : '' } as Record<string, string | undefined>

    setFlow({
      sheet,
      draft: text[sheet] ?? '',
      draftOption: draft.dropoffOption === 'hand' ? 'hand' : 'door',
      draftPhone: draft.phone ?? '',
      draftGiftTo: draft.giftTo ?? '',
      draftDay: day?.date ?? '',
      draftSlot: day?.slots.includes(draft.scheduledFor) ? draft.scheduledFor : day?.slots[0] ?? '',
      draftError: '',
    })
    if (sheet === 'promo' && !promosLoaded)
      void loadPromos()
  }

  let promosLoaded = false

  async function loadPromos(): Promise<void> {
    promosLoaded = true
    const response = await fetch(`/api/businesses/${encodeURIComponent(slug)}/promos`).catch(() => null)
    if (!response?.ok) {
      promosLoaded = false
      return
    }
    const { data }: { data: CheckoutPromo[] } = await response.json()
    setFlow({ promos: Array.isArray(data) ? data : [] })
  }

  /** What a listed code takes off, as one line: "20% off · from $15.00 · until 2026-12-31". */
  function promoOffer(promo: CheckoutPromo): string {
    const off = promo.type === 'percentage'
      ? say('promos.summary_percent', '{value}% off').replace('{value}', String(promo.value))
      : say('promos.summary_amount', '{amount} off').replace('{amount}', price(promo.value))
    return [
      off,
      promo.type === 'percentage' && promo.maxCents ? say('checkout.promo_cap', 'up to {amount}').replace('{amount}', price(promo.maxCents)) : '',
      promo.minimumCents ? say('promos.summary_minimum', 'from {amount}').replace('{amount}', price(promo.minimumCents)) : '',
      promo.endsOn ? say('checkout.promo_ends', 'until {date}').replace('{date}', promo.endsOn) : '',
    ].filter(Boolean).join(' · ')
  }

  /** "You're saving $2.00 on this order", when a code, deal, loyalty reward, or Co-op Pass takes something off. */
  function cartTotalSavingsCents(): number {
    const q = page.quote()
    if (q) {
      const serverTotal = Number(q.totalSavingsCents ?? 0)
      if (serverTotal > 0)
        return serverTotal
      return Number(q.discountCents ?? 0) + Number(q.membershipSavingsCents ?? 0)
    }
    return page.cart().reduce((sum: number, line: any) => {
      const item = itemById(line.productId)
      if (!item?.offer)
        return sum
      const unitCents = Math.round(lineCents(line) / Math.max(1, line.quantity))
      return sum + evaluateLineOffer(unitCents, line.quantity, item.offer).savingsCents
    }, 0)
  }

  function savingLabel(): string {
    const cents = cartTotalSavingsCents()
    return cents > 0 ? say('order_flow.saving_inline', 'Saving {amount} with Co-op Pass and promotions').replace('{amount}', price(cents)) : ''
  }

  function savingHeadline(): string {
    const cents = cartTotalSavingsCents()
    return cents > 0 ? say('order_flow.saving_headline', 'Saving {amount}').replace('{amount}', price(cents)) : ''
  }

  function savingSubtext(): string {
    return page.quote()?.membershipActive
      ? say('order_flow.saving_sub_pass_offers', 'with Co-op Pass and offers')
      : say('order_flow.saving_sub_offers', 'with store offers and loyalty')
  }

  function lineOfferEval(line: any) {
    const item = itemById(line.productId)
    const unitCents = Math.round(lineCents(line) / Math.max(1, line.quantity))
    return {
      offer: item?.offer ?? null,
      eval: evaluateLineOffer(unitCents, line.quantity, item?.offer ?? null),
    }
  }

  function cartDiscountedSubtotalCents(): number {
    const raw = page.cart().reduce((sum: number, line: any) => sum + lineCents(line), 0)
    const deals = page.cart().reduce((sum: number, line: any) => sum + lineOfferEval(line).eval.savingsCents, 0)
    return Math.max(0, raw - deals)
  }

  function cartItemDealsSavingsCents(): number {
    return page.cart().reduce((sum: number, line: any) => sum + lineOfferEval(line).eval.savingsCents, 0)
  }

  function offersForYou(): any[] {
    const currentMenu = page.menu()
    if (!currentMenu)
      return []
    const allItems = Array.isArray(currentMenu.offersForYou) && currentMenu.offersForYou.length > 0
      ? currentMenu.offersForYou
      : [...menuItems(currentMenu).values()]
    const inCartIds = new Set<number>(page.cart().map((line: any) => Number(line.productId)))
    return selectOffersForYou(allItems, inCartIds, 6)
  }

  function exclusiveDeals(): any[] {
    const currentMenu = page.menu()
    if (!currentMenu)
      return []
    return [...menuItems(currentMenu).values()].filter((item: any) => Boolean(item.offer)).slice(0, 6)
  }

  function toggleAutonomousDelivery(): void {
    if (page.checkout().placing)
      return
    const next = !page.checkout().autonomousDelivery
    page.checkout.set({
      ...page.checkout(),
      autonomousDelivery: next,
      ...(next ? { tipCents: 0, tipPercent: 0 } : {}),
    })
    void refreshQuote()
  }

  function promoSummaryTitle(): string {
    const availableCount = page.flow().promos.length
    const appliedCount = page.checkout().promo && (page.quote()?.discountCents ?? 0) > 0 ? 1 : 0
    if (appliedCount > 0) {
      return say('order_flow.promo_applied_available', '{applied} promotion applied, {available} available')
        .replace('{applied}', String(appliedCount))
        .replace('{available}', String(Math.max(0, availableCount - appliedCount)))
    }
    if (availableCount > 0) {
      return say('order_flow.promo_available_only', '{available} promotions available')
        .replace('{available}', String(availableCount))
    }
    return say('checkout.promo_add', 'Add promo code')
  }

  function tipHeadingLabel(): string {
    if (page.checkout().autonomousDelivery)
      return say('order_flow.tip_autonomous_zero', 'Autonomous delivery selected, $0 courier tip')
    return say('order_flow.tip_heading', 'You\'re tipping {amount}').replace('{amount}', price(page.checkout().tipCents ?? 0))
  }

  /** Apply a listed code straight from the sheet. */
  function applyPromo(code: string): void {
    page.checkout.set({ ...page.checkout(), promo: code, promoError: '' })
    void refreshQuote()
    closeSheet()
  }

  function closeSheet(): void {
    setFlow({ sheet: '', draftError: '' })
  }

  function setDraft(field: string, value: unknown): void {
    setFlow({ [field]: value, draftError: '' })
  }

  function saveSheet(): void {
    const flow = page.flow()

    if (flow.sheet === 'note')
      setCheckout('note', String(flow.draft).trim().slice(0, 500))
    if (flow.sheet === 'gift') {
      const delivered = page.checkout().fulfilment === 'delivery'
      const phone = String(flow.draftPhone).trim().slice(0, 32)
      // The recipient's number is the one the courier calls, so it is the
      // order's contact phone rather than a second field to keep in step.
      page.checkout.set({
        ...page.checkout(),
        gift: String(flow.draft).trim().slice(0, 300),
        giftTo: delivered ? String(flow.draftGiftTo).trim().slice(0, 80) : '',
        ...(delivered && phone ? { phone } : {}),
      })
    }
    if (flow.sheet === 'instructions') {
      page.checkout.set({
        ...page.checkout(),
        instructions: String(flow.draft).trim().slice(0, 500),
        dropoffOption: flow.draftOption === 'hand' ? 'hand' : 'door',
        phone: String(flow.draftPhone).trim().slice(0, 32),
      })
    }
    if (flow.sheet === 'promo') {
      // Checked by the server with the next quote: a code is only as good as
      // the restaurant says it is, today, on this basket.
      page.checkout.set({ ...page.checkout(), promo: String(flow.draft).trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40), promoError: '' })
      void refreshQuote()
    }
    if (flow.sheet === 'tip') {
      const cents = centsFrom(flow.draft)
      if (cents === null || cents > 50_000) {
        setFlow({ draftError: say('checkout.tip_invalid', 'Enter an amount, like 5 or 4.50.') })
        return
      }
      setTip(cents)
    }
    if (flow.sheet === 'schedule') {
      if (!flow.draftSlot)
        return
      page.checkout.set({ ...page.checkout(), orderDay: flow.draftDay, scheduledFor: flow.draftSlot, speed: 'standard', timeError: '' })
      remember(page.cart())
      void updateMenuAndQuote()
    }

    closeSheet()
  }

  /* -------------------------------------------------------------- the pins -- */

  /** Where the verified address is, or null until one is confirmed. */
  function addressPoint(): PinPoint | null {
    const address = page.checkout().address
    const latitude = Number(address?.latitude)
    const longitude = Number(address?.longitude)
    return address && Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null
  }

  /** Where a pin is: where the buyer put it, or on the address until they do. */
  function pinPoint(kind: PinKind): PinPoint | null {
    return page.checkout().pins?.[kind] ?? addressPoint()
  }

  /** The same, for the pins being moved in the editor before they are saved. */
  function draftPinPoint(kind: PinKind): PinPoint | null {
    return page.flow().draftPins?.[kind] ?? addressPoint()
  }

  function placedPins(): Partial<Record<PinKind, PinPoint>> | null {
    const pins = page.checkout().pins ?? NO_PINS
    const placed = Object.fromEntries(Object.entries(pins).filter(([, point]) => point))
    return Object.keys(placed).length > 0 ? placed as Partial<Record<PinKind, PinPoint>> : null
  }

  function openPins(): void {
    if (!addressPoint() || page.checkout().placing)
      return
    openSheet('pins')
    setFlow({ pinKind: 'dropoff', draftPins: { ...NO_PINS, ...(page.checkout().pins ?? {}) } })
  }

  /**
   * Keep where the map is showing as the pin being edited.
   *
   * The editor's pin is the middle of the map, so the page hands in the
   * centre whenever the buyer switches pins or finishes.
   */
  function holdPin(center: PinPoint | null | undefined): Record<PinKind, PinPoint | null> {
    const flow = page.flow()
    const draft = { ...flow.draftPins }
    if (center && Number.isFinite(center.latitude) && Number.isFinite(center.longitude))
      draft[flow.pinKind as PinKind] = { latitude: center.latitude, longitude: center.longitude }
    return draft
  }

  function choosePinKind(kind: PinKind, center?: PinPoint | null): void {
    setFlow({ draftPins: holdPin(center), pinKind: kind })
  }

  function savePins(center?: PinPoint | null): void {
    setCheckout('pins', holdPin(center))
    closeSheet()
  }

  function pinHelp(): string {
    const kind: PinKind = page.flow().pinKind
    if (kind === 'entrance')
      return say('checkout.pin_entrance_help', 'Move the pin to the entrance the courier should use.')
    if (kind === 'parking')
      return say('checkout.pin_parking_help', 'Move the pin to where the courier can park or stop.')
    return say('checkout.pin_dropoff_help', 'Move the pin to where the courier will drop off your order.')
  }

  /* ----------------------------------------------------------- the payment -- */

  /**
   * How the buyer means to pay, said before the order is placed.
   *
   * The payment itself is taken straight after, by the payment provider's own
   * form. This choice decides which way of paying that form leads with, so a
   * buyer who said "wallet" is shown the wallet and not a card field.
   */
  function paymentChoices(): Array<{ value: 'card' | 'wallet', label: string, detail: string, icon: string }> {
    const agent = globalThis.navigator?.userAgent ?? ''
    const apple = /iPhone|iPad|Macintosh/.test(agent)
    return [
      {
        value: 'wallet',
        label: apple ? 'Apple Pay' : 'Google Pay',
        detail: say('checkout.pay_wallet_hint', 'Confirm on this device after placing the order.'),
        icon: apple ? 'i-hugeicons-apple' : 'i-hugeicons-google',
      },
      {
        value: 'card',
        label: say('checkout.pay_card', 'Credit or debit card'),
        detail: say('checkout.pay_card_hint', 'Enter the card after placing the order.'),
        icon: 'i-hugeicons-credit-card',
      },
    ]
  }

  function paymentLabel(): string {
    return paymentChoices().find(choice => choice.value === (page.checkout().payment === 'wallet' ? 'wallet' : 'card'))!.label
  }

  function setPayment(value: string): void {
    setCheckout('payment', value === 'wallet' ? 'wallet' : 'card')
    closeSheet()
  }

  /* ------------------------------------------------------------- the times -- */

  function translatedDay(relative: 'today' | 'tomorrow' | null, weekday: string): string {
    if (relative === 'today')
      return say('checkout.today', 'Today')
    if (relative === 'tomorrow')
      return say('checkout.tomorrow', 'Tomorrow')
    return weekday
  }

  /** The days that can be chosen, as chips: "Today / Nov 29", "Tue / Dec 1". */
  function scheduleDays(): Array<{ value: string, title: string, date: string }> {
    const times: OrderTimes | null = page.checkout().orderTimes
    return times?.days.map((day) => {
      const chip = dayChip(day.slots[0]!, times.timeZone)
      return { value: day.date, title: translatedDay(chip.relative, chip.weekday), date: chip.date }
    }) ?? []
  }

  function windowEnd(slot: string): string {
    return new Date(new Date(slot).valueOf() + 30 * 60_000).toISOString()
  }

  /** The half-hour windows of the day being looked at, one starting at each open slot. */
  function scheduleWindows(): Array<{ value: string, label: string }> {
    const times: OrderTimes | null = page.checkout().orderTimes
    const day = times?.days.find(day => day.date === page.flow().draftDay)
    return day?.slots.map(slot => ({ value: slot, label: timeWindowLabel(slot, windowEnd(slot), times!.timeZone) })) ?? []
  }

  function pickScheduleDay(date: string): void {
    const times: OrderTimes | null = page.checkout().orderTimes
    setFlow({ draftDay: date, draftSlot: times?.days.find(day => day.date === date)?.slots[0] ?? '' })
  }

  function scheduledLabel(slot: string): string {
    const times: OrderTimes | null = page.checkout().orderTimes
    if (!times || !slot)
      return ''
    const chip = dayChip(slot, times.timeZone)
    return `${translatedDay(chip.relative, `${chip.weekday} ${chip.date}`)}, ${timeWindowLabel(slot, windowEnd(slot), times.timeZone)}`
  }

  /** The line above the Schedule button: the window about to be chosen. */
  function scheduleSummary(): string {
    return scheduledLabel(page.flow().draftSlot)
  }

  /** As soon as possible, at the usual pace or with a courier who goes straight there. */
  function chooseSpeed(speed: 'standard' | 'priority'): void {
    const draft = page.checkout()
    if (draft.placing || draft.orderTimes?.state === 'closed')
      return
    page.checkout.set({ ...draft, speed: carried() ? speed : 'standard', orderDay: '', scheduledFor: '', timeError: '' })
    remember(page.cart())
    void updateMenuAndQuote()
  }

  /**
   * When an order placed now would arrive, as the first estimate would have it.
   *
   * The same rule the server applies when it writes the order, so the window a
   * buyer picks and the one their tracking page opens on are the same window.
   */
  function soonLabel(speed: 'standard' | 'priority'): string {
    const business = page.menu()?.business
    const times: OrderTimes | null = page.checkout().orderTimes
    if (!business || !times)
      return ''

    const window = arrivalWindow({
      orderType: carried() ? 'DELIVERY' : 'PICKUP',
      placedAt: new Date().toISOString(),
      estimatedMinutes: firstEstimateMinutes(Number(business.prepTimeMinutes ?? 0) || 20, page.checkout().fulfilment, speed),
      scheduledFor: null,
      etaAt: null,
    })
    return window ? timeWindowLabel(window.earliest, window.latest, times.timeZone) : ''
  }

  /**
   * The ways to say when: now, now and direct, or at a chosen time.
   *
   * A closed kitchen offers only the last, and delivery is the only thing a
   * priority courier can make faster.
   */
  function timeCards(): Array<{ kind: 'priority' | 'standard' | 'schedule', title: string, detail: string, extra: string, fee: string, selected: boolean }> {
    const draft = page.checkout()
    const times: OrderTimes | null = draft.orderTimes
    if (!times)
      return []

    const open = times.state !== 'closed'
    const scheduled = Boolean(draft.scheduledFor)
    const cards: ReturnType<typeof timeCards> = []

    if (open && carried()) {
      cards.push({
        kind: 'priority',
        title: soonLabel('priority'),
        detail: say('checkout.priority', 'Priority'),
        extra: say('checkout.priority_detail', 'Direct to you'),
        fee: `+${price(PRIORITY_FEE_CENTS)}`,
        selected: !scheduled && draft.speed === 'priority',
      })
    }
    if (open) {
      cards.push({
        kind: 'standard',
        title: soonLabel('standard'),
        detail: say('checkout.standard', 'Standard'),
        extra: '',
        fee: '',
        selected: !scheduled && draft.speed !== 'priority',
      })
    }
    if (times.days.length > 0) {
      cards.push({
        kind: 'schedule',
        title: say('checkout.schedule', 'Schedule'),
        detail: scheduled
          ? scheduledLabel(draft.scheduledFor)
          : say('checkout.earliest', 'Earliest: {time}').replace('{time}', clockLabel(times.days[0]!.slots[0]!, times.timeZone)),
        extra: '',
        fee: '',
        selected: scheduled,
      })
    }

    return cards
  }

  function chooseTime(kind: 'priority' | 'standard' | 'schedule'): void {
    if (kind === 'schedule')
      openSheet('schedule')
    else
      chooseSpeed(kind)
  }

  /**
   * What a buyer wants to know before they start choosing: what delivery
   * costs at least, how soon it could be here, and whether there is a minimum.
   *
   * Said on the menu, above the dishes, so nobody fills a basket to find out.
   * The fee is "from" because the rest of it is the distance, which is not
   * known until there is an address.
   */
  function orderFacts(): Array<{ value: string, label: string }> {
    const business = page.menu()?.business
    const times: OrderTimes | null = page.checkout().orderTimes
    if (!business || tableOrder)
      return []

    const facts: Array<{ value: string, label: string }> = []
    const delivered = carried()

    if (delivered)
      facts.push({ value: say('checkout.fee_from', 'from {amount}').replace('{amount}', price(deliveryFee(0))), label: say('order.delivery_fee', 'Delivery') })

    if (times?.state !== 'closed' && times) {
      facts.push({ value: soonLabel('standard'), label: delivered ? say('checkout.earliest_arrival', 'Earliest arrival') : say('checkout.earliest_pickup', 'Earliest pickup') })
    }
    else if (times?.days.length) {
      const first = times.days[0]!.slots[0]!
      const chip = dayChip(first, times.timeZone)
      facts.push({ value: `${translatedDay(chip.relative, chip.weekday)} ${clockLabel(first, times.timeZone)}`, label: say('checkout.opens_for_orders', 'Next order time') })
    }

    if (delivered && Number(business.minimumOrderCents) > 0)
      facts.push({ value: price(Number(business.minimumOrderCents)), label: say('checkout.minimum_order', 'Minimum order') })

    return facts
  }

  /** The chosen time in a few words, beside the heading. */
  function timeLabel(): string {
    const draft = page.checkout()
    if (draft.scheduledFor)
      return scheduledLabel(draft.scheduledFor)
    return soonLabel(draft.speed === 'priority' && carried() ? 'priority' : 'standard')
  }

  /* --------------------------------------------------------------- the tip -- */

  /** What a percentage comes to. Of the food, since that is what the courier carried. */
  function tipFor(percent: number): number {
    return Math.round(((page.quote()?.subtotalCents ?? 0) * percent) / 100)
  }

  function tipPresets(): Array<{ percent: number, label: string, amount: string, selected: boolean }> {
    return TIP_PERCENTS.map(percent => ({
      percent,
      label: `${percent}%`,
      amount: price(tipFor(percent)),
      selected: page.checkout().tipPercent === percent,
    }))
  }

  function setTipPercent(percent: number): void {
    // Pressing the chosen one again takes the tip off, which is how a toggle
    // reads to a thumb.
    if (page.checkout().tipPercent === percent)
      setTip(0)
    else
      setTip(tipFor(percent), percent)
  }

  function removePromo(): void {
    page.checkout.set({ ...page.checkout(), promo: '', promoError: '' })
    void refreshQuote()
  }

  /** A small tip for the kitchen, on or off. */
  function toggleStoreTip(): void {
    if (page.checkout().placing)
      return
    setCheckout('storeTip', !page.checkout().storeTip)
    void refreshQuote()
  }

  function storeTipLabel(): string {
    return say('checkout.store_tip', 'Give {amount} to the kitchen').replace('{amount}', price(STORE_TIP_CENTS))
  }

  /** Whether the tip is an amount somebody typed and not one of the percentages. */
  function customTip(): boolean {
    const draft = page.checkout()
    return draft.tipCents > 0 && !draft.tipPercent
  }

  /* ------------------------------------------------------------- wording -- */

  /** "1 item", "4 items". */
  function itemsLabel(count: number): string {
    return (count === 1 ? say('checkout.items_one', '{count} item') : say('checkout.items_other', '{count} items'))
      .replace('{count}', String(count))
  }

  function dropoffLabel(option: string): string {
    return option === 'hand' ? say('checkout.dropoff_hand', 'Hand it to me') : say('checkout.dropoff_door', 'Leave at my door')
  }

  /** The delivery fee without the parts shown on their own lines. */
  function baseDeliveryCents(): number {
    const quote = page.quote()
    return quote ? quote.deliveryFeeCents - (quote.distanceFeeCents ?? 0) - (quote.priorityFeeCents ?? 0) : 0
  }

  /** What a dish contains, named in the language being read. */
  function allergenLine(allergens: string[]): string {
    const named = (allergens || []).map(code => say(`allergen.${code}`, String(code)))

    return say('checkout.contains', 'Contains {allergens}').replace('{allergens}', named.join(', '))
  }

  /** Whether a group must be answered, and how many it takes. */
  function groupRule(group: any): string {
    return groupRuleLabel(group, say)
  }

  /** What an option adds, when it adds anything. */
  function optionPrice(option: any): string {
    return optionPriceLabel(option, price)
  }

  /** The line under "order placed", with the restaurant's name in it. */
  function placedBody(name: string): string {
    return say('checkout.placed_body', '{name} has it, and the kitchen has started. You can follow it from here.')
      .replace('{name}', name)
  }

  function fulfilmentChoices(): Array<{ value: string, label: string }> {
    const business = page.menu() ? page.menu().business : null

    if (!business)
      return []

    return [
      !tableOrder && business.offersDelivery ? { value: 'delivery', label: say('order.delivery', 'Delivery') } : null,
      !tableOrder && business.offersPickup ? { value: 'pickup', label: say('order.pickup', 'Pickup') } : null,
      tableOrder && business.offersDineIn ? { value: 'dine_in', label: say('order.dine_in', 'Dine in') } : null,
    ].filter(Boolean) as Array<{ value: string, label: string }>
  }

  async function load(): Promise<void> {
    // Awaited, not fired alongside: `restoreCart` reads the restored lines
    // against the menu, and has nothing to read them against until it lands.
    await loadMenu()

    restoreCart()
    if (page.checkout().attemptPending)
      await placeOrder()
    if (!tableOrder)
      void loadAddresses()
    // Asked for every menu, not only ones with timed dishes: the facts above
    // the menu say how soon an order could arrive.
    if (!tableOrder && !page.checkout().attemptPending && !page.menu()?.business.ordersPaused) {
      await refreshOrderTimes()
      if (menuCanSchedule() && page.checkout().scheduledFor)
        await refreshMenuTime()
    }
  }

  return {
    load,
    loadMenu,
    restoreCart,
    itemById,
    itemCanBeAdded,
    menuCanSchedule,
    unavailableItemInCart,
    qtyOf,
    addOne,
    removeOne,
    openItem,
    closeItem,
    chosenIn,
    toggleChoice,
    setConfig,
    setConfigQuantity,
    configPrice,
    addConfigured,
    openCart,
    closeCart,
    setLineQuantity,
    setLineNote,
    removeLine,
    clearCart,
    linePrice,
    setCheckout,
    setFulfilment,
    setOrderDay,
    setOrderTime,
    orderDays,
    orderSlots,
    reloadCheckoutTimes,
    setTip,
    chooseAddress,
    saveAddress,
    placeOrder,
    price,
    allergenLine,
    groupRule,
    optionPrice,
    placedBody,
    fulfilmentChoices,
    cartSubtotal,
    startCheckout,
    continueCheckout,
    goToStep,
    backStep,
    addonItems,
    addonsTaken,
    setSummaryOpen,
    startReview,
    confirmReview,
    cancelReview,
    countdownLabel,
    openSheet,
    closeSheet,
    setDraft,
    saveSheet,
    scheduleDays,
    scheduleWindows,
    pickScheduleDay,
    scheduleSummary,
    timeCards,
    orderFacts,
    chooseTime,
    timeLabel,
    tipPresets,
    setTipPercent,
    customTip,
    addressPoint,
    pinPoint,
    draftPinPoint,
    openPins,
    choosePinKind,
    savePins,
    pinHelp,
    paymentChoices,
    paymentLabel,
    setPayment,
    removePromo,
    applyPromo,
    promoOffer,
    savingLabel,
    savingHeadline,
    savingSubtext,
    cartTotalSavingsCents,
    cartDiscountedSubtotalCents,
    cartItemDealsSavingsCents,
    lineOfferEval,
    offersForYou,
    exclusiveDeals,
    toggleAutonomousDelivery,
    promoSummaryTitle,
    tipHeadingLabel,
    toggleStoreTip,
    walletCreditBalanceLabel,
    walletCreditActionLabel,
    toggleWalletCredit,
    toggleLoyaltyReward,
    loyaltyRewardLabel,
    loyaltyRewardActionLabel,
    storeTipLabel,
    useBasketStore,
    basketFrom,
    keepBasket: setCart,
    forgetBasket: forget,
    refreshQuote,
    itemsLabel,
    dropoffLabel,
    baseDeliveryCents,
    addDoorPhotos,
    removeDoorPhoto,
    doorPhotosLabel,
    applyPreset,
    isPresetActive,
    groupProgress,
    firstMissingGroup,
    configCrossSell,
    quickAddCrossSell,
    quickRemoveCrossSell,
  }
}
