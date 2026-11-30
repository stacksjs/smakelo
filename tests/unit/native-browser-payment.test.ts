import { expect, mock, test } from 'bun:test'
import { mountOrderPayment } from '../../resources/lib/order-payment'

test.each([
  { name: 'connection lost after payment', status: null, paid: true, recheck: true },
  { name: 'temporary server error while payment is pending', status: 503, paid: false, recheck: true },
  { name: 'expired payment grant', status: 404, paid: false, recheck: false },
])('verifies the existing native browser payment after $name', async ({ status, paid, recheck }) => {
  const origin = 'https://native-payment.example.invalid'
  const token = 'scoped-payment-fixture'
  const requests: { path: string, body: unknown }[] = []
  const confirmPayment = mock(async () => ({ paymentIntent: { id: 'pi_nativefixture' } }))
  const request = mock(async (path: string, init?: RequestInit) => {
    requests.push({ path, body: JSON.parse(String(init?.body)) })
    if (path === '/api/payment/native/confirm') {
      if (status === null)
        throw new TypeError('Connection closed')
      return new Response(null, { status })
    }

    return Response.json({ data: { configured: false, publishableKey: '', paid, amountCents: 1103, currency: 'eur' } })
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

    expect(await form?.confirm()).toEqual({ paid, refresh: !paid })
    expect(confirmPayment).toHaveBeenCalledTimes(1)
    expect(requests[0]).toEqual({ path: '/api/payment/native/confirm', body: { token, transactionId: 'pi_nativefixture' } })
    expect(requests.slice(1)).toEqual(recheck ? [{ path: '/api/payment/native/intent', body: { token } }] : [])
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
