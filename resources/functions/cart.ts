import type { OrderTimes } from '../../app/Actions/Order/order-times'
import { orderDayLabel, orderSlotLabel } from '../lib/order-time'
import { apiGet, money, send } from './session'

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
const CART_KEY_PREFIX = 'smakelo.cart.'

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
      page.checkout.set({ ...page.checkout(), [field]: value, address: null, addressError: '', addressUnavailable: false, addressBusy: false })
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
    const index = new Map<number, any>()
    const menu = page.menu()

    if (!menu)
      return index

    for (const section of menu.sections) {
      for (const item of section.items)
        index.set(item.id, item)
    }

    return index
  }

  function itemById(id: number): any {
    return itemsById().get(Number(id)) ?? null
  }

  /** Whatever a group marks as default, so the common order is already valid. */
  function defaultChoices(item: any): Record<number, number[]> {
    const chosen: Record<number, number[]> = {}

    for (const group of item.groups ?? [])
      chosen[group.id] = group.options.filter((option: any) => option.isDefault).map((option: any) => option.id)

    return chosen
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

  function remember(lines: any[]): void {
    if (lines.length > 0)
      placementKey ??= crypto.randomUUID()

    try {
      if (lines.length === 0 && !page.checkout().attemptPending) {
        forget()
        placementKey = null
        return
      }

      localStorage.setItem(cartKey(), JSON.stringify({
        savedAt: Date.now(), lines, placementKey, attemptPending: Boolean(page.checkout().attemptPending),
        ...(page.checkout().scheduledFor ? { scheduledFor: page.checkout().scheduledFor } : {}),
      }))
    }
    catch {
      // The current page still has its draft and placement attempt in memory.
    }
  }

  function forget(): void {
    try {
      localStorage.removeItem(cartKey())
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

  /**
   * Tick or untick one option.
   *
   * The group's own rules are enforced here so the drawer cannot be left in a
   * state the server would reject - a required group emptied, or a third
   * topping on a menu that allows two. The server checks all of it again at
   * placement, because a rule enforced in a browser is a courtesy, not a check.
   */
  function toggleChoice(group: any, optionId: number): void {
    const config = page.config()

    if (!config)
      return

    const chosen = config.choices[group.id] ?? []
    let next: number[]

    if (chosen.includes(optionId)) {
      // Unticking the last choice in a required group would leave an order
      // that cannot be placed, so the last one stays.
      if (chosen.length <= group.min)
        return

      next = chosen.filter((id: number) => id !== optionId)
    }
    else if (group.max === 1) {
      next = [optionId]
    }
    else if (chosen.length >= group.max) {
      return
    }
    else {
      next = [...chosen, optionId]
    }

    setConfig('choices', { ...config.choices, [group.id]: next })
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
    const config = page.config()

    if (!config)
      return 0

    let cents = config.item.priceCents

    for (const group of config.item.groups ?? []) {
      for (const optionId of config.choices[group.id] ?? []) {
        const option = group.options.find((candidate: any) => candidate.id === optionId)

        if (option)
          cents += option.priceDeltaCents
      }
    }

    return cents * config.quantity
  }

  function configPrice(): string {
    return price(configPriceCents())
  }

  /** Add what the drawer is showing, if every required group has an answer. */
  function addConfigured(): void {
    const config = page.config()

    if (!config || !itemCanBeAdded(config.item.id))
      return

    for (const group of config.item.groups ?? []) {
      if ((config.choices[group.id] ?? []).length < group.min) {
        setConfig('error', say('cart.group_needs_choice', 'Pick an option for "{group}".').replace('{group}', group.name))
        return
      }
    }

    addLine(config.item, config.quantity, config.choices, config.note)
    page.config.set(null)
  }

  /* ------------------------------------------------------------ the basket -- */

  /**
   * Put a line in the basket.
   *
   * The option names travel with the line so the basket can say what it holds
   * without going back to the menu for every row, and the ids travel with it
   * because the ids are what the server prices.
   */
  function addLine(item: any, quantity: number, choices: Record<number, number[]>, note: string): void {
    const modifierIds: number[] = []
    const labels: string[] = []

    for (const group of item.groups ?? []) {
      for (const optionId of choices[group.id] ?? []) {
        modifierIds.push(optionId)

        const option = group.options.find((candidate: any) => candidate.id === optionId)

        if (option)
          labels.push(option.name)
      }
    }

    editCart([...page.cart(), {
      productId: item.id,
      name: item.name,
      photo: item.photo,
      photoBlur: item.photoBlur,
      unitCents: item.priceCents,
      quantity,
      modifierIds,
      labels,
      notes: note,
    }])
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
    page.cartOpen.set(true)
    if (!page.checkout().placing && !page.checkout().attemptPending)
      void reloadCheckoutTimes()
  }

  function closeCart(): void {
    page.cartOpen.set(false)
    page.placed.set(null)
  }

  /** What one line costs, for the row in the basket. */
  function linePrice(line: any): string {
    const menuItem = itemById(line.productId)
    let cents = line.unitCents

    for (const group of menuItem?.groups ?? []) {
      for (const optionId of line.modifierIds) {
        const option = group.options.find((candidate: any) => candidate.id === optionId)

        if (option)
          cents += option.priceDeltaCents
      }
    }

    return price(cents * line.quantity)
  }

  /* ---------------------------------------------------------- the checkout -- */

  function setFulfilment(value: string): void {
    setCheckout('fulfilment', value)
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
    if (!page.cart().length) {
      await refreshOrderTimes()
      await refreshMenuTime()
      return
    }
    await refreshQuote(true)
  }

  function setTip(cents: number): void {
    setCheckout('tipCents', cents)
    refreshQuote()
  }

  function chooseAddress(address: any): void {
    addressVersion += 1
    page.checkout.set({
      ...page.checkout(),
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
    }
  }

  function lines(): Array<Record<string, unknown>> {
    return page.cart().map((line: any) => ({
      productId: line.productId,
      quantity: line.quantity,
      modifierIds: line.modifierIds,
      notes: line.notes,
    }))
  }

  function checkoutRequest(): Record<string, unknown> {
    return {
      businessSlug: slug,
      fulfilment: page.checkout().fulfilment,
      scheduledFor: page.checkout().scheduledFor || null,
      tipCents: page.checkout().tipCents,
      notes: page.checkout().note,
      lines: lines(),
      ...(tableOrder ? { tableCode, tabId } : {}),
      ...deliveryFields(),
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
    if (payload.code === 'menu_item_time_unavailable')
      void refreshMenuTime(true)
    page.cartError.set(payload.message || fallback)
  }

  async function refreshQuote(reloadTimes = false): Promise<void> {
    if (page.checkout().attemptPending)
      return

    const version = ++quoteVersion
    page.cartError.set('')

    if ((reloadTimes || !orderTimesLoaded) && page.cart().length > 0)
      await refreshOrderTimes()
    if (reloadTimes && version === quoteVersion)
      await refreshMenuTime()
    if (version !== quoteVersion)
      return

    const draft = page.checkout()
    const needsTime = !tableOrder && (draft.timingLoading || draft.timingFailed
      || (!draft.scheduledFor && (draft.orderDay || draft.orderTimes?.state === 'closed')))
    if (page.cart().length === 0 || needsTime || draft.menuTimingLoading || (draft.fulfilment === 'delivery' && !draft.address)) {
      page.quote.set(null)
      patch(page.checkout, 'quoting', false)
      return
    }

    patch(page.checkout, 'quoting', true)

    try {
      const response = await send('/api/orders/quote', checkoutRequest())
      const payload = await response.json()

      if (version === quoteVersion) {
        page.quote.set(response.ok ? payload.data : null)
        if (!response.ok)
          reportCheckoutError(payload)
        else
          patch(page.checkout, 'timeError', '')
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
      note: '',
      orderDay: draft.orderTimes?.state === 'closed' ? draft.orderTimes.days[0]?.date ?? '' : '',
      scheduledFor: '',
      timeError: '',
    })
    const tabUrl = tableOrder ? `/t/${encodeURIComponent(tableCode)}` : null
    if (draft.scheduledFor)
      void refreshMenuTime()
    page.placed.set({ ...data, tabUrl, fulfilment: data.fulfilment ?? draft.fulfilment })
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
    showReceipt(data)
    page.cartOpen.set(true)
    return true
  }

  async function placeOrder(): Promise<void> {
    const draft = page.checkout()
    if (draft.placing || page.placed() || (!draft.attemptPending && (draft.quoting || draft.timingLoading || !page.quote())))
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
        attemptRequest = { ...checkoutRequest(), placementKey }
        patch(page.checkout, 'attemptPending', true)
        rememberAttempt()
      }

      const response = await send('/api/orders', attemptRequest)
      const payload = await response.json()
      if (response.ok) {
        showReceipt(payload.data)
        return
      }

      if (response.status === 409 && payload.code === 'order_attempt_conflict' && await readReceipt())
        return

      if (response.status === 422 || (response.status === 409 && payload.code === 'order_attempt_conflict')) {
        clearAttempt()
        page.quote.set(null)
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

  /* ------------------------------------------------------------- wording -- */

  /** What a dish contains, named in the language being read. */
  function allergenLine(allergens: string[]): string {
    const named = (allergens || []).map(code => say(`allergen.${code}`, String(code)))

    return say('checkout.contains', 'Contains {allergens}').replace('{allergens}', named.join(', '))
  }

  /** Whether a group must be answered, and how many it takes. */
  function groupRule(group: any): string {
    const rule = group.min > 0
      ? say('checkout.group_required', 'required')
      : say('checkout.group_optional', 'optional')

    if (!(group.max > 1))
      return rule

    return rule + say('checkout.group_up_to', ', up to {max}').replace('{max}', group.max)
  }

  /** What an option adds, when it adds anything. */
  function optionPrice(option: any): string {
    if (!option.priceDeltaCents)
      return ''

    return (option.priceDeltaCents > 0 ? ' +' : ' ') + price(option.priceDeltaCents)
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

  function tipChoices(): Array<{ cents: number, label: string }> {
    return [0, 200, 400, 600].map(cents => ({
      cents,
      label: cents === 0 ? say('checkout.none', 'None') : price(cents),
    }))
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
    if (menuCanSchedule() && !page.checkout().attemptPending) {
      await refreshOrderTimes()
      if (page.checkout().scheduledFor)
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
    tipChoices,
  }
}
