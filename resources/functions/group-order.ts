import type { GroupLineView, GroupView } from '../../app/Actions/Order/group'
import type { BasketStore } from './cart'
import { hasNativeMobileHost, share as nativeShare } from '@stacksjs/mobile'
import { apiGet, money, send } from './session'

/**
 * A group order, on the restaurant's page.
 *
 * Somebody starts it here and shares its link. Everybody who opens the link
 * adds what they want under their own name, and the person who started it
 * checks out once for all of it.
 *
 * For whoever has joined, the basket on this page stops being this browser's
 * own. It is their part of the group: every change is written to the group,
 * where the others see it, and what the group holds for them is what the
 * basket shows. That redirection is the whole of what this module does to the
 * ordering code, through the `BasketStore` it hands to `cartHandlers`. The
 * menu rows, the item drawer and the checkout steps are the same ones an
 * order of one uses.
 *
 * As with the cart, the signals are declared by the page and passed in: stx
 * only wires up the signals it can see in the page's own script.
 */

/** What a group's sheet is doing. Declared by the page and by the tests alike. */
export function newGroupFlow() {
  return {
    /** '' for none, 'start' to name the host, 'join' to name a guest, 'share' to hand out the link. */
    sheet: '' as '' | 'start' | 'join' | 'share',
    name: '',
    error: '',
    busy: false,
    copied: false,
  }
}

export interface GroupSignals {
  slug: string
  /** The group this page is part of, as the server last described it, or null. */
  group: any
  groupFlow: any
  cart: any
  menu: any
  cartOpen: any
}

/** The few things this module asks of the ordering code. */
export interface GroupCart {
  useBasketStore: (store: BasketStore | null) => void
  basketFrom: (lines: any[]) => any[]
  /** Set the basket and keep it wherever baskets are kept right now. */
  keepBasket: (lines: any[]) => void
  forgetBasket: () => void
  refreshQuote: () => unknown
}

/** How often the page asks what the others have added, while somebody is looking at it. */
export const GROUP_POLL_MS = 5000

const NAME_KEY = 'tipami.group.name'

/** Whether a group can still be added to or checked out. */
function live(group: any): boolean {
  return Boolean(group) && (group.status === 'open' || group.status === 'locked')
}

/**
 * How many things the others have put in, for the person checking out.
 *
 * The count beside the basket button is of what will be ordered. For the
 * person who started a group that is everybody's lines, and for everybody
 * else it is their own, which is all they are answerable for.
 */
export function othersInGroup(group: any): number {
  if (!live(group) || !group.isHost)
    return 0

  return group.members
    .filter((member: any) => !member.mine)
    .reduce((total: number, member: any) => total + member.lines.reduce((sum: number, line: any) => sum + line.quantity, 0), 0)
}

/** A basket as the group stores it: what was chosen, and nothing a client could misstate about its price. */
function wire(lines: any[]): Array<Record<string, unknown>> {
  return lines.map(line => ({
    productId: line.productId,
    quantity: line.quantity,
    // Sorted, so the same choices compare equal however they were tapped.
    modifierIds: [...(line.modifierIds ?? [])].map(Number).sort((a, b) => a - b),
    notes: line.notes ?? '',
  }))
}

export function groupHandlers(page: GroupSignals, cart: GroupCart) {
  const { slug } = page

  function say(key: string, english: string): string {
    const tipami = (globalThis as any).Tipami
    return tipami && tipami.t ? tipami.t(key, english) : english
  }

  function setFlow(fields: Record<string, unknown>): void {
    page.groupFlow.set({ ...page.groupFlow(), ...fields })
  }

  /** The code in this page's address, which is what makes it a group's page. */
  function codeInAddress(): string {
    const code = new URLSearchParams(globalThis.location?.search ?? '').get('group') ?? ''
    return /^[a-z0-9]{20,40}$/i.test(code) ? code.toLowerCase() : ''
  }

  function setAddress(code: string): void {
    try {
      const url = new URL(globalThis.location.href)
      if (code)
        url.searchParams.set('group', code)
      else
        url.searchParams.delete('group')
      globalThis.history.replaceState(globalThis.history.state, '', url.href)
    }
    catch {
      // A page that cannot rewrite its address still has the group in memory.
    }
  }

  /** The name this browser last gave, so the second group does not ask again. */
  function knownName(): string {
    try {
      return localStorage.getItem(NAME_KEY) ?? ''
    }
    catch {
      return ''
    }
  }

  /** The name given to this group, which is what makes this browser a member after a reload. */
  function nameIn(code: string): string {
    try {
      return localStorage.getItem(`${NAME_KEY}.${code}`) ?? ''
    }
    catch {
      return ''
    }
  }

  function keepName(name: string, code: string): void {
    try {
      localStorage.setItem(NAME_KEY, name)
      localStorage.setItem(`${NAME_KEY}.${code}`, name)
    }
    catch {}
  }

  // What this browser calls itself in the group. Mirrored into the group
  // signal as `myName`, which is what the page's bindings read.
  let myName = ''
  let lastSent = ''
  let saving = false
  let queued: any[] | null = null
  let pollTimer: ReturnType<typeof setTimeout> | undefined

  function myLines(group: any): any[] {
    return group?.members.find((member: any) => member.mine)?.lines ?? []
  }

  /**
   * Whether this browser's basket is its part of the group right now.
   *
   * Still true for a guest once the host has stopped additions: their lines
   * are in the order, and a basket that quietly became their own again would
   * offer them a checkout for food already on somebody else's bill.
   */
  function joined(): boolean {
    const group = page.group()
    return live(group) && Boolean(group.myName)
  }

  function isHost(): boolean {
    return joined() && Boolean(page.group().isHost)
  }

  function isGuest(): boolean {
    return joined() && !page.group().isHost
  }

  const store: BasketStore = {
    active: joined,
    guest: isGuest,
    save: lines => void save(lines),
    size: () => page.group()?.lineCount ?? 0,
    // The host's request names the group. The lines are the group's own rows.
    request: () => isHost() ? { groupCode: page.group().code, lines: [] } : {},
    settled: () => void refresh(),
  }

  /** Put the group's copy of my lines in the basket, when it differs from what is there. */
  function adopt(group: any): void {
    const theirs = JSON.stringify(wire(myLines(group)))
    if (theirs === JSON.stringify(wire(page.cart())))
      return

    lastSent = theirs
    page.cart.set(cart.basketFrom(myLines(group)))
  }

  /**
   * Take the server's word for the group.
   *
   * My own lines are adopted only when nothing of mine is on its way there: a
   * poll that lands between a tap and its save would otherwise put the dish
   * back that was just taken out.
   */
  function accept(group: any): void {
    const before = page.group()
    const wasJoined = joined()
    if (group?.myName)
      myName = group.myName
    page.group.set({ ...group, myName: group.myName || myName })

    if (wasJoined && !live(group)) {
      // Placed: these lines are on the host's order now, not in a basket.
      // Called off or run out: they are mine again, to order alone if I like.
      if (group.status === 'ordered')
        page.cart.set([])
      else
        cart.keepBasket(page.cart())
      return
    }

    if (joined() && !saving && !queued)
      adopt(group)
    // What anybody added or changed moves what the host is about to pay.
    if (isHost() && before && (before.lineCount !== group.lineCount || before.subtotalCents !== group.subtotalCents))
      void cart.refreshQuote()
  }

  async function refresh(): Promise<void> {
    const code = page.group()?.code || codeInAddress()
    if (!code)
      return

    try {
      const response = await apiGet(`/api/groups/${encodeURIComponent(code)}?business=${encodeURIComponent(slug)}`, 'no-store')
      if (response.status === 404) {
        leave()
        return
      }
      if (response.ok)
        accept((await response.json()).data)
    }
    catch {
      // Offline for a moment: the last answer stays on the screen.
    }
  }

  /**
   * Write my lines to the group, one request at a time.
   *
   * The newest basket wins. A second change made while the first is on its
   * way is sent after it, and anything in between is skipped, since each
   * request carries the whole basket.
   */
  async function save(lines: any[]): Promise<void> {
    const body = JSON.stringify(wire(lines))
    if (body === lastSent && !saving)
      return
    if (saving) {
      queued = lines
      return
    }

    saving = true
    lastSent = body
    try {
      const response = await send(`/api/groups/${encodeURIComponent(page.group().code)}/lines`, { name: myName, lines: wire(lines) })
      const payload = await response.json().catch(() => ({}))
      if (response.ok) {
        saving = false
        setFlow({ error: '' })
        if (queued) {
          const next = queued
          queued = null
          await save(next)
          return
        }
        accept(payload.data)
        return
      }

      // Refused: closed while they were choosing, or full. Say why, and show
      // what the group actually holds for them.
      saving = false
      queued = null
      lastSent = ''
      setFlow({ error: payload.message || say('group_order.failed', 'That could not be added to the group order.') })
      await refresh()
    }
    catch {
      saving = false
      lastSent = ''
      setFlow({ error: say('group_order.failed', 'That could not be added to the group order.') })
    }
  }

  function poll(): void {
    clearTimeout(pollTimer)
    if (!live(page.group()))
      return

    pollTimer = setTimeout(async () => {
      // Nobody is looking: the next look asks again.
      if (globalThis.document?.visibilityState !== 'hidden')
        await refresh()
      poll()
    }, GROUP_POLL_MS)
  }

  /** This page stops being a group's page. The basket is this browser's again. */
  function leave(): void {
    clearTimeout(pollTimer)
    myName = ''
    lastSent = ''
    queued = null
    page.group.set(null)
    setAddress('')
    setFlow({ sheet: '', error: '' })
  }

  /** Become a member: the basket on this page is now my part of the group. */
  function enter(name: string): void {
    myName = name
    const group = { ...page.group(), myName: name }
    keepName(name, group.code)
    page.group.set(group)
    const mine = myLines(group)

    // What I had already picked before joining comes with me, once, and the
    // browser's own copy is dropped so it cannot come back as a second basket.
    if (mine.length === 0 && page.cart().length > 0)
      void save(page.cart())
    else
      adopt(group)
    cart.forgetBasket()
  }

  /* --------------------------------------------------------------- starting -- */

  function canStart(): boolean {
    const business = page.menu()?.business
    const table = new URLSearchParams(globalThis.location?.search ?? '').has('table')
    return Boolean(business && !business.ordersPaused && (business.offersDelivery || business.offersPickup) && !table && !live(page.group()))
  }

  function openStart(): void {
    if (live(page.group())) {
      setFlow({ sheet: 'share', error: '', copied: false })
      return
    }
    if (canStart())
      setFlow({ sheet: 'start', name: knownName(), error: '', busy: false })
  }

  function setGroupName(value: string): void {
    setFlow({ name: value, error: '' })
  }

  function closeGroupSheet(): void {
    // A guest who closes the question without answering is not in the group.
    setFlow({ sheet: '', error: '' })
  }

  async function startGroup(): Promise<void> {
    const flow = page.groupFlow()
    const name = String(flow.name).trim()
    if (flow.busy)
      return
    if (!name) {
      setFlow({ error: say('group_order.name_needed', 'Add your name so the others know whose order this is.') })
      return
    }

    setFlow({ busy: true, error: '' })
    try {
      const response = await send('/api/groups', { businessSlug: slug, name })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) {
        setFlow({ busy: false, error: payload.message || say('group_order.failed_start', 'A group order could not be started here.') })
        return
      }

      page.group.set(payload.data)
      setAddress(payload.data.code)
      enter(name)
      setFlow({ sheet: 'share', busy: false, copied: false })
      poll()
    }
    catch {
      setFlow({ busy: false, error: say('group_order.failed_start', 'A group order could not be started here.') })
    }
  }

  /* ---------------------------------------------------------------- joining -- */

  function joinGroup(): void {
    const name = String(page.groupFlow().name).trim()
    if (!name) {
      setFlow({ error: say('group_order.name_needed', 'Add your name so the others know whose order this is.') })
      return
    }
    if (!live(page.group()))
      return

    enter(name.slice(0, 40))
    setFlow({ sheet: '', error: '' })
  }

  /** Change the name my lines carry, from the banner. */
  function askName(): void {
    setFlow({ sheet: 'join', name: myName || knownName(), error: '' })
  }

  /* ---------------------------------------------------------------- sharing -- */

  function shareLink(): string {
    const group = page.group()
    if (!group)
      return ''
    const origin = globalThis.location?.origin ?? ''
    return `${origin}/places/${encodeURIComponent(slug)}?group=${group.code}`
  }

  function canShare(): boolean {
    return (hasNativeMobileHost() && nativeShare.isAvailable()) || typeof (globalThis.navigator as any)?.share === 'function'
  }

  async function shareGroup(): Promise<void> {
    const group = page.group()
    if (!group)
      return

    const options = {
      title: say('group_order.share_title', 'Group order from {name}').replace('{name}', group.business.name),
      text: say('group_order.share_text', 'Add what you want to our order from {name}.').replace('{name}', group.business.name),
      url: shareLink(),
    }
    try {
      if (hasNativeMobileHost() && nativeShare.isAvailable())
        await nativeShare.share(options)
      else
        await (globalThis.navigator as any).share(options)
    }
    catch {
      // Closing the share sheet without choosing is not an error.
    }
  }

  async function copyGroupLink(): Promise<void> {
    try {
      await globalThis.navigator.clipboard.writeText(shareLink())
      setFlow({ copied: true })
    }
    catch {
      // No clipboard here: the link is on the screen to be selected by hand.
      setFlow({ copied: false })
    }
  }

  /* -------------------------------------------------------- the host's part -- */

  async function hostAction(path: string, body: Record<string, unknown>): Promise<boolean> {
    const group = page.group()
    if (!group?.isHost)
      return false

    try {
      const response = await send(`/api/groups/${encodeURIComponent(group.code)}/${path}`, body)
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) {
        setFlow({ error: payload.message || say('group_order.failed', 'That could not be added to the group order.') })
        await refresh()
        return false
      }
      setFlow({ error: '' })
      accept(payload.data)
      return true
    }
    catch {
      return false
    }
  }

  /** Take somebody's line out. Only the person who started the group is offered this. */
  async function removeGroupLine(lineId: number): Promise<void> {
    await hostAction(`lines/${Number(lineId)}/remove`, {})
  }

  /** Stop taking additions before checking out, or open it again. */
  async function setGroupLocked(locked: boolean): Promise<void> {
    await hostAction('status', { status: locked ? 'locked' : 'open' })
  }

  /** Call the group off. My own lines stay in my basket, as an order of one. */
  async function cancelGroup(): Promise<void> {
    const mine = page.cart()
    if (await hostAction('status', { status: 'cancelled' })) {
      leave()
      // Kept by this browser again, now that no group is keeping it.
      cart.keepBasket(mine)
      void cart.refreshQuote()
    }
  }

  /* ---------------------------------------------------------------- reading -- */

  /** Everybody else's lines, person by person, for under my own in the basket. */
  function groupOthers(): any[] {
    const group = page.group()
    return live(group) ? group.members.filter((member: any) => !member.mine) : []
  }

  function groupCheckoutLines(): Array<GroupLineView & { memberName: string }> {
    const group = page.group() as GroupView | null
    if (!group?.isHost || !live(group))
      return []

    return group.members.flatMap(member => member.lines.map(line => ({ ...line, memberName: member.name })))
  }

  function groupPrice(cents: number): string {
    return money(cents, page.group()?.business.currency)
  }

  function groupLineLabel(line: any): string {
    return `${line.quantity} × ${line.name}`
  }

  /** "3 people, 7 items" for the place the checkout sums the order up. */
  function groupSummary(): string {
    const group = page.group() as GroupView | null
    if (!group)
      return ''
    // One person is not "1 people": each half has its own singular.
    const count = group.members.reduce((total, member) => total + member.lines.reduce((sum, line) => sum + line.quantity, 0), 0)
    const people = (group.memberCount === 1 ? say('group_order.people_one', '{count} person') : say('group_order.people_other', '{count} people'))
      .replace('{count}', String(group.memberCount))
    const items = (count === 1 ? say('group_order.items_one', '{count} item') : say('group_order.items_other', '{count} items'))
      .replace('{count}', String(count))
    return `${people}, ${items}`
  }

  /** The line over the menu that says whose order this page is adding to. */
  function groupBanner(): string {
    const group = page.group()
    if (!group)
      return ''
    if (group.status === 'ordered')
      return say('group_order.placed', 'This group order was placed.')
    if (group.status === 'cancelled')
      return say('group_order.cancelled', 'This group order was called off.')
    if (group.status === 'expired')
      return say('group_order.expired', 'This group order is closed. It was open for a day.')
    if (group.isHost)
      return say('group_order.banner_host', 'Your group order. Share the link and everybody adds their own.')
    if (group.status === 'locked')
      return say('group_order.banner_locked', '{name} has stopped taking additions.').replace('{name}', group.hostName)
    return say('group_order.banner_guest', "You're adding to {name}'s group order.").replace('{name}', group.hostName)
  }

  function groupTrackingUrl(): string {
    const token = page.group()?.trackingToken
    return token ? `/track?code=${encodeURIComponent(token)}` : ''
  }

  /**
   * Find out whether this page is a group's, once the menu and the browser's
   * own basket are in place.
   *
   * After the cart has loaded, deliberately: joining moves whatever the
   * basket already holds into the group, and that has to be the restored
   * basket and not an empty one that fills in a moment later.
   */
  async function load(): Promise<void> {
    cart.useBasketStore(store)
    if (!codeInAddress())
      return

    await refresh()
    const group = page.group()
    if (!live(group))
      return

    // The server knows me by my lines, or as the host, and this browser
    // remembers the name it gave this group. Failing both, the page asks once.
    const name = group.myName || nameIn(group.code)
    if (name)
      enter(name)
    else if (group.status === 'open')
      setFlow({ sheet: 'join', name: knownName(), error: '' })
    poll()
  }

  function stop(): void {
    clearTimeout(pollTimer)
  }

  return {
    load,
    stop,
    refresh,
    groupJoined: joined,
    groupHost: isHost,
    groupGuest: isGuest,
    canStartGroup: canStart,
    openGroupStart: openStart,
    setGroupName,
    closeGroupSheet,
    startGroup,
    joinGroup,
    askGroupName: askName,
    groupShareLink: shareLink,
    canShareGroup: canShare,
    shareGroup,
    copyGroupLink,
    removeGroupLine,
    setGroupLocked,
    cancelGroup,
    groupOthers,
    groupCheckoutLines,
    groupPrice,
    groupLineLabel,
    groupSummary,
    groupBanner,
    groupTrackingUrl,
  }
}
