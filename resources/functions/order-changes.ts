import type { AdjustmentKind, AdjustmentQuote } from '../../app/Actions/Order/adjustments'
import { MAX_ADDED_LINES, MAX_TIP_CENTS, MIN_TIP_CENTS } from '../../app/Actions/Order/adjustment-limits'
import { confirmOrderChange } from '../lib/order-payment'
import { timeWindowLabel } from '../lib/order-time'
import {
  basketLine,
  basketLineCents,
  centsFrom,
  configuredCents,
  defaultChoices,
  groupRuleLabel,
  menuItems,
  optionPriceLabel,
  requestLines,
  TIP_PERCENTS,
  toggledChoices,
  unansweredGroup,
} from './cart'
import { apiGet, money, send } from './session'

/**
 * Changing an order from the page that tracks it.
 *
 * Four things can still be done to an order after it is placed: tip the
 * courier more, have it carried first, add something to it, send it to another
 * address. Each is a pill on the tracking page and a sheet behind the pill, and
 * each sheet works the same way: say what you want, be shown what it costs by
 * the server, agree, and pay the difference there if the order was already
 * paid for.
 *
 * Nothing here adds up a bill. Which changes are possible comes with the
 * tracking snapshot (`order().changes`), what one costs comes from
 * `.../adjustments/quote`, and both are decided again by the server when the
 * change is made. A sheet that offered something the server refuses would only
 * be a slower way to be told no, so the pills follow the snapshot, and the
 * confirm button waits for a quote.
 *
 * As with `cartHandlers`, the signals are declared by the component and passed
 * in: stx builds a component's setup from the declarations it can see in that
 * component's own script, and a signal returned from here would be invisible
 * to it.
 */

export interface OrderChangeSignals {
  /** The tracking code, as the page read it from its address. */
  code: any
  /** The tracking snapshot, re-read by the page whenever the order moves. */
  order: any
  /** Which sheet is open and what is being typed into it. See `newChangeSheet`. */
  sheet: any
  /** The buyer's view of the order's money: paid or not, the tip so far, the food. */
  account: any
  /** The server's answer to "what would this cost", or null while there is none. */
  quote: any
  /** For adding items: the menu, the lines chosen, and the dish being configured. */
  menu: any
  cart: any
  config: any
  /** The buyer's saved addresses that this restaurant can deliver to. */
  addresses: any
}

/** The sheet signal's starting value, declared by the component and by the tests alike. */
export function newChangeSheet() {
  return {
    /** The change on the sheet, `done` once it has been made, or empty when the sheet is shut. */
    kind: '' as AdjustmentKind | 'done' | '',
    /** Reading the order's money before the sheet can say anything about it. */
    loading: false,
    quoting: false,
    saving: false,
    error: '',
    /** What the `done` sheet says happened. */
    notice: '',
    /** A change recorded and waiting for its charge. The payment form is shown while this is set. */
    payingId: '',
    tipPercent: 0,
    tipCents: 0,
    /** What the amount field holds. Only a valid amount becomes `tipCents`. */
    draft: '',
    address: null as any,
    addressLine: '',
    addressCity: '',
    addressPostalCode: '',
    addressBusy: false,
    addressError: '',
  }
}

export function orderChangeHandlers(
  page: OrderChangeSignals,
  /** Tells the page the order is no longer what its snapshot says. */
  changed: () => void,
  search: string = globalThis.location?.search ?? '',
) {
  /*
   * The words this module writes, in the language the server served. The
   * English text is the second argument rather than a fallback to the key, so
   * a string no holder carries reads as English rather than as its own name.
   */
  function say(key: string, english: string): string {
    const tipami = (globalThis as any).Tipami

    return tipami && tipami.t ? tipami.t(key, english) : english
  }

  function patch(fields: Record<string, unknown>): void {
    page.sheet.set({ ...page.sheet(), ...fields })
  }

  function path(suffix = ''): string {
    return `/api/orders/track/${encodeURIComponent(page.code())}/adjustments${suffix}`
  }

  function price(cents: number): string {
    return money(cents, page.order()?.currency ?? page.account()?.currency ?? 'usd')
  }

  // Each open sheet, and each question put to the server from it, is numbered:
  // an answer that arrives after the buyer has moved on is an answer to nothing.
  let opening = 0
  let asking = 0
  let checkingAddress = 0

  const unavailable = () => say('order_changes.unavailable', 'That could not be changed just now. Try again.')

  /* -------------------------------------------------------------- sheets -- */

  /** Whether the server said this change is still possible when the page last asked. */
  function can(kind: AdjustmentKind): boolean {
    return Boolean(page.order()?.changes?.[kind])
  }

  function reset(): void {
    opening += 1
    asking += 1
    checkingAddress += 1
    page.sheet.set(newChangeSheet())
    page.quote.set(null)
    page.cart.set([])
    page.config.set(null)
  }

  /** Say what happened, in the sheet, and tell the page its snapshot is stale. */
  function finish(notice: string): void {
    reset()
    patch({ kind: 'done', notice })
    changed()
  }

  const updated = () => say('order_changes.updated', 'Your order was updated.')

  async function open(kind: AdjustmentKind): Promise<void> {
    if (!can(kind))
      return

    reset()
    const mine = opening
    patch({ kind, loading: true })

    try {
      const response = await apiGet(path(), 'no-store')
      const payload = await response.json()
      if (mine !== opening)
        return
      if (!response.ok)
        throw new Error(payload.message || '')
      page.account.set(payload.data)
      patch({ loading: false })
    }
    catch (error: any) {
      if (mine === opening)
        patch({ loading: false, error: error?.message || unavailable() })
      return
    }

    // Priority has nothing to choose, so its price is asked for at once.
    if (kind === 'priority')
      void requestQuote()
    if (kind === 'items')
      void loadMenu(mine)
    if (kind === 'address')
      void loadAddresses(mine)
  }

  /**
   * Close the sheet.
   *
   * A change that was recorded and never paid for is left as it is: nothing
   * was charged, so nothing changed, and the server applies a change only once
   * its charge is confirmed.
   */
  function close(): void {
    reset()
  }

  /*
   * Arriving with a sheet already asked for.
   *
   * `&tip=1` is the link a "thank your courier" button carries, and `&change=`
   * is where a payment provider sends the buyer back after a charge that had
   * to leave the page. Both wait for the snapshot, since until it is read
   * nobody knows whose order this is.
   */
  let wantsTip = new URLSearchParams(search).get('tip') === '1'

  function arrive(): void {
    if (wantsTip && page.order() && !page.sheet().kind) {
      wantsTip = false
      void open('tip')
    }
  }

  /** Back from a provider's own page: ask the server whether that charge went through. */
  async function resume(changeId: string | null): Promise<void> {
    if (!changeId)
      return

    const paid = await confirmOrderChange({ trackingCode: page.code(), changeId }).catch(() => false)
    finish(paid
      ? updated()
      : say('order_changes.payment_unconfirmed', 'That payment is not confirmed yet. If it went through, your order updates by itself.'))
  }

  /* ------------------------------------------------------------- asking -- */

  /** The change the open sheet describes, or null while it does not describe one yet. */
  function request(): Record<string, unknown> | null {
    const sheet = page.sheet()

    if (sheet.kind === 'tip')
      return sheet.tipCents > 0 ? { kind: 'tip', tipCents: sheet.tipCents } : null
    if (sheet.kind === 'priority')
      return { kind: 'priority' }
    if (sheet.kind === 'items')
      return page.cart().length > 0 ? { kind: 'items', lines: requestLines(page.cart()) } : null
    if (sheet.kind === 'address' && sheet.address) {
      // A saved address is named by its id, one just confirmed by the token
      // the address check signed. Never by a line of text the server would
      // have to trust.
      return sheet.address.confirmationToken
        ? { kind: 'address', deliveryAddressToken: sheet.address.confirmationToken }
        : { kind: 'address', deliveryAddressId: sheet.address.id }
    }

    return null
  }

  async function requestQuote(): Promise<void> {
    const body = request()
    const mine = ++asking

    page.quote.set(null)
    patch({ quoting: Boolean(body), error: '' })
    if (!body)
      return

    try {
      const response = await send(path('/quote'), body)
      const payload = await response.json()
      if (mine !== asking)
        return
      if (response.ok)
        page.quote.set(payload.data)
      else
        patch({ error: payload.message || unavailable() })
    }
    catch {
      if (mine === asking)
        patch({ error: unavailable() })
    }
    finally {
      if (mine === asking)
        patch({ quoting: false })
    }
  }

  /** Whether the confirm button has something to confirm. */
  function ready(): boolean {
    const sheet = page.sheet()
    return Boolean(page.quote() && request() && !sheet.quoting && !sheet.saving && !sheet.payingId)
  }

  /**
   * Make the change the buyer was just shown the price of.
   *
   * The figure they agreed to goes with the request. If the menu or a fee
   * moved in the meantime the server refuses, and the sheet shows the new
   * price instead of charging it.
   */
  async function confirm(): Promise<void> {
    if (!ready())
      return

    const mine = opening
    const quote: AdjustmentQuote = page.quote()
    patch({ saving: true, error: '' })

    let response: Response
    let payload: any
    try {
      response = await send(path(), { ...request(), expectedCents: quote.amountCents })
      payload = await response.json()
    }
    catch {
      if (mine === opening)
        patch({ saving: false, error: unavailable() })
      return
    }

    if (!response.ok) {
      // The order moved under the sheet: a courier took it, the kitchen
      // started, the price changed. The page re-reads it either way.
      changed()
      if (mine !== opening)
        return
      patch({ saving: false })
      await requestQuote()
      if (mine === opening)
        patch({ error: payload.message || unavailable() })
      return
    }

    // Made, or recorded and waiting for its charge. Either way the sheet that
    // asked may already be closed, and the order is what the server now says.
    if (!payload.data.adjustment.needsPayment) {
      if (mine === opening)
        finish(updated())
      else
        changed()
      return
    }
    if (mine === opening) {
      page.quote.set(payload.data.quote)
      patch({ saving: false, payingId: payload.data.adjustment.id })
    }
  }

  /** The payment form says the charge went through, and the server has agreed. */
  function paid(): void {
    finish(updated())
  }

  /* ------------------------------------------------------- what it costs -- */

  /** The rows a sheet shows between the choice and the button: the server's figures, in words. */
  function quoteRows(): Array<{ label: string, value: string, strong: boolean }> {
    const quote: AdjustmentQuote | null = page.quote()
    if (!quote)
      return []

    const { pricing, amountCents, kind } = quote
    const rows: Array<{ label: string, value: string, strong: boolean }> = []

    if (kind === 'tip')
      rows.push({ label: say('order_changes.row_tip', 'Tip for your courier'), value: price(pricing.tipCents), strong: false })
    if (kind === 'priority')
      rows.push({ label: say('order_changes.row_priority', 'Priority delivery'), value: price(pricing.priorityFeeCents), strong: false })
    if (kind === 'items')
      rows.push({ label: say('order_changes.row_items', 'Food and drink'), value: price(pricing.subtotalCents), strong: false })
    if (kind === 'address')
      rows.push({ label: say('order_changes.row_delivery', 'Delivery'), value: price(pricing.deliveryFeeCents), strong: false })

    rows.push(amountCents < 0
      ? { label: say('order_changes.row_less', 'Taken off your order'), value: price(-amountCents), strong: false }
      : { label: say('order_changes.row_added', 'Added to your order'), value: price(amountCents), strong: false })
    rows.push({ label: say('order_changes.row_total', 'New total'), value: price(pricing.totalCents), strong: true })

    return rows
  }

  /** How the difference is paid, in one sentence under the figures. */
  function paymentNote(): string {
    const quote: AdjustmentQuote | null = page.quote()
    if (!quote || quote.amountCents === 0)
      return ''
    if (quote.amountCents < 0)
      return say('order_changes.note_less', 'You have not paid yet, so you simply pay less.')

    return quote.needsPayment
      ? say('order_changes.note_separate', 'Your order is already paid, so this is a separate payment.')
      : say('order_changes.note_unpaid', 'You have not paid yet, so this is added to what you pay.')
  }

  /** The one button: what pressing it does and what it costs, or what it is still waiting for. */
  function confirmLabel(): string {
    const quote: AdjustmentQuote | null = page.quote()
    const { kind, saving, quoting, error } = page.sheet()
    const amount = price(Math.max(0, quote?.amountCents ?? 0))

    if (saving)
      return say('order_changes.saving', 'Updating your order')
    if (!quote) {
      if (error)
        return say('order_changes.change_unavailable', 'Change unavailable')
      if (quoting || kind === 'priority')
        return say('order_changes.pricing', 'Getting the price')
      if (kind === 'tip')
        return say('order_changes.tip_choose', 'Choose an amount')
      if (kind === 'items')
        return say('order_changes.items_choose', 'Choose something to add')

      return say('order_changes.address_choose', 'Confirm an address first')
    }

    if (kind === 'tip')
      return say('order_changes.tip_confirm', 'Add {amount}').replace('{amount}', amount)
    if (kind === 'priority')
      return say('order_changes.priority_confirm', 'Upgrade for {amount}').replace('{amount}', amount)
    if (kind === 'items')
      return say('order_changes.items_confirm', 'Add to order for {amount}').replace('{amount}', amount)

    return quote && quote.amountCents > 0
      ? say('order_changes.address_confirm_amount', 'Deliver here for {amount} more').replace('{amount}', amount)
      : say('order_changes.address_confirm', 'Deliver here')
  }

  /* ---------------------------------------------------------------- tip -- */

  function tipFor(percent: number): number {
    return Math.round(((page.account()?.subtotalCents ?? 0) * percent) / 100)
  }

  /** How much more this order can still be tipped. */
  function tipRoom(): number {
    return MAX_TIP_CENTS - (page.account()?.tipCents ?? 0)
  }

  function tipWithinBounds(cents: number): boolean {
    return cents >= MIN_TIP_CENTS && cents <= MAX_TIP_CENTS && cents <= tipRoom()
  }

  /** "You already tipped $5.00", so a second tip is not mistaken for the first. */
  function tippedLabel(): string {
    const tipped = page.account()?.tipCents ?? 0
    return tipped > 0
      ? say('order_changes.tip_already', 'You already tipped {amount}').replace('{amount}', price(tipped))
      : say('order_changes.tip_none', 'You have not tipped yet. All of it goes to your courier.')
  }

  /** The percentages, of the food, that come to a tip the server would take. */
  function tipPresets(): Array<{ percent: number, label: string, amount: string, selected: boolean }> {
    return TIP_PERCENTS
      .filter(percent => tipWithinBounds(tipFor(percent)))
      .map(percent => ({
        percent,
        label: `${percent}%`,
        amount: price(tipFor(percent)),
        selected: page.sheet().tipPercent === percent,
      }))
  }

  function setTipPercent(percent: number): void {
    patch({ tipPercent: percent, tipCents: tipFor(percent), draft: '', error: '' })
    void requestQuote()
  }

  function setTipDraft(text: string): void {
    const cents = centsFrom(text)
    patch({ draft: text, tipPercent: 0, tipCents: cents !== null && tipWithinBounds(cents) ? cents : 0, error: '' })
    void requestQuote()
  }

  /** Something typed that is not a tip this order can take. */
  function tipDraftInvalid(): boolean {
    const sheet = page.sheet()
    return String(sheet.draft).trim() !== '' && sheet.tipCents === 0
  }

  function tipHint(): string {
    return say('order_changes.tip_hint', 'Between {min} and {max}.')
      .replace('{min}', price(MIN_TIP_CENTS))
      .replace('{max}', price(Math.max(MIN_TIP_CENTS, Math.min(MAX_TIP_CENTS, tipRoom()))))
  }

  /* ----------------------------------------------------------- priority -- */

  /** When it would arrive, in the restaurant's own time. */
  function arrivalLabel(): string {
    const arrival = page.quote()?.arrival
    const order = page.order()
    if (!arrival || !order)
      return ''

    return say('tracking.arrives_window', 'Arrives {window}')
      .replace('{window}', timeWindowLabel(arrival.earliest, arrival.latest, order.timeZone))
  }

  /* -------------------------------------------------------------- items -- */

  async function loadMenu(mine: number): Promise<void> {
    const slug = page.order()?.business?.slug
    if (!slug)
      return

    try {
      const response = await fetch(`/api/businesses/${encodeURIComponent(slug)}/menu`)
      const payload = await response.json()
      if (mine === opening && response.ok)
        page.menu.set(payload.data)
      else if (mine === opening)
        patch({ error: unavailable() })
    }
    catch {
      if (mine === opening)
        patch({ error: unavailable() })
    }
  }

  function sections(): any[] {
    return (page.menu()?.sections ?? []).filter((section: any) => section.items.length > 0)
  }

  function itemById(id: number): any {
    return menuItems(page.menu()).get(Number(id)) ?? null
  }

  function itemCanBeAdded(id: number): boolean {
    const item = itemById(id)
    return Boolean(item && item.availableAtMenuTime !== false && !page.sheet().saving && !page.sheet().payingId)
  }

  function setCart(lines: any[]): void {
    if (page.sheet().saving || page.sheet().payingId)
      return
    page.cart.set(lines)
    void requestQuote()
  }

  function qtyOf(id: number): number {
    return page.cart()
      .filter((line: any) => line.productId === Number(id))
      .reduce((total: number, line: any) => total + line.quantity, 0)
  }

  function lastLineFor(id: number): number {
    const lines = page.cart()

    for (let index = lines.length - 1; index >= 0; index--) {
      if (lines[index].productId === Number(id))
        return index
    }

    return -1
  }

  function setLineQuantity(index: number, quantity: number): void {
    setCart(quantity < 1
      ? page.cart().filter((_: any, position: number) => position !== index)
      : page.cart().map((line: any, position: number) => position === index ? { ...line, quantity: Math.min(50, quantity) } : line))
  }

  /** The plus on a menu row: straight in, the same again, or the choices first. See `cartHandlers.addOne`. */
  function addOne(id: number): void {
    if (!itemCanBeAdded(id))
      return

    const item = itemById(id)
    const existing = lastLineFor(id)

    if (existing >= 0)
      setLineQuantity(existing, page.cart()[existing].quantity + 1)
    else if ((item.groups ?? []).length > 0)
      openItem(id)
    else if (page.cart().length < MAX_ADDED_LINES)
      setCart([...page.cart(), basketLine(item, 1, defaultChoices(item), '')])
  }

  /** The minus: one off the line most recently added, so plus then minus undoes itself. */
  function removeOne(id: number): void {
    const index = lastLineFor(id)
    if (index >= 0)
      setLineQuantity(index, page.cart()[index].quantity - 1)
  }

  function openItem(id: number): void {
    const item = itemById(id)
    if (item && itemCanBeAdded(id))
      page.config.set({ item, quantity: 1, choices: defaultChoices(item), note: '', error: '' })
  }

  function closeItem(): void {
    page.config.set(null)
  }

  function setConfig(field: string, value: unknown): void {
    if (page.config())
      page.config.set({ ...page.config(), [field]: value })
  }

  function chosenIn(groupId: number, optionId: number): boolean {
    return (page.config()?.choices[groupId] ?? []).includes(optionId)
  }

  function toggleChoice(group: any, optionId: number): void {
    const config = page.config()
    const next = config && toggledChoices(group, config.choices[group.id] ?? [], optionId)
    if (next)
      setConfig('choices', { ...config.choices, [group.id]: next })
  }

  function setConfigQuantity(quantity: number): void {
    setConfig('quantity', Math.max(1, Math.min(50, quantity)))
  }

  function configPrice(): string {
    return price(configuredCents(page.config()))
  }

  function addConfigured(): void {
    const config = page.config()
    if (!config || !itemCanBeAdded(config.item.id) || page.cart().length >= MAX_ADDED_LINES)
      return

    const unanswered = unansweredGroup(config.item, config.choices)
    if (unanswered) {
      setConfig('error', say('cart.group_needs_choice', 'Pick an option for "{group}".').replace('{group}', unanswered.name))
      return
    }

    page.config.set(null)
    setCart([...page.cart(), basketLine(config.item, config.quantity, config.choices, String(config.note).slice(0, 300))])
  }

  function linePrice(line: any): string {
    return price(basketLineCents(itemById(line.productId), line))
  }

  /* ------------------------------------------------------------ address -- */

  async function loadAddresses(mine: number): Promise<void> {
    const response = await apiGet('/api/addresses').catch(() => null)
    if (!response?.ok)
      return

    const { data } = await response.json()
    const market = page.account()?.market
    // Only an address already confirmed for this market can be used as it is.
    // Any other has to go through the check, and its fields are a start on that.
    if (mine === opening)
      page.addresses.set(data.filter((address: any) => !address.verifiedMarket || address.verifiedMarket === market))
  }

  function chooseAddress(address: any): void {
    checkingAddress += 1
    const confirmed = Boolean(address.verifiedMarket) && address.verifiedMarket === page.account()?.market
    patch({
      address: confirmed ? address : null,
      addressLine: address.line,
      addressCity: address.city,
      addressPostalCode: address.postalCode ?? '',
      addressError: '',
      addressBusy: false,
    })
    void requestQuote()
  }

  /** Typing over a confirmed address makes it an unconfirmed one, and its price goes with it. */
  function setAddressField(field: 'addressLine' | 'addressCity' | 'addressPostalCode', value: string): void {
    checkingAddress += 1
    patch({ [field]: value, address: null, addressError: '', addressBusy: false })
    void requestQuote()
  }

  function addressComplete(): boolean {
    const sheet = page.sheet()
    return Boolean(sheet.addressLine.trim() && sheet.addressCity.trim()
      && (page.account()?.market !== 'los-angeles' || sheet.addressPostalCode.trim()))
  }

  /** The same check the checkout runs: is this a real place, and one this restaurant delivers to. */
  async function checkAddress(): Promise<void> {
    const sheet = page.sheet()
    if (sheet.addressBusy || !addressComplete())
      return

    // A new draft or a saved address replaces the one sent for verification.
    const mine = ++checkingAddress
    patch({ addressBusy: true, addressError: '' })
    try {
      const response = await send('/api/addresses/confirm', {
        businessSlug: page.order()?.business?.slug ?? '',
        line: sheet.addressLine,
        city: sheet.addressCity,
        postalCode: sheet.addressPostalCode,
      })
      const payload = await response.json()
      if (mine !== checkingAddress)
        return
      if (!response.ok) {
        patch({ addressBusy: false, addressError: payload.message || say('checkout.address_lookup_unavailable', 'That address could not be checked just now.') })
        return
      }
      patch({ addressBusy: false, address: payload.data })
      void requestQuote()
    }
    catch {
      if (mine === checkingAddress)
        patch({ addressBusy: false, addressError: say('checkout.address_lookup_unavailable', 'That address could not be checked just now.') })
    }
  }

  return {
    can,
    open,
    close,
    arrive,
    resume,
    ready,
    confirm,
    paid,
    price,
    quoteRows,
    paymentNote,
    confirmLabel,
    tippedLabel,
    tipPresets,
    setTipPercent,
    setTipDraft,
    tipDraftInvalid,
    tipHint,
    arrivalLabel,
    sections,
    itemById,
    itemCanBeAdded,
    qtyOf,
    addOne,
    removeOne,
    openItem,
    closeItem,
    setConfig,
    chosenIn,
    toggleChoice,
    setConfigQuantity,
    configPrice,
    addConfigured,
    setLineQuantity,
    linePrice,
    groupRule: (group: any) => groupRuleLabel(group, say),
    optionPrice: (option: any) => optionPriceLabel(option, price),
    chooseAddress,
    setAddressField,
    addressComplete,
    checkAddress,
  }
}
