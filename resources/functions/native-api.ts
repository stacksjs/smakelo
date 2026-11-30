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
}

export const NATIVE_REGIONS: NativeRegion[] = [
  { slug: 'los-angeles', name: 'Los Angeles', latitude: 34.0195, longitude: -118.4912, radiusMeters: 120_000, currency: '$' },
  { slug: 'wuppertal', name: 'Wuppertal', latitude: 51.2562, longitude: 7.1508, radiusMeters: 35_000, currency: '€' },
  { slug: 'gescher', name: 'Gescher', latitude: 51.9557, longitude: 7.0074, radiusMeters: 25_000, currency: '€' },
]

export const NATIVE_CATEGORIES = [
  { type: '', label: 'All' },
  { type: 'restaurant', label: 'Restaurants' },
  { type: 'cafe', label: 'Coffee' },
  { type: 'bakery', label: 'Bakeries' },
  { type: 'farm', label: 'Farms' },
  { type: 'home_kitchen', label: 'Home kitchens' },
  { type: 'grocery', label: 'Grocers' },
  { type: 'bar', label: 'Bars' },
] as const

export interface NativeResponse {
  ok: boolean
  status: number
  body: any
}

export interface NativeApiHost {
  secureStorage?: {
    get: (key: string) => unknown
    set?: (key: string, value: string) => unknown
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

export function nativeMoney(cents: number, currency = '$'): string {
  const amount = (Number(cents || 0) / 100).toFixed(2)
  return `${currency}${amount}`
}

export function nativePriceTier(tier: unknown, currency = '$'): string {
  const count = Math.max(1, Math.min(4, Number(tier) || 2))
  return currency.repeat(count)
}

export function nativeEta(business: any): string {
  if (!business?.isPartner || business?.ordersPaused || !business?.offersDelivery)
    return ''
  const prep = Number(business.prepTimeMinutes)
  if (!Number.isFinite(prep) || prep <= 0)
    return ''
  const dist = Number(business.distanceMeters ?? 0)
  const ride = Math.round((Math.max(0, dist) / 22_000) * 60)
  const low = Math.max(10, Math.round((prep + ride) / 5) * 5)
  return `${low}-${low + 15} min`
}

export function nativeDistance(meters: unknown): string {
  const value = Number(meters)
  if (!Number.isFinite(value) || value <= 0)
    return ''
  if (value < 1000)
    return `${Math.round(value)} m`
  const miles = value / 1609.34
  return `${miles < 10 ? miles.toFixed(1) : Math.round(miles)} mi`
}

export function nativeDeliveryFee(meters: unknown, currency = '$'): string {
  const value = Math.max(0, Number(meters) || 0)
  const km = value / 1000
  const cents = Math.round(299 + Math.min(km, 15) * 65)
  return `${currency}${(cents / 100).toFixed(2)}`
}

export function nativeOpenLabel(business: any): string {
  if (!business)
    return ''
  if (business.openState === 'open') {
    if (typeof business.closesInMinutes === 'number' && business.closesInMinutes < 60)
      return `Closes in ${business.closesInMinutes} min`
    return 'Open now'
  }
  if (business.openState === 'closed')
    return 'Closed'
  return 'Hours unavailable'
}

export function regionBySlug(slug: string | undefined): NativeRegion {
  return NATIVE_REGIONS.find(entry => entry.slug === slug) ?? NATIVE_REGIONS[0]!
}

function randomVisitorToken(): string {
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function')
    crypto.getRandomValues(bytes)
  else
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

export interface NativeApi {
  origin: string
  readToken: () => Promise<string>
  saveToken: (token: string, user?: unknown) => Promise<void>
  clearToken: () => Promise<void>
  send: (path: string, method?: string, body?: unknown) => Promise<NativeResponse>
}

export function createNativeApi(host: NativeApiHost, origin = nativeApiOrigin(host)): NativeApi {
  const sessionKey = `tipami.session:${origin}`
  const visitorKey = 'tipami.visitor'
  let cachedVisitor = ''

  const readToken = async (): Promise<string> => {
    try {
      const stored = await Promise.resolve(host.secureStorage?.get(sessionKey))
      return typeof stored === 'string' ? stored : ''
    }
    catch {
      return ''
    }
  }

  const readVisitor = async (): Promise<string> => {
    if (cachedVisitor)
      return cachedVisitor
    try {
      const stored = await Promise.resolve(host.secureStorage?.get(visitorKey))
      if (typeof stored === 'string' && stored.length >= 16) {
        cachedVisitor = stored
        return stored
      }
      const fresh = randomVisitorToken()
      cachedVisitor = fresh
      await Promise.resolve(host.secureStorage?.set?.(visitorKey, fresh))
      return fresh
    }
    catch {
      cachedVisitor = cachedVisitor || randomVisitorToken()
      return cachedVisitor
    }
  }

  const saveToken = async (token: string, user?: unknown): Promise<void> => {
    await Promise.resolve(host.secureStorage?.set?.(sessionKey, token))
    host.snapshots?.set?.(SESSION_SNAPSHOT, { signedIn: Boolean(token), user: user ?? null, at: Date.now() })
  }

  const clearToken = async (): Promise<void> => {
    await Promise.resolve(host.secureStorage?.delete?.(sessionKey))
    host.snapshots?.set?.(SESSION_SNAPSHOT, { signedIn: false, user: null, at: Date.now() })
  }

  const guestCsrfHeaders = async (): Promise<Record<string, string>> => {
    const res = await fetch(`${origin}/api/csrf`, { headers: { Accept: 'application/json' } }).catch(() => null)
    const cookie = res?.headers.get('set-cookie') ?? ''
    const match = /(?:^|,\s*)X-CSRF-Token=([a-f0-9]{32,128})(?:;|$)/i.exec(cookie)
    if (!match?.[1])
      return {}
    return { 'X-CSRF-Token': match[1], 'Cookie': `X-CSRF-Token=${match[1]}` }
  }

  const send = async (path: string, method = 'GET', body?: unknown): Promise<NativeResponse> => {
    const [token, visitor] = await Promise.all([readToken(), readVisitor()])
    const upper = method.toUpperCase()
    const headers: Record<string, string> = {
      'Accept': 'application/json',
      'X-Visitor': visitor,
    }
    if (token)
      headers.Authorization = `Bearer ${token}`
    if (body !== undefined)
      headers['Content-Type'] = 'application/json'
    if (!token && !['GET', 'HEAD', 'OPTIONS'].includes(upper)) {
      const csrf = await guestCsrfHeaders()
      Object.assign(headers, csrf)
    }

    const res = await fetch(`${origin}${path}`, {
      method: upper,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const payload = await res.json().catch(() => null)
    return { ok: res.ok, status: res.status, body: payload }
  }

  return { origin, readToken, saveToken, clearToken, send }
}

export function onNativeSessionChange(host: NativeApiHost, callback: () => void): () => void {
  return host.snapshots?.onChange?.((name) => {
    if (name === SESSION_SNAPSHOT)
      callback()
  }) ?? (() => {})
}
