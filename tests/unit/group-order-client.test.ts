import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { cartHandlers, newFlow } from '../../resources/functions/cart'
import { groupHandlers, newGroupFlow, othersInGroup } from '../../resources/functions/group-order'

/**
 * A group order, on the page.
 *
 * The real cart and the real group module, wired the way the place page wires
 * them, over a small group server kept in memory. What matters here is the
 * redirection: once somebody has joined, their basket is their part of the
 * group and nothing of it is kept in this browser, a guest is never offered a
 * checkout, and the host's checkout names the group instead of sending lines.
 */

function signal<T>(initial: T): any {
  let value = initial
  const read: any = () => value
  read.set = (next: T) => { value = next }
  return read
}

const FOCACCIA = { id: 1, name: 'Focaccia', priceCents: 600, photo: '', photoBlur: '', allergens: [], groups: [] }
const OLIVES = { id: 2, name: 'Olives', priceCents: 300, photo: '', photoBlur: '', allergens: [], groups: [] }
const MENU = {
  business: { name: 'Nonna Pia', currency: 'usd', offersDelivery: true, offersPickup: true, offersDineIn: false, prepTimeMinutes: 20 },
  sections: [{ name: 'Menu', items: [FOCACCIA, OLIVES] }],
}
const CODE = '0123456789abcdef0123456789abcdef'

/** A group as the API would describe it to one viewer. */
function groupServer(viewer: { host: boolean }) {
  const state = {
    status: 'open' as string,
    hostName: 'Chris',
    /** Lines by member name; `me` is the viewer's own. */
    lines: new Map<string, any[]>(),
    myName: viewer.host ? 'Chris' : '',
    refuseWrites: '' as string,
    writes: [] as any[],
    requests: [] as Array<{ url: string, body: any }>,
    nextId: 1,
  }

  function view() {
    const members = [...state.lines.entries()].filter(([, lines]) => lines.length > 0).map(([name, lines]) => ({
      name,
      mine: name === state.myName,
      host: name === state.hostName,
      lines,
      subtotalCents: lines.reduce((sum, line) => sum + line.lineCents, 0),
    }))
    return {
      code: CODE,
      status: state.status,
      hostName: state.hostName,
      isHost: viewer.host,
      myName: members.some(member => member.mine) || viewer.host ? state.myName : '',
      business: { slug: 'nonna-pia', name: 'Nonna Pia', currency: 'usd' },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      members,
      memberCount: members.length,
      lineCount: members.reduce((sum, member) => sum + member.lines.length, 0),
      subtotalCents: members.reduce((sum, member) => sum + member.subtotalCents, 0),
      trackingToken: state.status === 'ordered' && viewer.host ? 'receipt-1' : null,
    }
  }

  function line(raw: any) {
    const item = [FOCACCIA, OLIVES].find(candidate => candidate.id === raw.productId)!
    return { id: state.nextId++, productId: raw.productId, name: item.name, quantity: raw.quantity, modifierIds: raw.modifierIds ?? [], labels: [], notes: raw.notes ?? '', unitCents: item.priceCents, lineCents: item.priceCents * raw.quantity }
  }

  async function fetch(url: string, request?: RequestInit): Promise<Response> {
    const body = request?.body ? JSON.parse(String(request.body)) : null
    state.requests.push({ url, body })

    if (url === '/api/groups' && request?.method === 'POST') {
      state.myName = body.name
      state.hostName = body.name
      return Response.json({ data: view() }, { status: 201 })
    }
    if (url.startsWith(`/api/groups/${CODE}?`))
      return Response.json({ data: view() })
    if (url === `/api/groups/${CODE}/lines`) {
      if (state.refuseWrites)
        return Response.json({ message: state.refuseWrites }, { status: 409 })
      state.myName = body.name
      state.writes.push(body)
      state.lines.set(body.name, body.lines.map(line))
      return Response.json({ data: view() })
    }
    if (url === `/api/groups/${CODE}/status`) {
      state.status = body.status
      return Response.json({ data: view() })
    }
    const removal = /\/lines\/(\d+)\/remove$/.exec(url)
    if (removal) {
      for (const [name, lines] of state.lines)
        state.lines.set(name, lines.filter(entry => entry.id !== Number(removal[1])))
      return Response.json({ data: view() })
    }
    if (url.endsWith('/order-times'))
      return Response.json({ data: null })
    if (url === '/api/orders/quote')
      return Response.json({ data: { subtotalCents: 1500, totalCents: 1700, tipCents: 0, deliveryFeeCents: 0 } })
    if (url === '/api/orders') {
      state.status = 'ordered'
      return Response.json({ data: { orderId: 1, trackingToken: 'receipt-1' } }, { status: 201 })
    }
    if (url === '/api/addresses')
      return Response.json({ data: [] })
    return new Response('unexpected', { status: 404 })
  }

  return { state, view, fetch, others: (name: string, raw: any[]) => state.lines.set(name, raw.map(line)) }
}

function build() {
  const cartPage = {
    slug: 'nonna-pia',
    menu: signal<any>(MENU),
    cart: signal<any[]>([]),
    cartOpen: signal(false),
    config: signal<any>(null),
    checkout: signal<any>({ fulfilment: 'pickup', tipCents: 0, note: '', address: null, addressLine: '', addressLabel: '', addressError: '' }),
    addresses: signal<any[]>([]),
    quote: signal<any>(null),
    placed: signal<any>(null),
    cartError: signal(''),
    flow: signal<any>(newFlow()),
  }
  const cart = cartHandlers(cartPage)
  const groupPage = { slug: 'nonna-pia', group: signal<any>(null), groupFlow: signal<any>(newGroupFlow()), cart: cartPage.cart, menu: cartPage.menu, cartOpen: cartPage.cartOpen }
  const group = groupHandlers(groupPage, cart)

  return { cartPage, cart, groupPage, group }
}

const held = new Map<string, string>()
const original = { fetch: globalThis.fetch, location: Object.getOwnPropertyDescriptor(globalThis, 'location'), history: Object.getOwnPropertyDescriptor(globalThis, 'history') }

function visit(search: string): void {
  const location = { search, origin: 'https://tipami.example.invalid', href: `https://tipami.example.invalid/places/nonna-pia${search}`, pathname: '/places/nonna-pia' }
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location })
  Object.defineProperty(globalThis, 'history', { configurable: true, value: {
    state: null,
    replaceState: (_state: unknown, _title: string, href: string) => {
      const url = new URL(href)
      location.search = url.search
      location.href = url.href
    },
  } })
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn++)
    await Bun.sleep(0)
}

beforeEach(() => {
  held.clear()
  // `send` reads the CSRF cookie, and the poll asks whether anybody is looking.
  ;(globalThis as any).document = { cookie: '', visibilityState: 'visible' }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => { held.set(key, String(value)) },
    removeItem: (key: string) => { held.delete(key) },
  } })
  visit('')
})

afterEach(() => {
  globalThis.fetch = original.fetch
  if (original.location)
    Object.defineProperty(globalThis, 'location', original.location)
  if (original.history)
    Object.defineProperty(globalThis, 'history', original.history)
})

describe('othersInGroup', () => {
  test('counts what the others added, for the host of a live group and nobody else', () => {
    const members = [{ mine: true, lines: [{ quantity: 2 }] }, { mine: false, lines: [{ quantity: 1 }, { quantity: 3 }] }]

    expect(othersInGroup({ status: 'open', isHost: true, members })).toBe(4)
    expect(othersInGroup({ status: 'locked', isHost: true, members })).toBe(4)
    expect(othersInGroup({ status: 'open', isHost: false, members })).toBe(0)
    expect(othersInGroup({ status: 'ordered', isHost: true, members })).toBe(0)
    expect(othersInGroup(null)).toBe(0)
  })
})

describe('starting a group order', () => {
  test('asks for a name, makes the page the group\'s, and takes the basket along', async () => {
    const server = groupServer({ host: true })
    ;(globalThis as any).fetch = server.fetch
    const { cartPage, cart, groupPage, group } = build()
    await group.load()

    cart.addOne(FOCACCIA.id)
    expect(held.has('tipami.cart.nonna-pia')).toBe(true)
    expect(group.canStartGroup()).toBe(true)

    group.openGroupStart()
    expect(groupPage.groupFlow().sheet).toBe('start')
    await group.startGroup()
    expect(groupPage.groupFlow().error).toBe('Add your name so the others know whose order this is.')
    expect(server.state.requests.some(request => request.url === '/api/groups')).toBe(false)

    group.setGroupName('Chris')
    await group.startGroup()
    await settle()

    expect(groupPage.group()).toMatchObject({ code: CODE, isHost: true, myName: 'Chris' })
    expect(globalThis.location.search).toBe(`?group=${CODE}`)
    expect(groupPage.groupFlow().sheet).toBe('share')
    expect(group.groupShareLink()).toBe(`https://tipami.example.invalid/places/nonna-pia?group=${CODE}`)
    expect(group.groupJoined()).toBe(true)
    expect(group.groupHost()).toBe(true)
    expect(group.groupGuest()).toBe(false)
    // What was already in the basket is the host's part of the group now,
    // and this browser no longer keeps a copy that could come back.
    expect(server.state.writes).toEqual([{ name: 'Chris', lines: [{ productId: 1, quantity: 1, modifierIds: [], notes: '' }] }])
    expect(held.has('tipami.cart.nonna-pia')).toBe(false)
    expect(cartPage.cart().length).toBe(1)
    expect(group.canStartGroup()).toBe(false)
    group.stop()
  })

  test('is not offered at a table, or where ordering is paused', async () => {
    visit('?table=T1&tab=4')
    const atTable = build()
    expect(atTable.group.canStartGroup()).toBe(false)

    visit('')
    const paused = build()
    paused.cartPage.menu.set({ ...MENU, business: { ...MENU.business, ordersPaused: true } })
    expect(paused.group.canStartGroup()).toBe(false)
  })
})

describe('joining from the link', () => {
  test('asks for a name once, then every change to the basket is written to the group', async () => {
    visit(`?group=${CODE}`)
    const server = groupServer({ host: false })
    server.others('Chris', [{ productId: 1, quantity: 2 }])
    ;(globalThis as any).fetch = server.fetch
    const { cartPage, cart, groupPage, group } = build()

    await group.load()
    expect(groupPage.groupFlow().sheet).toBe('join')
    expect(group.groupJoined()).toBe(false)
    expect(group.groupBanner()).toBe("You're adding to Chris's group order.")

    group.joinGroup()
    expect(groupPage.groupFlow().error).not.toBe('')
    group.setGroupName('  Ana  ')
    group.joinGroup()
    expect(groupPage.groupFlow().sheet).toBe('')
    expect(group.groupJoined()).toBe(true)
    expect(group.groupGuest()).toBe(true)
    expect(groupPage.group().myName).toBe('Ana')

    cart.addOne(OLIVES.id)
    await settle()
    cart.addOne(OLIVES.id)
    await settle()

    expect(server.state.writes.at(-1)).toEqual({ name: 'Ana', lines: [{ productId: 2, quantity: 2, modifierIds: [], notes: '' }] })
    expect(held.has('tipami.cart.nonna-pia')).toBe(false)
    expect(group.groupOthers().map((member: any) => member.name)).toEqual(['Chris'])
    expect(group.groupSummary()).toBe('2 people, 4 items')
    expect(group.groupCheckoutLines()).toEqual([])
    expect(group.groupPrice(1200)).toBe('$12.00')

    // A guest adds and is done: no quote is asked for, and no checkout begins.
    cart.openCart()
    await settle()
    cart.startCheckout()
    expect(cartPage.flow().step).toBe('cart')
    expect(cartPage.quote()).toBe(null)
    expect(server.state.requests.some(request => request.url === '/api/orders/quote')).toBe(false)
    group.stop()
  })

  test('a reload finds the member again by the name this browser gave, and their lines in the group', async () => {
    visit(`?group=${CODE}`)
    const server = groupServer({ host: false })
    server.state.myName = 'Ana'
    server.others('Ana', [{ productId: 2, quantity: 3 }])
    ;(globalThis as any).fetch = server.fetch
    const { cartPage, groupPage, group } = build()

    await group.load()

    expect(groupPage.groupFlow().sheet).toBe('')
    expect(group.groupJoined()).toBe(true)
    expect(cartPage.cart().map((line: any) => [line.name, line.quantity, line.unitCents])).toEqual([['Olives', 3, 300]])
    // Nothing changed, so nothing is written back.
    expect(server.state.writes).toEqual([])
    group.stop()
  })

  test('a refused change says why and shows what the group really holds', async () => {
    visit(`?group=${CODE}`)
    const server = groupServer({ host: false })
    server.state.myName = 'Ana'
    server.others('Ana', [{ productId: 2, quantity: 1 }])
    ;(globalThis as any).fetch = server.fetch
    const { cartPage, cart, groupPage, group } = build()
    await group.load()

    server.state.refuseWrites = 'Additions are closed: the order is being checked out.'
    cart.addOne(FOCACCIA.id)
    await settle()

    expect(groupPage.groupFlow().error).toBe('Additions are closed: the order is being checked out.')
    expect(cartPage.cart().map((line: any) => line.name)).toEqual(['Olives'])
    group.stop()
  })

  test('a link to a group that is gone leaves an ordinary page', async () => {
    visit(`?group=${CODE}`)
    ;(globalThis as any).fetch = async () => Response.json({ message: 'No group order with that link.' }, { status: 404 })
    const { cart, groupPage, group } = build()

    await group.load()

    expect(groupPage.group()).toBe(null)
    expect(globalThis.location.search).toBe('')
    expect(group.groupJoined()).toBe(false)
    cart.addOne(FOCACCIA.id)
    expect(held.has('tipami.cart.nonna-pia')).toBe(true)
  })

  test('when the host places the order, a guest\'s basket is empty and the page says so', async () => {
    visit(`?group=${CODE}`)
    const server = groupServer({ host: false })
    server.state.myName = 'Ana'
    server.others('Ana', [{ productId: 2, quantity: 1 }])
    ;(globalThis as any).fetch = server.fetch
    const { cartPage, groupPage, group } = build()
    await group.load()
    expect(cartPage.cart().length).toBe(1)

    server.state.status = 'ordered'
    await group.refresh()

    expect(group.groupJoined()).toBe(false)
    expect(cartPage.cart()).toEqual([])
    expect(held.has('tipami.cart.nonna-pia')).toBe(false)
    expect(group.groupBanner()).toBe('This group order was placed.')
    expect(group.groupTrackingUrl()).toBe('')
    expect(groupPage.group().status).toBe('ordered')
  })

  test('when the host calls it off, a guest keeps what they picked as an order of their own', async () => {
    visit(`?group=${CODE}`)
    const server = groupServer({ host: false })
    server.state.myName = 'Ana'
    server.others('Ana', [{ productId: 2, quantity: 2 }])
    ;(globalThis as any).fetch = server.fetch
    const { cartPage, group } = build()
    await group.load()

    server.state.status = 'cancelled'
    await group.refresh()

    expect(group.groupJoined()).toBe(false)
    expect(cartPage.cart().map((line: any) => [line.name, line.quantity])).toEqual([['Olives', 2]])
    expect(JSON.parse(held.get('tipami.cart.nonna-pia')!).lines.length).toBe(1)
  })
})

describe('the host checks out for everybody', () => {
  async function hosting() {
    visit(`?group=${CODE}`)
    const server = groupServer({ host: true })
    server.others('Chris', [{ productId: 1, quantity: 1 }])
    server.others('Ana', [{ productId: 2, quantity: 3 }])
    ;(globalThis as any).fetch = server.fetch
    const built = build()
    await built.group.load()
    return { server, ...built }
  }

  test('reviews each member’s dishes, quantities and instructions together', async () => {
    const { server, group } = await hosting()
    server.others('Ana', [{ productId: 2, quantity: 3, notes: 'Pack separately' }])
    await group.refresh()

    expect(group.groupCheckoutLines()).toMatchObject([
      { name: 'Focaccia', memberName: 'Chris', quantity: 1, lineCents: 600 },
      { name: 'Olives', memberName: 'Ana', quantity: 3, lineCents: 900, notes: 'Pack separately' },
    ])
    expect(group.groupSummary()).toBe('2 people, 4 items')
    server.state.status = 'ordered'
    await group.refresh()
    expect(group.groupCheckoutLines()).toEqual([])
    group.stop()
  })

  test('sees the others\' lines, counts them, and can take one out or stop additions', async () => {
    const { server, groupPage, group } = await hosting()

    expect(group.groupHost()).toBe(true)
    expect(othersInGroup(groupPage.group())).toBe(3)
    expect(group.groupOthers().map((member: any) => [member.name, member.subtotalCents])).toEqual([['Ana', 900]])

    const anaLine = group.groupOthers()[0].lines[0].id
    await group.removeGroupLine(anaLine)
    expect(group.groupOthers()).toEqual([])
    expect(server.state.requests.some(request => request.url === `/api/groups/${CODE}/lines/${anaLine}/remove`)).toBe(true)

    await group.setGroupLocked(true)
    expect(groupPage.group().status).toBe('locked')
    expect(group.groupJoined()).toBe(true)
    await group.setGroupLocked(false)
    expect(groupPage.group().status).toBe('open')
    group.stop()
  })

  test('the quote and the order name the group and send no lines of anybody\'s', async () => {
    const { server, cartPage, cart, group } = await hosting()

    cart.openCart()
    await settle()
    const quote = server.state.requests.findLast(request => request.url === '/api/orders/quote')!
    expect(quote.body).toMatchObject({ businessSlug: 'nonna-pia', groupCode: CODE, lines: [] })

    await cart.placeOrder()
    await settle()

    const placed = server.state.requests.findLast(request => request.url === '/api/orders')!
    expect(placed.body).toMatchObject({ groupCode: CODE, lines: [] })
    expect(placed.body.placementKey).toMatch(/^[0-9a-f-]{36}$/)
    expect(cartPage.placed()).toMatchObject({ orderId: 1 })
    // The placed group is closed, and the host is shown where to follow it.
    expect(group.groupJoined()).toBe(false)
    expect(group.groupTrackingUrl()).toBe('/track?code=receipt-1')
    expect(cartPage.cart()).toEqual([])
  })

  test('with only other people\'s lines in it, the host can still check out', async () => {
    visit(`?group=${CODE}`)
    const server = groupServer({ host: true })
    server.others('Ana', [{ productId: 2, quantity: 1 }])
    ;(globalThis as any).fetch = server.fetch
    const { cartPage, cart, group } = build()
    await group.load()

    expect(cartPage.cart()).toEqual([])
    cart.openCart()
    await settle()
    expect(cartPage.quote()).toMatchObject({ totalCents: 1700 })

    cartPage.flow.set({ ...cartPage.flow(), addonsSeen: true })
    cart.startCheckout()
    expect(cartPage.flow().step).toBe('checkout')
    group.stop()
  })

  test('calling it off gives the host their own lines back as an ordinary basket', async () => {
    const { server, cartPage, groupPage, group } = await hosting()

    await group.cancelGroup()

    expect(server.state.status).toBe('cancelled')
    expect(groupPage.group()).toBe(null)
    expect(globalThis.location.search).toBe('')
    expect(cartPage.cart().map((line: any) => line.name)).toEqual(['Focaccia'])
    expect(JSON.parse(held.get('tipami.cart.nonna-pia')!).lines.length).toBe(1)
  })
})
