import type { NativeCraft } from '@stacksjs/stx/native'
import { createNativeApi } from './functions/native-api'
import { runNativeCourierLocation } from './functions/native-courier-location'

/**
 * Tipami's persistent native app entrypoint, run once by Craft across all tabs.
 * Routes `tipami://` deep links and Live Activity taps to the matching native screen.
 */
export default function app(host: NativeCraft): () => void {
  let active = true

  function resolveDeepLink(raw: string): string | null {
    const value = String(raw || '').trim()
    if (!value)
      return null

    if (value.startsWith('/') && !value.startsWith('//'))
      return value

    try {
      const parsed = new URL(value)
      if (parsed.protocol === 'tipami:') {
        const path = `/${parsed.host}${parsed.pathname}`.replace(/\/+/g, '/').replace(/\/$/, '') || '/'
        return `${path}${parsed.search}`
      }
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin === new URL(host.app.url).origin)
        return `${parsed.pathname}${parsed.search}`
    }
    catch {
      return null
    }

    return null
  }

  function openLink(link: unknown) {
    const url = typeof link === 'string' ? link
      : link && typeof link === 'object' && 'url' in link && typeof link.url === 'string' ? link.url : ''
    const path = resolveDeepLink(url)
    if (active && path && path !== '/payment-return')
      host.navigation.open(path)
  }

  const stop = host.deepLinks.onLink(openLink)
  const stopLocation = runNativeCourierLocation(host, createNativeApi(host))
  void host.deepLinks.getInitialURL().then(openLink).catch(() => {})
  return () => {
    active = false
    stop()
    stopLocation()
  }
}
