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
export type PaymentSubject = number | OrderChangePayment | NativeOrderPayment

export interface NativeOrderPayment {
  nativeToken: string
  nativeAttempt: string
}

interface OrderPaymentConfirmation {
  paid: boolean
  refresh: boolean
  providerError?: string
}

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

async function recheckNativePayment(subject: NativeOrderPayment) {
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
      ? `/payment/native?attempt=${encodeURIComponent(subject.nativeAttempt)}`
      : `/track?code=${encodeURIComponent(subject.trackingCode)}&change=${encodeURIComponent(subject.changeId)}`
  return new URL(prefix + path, globalThis.location.origin).href
}

const PROVIDER_RETURN_KEYS = ['payment_intent', 'payment_intent_client_secret', 'redirect_status']
const NATIVE_GRANT = /^[\w-]{1,468}\.[\w-]{43}$/
const NATIVE_ATTEMPT = /^[\da-f]{32}$/
const NATIVE_ATTEMPTS_KEY = 'tipami.native-payment-attempts'
const NATIVE_ATTEMPT_LIFETIME = 30 * 60_000

type StoredAttempt = { token: string, expiresAt: number }

function readNativeAttempts(): Record<string, StoredAttempt> {
  try {
    const attempts = JSON.parse(globalThis.sessionStorage.getItem(NATIVE_ATTEMPTS_KEY) ?? '{}')
    return Object.fromEntries(Object.entries<StoredAttempt>(attempts).filter(([key, attempt]) =>
      NATIVE_ATTEMPT.test(key) && attempt?.expiresAt > Date.now() && NATIVE_GRANT.test(attempt.token)))
  }
  catch {
    return {}
  }
}

export function takeNativePayment(): NativeOrderPayment | null {
  const url = new URL(globalThis.location.href)
  const token = url.hash.slice(1)
  let attempt = url.searchParams.get('attempt') ?? ''
  const starting = NATIVE_GRANT.test(token)
  if (starting) {
    // Only an opaque lookup key goes into browser history and Stripe's return URL.
    attempt = crypto.randomUUID().replaceAll('-', '')
    url.searchParams.set('attempt', attempt)
  }
  else if (token || !NATIVE_ATTEMPT.test(attempt)) {
    attempt = ''
    url.searchParams.delete('attempt')
  }
  url.hash = ''
  for (const key of PROVIDER_RETURN_KEYS)
    url.searchParams.delete(key)
  if (url.href !== globalThis.location.href)
    globalThis.history.replaceState(globalThis.history.state, '', url)

  if (!attempt)
    return null
  const attempts = readNativeAttempts()
  if (starting) {
    attempts[attempt] = { token, expiresAt: Date.now() + NATIVE_ATTEMPT_LIFETIME }
    try {
      globalThis.sessionStorage.setItem(NATIVE_ATTEMPTS_KEY, JSON.stringify(attempts))
    }
    catch {
      // The open page can still use its own grant when browser storage is unavailable.
    }
  }
  const saved = attempts[attempt]
  return saved ? { nativeToken: saved.token, nativeAttempt: attempt } : null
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
    async confirm(): Promise<OrderPaymentConfirmation> {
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
