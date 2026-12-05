import type { CheckoutQuotePricing, OrderRequestLine, PlaceOrderInput, PlacedOrder } from '../../app/Actions/Order/place'
import type { NativeApi, NativeApiHost, NativeResponse } from '../functions/native-api'
import { nativeLanguageOptions, nativeLocalizedPath } from '../functions/native-language'
import { summarizeCartLines } from './commerce-extensions'
import { readRescueConfirmation, rescueAttemptRejected } from './rescue-reservation'

export interface NativeBasketLine extends Required<OrderRequestLine> {
  key: string
  name: string
  labels: string[]
  unitCents: number
}

export type NativeOrderDraft = Pick<PlaceOrderInput, 'businessSlug' | 'fulfilment' | 'lines' | 'notes'
  | 'deliveryAddressId' | 'deliveryAddressToken' | 'scheduledFor' | 'tableCode' | 'tabId' | 'walletCreditCents' | 'useLoyaltyReward'
  | 'tipCents' | 'storeTipCents' | 'promoCode' | 'giftMessage' | 'giftRecipient' | 'dropoffOption' | 'deliveryInstructions' | 'contactPhone' | 'deliverySpeed' | 'autonomousDelivery' | 'pins' | 'groupCode'>

/** The group order this buyer is part of at one place, and the name their lines carry there. */
export interface NativeGroupMembership {
  code: string
  name: string
}

export interface NativeCheckoutExtras {
  tipCents: number
  storeTip: boolean
  promoCode: string
  giftMessage: string
  /** Who a delivered gift is for. */
  giftRecipient: string
  dropoffOption: 'door' | 'hand'
  deliveryInstructions: string
  contactPhone: string
  priority: boolean
  autonomousDelivery?: boolean
}

export const NO_CHECKOUT_EXTRAS: NativeCheckoutExtras = {
  tipCents: 0,
  storeTip: false,
  promoCode: '',
  giftMessage: '',
  giftRecipient: '',
  dropoffOption: 'door',
  deliveryInstructions: '',
  contactPhone: '',
  priority: false,
  autonomousDelivery: false,
}

/**
 * The extras a native order sends, by the same rules as the web checkout: a
 * courier tip, drop-off and speed only for delivery, priority only for an
 * order wanted now, and the kitchen tip never on a table's bill.
 */
export function checkoutExtraFields(
  fulfilment: NativeOrderDraft['fulfilment'],
  scheduled: boolean,
  extras: NativeCheckoutExtras,
  storeTipCents: number,
): Partial<NativeOrderDraft> {
  const autonomous = fulfilment === 'delivery' && extras.autonomousDelivery === true
  const fields: Partial<NativeOrderDraft> = {
    promoCode: extras.promoCode.trim().toUpperCase(),
    giftMessage: extras.giftMessage.trim(),
    storeTipCents: extras.storeTip && fulfilment !== 'dine_in' ? storeTipCents : 0,
    tipCents: fulfilment === 'delivery' && !autonomous ? Math.max(0, Math.round(extras.tipCents)) : 0,
  }
  if (fulfilment === 'delivery') {
    fields.dropoffOption = extras.dropoffOption === 'hand' ? 'hand' : 'door'
    fields.deliveryInstructions = extras.deliveryInstructions.trim()
    fields.contactPhone = extras.contactPhone.trim()
    fields.giftRecipient = extras.giftRecipient.trim()
    fields.deliverySpeed = extras.priority && !scheduled ? 'priority' : 'standard'
    if (autonomous)
      fields.autonomousDelivery = true
  }
  return fields
}

/** A courier tip as a share of the food, rounded to the cent. */
export function tipForPercent(subtotalCents: number, percent: number): number {
  return Math.round((Math.max(0, subtotalCents) * percent) / 100)
}
export type NativeReceipt = Pick<PlacedOrder, 'orderId' | 'trackingToken' | 'fulfilment' | 'pricing' | 'scheduledFor' | 'timeZone' | 'currency' | 'walletPaymentExpiresAt'>
export type NativePlacement = NativeOrderDraft & { placementKey: string, expectedTotalCents: number }
type NativePayment = { state: 'complete' | 'closed' } | { state: 'payment', path: string }

export function nativeTableCode(input: string, origin: string): string {
  const value = input.trim()
  if (/^[a-f0-9]{32}$/i.test(value))
    return value
  try {
    const url = new URL(value)
    const language = nativeLanguageOptions.find(({ code }) => url.pathname.startsWith(`/${code}/`))
    const pathname = language ? url.pathname.slice(language.code.length + 1) : url.pathname
    const match = url.origin === origin
      ? /^\/t\/([a-f0-9]{32})\/?$/i.exec(pathname)
      : /^tipami:\/\/t\/([a-f0-9]{32})\/?$/i.exec(value)
    return match?.[1] ?? ''
  }
  catch {
    return ''
  }
}

interface Storage {
  basket: NativeBasketLine[]
  placement: NativePlacement | null
  receipt: NativeReceipt | null
  /** Kept beside the basket, so it belongs to the same buyer and place, and is dropped with it once an order is placed. */
  group?: NativeGroupMembership | null
}

function data<T>(result: NativeResponse, fallback: string): T {
  if (!result.ok || !result.body?.data)
    throw Object.assign(new Error(result.body?.message || fallback), { code: result.body?.code })
  return result.body.data as T
}

export async function nativePaymentFor(api: Pick<NativeApi, 'send'>, orderId: number): Promise<NativePayment> {
  return data(await api.send(`/api/payment/${orderId}/native`, 'POST'), 'Could not check payment. Try again.')
}

export async function openNativePayment(
  api: Pick<NativeApi, 'origin' | 'send'> & { current: () => Promise<boolean> },
  browser: { open: (url: string, options: { mode: 'auth', callbackScheme: string }) => Promise<{ cancelled: boolean, error?: string }> } | undefined,
  orderId: number,
  language = 'en',
): Promise<NativePayment> {
  const payment = await nativePaymentFor(api, orderId)
  if (payment.state !== 'payment')
    return payment
  if (!browser || !/^\/payment\/native#[\w-]+\.[\w-]{43}$/.test(payment.path))
    throw new Error('Secure payment could not open on this device.')
  if (!await api.current())
    throw new Error('Your session changed. Open checkout again.')
  const result = await browser.open(api.origin + nativeLocalizedPath(payment.path as `/${string}`, language), {
    mode: 'auth', callbackScheme: 'tipami',
  }).catch(() => ({ error: true }))
  if (!await api.current())
    throw new Error('Your session changed. Open checkout again.')
  const receipt = await nativePaymentFor(api, orderId)
  if (result.error && receipt.state === 'payment')
    throw new Error('Secure payment could not open. Try again.')
  return receipt
}

export function nativeCheckout(api: Pick<NativeApi, 'origin' | 'bindSession'>, host: NativeApiHost, slug: string) {
  let bound: ReturnType<NativeApi['bindSession']> | undefined
  const session = () => (bound ??= api.bindSession().catch((error) => {
    bound = undefined
    throw error
  }))
  const buyer = async () => {
    const owner = await session()
    if (!await owner.current())
      throw new Error('Your session changed. Open checkout again.')
    return owner
  }
  const send: NativeApi['send'] = async (path, method, body) => (await session()).send(path, method, body)
  const current = async () => (await session()).current()
  const key = async () => `tipami.checkout:${api.origin}:${(await buyer()).scope}:${slug}`
  const trackedReceiptKey = (checkoutKey: string, orderId: number) => `${checkoutKey}:tracked:${orderId}`
  const storage = host.secureStorage
  const read = async (): Promise<Storage> => {
    const checkoutKey = await key()
    const raw = await storage?.get(checkoutKey)
    if (typeof raw !== 'string')
      return { basket: [], placement: null, receipt: null }
    const saved = JSON.parse(raw) as Storage
    if (saved.receipt && await storage?.get(trackedReceiptKey(checkoutKey, saved.receipt.orderId)) === '1')
      return { ...saved, receipt: null }
    return saved
  }
  const write = async (checkout: Storage): Promise<void> => {
    if (!storage?.set)
      throw new Error('This device could not save checkout. Try again before placing an order.')
    await storage.set(await key(), JSON.stringify(checkout))
  }

  async function syncCartIndex(basket: NativeBasketLine[]): Promise<void> {
    try {
      const owner = await buyer()
      const indexKey = `tipami.carts.index:${api.origin}:${owner.scope}`
      const raw = await storage?.get?.(indexKey)
      const list: Array<{ slug: string, savedAt: number, itemCount: number, subtotalCents: number, lineSummary?: string }> = typeof raw === 'string' ? JSON.parse(raw) : []
      const itemCount = basket.reduce((sum, l) => sum + Math.max(0, Number(l.quantity || 0)), 0)
      const subtotalCents = basket.reduce((sum, l) => sum + Math.max(0, Number(l.unitCents || 0)) * Math.max(0, Number(l.quantity || 0)), 0)
      const lineSummary = summarizeCartLines(basket)
      const filtered = Array.isArray(list) ? list.filter(item => item.slug !== slug) : []
      if (itemCount > 0)
        filtered.unshift({ slug, savedAt: Date.now(), itemCount, subtotalCents, lineSummary })
      await storage?.set?.(indexKey, JSON.stringify(filtered.slice(0, 20)))
    }
    catch {}
  }

  async function saveBasket(basket: NativeBasketLine[]): Promise<void> {
    const stored = await read()
    if (stored.placement)
      throw new Error('Check your submitted order before changing the basket.')
    await write({ ...stored, basket })
    await syncCartIndex(basket)
  }

  /** Remember the group this buyer joined here, or forget it with null. */
  async function saveGroup(group: NativeGroupMembership | null): Promise<void> {
    const stored = await read()
    await write({ ...stored, group })
  }

  async function quote(draft: NativeOrderDraft): Promise<CheckoutQuotePricing> {
    return data(await send('/api/orders/quote', 'POST', draft), 'Could not review this order.')
  }

  async function reserveRescueBag(bagId: number) {
    const owner = await buyer()
    if (!storage?.setIfAbsent || !storage.delete)
      throw new Error('This device could not save the rescue reservation attempt.')
    const slot = `tipami.rescue:${api.origin}:${owner.scope}:${bagId}`
    let attemptKey = await storage.get(slot)
    if (!attemptKey) {
      const fresh = await host.crypto?.randomUUID()
      if (fresh)
        attemptKey = await storage.setIfAbsent(slot, fresh) ? fresh : await storage.get(slot)
    }
    if (typeof attemptKey !== 'string' || !attemptKey)
      throw new Error('This device could not save the rescue reservation attempt.')

    const response = await owner.send(`/api/surplus/${bagId}/reserve`, 'POST', { quantity: 1, attemptKey })
    const confirmation = response.ok ? readRescueConfirmation(response.body) : null
    const rejected = rescueAttemptRejected(response.status)
    if ((confirmation || rejected) && await storage.get(slot) === attemptKey)
      await storage.delete(slot)
    if (!confirmation && !rejected)
      throw new Error('The rescue reservation could not be confirmed.')
    return { confirmation, message: typeof response.body?.message === 'string' ? response.body.message : '' }
  }

  async function place(draft?: NativeOrderDraft, expectedTotalCents?: number): Promise<NativeReceipt> {
    const session = await buyer()
    const stored = await read()
    let placement = stored.placement
    if (placement) {
      const recovered = await session.send(`/api/orders/attempts/${placement.placementKey}`)
      if (recovered.status !== 404) {
        const receipt = data<NativeReceipt>(recovered, 'Could not check your submitted order.')
        await write({ basket: [], placement: null, receipt })
        return receipt
      }
    }
    else {
      if (!draft || expectedTotalCents === undefined)
        throw new Error('Review your order before placing it.')
      const placementKey = await host.crypto?.randomUUID()
      if (!placementKey)
        throw new Error('This device could not start a secure checkout.')
      placement = { ...draft, expectedTotalCents, placementKey }
      await write({ ...stored, placement })
    }

    const result = await session.send('/api/orders', 'POST', placement)
    if (result.status === 422)
      await write({ ...stored, placement: null })
    const receipt = data<NativeReceipt>(result, 'Could not check whether your order was placed. Try again.')
    await write({ basket: [], placement: null, receipt })
    return receipt
  }

  async function acknowledgeTrackedReceipt(trackingToken: string): Promise<void> {
    const { receipt } = await read()
    if (receipt?.trackingToken !== trackingToken || !storage?.set)
      return
    // A newer receipt can arrive before this write settles. Mark only the
    // order whose tracking screen was loaded.
    await storage.set(trackedReceiptKey(await key(), receipt.orderId), '1')
  }

  return { origin: api.origin, send, current, read, saveBasket, saveGroup, quote, reserveRescueBag, place, acknowledgeTrackedReceipt }
}
