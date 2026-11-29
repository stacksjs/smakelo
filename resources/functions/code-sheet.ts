import { apiGet, authToken, me } from './session'

/**
 * The printable table-code sheet, behind an account.
 *
 * The codes used to be rendered into the page on the server, which put every
 * restaurant's table codes behind a guessable URL and no account at all - and
 * a table code is what opens a tab at that table. They now come from
 * `/api/manage/{slug}/codes`, which checks the permission and the team.
 *
 */

export interface SheetSignals {
  /** The codes displayed on the print sheet. */
  sheet: { set: (value: unknown[]) => void }
  loading: { set: (value: boolean) => void }
  signedIn: { set: (value: boolean) => void }
  denied: { set: (value: boolean) => void }
  slug: { set: (value: string) => void }
}

export function codeSheet(codeSlug: string, signals: SheetSignals): { load: () => Promise<void> } {
  async function load(): Promise<void> {
    const account = await me()

    signals.signedIn.set(Boolean(account))

    if (!authToken()) {
      signals.loading.set(false)
      return
    }

    signals.slug.set(codeSlug)

    const response = await apiGet(`/api/manage/${encodeURIComponent(codeSlug)}/codes`)

    // 401 and 403 are not "no such sheet": they are "not yours", and saying so
    // is the difference between a fixable problem and a dead end.
    signals.denied.set(response.status === 401 || response.status === 403)
    signals.sheet.set(response.ok ? (await response.json()).data : [])
    signals.loading.set(false)
  }

  return { load }
}
