import type { NativeCraft } from '@stacksjs/stx/native'
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveMacosDesktop, validateMacosDesktop } from '@stacksjs/desktop-build'
import { compileScreenSource } from '@stacksjs/stx/native'
import desktop from '../../config/desktop'
import mobile from '../../config/mobile'
import {
  bindMacosDesktopRouter,
  DESKTOP_ROUTES,
  isMacosDesktop,
  normalizeTipamiPath,
  openDesktopRoute,
  resolveNativeRoute,
  setupMacosDesktopChrome,
  updateDesktopDockBadge,
} from '../../resources/functions/native-desktop'

const ROOT = process.cwd()

describe('Tipami macOS desktop optimization and full cross-app parity', () => {
  test('config/desktop.ts is valid, enables MapKit, Dock menu, traffic lights, and shares all 20 screens with mobile', () => {
    const resolved = resolveMacosDesktop(desktop.macos, desktop.macos.version)
    expect(validateMacosDesktop(resolved)).toEqual([])
    expect(desktop.macos.maps).toBe(true)
    expect(desktop.macos.window?.titlebarStyle).toBe('transparent')
    expect(desktop.macos.window?.trafficLights).toEqual([18, 18])
    expect(desktop.macos.shareStorage).toEqual({ auth_token: 'auth.token' })
    expect(desktop.macos.dockMenu?.length).toBeGreaterThanOrEqual(8)
    expect(desktop.macos.nativeScreens).toEqual(Object.values(mobile.ios.nativeScreens!))
    expect(desktop.macos.nativeScreens).toContain('HomeKitchens')
    expect(desktop.macos.nativeScreens).toContain('Admin')
    expect(Object.keys(DESKTOP_ROUTES).length).toBe(Object.keys(mobile.ios.nativeScreens!).length)

    for (const screen of Object.values(mobile.ios.nativeScreens!)) {
      const file = join(ROOT, 'resources/native', `${screen}.stx`)
      expect(existsSync(file)).toBe(true)
      const source = readFileSync(file, 'utf8')
      expect(source).toContain('<NativeDesktopChrome')
      expect(source.includes('ui.desktopWrap') || source.includes('ui.desktopNarrow')).toBe(true)
    }
  })

  test('resolveNativeRoute parses static, dynamic, query, and tipami:// deep links', () => {
    expect(normalizeTipamiPath('tipami://places/nonna-pia?group=ABC')).toBe('/places/nonna-pia?group=ABC')
    expect(normalizeTipamiPath('https://tipami.org/discover?rescue=1')).toBe('/discover?rescue=1')

    expect(resolveNativeRoute('/')).toEqual({ screen: 'Home', params: {}, path: '/' })
    expect(resolveNativeRoute('/discover?rescue=1&q=ramen')).toEqual({
      screen: 'Discover',
      params: { rescue: '1', q: 'ramen' },
      path: '/discover?rescue=1&q=ramen',
    })
    expect(resolveNativeRoute('/places/nonna-pia?table=t4')).toEqual({
      screen: 'Place',
      params: { slug: 'nonna-pia', table: 't4' },
      path: '/places/nonna-pia?table=t4',
    })
    expect(resolveNativeRoute('/operator/nonna-pia')).toEqual({
      screen: 'Operator',
      params: { slug: 'nonna-pia' },
      path: '/operator/nonna-pia',
    })
    expect(resolveNativeRoute('/home-kitchens')).toEqual({ screen: 'HomeKitchens', params: {}, path: '/home-kitchens' })
    expect(resolveNativeRoute('/admin')).toEqual({ screen: 'Admin', params: {}, path: '/admin' })
    expect(resolveNativeRoute('tipami://people/chris')).toEqual({
      screen: 'Person',
      params: { handle: 'chris' },
      path: '/people/chris',
    })
  })

  test('bindMacosDesktopRouter dispatches URL routes into native in-window craft.navigation.push on macOS and leaves iOS untouched', () => {
    const pushed: Array<{ screen: string, params?: Record<string, unknown> }> = []
    const iosOpened: string[] = []

    const macHost = {
      platform: 'macos',
      capabilities: { desktop: true, navigation: true, browser: true, share: true },
      navigation: {
        push: (screen: string, params?: Record<string, unknown>) => {
          pushed.push({ screen, params })
          return screen
        },
        open: (p: string) => p,
      },
    } as unknown as NativeCraft

    expect(isMacosDesktop(macHost)).toBe(true)
    bindMacosDesktopRouter(macHost)

    macHost.navigation.open('/places/nonna-pia?group=XYZ')
    openDesktopRoute(macHost, 'tipami://operator/nonna-pia')
    expect(pushed).toEqual([
      { screen: 'Place', params: { slug: 'nonna-pia', group: 'XYZ' } },
      { screen: 'Operator', params: { slug: 'nonna-pia' } },
    ])

    const iosHost = {
      platform: 'ios',
      navigation: {
        open: (p: string) => { iosOpened.push(p); return p },
        push: () => { throw new Error('iOS should keep native open()') },
      },
    } as unknown as NativeCraft
    expect(isMacosDesktop(iosHost)).toBe(false)
    bindMacosDesktopRouter(iosHost)
    iosHost.navigation.open('/discover')
    expect(iosOpened).toEqual(['/discover'])
  })

  test('setupMacosDesktopChrome installs Go menus, routes shortcuts/deep links in-window, and updates Dock badge', async () => {
    const menus: unknown[] = []
    const pushed: Array<{ screen: string, params?: Record<string, unknown> }> = []
    const badges: number[] = []
    let onCommandCb: ((id: string) => void) | null = null
    let onOpenUrlCb: ((urls: string[]) => void) | null = null
    let refreshed = 0

    const host = {
      platform: 'macos',
      capabilities: { desktop: true, navigation: true },
      navigation: {
        push: (screen: string, params?: Record<string, unknown>) => { pushed.push({ screen, params }); return screen },
        open: (path: string) => path,
      },
      desktop: {
        setMenus: async (m: unknown[]) => { menus.push(...m); return true },
        onCommand: (cb: (id: string) => void) => { onCommandCb = cb; return () => {} },
        onOpenURL: (cb: (urls: string[]) => void) => { onOpenUrlCb = cb; return () => {} },
        takeOpenedURLs: async () => [],
        focus: async () => {},
        setBadge: async (count: number) => { badges.push(count); return true },
      },
    } as unknown as NativeCraft

    const stop = setupMacosDesktopChrome(host, { onRefresh: () => { refreshed++ } })
    expect(menus.length).toBe(1)
    onCommandCb?.('nav:/home-kitchens')
    onCommandCb?.('nav:/admin')
    onCommandCb?.('settings')
    onCommandCb?.('refresh')
    onOpenUrlCb?.(['tipami://operator/nonna-pia'])
    updateDesktopDockBadge(host, 2)
    stop()

    expect(pushed).toEqual([
      { screen: 'HomeKitchens', params: {} },
      { screen: 'Admin', params: {} },
      { screen: 'Account', params: {} },
      { screen: 'Operator', params: { slug: 'nonna-pia' } },
    ])
    expect(refreshed).toBe(1)
    expect(badges).toEqual([2])
  })

  test('NativeDesktopChrome compiles cleanly into Craft native IR with search and all nav destinations', async () => {
    const compiled = await compileScreenSource(
      `<View><NativeDesktopChrome active="home" :showBack="true" /></View>`,
      join(ROOT, 'resources/native/_DesktopChromeCheck.stx'),
      { root: ROOT, componentsDir: join(ROOT, 'resources/components') },
    )
    const unexpected = compiled.diagnostics.filter(d => d.kind !== 'dropped-subtree')
    expect(unexpected).toEqual([])
    const serialized = JSON.stringify(compiled.document)
    expect(serialized).toContain('desktop-chrome-search')
    expect(serialized).toContain('desktop-chrome-back')
    expect(serialized).toContain('desktop-chrome-brand')
    expect(serialized).toContain('desktop-chrome-refresh')
  })

  test('every Tipami feature can be followed and managed across all native screens', () => {
    const operator = readFileSync(join(ROOT, 'resources/native/Operator.stx'), 'utf8')
    expect(operator).toContain('native-operator-tab-insights')
    expect(operator).toContain('native-operator-tab-growth')
    expect(operator).toContain('native-operator-story')
    expect(operator).toContain('native-operator-rescue')
    expect(operator).toContain('native-operator-loyalty')
    expect(operator).toContain('native-operator-referrals')
    expect(operator).toContain('/surplus/reservations/redeem')

    const place = readFileSync(join(ROOT, 'resources/native/Place.stx'), 'utf8')
    expect(place).toContain('native-menu-diet-filters')
    expect(place).toContain('native-group-qr')

    const orders = readFileSync(join(ROOT, 'resources/native/Orders.stx'), 'utf8')
    expect(orders).toContain('native-orders-filters')
    expect(orders).toContain('native-orders-search')
    expect(orders).toContain('updateDesktopDockBadge')

    const saved = readFileSync(join(ROOT, 'resources/native/Saved.stx'), 'utf8')
    expect(saved).toContain('native-saved-filters')
    expect(saved).toContain('native-saved-search')

    const account = readFileSync(join(ROOT, 'resources/native/Account.stx'), 'utf8')
    expect(account).toContain('native-account-home-kitchens')
    expect(account).toContain('native-account-admin')
  })
})
