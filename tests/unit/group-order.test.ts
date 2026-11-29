import { describe, expect, test } from 'bun:test'
import {
  GROUP_LIFETIME_MS,
  GROUP_LINE_LIMIT,
  GROUP_MEMBER_LIMIT,
  groupMemberName,
  normalizeGroupCode,
  putGroupLines,
  readGroupOrder,
  removeGroupLine,
  renameGroupMember,
  setGroupStatus,
  startGroupOrder,
} from '../../app/Actions/Order/group'
import { boardFor } from '../../app/Actions/Merchant/board'
import { placementFingerprint } from '../../app/Actions/Order/placement-attempt'
import { placeOrder, previewOrder } from '../../app/Actions/Order/place'
import { assertDatabaseCount, assertDatabaseHas, factory, refreshDatabase } from '../support/database'

/**
 * Group orders: one order that several people fill.
 *
 * What is tested here is mostly who may do what. A group is a shared thing on
 * a link anybody can be sent, so the rules that keep one member out of
 * another's lines, and the host's browser out of everybody's prices, are the
 * feature and not its error handling. The last groups are the money: a group
 * order has to come to exactly what the same lines would have cost one
 * person, and it has to be placed once.
 */

const database = refreshDatabase()

const HOST = { visitorToken: 'grouphostbrowser00000001', userId: null }
const ANA = { visitorToken: 'groupguestana00000000001', userId: null }
const BEN = { visitorToken: 'groupguestben00000000001', userId: null }
const STRANGER = { visitorToken: 'groupstranger00000000001', userId: null }

function seedMarket(overrides: Record<string, unknown> = {}): number {
  const [id] = database.seed('markets', [{
    name: 'Los Angeles',
    slug: `los-angeles-${Math.random().toString(36).slice(2, 8)}`,
    city: 'Los Angeles',
    country_code: 'US',
    currency: 'usd',
    tax_mode: 'exclusive',
    default_tax_rate: 9.5,
    timezone: 'America/Los_Angeles',
    locale: 'en',
    center_latitude: 34.0195,
    center_longitude: -118.4912,
    is_active: 1,
    ...overrides,
  }])

  return id
}

/** A partner that takes pickup orders, with a $10 dish, a $4 side, and a dish that comes in two sizes. */
function seedShop(business: Record<string, unknown> = {}) {
  const marketId = seedMarket()
  const [businessId] = database.seed('businesses', [factory.business({
    slug: 'a-shop', name: 'A Shop', is_partner: 1, offers_pickup: 1, offers_delivery: 0, offers_dine_in: 0,
    market_id: marketId, latitude: 34.0195, longitude: -118.4912, ...business,
  })])
  const [categoryId] = database.seed('categories', [{ name: 'Mains', slug: 'mains', display_order: 1, is_active: 1 }])
  const [dish, side, sized] = database.seed('products', [
    factory.product({ name: 'A Dish', price: 1000, business_id: businessId, category_id: categoryId }),
    factory.product({ name: 'A Side', price: 400, business_id: businessId, category_id: categoryId }),
    factory.product({ name: 'A Bowl', price: 1200, business_id: businessId, category_id: categoryId }),
  ])
  const [groupId] = database.seed('modifier_groups', [{ name: 'Size', min_selections: 1, max_selections: 1, product_id: sized, position: 1 }])
  const [regular, large] = database.seed('modifiers', [
    { name: 'Regular', price_delta_cents: 0, is_default: 1, is_available: 1, modifier_group_id: groupId, position: 1 },
    { name: 'Large', price_delta_cents: 500, is_default: 0, is_available: 1, modifier_group_id: groupId, position: 2 },
  ])

  return { businessId, marketId, categoryId: categoryId!, dish: dish!, side: side!, sized: sized!, regular: regular!, large: large! }
}

async function start(viewer = HOST, name = 'Chris'): Promise<any> {
  const started = await startGroupOrder(viewer, { businessSlug: 'a-shop', name })
  if (!started.ok)
    throw new Error(started.reason)
  return started.data
}

async function put(code: string, viewer: typeof HOST, name: string, lines: Array<Record<string, unknown>>, now?: number): Promise<any> {
  return await putGroupLines(code, viewer, { name, lines }, now)
}

function checkout(code: string, overrides: Record<string, unknown> = {}): any {
  return { businessSlug: 'a-shop', fulfilment: 'pickup', lines: [], groupCode: code, ...HOST, ...overrides }
}

describe('what a code and a name may be', () => {
  test('a code is what a link carries, or nothing', () => {
    expect(normalizeGroupCode(' 0123456789ABCDEF0123456789abcdef ')).toBe('0123456789abcdef0123456789abcdef')
    expect(normalizeGroupCode('short')).toBe('')
    expect(normalizeGroupCode('0123456789abcdef0123456789abcde!')).toBe('')
    expect(normalizeGroupCode(42)).toBe('')
  })

  test('a name is one short line', () => {
    expect(groupMemberName('  Ana \n Maria  ')).toBe('Ana Maria')
    expect(groupMemberName('x'.repeat(90)).length).toBe(40)
    expect(groupMemberName(null)).toBe('')
  })
})

describe('starting a group', () => {
  test('gives the host a long random link, at a place that takes orders', async () => {
    seedShop()
    const group = await start()

    expect(group.code).toMatch(/^[0-9a-f]{32}$/)
    expect(group).toMatchObject({ status: 'open', hostName: 'Chris', isHost: true, myName: 'Chris', members: [], lineCount: 0, trackingToken: null })
    expect(group.business).toEqual({ slug: 'a-shop', name: 'A Shop', currency: 'usd' })
    expect(Date.parse(group.expiresAt)).toBeGreaterThan(Date.now() + GROUP_LIFETIME_MS - 60_000)
    assertDatabaseHas('group_orders', { code: group.code, status: 'open', host_name: 'Chris' })
  })

  test('needs a name, a browser or account to belong to, and somewhere that sells', async () => {
    seedShop()
    database.seed('businesses', [factory.business({ slug: 'a-listing', name: 'A Listing', is_partner: 0 })])

    expect(await startGroupOrder(HOST, { businessSlug: 'a-shop', name: '   ' })).toMatchObject({ ok: false, status: 422 })
    expect(await startGroupOrder({ visitorToken: 'no', userId: null }, { businessSlug: 'a-shop', name: 'Chris' })).toMatchObject({ ok: false, status: 401 })
    expect(await startGroupOrder(HOST, { businessSlug: 'a-listing', name: 'Chris' })).toMatchObject({ ok: false, status: 422 })
    expect(await startGroupOrder(HOST, { businessSlug: 'nowhere', name: 'Chris' })).toMatchObject({ ok: false, status: 422 })
    assertDatabaseCount('group_orders', 0)
  })

  test('is refused while the market has paused ordering', async () => {
    const { marketId } = seedShop()
    database.connection().query('UPDATE markets SET orders_paused = 1 WHERE id = ?').run(marketId)

    expect(await startGroupOrder(HOST, { businessSlug: 'a-shop', name: 'Chris' })).toMatchObject({ ok: false, status: 422 })
  })
})

describe('who reads and writes what', () => {
  test('everybody sees everybody\'s lines by name, and is told which are their own', async () => {
    const { dish, side, sized, large } = seedShop()
    const { code } = await start()

    await put(code, HOST, 'Chris', [{ productId: dish, quantity: 1 }])
    await put(code, ANA, 'Ana', [{ productId: sized, quantity: 2, modifierIds: [large], notes: 'no onions' }, { productId: side, quantity: 1 }])

    const asAna = (await readGroupOrder(code, 'a-shop', ANA) as any).data
    expect(asAna).toMatchObject({ isHost: false, myName: 'Ana', memberCount: 2, lineCount: 3, subtotalCents: 1000 + 2 * 1700 + 400 })
    expect(asAna.members.map((member: any) => [member.name, member.mine, member.host, member.subtotalCents])).toEqual([
      ['Chris', false, true, 1000],
      ['Ana', true, false, 3800],
    ])
    expect(asAna.members[1].lines[0]).toMatchObject({ name: 'A Bowl', quantity: 2, labels: ['Large'], notes: 'no onions', unitCents: 1700, lineCents: 3400 })
    // Nobody is told anybody's key, their own included.
    expect(JSON.stringify(asAna)).not.toContain('member_key')
    expect(JSON.stringify(asAna)).not.toContain(ANA.visitorToken)

    const asStranger = (await readGroupOrder(code, 'a-shop', STRANGER) as any).data
    expect(asStranger).toMatchObject({ isHost: false, myName: '' })
    expect(asStranger.members.every((member: any) => !member.mine)).toBe(true)
  })

  test('a code opened on another restaurant\'s page finds nothing', async () => {
    seedShop()
    database.seed('businesses', [factory.business({ slug: 'other-shop', name: 'Other Shop', is_partner: 1, offers_pickup: 1 })])
    const { code } = await start()

    expect(await readGroupOrder(code, 'other-shop', ANA)).toMatchObject({ ok: false, status: 404 })
    expect(await readGroupOrder('0'.repeat(32), 'a-shop', ANA)).toMatchObject({ ok: false, status: 404 })
    expect(await readGroupOrder('not a code', 'a-shop', ANA)).toMatchObject({ ok: false, status: 404 })
  })

  test('a basket replaces its owner\'s lines and nobody else\'s', async () => {
    const { dish, side } = seedShop()
    const { code } = await start()

    await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }])
    await put(code, BEN, 'Ben', [{ productId: side, quantity: 3 }])
    const after = (await put(code, ANA, 'Ana', [{ productId: side, quantity: 2 }])).data

    expect(after.members.map((member: any) => [member.name, member.lines.map((line: any) => [line.name, line.quantity])])).toEqual([
      ['Ana', [['A Side', 2]]],
      ['Ben', [['A Side', 3]]],
    ])

    // An empty basket takes its owner out of the group, and only them.
    const emptied = (await put(code, ANA, 'Ana', [])).data
    expect(emptied.members.map((member: any) => member.name)).toEqual(['Ben'])
  })

  test('a dish from another menu, or no dish at all, is not written', async () => {
    const { dish, categoryId } = seedShop()
    const [otherId] = database.seed('businesses', [factory.business({ slug: 'other-shop', name: 'Other Shop', is_partner: 1 })])
    const [theirs] = database.seed('products', [factory.product({ name: 'Their Dish', price: 100, business_id: otherId, category_id: categoryId })])
    const { code } = await start()

    expect(await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }, { productId: theirs, quantity: 1 }])).toMatchObject({ ok: false, status: 422 })
    expect(await put(code, ANA, 'Ana', [{ productId: 'x' }])).toMatchObject({ ok: false, status: 422 })
    expect(await put(code, ANA, '', [{ productId: dish, quantity: 1 }])).toMatchObject({ ok: false, status: 422 })
    assertDatabaseCount('group_order_lines', 0)
  })

  test('a guest removes their own line, the host removes anybody\'s, and nobody else can', async () => {
    const { dish, side } = seedShop()
    const { code } = await start()
    const ana = (await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }, { productId: side, quantity: 1 }])).data
    const [first, second] = ana.members[0].lines.map((line: any) => line.id)

    expect(await removeGroupLine(code, first, BEN)).toMatchObject({ ok: false, status: 403 })
    expect(await removeGroupLine(code, first, STRANGER)).toMatchObject({ ok: false, status: 403 })
    assertDatabaseCount('group_order_lines', 2)

    expect((await removeGroupLine(code, first, ANA) as any).data.lineCount).toBe(1)
    expect((await removeGroupLine(code, second, HOST) as any).data.lineCount).toBe(0)
    expect(await removeGroupLine(code, second, HOST)).toMatchObject({ ok: false, status: 404 })
  })

  test('a name change follows a member\'s own lines, and the host\'s name with them', async () => {
    const { dish } = seedShop()
    const { code } = await start()
    await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }])
    await put(code, HOST, 'Chris', [{ productId: dish, quantity: 1 }])

    const renamed = (await renameGroupMember(code, ANA, { name: 'Ana M.' }) as any).data
    expect(renamed.members.map((member: any) => member.name).sort()).toEqual(['Ana M.', 'Chris'])
    expect((await renameGroupMember(code, HOST, { name: 'Christoph' }) as any).data.hostName).toBe('Christoph')
    expect(await renameGroupMember(code, ANA, { name: ' ' })).toMatchObject({ ok: false, status: 422 })
  })

  test('only the host stops additions, opens them again, or calls it off', async () => {
    const { dish, side } = seedShop()
    const { code } = await start()
    await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }])

    expect(await setGroupStatus(code, ANA, 'locked')).toMatchObject({ ok: false, status: 403 })
    expect((await setGroupStatus(code, HOST, 'locked') as any).data.status).toBe('locked')

    // Locked: a guest's basket is as it was, and the host may still tidy theirs.
    expect(await put(code, ANA, 'Ana', [{ productId: side, quantity: 5 }])).toMatchObject({ ok: false, status: 409 })
    expect(await put(code, BEN, 'Ben', [{ productId: side, quantity: 1 }])).toMatchObject({ ok: false, status: 409 })
    expect((await put(code, HOST, 'Chris', [{ productId: side, quantity: 1 }])).ok).toBe(true)
    assertDatabaseHas('group_order_lines', { member_name: 'Ana', product_id: dish, quantity: 1 })

    expect((await setGroupStatus(code, HOST, 'open') as any).data.status).toBe('open')
    expect((await put(code, BEN, 'Ben', [{ productId: side, quantity: 1 }])).ok).toBe(true)

    expect((await setGroupStatus(code, HOST, 'cancelled') as any).data.status).toBe('cancelled')
    expect(await put(code, ANA, 'Ana', [{ productId: side, quantity: 1 }])).toMatchObject({ ok: false, status: 409 })
    expect(await setGroupStatus(code, HOST, 'open')).toMatchObject({ ok: false, status: 409 })
  })
})

describe('limits', () => {
  test('a group is twenty people at most, and whoever is in it can still change their own', async () => {
    const { dish, side } = seedShop()
    const { code } = await start()

    for (let person = 0; person < GROUP_MEMBER_LIMIT; person++) {
      const answer = await put(code, { visitorToken: `groupcrowdmember${String(person).padStart(8, '0')}`, userId: null }, `Guest ${person}`, [{ productId: dish, quantity: 1 }])
      expect(answer.ok).toBe(true)
    }

    const late = await put(code, BEN, 'Ben', [{ productId: dish, quantity: 1 }])
    expect(late).toMatchObject({ ok: false, status: 409 })
    expect(late.reason).toContain(String(GROUP_MEMBER_LIMIT))

    const first = { visitorToken: 'groupcrowdmember00000000', userId: null }
    expect((await put(code, first, 'Guest 0', [{ productId: side, quantity: 2 }])).ok).toBe(true)
  })

  test('a group is sixty lines at most', async () => {
    const { dish } = seedShop()
    const { code } = await start()
    const many = (count: number) => Array.from({ length: count }, () => ({ productId: dish, quantity: 1 }))

    expect((await put(code, ANA, 'Ana', many(GROUP_LINE_LIMIT - 1))).ok).toBe(true)
    expect(await put(code, BEN, 'Ben', many(2))).toMatchObject({ ok: false, status: 409 })
    expect((await put(code, BEN, 'Ben', many(1))).data.lineCount).toBe(GROUP_LINE_LIMIT)
  })

  test('a quantity is clamped to something a kitchen could cook', async () => {
    const { dish } = seedShop()
    const { code } = await start()

    const group = (await put(code, ANA, 'Ana', [{ productId: dish, quantity: 5000 }, { productId: dish, quantity: -3 }])).data
    expect(group.members[0].lines.map((line: any) => line.quantity)).toEqual([50, 1])
  })

  test('one member is paced on their own, without slowing the others down', async () => {
    const { dish } = seedShop()
    const { code } = await start()
    const now = Date.now()

    let refused: any = null
    for (let change = 0; change < 80 && !refused; change++) {
      const answer = await put(code, ANA, 'Ana', [{ productId: dish, quantity: (change % 5) + 1 }], now)
      if (!answer.ok)
        refused = answer
    }

    expect(refused).toMatchObject({ ok: false, status: 429 })
    // Somebody else, the same second, from the same office.
    expect((await put(code, BEN, 'Ben', [{ productId: dish, quantity: 1 }], now)).ok).toBe(true)
    // And the first member again, a minute later.
    expect((await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }], now + 61_000)).ok).toBe(true)
  })

  test('a group nobody ordered is closed after a day', async () => {
    const { dish } = seedShop()
    const { code } = await start()
    await put(code, ANA, 'Ana', [{ productId: dish, quantity: 1 }])
    const tomorrow = Date.now() + GROUP_LIFETIME_MS + 60_000

    expect((await readGroupOrder(code, 'a-shop', ANA, tomorrow) as any).data.status).toBe('expired')
    expect(await put(code, ANA, 'Ana', [{ productId: dish, quantity: 2 }], tomorrow)).toMatchObject({ ok: false, status: 409 })
    expect(await setGroupStatus(code, HOST, 'locked', tomorrow)).toMatchObject({ ok: false, status: 409 })
    expect(await placeOrder(checkout(code), new Date(tomorrow))).toMatchObject({ ok: false, code: 'group_unavailable' })
  })
})

describe('checking a group out', () => {
  async function filled() {
    const shop = seedShop()
    const { code } = await start()
    await put(code, HOST, 'Chris', [{ productId: shop.dish, quantity: 1 }])
    await put(code, ANA, 'Ana', [{ productId: shop.sized, quantity: 2, modifierIds: [shop.large], notes: 'no onions' }])
    await put(code, BEN, 'Ben', [{ productId: shop.side, quantity: 3 }])
    return { ...shop, code }
  }

  test('costs exactly what the same lines cost one person', async () => {
    const { code, dish, sized, large, side } = await filled()
    const alone = await previewOrder({
      businessSlug: 'a-shop', fulfilment: 'pickup', ...HOST,
      lines: [{ productId: dish, quantity: 1 }, { productId: sized, quantity: 2, modifierIds: [large] }, { productId: side, quantity: 3 }],
    }) as any
    const together = await previewOrder(checkout(code)) as any

    expect(together.ok).toBe(true)
    expect(together.pricing).toEqual(alone.pricing)
    expect(together.pricing.subtotalCents).toBe(1000 + 2 * 1700 + 3 * 400)
  })

  test('is built from the group\'s rows, whatever the request claims the others ordered', async () => {
    const { code, dish, sized } = await filled()
    const honest = await previewOrder(checkout(code)) as any

    // A host's browser saying everybody had one cheap side, or nothing, or a
    // thousand bowls, is not asked.
    for (const lines of [[], [{ productId: dish, quantity: 1 }], [{ productId: sized, quantity: 50 }], [{ productId: 999_999, quantity: 1 }]]) {
      const quoted = await previewOrder(checkout(code, { lines })) as any
      expect(quoted.pricing).toEqual(honest.pricing)
    }
  })

  test('writes one order with every line, closes the group, and tells the kitchen whose dish is whose', async () => {
    const { code, businessId } = await filled()
    const result = await placeOrder(checkout(code)) as any

    expect(result.ok).toBe(true)
    assertDatabaseCount('orders', 1)
    const group = database.connection().query<{ id: number }, [string]>('SELECT id FROM group_orders WHERE code = ?').get(code)!
    assertDatabaseHas('orders', { id: result.orderId, group_order_id: group.id, total_amount: result.pricing.totalCents })
    assertDatabaseHas('group_orders', { code, status: 'ordered' })

    const items = database.connection()
      .query<{ product_name: string, quantity: number, price: number, special_instructions: string }, [number]>('SELECT product_name, quantity, price, special_instructions FROM order_items WHERE order_id = ? ORDER BY id')
      .all(result.orderId)
    expect(items).toEqual([
      { product_name: 'A Dish', quantity: 1, price: 1000, special_instructions: '' },
      { product_name: 'A Bowl', quantity: 2, price: 1700, special_instructions: 'no onions' },
      { product_name: 'A Side', quantity: 3, price: 400, special_instructions: '' },
    ])

    const board = await boardFor('a-shop')
    const ticket = [...board!.active, ...board!.completed].find(order => order.id === result.orderId)!
    expect(ticket.items.map(item => [item.person, item.name, item.quantity])).toEqual([['Chris', 'A Dish', 1], ['Ana', 'A Bowl', 2], ['Ben', 'A Side', 3]])
    expect(businessId).toBeGreaterThan(0)

    const ledger = database.connection().query<{ total: number }, [number]>('SELECT SUM(amount_cents) AS total FROM ledger_entries WHERE order_id = ?').get(result.orderId)!
    expect(ledger.total).toBe(result.pricing.totalCents)
  })

  test('is the host\'s to do, at the restaurant it was started at, and never at a table', async () => {
    const { code } = await filled()
    database.seed('businesses', [factory.business({ slug: 'other-shop', name: 'Other Shop', is_partner: 1, offers_pickup: 1 })])

    expect(await placeOrder(checkout(code, ANA))).toMatchObject({ ok: false, code: 'group_unavailable' })
    expect(await placeOrder(checkout(code, STRANGER))).toMatchObject({ ok: false, code: 'group_unavailable' })
    expect(await placeOrder(checkout(code, { businessSlug: 'other-shop' }))).toMatchObject({ ok: false, code: 'group_unavailable' })
    expect(await placeOrder(checkout(code, { fulfilment: 'dine_in' }))).toMatchObject({ ok: false })
    expect(await placeOrder(checkout('f'.repeat(32)))).toMatchObject({ ok: false, code: 'group_unavailable' })
    assertDatabaseCount('orders', 0)
    assertDatabaseHas('group_orders', { code, status: 'open' })
  })

  test('with nothing in it is an order with nothing in it', async () => {
    seedShop()
    const { code } = await start()

    expect(await placeOrder(checkout(code))).toMatchObject({ ok: false, reason: 'An order needs at least one item.' })
    assertDatabaseCount('orders', 0)
  })

  test('a dish that needs a choice nobody made is refused for the whole order, as it would be for one person', async () => {
    const { sized } = seedShop()
    const { code } = await start()
    await put(code, ANA, 'Ana', [{ productId: sized, quantity: 1 }])

    const result = await placeOrder(checkout(code)) as any
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/needs a choice/)
    assertDatabaseHas('group_orders', { code, status: 'open' })
  })

  test('once placed, takes no more changes, and shows the tracking link to the host alone', async () => {
    const { code, dish } = await filled()
    const result = await placeOrder(checkout(code)) as any

    expect(await put(code, ANA, 'Ana', [{ productId: dish, quantity: 9 }])).toMatchObject({ ok: false, status: 409 })
    expect(await removeGroupLine(code, 1, HOST)).toMatchObject({ ok: false, status: 409 })
    expect(await setGroupStatus(code, HOST, 'open')).toMatchObject({ ok: false, status: 409 })
    expect(await placeOrder(checkout(code))).toMatchObject({ ok: false, code: 'group_unavailable' })
    assertDatabaseCount('orders', 1)

    expect((await readGroupOrder(code, 'a-shop', HOST) as any).data).toMatchObject({ status: 'ordered', trackingToken: result.trackingToken })
    expect((await readGroupOrder(code, 'a-shop', ANA) as any).data).toMatchObject({ status: 'ordered', trackingToken: null })
  })

  test('a retried attempt is the same order, not a second one', async () => {
    const { code } = await filled()
    const placementKey = crypto.randomUUID()

    const first = await placeOrder(checkout(code, { placementKey })) as any
    const again = await placeOrder(checkout(code, { placementKey })) as any

    expect(first.ok).toBe(true)
    expect(again).toMatchObject({ ok: true, orderId: first.orderId, trackingToken: first.trackingToken, replayed: true })
    assertDatabaseCount('orders', 1)
  })

  test('the attempt\'s fingerprint names the group only when there is one', () => {
    const plain = { businessSlug: 'a-shop', fulfilment: 'pickup' as const, lines: [{ productId: 1, quantity: 1 }] }

    expect(placementFingerprint({ ...plain, groupCode: undefined })).toBe(placementFingerprint(plain))
    expect(placementFingerprint({ ...plain, groupCode: 'a'.repeat(32) })).not.toBe(placementFingerprint(plain))
    expect(placementFingerprint({ ...plain, groupCode: 'a'.repeat(32) })).not.toBe(placementFingerprint({ ...plain, groupCode: 'b'.repeat(32) }))
  })
})
