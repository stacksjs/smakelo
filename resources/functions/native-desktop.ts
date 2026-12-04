import type { NativeCraft } from '@stacksjs/stx/native'

/**
 * Tipami macOS Desktop runtime adapter.
 *
 * Connects shared `resources/native/*.stx` screens to Craft's AppKit host:
 * - Resolves Tipami URL routes (`/places/:slug`, `/discover?q=...`, `tipami://...`)
 *   into Craft's native in-window navigation stack (`craft.navigation.push`)
 * - Registers native macOS menus, keyboard shortcuts, Dock menu commands, and Dock badge
 */

export const DESKTOP_ROUTES: Record<string, string> = {
  '/': 'Home',
  '/discover': 'Discover',
  '/search': 'Search',
  '/carts': 'Carts',
  '/community': 'Community',
  '/places/:slug': 'Place',
  '/people/:handle': 'Person',
  '/lists/:slug': 'List',
  '/checkout/:slug': 'Checkout',
  '/t/:token': 'Table',
  '/saved': 'Saved',
  '/orders': 'Orders',
  '/shares': 'Shares',
  '/home-kitchens': 'HomeKitchens',
  '/track': 'Track',
  '/rate': 'Rate',
  '/account': 'Account',
  '/courier': 'Courier',
  '/operator/:slug': 'Operator',
  '/admin': 'Admin',
}

export interface ResolvedDesktopRoute {
  screen: string
  params: Record<string, string>
  path: string
}

export function isMacosDesktop(craft: Pick<NativeCraft, 'platform'> | undefined | null): boolean {
  return craft?.platform === 'macos'
}

/** Normalize a `tipami://...` or `https://tipami.org/...` URL to an in-app route path. */
export function normalizeTipamiPath(raw: string): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed)
    return '/'
  if (trimmed.startsWith('/'))
    return trimmed
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'tipami:') {
      const host = parsed.hostname ? `/${parsed.hostname}` : ''
      const rest = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''
      return `${host}${rest}${parsed.search}` || '/'
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.pathname || '/'}${parsed.search}`
    }
  }
  catch {
    // Fall through to bare screen name check
  }
  return trimmed
}

/** Resolve any Tipami app path or deep link to a native screen name and params. */
export function resolveNativeRoute(rawPath: string): ResolvedDesktopRoute | null {
  const normalized = normalizeTipamiPath(rawPath)
  const [rawPathname = '/', rawSearch = ''] = normalized.split('?', 2)
  const pathname = rawPathname.length > 1 && rawPathname.endsWith('/') ? rawPathname.slice(0, -1) : (rawPathname || '/')
  const params: Record<string, string> = {}
  if (rawSearch) {
    const searchParams = new URLSearchParams(rawSearch)
    searchParams.forEach((value, key) => {
      params[key] = value
    })
  }

  if (DESKTOP_ROUTES[pathname]) {
    return { screen: DESKTOP_ROUTES[pathname], params, path: normalized }
  }

  const segments = pathname.split('/').filter(Boolean)
  const patterns = Object.entries(DESKTOP_ROUTES).sort((a, b) => b[0].length - a[0].length)
  for (const [pattern, screen] of patterns) {
    const patSegments = pattern.split('/').filter(Boolean)
    if (patSegments.length !== segments.length)
      continue
    let matched = true
    const extracted: Record<string, string> = { ...params }
    for (let i = 0; i < patSegments.length; i++) {
      const pat = patSegments[i]
      const seg = segments[i]
      if (!pat || !seg) {
        matched = false
        break
      }
      if (pat.startsWith(':')) {
        try {
          extracted[pat.slice(1)] = decodeURIComponent(seg)
        }
        catch {
          extracted[pat.slice(1)] = seg
        }
      }
      else if (pat !== seg) {
        matched = false
        break
      }
    }
    if (matched)
      return { screen, params: extracted, path: normalized }
  }

  const knownScreens = new Set(Object.values(DESKTOP_ROUTES))
  if (knownScreens.has(normalized))
    return { screen: normalized, params, path: normalized }

  return null
}

const boundHosts = new WeakSet<object>()

/**
 * Resolves Tipami URL routes (`/places/:slug`, `/discover?rescue=1`, `tipami://...`)
 * and dispatches them into Craft's native AppKit in-window navigation stack.
 */
export function openDesktopRoute(craft: NativeCraft | undefined | null, rawPath: string): string {
  const normalized = normalizeTipamiPath(rawPath)
  if (!craft?.navigation)
    return normalized
  const resolved = resolveNativeRoute(normalized)
  if (resolved && typeof craft.navigation.push === 'function') {
    craft.navigation.push(resolved.screen, resolved.params)
    return resolved.path
  }
  if (typeof craft.navigation.open === 'function')
    craft.navigation.open(normalized)
  return normalized
}

/**
 * Connects `craft.navigation.open(path)` on macOS to Tipami's route table so every shared
 * screen (`Place`, `Discover`, `Shares`, `Courier`, ...) pushes onto AppKit's native
 * in-window navigation stack with extracted route params and query parameters.
 */
export function bindMacosDesktopRouter(craft: NativeCraft | undefined | null): void {
  if (!craft || !isMacosDesktop(craft) || !craft.navigation || boundHosts.has(craft as unknown as object))
    return
  boundHosts.add(craft as unknown as object)

  const origOpen = typeof craft.navigation.open === 'function'
    ? craft.navigation.open.bind(craft.navigation)
    : undefined

  craft.navigation.open = (path: string) => {
    const resolved = resolveNativeRoute(path)
    if (resolved && typeof craft.navigation.push === 'function') {
      craft.navigation.push(resolved.screen, resolved.params)
      return resolved.path
    }
    return origOpen ? origOpen(path) : path
  }
}

/**
 * Registers Tipami's native macOS menu bar, keyboard shortcuts, Dock commands, and URL scheme routing.
 * Returns a cleanup function suitable for `onMount` or `mobile-app.ts`.
 */
export function setupMacosDesktopChrome(
  craft: NativeCraft | undefined | null,
  options: { onRefresh?: () => void, onFocusSearch?: () => void } = {},
): () => void {
  if (!craft || !isMacosDesktop(craft) || !craft.desktop)
    return () => {}

  bindMacosDesktopRouter(craft)

  const desktop = craft.desktop
  void desktop.setMenus([
    {
      label: 'Go',
      items: [
        { id: 'nav:/', label: 'Home', shortcut: 'cmd+1', icon: 'house.fill' },
        { id: 'nav:/discover', label: 'Discover Nearby', shortcut: 'cmd+2', icon: 'magnifyingglass' },
        { id: 'nav:/discover?rescue=1', label: 'Rescue Bags', shortcut: 'cmd+shift+r', icon: 'bag.badge.plus' },
        { id: 'nav:/community', label: 'Community', shortcut: 'cmd+3', icon: 'person.2.fill' },
        { id: 'nav:/saved', label: 'Saved Places', shortcut: 'cmd+4', icon: 'heart.fill' },
        { id: 'nav:/orders', label: 'Orders', shortcut: 'cmd+5', icon: 'bag.fill' },
        { id: 'nav:/account', label: 'Account & Dietary Profile', shortcut: 'cmd+6', icon: 'person.crop.circle.fill' },
        { separator: true },
        { id: 'nav:/shares', label: 'Farms & Shares', shortcut: 'cmd+7', icon: 'leaf.fill' },
        { id: 'nav:/home-kitchens', label: 'Home Kitchens', shortcut: 'cmd+8', icon: 'flame.fill' },
        { id: 'nav:/courier', label: 'Courier Console', shortcut: 'cmd+shift+c', icon: 'bicycle' },
        { id: 'nav:/admin', label: 'Marketplace Admin', shortcut: 'cmd+shift+a', icon: 'slider.horizontal.3' },
        { separator: true },
        { id: 'focus-search', label: 'Search Tipami', shortcut: 'cmd+k', icon: 'magnifyingglass' },
        { id: 'refresh', label: 'Reload', shortcut: 'cmd+r', icon: 'arrow.clockwise' },
      ],
    },
  ]).catch(() => {})

  const openPath = (path: string) => {
    openDesktopRoute(craft, path)
  }

  const stopCommand = desktop.onCommand((id: string) => {
    if (id.startsWith('nav:')) {
      openPath(id.slice(4))
      return
    }
    if (id === 'settings') {
      openPath('/account')
      return
    }
    if (id === 'focus-search') {
      if (options.onFocusSearch)
        options.onFocusSearch()
      else
        void desktop.focus('desktop-chrome-search').catch(() => openPath('/discover'))
      return
    }
    if (id === 'refresh') {
      options.onRefresh?.()
    }
  })

  const handleUrls = (urls: string[]) => {
    for (const raw of urls) {
      const normalized = normalizeTipamiPath(raw)
      if (normalized && resolveNativeRoute(normalized)) {
        openPath(normalized)
        break
      }
    }
  }

  const stopOpenUrl = desktop.onOpenURL(handleUrls)
  void desktop.takeOpenedURLs().then(handleUrls).catch(() => {})

  return () => {
    stopCommand()
    stopOpenUrl()
  }
}

export function updateDesktopDockBadge(craft: NativeCraft | undefined | null, count: number): void {
  if (!craft || !isMacosDesktop(craft) || !craft.desktop?.setBadge)
    return
  void craft.desktop.setBadge(Math.max(0, Math.floor(count))).catch(() => {})
}
