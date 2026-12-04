import type { NativeApi } from '../../resources/functions/native-api'
import type { NativePlacement, NativeReceipt } from '../../resources/lib/native-checkout'
import { expect, test } from 'bun:test'
import { createNativeApi } from '../../resources/functions/native-api'
import { nativeCheckout, openNativePayment } from '../../resources/lib/native-checkout'

const draft = {
  businessSlug: 'a-shop',
  fulfilment: 'delivery' as const,
  deliveryAddressToken: 'verified-address-fixture',
  scheduledFor: '2026-12-01T19:30:00.000Z',
  lines: [{ productId: 3, quantity: 2, modifierIds: [6], notes: 'No onions' }],
}

function bind(send: NativeApi['send'], scope = 'guest:buyer', current = async () => true): NativeApi['bindSession'] {
  return async () => ({ scope, current, send })
}

function hostFixture() {
  const saved = new Map<string, string>()
  return {
    secureStorage: {
      get: (key: string) => saved.get(key),
      set: (key: string, value: string) => saved.set(key, value),
      setIfAbsent(key: string, value: string) {
        if (saved.has(key))
          return false
        saved.set(key, value)
        return true
      },
      delete: (key: string) => saved.delete(key),
    },
    crypto: { randomUUID: async () => '11111111-2222-4333-8444-555555555555' },
  }
}

test('a lost rescue response reuses the saved attempt after reopening the native place', async () => {
  const host = hostFixture()
  const keys: string[] = []
  let randomCalls = 0
  host.crypto.randomUUID = async () => {
    randomCalls++
    return crypto.randomUUID()
  }
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async (_path, _method, body) => {
      keys.push((body as { attemptKey: string }).attemptKey)
      if (keys.length === 1)
        throw new Error('Lost response')
      return {
        status: 200,
        ok: true,
        body: { data: { reservation: { pickupCode: 'RES-012ABC', pickupDate: '2026-12-04', pickupStart: '17:30', pickupEnd: '19:00' }, quantityRemaining: 0 } },
      }
    }),
  }
  await expect(nativeCheckout(api, host, 'a-shop').reserveRescueBag(10)).rejects.toThrow('Lost response')
  expect(await nativeCheckout(api, host, 'a-shop').reserveRescueBag(10))
    .toMatchObject({ confirmation: { pickupCode: 'RES-012ABC', pickupDate: '2026-12-04', pickupStart: '17:30', pickupEnd: '19:00', quantityRemaining: 0 } })
  expect(keys).toEqual([keys[0], keys[0]])
  expect(randomCalls).toBe(1)
  await nativeCheckout(api, host, 'a-shop').reserveRescueBag(10)
  expect(keys[2]).not.toBe(keys[0])
  expect(randomCalls).toBe(2)
})

test('checkout retries a failed secure session bootstrap without replacing an established buyer', async () => {
  let attempts = 0
  const established = bind(async () => ({ status: 200, ok: true, body: null }))
  const checkout = nativeCheckout({
    origin: 'https://tipami.example',
    bindSession: async () => {
      if (++attempts === 1)
        throw new Error('Could not start the secure session')
      return await established()
    },
  }, hostFixture(), 'a-shop')

  await expect(checkout.read()).rejects.toThrow('Could not start the secure session')
  expect(await checkout.read()).toEqual({ basket: [], placement: null, receipt: null })
  expect(await checkout.read()).toEqual({ basket: [], placement: null, receipt: null })
  expect(attempts).toBe(2)
})

test('a lost wallet placement response can be recovered after rebuilding the native screen', async () => {
  const host = hostFixture()
  const reviewed = { ...draft, walletCreditCents: 600 }
  const receipt = { orderId: 9, trackingToken: 'native-order-fixture', fulfilment: 'delivery' } as NativeReceipt
  let committed: NativePlacement | undefined
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async (path, method, body) => {
      if (path === '/api/orders' && method === 'POST') {
        expect(body).toMatchObject({ ...reviewed, expectedTotalCents: 2600 })
        expect((await nativeCheckout(api, host, 'a-shop').read()).placement).toEqual(body as NativePlacement)
        committed = body as NativePlacement
        throw new Error('Connection closed before the receipt arrived')
      }
      expect(path).toBe('/api/orders/attempts/' + committed?.placementKey)
      return { status: 200, ok: true, body: { data: receipt } }
    }),
  }
  const checkout = nativeCheckout(api, host, 'a-shop')
  await expect(checkout.place(reviewed, 2600)).rejects.toThrow('Connection closed')
  const reopened = nativeCheckout(api, host, 'a-shop')
  expect(await reopened.place()).toEqual(receipt)
  expect(await reopened.read()).toEqual({ basket: [], placement: null, receipt })
})

test('opening tracking only retires the matching receipt when checkout has already placed another order', async () => {
  const host = hostFixture()
  host.crypto.randomUUID = async () => crypto.randomUUID()
  let nextId = 10
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async () => {
      const orderId = nextId++
      const receipt = { orderId, trackingToken: `native-order-${orderId}`, fulfilment: 'delivery' } as NativeReceipt
      return { status: 200, ok: true, body: { data: receipt } }
    }),
  }
  const earlier = nativeCheckout(api, host, 'a-shop')
  const first = await earlier.place(draft, 2600)
  const latest = nativeCheckout(api, host, 'a-shop')
  const second = await latest.place(draft, 2600)

  await earlier.acknowledgeTrackedReceipt(first.trackingToken)
  expect((await latest.read()).receipt).toEqual(second)

  const markerWrite = Promise.withResolvers<void>()
  const acknowledge = Promise.withResolvers<void>()
  const set = host.secureStorage.set
  host.secureStorage.set = async (key, value) => {
    host.secureStorage.set = set
    markerWrite.resolve()
    await acknowledge.promise
    set(key, value)
  }
  const handoff = latest.acknowledgeTrackedReceipt(second.trackingToken)
  await markerWrite.promise
  const third = await latest.place(draft, 2600).finally(() => acknowledge.resolve())
  await handoff
  expect((await latest.read()).receipt).toEqual(third)

  await latest.acknowledgeTrackedReceipt(third.trackingToken)
  expect((await latest.read()).receipt).toBeNull()
})

test('loads a fresh quote when the API rejects a changed total without losing the basket', async () => {
  const host = hostFixture()
  const reviewed = { totalCents: 2900 }
  const api = {
    origin: 'https://tipami.example',
    bindSession: bind(async path => path === '/api/orders/quote'
      ? { status: 200, ok: true, body: { data: reviewed } }
      : { status: 422, ok: false, body: { message: 'Review the new total.' } }),
  }
  const checkout = nativeCheckout(api, host, 'a-shop')
  const basket = [{ ...draft.lines[0]!, key: 'line', labels: ['Extra topping'], name: 'Lunch', unitCents: 1000 }]
  await checkout.saveBasket(basket)

  await expect(checkout.place(draft, 2600)).rejects.toThrow('Review the new total.')
  expect(await checkout.read()).toEqual({ basket, placement: null, receipt: null })
  expect(await checkout.quote(draft)).toMatchObject(reviewed)
})

test('a checkout from the previous buyer cannot submit its stored attempt after account changes', async () => {
  const host = hostFixture()
  let currentScope = 'session:first'
  let submissions = 0
  const api = {
    origin: 'https://tipami.example',
    bindSession: async () => {
      const scope = currentScope
      return {
        scope,
        current: async () => scope === currentScope,
        send: async () => {
          submissions++
          throw new Error('Connection closed')
        },
      }
    },
  }
  const first = nativeCheckout(api, host, 'a-shop')
  await expect(first.place(draft, 2600)).rejects.toThrow('Connection closed')
  currentScope = 'session:second'
  await expect(first.place()).rejects.toThrow('Your session changed')
  const second = nativeCheckout(api, host, 'a-shop')
  expect(await second.read()).toEqual({ basket: [], placement: null, receipt: null })
  expect(submissions).toBe(1)
})

test('opaque native sign-ins preserve the basket across relaunch and isolate an account change', async () => {
  const host = hostFixture()
  const api = createNativeApi(host)
  const token = 'a'.repeat(40)
  const basket = [{ ...draft.lines[0]!, key: 'line', labels: [], name: 'Lunch', unitCents: 1000 }]

  await api.saveToken(token)
  const session = await api.bindSession()
  expect(session.scope).toMatch(/^session:sha256:[a-f\d]{64}$/)
  expect(session.scope).not.toContain(token)
  const firstCheckout = nativeCheckout(api, host, 'a-shop')
  await firstCheckout.saveBasket(basket)

  const reopened = createNativeApi(host)
  expect((await reopened.bindSession()).scope).toBe(session.scope)
  expect((await nativeCheckout(reopened, host, 'a-shop').read()).basket).toEqual(basket)

  await reopened.saveToken('b'.repeat(40))
  expect(await session.current()).toBe(false)
  await expect(firstCheckout.send('/api/addresses')).rejects.toThrow('Your session changed')
  expect((await nativeCheckout(reopened, host, 'a-shop').read()).basket).toEqual([])

  await reopened.saveToken('legacy-secret:encrypted-id')
  expect((await reopened.bindSession()).scope).toBe('session:encrypted-id')
})

test('native sign-in reports a secure storage write that did not persist', async () => {
  const host = hostFixture()
  const api = createNativeApi({ ...host, secureStorage: { ...host.secureStorage, set: () => false } })
  await expect(api.saveToken('a'.repeat(40))).rejects.toThrow('Could not save your sign-in securely')
  expect(await api.readToken()).toBe('')
})

test('the native app checks payment with the server after the system browser returns', async () => {
  const path = '/payment/native#grant.' + 'a'.repeat(43)
  const calls: string[] = []
  const api = {
    origin: 'https://tipami.example',
    current: async () => true,
    async send(url: string, method?: string) {
      expect([url, method]).toEqual(['/api/payment/9/native', 'POST'])
      calls.push('status')
      return { status: 200, ok: true, body: { data: calls.length === 1 ? { state: 'payment', path } : { state: 'complete' } } }
    },
  }
  const browser = {
    async open(url: string, options: unknown) {
      calls.push('browser')
      expect(url).toBe(api.origin + '/nl' + path)
      expect(options).toEqual({ mode: 'auth', callbackScheme: 'tipami' })
      return { cancelled: true }
    },
  }
  expect(await openNativePayment(api, browser, 9, 'nl')).toEqual({ state: 'complete' })
  expect(calls).toEqual(['status', 'browser', 'status'])
})

test('native payment never opens an old buyer’s delayed browser grant', async () => {
  const grant = Promise.withResolvers<{ status: number, ok: boolean, body: { data: { state: string, path: string } } }>()
  let current = true
  let opened = false
  const payment = openNativePayment({
    origin: 'https://tipami.example',
    send: () => grant.promise,
    current: async () => current,
  }, {
    async open() {
      opened = true
      return { cancelled: false }
    },
  }, 9)
  current = false
  grant.resolve({ status: 200, ok: true, body: { data: { state: 'payment', path: '/payment/native#grant.' + 'a'.repeat(43) } } })
  await expect(payment).rejects.toThrow('Your session changed')
  expect(opened).toBe(false)
})

test.each(['returned error', 'rejected call'])('a browser %s does not hide a payment the server has already verified', async (failure) => {
  const grant = { state: 'payment', path: '/payment/native#grant.' + 'a'.repeat(43) }
  let state: Record<string, string> = grant
  const api = {
    origin: 'https://tipami.example',
    current: async () => true,
    send: async () => ({ status: 200, ok: true, body: { data: state } }),
  }
  const browser = {
    async open() {
      if (failure === 'rejected call')
        throw new Error('Browser session ended')
      return { cancelled: false, error: 'Browser session ended' }
    },
  }

  await expect(openNativePayment(api, browser, 9)).rejects.toThrow('Secure payment could not open')
  expect(await openNativePayment(api, {
    async open() {
      state = { state: 'complete' }
      return await browser.open()
    },
  }, 9)).toEqual({ state: 'complete' })
})

test('a browser return cannot refresh an old buyer’s receipt after the active session changes', async () => {
  let current = true
  let checks = 0
  const result = openNativePayment({
    origin: 'https://tipami.example',
    current: async () => current,
    async send() {
      checks++
      return { status: 200, ok: true, body: { data: { state: 'payment', path: '/payment/native#grant.' + 'a'.repeat(43) } } }
    },
  }, {
    async open() {
      current = false
      return { cancelled: false }
    },
  }, 9)
  await expect(result).rejects.toThrow('Your session changed')
  expect(checks).toBe(1)
})
