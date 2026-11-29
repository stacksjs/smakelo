import { readSessionHandoffCode, stripSessionHandoff } from '@stacksjs/composables/session-handoff'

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
    const saved = localStorage.getItem('smakelo.visitor')

    if (saved)
      return saved

    const token = inMemoryVisitorToken ?? createVisitorToken()

    localStorage.setItem('smakelo.visitor', token)

    return token
  }
  catch {
    // Keep checkout and payment tied to the same guest while this page is open.
    return inMemoryVisitorToken ??= createVisitorToken()
  }
}

/**
 * The bearer for a signed-in account, when there is one.
 *
 * Accounts are optional: everything works from the visitor token alone, and
 * this is only present once somebody has signed in. Kept in localStorage
 * rather than a cookie because the framework's auth endpoints answer with a
 * bearer and expect it back in a header.
 */
export function authToken(): string {
  try {
    return localStorage.getItem('smakelo.auth') ?? ''
  }
  catch {
    return ''
  }
}

export function setAuthToken(token: string): void {
  try {
    localStorage.setItem('smakelo.auth', String(token ?? ''))
  }
  catch {
    // A browser refusing storage cannot stay signed in between pages. It can
    // still use the whole site as a guest, which is the point of guests.
  }
}

export function clearAuthToken(): void {
  try {
    localStorage.removeItem('smakelo.auth')
  }
  catch {}
}

/** POST JSON with every token this request could need. */
export function send(url: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-csrf-token': csrfToken(),
    'x-visitor': visitorToken(),
  }

  const bearer = authToken()

  if (bearer)
    headers.Authorization = `Bearer ${bearer}`

  return fetch(url, {
    method: 'POST',
    headers,
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  })
}

/** The invite credentials stay in the fragment and never travel in a request URL. */
export function courierInvitationChallenge(): string {
  const fragment = globalThis.location?.hash.slice(1) ?? ''
  return new URLSearchParams(fragment).has('courier-invite') ? fragment : ''
}

const socialInviteKey = 'smakelo.social-invite'
const socialInviteLifetime = 10 * 60_000

export function socialSignInUrl(provider: string): string {
  const redirectTo = globalThis.location.pathname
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
export function apiGet(url: string, cache?: RequestCache): Promise<Response> {
  const headers: Record<string, string> = { 'x-visitor': visitorToken() }
  const bearer = authToken()

  if (bearer)
    headers.Authorization = `Bearer ${bearer}`

  return fetch(url, { headers, credentials: 'same-origin', cache })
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
      if (!authToken())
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
