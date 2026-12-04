import type { SecureStorageApi } from '@stacksjs/mobile'
import { craftRoot, hasNativeMobileHost, whenBridgeReady } from '@stacksjs/mobile'
import { readSessionHandoffCode, stripSessionHandoff } from '@stacksjs/composables/session-handoff'
import { adoptLegacyStorage } from '../lib/storage-keys'

// Before anything reads a key: carry over what a Smakelo-era build stored.
adoptLegacyStorage()

/**
 * Who this browser is, and proof it is the one asking.
 *
 * Both of these were copy-pasted into a dozen views. They are the same two
 * facts every interactive surface needs, and having twelve copies meant a fix
 * to one of them was a fix to one of them.
 */

/**
 * The CSRF token, minted by the head partial before anything can POST.
 *
 * Read from the cookie rather than kept in a variable: the head script may
 * have set it after this module was evaluated, and a stale copy fails a
 * comparison the server is right to make.
 */
export function csrfToken(): string {
  const match = document.cookie.match(/(?:^|;\s*)X-CSRF-Token=([^;]+)/)

  return match ? decodeURIComponent(match[1] as string) : ''
}

/**
 * A token standing in for the account this demo does not have.
 *
 * Minted once and kept, so a person's own reviews, saved places, orders and
 * shares survive a reload. It identifies a browser, not a person, and is
 * forgeable; see `app/Actions/Visitor/identity.ts` for what rests on it.
 */
let inMemoryVisitorToken: string | undefined

function createVisitorToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function visitorToken(): string {
  try {
    const saved = localStorage.getItem('tipami.visitor')

    if (saved)
      return saved

    const token = inMemoryVisitorToken ?? createVisitorToken()

    localStorage.setItem('tipami.visitor', token)

    return token
  }
  catch {
    // Keep checkout and payment tied to the same guest while this page is open.
    return inMemoryVisitorToken ??= createVisitorToken()
  }
}

const browserAuthKey = 'tipami.auth'
let nativeToken = ''
let nativeSession: Promise<void> | undefined

function browserToken(): string {
  try {
    return localStorage.getItem(browserAuthKey) ?? ''
  }
  catch {
    return ''
  }
}

function clearBrowserToken(): void {
  try {
    localStorage.removeItem(browserAuthKey)
  }
  catch {}
}

async function nativeAuthStore() {
  await whenBridgeReady()
  const store = craftRoot()?.secureStorage as SecureStorageApi | undefined
  if (!store)
    throw new Error('Native session storage is unavailable')

  // A staging or preview host in the same shell has its own session.
  return { store, key: `tipami.session:${globalThis.location.origin}` }
}

async function persistNativeToken(store: SecureStorageApi, key: string, token: string): Promise<void> {
  await store.set(key, token)
  if (await store.get(key) !== token)
    throw new Error('Native session could not be saved')
}

async function hydrateNativeSession(): Promise<void> {
  const { store, key } = await nativeAuthStore()
  const stored = await store.get(key)
  if (stored) {
    nativeToken = stored
  }
  else {
    const legacy = browserToken()
    if (legacy) {
      await persistNativeToken(store, key, legacy)
      nativeToken = legacy
    }
  }
  clearBrowserToken()
}

/** Read the bearer already available to this page. */
export function authToken(): string {
  return hasNativeMobileHost() ? nativeToken : browserToken()
}

/** Wait for the secure store before making the first authenticated request. */
export async function loadAuthToken(): Promise<string> {
  if (!hasNativeMobileHost())
    return browserToken()

  nativeSession ??= hydrateNativeSession().catch(() => {
    nativeSession = undefined
  })
  await nativeSession
  return nativeToken
}

export async function setAuthToken(token: string): Promise<void> {
  const bearer = String(token ?? '')
  if (hasNativeMobileHost()) {
    await loadAuthToken()
    const { store, key } = await nativeAuthStore()
    await persistNativeToken(store, key, bearer)
    nativeToken = bearer
    clearBrowserToken()
    return
  }

  try {
    localStorage.setItem(browserAuthKey, bearer)
  }
  catch {
    // A browser that blocks storage can still use guest ordering.
  }
}

export async function clearAuthToken(): Promise<void> {
  if (hasNativeMobileHost()) {
    await loadAuthToken()
    const { store, key } = await nativeAuthStore()
    await store.delete(key)
    nativeToken = ''
    if (await store.get(key))
      throw new Error('Native session could not be removed')
  }
  clearBrowserToken()
}

/** POST JSON with every token this request could need. */
export async function send(url: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-csrf-token': csrfToken(),
    'x-visitor': visitorToken(),
  }

  const bearer = hasNativeMobileHost() ? await loadAuthToken() : browserToken()

  if (bearer)
    headers.Authorization = `Bearer ${bearer}`

  return fetch(url, {
    method: 'POST',
    headers,
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  })
}

/** The tokens every write carries, without saying what kind of body follows. */
async function writeHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'x-csrf-token': csrfToken(),
    'x-visitor': visitorToken(),
  }

  const bearer = hasNativeMobileHost() ? await loadAuthToken() : browserToken()

  if (bearer)
    headers.Authorization = `Bearer ${bearer}`

  return headers
}

/**
 * POST a form, files and all, with the tokens `send` carries.
 *
 * No `Content-Type` here on purpose: a multipart body needs a boundary only
 * the browser knows, and it writes the header itself when it is left alone.
 */
export async function upload(url: string, form: FormData): Promise<Response> {
  return fetch(url, { method: 'POST', headers: await writeHeaders(), credentials: 'same-origin', body: form })
}

/** PATCH JSON, with the same tokens. */
export async function patch(url: string, body?: unknown): Promise<Response> {
  const headers = await writeHeaders()
  headers['Content-Type'] = 'application/json'
  return fetch(url, {
    method: 'PATCH',
    headers,
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  })
}

/** DELETE, with the same tokens. */
export async function discard(url: string): Promise<Response> {
  return fetch(url, { method: 'DELETE', headers: await writeHeaders(), credentials: 'same-origin' })
}

/** The invite credentials stay in the fragment and never travel in a request URL. */
export function courierInvitationChallenge(): string {
  const fragment = globalThis.location?.hash.slice(1) ?? ''
  return new URLSearchParams(fragment).has('courier-invite') ? fragment : ''
}

const socialInviteKey = 'tipami.social-invite'
const socialInviteLifetime = 10 * 60_000

/** Validate a relative post-login destination path, blocking protocol-relative open redirects. */
export function safeNextPath(raw: string | null | undefined): string {
  const value = String(raw || '').trim()
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\') || /[\t\r\n]/.test(value))
    return ''
  return value
}

export function socialSignInUrl(provider: string, nextPath?: string): string {
  const next = safeNextPath(nextPath)
  const accountPath = globalThis.location.pathname
  // Account exchanges the one-use OAuth handoff before opening the destination.
  const redirectTo = next ? accountPath + '?' + new URLSearchParams({ next }) : accountPath
  return `/auth/${encodeURIComponent(provider)}?redirect_to=${encodeURIComponent(redirectTo)}`
}

export function rememberSocialInvitation(challenge: string): void {
  try {
    if (challenge)
      sessionStorage.setItem(socialInviteKey, JSON.stringify({ challenge, expiresAt: Date.now() + socialInviteLifetime }))
    else
      sessionStorage.removeItem(socialInviteKey)
  }
  catch {}
}

export function takeSocialSignInReturn(): { code: string | null } | null {
  const url = new URL(globalThis.location.href)
  const code = readSessionHandoffCode(url.hash)
  if (!new URLSearchParams(url.hash.slice(1)).has('stx_handoff') && !url.searchParams.has('social_error'))
    return null

  url.searchParams.delete('social_error')
  url.hash = stripSessionHandoff(url.hash)
  try {
    const saved = sessionStorage.getItem(socialInviteKey)
    sessionStorage.removeItem(socialInviteKey)
    const invite = saved ? JSON.parse(saved) : null
    if (invite?.expiresAt > Date.now() && typeof invite.challenge === 'string' && !url.hash)
      url.hash = invite.challenge
  }
  catch {}

  globalThis.history.replaceState(globalThis.history.state, '', url.href)
  return { code }
}

/** Cents to something a person reads, in the market's currency. */
export function money(cents: number, currency = 'usd'): string {
  const symbol = currency === 'eur' ? '€' : '$'

  return `${symbol}${(Math.abs(Number(cents) || 0) / 100).toFixed(2)}`
}

/** GET, carrying the same tokens `send` does. */
export async function apiGet(url: string, cache?: RequestCache, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = { 'x-visitor': visitorToken() }
  const bearer = hasNativeMobileHost() ? await loadAuthToken() : browserToken()

  if (bearer)
    headers.Authorization = `Bearer ${bearer}`

  return fetch(url, { headers, credentials: 'same-origin', cache, signal })
}

/**
 * Who is signed in, what they run, and which screens that opens.
 *
 * The operator pages used to take their subject out of the URL - `/manage`
 * wanted `?business=<slug>` - which asked a restaurant owner to know a slug.
 * Now they ask this and resolve themselves.
 *
 * Cached for the life of the page: five surfaces call it on load and the
 * answer cannot change between them.
 */
let pending: Promise<MeState | null> | null = null

export interface MeState {
  user: { id: number, name: string, email: string }
  roles: string[]
  permissions: string[]
  businesses: Array<{ id: number, slug: string, name: string, type: string, city: string, offersDineIn: boolean, role: string }>
  courier: { id: number, name: string } | null
  surfaces: Array<{ key: string, href: string, businessSlug?: string }>
}

export function me(): Promise<MeState | null> {
  if (!pending) {
    pending = (async () => {
      const token = hasNativeMobileHost() ? await loadAuthToken() : browserToken()
      if (!token)
        return null

      try {
        const response = await apiGet('/api/me')

        if (!response.ok)
          return null

        return (await response.json()).data as MeState
      }
      catch {
        return null
      }
    })()
  }

  return pending
}

/** Announced on `window` whenever the signed-in account may have changed. */
export const ACCOUNT_CHANGED = 'tipami:account-changed'
export const WALLET_CHANGED = 'tipami:wallet-changed'

/**
 * Forget the cached account, after signing in or out.
 *
 * And say so. The header shows the signed-in person's name and stays on
 * screen while the router swaps the page beneath it, so it asked who was
 * signed in exactly once: after signing in it went on offering "Sign in", and
 * after signing out it went on greeting somebody who had left, until the next
 * full page load. Anything that shows who is signed in listens for this.
 */
export function forgetMe(): void {
  pending = null
  globalThis.dispatchEvent?.(new Event(ACCOUNT_CHANGED))
}

/** Whether a permission is among the ones this account holds. */
export function may(state: MeState | null, permission: string): boolean {
  return Boolean(state?.permissions.includes(permission))
}
