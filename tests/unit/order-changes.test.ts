import { beforeEach, describe, expect, test } from 'bun:test'
import { newChangeSheet, orderChangeHandlers } from '../../resources/functions/order-changes'

/**
 * Changing an order from the tracking page: the sheet's side of it.
 *
 * What the sheet must never do is the same thing every time: say a price the
 * server did not give it, or confirm a change the buyer was not shown the
 * price of. So these tests watch the requests. A quote is asked for whenever
 * the change on the sheet moves, an answer to a question nobody is asking any
 * more is dropped, and the confirm carries the figure that was on the screen.
 *
 * Whether a change is allowed, and what it costs, is the server's and is
 * tested in tests/unit/order-adjustments.test.ts. Nothing here adds up money.
 */

/** A signal, as the component hands them over: a getter with a `set`. */
function signal<T>(initial: T): any {
  let value = initial
  const read: any = () => value
  read.set = (next: T) => { value = next }

  return read
}

const PLAIN = { id: 1, name: 'Focaccia', description: '', priceCents: 600, photo: '', photoBlur: '', groups: [] }
const SIZED = {
  id: 2, name: 'Cacio e Pepe', description: '', priceCents: 1900, photo: '', photoBlur: '',
  groups: [{
    id: 10, name: 'Portion', min: 1, max: 1,
    options: [
      { id: 100, name: 'Regular', priceDeltaCents: 0, isDefault: false },
      { id: 101, name: 'Large', priceDeltaCents: 500, isDefault: false },
    ],
  }],
}
const GONE = { id: 3, name: 'Breakfast Roll', description: '', priceCents: 500, photo: '', photoBlur: '', groups: [], availableAtMenuTime: false }
const MENU = { business: { currency: 'usd' }, sections: [{ name: 'Mains', items: [PLAIN, SIZED, GONE] }, { name: 'Empty', items: [] }] }

const ACCOUNT = { changes: { tip: true, priority: true, items: true, address: true }, paid: false, tipCents: 500, subtotalCents: 2000, totalCents: 3100, currency: 'usd', market: 'los-angeles', adjustments: [] }

const HOME = { id: 7, label: 'Home', line: '10 Near Avenue', city: 'Santa Monica', postalCode: '90401', verifiedMarket: 'los-angeles' }
const OLD = { id: 8, label: 'Old', line: '5 Unchecked Road', city: 'Santa Monica', postalCode: '90402', verifiedMarket: '' }
const ELSEWHERE = { id: 9, label: 'Away', line: '1 Gracht', city: 'Amsterdam', postalCode: '', verifiedMarket: 'amsterdam' }

interface Call { method: string, url: string, body: any }

let calls: Call[]
/** Answers by `METHOD path`. A function is asked each time; anything else is the answer. */
let answers: Record<string, any>

function quoteFor(body: any, extra: Record<string, unknown> = {}) {
  const amountCents = body.kind === 'tip' ? body.tipCents
    : body.kind === 'priority' ? 327
      : body.kind === 'items' ? 700
        : 150
  return {
    data: {
      kind: body.kind, amountCents, currency: 'usd', needsPayment: false,
      arrival: body.kind === 'priority' ? { earliest: '2026-11-29T20:10:00.000Z', latest: '2026-11-29T20:20:00.000Z' } : null,
      pricing: { subtotalCents: 2000, tipCents: 500 + (body.kind === 'tip' ? body.tipCents : 0), priorityFeeCents: 299, deliveryFeeCents: 598, totalCents: 3100 + amountCents },
      ...extra,
    },
  }
}

const BASE = '/api/orders/track/code123/adjustments'

beforeEach(() => {
  calls = []
  answers = {
    [`GET ${BASE}`]: { data: ACCOUNT },
    [`POST ${BASE}/quote`]: (body: any) => quoteFor(body),
    [`POST ${BASE}`]: (body: any) => ({ status: 201, data: { adjustment: { id: 'change-1', kind: body.kind, amountCents: body.expectedCents, status: 'applied', needsPayment: false }, quote: quoteFor(body).data } }),
    'GET /api/businesses/a-shop/menu': { data: MENU },
    'GET /api/addresses': { data: [HOME, OLD, ELSEWHERE] },
  }
  ;(globalThis as any).document = { cookie: '' }
  ;(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} }
  ;(globalThis as any).fetch = async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ method, url, body })
    const answer = answers[`${method} ${url}`]
    const { status = 200, ...payload } = (typeof answer === 'function' ? await answer(body) : answer) ?? { status: 404, message: 'No such route.' }
    return new Response(JSON.stringify(payload), { status })
  }
})

function build(options: { changes?: Record<string, boolean>, search?: string, order?: any } = {}) {
  const page = {
    code: signal('code123'),
    order: signal<any>(options.order === undefined
      ? { currency: 'usd', timeZone: 'America/Los_Angeles', business: { slug: 'a-shop' }, changes: { tip: true, priority: true, items: true, address: true, ...options.changes } }
      : options.order),
    sheet: signal<any>(newChangeSheet()),
    account: signal<any>(null),
    quote: signal<any>(null),
    menu: signal<any>(null),
    cart: signal<any[]>([]),
    config: signal<any>(null),
    addresses: signal<any[]>([]),
  }
  const heard = { changed: 0 }

  return { page, heard, sheet: orderChangeHandlers(page, () => { heard.changed += 1 }, options.search ?? '') }
}

/** Let every request already started finish. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 12; turn++)
    await new Promise(resolve => setTimeout(resolve, 0))
}

const posted = (path: string) => calls.filter(call => call.method === 'POST' && call.url === path)

describe('which changes are offered', () => {
  test('only what the snapshot says is possible, and nothing to somebody it tells nothing', async () => {
    const { sheet, page } = build({ changes: { priority: false, address: false } })

    expect(['tip', 'priority', 'items', 'address'].map(kind => sheet.can(kind as never))).toEqual([true, false, true, false])
    await sheet.open('priority')
    expect(page.sheet().kind).toBe('')
    expect(calls).toEqual([])

    // A stranger's snapshot has every change off, and before any snapshot there is nothing to offer.
    expect(build({ order: null }).sheet.can('tip')).toBe(false)
    expect(build({ order: { changes: undefined } }).sheet.can('tip')).toBe(false)
  })

  test('the link that asks for the tip sheet opens it once the order is known, and only once', async () => {
    const { sheet, page } = build({ search: '?code=code123&tip=1', order: null })

    sheet.arrive()
    expect(page.sheet().kind).toBe('')

    page.order.set({ currency: 'usd', changes: { tip: true } })
    sheet.arrive()
    await settled()
    expect(page.sheet().kind).toBe('tip')

    sheet.close()
    sheet.arrive()
    expect(page.sheet().kind).toBe('')
  })
})

describe('a larger tip', () => {
  test('says what was already given, offers percentages of the food, and shows the server\'s price before the button works', async () => {
    const { sheet, page, heard } = build()

    await sheet.open('tip')
    expect(sheet.tippedLabel()).toBe('You already tipped $5.00')
    expect(sheet.tipPresets().map(option => [option.label, option.amount])).toEqual([['10%', '$2.00'], ['15%', '$3.00'], ['20%', '$4.00'], ['25%', '$5.00']])
    expect(sheet.ready()).toBe(false)
    expect(sheet.confirmLabel()).toBe('Choose an amount')

    sheet.setTipPercent(20)
    await settled()
    expect(posted(`${BASE}/quote`).at(-1)!.body).toEqual({ kind: 'tip', tipCents: 400 })
    expect(sheet.tipPresets().find(option => option.selected)!.percent).toBe(20)
    expect(sheet.quoteRows()).toEqual([
      { label: 'Tip for your courier', value: '$9.00', strong: false },
      { label: 'Added to your order', value: '$4.00', strong: false },
      { label: 'New total', value: '$35.00', strong: true },
    ])
    expect(sheet.confirmLabel()).toBe('Add $4.00')
    expect(sheet.paymentNote()).toBe('You have not paid yet, so this is added to what you pay.')

    await sheet.confirm()
    // The figure the buyer agreed to goes with the request, and no price of the page's own does.
    expect(posted(BASE)).toEqual([{ method: 'POST', url: BASE, body: { kind: 'tip', tipCents: 400, expectedCents: 400 } }])
    expect(page.sheet()).toMatchObject({ kind: 'done', notice: 'Your order was updated.' })
    expect(heard.changed).toBe(1)

    sheet.close()
    expect(page.sheet().kind).toBe('')
  })

  test('a typed amount is a tip only when it is money within the bounds', async () => {
    const { sheet, page } = build()
    await sheet.open('tip')

    for (const text of ['abc', '0.20', '600', '1.234', '-5']) {
      sheet.setTipDraft(text)
      await settled()
      expect(page.sheet().tipCents).toBe(0)
      expect(sheet.tipDraftInvalid()).toBe(true)
      expect(page.quote()).toBe(null)
    }
    expect(posted(`${BASE}/quote`)).toEqual([])
    expect(sheet.tipHint()).toBe('Between $0.50 and $495.00.')

    sheet.setTipDraft('4,50')
    await settled()
    expect(sheet.tipDraftInvalid()).toBe(false)
    expect(posted(`${BASE}/quote`).at(-1)!.body).toEqual({ kind: 'tip', tipCents: 450 })
    expect(sheet.confirmLabel()).toBe('Add $4.50')

    // Emptied again: nothing to confirm, and nothing wrong either.
    sheet.setTipDraft('')
    await settled()
    expect(sheet.tipDraftInvalid()).toBe(false)
    expect(sheet.ready()).toBe(false)
  })

  test('percentages that come to less than a tip can be are not offered', async () => {
    answers[`GET ${BASE}`] = { data: { ...ACCOUNT, tipCents: 0, subtotalCents: 300 } }
    const { sheet } = build()
    await sheet.open('tip')

    // 10% and 15% of $3.00 are under fifty cents.
    expect(sheet.tipPresets().map(option => option.label)).toEqual(['20%', '25%'])
    expect(sheet.tippedLabel()).toBe('You have not tipped yet. All of it goes to your courier.')
  })

  test('an answer to an amount no longer on the sheet is dropped', async () => {
    const { sheet, page } = build()
    await sheet.open('tip')

    const waiting: Array<() => void> = []
    answers[`POST ${BASE}/quote`] = (body: any) => new Promise(resolve => waiting.push(() => resolve(quoteFor(body))))
    sheet.setTipPercent(10)
    sheet.setTipPercent(25)
    await settled()

    // The second question is answered first, then the first one arrives late.
    waiting[1]!()
    await settled()
    waiting[0]!()
    await settled()

    expect(page.quote().amountCents).toBe(500)
    expect(sheet.confirmLabel()).toBe('Add $5.00')
  })
})

describe('an order already paid for', () => {
  test('is changed only once the difference is paid in the same sheet', async () => {
    answers[`POST ${BASE}/quote`] = (body: any) => quoteFor(body, { needsPayment: true })
    answers[`POST ${BASE}`] = (body: any) => ({ status: 201, data: { adjustment: { id: 'change-9', kind: 'tip', amountCents: 400, status: 'pending', needsPayment: true }, quote: quoteFor(body, { needsPayment: true }).data } })
    const { sheet, page, heard } = build()

    await sheet.open('tip')
    sheet.setTipPercent(20)
    await settled()
    expect(sheet.paymentNote()).toBe('Your order is already paid, so this is a separate payment.')

    await sheet.confirm()
    expect(page.sheet()).toMatchObject({ kind: 'tip', payingId: 'change-9', saving: false })
    // Nothing has changed yet, and the button cannot record the change twice.
    expect(heard.changed).toBe(0)
    expect(sheet.ready()).toBe(false)
    await sheet.confirm()
    expect(posted(BASE).length).toBe(1)

    sheet.paid()
    expect(page.sheet()).toMatchObject({ kind: 'done', payingId: '' })
    expect(heard.changed).toBe(1)
  })

  test('coming back from a payment that left the page asks the server, not the address bar', async () => {
    answers[`POST ${BASE}/change-9/confirm`] = { data: { ok: true } }
    const first = build()
    await first.sheet.resume('change-9')
    expect(posted(`${BASE}/change-9/confirm`).length).toBe(1)
    expect(first.page.sheet()).toMatchObject({ kind: 'done', notice: 'Your order was updated.' })
    expect(first.heard.changed).toBe(1)

    answers[`POST ${BASE}/change-9/confirm`] = { status: 422, message: 'That payment has not gone through.' }
    const second = build()
    await second.sheet.resume('change-9')
    expect(second.page.sheet().notice).toBe('That payment is not confirmed yet. If it went through, your order updates by itself.')

    const third = build()
    await third.sheet.resume(null)
    expect(third.page.sheet().kind).toBe('')
  })
})

describe('a change the server refuses', () => {
  test('says why, shows the price as it now is, and has the page read the order again', async () => {
    const { sheet, page, heard } = build()
    await sheet.open('tip')
    sheet.setTipPercent(20)
    await settled()

    answers[`POST ${BASE}`] = { status: 409, message: 'The price changed while you were looking. This is the new one.' }
    await sheet.confirm()

    expect(page.sheet()).toMatchObject({ kind: 'tip', saving: false, error: 'The price changed while you were looking. This is the new one.' })
    expect(posted(`${BASE}/quote`).length).toBe(2)
    expect(heard.changed).toBe(1)
  })

  test('a refused quote leaves the button with nothing to confirm', async () => {
    answers[`POST ${BASE}/quote`] = { status: 409, message: 'That can no longer be changed on this order.' }
    const { sheet, page } = build()

    await sheet.open('priority')
    await settled()

    expect(page.sheet().error).toBe('That can no longer be changed on this order.')
    expect(sheet.ready()).toBe(false)
    expect(sheet.confirmLabel()).toBe('Change unavailable')
    await sheet.confirm()
    expect(posted(BASE)).toEqual([])
  })

  test('an order whose money cannot be read opens a sheet that says so', async () => {
    answers[`GET ${BASE}`] = { status: 404, message: 'No order with that tracking code.' }
    const { sheet, page } = build()

    await sheet.open('tip')
    expect(page.sheet()).toMatchObject({ kind: 'tip', loading: false, error: 'No order with that tracking code.' })
  })

  test('a sheet closed while its change was being made still tells the page', async () => {
    const waiting: Array<() => void> = []
    const { sheet, page, heard } = build()
    await sheet.open('tip')
    sheet.setTipPercent(20)
    await settled()

    const made = answers[`POST ${BASE}`]
    answers[`POST ${BASE}`] = (body: any) => new Promise(resolve => waiting.push(() => resolve(made(body))))
    const confirming = sheet.confirm()
    await settled()
    sheet.close()
    waiting[0]!()
    await confirming

    expect(page.sheet().kind).toBe('')
    expect(heard.changed).toBe(1)
  })
})

describe('priority', () => {
  test('is priced as the sheet opens, with when it would arrive', async () => {
    const { sheet } = build()

    await sheet.open('priority')
    expect(sheet.confirmLabel()).toBe('Getting the price')
    await settled()

    expect(posted(`${BASE}/quote`)).toEqual([{ method: 'POST', url: `${BASE}/quote`, body: { kind: 'priority' } }])
    expect(sheet.arrivalLabel()).toMatch(/^Arrives .*12:10.*12:20/)
    expect(sheet.confirmLabel()).toBe('Upgrade for $3.27')
    expect(sheet.quoteRows()[0]).toEqual({ label: 'Priority delivery', value: '$2.99', strong: false })
  })
})

describe('adding to the order', () => {
  test('a plain dish goes straight in, and the request names what was chosen and no price', async () => {
    const { sheet, page } = build()
    await sheet.open('items')
    await settled()

    expect(sheet.sections().map(section => section.name)).toEqual(['Mains'])
    sheet.addOne(PLAIN.id)
    sheet.addOne(PLAIN.id)
    await settled()

    expect(sheet.qtyOf(PLAIN.id)).toBe(2)
    expect(sheet.linePrice(page.cart()[0])).toBe('$12.00')
    expect(posted(`${BASE}/quote`).at(-1)!.body).toEqual({ kind: 'items', lines: [{ productId: 1, quantity: 2, modifierIds: [], notes: '' }] })

    sheet.removeOne(PLAIN.id)
    sheet.removeOne(PLAIN.id)
    await settled()
    expect(page.cart()).toEqual([])
    expect(page.quote()).toBe(null)
    expect(sheet.confirmLabel()).toBe('Choose something to add')
  })

  test('a dish with a choice to make is answered before it is added', async () => {
    const { sheet, page } = build()
    await sheet.open('items')
    await settled()

    sheet.addOne(SIZED.id)
    expect(page.cart()).toEqual([])
    expect(page.config().item.name).toBe('Cacio e Pepe')

    sheet.addConfigured()
    expect(page.config().error).toBe('Pick an option for "Portion".')

    sheet.toggleChoice(SIZED.groups[0], 101)
    sheet.setConfigQuantity(2)
    sheet.setConfig('note', 'extra pepper')
    expect(sheet.chosenIn(10, 101)).toBe(true)
    expect(sheet.configPrice()).toBe('$48.00')
    expect(sheet.groupRule(SIZED.groups[0])).toBe('required')
    expect(sheet.optionPrice(SIZED.groups[0]!.options[1])).toBe(' +$5.00')

    sheet.addConfigured()
    await settled()
    expect(page.config()).toBe(null)
    expect(posted(`${BASE}/quote`).at(-1)!.body.lines).toEqual([{ productId: 2, quantity: 2, modifierIds: [101], notes: 'extra pepper' }])

    await sheet.confirm()
    expect(posted(BASE)[0]!.body).toMatchObject({ kind: 'items', expectedCents: 700 })
  })

  test('what the kitchen is not serving now cannot be added', async () => {
    const { sheet, page } = build()
    await sheet.open('items')
    await settled()

    expect(sheet.itemCanBeAdded(GONE.id)).toBe(false)
    sheet.addOne(GONE.id)
    sheet.addOne(999)
    expect(page.cart()).toEqual([])
  })
})

describe('another address', () => {
  test('a saved address already confirmed for this market is used by its id', async () => {
    const { sheet, page } = build()
    await sheet.open('address')
    await settled()

    // An address confirmed for another city is not one this restaurant can be asked about.
    expect(page.addresses().map((address: any) => address.label)).toEqual(['Home', 'Old'])

    sheet.chooseAddress(HOME)
    await settled()
    expect(posted(`${BASE}/quote`).at(-1)!.body).toEqual({ kind: 'address', deliveryAddressId: 7 })
    expect(sheet.confirmLabel()).toBe('Deliver here for $1.50 more')
  })

  test('any other address goes through the check, and typing over a confirmed one unconfirms it', async () => {
    answers['POST /api/addresses/confirm'] = { data: { line: '5 Unchecked Road', city: 'Santa Monica', postalCode: '90402', verifiedMarket: 'los-angeles', confirmationToken: 'signed-token' } }
    const { sheet, page } = build()
    await sheet.open('address')
    await settled()

    sheet.chooseAddress(OLD)
    await settled()
    expect(page.sheet()).toMatchObject({ address: null, addressLine: '5 Unchecked Road' })
    expect(posted(`${BASE}/quote`)).toEqual([])
    expect(sheet.confirmLabel()).toBe('Confirm an address first')

    await sheet.checkAddress()
    await settled()
    expect(posted('/api/addresses/confirm')[0]!.body).toEqual({ businessSlug: 'a-shop', line: '5 Unchecked Road', city: 'Santa Monica', postalCode: '90402' })
    expect(posted(`${BASE}/quote`).at(-1)!.body).toEqual({ kind: 'address', deliveryAddressToken: 'signed-token' })
    expect(sheet.ready()).toBe(true)

    sheet.setAddressField('addressLine', '6 Unchecked Road')
    await settled()
    expect(page.sheet().address).toBe(null)
    expect(page.quote()).toBe(null)
    expect(sheet.ready()).toBe(false)
  })

  test('a confirmed address with a refused quote shows the pricing error until the buyer edits it', async () => {
    const reason = 'That change is too small to charge.'
    answers[`POST ${BASE}/quote`] = { status: 409, message: reason }
    const { sheet, page } = build()
    await sheet.open('address')
    sheet.chooseAddress(HOME)
    await settled()

    expect(page.sheet().address).toEqual(HOME)
    expect(page.sheet().error).toBe(reason)
    expect(sheet.confirmLabel()).toBe('Change unavailable')
    expect(sheet.ready()).toBe(false)

    sheet.setAddressField('addressLine', '12 Near Avenue')
    expect(page.sheet().error).toBe('')
    expect(sheet.confirmLabel()).toBe('Confirm an address first')
  })

  test('a slow address confirmation cannot replace or quote a newer address', async () => {
    const first = Promise.withResolvers<{ data: object }>()
    const next = { ...OLD, line: '6 Unchecked Road', confirmationToken: 'new-address' }
    answers['POST /api/addresses/confirm'] = (body: any) => body.line === OLD.line
      ? first.promise
      : { data: next }
    const { sheet, page } = build()
    await sheet.open('address')
    sheet.chooseAddress(OLD)

    const initial = sheet.checkAddress()
    sheet.setAddressField('addressLine', next.line)
    await sheet.checkAddress()
    await settled()
    first.resolve({ data: { ...OLD, confirmationToken: 'previous-address' } })
    await initial
    await settled()

    expect(page.sheet().address).toEqual(next)
    expect(posted(`${BASE}/quote`).map(call => call.body.deliveryAddressToken)).toEqual(['new-address'])
    expect(sheet.ready()).toBe(true)
  })

  test('an address that cannot be delivered to says so and confirms nothing', async () => {
    answers['POST /api/addresses/confirm'] = { status: 422, message: 'That address is outside the delivery area.' }
    const { sheet, page } = build()
    await sheet.open('address')
    await settled()

    sheet.setAddressField('addressLine', '30 Beyond Avenue')
    sheet.setAddressField('addressCity', 'Malibu')
    // This market's addresses need a ZIP code before they can be checked.
    expect(sheet.addressComplete()).toBe(false)
    await sheet.checkAddress()
    expect(posted('/api/addresses/confirm')).toEqual([])

    sheet.setAddressField('addressPostalCode', '90265')
    await sheet.checkAddress()
    expect(page.sheet()).toMatchObject({ address: null, addressBusy: false, addressError: 'That address is outside the delivery area.' })
    expect(sheet.ready()).toBe(false)
  })
})
