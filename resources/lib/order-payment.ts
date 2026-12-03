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
    error?: { type?: string, message?: string }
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

/**
 * A change to an order that is paid for on its own.
 *
 * A larger tip on an order already paid is a second, smaller charge, and it is
 * taken with the same form as the first. It is named by the order's tracking
 * code and the change's id, since the buyer is on the tracking page and the
 * code is what that page knows the order by.
 */
export interface OrderChangePayment {
  trackingCode: string
  changeId: string
}

/** What a payment form is for: an order, by its id, or a change to one. */
export type PaymentSubject = number | OrderChangePayment | { nativeToken: string }

function changePath(change: OrderChangePayment): string {
  return `/api/orders/track/${encodeURIComponent(change.trackingCode)}/adjustments/${encodeURIComponent(change.changeId)}`
}

export async function loadOrderPayment(subject: PaymentSubject): Promise<PaymentSetup> {
  const response = typeof subject === 'number'
    ? await send(`/api/payment/${subject}/intent`)
    : 'nativeToken' in subject
      ? await send('/api/payment/native/intent', { token: subject.nativeToken })
      : await send(`${changePath(subject)}/pay`)
  const { data } = await response.json()
  if (!response.ok || !data)
    throw new Error('Order payment is unavailable')
  return data
}

async function recheckNativePayment(subject: { nativeToken: string }) {
  // The scoped setup route verifies the original intent and can reconcile a
  // payment accepted before either confirmation response reached the browser.
  const setup = await loadOrderPayment(subject).catch(() => null)
  const paid = setup?.paid === true
  return { paid, refresh: !paid }
}

function returnUrl(subject: PaymentSubject): string {
  const match = globalThis.location.pathname.match(/^\/(de|nl)(?:\/|$)/)
  const prefix = match ? `/${match[1]}` : ''
  // A change comes back to the page it was made on, which is the tracking page.
  const path = typeof subject === 'number'
    ? `/orders?pay=${subject}`
    : 'nativeToken' in subject
      ? '/payment/native'
      : `/track?code=${encodeURIComponent(subject.trackingCode)}&change=${encodeURIComponent(subject.changeId)}`
  return new URL(prefix + path, globalThis.location.origin).href
}

const PROVIDER_RETURN_KEYS = ['payment_intent', 'payment_intent_client_secret', 'redirect_status']

export function takeNativePaymentToken(): string {
  const url = new URL(globalThis.location.href)
  const token = url.hash.slice(1)
  const storageKey = 'tipami.native-payment'
  const valid = /^[\w-]{1,468}\.[\w-]{43}$/
  if (valid.test(token))
    globalThis.sessionStorage.setItem(storageKey, token)
  if (url.hash || PROVIDER_RETURN_KEYS.some(key => url.searchParams.has(key))) {
    url.hash = ''
    for (const key of PROVIDER_RETURN_KEYS)
      url.searchParams.delete(key)
    globalThis.history.replaceState(globalThis.history.state, '', url)
  }
  if (token)
    return valid.test(token) ? token : ''
  return globalThis.sessionStorage.getItem(storageKey) ?? ''
}

/** Recover the change a provider redirect was paying for, and leave the address bar as it was. */
export function takeChangeReturn(): string | null {
  const url = new URL(globalThis.location.href)
  const changeId = url.searchParams.get('change')
  if (!changeId)
    return null

  for (const key of ['change', ...PROVIDER_RETURN_KEYS])
    url.searchParams.delete(key)
  globalThis.history.replaceState(globalThis.history.state, '', url)
  return /^[\w-]{1,64}$/.test(changeId) ? changeId : null
}

/**
 * Ask the server whether a change's charge went through.
 *
 * The page saying so is not evidence: the server reads the charge back from
 * the provider before it changes anything.
 */
export async function confirmOrderChange(change: OrderChangePayment): Promise<boolean> {
  return (await send(`${changePath(change)}/confirm`)).ok
}

/** Recover the owner’s order from history after a provider redirect. */
export function takePaymentReturn(): number | null {
  const url = new URL(globalThis.location.href)
  const orderId = Number(url.searchParams.get('pay'))
  if (!url.searchParams.has('pay'))
    return null

  for (const key of ['pay', ...PROVIDER_RETURN_KEYS])
    url.searchParams.delete(key)
  globalThis.history.replaceState(globalThis.history.state, '', url)
  return Number.isSafeInteger(orderId) && orderId > 0 ? orderId : null
}

export async function mountOrderPayment(
  subject: PaymentSubject,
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
      const native = typeof subject !== 'number' && 'nativeToken' in subject ? subject : null
      let result: Awaited<ReturnType<StripeClient['confirmPayment']>>
      try {
        result = await stripe.confirmPayment({ elements, redirect: 'if_required', confirmParams: { return_url: returnUrl(subject) } })
      }
      catch (error) {
        if (native)
          return recheckNativePayment(native)
        throw error
      }
      if (result.error) {
        if (native && (result.error.type === 'api_connection_error' || result.error.type === 'api_error'))
          return recheckNativePayment(native)
        return { paid: false, providerError: result.error.message, refresh: false }
      }
      if (!result.paymentIntent)
        return native ? recheckNativePayment(native) : { paid: false, refresh: true }

      const transactionId = result.paymentIntent.id
      if (typeof subject !== 'number' && 'nativeToken' in subject) {
        const confirmation = await send('/api/payment/native/confirm', { token: subject.nativeToken, transactionId }).catch(() => null)
        if (!confirmation || confirmation.status >= 500)
          return recheckNativePayment(subject)
        return { paid: confirmation.ok, refresh: !confirmation.ok }
      }

      const paid = typeof subject === 'number'
        ? (await send('/api/payment/confirm', { transactionId })).ok
        : await confirmOrderChange(subject)
      return { paid, refresh: !paid }
    },
  }
}
