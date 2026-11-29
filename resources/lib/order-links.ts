/**
 * Where an order's pages are, as a path and as a link into the phone app.
 *
 * Pure strings and nothing else, so anything can build one: a page, the
 * server, or the Live Activity on a lock screen, whose "tap to rate" has to
 * open the app at the right order.
 */

/** The app's own URL scheme, as `config/mobile.ts` registers it. */
const APP_SCHEME = 'tipami'

/** The page a buyer rates a delivered order on. */
export function ratePath(code: string): string {
  return `/rate?code=${encodeURIComponent(code)}`
}

/** The same page as a link the phone app opens: `tipami://rate?code=...`. */
export function rateLink(code: string): string {
  return `${APP_SCHEME}://rate?code=${encodeURIComponent(code)}`
}

/** The tracking page with the tip sheet already open, for "add a tip" from anywhere else. */
export function tipPath(code: string): string {
  return `/track?code=${encodeURIComponent(code)}&tip=1`
}
