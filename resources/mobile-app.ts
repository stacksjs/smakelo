import type { NativeCraft } from '@stacksjs/stx/native'

/**
 * Tipami's persistent native app entrypoint, run once by Craft across all tabs.
 * Routes `tipami://` deep links and Live Activity taps to the matching native screen.
 */
export default function app(host: NativeCraft): () => void {
  const cleanups: Array<() => void> = []

  function resolveDeepLink(raw: string): string | null {
    const value = String(raw || '').trim()
    if (!value)
      return null

    if (value.startsWith('/'))
      return value

    try {
      const parsed = new URL(value)
      if (parsed.protocol === 'tipami:') {
        const path = `/${parsed.host}${parsed.pathname}`.replace(/\/+/g, '/').replace(/\/$/, '') || '/'
        return `${path}${parsed.search}`
      }
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:')
        return `${parsed.pathname}${parsed.search}`
    }
    catch {
      return null
    }

    return null
  }

  const deepLinks = (host as any).deepLinks
  if (deepLinks && typeof deepLinks.onUrl === 'function') {
    const stop = deepLinks.onUrl((url: string) => {
      const path = resolveDeepLink(url)
      if (path && path !== '/payment-return')
        void host.navigation.open(path)
    })
    if (typeof stop === 'function')
      cleanups.push(stop)
  }

  return () => {
    for (const stop of cleanups) {
      try { stop() }
      catch {}
    }
  }
}
