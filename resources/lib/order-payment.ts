import type { PaymentSetup } from '../../app/Actions/Payment/checkout'
import { send } from '../functions/session'

type StripeElement = {
  on: (event: 'ready' | 'loaderror', listener: () => void) => void
  mount: (target: HTMLElement) => void
  destroy: () => void
}
type StripeElements = { create: (type: 'payment', options?: { paymentMethodOrder?: string[] }) => StripeElement }
type StripeClient = {
  elements: (options: { clientSecret: string, appearance: { theme: 'night' | 'stripe' } }) => StripeElements
  confirmPayment: (options: { elements: StripeElements, redirect: 'if_required', confirmParams: { return_url: string } }) => Promise<{
    error?: { message?: string }
    paymentIntent?: { id: string }
  }>
}
type StripeFactory = (publishableKey: string) => StripeClient

const stripeGlobal = globalThis as typeof globalThis & { Stripe?: StripeFactory }
let stripeRequest: Promise<StripeFactory> | undefined

function loadStripe(): Promise<StripeFactory> {
  if (stripeGlobal.Stripe)
    return Promise.resolve(stripeGlobal.Stripe)

  stripeRequest ??= new Promise<StripeFactory>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://js.stripe.com/v3/'
    script.onload = () => stripeGlobal.Stripe ? resolve(stripeGlobal.Stripe) : reject(new Error('Stripe did not initialize'))
    script.onerror = () => reject(new Error('Stripe could not load'))
    document.head.append(script)
  }).catch((error) => {
    stripeRequest = undefined
    throw error
  })
  return stripeRequest
}

export async function loadOrderPayment(orderId: number): Promise<PaymentSetup> {
  const response = await send(`/api/payment/${orderId}/intent`)
  const { data } = await response.json()
  if (!response.ok || !data)
    throw new Error('Order payment is unavailable')
  return data
}

function returnUrl(orderId: number): string {
  const match = globalThis.location.pathname.match(/^\/(de|nl)(?:\/|$)/)
  return new URL(`${match ? `/${match[1]}` : ''}/orders?pay=${orderId}`, globalThis.location.origin).href
}

/** Recover the owner’s order from history after a provider redirect. */
export function takePaymentReturn(): number | null {
  const url = new URL(globalThis.location.href)
  const orderId = Number(url.searchParams.get('pay'))
  if (!url.searchParams.has('pay'))
    return null

  for (const key of ['pay', 'payment_intent', 'payment_intent_client_secret', 'redirect_status'])
    url.searchParams.delete(key)
  globalThis.history.replaceState(globalThis.history.state, '', url)
  return Number.isSafeInteger(orderId) && orderId > 0 ? orderId : null
}

export async function mountOrderPayment(
  orderId: number,
  setup: PaymentSetup,
  target: HTMLElement,
  isCurrent: () => boolean,
  onReady: () => void,
  onLoadError: () => void,
) {
  if (!setup.clientSecret)
    throw new Error('Order payment has no client secret')
  const createStripe = await loadStripe()
  if (!target.isConnected || !isCurrent())
    return null

  const stripe = createStripe(setup.publishableKey)
  const elements = stripe.elements({
    clientSecret: setup.clientSecret,
    appearance: { theme: globalThis.matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'stripe' },
  })
  const element = elements.create('payment', {
    paymentMethodOrder: setup.paymentPreference === 'wallet'
      ? ['apple_pay', 'google_pay', 'card']
      : ['card', 'apple_pay', 'google_pay'],
  })
  element.on('ready', () => { if (isCurrent()) onReady() })
  element.on('loaderror', () => { if (isCurrent()) onLoadError() })
  try {
    element.mount(target)
  }
  catch (error) {
    element.destroy()
    throw error
  }

  return {
    destroy: () => element.destroy(),
    async confirm() {
      const result = await stripe.confirmPayment({ elements, redirect: 'if_required', confirmParams: { return_url: returnUrl(orderId) } })
      if (result.error)
        return { paid: false, providerError: result.error.message, refresh: false }
      if (!result.paymentIntent)
        return { paid: false, refresh: true }

      const response = await send('/api/payment/confirm', { transactionId: result.paymentIntent.id })
      return { paid: response.ok, refresh: !response.ok }
    },
  }
}
