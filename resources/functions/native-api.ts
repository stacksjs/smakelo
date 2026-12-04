import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { calculateDistanceDeliveryFee } from '@stacksjs/commerce/marketplace-pricing'
import { nativeLanguage } from './native-language'

/**
 * Native API client and marketplace helpers for Tipami's STX + Craft mobile screens.
 *
 * Uses Craft's secureStorage for the bearer token and guest visitor token, and
 * resolves relative photo URLs against the configured Tipami origin so native
 * `<Image>` views load crisp photography on both iOS and Android.
 */

export const TIPAMI_ORIGIN = 'https://tipami.org'
export const SESSION_SNAPSHOT = 'tipami-session'

export interface NativeRegion {
  slug: string
  name: string
  latitude: number
  longitude: number
  radiusMeters: number
  currency: string
  /** The market slug in `markets`: what the activity feed is narrowed to. */
  market: string
}

export const NATIVE_REGIONS: NativeRegion[] = [
  { slug: 'los-angeles', name: 'Los Angeles', latitude: 34.0195, longitude: -118.4912, radiusMeters: 120_000, currency: '$', market: 'los-angeles' },
  { slug: 'wuppertal', name: 'Wuppertal', latitude: 51.2562, longitude: 7.1508, radiusMeters: 35_000, currency: '€', market: 'nordrhein-westfalen' },
  { slug: 'gescher', name: 'Gescher', latitude: 51.9557, longitude: 7.0074, radiusMeters: 25_000, currency: '€', market: 'nordrhein-westfalen' },
]

export const NATIVE_CATEGORIES = [
  '', 'restaurant', 'cafe', 'bakery', 'farm', 'home_kitchen', 'grocery', 'bar',
] as const

export const NATIVE_ACTIVE_ORDER_STATES = new Set(['PENDING', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY'])

export interface NativeResponse {
  ok: boolean
  status: number
  body: any
}

export interface NativeApiHost {
  crypto?: { randomUUID: () => Promise<string> }
  secureStorage?: {
    get: (key: string) => unknown
    set?: (key: string, value: string) => unknown
    setIfAbsent?: (key: string, value: string) => boolean | Promise<boolean>
    delete?: (key: string) => unknown
  }
  app?: { url?: string }
  snapshots?: {
    get: (name: string) => unknown
    set?: (name: string, value: unknown) => unknown
    onChange?: (callback: (name: string) => void) => () => void
  }
}

export function nativeApiOrigin(host: Pick<NativeApiHost, 'app'> | undefined): string {
  return /^https?:\/\/[^/?#]+/i.exec(host?.app?.url ?? '')?.[0] ?? TIPAMI_ORIGIN
}

export function nativeImageUrl(host: Pick<NativeApiHost, 'app'> | undefined, url: string | null | undefined): string {
  const value = String(url ?? '').trim()
  if (!value)
    return ''
  if (value.startsWith('/'))
    return nativeApiOrigin(host) + value
  return value
}

export function nativeMoney(cents: number, currency = '$', language = 'en'): string {
  const code = currency === '€' ? 'EUR' : 'USD'
  return new Intl.NumberFormat(language, { style: 'currency', currency: code }).format(Number(cents || 0) / 100)
}

export function nativeCurrencySymbol(currency: unknown): '€' | '$' {
  const code = String(currency ?? '').toLowerCase()
  return code === 'eur' || code === '€' ? '€' : '$'
}

export function nativePriceTier(tier: unknown, currency = '$'): string {
  const count = Math.max(1, Math.min(4, Number(tier) || 2))
  return nativeCurrencySymbol(currency).repeat(count)
}

export function nativeRating(average: number, language: string, count?: number): string {
  if (!Number.isFinite(average) || average <= 0)
    return ''
  const rating = new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(average)
  const reviews = count === undefined ? '' : ` (${new Intl.NumberFormat(language).format(count)})`
  return `★ ${rating}${reviews}`
}

export function nativeEta(business: any): { from: number, to: number } | null {
  if (!business?.isPartner || business?.ordersPaused || !business?.offersDelivery)
    return null
  const prep = Number(business.prepTimeMinutes)
  if (!Number.isFinite(prep) || prep <= 0)
    return null
  const dist = Number(business.distanceMeters ?? 0)
  const ride = Math.round((Math.max(0, dist) / 22_000) * 60)
  const low = Math.max(10, Math.round((prep + ride) / 5) * 5)
  return { from: low, to: low + 15 }
}

export function nativeDistance(meters: unknown, currency: string, language: string): string {
  const value = Number(meters)
  if (!Number.isFinite(value) || value <= 0)
    return ''
  const unit = value < 1000 ? 'meter' : currency === '€' ? 'kilometer' : 'mile'
  const distance = unit === 'meter' ? value : value / (unit === 'kilometer' ? 1000 : 1609.34)
  return new Intl.NumberFormat(language, { style: 'unit', unit, maximumFractionDigits: unit === 'meter' || distance >= 10 ? 0 : 1 }).format(distance)
}

export function nativeDeliveryFee(meters: unknown, currency: string, language: string): string {
  const cents = calculateDistanceDeliveryFee(Number(meters) || 0)
  return nativeMoney(cents, currency, language)
}

export function nativeOpenLabel(business: any, t: (key: string, values?: Record<string, number>) => string): string {
  if (!business)
    return ''
  if (business.openState === 'open') {
    if (typeof business.closesInMinutes === 'number' && business.closesInMinutes < 60)
      return t('discover.closing_in', { minutes: business.closesInMinutes })
    return t('search.open_now')
  }
  if (business.openState === 'closed')
    return t('business.closed')
  return t('business.hours_unknown')
}

export function regionBySlug(slug: string | undefined): NativeRegion {
  return NATIVE_REGIONS.find(entry => entry.slug === slug) ?? NATIVE_REGIONS[0]!
}

interface NativeBuyerSession {
  scope: string
  current: () => Promise<boolean>
  send: NativeApi['send']
}

export interface NativeApi {
  origin: string
  readToken: () => Promise<string>
  saveToken: (token: string, user?: unknown) => Promise<void>
  clearToken: () => Promise<void>
  browseBusinesses: (query: string) => Promise<NativeResponse>
  /** Read something anybody may read, as nobody: no token, and no guest session started for it. */
  readPublic: (path: string) => Promise<NativeResponse>
  send: (path: string, method?: string, body?: unknown) => Promise<NativeResponse>
  /** Capture the current buyer. The bound send validates that identity before sending each request. */
  bindSession: () => Promise<NativeBuyerSession>
  /** Check for a buyer with history without creating a guest session. */
  bindExistingSession: () => Promise<NativeBuyerSession | null>
}

export function createNativeApi(host: NativeApiHost, origin = nativeApiOrigin(host)): NativeApi {
  const sessionKey = `tipami.session:${origin}`
  const visitorKey = 'tipami.visitor'
  let visitorRead: Promise<string> | undefined

  const readToken = async (): Promise<string> => {
    try {
      const stored = await Promise.resolve(host.secureStorage?.get(sessionKey))
      return typeof stored === 'string' ? stored : ''
    }
    catch {
      return ''
    }
  }

  const readStoredVisitor = async (): Promise<string> => {
    const stored = await host.secureStorage?.get(visitorKey)
    return typeof stored === 'string' && /^[a-z\d]{16,64}$/i.test(stored) ? stored.toLowerCase() : ''
  }

  const readVisitor = (): Promise<string> => {
    visitorRead ??= (async () => {
      const stored = await readStoredVisitor()
      if (stored)
        return stored
      const uuid = await host.crypto?.randomUUID()
      if (!uuid || !host.secureStorage?.setIfAbsent)
        throw new Error('Secure guest storage is unavailable.')
      const fresh = uuid.replaceAll('-', '')
      const inserted = await host.secureStorage.setIfAbsent(visitorKey, fresh)
      if (inserted === true)
        return fresh
      const winner = await readStoredVisitor()
      if (!winner)
        throw new Error('The secure guest session could not be read.')
      return winner
    })().catch((cause) => {
      throw Object.assign(new Error('Could not start a secure guest session.', { cause }), { code: 'SECURE_SESSION_UNAVAILABLE' })
    }).finally(() => {
      visitorRead = undefined
    })
    return visitorRead
  }

  const saveToken = async (token: string, user?: unknown): Promise<void> => {
    await Promise.resolve(host.secureStorage?.set?.(sessionKey, token))
    if (await readToken() !== token)
      throw Object.assign(new Error('Could not save your sign-in securely. Try again.'), { code: 'SECURE_SIGN_IN_FAILED' })
    host.snapshots?.set?.(SESSION_SNAPSHOT, { signedIn: Boolean(token), user: user ?? null, at: Date.now() })
  }

  const clearToken = async (): Promise<void> => {
    await Promise.resolve(host.secureStorage?.delete?.(sessionKey))
    await Promise.resolve(host.secureStorage?.delete?.(visitorKey))
    visitorRead = undefined
    host.snapshots?.set?.(SESSION_SNAPSHOT, { signedIn: false, user: null, at: Date.now() })
  }

  const guestCsrfHeaders = async (): Promise<Record<string, string>> => {
    const res = await fetch(`${origin}/api/csrf`, { headers: { Accept: 'application/json' } }).catch(() => null)
    const cookie = res?.headers.get('set-cookie') ?? ''
    const match = /(?:^|,\s*)X-CSRF-Token=([a-f0-9]{32,128})(?:;|$)/i.exec(cookie)
    if (!res?.ok || !match?.[1])
      throw Object.assign(new Error('Could not start a secure session. Try again.'), { code: 'SECURE_SESSION_UNAVAILABLE' })
    return { 'X-CSRF-Token': match[1], 'Cookie': `X-CSRF-Token=${match[1]}` }
  }

  const request = async (path: string, options: RequestInit): Promise<NativeResponse> => {
    const res = await fetch(`${origin}${path}`, options)
    const payload = await res.json().catch(() => null)
    return { ok: res.ok, status: res.status, body: payload }
  }

  const readHeaders = () => ({
    'Accept': 'application/json',
    'Accept-Language': nativeLanguage(host),
  })

  const readPublic = (path: string) => request(path, { headers: readHeaders() })
  const browseBusinesses = (query: string) => readPublic(`/api/businesses?${query}`)

  const sendWithBuyer = async (token: string, visitor: string, path: string, method = 'GET', body?: unknown): Promise<NativeResponse> => {
    const upper = method.toUpperCase()
    const headers: Record<string, string> = readHeaders()
    if (visitor)
      headers['X-Visitor'] = visitor
    if (token)
      headers.Authorization = `Bearer ${token}`
    // A form (a photo) goes as the host builds it, multipart with its own boundary.
    const form = isNativeForm(body)
    if (body !== undefined && !form)
      headers['Content-Type'] = 'application/json'
    if (!token && !['GET', 'HEAD', 'OPTIONS'].includes(upper)) {
      const csrf = await guestCsrfHeaders()
      Object.assign(headers, csrf)
    }

    return await request(path, {
      method: upper,
      headers,
      ...(body === undefined ? {} : { body: form ? body as BodyInit : JSON.stringify(body) }),
    })
  }

  const send: NativeApi['send'] = async (path, method, body) => {
    const [token, visitor] = await Promise.all([readToken(), readVisitor()])
    return await sendWithBuyer(token, visitor, path, method, body)
  }

  function bindBuyer(token: string, visitor: string): NativeBuyerSession {
    // Preserve the checkout storage key for existing identifier-bearing sessions.
    const separator = token.indexOf(':')
    const sessionId = separator > 0 && separator < token.length - 1
      ? token.slice(separator + 1)
      : token && `sha256:${bytesToHex(sha256(utf8ToBytes(token)))}`
    const scope = sessionId ? `session:${sessionId}` : `guest:${visitor}`
    const current = async () => await readToken() === token && (Boolean(token) || await readStoredVisitor() === visitor)
    const boundSend: NativeApi['send'] = async (path, method, body) => {
      if (!await current())
        throw new Error('Your session changed. Open this screen again.')
      return await sendWithBuyer(token, visitor, path, method, body)
    }
    return { scope, current, send: boundSend }
  }

  async function bindSession() {
    const [token, visitor] = await Promise.all([readToken(), readVisitor()])
    return bindBuyer(token, visitor)
  }

  async function bindExistingSession() {
    const [token, visitor] = await Promise.all([readToken(), readStoredVisitor()])
    return token || visitor ? bindBuyer(token, visitor) : null
  }

  return { origin, readToken, saveToken, clearToken, browseBusinesses, readPublic, send, bindSession, bindExistingSession }
}

function isNativeForm(body: unknown): boolean {
  const Form = (globalThis as { FormData?: new () => unknown }).FormData
  return typeof Form === 'function' && body instanceof Form
}

export function onNativeSessionChange(host: NativeApiHost, callback: () => void): () => void {
  return host.snapshots?.onChange?.((name) => {
    if (name === SESSION_SNAPSHOT)
      callback()
  }) ?? (() => {})
}
