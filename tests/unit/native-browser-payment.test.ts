import { expect, mock, test } from 'bun:test'
import { mountOrderPayment, takeNativePayment } from '../../resources/lib/order-payment'

test('navigating back to an earlier native payment restores that order grant', () => {
  const origin = 'https://native-payment.example.invalid'
  const first = `first.${'a'.repeat(43)}`
  const second = `second.${'b'.repeat(43)}`
  const values = new Map([['tipami.native-payment', first]])
  const location = { href: `${origin}/payment/native#${first}` }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  let storageBlocked = false
  const globals = {
    location,
    sessionStorage: {
      getItem: (key: string) => {
        if (storageBlocked)
          throw new Error('Browser storage is disabled')
        return values.get(key) ?? null
      },
      setItem: (key: string, value: string) => {
        if (storageBlocked)
          throw new Error('Browser storage is disabled')
        values.set(key, value)
      },
    },
    history: { replaceState: (_data: unknown, _unused: string, url: URL) => { location.href = url.href } },
  }
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, value })

  try {
    const firstPayment = takeNativePayment()
    expect(firstPayment?.nativeToken).toBe(first)
    const earlier = location.href
    expect(new URL(earlier).searchParams.get('attempt')).toBe(firstPayment?.nativeAttempt!)
    expect(earlier).not.toContain(first)
    location.href = `${origin}/payment/native#${second}`
    const secondPayment = takeNativePayment()
    expect(secondPayment?.nativeToken).toBe(second)
    expect(secondPayment?.nativeAttempt).not.toBe(firstPayment?.nativeAttempt)
    location.href = earlier
    expect(takeNativePayment()).toEqual(firstPayment!)

    location.href = `${earlier}&payment_intent=pi_fixture&payment_intent_client_secret=pi_fixture_secret&redirect_status=succeeded`
    expect(takeNativePayment()).toEqual(firstPayment!)
    expect(location.href).toBe(earlier)

    location.href = `${origin}/payment/native`
    expect(takeNativePayment()).toBeNull()
    location.href = `${origin}/payment/native?attempt=${'f'.repeat(32)}`
    expect(takeNativePayment()).toBeNull()
    location.href = `${earlier}#invalid-grant`
    expect(takeNativePayment()).toBeNull()
    expect(location.href).toBe(`${origin}/payment/native`)

    values.set('tipami.native-payment-attempts', JSON.stringify({ [firstPayment!.nativeAttempt]: { token: first, expiresAt: 1 } }))
    location.href = earlier
    expect(takeNativePayment()).toBeNull()

    storageBlocked = true
    location.href = `${origin}/payment/native#${first}`
    expect(takeNativePayment()?.nativeToken).toBe(first)
    expect(location.href).not.toContain(first)
    expect(takeNativePayment()).toBeNull()
  }
  finally {
    for (const name of Object.keys(globals)) {
      if (previous[name])
        Object.defineProperty(globalThis, name, previous[name]!)
      else
        Reflect.deleteProperty(globalThis, name)
    }
  }
})

test.each([
  { name: 'Tipami confirms the payment', provider: 'intent', status: 200, verified: false, paid: true, recheck: false },
  { name: 'Tipami’s response is lost after payment', provider: 'intent', status: null, verified: true, paid: true, recheck: true },
  { name: 'Tipami returns a temporary error while payment is pending', provider: 'intent', status: 503, verified: false, paid: false, recheck: true },
  { name: 'the grant expired', provider: 'intent', status: 404, verified: false, paid: false, recheck: false },
  { name: 'Stripe.js rejects after payment', provider: 'reject', status: null, verified: true, paid: true, recheck: true },
  { name: 'Stripe.js reports a connection error after payment', provider: 'offline', status: null, verified: true, paid: true, recheck: true },
  { name: 'Stripe.js returns no intent while payment is pending', provider: 'missing', status: null, verified: false, paid: false, recheck: true },
  { name: 'Stripe.js reports a card decline', provider: 'decline', status: null, verified: false, paid: false, recheck: false },
])('verifies the existing native browser payment when $name', async ({ provider, status, verified, paid, recheck }) => {
  const origin = 'https://native-payment.example.invalid'
  const token = 'scoped-payment-fixture'
  const nativeAttempt = '1234567890abcdef1234567890abcdef'
  const requests: { path: string, body: unknown }[] = []
  const decline = 'Your card has been declined.'
  const confirmPayment = mock(async () => {
    switch (provider) {
      case 'reject': throw new TypeError('Stripe response lost')
      case 'offline': return { error: { type: 'api_connection_error', message: 'Connection lost' } }
      case 'decline': return { error: { type: 'card_error', message: decline } }
      case 'missing': return {}
      default: return { paymentIntent: { id: 'pi_nativefixture' } }
    }
  })
  const request = mock(async (path: string, init?: RequestInit) => {
    requests.push({ path, body: JSON.parse(String(init?.body)) })
    if (path === '/api/payment/native/confirm') {
      if (status === null)
        throw new TypeError('Connection closed')
      return new Response(null, { status })
    }

    return Response.json({ data: { configured: false, publishableKey: '', paid: verified, amountCents: 1103, currency: 'eur' } })
  })
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  const element = { on() {}, mount() {}, destroy() {} }
  const globals = {
    document: { cookie: 'X-CSRF-Token=fixture' },
    location: { origin, pathname: '/de/payment/native' },
    matchMedia: () => ({ matches: false }),
    Stripe: () => ({ elements: () => ({ create: () => element }), confirmPayment }),
    fetch: request,
  }
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, value })

  try {
    const form = await mountOrderPayment({ nativeToken: token, nativeAttempt }, {
      configured: true, publishableKey: 'pk_test_fixture', clientSecret: 'pi_nativefixture_secret_fixture',
      amountCents: 1103, currency: 'eur',
    }, { isConnected: true } as HTMLElement, () => true, () => {}, () => {})

    expect(await form?.confirm()).toEqual(provider === 'decline'
      ? { paid: false, providerError: decline, refresh: false }
      : { paid, refresh: !paid })
    expect(confirmPayment).toHaveBeenCalledTimes(1)
    expect(confirmPayment).toHaveBeenCalledWith(expect.objectContaining({
      confirmParams: { return_url: `${origin}/de/payment/native?attempt=${nativeAttempt}` },
    }))
    expect(requests).toEqual([
      ...(provider === 'intent' ? [{ path: '/api/payment/native/confirm', body: { token, transactionId: 'pi_nativefixture' } }] : []),
      ...(recheck ? [{ path: '/api/payment/native/intent', body: { token } }] : []),
    ])
  }
  finally {
    for (const name of Object.keys(globals)) {
      if (previous[name])
        Object.defineProperty(globalThis, name, previous[name]!)
      else
        Reflect.deleteProperty(globalThis, name)
    }
  }
})
