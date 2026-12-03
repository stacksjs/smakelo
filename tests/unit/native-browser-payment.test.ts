import { expect, mock, test } from 'bun:test'
import { mountOrderPayment } from '../../resources/lib/order-payment'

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
    location: { origin, pathname: '/payment/native' },
    matchMedia: () => ({ matches: false }),
    Stripe: () => ({ elements: () => ({ create: () => element }), confirmPayment }),
    fetch: request,
  }
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, value })

  try {
    const form = await mountOrderPayment({ nativeToken: token }, {
      configured: true, publishableKey: 'pk_test_fixture', clientSecret: 'pi_nativefixture_secret_fixture',
      amountCents: 1103, currency: 'eur',
    }, { isConnected: true } as HTMLElement, () => true, () => {}, () => {})

    expect(await form?.confirm()).toEqual(provider === 'decline'
      ? { paid: false, providerError: decline, refresh: false }
      : { paid, refresh: !paid })
    expect(confirmPayment).toHaveBeenCalledTimes(1)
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
