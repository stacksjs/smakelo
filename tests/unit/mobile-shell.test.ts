import type { NativeCraft } from '@stacksjs/stx/native'
import type { NativeNode } from '@stacksjs/stx/native/testing'
import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { loadMacosDesktop, validateMacosDesktop } from '@stacksjs/desktop-build'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen, status } from '@stacksjs/stx/native/testing'
import desktop from '../../config/desktop'
import mobile from '../../config/mobile'
import site from '../../config/site'
import { SESSION_SNAPSHOT, createNativeApi } from '../../resources/functions/native-api'
import { nativeCheckout } from '../../resources/lib/native-checkout'
import launchTipami from '../../resources/mobile-app'
import { mobileAppIcon, mobileFallbackPage, renderMobileAppIcon, renderMobileFallback, touchIcon } from '../../scripts/build-mobile-assets'

test('both Craft shells render native STX screens with shared tabs and offline assets', () => {
  for (const shell of [mobile.ios, mobile.android]) {
    expect(shell.renderer).toBe('native')
    expect(shell.appName).toBe(site.name)
    expect(shell.capabilities.deepLinks).toBe(true)
    expect(shell.urlSchemes).toContain('tipami')
    expect(shell.nativeScreensDir).toBe('resources/native')
    expect(shell.nativeApp).toBe('resources/mobile-app.ts')
    expect(shell.tabs?.map(tab => tab.id)).toEqual(['/', '/discover', '/saved', '/orders', '/account'])
    expect(shell.nativeScreens).toMatchObject({
      '/': 'Home',
      '/discover': 'Discover',
      '/places/:slug': 'Place',
      '/checkout/:slug': 'Checkout',
      '/t/:token': 'Table',
      '/saved': 'Saved',
      '/orders': 'Orders',
      '/track': 'Track',
      '/account': 'Account',
      '/courier': 'Courier',
    })
  }

  expect(mobile.android.appIcon).toBe(mobile.ios.appIcon)
  expect(mobile.ios.bundleId).toBe('org.tipami.app')
  expect(mobile.android.packageName).toBe(mobile.ios.bundleId)
  expect(mobile.android.version).toBe(mobile.ios.version)
  expect(String(mobile.android.versionCode)).toBe(mobile.ios.buildNumber)
})

test('the app entrypoint leaves registered deep links with the native shell', async () => {
  const calls: string[] = []
  const host = {
    app: { url: 'https://tipami.org/' },
    navigation: { open(path: string) { calls.push(path); return path } },
    deepLinks: {
      async getInitialURL() {
        calls.push('read launch link')
        return 'tipami://places/a-shop'
      },
      onLink() {
        calls.push('listen for links')
        return () => {}
      },
    },
  } as unknown as NativeCraft
  const stop = launchTipami(host)
  await Promise.resolve()
  stop()
  expect(calls).toEqual([])
})

test('all Tipami native STX screens compile into valid Craft bundles', async () => {
  const screensDir = join(process.cwd(), mobile.ios.nativeScreensDir!)
  const screens: Record<string, string> = {}
  for (const screen of Object.values(mobile.ios.nativeScreens!)) {
    const filePath = join(screensDir, `${screen}.stx`)
    expect(existsSync(filePath)).toBe(true)
    screens[screen] = filePath
  }

  const compiled = await compileNativeBundle({
    screens,
    initialScreen: 'Home',
    app: join(process.cwd(), mobile.ios.nativeApp!),
    root: process.cwd(),
    minify: true,
  })
  expect(compiled.code.length).toBeGreaterThan(500)
  expect(compiled.diagnostics.filter(d => !d.message.startsWith('dropped-subtree:'))).toEqual([])
}, 75_000)

describe('prepared native tabs', () => {
  test('Discover puts the cart above Android tabs and beside iOS tabs', async () => {
    const compiled = await compileNativeBundle({
      screens: { Discover: join(process.cwd(), 'resources/native/Discover.stx') },
      initialScreen: 'Discover',
      root: process.cwd(),
    })
    for (const [platform, layout] of [['android', 'horizontal'], ['ios', 'beside']] as const) {
      const screen = mountNativeScreen(compiled.code, 'Discover', { platform, api: () => ({ data: [] }) })
      try {
        await screen.waitFor(() => screen.bars.some(options => options.tabAccessory?.path === '/carts'), 'Discover shows its cart action')
        expect(screen.bars.find(options => options.tabAccessory)?.tabAccessory).toMatchObject({
          path: '/carts',
          layout,
          accessibilityLabel: 'Carts',
        })
      }
      finally {
        screen.unmount()
      }
    }
  }, 30_000)

  test('Home mounts the Liquid Glass FloatingSearchBar on iOS and Android', async () => {
    const compiled = await compileNativeBundle({
      screens: { Home: join(process.cwd(), 'resources/native/Home.stx') },
      initialScreen: 'Home',
      root: process.cwd(),
    })
    for (const platform of ['android', 'ios'] as const) {
      const screen = mountNativeScreen(compiled.code, 'Home', { platform, api: () => ({ data: [] }) })
      try {
        await screen.waitFor(() => screen.bars.some(options => options.tabAccessory?.layout === 'searchBar'), 'Home mounts FloatingSearchBar')
        expect(screen.bars.find(options => options.tabAccessory?.layout === 'searchBar')?.tabAccessory).toMatchObject({
          layout: 'searchBar',
          replacesTabBar: true,
          path: '/carts',
          title: 'Carts',
          leading: { path: '/discover' },
          search: { placeholder: 'Search' },
        })
      }
      finally {
        screen.unmount()
      }
    }
  }, 30_000)

  const tabs = [
    ['Home', 'native-home-scroll', '/api/businesses?'],
    ['Discover', 'native-discover-scroll', '/api/businesses?'],
    ['Saved', 'native-saved-scroll', '/api/saved'],
    ['Orders', 'native-orders-scroll', '/api/orders/mine'],
    ['Account', 'native-account-scroll', '/api/account'],
  ] as const
  const origin = 'https://tipami.example.invalid'
  let bundle: ReturnType<typeof compileNativeBundle> | undefined

  for (const [name, scrollId, expectedPath] of tabs) {
    test(`${name} loads its data when it comes into view`, async () => {
      bundle ??= compileNativeBundle({
        screens: Object.fromEntries(tabs.map(([tab]) => [tab, join(process.cwd(), 'resources/native', `${tab}.stx`)])),
        initialScreen: 'Home',
        root: process.cwd(),
        minify: true,
      })
      let visitorReads = 0
      let loads = 0
      const result = { data: [], total: 0, nextOffset: null }
      const initial = Promise.withResolvers<typeof result>()
      const pulled = Promise.withResolvers<typeof result>()
      const { code } = await bundle
      const screen = mountNativeScreen(code, name, {
        appURL: origin,
        apiBase: origin,
        globals: { __stxNativeFocused: false },
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor') {
            visitorReads++
            return 'preparedtabfixture'
          }
        },
        api(path) {
          if (path.startsWith(expectedPath)) {
            loads++
            if (loads === 1)
              return initial.promise
            if (loads === 2)
              return pulled.promise
          }
          return result
        },
      })
      try {
        await screen.waitFor(() => Boolean(screen.byTestID(scrollId)), `${name} prepares its hidden view`)
        if (name === 'Discover')
          screen.newParams({ region: 'wuppertal', fulfilment: 'delivery', q: 'Sushi & Ramen' })
        if (name !== 'Orders')
          screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
        await screen.settle()
        expect(screen.requests).toEqual([])
        expect(visitorReads).toBe(0)
        expect(screen.byTestID(scrollId)?.props.refreshing).toBe(false)
        screen.appear()
        await screen.waitFor(() => screen.requests.some(request => request.startsWith(`GET ${expectedPath}`)), `${name} loads on appearance`)
        expect(screen.byTestID(scrollId)?.props.refreshing).toBe(false)
        expect(visitorReads).toBeGreaterThan(0)
        initial.resolve(result)
        await screen.settle()
        screen.press(screen.byTestID(scrollId)!, 'onRefresh')
        await screen.waitFor(() => loads === 2 && screen.byTestID(scrollId)?.props.refreshing === true, `${name} shows progress for the pull gesture`)
        screen.press(screen.byTestID(scrollId)!, 'onRefresh')
        await screen.settle()
        expect(loads).toBe(2)
        pulled.resolve(result)
        await screen.waitFor(() => screen.byTestID(scrollId)?.props.refreshing === false, `${name} stops refreshing after the request`)
        if (name === 'Discover') {
          const firstSearch = screen.requests.find(request => request.startsWith('GET /api/businesses?'))
          expect(firstSearch).toContain('lat=51.2562')
          expect(firstSearch).toContain('fulfilment=delivery')
          expect(firstSearch).toContain('q=Sushi%20%26%20Ramen')
          screen.newParams({ region: 'gescher', fulfilment: 'pickup' })
          await screen.waitFor(() => screen.requests.some(request => request.includes('lat=51.9557')
            && request.includes('fulfilment=pickup') && !request.includes('&q=')), 'the open Discover tab applies a new route')
        }
      }
      finally {
        screen.unmount()
      }
    }, 75_000)
  }
})

test('Home displays the public directory without creating a guest session', async () => {
  const origin = 'https://tipami.example.invalid'
  const { code } = await compileNativeBundle({
    screens: { Home: join(process.cwd(), 'resources/native/Home.stx') },
    initialScreen: 'Home',
    root: process.cwd(),
  })
  const visitorWrites: unknown[] = []
  const { promise: placesReady, resolve: finishLoading } = Promise.withResolvers<void>()
  const screen = mountNativeScreen(code, 'Home', {
    appURL: origin,
    apiBase: origin,
    native(module, method, args) {
      if (module === 'SecureStorage' && (method === 'set' || method === 'setIfAbsent') && args[0] === 'tipami.visitor')
        visitorWrites.push(args[1])
    },
    async api(path, request) {
      // Both of Home's reads are public: neither may carry a guest's token.
      expect(request.headers?.['X-Visitor']).toBeUndefined()
      if (path.startsWith('/api/activity?')) {
        expect(path).toContain('market=los-angeles')
        return { data: { items: [], nextOffset: null } }
      }
      expect(path).toStartWith('/api/businesses?')
      await placesReady
      return { data: [{ name: 'Fixture Kitchen', slug: 'fixture-kitchen', isPartner: true, type: 'restaurant' }] }
    },
  })
  try {
    await screen.waitFor(() => Boolean(screen.byTestID('native-home-loading')), 'Home shows the loading skeleton while places are requested')
    finishLoading()
    await screen.waitFor(() => screen.texts().includes('Fixture Kitchen'), 'Home displays a public restaurant')
    expect(screen.byTestID('native-home-loading')).toBeUndefined()
    expect(visitorWrites).toEqual([])
  }
  finally {
    finishLoading()
    screen.unmount()
  }
}, 30_000)

for (const [name, retryId] of [['Home', 'native-home-retry'], ['Discover', 'native-discover-retry']] as const) {
  test(`${name} lets a buyer retry a failed catalog request in the app language`, async () => {
    const { code } = await compileNativeBundle({
      screens: { [name]: join(process.cwd(), 'resources/native', `${name}.stx`) },
      initialScreen: name,
      root: process.cwd(),
    })
    const localizedLabels = [
      ['en-US', 'Try again', 'Pickup', "Locals' Choice"],
      ['de-DE', 'Erneut versuchen', 'Abholung', 'Von Einheimischen empfohlen'],
      ['nl-NL', 'Opnieuw proberen', 'Afhalen', 'Aanbevolen door locals'],
    ] as const
    for (const [locale, label, pickup, locals] of localizedLabels) {
      const catalogRequests: string[] = []
      const recovered = Promise.withResolvers<void>()
      const screen = mountNativeScreen(code, name, {
        appURL: 'https://tipami.example.invalid',
        apiBase: 'https://tipami.example.invalid',
        globals: { navigator: { languages: [locale], language: locale } },
        params: { region: 'wuppertal', fulfilment: 'pickup', partners: '1' },
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
            return 'retrynativefixture'
        },
        async api(path) {
          if (!path.startsWith('/api/businesses?'))
            return { data: [] }
          catalogRequests.push(path)
          if (catalogRequests.length < 3)
            return status(503, { error: 'Catalog unavailable' })
          await recovered.promise
          return { data: [{ id: 1, name: 'Fixture Kitchen', slug: 'fixture-kitchen', isPartner: true, type: 'restaurant' }], total: 1, nextOffset: null }
        },
      })
      try {
        await screen.waitFor(() => Boolean(screen.byTestID(retryId)), `${locale} exposes Retry after the failed request`)
        expect(screen.texts()).toContain(label)
        expect(catalogRequests).toHaveLength(1)
        screen.press(screen.byTestID(retryId)!)
        await screen.waitFor(() => catalogRequests.length === 2 && Boolean(screen.byTestID(retryId)), `${locale} restores Retry after another failure`)
        expect(screen.texts()).toContain(label)
        screen.press(screen.byTestID(retryId)!)
        await screen.waitFor(() => catalogRequests.length === 3 && !screen.byTestID(retryId), `${locale} hides Retry while loading`)
        recovered.resolve()
        await screen.waitFor(() => screen.texts().includes('Fixture Kitchen'), `${locale} displays the recovered catalog in place`)
        expect(screen.byTestID(retryId)).toBeUndefined()
        expect(new Set(catalogRequests).size).toBe(1)
        if (name === 'Discover') {
          const labels = screen.texts()
          expect(labels).toContain(pickup)
          expect(labels).toContain(locals)
          expect(labels.indexOf(pickup)).toBeLessThan(labels.indexOf(locals))
          expect(screen.byTestID('native-discover-pickup')?.props.accessibilityState).toEqual({ selected: true })
          expect(catalogRequests[0]).toContain('lat=51.2562')
          expect(catalogRequests[0]).toContain('fulfilment=pickup')
          expect(catalogRequests[0]).toContain('partners_only=1')
        }
      }
      finally {
        recovered.resolve()
        screen.unmount()
      }
    }
  }, 30_000)
}

test('native checkout asks for a ZIP code only in the market that verifies it', async () => {
  const origin = 'https://tipami.example.invalid'
  const compiled = await compileNativeBundle({
    screens: { Checkout: join(process.cwd(), 'resources/native/Checkout.stx') },
    initialScreen: 'Checkout',
    root: process.cwd(),
    minify: true,
  })

  for (const { market, street, city, zip, verifiedLine } of [
    { market: 'nordrhein-westfalen', street: 'Neumarkt 5', city: 'Wuppertal', zip: '', verifiedLine: 'Neumarkt 5' },
    { market: 'los-angeles', street: '1453 7th Street', city: 'Santa Monica', zip: '90401', verifiedLine: '1453 7th St' },
  ]) {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativeaddressfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('address-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'A Dish', labels: [], unitCents: 1000,
    }])
    let sentAddress: unknown
    const screen = mountNativeScreen(compiled.code, 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return secureStorage.get(String(args[0]))
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'A Shop', offersDelivery: true, market } } }
        if (path === '/api/addresses/confirm') {
          sentAddress = JSON.parse(String(request.body))
          return { data: { line: verifiedLine, city, postalCode: zip, confirmationToken: 'address-confirmation' } }
        }
        return { data: [] }
      },
    })
    const button = (label: string) => screen.ofType('Pressable').find(node => node.children.some(
      child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
    ))
    const field = (placeholder: string) => screen.ofType('TextInput').find(node => node.props.placeholder === placeholder)
    const postalCode = () => field('ZIP code') ?? field('Postal code')
    try {
      await screen.waitFor(() => screen.texts().includes('A Shop') && Boolean(button('Use another address')), 'delivery checkout loads')
      screen.press(button('Use another address')!)
      await screen.settle()
      expect(Boolean(postalCode() && postalCode()?.style.display !== 'none')).toBe(market === 'los-angeles')
      expect(button('Confirm address')?.props.disabled).toBe(true)
      const streetField = screen.byTestID('native-address-street')
      const cityField = screen.byTestID('native-address-city')
      expect(streetField?.props.accessibilityLabel).toBe('Street and number')
      expect(cityField?.props.accessibilityLabel).toBe('City')
      screen.type(streetField!, street)
      screen.type(cityField!, city)
      await screen.settle()
      if (market === 'los-angeles') {
        expect(button('Confirm address')?.props.disabled).toBe(true)
        const zipField = screen.byTestID('native-address-postal-code')
        expect(zipField?.props.accessibilityLabel).toBe('ZIP code')
        screen.type(zipField!, zip)
        await screen.settle()
      }
      const confirm = button('Confirm address')
      expect(confirm).toBeDefined()
      expect(Boolean(confirm!.props.disabled)).toBe(false)
      screen.press(confirm!)
      const label = `${verifiedLine}, ${city}${zip ? ` ${zip}` : ''}`
      await screen.waitFor(() => screen.texts().includes(label), 'the confirmed address uses the registry result')
      expect(sentAddress).toEqual({ businessSlug: 'a-shop', line: street, city, postalCode: zip })
    }
    finally {
      screen.unmount()
    }
  }
}, 45_000)

describe('native buyer changes', () => {
  const origin = 'https://tipami.example.invalid'
  const sessionKey = `tipami.session:${origin}`
  let bundle: ReturnType<typeof compileNativeBundle> | undefined

  async function screens() {
    bundle ??= compileNativeBundle({
      screens: {
        Orders: join(process.cwd(), 'resources/native/Orders.stx'),
        Checkout: join(process.cwd(), 'resources/native/Checkout.stx'),
        Home: join(process.cwd(), 'resources/native/Home.stx'),
        Saved: join(process.cwd(), 'resources/native/Saved.stx'),
        Account: join(process.cwd(), 'resources/native/Account.stx'),
        Place: join(process.cwd(), 'resources/native/Place.stx'),
        Discover: join(process.cwd(), 'resources/native/Discover.stx'),
        Rate: join(process.cwd(), 'resources/native/Rate.stx'),
        Track: join(process.cwd(), 'resources/native/Track.stx'),
      },
      initialScreen: 'Orders',
      root: process.cwd(),
      minify: true,
    })
    return (await bundle).code
  }

  function visibleButton(screen: ReturnType<typeof mountNativeScreen>, label: string) {
    return screen.ofType('Pressable').find(node => node.style.display !== 'none' && node.children.some(
      child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
    ))
  }

  test('native Account stays usable while its public profile is loading', async () => {
    const previousProfile = Promise.withResolvers<{ data: { handle: string } }>()
    const screen = mountNativeScreen(await screens(), 'Account', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'first-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        const previous = request.headers?.Authorization === 'Bearer first-fixture'
        if (path === '/api/me')
          return { data: { user: { name: previous ? 'First buyer' : 'Second buyer' } } }
        if (path === '/api/profile')
          return previous ? previousProfile.promise : { data: { handle: 'second-buyer' } }
        return { data: {} }
      },
    })

    try {
      const profileRequests = () => screen.requests.filter(request => request.endsWith('/api/profile')).length
      const scroll = () => screen.byTestID('native-account-scroll')!
      await screen.waitFor(() => profileRequests() === 1, 'the initial profile request is pending')
      screen.press(scroll(), 'onRefresh')
      await screen.waitFor(() => profileRequests() === 2, 'the refreshed profile request is pending')
      await screen.waitFor(() => scroll().props.refreshing === false, 'account refresh completes while the profile is pending')
      screen.setSessionToken('second-fixture')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => screen.texts().includes('Second buyer'), 'the next account is shown')
      const profile = () => screen.byTestID('native-account-profile')
      await screen.waitFor(() => profile()?.style.display !== 'none' && profile(), 'the next account profile is available')
      previousProfile.resolve({ data: { handle: 'first-buyer' } })
      await screen.settle()
      screen.press(profile()!)
      expect(screen.opened).toEqual(['/people/second-buyer'])
    }
    finally {
      screen.unmount()
      previousProfile.resolve({ data: { handle: 'first-buyer' } })
    }
  }, 45_000)

  test('native Orders creates and copies a referral code, then redeems an eligible receipt', async () => {
    const offer = { currency: 'eur', rewardCents: 1000, code: null as string | null, walletBalanceCents: 0 }
    let eligibleOrder: { id: number, currency: string, businessName: string } | null =
      { id: 54, currency: 'eur', businessName: 'Fixture Kitchen' }
    const copied: unknown[] = []
    const screen = mountNativeScreen(await screens(), 'Orders', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'referral-buyer-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Clipboard' && method === 'write')
          copied.push(args[0])
      },
      api(path, request) {
        if (path === '/api/referrals')
          return { data: { offers: [offer], eligibleOrder, rewarded: !eligibleOrder, minimumSubtotalCents: 2000 } }
        if (path === '/api/referrals/code') {
          expect(JSON.parse(String(request.body))).toEqual({ currency: 'eur' })
          offer.code = 'TIP-FIXTURE'
          return { data: { ...offer } }
        }
        if (path === '/api/referrals/redeem') {
          expect(JSON.parse(String(request.body))).toEqual({ code: 'TIP-FRIEND', orderId: 54 })
          eligibleOrder = null
          offer.walletBalanceCents = 1000
          return { data: { rewardCents: 1000 } }
        }
        return { data: [] }
      },
    })
    try {
      screen.press(screen.byTestID('native-referrals-toggle')!)
      await screen.waitFor(() => screen.texts().includes('Order #54 at Fixture Kitchen'), 'the eligible receipt is visible')
      screen.press(screen.byTestID('native-referrals-create')!)
      await screen.waitFor(() => screen.texts().includes('TIP-FIXTURE'), 'the generated code is visible')
      screen.press(screen.byTestID('native-referrals-copy')!)
      await screen.waitFor(() => screen.texts().includes('Code copied'), 'the clipboard confirms completion')
      expect(copied).toEqual(['TIP-FIXTURE'])
      screen.type(screen.byTestID('native-referrals-input')!, 'TIP-FRIEND')
      await screen.waitFor(() => screen.byTestID('native-referrals-apply')?.props.disabled === false, 'the referral form is ready to submit')
      screen.press(screen.byTestID('native-referrals-apply')!)
      await screen.waitFor(() => screen.texts().includes('Credit added to both wallets.'), 'redemption updates Orders')
      expect(screen.texts()).toContain('€10.00 · Tipami credit available')
      expect(screen.byTestID('native-referrals-input')).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  const buyerViews = [
    {
      name: 'Home', scroll: 'native-home-scroll', path: '/api/orders/mine',
      data: (name: string) => [{ businessName: name, status: 'PENDING', orderType: 'PICKUP', trackingToken: `track-${name}` }],
    },
    {
      name: 'Saved', scroll: 'native-saved-scroll', path: '/api/saved',
      data: (name: string) => [{ name, slug: name, type: 'restaurant' }],
    },
    {
      name: 'Account', scroll: 'native-account-scroll', path: '/api/me',
      data: (name: string) => ({ user: { name } }),
    },
  ]

  for (const view of buyerViews) {
    test(`${view.name} removes old buyer data during an account change and ignores late replies`, async () => {
      const first = 'First synthetic buyer view'
      const second = 'Second synthetic buyer view'
      const oldRefresh = Promise.withResolvers<{ data: unknown }>()
      const newLoad = Promise.withResolvers<{ data: unknown }>()
      let previousRequests = 0
      let currentRequests = 0
      const writes: Array<{ path: string, authorization?: string }> = []
      const screen = mountNativeScreen(await screens(), view.name, {
        appURL: origin,
        apiBase: origin,
        sessionTokenKey: sessionKey,
        secureStorage: { [sessionKey]: 'first-fixture', 'tipami.visitor': 'nativebuyerfixture' },
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get')
            return screen.secureStorage[String(args[0])] ?? null
        },
        api(path, request) {
          if (path.endsWith('/save') || path === '/logout') {
            writes.push({ path, authorization: request.headers?.Authorization })
            return path.endsWith('/save') ? status(503) : { data: {} }
          }
          if (path !== view.path)
            return { data: [] }
          if (request.headers?.Authorization === 'Bearer first-fixture')
            return ++previousRequests === 1 ? { data: view.data(first) } : oldRefresh.promise
          if (!request.headers?.Authorization)
            return { data: null }
          expect(request.headers.Authorization).toBe('Bearer second-fixture')
          currentRequests++
          return newLoad.promise
        },
      })

      try {
        await screen.waitFor(() => screen.texts().includes(first), 'first buyer data is visible')
        screen.press(screen.byTestID(view.scroll)!, 'onRefresh')
        await screen.waitFor(() => previousRequests === 2, 'first buyer refresh is pending')

        screen.setSessionToken('second-fixture')
        screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
        await screen.waitFor(() => currentRequests === 1, 'second buyer request is pending')
        expect(screen.texts()).not.toContain(first)

        newLoad.resolve({ data: view.data(second) })
        await screen.waitFor(() => screen.texts().includes(second), 'second buyer data is visible')
        oldRefresh.resolve({ data: view.data(first) })
        await screen.settle()
        expect(screen.texts()).toContain(second)
        expect(screen.texts()).not.toContain(first)

        if (view.name === 'Home') {
          const track = screen.byTestID('native-home-active-order')!
          screen.press(track)
          await screen.waitFor(() => screen.opened.length === 1, 'active buyer can track their order')
          screen.setSessionToken('third-fixture')
          screen.press(track)
          await screen.settle()
          expect(screen.opened).toEqual([`/track?code=${encodeURIComponent(`track-${second}`)}`])
        }
        if (view.name === 'Saved') {
          screen.press(visibleButton(screen, 'Remove')!)
          await screen.waitFor(() => screen.texts().includes('We couldn’t update your saved places. Try again.'), 'unsuccessful removal is explained')
          expect(screen.texts()).toContain(second)
          expect(writes).toEqual([{ path: `/api/businesses/${encodeURIComponent(second)}/save`, authorization: 'Bearer second-fixture' }])
        }
        if (view.name === 'Account') {
          const signOut = visibleButton(screen, 'Sign out')!
          screen.setSessionToken('third-fixture')
          screen.press(signOut)
          await screen.settle()
          expect(writes).toEqual([])
          expect(screen.secureStorage[sessionKey]).toBe('third-fixture')

          screen.setSessionToken('second-fixture')
          screen.press(signOut)
          await screen.waitFor(() => !screen.secureStorage[sessionKey], 'current buyer can sign out')
          expect(writes).toEqual([{ path: '/logout', authorization: 'Bearer second-fixture' }])
        }
      }
      finally {
        screen.unmount()
        oldRefresh.resolve({ data: [] })
        newLoad.resolve({ data: [] })
      }
    }, 30_000)
  }

  test('Place shows a connection error and reloads the restaurant on Retry', async () => {
    const slug = 'fixture-kitchen'
    let connected = false
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativebuyerfixture'
      },
      api(path) {
        if (!connected)
          throw new Error('Connection interrupted')
        if (path.endsWith('/menu'))
          return { data: { business: { currency: 'usd', offersPickup: true }, sections: [] } }
        if (path === `/api/businesses/${slug}`)
          return { data: { business: { name: 'Fixture Kitchen', is_partner: true } } }
        return { data: [] }
      },
    })

    try {
      const error = 'Could not connect to Tipami. Check your connection and try again.'
      await screen.waitFor(() => screen.texts().includes(error) && Boolean(visibleButton(screen, 'Try again')),
        'Place shows the connection failure and a visible Retry action')
      connected = true
      screen.press(visibleButton(screen, 'Try again')!)
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen'), 'Retry loads the original restaurant')
      expect(screen.texts()).not.toContain(error)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Place searches dish names and names the basket action in the selected language', async () => {
    const slug = 'fixture-kitchen'
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      snapshots: { 'tipami-language': 'de' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativebuyerfixture'
      },
      api(path) {
        if (path.endsWith('/menu')) {
          const items = ['Bergische Kartoffelsuppe', 'Reibekuchen'].map((name, index) => ({
            id: index + 1, name, description: '', priceCents: 850, groups: [], allergens: [],
          }))
          return { data: { business: { currency: 'eur', offersPickup: true, offersDelivery: true }, sections: [{ name: 'Menü', items }] } }
        }
        if (path === `/api/businesses/${slug}`)
          return { data: { business: { name: 'Fixture Kitchen', is_partner: true, price_tier: 3, rating_average: 4.7, rating_count: 12 } } }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Reibekuchen'), 'the full menu is visible')
      expect(screen.texts()).toContain('★ 4,7 (12)')
      expect(screen.texts().some(value => value.includes('€€€'))).toBe(true)
      const search = screen.byTestID('native-menu-search')!
      expect(search.props).toMatchObject({
        accessibilityLabel: 'Speisekarte durchsuchen',
        autoCorrect: false,
        autoCapitalize: 'none',
        clearButtonMode: 'always',
        returnKeyType: 'search',
      })
      const exact = 'Bergische Kartoffelsuppe'
      screen.type(search, exact)
      await screen.waitFor(() => screen.byTestID('native-menu-search')?.props.value === exact
        && screen.texts().includes(exact) && !screen.texts().includes('Reibekuchen'), 'the exact query returns only the matching dish')
      screen.type(screen.byTestID('native-menu-search')!, 'Bergische Bergische Kartoffelsuppe')
      await screen.waitFor(() => screen.texts().includes('Keine passenden Gerichte gefunden.'),
        'an unmatched query explains why the menu is empty')
      screen.type(screen.byTestID('native-menu-search')!, '')
      await screen.waitFor(() => screen.texts().includes(exact) && screen.texts().includes('Reibekuchen'), 'clearing restores the whole menu')
      expect(screen.texts()).not.toContain('Keine passenden Gerichte gefunden.')

      screen.type(screen.byTestID('native-menu-search')!, exact)
      await screen.waitFor(() => !screen.texts().includes('Reibekuchen'), 'only the selected dish is shown')
      const addDish = screen.byTestID('native-menu-item-action-1')!
      expect(addDish.props).toMatchObject({ accessibilityRole: 'button', accessibilityLabel: 'Hinzufügen' })
      screen.press(addDish)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'In den Warenkorb')), 'the dish confirmation is visible')
      const confirmDish = screen.byTestID('native-dish-add-cta')!
      const containsConfirmation = (node: NativeNode): boolean => node.id === confirmDish.id
        || node.children.some(child => typeof child !== 'string' && containsConfirmation(child))
      expect(containsConfirmation(screen.byTestID('native-dish-actions')!)).toBe(true)
      expect(screen.bars.findLast(options => 'tabBarHidden' in options)).toEqual({ tabBarHidden: true })
      await screen.waitFor(() => screen.byTestID('native-dish-total')?.children.join('').includes('8,50') === true, 'the fixed footer shows the configured price')
      screen.press(confirmDish)
      const basket = () => screen.byTestID('native-review-checkout')
      await screen.waitFor(() => basket()?.props.accessibilityLabel === 'Warenkorb ansehen · 1', 'the basket action announces its localized count')
      const qty = () => screen.byTestID('native-basket-qty-1')?.children.join('')
      const subtotal = () => screen.byTestID('native-basket-subtotal')?.children.join('')
      expect(subtotal()).toContain('8,50')
      await screen.settle()
      screen.press(screen.byTestID('native-basket-more-1')!)
      await screen.waitFor(() => qty() === '2' && subtotal()!.includes('17,00'), 'the stepper adds one and the subtotal follows')
      await screen.settle()
      screen.press(screen.byTestID('native-basket-less-1')!)
      await screen.waitFor(() => qty() === '1', 'the stepper takes one away')
      await screen.settle()
      screen.press(basket()!)
      const addons = () => screen.byTestID('native-place-addons')
      await screen.waitFor(() => addons()?.style.display !== 'none', 'the basket offers add-ons before checkout')
      expect(screen.opened).not.toContain(`/checkout/${slug}`)
      expect(screen.texts()).toContain('Vervollständige deine Bestellung')
      expect(screen.byTestID('native-addon-add-2')).toBeDefined()
      expect(screen.byTestID('native-addon-add-1')).toBeUndefined()
      expect(visibleButton(screen, 'Nein danke')).toBeDefined()
      await screen.settle()
      screen.press(screen.byTestID('native-addon-add-2')!)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Weiter')), 'taking an add-on turns No thanks into Continue')
      await screen.settle()
      // Delivery or pickup is chosen on the store page and carried into checkout.
      expect(screen.byTestID('native-place-handoff')?.style.display).not.toBe('none')
      expect(screen.byTestID('native-place-handoff-pickup')?.props.accessibilityState).toEqual({ selected: true })
      screen.press(screen.byTestID('native-place-handoff-delivery')!)
      await screen.settle()
      screen.press(screen.byTestID('native-addons-continue')!)
      await screen.waitFor(() => screen.opened.includes(`/checkout/${slug}?fulfilment=delivery`), 'continuing opens checkout for delivery')
      const persisted: Record<string, string> = { ...screen.secureStorage, 'tipami.visitor': 'nativebuyerfixture' }
      const host = { secureStorage: { get: (key: string) => persisted[key] ?? null } }
      const checkout = nativeCheckout(createNativeApi(host, origin), host, slug)
      expect((await checkout.read()).basket.map(({ productId, quantity, unitCents }) => ({ productId, quantity, unitCents }))).toEqual([
        { productId: 1, quantity: 1, unitCents: 850 },
        { productId: 2, quantity: 1, unitCents: 850 },
      ])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Place retries with the current guest when the restaurant load outlives its buyer session', async () => {
    const slug = 'fixture-kitchen'
    const previousGuest = 'previousguestfixture'
    const currentGuest = 'currentguestfixture'
    const stored: Record<string, string> = {}
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const host = { secureStorage }
    const api = createNativeApi(host, origin)
    for (const guest of [currentGuest, previousGuest]) {
      stored['tipami.visitor'] = guest
      await nativeCheckout(api, host, slug).saveBasket([{
        productId: 1, quantity: 1, modifierIds: [], notes: '', key: guest, name: guest, labels: [], unitCents: 1000,
      }])
    }
    const initialRestaurant = Promise.withResolvers<{ data: object }>()
    const restaurant = { data: { business: { name: 'Fixture Kitchen', is_partner: true } } }
    let connected = false
    let readPreviousGuest = false
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return secureStorage.get(String(args[0]))
      },
      api(path, request) {
        if (path === '/api/saved') {
          readPreviousGuest ||= request.headers?.['X-Visitor'] === previousGuest
          return { data: [] }
        }
        if (path.endsWith('/menu'))
          return { data: { business: { currency: 'usd', offersPickup: true }, sections: [] } }
        if (path === `/api/businesses/${slug}`)
          return connected ? restaurant : initialRestaurant.promise
        return { data: { reviews: [] } }
      },
    })
    try {
      await screen.waitFor(() => readPreviousGuest, 'the restaurant load bound its original guest')
      stored['tipami.visitor'] = currentGuest
      connected = true
      initialRestaurant.reject(new Error('Connection interrupted'))
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Try again')), 'the interrupted load offers Retry')
      screen.press(visibleButton(screen, 'Try again')!)
      await screen.waitFor(() => screen.texts().includes(`1 × ${currentGuest}`), 'Retry loads the current guest’s basket')
      expect(screen.texts()).not.toContain(`1 × ${previousGuest}`)
    }
    finally {
      initialRestaurant.resolve(restaurant)
      screen.unmount()
    }
  }, 30_000)

  test('Place ignores a delayed favorite response and basket from the previous shopper', async () => {
    const slug = 'fixture-kitchen'
    const previousFavorites = Promise.withResolvers<{ data: { slug: string }[] }>()
    const currentFavorites = Promise.withResolvers<{ data: { slug: string }[] }>()
    const stored = { 'tipami.visitor': 'nativebuyerfixture' } as Record<string, string>
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    for (const token of ['second-fixture', 'first-fixture']) {
      await api.saveToken(token)
      await nativeCheckout(api, { secureStorage }, slug).saveBasket([{
        productId: 1, quantity: 1, modifierIds: [], notes: '', key: token, name: token, labels: [], unitCents: 1000,
      }])
    }
    let firstLoads = 0
    let secondLoads = 0
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      sessionTokenKey: sessionKey,
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path === '/api/saved') {
          if (request.headers?.Authorization === 'Bearer first-fixture')
            return ++firstLoads === 1 ? { data: [{ slug }] } : previousFavorites.promise
          expect(request.headers?.Authorization).toBe('Bearer second-fixture')
          secondLoads++
          return currentFavorites.promise
        }
        if (path.endsWith('/menu')) {
          const chips = { id: 2, name: 'Chips', priceCents: 300, groups: [], allergens: [] }
          return { data: { business: { currency: 'usd', offersPickup: true }, sections: [{ name: 'Sides', items: [chips] }] } }
        }
        if (path.endsWith('/reviews'))
          return { data: { reviews: [] } }
        return { data: { business: { name: 'Fixture Kitchen', is_partner: true } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('1 × first-fixture') && screen.texts().includes('Saved'), 'first buyer sees their saved state and basket')
      screen.press(screen.byTestID('native-place-scroll')!, 'onRefresh')
      await screen.waitFor(() => firstLoads === 2, 'first buyer refresh is pending')
      screen.press(screen.byTestID('native-review-checkout')!)
      await screen.waitFor(() => screen.byTestID('native-place-addons')?.style.display !== 'none', 'the first buyer sees optional add-ons')
      screen.setSessionToken('second-fixture')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => secondLoads === 1, 'second buyer refresh is pending')
      expect(screen.texts()).not.toContain('Saved')
      expect(screen.texts()).not.toContain('1 × first-fixture')
      expect(visibleButton(screen, 'Save')?.props.disabled).toBe(true)
      currentFavorites.resolve({ data: [] })
      await screen.waitFor(() => screen.texts().includes('1 × second-fixture')
        && screen.byTestID('native-place-addons')?.style.display === 'none', 'the second buyer returns to their own basket')
      previousFavorites.resolve({ data: [{ slug }] })
      await screen.settle()
      expect(screen.texts()).toContain('1 × second-fixture')
      expect(screen.texts()).not.toContain('1 × first-fixture')
      expect(screen.texts()).not.toContain('Saved')
      screen.press(screen.byTestID('native-basket-less-1')!)
      await screen.waitFor(() => !screen.texts().includes('1 × second-fixture'), 'second buyer can edit their basket')
      const currentHost = { secureStorage: { get: (key: string) => screen.secureStorage[key] ?? null } }
      const currentApi = createNativeApi(currentHost, origin)
      expect((await nativeCheckout(currentApi, currentHost, slug).read()).basket).toEqual([])
    }
    finally {
      screen.unmount()
      previousFavorites.resolve({ data: [] })
      currentFavorites.resolve({ data: [] })
    }
  }, 30_000)

  test('Saved keeps each market’s currency while its ratings follow the selected language', async () => {
    const screen = mountNativeScreen(await screens(), 'Saved', {
      appURL: origin,
      apiBase: origin,
      snapshots: { 'tipami-language': 'de' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativebuyerfixture'
      },
      api() {
        return { data: [
          { slug: 'euro-kitchen', name: 'Euro Kitchen', cuisine: 'Bergisch', currency: 'eur', priceTier: 3, ratingAverage: 4.7, ratingCount: 12 },
          { slug: 'dollar-kitchen', name: 'Dollar Kitchen', cuisine: 'Pizza', currency: 'usd', priceTier: 1, ratingAverage: 4.2, ratingCount: 6 },
        ] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('★ 4,7'), 'saved ratings use German numbers')
      expect(screen.texts()).toContain('★ 4,2')
      expect(screen.texts()).toContain('Bergisch · €€€')
      expect(screen.texts()).toContain('Pizza · $')
      screen.keepSnapshot('tipami-language', 'en')
      await screen.waitFor(() => screen.texts().includes('★ 4.7'), 'saved ratings switch to English numbers')
      expect(screen.texts()).toContain('Bergisch · €€€')
      expect(screen.texts()).toContain('Pizza · $')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Discover exposes the orderable filter when opened from Orders and lets the buyer clear it', async () => {
    const requestedFilters: Array<string | null> = []
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      params: { partners: '1' },
      globals: { __stxNativeFocused: false },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativebuyerfixture'
      },
      api(path) {
        const url = new URL(path, origin)
        if (url.pathname !== '/api/businesses')
          return { data: [] }
        const filter = url.searchParams.get('partners_only')
        requestedFilters.push(filter)
        return { data: [], total: filter ? 15 : 282, nextOffset: null }
      },
    })
    const orderOnline = () => visibleButton(screen, 'Order online')!
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-discover-scroll')), 'Discover mounts')
      screen.appear()
      await screen.waitFor(() => requestedFilters.length > 0, 'Discover requests the directory')
      expect(requestedFilters).toEqual(['1'])
      expect(orderOnline().props.accessibilityState).toMatchObject({ selected: true })
      expect(screen.ofType('Pressable').indexOf(orderOnline())).toBeLessThan(screen.ofType('Pressable').indexOf(visibleButton(screen, 'Delivery')!))
      screen.press(orderOnline())
      await screen.waitFor(() => requestedFilters.length > 1, 'deselecting the filter requests the directory again')
      expect(orderOnline().props.accessibilityState).toMatchObject({ selected: false })
      expect(requestedFilters).toEqual(['1', null])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Discover keeps photo-free cards readable and resets category without changing the region', async () => {
    const directoryRequests: URLSearchParams[] = []
    const places = [
      { id: 1, name: 'Photo Kitchen', slug: 'photo-kitchen', type: 'restaurant', photo: '/images/fixture.jpg' },
      { id: 2, name: 'Corner Kitchen', slug: 'corner-kitchen', type: 'restaurant' },
    ]
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      api(path) {
        const url = new URL(path, origin)
        if (url.pathname !== '/api/businesses')
          return { data: [] }
        directoryRequests.push(url.searchParams)
        return { data: places, total: 2, nextOffset: null }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Corner Kitchen'), 'both listings appear without a guest session')
      const photos = screen.ofType('Image').filter(image => image.style.display !== 'none')
      expect(photos).toHaveLength(1)
      expect(photos[0].props.source?.uri).toBe(origin + '/images/fixture.jpg')
      expect(photos[0].props.objectFit).toBe('cover')
      expect(screen.texts()).toContain('Photo Kitchen')

      const all = () => screen.byTestID('native-discover-category-all')!
      const restaurant = () => screen.byTestID('native-discover-category-restaurant')!
      const wuppertal = () => screen.byTestID('native-discover-region-wuppertal')!
      screen.press(wuppertal())
      screen.press(restaurant())
      await screen.waitFor(() => directoryRequests.at(-1)?.get('type') === 'restaurant', 'Discover requests restaurant listings')
      expect(wuppertal().props.accessibilityState).toMatchObject({ selected: true })
      expect(restaurant().props.accessibilityState).toMatchObject({ selected: true })
      expect(all().props.accessibilityState).toMatchObject({ selected: false })

      await screen.waitFor(() => {
        const reset = screen.byTestID('native-discover-reset-filters')
        return Boolean(reset && reset.style.display !== 'none')
      }, 'Discover shows the reset control')
      screen.press(screen.byTestID('native-discover-reset-filters')!)
      await screen.waitFor(() => directoryRequests.at(-1)?.get('type') === null, 'Discover requests all listing types again')
      expect(directoryRequests.at(-1)?.get('lat')).toBe('51.2562')
      expect(all().props.accessibilityState).toMatchObject({ selected: true })
      expect(restaurant().props.accessibilityState).toMatchObject({ selected: false })
      expect(wuppertal().props.accessibilityState).toMatchObject({ selected: true })
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Discover refreshes a saved place after leaving and returning to the tab', async () => {
    const place = { id: 1, name: 'Fixture Kitchen', slug: 'fixture-kitchen', type: 'restaurant' }
    let saved = true
    let catalogRequests = 0
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'buyer-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path) {
        if (path === '/api/saved')
          return { data: saved ? [place] : [] }
        if (path.startsWith('/api/businesses?')) {
          catalogRequests++
          return { data: [place], total: 1, nextOffset: null }
        }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Saved')), 'Discover shows the saved place')
      screen.disappear()
      saved = false
      screen.appear()
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Save')), 'Discover shows the place was removed from Saved')
      expect(visibleButton(screen, 'Saved')).toBeUndefined()
      expect(catalogRequests).toBe(1)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('Discover keeps a save in progress when the buyer returns to the tab', async () => {
    const place = { id: 1, name: 'Fixture Kitchen', slug: 'fixture-kitchen', type: 'restaurant' }
    const saving = Promise.withResolvers<void>()
    let saved = false
    let savedReads = 0
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'buyer-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      async api(path) {
        if (path === '/api/saved') {
          savedReads++
          return { data: saved ? [place] : [] }
        }
        if (path === `/api/businesses/${place.slug}/save`) {
          await saving.promise
          saved = true
          return { data: { saved } }
        }
        return { data: [place], total: 1, nextOffset: null }
      },
    })
    try {
      const saveButton = (label: string) => visibleButton(screen, label)
      await screen.waitFor(() => saveButton('Save')?.props.disabled === false, 'the buyer can save the place')
      screen.press(saveButton('Save')!)
      await screen.waitFor(() => Boolean(saveButton('Saved')), 'the buyer sees the pending save')
      screen.disappear()
      screen.appear()
      await screen.settle()
      expect(saveButton('Saved')?.props.disabled).toBe(true)
      expect(savedReads).toBe(1)
      saving.resolve()
      await screen.waitFor(() => saveButton('Saved')?.props.disabled === false, 'the confirmed save is usable after the refresh')
      expect(savedReads).toBe(2)
    }
    finally {
      screen.unmount()
      saving.resolve()
    }
  }, 30_000)

  test('Discover keeps a rendered favorite action bound to the shopper who loaded it', async () => {
    const place = { id: 1, name: 'Fixture Kitchen', slug: 'fixture-kitchen', type: 'restaurant' }
    const favorites = Promise.withResolvers<{ data: typeof place[] }>()
    const writes: string[] = []
    const screen = mountNativeScreen(await screens(), 'Discover', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'first-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path === '/api/saved')
          return request.headers?.Authorization === 'Bearer first-fixture' ? { data: [place] } : favorites.promise
        if (path.endsWith('/save')) {
          writes.push(request.headers?.Authorization ?? '')
          return { data: {} }
        }
        return { data: [place], total: 1, nextOffset: null }
      },
    })
    const button = (label: string) => visibleButton(screen, label)
    try {
      await screen.waitFor(() => Boolean(button('Saved')), 'first buyer sees their saved restaurant')
      screen.setSessionToken('second-fixture')
      screen.press(button('Saved')!)
      await screen.settle()
      expect(writes).toEqual([])

      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => button('Save')?.props.disabled === true, 'favorite waits for the incoming buyer')
      favorites.resolve({ data: [] })
      await screen.waitFor(() => Boolean(button('Save')) && !button('Save')?.props.disabled, 'second buyer can use their own favorite state')
      screen.press(button('Save')!)
      await screen.waitFor(() => writes.length === 1, 'second buyer can save normally')
      expect(writes).toEqual(['Bearer second-fixture'])
    }
    finally {
      screen.unmount()
      favorites.resolve({ data: [] })
    }
  }, 30_000)

  test('order history clears at a buyer change and ignores a delayed refresh', async () => {
    const oldOrder = { id: 1, businessName: 'First fixture kitchen', status: 'PENDING', orderType: 'PICKUP', totalCents: 1999, currency: 'usd', trackingToken: 'first-tracking-fixture' }
    const newOrder = { ...oldOrder, id: 2, businessName: 'Second fixture kitchen', trackingToken: 'second-tracking-fixture' }
    const reservation = { id: 8, title: 'Evening Bread Bag', businessName: 'First fixture kitchen', totalCents: 400,
      currency: 'usd', quantity: 1, pickupCode: 'RES-ABC123', pickupStart: '17:30', pickupEnd: '19:00' }
    const previousRefresh = Promise.withResolvers<{ data: typeof oldOrder[], surplusReservations?: typeof reservation[] }>()
    const currentHistory = Promise.withResolvers<{ data: typeof newOrder[] }>()
    let oldRequests = 0
    let newRequests = 0
    const screen = mountNativeScreen(await screens(), 'Orders', {
      appURL: origin,
      apiBase: origin,
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'first-fixture', 'tipami.visitor': 'nativebuyerfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        expect(path).toBe('/api/orders/mine')
        if (request.headers?.Authorization === 'Bearer first-fixture')
          return ++oldRequests === 1 ? { data: [oldOrder], surplusReservations: [reservation] } : previousRefresh.promise
        expect(request.headers?.Authorization).toBe('Bearer second-fixture')
        newRequests++
        return currentHistory.promise
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes(oldOrder.businessName), 'first buyer sees their order')
      expect(screen.texts()).toContain('Pickup code RES-ABC123')
      screen.press(screen.byTestID('native-orders-scroll')!, 'onRefresh')
      await screen.waitFor(() => oldRequests === 2, 'first buyer refresh is pending')

      screen.setSessionToken('second-fixture')
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
      await screen.waitFor(() => newRequests === 1, 'second buyer history starts loading')
      expect(screen.texts()).not.toContain(oldOrder.businessName)
      expect(screen.texts()).not.toContain('Pickup code RES-ABC123')

      currentHistory.resolve({ data: [newOrder] })
      await screen.waitFor(() => screen.texts().includes(newOrder.businessName), 'second buyer sees their order')
      previousRefresh.resolve({ data: [oldOrder], surplusReservations: [reservation] })
      await screen.settle()
      expect(screen.texts()).toContain(newOrder.businessName)
      expect(screen.texts()).not.toContain(oldOrder.businessName)
      expect(screen.texts()).not.toContain('Pickup code RES-ABC123')

      const track = screen.ofType('Pressable').find(node => node.style.display !== 'none' && node.children.some(
        child => typeof child !== 'string' && child.type === 'Text' && child.children.includes('Track order'),
      ))
      expect(track).toBeDefined()
      screen.press(track!)
      await screen.waitFor(() => screen.opened.length === 1, 'the current buyer can open tracking')
      expect(screen.opened[0]).toBe('/track?code=second-tracking-fixture')

      screen.setSessionToken('third-fixture')
      screen.press(track!)
      await screen.settle()
      expect(screen.opened).toHaveLength(1)
    }
    finally {
      screen.unmount()
      previousRefresh.resolve({ data: [] })
      currentHistory.resolve({ data: [] })
    }
  }, 30_000)

  test('native buyers can toggle a stamp discount and place the reviewed wallet-only order', async () => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativewalletfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('wallet-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 600,
    }])
    const quotes: { reward: boolean, credit: number }[] = []
    const placed: Record<string, unknown>[] = []
    let paymentChecks = 0
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      capabilities: ['crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return '11111111-2222-4333-8444-555555555555'
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', offersPickup: true } } }
        if (path === '/api/addresses')
          return { data: [] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', days: [] } }
        if (path === '/api/payment/7/native') {
          paymentChecks++
          return { data: { state: 'complete' } }
        }

        const body = JSON.parse(String(request.body))
        const credit = body.walletCreditCents ?? 0
        const reward = body.useLoyaltyReward === true
        const totalCents = reward ? 500 : 600
        const pricing = {
          subtotalCents: 600, totalCents, undiscountedTotalCents: 600,
          loyaltyRewardAvailableCents: 100,
          ...(reward ? { loyaltyRewardAppliedCents: 100, discountCents: 100 } : {}),
          walletCreditAvailableCents: 2500, walletCreditUsableCents: totalCents,
          ...(credit ? { walletCreditAppliedCents: credit, cashDueCents: totalCents - credit } : {}),
        }
        if (path === '/api/orders/quote') {
          quotes.push({ reward, credit })
          return { data: pricing }
        }
        expect(path).toBe('/api/orders')
        placed.push(body)
        return { data: { orderId: 7, trackingToken: 'wallet-order', fulfilment: 'pickup', currency: 'usd', pricing } }
      },
    })
    const enabled = (label: string) => {
      const button = visibleButton(screen, label)
      return button && !button.props.disabled ? button : undefined
    }
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen') && Boolean(visibleButton(screen, 'Review total')), 'native basket loads')
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Apply $6.00')), 'review shows the available credit')
      expect(screen.texts()).toContain('$25.00 available')
      screen.press(screen.byTestID('native-checkout-loyalty')!)
      await screen.waitFor(() => Boolean(enabled('Remove reward')), 'the review includes the selected stamp discount')
      expect(screen.texts()).toContain('$1.00 stamp reward applied')
      screen.press(visibleButton(screen, 'Remove reward')!)
      await screen.waitFor(() => Boolean(enabled('Apply reward')), 'removing the stamp discount restores the original quote')
      screen.press(screen.byTestID('native-checkout-credit')!)
      await screen.waitFor(() => Boolean(enabled('Remove credit')), 'quote reflects full credit')
      expect(screen.byTestID('native-checkout-credit-summary')?.style.display).not.toBe('none')
      expect(screen.texts()).toContain('Amount due · $0.00')
      expect(screen.texts()).toContain('Your Tipami credit covers this order.')
      expect(screen.texts()).not.toContain('You pay on the next screen, by card or wallet.')
      screen.press(visibleButton(screen, 'Remove credit')!)
      await screen.waitFor(() => Boolean(enabled('Apply $6.00')), 'credit can be removed')
      expect(screen.byTestID('native-checkout-credit-summary')?.style.display).toBe('none')
      expect(screen.texts()).toContain('You pay on the next screen, by card or wallet.')
      screen.press(visibleButton(screen, 'Apply reward')!)
      await screen.waitFor(() => Boolean(enabled('Apply $5.00')), 'wallet credit uses the discounted order total')
      screen.press(visibleButton(screen, 'Apply $5.00')!)
      await screen.waitFor(() => Boolean(enabled('Remove credit')), 'the quote keeps both the reward and wallet credit')

      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-place-confirm')), 'the order waits for a last look')
      screen.press(screen.byTestID('native-place-confirm')!)
      await screen.waitFor(() => paymentChecks === 1 && Boolean(enabled('Track order')), 'the wallet-only receipt is ready to track')
      expect(screen.texts()).toContain('Card amount · $0.00')
      expect(screen.texts()).toContain('$1.00 stamp reward applied')
      expect(visibleButton(screen, 'Pay securely')).toBeUndefined()
      expect(quotes).toEqual([
        { reward: false, credit: 0 },
        { reward: true, credit: 0 },
        { reward: false, credit: 0 },
        { reward: false, credit: 600 },
        { reward: false, credit: 0 },
        { reward: true, credit: 0 },
        { reward: true, credit: 500 },
      ])
      expect(placed).toMatchObject([{ expectedTotalCents: 500, walletCreditCents: 500, useLoyaltyReward: true }])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('checkout checks the same receipt after delayed payment without opening another sheet', async () => {
    const visitor = 'nativepaymentfixture'
    const timers = new Map<number, () => void>()
    const paymentPath = '/payment/native#grantfixture.' + 'a'.repeat(43)
    const receiptKey = `tipami.checkout:${origin}:session:receipt-buyer:a-shop`
    let browserOpens = 0
    let checks = 0
    let paid = false
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      capabilities: ['browser'],
      secureStorage: {
        'tipami.visitor': visitor,
        [`tipami.session:${origin}`]: 'token:receipt-buyer',
        [receiptKey]: JSON.stringify({
          basket: [], placement: null,
          receipt: { orderId: 7, trackingToken: 'same-paid-order', fulfilment: 'pickup', currency: 'usd', pricing: { totalCents: 600 } },
        }),
      },
      globals: {
        setTimeout(callback: () => void, delay: number) {
          if (delay === 2_000 || delay === 5_000 || delay === 10_000) {
            timers.set(-delay, () => { timers.delete(-delay); callback() })
            return -delay
          }
          return setTimeout(callback, delay)
        },
        clearTimeout(timer: ReturnType<typeof setTimeout> | number) {
          if (typeof timer === 'number' && timer < 0)
            timers.delete(timer)
          else
            clearTimeout(timer)
        },
      },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Browser' && method === 'open') {
          browserOpens++
          return { cancelled: false }
        }
      },
      api(path, request) {
        expect([path, request.method]).toEqual(['/api/payment/7/native', 'POST'])
        checks++
        return { data: paid ? { state: 'complete' } : { state: 'payment', path: paymentPath } }
      },
    })
    try {
      const check = () => visibleButton(screen, 'Check payment')
      await screen.waitFor(() => Boolean(check()) && check()!.props.disabled === false, 'a pending receipt offers a status check')
      expect(visibleButton(screen, 'Track order')).toBeUndefined()
      screen.press(check()!)
      await screen.waitFor(() => checks === 2 && check()?.props.disabled === false, 'the manual check reads the original receipt')
      expect(browserOpens).toBe(0)
      expect(timers.size).toBe(0)

      screen.press(screen.byTestID('native-pay-order')!)
      await screen.waitFor(() => browserOpens === 1 && timers.has(-2_000), 'the returned payment sheet schedules settlement checks')
      expect(screen.texts()).toContain('Payment due')
      timers.get(-2_000)!()
      await screen.waitFor(() => timers.has(-5_000), 'a delayed provider confirmation receives a second check')
      screen.background()
      await screen.waitFor(() => timers.size === 0, 'background checkout cancels the check')
      paid = true
      screen.resume()
      await screen.waitFor(() => timers.has(-5_000), 'foregrounding resumes the remaining checks')
      timers.get(-5_000)!()
      await screen.waitFor(() => !screen.texts().includes('Payment due') && Boolean(visibleButton(screen, 'Track order')), 'verified settlement replaces Pay with Track order')
      expect(browserOpens).toBe(1)
      expect(timers.size).toBe(0)
      expect(screen.texts()).not.toContain('Payment due')
      expect(screen.byTestID('native-pay-order')).toBeUndefined()
      screen.press(visibleButton(screen, 'Track order')!)
      await screen.waitFor(() => screen.opened.includes('/track?code=same-paid-order&checkout=1'), 'Track order opens the original receipt')
      await screen.settle()
      const marker = `${receiptKey}:tracked:7`
      expect(screen.secureStorage[marker]).toBeUndefined()

      let trackingAvailable = false
      const tracking = mountNativeScreen(await screens(), 'Track', {
        appURL: origin,
        apiBase: origin,
        params: { code: 'same-paid-order', checkout: '1' },
        capabilities: ['secureStorage'],
        secureStorage: screen.secureStorage,
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get')
            return tracking.secureStorage[String(args[0])] ?? null
        },
        api: () => trackingAvailable
          ? { data: { status: 'PENDING', orderType: 'PICKUP', business: { slug: 'a-shop' } } }
          : status(502, {}),
      })
      try {
        await tracking.waitFor(() => Boolean(tracking.byTestID('native-track-retry')), 'the failed tracking request leaves a retry action')
        expect(tracking.secureStorage[marker]).toBeUndefined()
        trackingAvailable = true
        tracking.press(tracking.byTestID('native-track-retry')!)
        await tracking.waitFor(() => tracking.secureStorage[marker] === '1', 'loading the matching order retires its checkout receipt')
      }
      finally {
        tracking.unmount()
      }
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a native order waits five seconds and cancels its last look when checkout loses focus', async () => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativecountdownfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('countdown-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 2, modifierIds: [], notes: '', key: 'dish', name: 'Fixture taco', labels: [], unitCents: 450,
    }])
    const placed: Record<string, unknown>[] = []
    let quotes = 0
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      capabilities: ['crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return '11111111-2222-4333-8444-555555555556'
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', offersPickup: true } } }
        if (path === '/api/addresses')
          return { data: [] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', days: [] } }
        if (path.startsWith('/api/payment/'))
          return { data: { state: 'complete' } }
        const pricing = { subtotalCents: 900, totalCents: 900 }
        if (path === '/api/orders/quote') {
          quotes++
          return { data: pricing }
        }
        placed.push(JSON.parse(String(request.body)))
        return { data: { orderId: 8, trackingToken: 'countdown-order', fulfilment: 'pickup', currency: 'usd', pricing } }
      },
    })
    const shown = (id: string) => screen.byTestID(id)?.style.display !== 'none'
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen') && Boolean(visibleButton(screen, 'Review total')), 'native basket loads')
      await screen.settle()
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => quotes === 1, 'the total is quoted')
      await screen.settle()
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => shown('native-place-review') && screen.texts().includes('Looks good (0:05)'), 'the last look starts at five seconds')
      expect(screen.texts()).toContain('Placing order…')
      expect(screen.texts()).toContain('2× Fixture taco')
      screen.press(screen.byTestID('native-checkout-store-tip')!)
      await screen.settle()
      expect(quotes).toBe(1)
      await screen.waitFor(() => screen.texts().includes('Looks good (0:04)'), 'the count goes down', 3_000)
      screen.press(screen.byTestID('native-place-back')!)
      await screen.waitFor(() => !shown('native-place-review') && Boolean(visibleButton(screen, 'Place order')), 'going back returns to the review')
      await Bun.sleep(1_500)
      expect(placed).toEqual([])
      await screen.settle()
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => shown('native-place-review'), 'a new last look starts')
      screen.appState('inactive')
      screen.background()
      await screen.waitFor(() => !shown('native-place-review'), 'backgrounding checkout cancels the last look')
      await Bun.sleep(5_200)
      expect(placed).toEqual([])
      screen.resume()
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Place order')), 'foregrounding checkout returns to review')
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => shown('native-place-review'), 'the buyer restarts the last look')
      screen.disappear()
      await screen.waitFor(() => !shown('native-place-review'), 'leaving checkout cancels the last look')
      screen.appear()
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Place order')), 'returning to checkout keeps the reviewed total')
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => placed.length === 1, 'the order places itself when the count ends', 8_000)
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native delivery checkout sends drop-off, speed, a promo code and tips, and shows what they cost', async () => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativeextrasfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('extras-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 2, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000,
    }])
    const address = { id: 4, label: 'Home', line: '1 Fixture St', city: 'Los Angeles', postalCode: '90012', verifiedMarket: 'los-angeles' }
    const quotes: any[] = []
    const placed: Record<string, unknown>[] = []
    let refusePromo = true
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      capabilities: ['crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return '11111111-2222-4333-8444-555555555557'
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', market: 'los-angeles', offersDelivery: true } } }
        if (path === '/api/addresses')
          return { data: [address] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', days: [] } }
        if (path === '/api/payment/8/native')
          return { data: { state: 'complete' } }
        if (path.endsWith('/promos'))
          return { data: [{ id: 3, code: 'SAVE10', type: 'percentage', value: 10, minimumCents: 1500, maxCents: null, endsOn: '2026-12-31' }] }
        const body = JSON.parse(String(request.body))
        if (path === '/api/orders') {
          placed.push(body)
          return { data: { orderId: 8, trackingToken: 'tip-fixture-order', fulfilment: 'delivery', currency: 'usd', pricing: { totalCents: 3049 } } }
        }
        expect(path).toBe('/api/orders/quote')
        quotes.push(body)
        if (body.promoCode && refusePromo)
          return status(422, { message: 'That code has been used up.', code: 'promo_invalid' })
        return { data: {
          subtotalCents: 2000, discountCents: body.promoCode ? 200 : 0, undiscountedTotalCents: 2500, deliveryFeeCents: 300,
          priorityFeeCents: body.deliverySpeed === 'priority' ? 299 : 0, tipCents: body.tipCents ?? 0, storeTipCents: body.storeTipCents ?? 0,
          totalCents: 2399 + (body.tipCents ?? 0) + (body.storeTipCents ?? 0),
        } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen') && Boolean(visibleButton(screen, 'Review total')), 'native basket loads')
      screen.press(visibleButton(screen, 'Home · 1 Fixture St')!)
      screen.press(screen.byTestID('native-checkout-dropoff-hand')!)
      screen.press(screen.byTestID('native-checkout-time-priority')!)
      screen.type(screen.byTestID('native-checkout-instructions')!, 'Gate 4')
      // A gift names who the courier asks for, and their number is the order's contact phone.
      screen.press(screen.byTestID('native-checkout-gift')!)
      await screen.settle()
      screen.type(screen.byTestID('native-checkout-gift-recipient')!, 'Sam')
      screen.type(screen.byTestID('native-checkout-gift-phone')!, '+1 310 555 0199')
      await screen.settle()
      expect(screen.byTestID('native-checkout-phone')?.props.value).toBe('+1 310 555 0199')
      // The restaurant lists this code at checkout, so it applies with a tap.
      expect(screen.texts()).toEqual(expect.arrayContaining(['Promotions', 'SAVE10', '10% off · from $15.00 · until 2026-12-31']))
      screen.press(screen.byTestID('native-checkout-promo-3')!)
      await screen.waitFor(() => screen.texts().includes('Applied to this order'), 'the listed code is applied')
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => screen.texts().includes('That code has been used up.'), 'a refused code says why')
      expect(quotes[0]).toMatchObject({ fulfilment: 'delivery', deliveryAddressId: 4, dropoffOption: 'hand', deliverySpeed: 'priority', deliveryInstructions: 'Gate 4', promoCode: 'SAVE10', tipCents: 0, storeTipCents: 0 })

      refusePromo = false
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => screen.texts().includes('Promo · -$2.00'), 'the code comes off the review')
      expect(screen.texts()).toContain('You\'re saving $2.00 on this order')
      expect(screen.byTestID('native-checkout-saving')?.style.display).not.toBe('none')
      // What it would have cost is struck through beside the total.
      expect(screen.byTestID('native-checkout-was')?.children).toContain('$25.00')
      expect(screen.byTestID('native-checkout-was')?.style.display).not.toBe('none')
      expect(screen.byTestID('native-checkout-pay-row')).toBeTruthy()
      // The order summary starts folded and opens to the lines.
      expect(screen.byTestID('native-checkout-summary-lines')?.style.display).toBe('none')
      expect(screen.texts()).toContain('2 items · Fixture Kitchen')
      screen.press(screen.byTestID('native-checkout-summary')!)
      await screen.waitFor(() => screen.byTestID('native-checkout-summary-lines')?.style.display !== 'none', 'the summary unfolds')
      expect(screen.texts()).toEqual(expect.arrayContaining(['2×', 'Fixture dish', '$20.00']))
      expect(screen.texts()).toEqual(expect.arrayContaining(['Priority · $2.99', '15% · $3.00']))
      expect(screen.byTestID('native-checkout-tip')?.style.display).not.toBe('none')

      screen.press(screen.byTestID('native-checkout-tip-15')!)
      await screen.waitFor(() => screen.texts().includes('Tip · $3.00'), 'a 15% tip on the food is quoted')
      screen.press(screen.byTestID('native-checkout-store-tip')!)
      await screen.waitFor(() => screen.texts().includes('Kitchen tip · $2.00'), 'the kitchen tip is quoted')
      expect(quotes.at(-1)).toMatchObject({ tipCents: 300, storeTipCents: 200, promoCode: 'SAVE10' })

      // A tip in money rather than a share: a bad amount says so, a good one is quoted.
      screen.press(screen.byTestID('native-checkout-tip-other')!)
      await screen.settle()
      expect(screen.byTestID('native-place-order')?.props.disabled).toBe(true)
      screen.press(screen.byTestID('native-place-order')!)
      await screen.settle()
      expect(screen.byTestID('native-place-review')?.style.display).toBe('none')
      screen.type(screen.byTestID('native-checkout-tip-amount')!, 'lots')
      await screen.settle()
      screen.press(screen.byTestID('native-checkout-tip-save')!)
      await screen.waitFor(() => screen.texts().includes('Enter an amount, like 5 or 4.50.'), 'an unreadable tip is refused')
      screen.type(screen.byTestID('native-checkout-tip-amount')!, '4.50')
      await screen.settle()
      screen.press(screen.byTestID('native-checkout-tip-save')!)
      await screen.waitFor(() => screen.texts().includes('Tip · $4.50'), 'the custom tip is quoted')
      expect(quotes.at(-1)).toMatchObject({ tipCents: 450 })
      expect(screen.texts()).toContain('$4.50 · Edit')
      expect(screen.byTestID('native-place-order')?.props.disabled).toBe(false)
      const quoteCount = quotes.length
      screen.press(screen.byTestID('native-checkout-tip-other')!)
      await screen.waitFor(() => screen.byTestID('native-place-order')?.props.disabled === true, 'editing a saved tip locks placement')
      screen.type(screen.byTestID('native-checkout-tip-amount')!, '9.00')
      screen.press(screen.byTestID('native-checkout-tip-cancel')!)
      await screen.waitFor(() => screen.byTestID('native-place-order')?.props.disabled === false, 'cancelling restores placement')
      expect(quotes).toHaveLength(quoteCount)
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => screen.byTestID('native-place-review')?.style.display !== 'none', 'the confirmed tip can enter the last look')
      screen.press(screen.byTestID('native-place-confirm')!)
      await screen.waitFor(() => placed.length === 1, 'placing sends one request')
      expect(placed[0]).toMatchObject({ tipCents: 450, expectedTotalCents: 3049, giftRecipient: 'Sam', contactPhone: '+1 310 555 0199' })
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native delivery checkout places dropoff, entrance and parking pins on a map and sends them as the web does', async () => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativepinsfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('pins-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000,
    }])
    const home = { id: 4, label: 'Home', line: '1 Fixture St', city: 'Los Angeles', postalCode: '90012', verifiedMarket: 'los-angeles', latitude: 34.05, longitude: -118.24 }
    const work = { ...home, id: 5, label: 'Work', line: '9 Office Ave', latitude: 34.06, longitude: -118.25 }
    const quotes: any[] = []
    const placed: Record<string, unknown>[] = []
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      capabilities: ['crypto'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Crypto' && method === 'randomUUID')
          return '11111111-2222-4333-8444-555555555558'
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', market: 'los-angeles', offersDelivery: true } } }
        if (path === '/api/addresses')
          return { data: [home, work] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', days: [] } }
        if (path.endsWith('/promos'))
          return { data: [] }
        if (path === '/api/payment/9/native')
          return { data: { state: 'complete' } }
        const body = JSON.parse(String(request.body))
        if (path === '/api/orders') {
          placed.push(body)
          return { data: { orderId: 9, trackingToken: 'tip-fixture-pins', fulfilment: 'delivery', currency: 'usd', pricing: { totalCents: 1300 } } }
        }
        expect(path).toBe('/api/orders/quote')
        quotes.push(body)
        return { data: { subtotalCents: 1000, deliveryFeeCents: 300, totalCents: 1300 } }
      },
    })
    const shown = (id: string) => {
      const node = screen.byTestID(id)
      return Boolean(node && node.style.display !== 'none')
    }
    const map = () => screen.byTestID('native-pins-map')!
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen') && Boolean(visibleButton(screen, 'Review total')), 'native basket loads')
      // The editor opens from the delivery address once an address with a position is chosen.
      expect(shown('native-checkout-pins')).toBe(false)
      expect(screen.byTestID('native-pins-map')).toBeUndefined()
      screen.press(visibleButton(screen, 'Home · 1 Fixture St')!)
      await screen.waitFor(() => shown('native-checkout-pins'), 'a chosen address offers the pin editor')
      screen.press(screen.byTestID('native-checkout-pins')!)
      await screen.waitFor(() => shown('native-pins-sheet'), 'the pin editor opens')
      expect(map().type).toBe('Map')
      expect(map().props.basemap).toBe('standard')
      expect(map().props.region).toEqual({ center: { latitude: 34.05, longitude: -118.24 }, span: { latitudeDelta: 0.003, longitudeDelta: 0.003 } })
      // All three pins start on the address, the one being edited in colour.
      expect(map().props.markers.map((marker: any) => [marker.id, marker.geometry])).toEqual([
        ['dropoff', [34.05, -118.24]], ['entrance', [34.05, -118.24]], ['parking', [34.05, -118.24]],
      ])
      expect(map().props.markers[0].pinColor).not.toBe(map().props.markers[1].pinColor)
      expect(screen.byTestID('native-quote-order')?.props.disabled).toBe(true)

      // A tap on the map moves the pin being edited.
      screen.press(map(), 'onPress', { latitude: 34.0501, longitude: -118.2401 })
      screen.press(screen.byTestID('native-pin-kind-entrance')!)
      await screen.settle()
      screen.press(map(), 'onPress', { latitude: 34.0502, longitude: -118.2402 })
      await screen.waitFor(() => map().props.markers[1].geometry[0] === 34.0502, 'the entrance pin moves')
      expect(map().props.markers[0].geometry).toEqual([34.0501, -118.2401])

      // Cancelling keeps what was saved before: nothing yet.
      screen.press(screen.byTestID('native-pins-cancel')!)
      await screen.waitFor(() => !shown('native-pins-sheet'), 'cancel closes the editor')
      expect(screen.byTestID('native-pins-map')).toBeUndefined()
      screen.press(screen.byTestID('native-checkout-pins')!)
      await screen.settle()
      expect(map().props.markers[0].geometry).toEqual([34.05, -118.24])

      screen.press(map(), 'onPress', { latitude: 34.0501, longitude: -118.2401 })
      screen.press(screen.byTestID('native-pin-kind-parking')!)
      await screen.settle()
      screen.press(map(), 'onPress', { latitude: 34.0499, longitude: -118.2398 })
      await screen.settle()
      screen.press(screen.byTestID('native-pins-save')!)
      await screen.waitFor(() => !shown('native-pins-sheet') && screen.texts().includes('Dropoff · Parking'), 'saved pins are summarised')

      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => quotes.length === 1 && Boolean(visibleButton(screen, 'Place order')), 'the total is reviewed')
      // Only what was placed, exactly as the web checkout sends it.
      expect(quotes[0].pins).toEqual({
        dropoff: { latitude: 34.0501, longitude: -118.2401 },
        parking: { latitude: 34.0499, longitude: -118.2398 },
      })
      screen.press(screen.byTestID('native-place-order')!)
      await screen.waitFor(() => shown('native-place-review'), 'the last look opens')
      screen.press(screen.byTestID('native-place-confirm')!)
      await screen.waitFor(() => placed.length === 1, 'placing sends one request')
      expect(placed[0]).toMatchObject({ deliveryAddressId: 4, pins: quotes[0].pins })
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native checkout drops pins placed on one address when another is chosen', async () => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativepinsswitch' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('pins-switch-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000,
    }])
    const home = { id: 4, label: 'Home', line: '1 Fixture St', city: 'Los Angeles', postalCode: '90012', verifiedMarket: 'los-angeles', latitude: 34.05, longitude: -118.24 }
    const work = { ...home, id: 5, label: 'Work', line: '9 Office Ave', latitude: 34.06, longitude: -118.25 }
    const quotes: any[] = []
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', market: 'los-angeles', offersDelivery: true } } }
        if (path === '/api/addresses')
          return { data: [home, work] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', days: [] } }
        if (path.endsWith('/promos'))
          return { data: [] }
        quotes.push(JSON.parse(String(request.body)))
        return { data: { subtotalCents: 1000, deliveryFeeCents: 300, totalCents: 1300 } }
      },
    })
    const map = () => screen.byTestID('native-pins-map')!
    try {
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Home · 1 Fixture St')), 'native basket loads')
      screen.press(visibleButton(screen, 'Home · 1 Fixture St')!)
      await screen.settle()
      screen.press(screen.byTestID('native-checkout-pins')!)
      await screen.settle()
      screen.press(map(), 'onPress', { latitude: 34.0501, longitude: -118.2401 })
      await screen.settle()
      screen.press(screen.byTestID('native-pins-save')!)
      await screen.waitFor(() => screen.texts().includes('Dropoff'), 'the dropoff pin is saved')
      screen.press(visibleButton(screen, 'Work · 9 Office Ave')!)
      await screen.settle()
      screen.press(screen.byTestID('native-checkout-pins')!)
      await screen.settle()
      expect(map().props.region.center).toEqual({ latitude: 34.06, longitude: -118.25 })
      expect(map().props.markers[0].geometry).toEqual([34.06, -118.25])
      screen.press(screen.byTestID('native-pins-cancel')!)
      await screen.settle()
      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => quotes.length === 1, 'the total is reviewed')
      expect(quotes[0]).toMatchObject({ deliveryAddressId: 5 })
      expect(quotes[0].pins).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('native checkout offers time cards and books a slot from the schedule sheet', async () => {
    const stored: Record<string, string> = { 'tipami.visitor': 'nativetimesfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    await api.saveToken('times-fixture-token')
    await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
      productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000,
    }])
    const quotes: any[] = []
    const slots = ['2026-12-05T18:00:00Z', '2026-12-05T18:30:00Z']
    const nextDaySlot = '2026-12-06T19:00:00Z'
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', currency: 'usd', market: 'los-angeles', offersPickup: true, prepTimeMinutes: 15 } } }
        if (path === '/api/addresses')
          return { data: [] }
        if (path.endsWith('/order-times'))
          return { data: { state: 'open', timeZone: 'America/Los_Angeles', days: [
            { date: '2026-12-05', slots },
            { date: '2026-12-06', slots: [nextDaySlot] },
          ] } }
        quotes.push(JSON.parse(String(request.body)))
        return { data: { subtotalCents: 1000, totalCents: 1100 } }
      },
    })
    const shown = (id: string) => screen.byTestID(id)?.style.display !== 'none'
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-checkout-time-schedule')), 'the time cards load')
      const pickup = screen.byTestID('native-checkout-fulfilment-pickup')
      expect(pickup?.props.accessibilityRole).toBe('button')
      expect(pickup?.props.accessibilityLabel).toBe('Pickup')
      expect(pickup?.props.accessibilityState).toEqual({ selected: true })
      expect(screen.byTestID('native-checkout-time-priority')).toBeFalsy()
      expect(screen.byTestID('native-checkout-time-standard')?.props.accessibilityState).toEqual({ selected: true })
      expect(screen.texts()).toContain('Earliest: 10:00 AM')
      expect(shown('native-schedule-sheet')).toBe(false)

      await screen.settle()
      screen.press(screen.byTestID('native-checkout-time-schedule')!)
      await screen.waitFor(() => shown('native-schedule-sheet'), 'the schedule sheet opens')
      expect(screen.texts()).toContain('Schedule pickup')
      const scroller = screen.byTestID('native-checkout-scroll')!
      const sheet = screen.byTestID('native-schedule-sheet')!
      const footer = screen.byTestID('native-schedule-actions')!
      const layout = screen.all().find(node => node.children.includes(scroller))
      const latestTabBarOptions = () => screen.bars.findLast(options => 'tabBarHidden' in options)
      expect(latestTabBarOptions()).toEqual({ tabBarHidden: true })
      expect(sheet.props.edges).toEqual(['top'])
      expect(footer.props.edges).toEqual(['bottom'])
      expect(scroller.style.display).toBe('none')
      expect(layout?.children).toContain(sheet)
      expect(layout?.children).toContain(footer)
      const slotList = screen.byTestID('native-schedule-slots')!
      expect(sheet.children).toContain(slotList)
      expect(slotList.props.scrollTarget).toEqual({ id: `native-schedule-slot-${slots[0]}`, animated: false })
      const containsSave = (node: NativeNode): boolean => node.props.testID === 'native-schedule-save'
        || node.children.some(child => typeof child !== 'string' && containsSave(child))
      expect(containsSave(footer)).toBe(true)
      expect(screen.byTestID('native-schedule-save')?.props.disabled).toBe(true)
      expect(screen.byTestID('native-quote-order')?.props.disabled).toBe(true)
      screen.press(visibleButton(screen, screen.texts().find(text => text.startsWith('10:30 AM'))!)!)
      await screen.waitFor(() => screen.byTestID('native-schedule-save')?.props.disabled === false, 'a slot can be confirmed')
      const nextDay = screen.byTestID('native-schedule-day-2026-12-06')!
      screen.press(nextDay)
      await screen.waitFor(() => screen.texts().some(text => text.startsWith('11:00 AM')), 'the next day shows its own slot')
      expect(screen.byTestID('native-schedule-day-2026-12-06')?.props.accessibilityState?.selected).toBe(true)
      expect(screen.byTestID('native-schedule-slots')?.props.scrollTarget).toEqual({ id: `native-schedule-slot-${nextDaySlot}`, animated: false })
      expect(screen.byTestID('native-schedule-save')?.props.disabled).toBe(true)
      screen.press(screen.byTestID('native-quote-order')!)
      expect(quotes).toEqual([])
      screen.press(screen.byTestID(`native-schedule-slot-${nextDaySlot}`)!)
      await screen.settle()
      screen.press(screen.byTestID('native-schedule-save')!)
      await screen.waitFor(() => !shown('native-schedule-sheet'), 'saving closes the sheet')
      expect(latestTabBarOptions()).toEqual({ tabBarHidden: false })
      expect(screen.byTestID('native-checkout-time-schedule')?.props.accessibilityState).toEqual({ selected: true })
      screen.press(screen.byTestID('native-checkout-time-schedule')!)
      await screen.waitFor(() => shown('native-schedule-sheet'), 'the saved slot can be edited')
      expect(screen.byTestID('native-schedule-slots')?.props.scrollTarget).toEqual({ id: `native-schedule-slot-${nextDaySlot}`, animated: false })
      screen.press(visibleButton(screen, screen.texts().find(text => text.includes('Dec 5'))!)!)
      await screen.waitFor(() => screen.texts().some(text => text.startsWith('10:30 AM')), 'the original day’s slots return')
      screen.press(visibleButton(screen, screen.texts().find(text => text.startsWith('10:30 AM'))!)!)
      screen.press(screen.byTestID('native-schedule-cancel')!)
      await screen.waitFor(() => !shown('native-schedule-sheet'), 'cancelling leaves the saved time in place')
      expect(latestTabBarOptions()).toEqual({ tabBarHidden: false })

      screen.press(screen.byTestID('native-quote-order')!)
      await screen.waitFor(() => quotes.length === 1, 'the scheduled order is quoted')
      expect(quotes[0]).toMatchObject({ fulfilment: 'pickup', scheduledFor: nextDaySlot })
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a delivered order is rated on its own screen: courier, stars with their words, dishes and a review', async () => {
    const posts: any[] = []
    const rating = {
      business: { name: 'Fixture Kitchen', slug: 'fixture-kitchen', hue: 20 },
      courier: { name: 'Ana' }, orderType: 'DELIVERY', tipCents: 300, currency: 'usd',
      items: [{ id: 11, name: 'Fixture noodles', photo: null }], rated: null as any,
    }
    const screen = mountNativeScreen(await screens(), 'Rate', {
      appURL: origin,
      apiBase: origin,
      params: { code: 'fixture-token' },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'rate-fixture-token', 'tipami.visitor': 'nativeratefixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        expect(path).toBe('/api/orders/track/fixture-token/rating')
        if (request?.method !== 'POST')
          return { data: rating }
        const body = JSON.parse(String(request.body))
        posts.push(body)
        return { data: { ...rating, rated: { stars: body.stars, storeTags: body.storeTags, courier: body.courier, body: body.body } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture noodles'), 'the order to rate loads')
      expect(screen.byTestID('native-rate-submit')?.props.disabled).toBe(true)
      screen.press(screen.byTestID('native-rate-thumb-up')!)
      await screen.settle()
      screen.press(screen.byTestID('native-rate-courier-tag-friendly')!)
      screen.press(screen.byTestID('native-rate-star-5')!)
      await screen.settle()
      screen.press(screen.byTestID('native-rate-store-tag-fresh')!)
      screen.press(screen.byTestID('native-rate-star-2')!)
      await screen.settle()
      // Praise does not follow the rating down.
      expect(screen.byTestID('native-rate-store-tag-cold')?.style.display).not.toBe('none')
      screen.press(screen.byTestID('native-rate-store-tag-cold')!)
      screen.press(screen.byTestID('native-rate-item-down-11')!)
      screen.type(screen.byTestID('native-rate-body')!, ' Arrived lukewarm. ')
      await screen.settle()
      screen.press(screen.byTestID('native-rate-submit')!)
      await screen.waitFor(() => posts.length === 1 && screen.byTestID('native-rate-done')?.style.display !== 'none', 'the rating is sent')
      expect(posts[0]).toEqual({
        stars: 2, storeTags: ['cold'], body: 'Arrived lukewarm.',
        courier: { thumbs: 'up', tags: ['friendly'] }, items: [{ id: 11, rating: -1 }],
      })
      expect(screen.texts()).toEqual(expect.arrayContaining(['★★☆☆☆', 'Friendly service']))
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('checkout ignores a previous buyer’s delayed addresses and clears the entered draft', async () => {
    const firstAddress = { id: 1, label: 'First fixture', line: 'First street', city: 'Los Angeles', postalCode: '90012', verifiedMarket: 'los-angeles' }
    const nextAddress = { ...firstAddress, id: 2, label: 'Second fixture', line: 'Second street' }
    const firstAddresses = Promise.withResolvers<{ data: typeof firstAddress[] }>()
    const stored: Record<string, string> = { 'tipami.visitor': 'nativebuyerfixture' }
    const secureStorage = {
      get: (key: string) => stored[key] ?? null,
      set: (key: string, value: string) => { stored[key] = value },
    }
    const api = createNativeApi({ secureStorage }, origin)
    for (const token of ['second-fixture', 'first-fixture']) {
      await api.saveToken(token)
      await nativeCheckout(api, { secureStorage }, 'a-shop').saveBasket([{
        productId: 1, quantity: 1, modifierIds: [], notes: '', key: 'dish', name: 'Fixture dish', labels: [], unitCents: 1000,
      }])
    }
    let oldRequests = 0
    const screen = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'a-shop' },
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return secureStorage.get(String(args[0]))
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return { data: { business: { name: 'Fixture Kitchen', offersDelivery: true, market: 'los-angeles' } } }
        if (path === '/api/addresses') {
          if (request.headers?.Authorization === 'Bearer first-fixture') {
            oldRequests++
            return firstAddresses.promise
          }
          expect(request.headers?.Authorization).toBe('Bearer second-fixture')
          return { data: [nextAddress] }
        }
        return { data: null }
      },
    })
    const switchBuyer = (token: string) => {
      secureStorage.set(sessionKey, token)
      screen.keepSnapshot(SESSION_SNAPSHOT, { signedIn: true })
    }
    const addressLabel = (address: typeof firstAddress) => `${address.label} · ${address.line}`
    try {
      await screen.waitFor(() => oldRequests === 1, 'first buyer addresses are pending')
      switchBuyer('second-fixture')
      await screen.waitFor(() => screen.texts().includes(addressLabel(nextAddress)), 'second buyer sees their address')
      firstAddresses.resolve({ data: [firstAddress] })
      await screen.settle()
      expect(screen.texts()).toContain(addressLabel(nextAddress))
      expect(screen.texts()).not.toContain(addressLabel(firstAddress))

      const enterAddress = screen.ofType('Pressable').find(node => node.children.some(
        child => typeof child !== 'string' && child.type === 'Text' && child.children.includes('Use another address'),
      ))
      expect(enterAddress).toBeDefined()
      screen.press(enterAddress!)
      screen.type(screen.byTestID('native-address-street')!, 'New typed fixture street')
      const orderNote = () => screen.ofType('TextInput').find(node => node.props.placeholder === 'Note for the whole order')
      const notes = orderNote()
      expect(notes).toBeDefined()
      screen.type(notes!, 'New typed order note')
      await screen.settle()
      expect(screen.byTestID('native-address-street')?.props.value).toBe('New typed fixture street')
      expect(notes?.props.value).toBe('New typed order note')

      switchBuyer('first-fixture')
      await screen.waitFor(() => screen.texts().includes(addressLabel(firstAddress)), 'first buyer returns to their address book')
      expect(screen.byTestID('native-address-street')?.props.value).toBe('')
      expect(orderNote()?.props.value).toBe('')
    }
    finally {
      screen.unmount()
      firstAddresses.resolve({ data: [] })
    }
  }, 30_000)
})

test('the native language preference drives policies, orders, and tracking announcements', async () => {
  const origin = 'https://tipami.example.invalid'
  const compiled = await compileNativeBundle({
    screens: {
      Account: join(process.cwd(), 'resources/native/Account.stx'),
      Orders: join(process.cwd(), 'resources/native/Orders.stx'),
      Track: join(process.cwd(), 'resources/native/Track.stx'),
    },
    initialScreen: 'Account',
    root: process.cwd(),
    minify: true,
  })
  const opened: unknown[] = []
  const account = mountNativeScreen(compiled.code, 'Account', {
    appURL: origin,
    viewportWidth: 320,
    globals: { navigator: { languages: ['fr-CA', 'nl-NL'], language: 'fr-CA' } },
    capabilities: ['browser'],
    api: () => ({ data: null }),
    native(module, method, args) {
      if (module === 'Browser' && method === 'open') {
        opened.push(args[0])
        return { cancelled: true }
      }
    },
  })
  try {
    await account.waitFor(() => account.texts().includes('Gebruiksvoorwaarden'), 'Dutch from the device preference')
    account.press(account.byTestID('native-account-terms')!)
    await account.waitFor(() => opened.length === 1, 'Terms opened in the browser')
    account.press(account.byTestID('native-language-de')!)
    await account.waitFor(() => account.texts().includes('Datenschutzerklärung'), 'German after selecting it in Account')
    account.press(account.byTestID('native-account-privacy')!)
    await account.waitFor(() => opened.length === 2, 'Privacy policy opened in the browser')
    expect(opened).toEqual([`${origin}/nl/terms`, `${origin}/de/privacy`])
    const saved = mountNativeScreen(compiled.code, 'Account', { appURL: origin, snapshots: account.snapshots })
    try {
      await saved.waitFor(() => saved.texts().includes('Datenschutzerklärung'), 'German on relaunch')
    }
    finally {
      saved.unmount()
    }
    const history = mountNativeScreen(compiled.code, 'Orders', {
      appURL: origin,
      apiBase: origin,
      viewportWidth: 320,
      snapshots: account.snapshots,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'mobilelanguagefixture'
      },
      api(path, init) {
        expect(path).toBe('/api/orders/mine')
        expect(init.headers?.['Accept-Language']).toBe('de')
        const restaurant = { businessName: 'Example Kitchen', totalCents: 2399, currency: 'eur', timeZone: 'Europe/Berlin' }
        return { data: [
          { ...restaurant, id: 4, status: 'PENDING', orderType: 'DELIVERY', scheduledFor: '2026-12-01T16:00:00Z' },
          { ...restaurant, id: 3, status: 'SHIPPED', orderType: 'PICKUP', scheduledFor: '2026-12-01T16:15:00Z' },
          { ...restaurant, id: 2, status: 'DELIVERED', orderType: 'TAKEOUT' },
          { ...restaurant, id: 1, status: 'DELIVERED', orderType: 'DINE_IN', placedAt: '2026-07-15 22:30:00' },
        ] }
      },
    })
    try {
      await history.waitFor(() => history.texts().includes('23,99\u00A0€'), 'German market price formatting')
      expect(history.texts()).toContain('Laufende Bestellungen')
      expect(history.texts()).toContain('Bereit zur Abholung')
      expect(history.texts()).toContain('Abholung')
      expect(history.texts()).toEqual(expect.arrayContaining([
        expect.stringMatching(/^Lieferung · Geplante Übergabe an den Kurier .*17:00/),
        expect.stringMatching(/^Abholung geplant für .*17:15/),
      ]))
      expect(history.texts()).toContain('Vor Ort · 16.07.2026')
      history.keepSnapshot('tipami-language', 'nl')
      await history.waitFor(() => history.texts().includes('Lopende bestellingen'), 'the mounted Orders tab updates to Dutch')
      expect(history.texts()).toContain('Example Kitchen')
      expect(history.texts()).toContain('Afhalen')
      expect(history.texts()).toEqual(expect.arrayContaining([
        expect.stringMatching(/^Bezorgen · Geplande overdracht aan de koerier .*17:00/),
        expect.stringMatching(/^Afhalen gepland op .*17:15/),
      ]))
      expect(history.mutationErrors).toEqual([])
    }
    finally {
      history.unmount()
    }
    const announced: string[] = []
    let orderStatus = 'PENDING'
    const tracking = mountNativeScreen(compiled.code, 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: 'a-test-order' },
      snapshots: history.snapshots,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'mobilelanguagefixture'
      },
      craft: { accessibility: { async announce(text: string) { announced.push(text) } } },
      api: () => ({ data: { status: orderStatus, orderType: 'DELIVERY' } }),
    })
    try {
      await tracking.waitFor(() => tracking.texts().includes('Bestelling ontvangen'), 'Dutch buyer tracking')
      orderStatus = 'DELIVERED'
      tracking.press(tracking.byTestID('native-track-scroll')!, 'onRefresh')
      await tracking.waitFor(() => announced.length === 1, 'a tracking change is announced in Dutch')
      expect(announced).toEqual(['Bezorgd'])
    }
    finally {
      tracking.unmount()
    }
    expect(account.mutationErrors).toEqual([])
  }
  finally {
    account.unmount()
  }
}, 90_000)

describe('live native order tracking', () => {
  const origin = 'https://tipami.example.invalid'
  const firstCode = '111111111111111111111111'
  const nextCode = '222222222222222222222222'
  const eventsPath = '/api/orders/tracking/events'
  const changed = 'data: {"channel":"private-order.1.tracking","event":"order:changed"}\n\n'
  let bundle: ReturnType<typeof compileNativeBundle> | undefined

  async function trackingScreen() {
    bundle ??= compileNativeBundle({
      screens: { Track: join(process.cwd(), 'resources/native/Track.stx') },
      initialScreen: 'Track',
      root: process.cwd(),
      minify: true,
    })
    return (await bundle).code
  }

  test('refreshes after private order events and reconnects only while tracking is visible', async () => {
    let orderStatus = 'PENDING'
    const announced: string[] = []
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      craft: { accessibility: { async announce(text: string) { announced.push(text) } } },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api: () => ({ data: { status: orderStatus, orderType: 'DELIVERY', business: { name: 'Fixture Kitchen' } } }),
    })
    const snapshotPath = `GET /api/orders/track/${firstCode}`
    const snapshotCount = () => screen.requests.filter(request => request === snapshotPath).length
    try {
      await screen.waitFor(() => screen.texts().includes('Order received'), 'an initial authorized snapshot loads')
      await screen.waitFor(() => screen.streams.some(stream => stream.open), 'native tracking opens the private order stream')
      await screen.settle()
      const current = screen.streams[0]!
      expect(current.path).toBe(eventsPath)
      expect(screen.headers.find(headers => headers['x-tracking-code'])).toMatchObject({ 'x-tracking-code': firstCode, Accept: 'text/event-stream' })

      const before = snapshotCount()
      current.write('data: {"channel":"private-order.1.tracking","event":"ignored"}\n\n')
      await screen.settle()
      expect(snapshotCount()).toBe(before)
      orderStatus = 'PROCESSING'
      current.write(changed)
      await screen.waitFor(() => screen.texts().includes('Being prepared'), 'an order event refreshes the visible status')

      orderStatus = 'OUT_FOR_DELIVERY'
      current.end()
      await screen.waitFor(() => screen.streams.length === 2 && screen.texts().includes('On the way'), 'reconnect reads through a missed change')
      screen.background()
      await screen.waitFor(() => !screen.streams.some(stream => stream.open), 'backgrounding tracking closes its stream')
      screen.resume()
      await screen.waitFor(() => screen.streams.length === 3 && screen.streams[2]!.open, 'foregrounding tracking reconnects once')

      screen.disappear()
      await screen.waitFor(() => !screen.streams.some(stream => stream.open), 'leaving tracking closes its stream')
      screen.appear()
      await screen.waitFor(() => screen.streams.length === 4 && screen.streams[3]!.open, 'reopening tracking reconnects once')
      orderStatus = 'DELIVERED'
      screen.streams[3]!.write(changed)
      await screen.waitFor(() => screen.texts().includes('Delivered') && !screen.streams.some(stream => stream.open), 'delivery ends the subscription')
      expect(announced).toEqual(['Being prepared', 'On the way', 'Delivered'])
      expect(screen.mutationErrors).toEqual([])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a buyer calls or writes to the courier carrying their order', async () => {
    const opened: string[] = []
    const sent: unknown[] = []
    let lines = [{ id: 1, mine: false, body: 'I am two streets away.', at: '2026-12-03T10:00:00Z' }]
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      craft: { linking: { async openURL(url: string) { opened.push(url) } } },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'thread-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/messages')) {
          if (request?.method === 'POST') {
            sent.push(JSON.parse(String(request.body)))
            lines = [...lines, { id: 2, mine: true, body: 'The gate is open', at: '2026-12-03T10:01:00Z' }]
          }
          return { data: { open: true, messages: lines } }
        }
        return { data: {
          status: 'OUT_FOR_DELIVERY', orderType: 'DELIVERY', business: { name: 'Fixture Kitchen' },
          courier: { name: 'Rosa' },
          handoff: { mine: true, messaging: true, unread: 1, courier: { name: 'Rosa', phone: '+1 (555) 010-0200' } },
        } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Send a message · 1 new'), 'the unread line shows on the courier card')
      screen.press(screen.byTestID('native-track-call')!)
      await screen.settle()
      expect(opened).toEqual(['tel:+15550100200'])
      screen.press(screen.byTestID('native-track-message')!)
      await screen.waitFor(() => screen.texts().includes('I am two streets away.'), 'the thread loads when it opens')
      screen.press(screen.ofType('Pressable').find(node => node.children.some(child => typeof child !== 'string' && child.children.includes('The gate is open')))!)
      await screen.waitFor(() => sent.length === 1, 'a quick reply is sent')
      expect(sent[0]).toEqual({ body: 'The gate is open' })
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a buyer reports a missing item from tracking and sees the outcome', async () => {
    const reports: any[] = []
    let filed: any[] = []
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'issue-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/issues')) {
          if (request?.method === 'POST') {
            reports.push(JSON.parse(String(request.body)))
            const issue = { id: 7, category: 'missing_item', status: 'credit_issued', approvedCents: 450, refundConfirmed: false }
            filed = [issue]
            return { data: issue }
          }
          return { data: filed, canReport: true, reportableItems: [{ id: 31, name: 'Tacos', quantity: 2 }, { id: 32, name: 'Agua fresca', quantity: 1 }], reorderOrderId: null }
        }
        return { data: {
          status: 'DELIVERED', orderType: 'DELIVERY', currency: 'usd', business: { name: 'Fixture Kitchen' },
          items: [{ name: 'Tacos', quantity: 2 }, { name: 'Agua fresca', quantity: 1 }], totalCents: 1800,
        } }
      },
    })
    try {
      await screen.waitFor(() => screen.byTestID('native-track-report') !== undefined && screen.texts().includes('Report an issue'), 'a delivered order offers a report')
      screen.press(screen.byTestID('native-track-report')!)
      await screen.settle()
      const submit = () => screen.byTestID('native-track-issue-submit')!
      expect(submit().props.disabled).toBe(true)
      screen.press(screen.byTestID('native-track-issue-more-31')!)
      screen.press(screen.byTestID('native-track-issue-more-31')!)
      screen.press(screen.byTestID('native-track-issue-more-31')!)
      await screen.waitFor(() => screen.texts().includes('2'), 'the count stops at what was ordered')
      screen.type(screen.byTestID('native-track-issue-details')!, 'Only one taco came')
      await screen.waitFor(() => submit().props.disabled === false, 'an affected item enables the report')
      screen.press(submit())
      await screen.waitFor(() => reports.length === 1, 'the report is filed')
      expect(reports[0]).toEqual({ category: 'missing_item', description: 'Only one taco came', preferCredit: true, affectedItems: [{ orderItemId: 31, quantity: 2 }] })
      await screen.waitFor(() => screen.texts().includes('Missing item · Wallet credit issued · $4.50'), 'the outcome is listed')
      expect(screen.texts()).toContain('We added credit to your Tipami wallet.')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a cancelled receipt refreshes a late card refund failure and keeps the restored wallet amount', async () => {
    const supportTimerId = -2
    let checkSupport: (() => void) | undefined
    let status = 'refunded'
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      globals: {
        setTimeout(callback: () => void, delay: number) {
          if (delay !== 60_000)
            return setTimeout(callback, delay)
          checkSupport = callback
          return supportTimerId
        },
        clearTimeout(timer: ReturnType<typeof setTimeout> | typeof supportTimerId) {
          if (timer === supportTimerId)
            checkSupport = undefined
          else
            clearTimeout(timer)
        },
      },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api(path) {
        if (path.endsWith('/issues')) {
          return { data: [{ id: 7, category: 'missing_item', status, approvedCents: 450, walletRestoredCents: 125, refundConfirmed: status === 'refunded' }], canReport: false }
        }
        return { data: { status: 'CANCELLED', orderType: 'DELIVERY', currency: 'eur', handoff: { mine: true } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Missing item · Refund issued · €4.50') && Boolean(checkSupport), 'the cancelled receipt shows its confirmed refund and schedules a support check')
      status = 'refund_settlement_review'
      checkSupport!()
      await screen.waitFor(() => screen.texts().includes('Missing item · Your card refund failed and is under review'), 'the receipt changes to settlement review while open')
      expect(screen.texts()).toContain('Card refund amount · €3.25')
      expect(screen.texts()).toContain('Returned to your wallet · €1.25')
      expect(screen.texts()).not.toContain('Missing item · Refund issued · €4.50')

      screen.background()
      await screen.waitFor(() => !checkSupport, 'the background receipt stops polling support')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('a buyer adds food and a tip to a placed order from tracking, paying a paid order separately', async () => {
    const quotes: any[] = []
    const made: any[] = []
    const opened: any[] = []
    const pendingTip = Promise.withResolvers<object>()
    let confirmed = 0
    let paid = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'change-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      capabilities: ['browser'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Browser' && method === 'open') {
          opened.push(args)
          return { cancelled: false }
        }
      },
      api(path, request) {
        if (path.endsWith('/issues'))
          return { data: [], canReport: false, reportableItems: [] }
        if (path.endsWith('/menu')) {
          return { data: { business: { slug: 'fixture-kitchen' }, sections: [{ name: 'Mains', items: [
            { id: 5, name: 'Elote', priceCents: 450, availableAtMenuTime: true, groups: [] },
            { id: 6, name: 'Taco plate', priceCents: 900, availableAtMenuTime: true, groups: [{ id: 1, name: 'Filling', min: 1, max: 1, options: [{ id: 2, name: 'Beef', priceDeltaCents: 0, isDefault: false }] }] },
          ] }] } }
        }
        if (path.endsWith('/adjustments/quote')) {
          const body = JSON.parse(String(request.body))
          quotes.push(body)
          const amountCents = body.kind === 'tip' ? body.tipCents : 450 * body.lines[0].quantity
          return { data: { kind: body.kind, amountCents, needsPayment: paid, pricing: { totalCents: 1800 + amountCents }, currency: 'usd', arrival: null } }
        }
        if (path.endsWith('/adjustments/chg-2/native'))
          return { data: { state: 'payment', path: '/payment/native#grantfixture.' + 'a'.repeat(43) } }
        if (path.endsWith('/adjustments/chg-2/confirm')) {
          confirmed += 1
          return { data: { ok: true } }
        }
        if (path.endsWith('/adjustments')) {
          if (request?.method === 'POST') {
            const body = JSON.parse(String(request.body))
            made.push(body)
            if (paid)
              return pendingTip.promise
            return { data: { adjustment: { id: 'chg-' + made.length, kind: body.kind, amountCents: body.expectedCents, status: paid ? 'pending' : 'applied', needsPayment: paid }, quote: {} } }
          }
          return { data: { paid, tipCents: 0, subtotalCents: 2000, totalCents: 1800, currency: 'usd', market: 'los-angeles', changes: {}, adjustments: [] } }
        }
        return { data: {
          status: 'PROCESSING', orderType: 'DELIVERY', currency: 'usd', business: { name: path.endsWith(nextCode) ? 'Replacement Kitchen' : 'Fixture Kitchen', slug: 'fixture-kitchen' },
          items: [{ name: 'Tacos', quantity: 2 }], totalCents: 1800, changes: { items: true, tip: true, priority: false, address: false },
        } }
      },
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-change-items')), 'a change the server allows is offered')
      expect(screen.byTestID('native-track-change-priority')).toBeFalsy()
      await screen.settle()
      screen.press(screen.byTestID('native-track-change-items')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-change-more-5')), 'the menu lists what can be added')
      // A dish that needs a choice first is not offered here.
      expect(screen.byTestID('native-track-change-more-6')).toBeFalsy()
      expect(screen.byTestID('native-track-change-confirm')?.props.disabled).toBe(true)
      screen.press(screen.byTestID('native-track-change-more-5')!)
      await screen.waitFor(() => screen.texts().includes('New total · $22.50'), 'the addition is priced')
      expect(quotes.at(-1)).toEqual({ kind: 'items', lines: [{ productId: 5, quantity: 1, modifierIds: [], notes: '' }] })
      expect(screen.texts()).toContain('You have not paid yet, so this is added to what you pay.')
      screen.press(screen.byTestID('native-track-change-confirm')!)
      await screen.waitFor(() => screen.texts().includes('Your order was updated.'), 'an unpaid order changes at once')
      expect(made[0]).toMatchObject({ kind: 'items', expectedCents: 450 })
      expect(opened).toEqual([])

      paid = true
      await screen.settle()
      screen.press(screen.byTestID('native-track-change-tip')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-change-tip-15')), 'tip presets are offered')
      screen.press(screen.byTestID('native-track-change-tip-15')!)
      await screen.waitFor(() => screen.texts().includes('Add $3.00'), 'the tip is priced')
      expect(screen.texts()).toContain('Your order is already paid, so this is a separate payment.')
      screen.press(screen.byTestID('native-track-change-confirm')!)
      await screen.waitFor(() => made.length === 2, 'the tip submission is in flight')
      expect(screen.byTestID('native-track-change-items')?.props.disabled).toBe(true)
      expect(screen.byTestID('native-track-change-tip-amount')?.props.editable).toBe(false)
      expect(screen.byTestID('native-track-change-confirm')?.props.disabled).toBe(true)
      screen.press(screen.byTestID('native-track-change-confirm')!)
      expect(made).toHaveLength(2)
      pendingTip.resolve({ data: { adjustment: { id: 'chg-2', needsPayment: true } } })
      await screen.waitFor(() => confirmed === 1, 'the separate charge is confirmed with the server')
      expect(opened).toHaveLength(1)
      expect(String(opened[0][0])).toBe(`${origin}/payment/native#grantfixture.${'a'.repeat(43)}`)
      expect(opened[0][1]).toMatchObject({ mode: 'auth', callbackScheme: 'tipami' })
      await screen.waitFor(() => screen.texts().includes('Your order was updated.'), 'the paid tip is reported')

      await screen.settle()
      screen.press(screen.byTestID('native-track-change-tip')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-change-tip-15')), 'another tip can be drafted')
      screen.press(screen.byTestID('native-track-change-tip-15')!)
      await screen.waitFor(() => screen.texts().includes('Add $3.00'), 'the original order has an open quote')
      screen.newParams({ code: nextCode })
      await screen.waitFor(() => screen.texts().includes('Replacement Kitchen'), 'the replacement order is loaded')
      await screen.settle()
      expect(screen.byTestID('native-track-change-panel')?.style?.display).toBe('none')
      expect(screen.byTestID('native-track-change-confirm')?.props.disabled).toBe(true)
      expect(screen.texts()).not.toContain('Add $3.00')
      expect(made).toHaveLength(2)
    }
    finally {
      pendingTip.resolve({})
      screen.unmount()
    }
  }, 30_000)

  test.each([
    ['closing the browser', false],
    ['a browser error', true],
  ] as const)('resumes the same saved adjustment after %s', async (_reason, browserError) => {
    const requests: string[] = []
    let paid = false
    let browserOpens = 0
    const changeId = 'a6380092-7599-4069-a4f0-4311aeec2a52'
    const sessionKey = `tipami.session:${origin}`
    const secureStorage: Record<string, string> = { [sessionKey]: 'resume-change-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' }
    const mount = async () => mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      sessionTokenKey: sessionKey,
      secureStorage,
      capabilities: ['browser'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return secureStorage[String(args[0])] ?? null
        if (module === 'Browser' && method === 'open') {
          browserOpens += 1
          paid = browserOpens === 2
          return { cancelled: !paid, ...(browserError ? { error: 'Native browser failed' } : {}) }
        }
      },
      api(path, request) {
        if (request?.method === 'POST')
          requests.push(path)
        if (path.endsWith('/native'))
          return { data: { state: 'payment', path: '/payment/native#grantfixture.' + 'a'.repeat(43) } }
        if (path.endsWith('/confirm'))
          return paid ? { data: { ok: true } } : status(422, { message: 'The saved adjustment has not been paid.' })
        return { data: {
          status: 'PROCESSING', orderType: 'DELIVERY', currency: 'usd', business: { name: 'Fixture Kitchen' },
          pendingChanges: paid ? [] : [{ id: changeId, kind: 'tip', amountCents: 300 }],
        } }
      },
    })
    const testID = `native-track-resume-change-${changeId}`
    const first = await mount()
    try {
      await first.waitFor(() => Boolean(first.byTestID(testID)), 'the saved change can be resumed')
      expect(first.texts()).toContain('Tip for your courier · $3.00')
      expect(first.texts()).toContain('Resume payment')
      await first.settle()
      first.press(first.byTestID(testID)!)
      const notice = browserError ? 'Payment could not open. Select Resume payment to try again.' : 'That payment is not confirmed yet.'
      await first.waitFor(() => first.texts().some(text => text.startsWith(notice)), 'the saved payment reports why it needs attention')
      expect(first.byTestID(testID)).toBeTruthy()
    }
    finally {
      first.unmount()
    }

    const relaunched = await mount()
    try {
      await relaunched.waitFor(() => Boolean(relaunched.byTestID(testID)), 'the same change can be paid after relaunch')
      await relaunched.settle()
      relaunched.press(relaunched.byTestID(testID)!)
      await relaunched.waitFor(() => relaunched.texts().includes('Your order was updated.') && !relaunched.byTestID(testID), 'confirmed payment removes the saved change')
      const path = `/api/orders/track/${firstCode}/adjustments/${changeId}`
      expect(requests).toEqual([`${path}/native`, `${path}/confirm`, `${path}/native`, `${path}/confirm`])
    }
    finally {
      relaunched.unmount()
    }
  }, 30_000)

  test('a buyer adds a photo for the courier from tracking and can take it back', async () => {
    const uploads: any[] = []
    const removed: string[] = []
    let photos: Array<{ id: string, url: string, kind: string }> = []
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      sessionTokenKey: `tipami.session:${origin}`,
      secureStorage: { [`tipami.session:${origin}`]: 'photo-buyer-fixture', 'tipami.visitor': 'nativetrackingfixture' },
      capabilities: ['files'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Files' && method === 'pickImage')
          return { path: '/tmp/door.jpg', name: 'door.jpg', type: 'image/jpeg', size: 2048, source: (args[0] as any).source }
      },
      api(path, request) {
        if (path.endsWith('/issues'))
          return { data: [], canReport: false, reportableItems: [] }
        if (path.endsWith('/photos') && request?.method === 'POST') {
          uploads.push(request.body)
          photos = [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', url: '/api/order-photos/aaaa', kind: 'instruction' }]
          return status(201, { data: photos[0] })
        }
        if (path.includes('/photos/') && request?.method === 'DELETE') {
          removed.push(path.split('/').pop()!)
          photos = []
          return { data: { id: removed.at(-1) } }
        }
        return { data: {
          status: 'PROCESSING', orderType: 'DELIVERY', currency: 'usd', business: { name: 'Fixture Kitchen' },
          deliveryAddress: '1 Fixture St', delivery: { dropoffOption: 'door', instructions: '', phone: '', editable: true },
          handoff: { photos: { instruction: photos, dish: [], dropoff: null } }, items: [], totalCents: 1800,
        } }
      },
    })
    const shown = (id: string) => screen.byTestID(id)?.style.display !== 'none'
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-photo-camera')) && shown('native-track-photos'), 'photos for the courier are offered')
      await screen.settle()
      screen.press(screen.byTestID('native-track-photo-camera')!)
      await screen.waitFor(() => uploads.length === 1, 'the photo is sent')
      const form = uploads[0]
      expect(form.get('kind')).toBe('instruction')
      expect(form.get('photo')).toMatchObject({ path: '/tmp/door.jpg', type: 'image/jpeg' })
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-photo-remove-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')), 'the photo is listed')
      expect(screen.ofType('Image').some(node => node.props.source?.uri === 'file:///tmp/door.jpg')).toBe(true)

      screen.press(screen.byTestID('native-track-photo-remove-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')!)
      await screen.waitFor(() => removed.length === 1 && !screen.byTestID('native-track-photo-remove-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 'the photo is taken back')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('discards delayed snapshots from a previous tracking code', async () => {
    const stale = Promise.withResolvers<{ data: object }>()
    const first = { business: { name: 'Previous fixture kitchen' }, status: 'PENDING', orderType: 'DELIVERY' }
    const next = { ...first, business: { name: 'Current fixture kitchen' } }
    let delayFirst = false
    let firstStarted = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api(path) {
        if (path.endsWith(firstCode)) {
          if (delayFirst) {
            firstStarted = true
            return stale.promise
          }
          return { data: first }
        }
        expect(path).toBe(`/api/orders/track/${nextCode}`)
        return { data: next }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes(first.business.name) && screen.streams.length === 1, 'the first tracking link is visible and subscribed')
      await screen.settle()
      delayFirst = true
      screen.streams[0]!.write(changed)
      await screen.waitFor(() => firstStarted, 'the old snapshot is still in flight')
      screen.newParams({ code: nextCode })
      await screen.waitFor(() => screen.texts().includes(next.business.name) && screen.streams.length === 2, 'the replacement link is visible and subscribed')
      expect(screen.streams[0]!.open).toBe(false)
      expect(screen.headers.filter(headers => headers['x-tracking-code']).map(headers => headers['x-tracking-code'])).toEqual([firstCode, nextCode])

      stale.resolve({ data: first })
      await screen.settle()
      expect(screen.texts()).toContain(next.business.name)
      expect(screen.texts()).not.toContain(first.business.name)
      expect(screen.streams[1]!.open).toBe(true)
    }
    finally {
      stale.resolve({ data: first })
      screen.unmount()
    }
    expect(screen.streams.some(stream => stream.open)).toBe(false)
  }, 30_000)

  test('shows a pull-to-refresh failure when an automatic update is already in flight', async () => {
    const pending = Promise.withResolvers<{ data: object }>()
    const snapshot = { data: { status: 'PENDING', orderType: 'PICKUP', business: { name: 'Fixture Kitchen' } } }
    let automaticStarted = false
    let pauseAutomatic = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api() {
        if (!pauseAutomatic)
          return snapshot
        if (automaticStarted)
          return status(503)
        automaticStarted = true
        return pending.promise
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Fixture Kitchen') && screen.streams[0]?.open === true, 'the tracker is visible and subscribed')
      await screen.settle()
      pauseAutomatic = true
      screen.streams[0]!.write(changed)
      await screen.waitFor(() => automaticStarted, 'an automatic snapshot is pending')
      expect(screen.byTestID('native-track-scroll')?.props.refreshing).toBe(false)
      screen.press(screen.byTestID('native-track-scroll')!, 'onRefresh')
      await screen.waitFor(() => screen.byTestID('native-track-scroll')?.props.refreshing === true, 'the pending user refresh shows progress')
      pending.resolve(snapshot)
      await screen.waitFor(() => screen.texts().includes('Could not load tracking details.'), 'the manual refresh failure is visible')
      expect(screen.texts()).toContain('Fixture Kitchen')
      expect(screen.byTestID('native-track-scroll')?.props.refreshing).toBe(false)
    }
    finally {
      pending.resolve(snapshot)
      screen.unmount()
    }
  }, 30_000)

  test('checks for order changes while the screen is visible on a host without streaming', async () => {
    const timerId = -1
    let poll: (() => void) | undefined
    let orderStatus = 'PENDING'
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['fetch'],
      globals: {
        setTimeout(handler: () => void, delay: number) {
          if (delay !== 15_000)
            return setTimeout(handler, delay)
          poll = handler
          return timerId
        },
        clearTimeout(timer: ReturnType<typeof setTimeout> | typeof timerId) {
          if (timer === timerId)
            poll = undefined
          else
            clearTimeout(timer)
        },
      },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api: () => ({ data: { status: orderStatus, orderType: 'DELIVERY' } }),
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Order received') && Boolean(poll), 'tracking schedules a snapshot check')
      orderStatus = 'PROCESSING'
      poll!()
      await screen.waitFor(() => screen.texts().includes('Being prepared') && Boolean(poll), 'the scheduled check updates the visible status')
      screen.background()
      await screen.waitFor(() => !poll, 'backgrounding cancels the scheduled check')

      screen.resume()
      await screen.waitFor(() => Boolean(poll), 'foregrounding schedules the next check')
      orderStatus = 'DELIVERED'
      poll!()
      await screen.waitFor(() => screen.texts().includes('Delivered') && !poll, 'a completed order stops the scheduled checks')
      expect(screen.streams).toEqual([])
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('loads a warm deep link opened while the host is transiently inactive', async () => {
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      platform: 'android',
      // Warm singleTask Android links run onPause (inactive) -> onNewIntent -> onResume.
      initialAppState: 'inactive' as 'active',
      params: { code: firstCode },
      capabilities: ['eventStream'],
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get' && args[0] === 'tipami.visitor')
          return 'nativetrackingfixture'
      },
      api: () => ({ data: { status: 'DELIVERED', orderType: 'DELIVERY', business: { name: 'Fixture Kitchen' } } }),
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Delivered'), 'tracking loads during an inactive warm-link handoff')
      screen.background()
      await screen.waitFor(() => !screen.streams.some(stream => stream.open), 'backgrounding still stops tracking')
    }
    finally {
      screen.unmount()
    }
  }, 30_000)

  test('edits an owned delivery and keeps saved instructions when an older snapshot arrives', async () => {
    const old = {
      orderType: 'DELIVERY', status: 'SHIPPED', totalCents: 2411,
      deliveryAddress: '10 Market Square, Wuppertal',
      delivery: { dropoffOption: 'door', instructions: 'Ring at the courtyard gate', phone: '', editable: true },
    }
    const updated = { ...old, delivery: { ...old.delivery, dropoffOption: 'hand', instructions: 'Meet me in the courtyard', phone: '+12025550110' } }
    const stale = Promise.withResolvers<{ data: object }>()
    const fresh = Promise.withResolvers<{ data: object }>()
    const locked = Promise.withResolvers<ReturnType<typeof status>>()
    const writes: unknown[] = []
    const announced: string[] = []
    let deferRead = false
    let readingOld = false
    let followingReadStarted = false
    let lockReadStarted = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      craft: { accessibility: { async announce(text: string) { announced.push(text) } } },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get') {
          if (args[0] === 'tipami.visitor')
            return 'nativetrackingfixture'
          if (args[0] === `tipami.session:${origin}`)
            return 'fixture-buyer-bearer'
        }
      },
      api(path, request) {
        if (path.endsWith('/delivery')) {
          expect(path).toBe(`/api/orders/track/${firstCode}/delivery`)
          expect(request.method).toBe('POST')
          expect(request.headers?.Authorization).toBe('Bearer fixture-buyer-bearer')
          writes.push(JSON.parse(String(request.body)))
          if (writes.length === 3)
            return status(409)
          return writes.length === 1 ? status(503) : { data: updated }
        }
        if (path.endsWith(nextCode)) {
          return { data: { ...old, delivery: { ...old.delivery, editable: false, instructions: '', phone: '' } } }
        }
        if (deferRead && !readingOld) {
          readingOld = true
          return stale.promise
        }
        if (writes.length === 3) {
          lockReadStarted = true
          return locked.promise
        }
        if (writes.length === 2) {
          followingReadStarted = true
          return fresh.promise
        }
        return { data: old }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes(old.deliveryAddress) && screen.streams[0]?.open === true, 'the buyer sees the delivery summary')
      expect(screen.texts()).toContain(old.delivery.instructions)
      expect(screen.byTestID('native-track-edit-delivery')).toBeDefined()
      screen.background()
      await screen.waitFor(() => !screen.streams[0]!.open, 'the owner snapshot is no longer active')
      screen.newParams({ code: firstCode, edit: 'delivery' })
      screen.resume()
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-delivery-instructions')), 'the delivery editor opens')
      screen.press(screen.byTestID('native-track-dropoff-hand')!)
      screen.type(screen.byTestID('native-track-delivery-instructions')!, updated.delivery.instructions)
      screen.type(screen.byTestID('native-track-delivery-phone')!, updated.delivery.phone)
      screen.press(screen.byTestID('native-track-save-delivery')!)
      await screen.waitFor(() => screen.texts().includes('That could not be saved. Try again.'), 'a failed save leaves editing available')

      deferRead = true
      screen.streams.find(stream => stream.open)!.write(changed)
      await screen.waitFor(() => readingOld, 'a tracking read from before the save is pending')
      screen.press(screen.byTestID('native-track-save-delivery')!)
      await screen.waitFor(() => screen.texts().includes(updated.delivery.instructions), 'the saved delivery summary is visible')
      expect(writes).toEqual(Array.from({ length: 2 }, () => ({ dropoffOption: 'hand', deliveryInstructions: updated.delivery.instructions, contactPhone: updated.delivery.phone })))

      stale.resolve({ data: old })
      await screen.waitFor(() => followingReadStarted, 'the refresh after the stale reply is pending')
      expect(screen.texts()).toContain(updated.delivery.instructions)
      expect(screen.texts()).toContain(updated.delivery.phone)
      expect(screen.texts()).not.toContain(old.delivery.instructions)
      fresh.resolve({ data: updated })
      await screen.settle()

      screen.press(screen.byTestID('native-track-edit-delivery')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-save-delivery')), 'the buyer can reopen the editor')
      screen.press(screen.byTestID('native-track-save-delivery')!)
      await screen.waitFor(() => lockReadStarted && screen.texts().includes('These details can no longer be changed for this order.'), 'the delivery locks while the follow-up is pending')
      expect(screen.byTestID('native-track-save-delivery')).toBeUndefined()
      expect(announced).toEqual(['That could not be saved. Try again.', 'Saved', 'These details can no longer be changed for this order.'])
      locked.resolve(status(503))
      await screen.settle()
      expect(screen.byTestID('native-track-save-delivery')).toBeUndefined()

      screen.newParams({ code: nextCode, edit: 'delivery' })
      await screen.waitFor(() => screen.streams.length === 3 && screen.texts().includes(old.deliveryAddress), 'a shared link shows the public delivery summary')
      expect(screen.byTestID('native-track-edit-delivery')).toBeUndefined()
      expect(screen.byTestID('native-track-delivery-instructions')).toBeUndefined()
      expect(screen.texts()).not.toContain(updated.delivery.instructions)
      expect(screen.texts()).not.toContain(updated.delivery.phone)
    }
    finally {
      stale.resolve({ data: old })
      fresh.resolve({ data: updated })
      locked.resolve(status(503))
      screen.unmount()
    }
  }, 30_000)

  test('does not submit an old buyer’s delivery draft after the secure session changes', async () => {
    const sessionKey = `tipami.session:${origin}`
    const privateDetails = { dropoffOption: 'door', instructions: 'Private handoff instructions', phone: '+12025550110', editable: true }
    const snapshot = { status: 'PROCESSING', orderType: 'DELIVERY', delivery: privateDetails, deliveryAddress: '10 Market Square' }
    const publicSnapshot = { ...snapshot, delivery: { ...privateDetails, instructions: '', phone: '', editable: false } }
    const stale = Promise.withResolvers<{ data: typeof snapshot }>()
    const mutations: string[] = []
    let delayOld = false
    let oldReadStarted = false
    let newReadStarted = false
    const screen = mountNativeScreen(await trackingScreen(), 'Track', {
      appURL: origin,
      apiBase: origin,
      params: { code: firstCode },
      capabilities: ['eventStream'],
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'initial-tracking-buyer', 'tipami.visitor': 'nativetrackingfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/delivery')) {
          mutations.push(request.headers?.Authorization ?? '')
          return status(409)
        }
        if (request.headers?.Authorization !== 'Bearer initial-tracking-buyer') {
          newReadStarted = true
          return { data: publicSnapshot }
        }
        if (delayOld) {
          oldReadStarted = true
          return stale.promise
        }
        return { data: snapshot }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes(privateDetails.instructions) && screen.streams[0]?.open === true, 'the buyer owns the delivery')
      await screen.settle()
      screen.press(screen.byTestID('native-track-edit-delivery')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-track-save-delivery')), 'the buyer has an open editor')
      delayOld = true
      screen.streams[0]!.write(changed)
      await screen.waitFor(() => oldReadStarted, 'the initial buyer has an outstanding read')

      screen.setSessionToken('next-tracking-buyer')
      screen.press(screen.byTestID('native-track-save-delivery')!)
      await screen.waitFor(() => newReadStarted && !screen.byTestID('native-track-save-delivery'), 'the new buyer receives the shared tracking view')
      stale.resolve({ data: snapshot })
      await screen.settle()
      expect(mutations).toEqual([])
      expect(screen.texts()).not.toContain(privateDetails.instructions)
      expect(screen.texts()).not.toContain(privateDetails.phone)
      expect(screen.byTestID('native-track-edit-delivery')).toBeUndefined()
    }
    finally {
      stale.resolve({ data: snapshot })
      screen.unmount()
    }
  }, 30_000)
})

test('tracking and account actions keep readable button labels in both native themes', async () => {
  const origin = 'https://tipami.example.invalid'
  const { code } = await compileNativeBundle({
    screens: Object.fromEntries(['Track', 'Account', 'Orders'].map(name => [name, join(process.cwd(), 'resources/native', `${name}.stx`)])),
    initialScreen: 'Track',
    root: process.cwd(),
    minify: true,
  })
  type Color = { rgb: number[], opacity: number }
  function parseColor(hex: string): Color {
    const pairs = /^#([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})?$/i.exec(hex)
    if (!pairs)
      throw new Error(`Unexpected native color ${hex}`)
    return {
      rgb: pairs.slice(1, 4).map(pair => Number.parseInt(pair!, 16) / 255),
      opacity: Number.parseInt(pairs[4] ?? 'ff', 16) / 255,
    }
  }
  function composite(color: Color, underneath: Color): Color {
    return { rgb: color.rgb.map((channel, index) => channel * color.opacity + underneath.rgb[index]! * (1 - color.opacity)), opacity: 1 }
  }
  function paintedBackground(node: NativeNode, parents: Map<string, NativeNode>): Color {
    const paint = node.style.backgroundColor
    const color = paint && paint !== 'transparent' ? parseColor(paint) : null
    if (color?.opacity === 1)
      return color
    const parent = parents.get(node.id)
    if (!parent)
      throw new Error('The native action needs a rendered backdrop')
    const underneath = paintedBackground(parent, parents)
    return color ? composite(color, underneath) : underneath
  }
  function luminance({ rgb }: Color): number {
    const linear = rgb.map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
    return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
  }

  const restaurant = 'Demo Kitchen'
  const shopper = 'Synthetic shopper'
  const order = { id: 1, status: 'PENDING', orderType: 'PICKUP', businessName: restaurant, canPay: true, trackingToken: 'sandbox-order' }
  const cases = [
    { name: 'Track', labels: ['Order more'] },
    { name: 'Account', labels: ['Sign out', 'Use device language'] },
    { name: 'Orders', labels: ['Track order'] },
  ]
  for (const colorScheme of ['light', 'dark'] as const) {
    for (const { name, labels } of cases) {
      const screen = mountNativeScreen(code, name, {
        appURL: origin,
        apiBase: origin,
        params: { code: 'sandbox-order' },
        secureStorage: { [`tipami.session:${origin}`]: 'contrast-fixture-token', 'tipami.visitor': 'nativecontrastfixture' },
        viewportWidth: 320,
        colorScheme,
        native(module, method, args) {
          if (module === 'SecureStorage' && method === 'get')
            return screen.secureStorage[String(args[0])] ?? null
        },
        api(path) {
          if (path === '/api/me')
            return { data: { user: { name: shopper } } }
          if (path === '/api/orders/mine')
            return { data: [order, { ...order, id: 2, canPay: false }] }
          return { data: { ...order, business: { name: restaurant, slug: 'demo-kitchen' } } }
        },
      })
      try {
        await screen.waitFor(() => screen.texts().includes(name === 'Account' ? shopper : restaurant), `${name} loads its visible content`)
        for (const label of labels) {
          const buttons = () => screen.ofType('Pressable').filter(button => button.style.display !== 'none'
            && button.children.some(child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label)))
          const count = name === 'Orders' ? 2 : 1
          await screen.waitFor(() => buttons().length === count, `${name} renders ${label} in ${colorScheme}`)
          const actions = buttons()
          const parents = new Map<string, NativeNode>()
          for (const parent of screen.all()) {
            for (const child of parent.children) {
              if (typeof child !== 'string')
                parents.set(child.id, parent)
            }
          }
          expect(new Set(actions.map(button => button.style.backgroundColor)).size).toBe(count)
          for (const button of actions) {
            const text = button.children.find(child => typeof child !== 'string' && child.type === 'Text')
            if (!text || typeof text === 'string')
              throw new Error(`Missing rendered label for ${label}`)
            const backdrop = paintedBackground(button, parents)
            const background = luminance(backdrop)
            const foreground = luminance(composite(parseColor(text.style.color), backdrop))
            if (name === 'Track')
              expect(background < 0.5).toBe(colorScheme === 'dark')
            expect((Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05)).toBeGreaterThanOrEqual(4.5)
          }
          if (name === 'Track') {
            screen.press(actions[0]!)
            await screen.waitFor(() => screen.opened.length > 0, 'Order more opens the tracked restaurant')
            expect(screen.opened).toEqual(['/places/demo-kitchen'])
          }
        }
      }
      finally {
        screen.unmount()
      }
    }
  }
}, 60_000)

test('mobile builds use the configured app URL and default to the hosted storefront', () => {
  const cases = [
    { input: undefined, expected: 'https://tipami.org/' },
    { input: 'https://tipami.example.invalid', expected: 'https://tipami.example.invalid/' },
    { input: 'http://localhost:47217', expected: 'http://localhost:47217/' },
    { input: 'tipami.localhost', expected: 'https://tipami.localhost/' },
  ]
  for (const { input, expected } of cases) {
    const env = { ...process.env }
    if (input === undefined)
      delete env.APP_URL
    else
      env.APP_URL = input

    const result = Bun.spawnSync([
      process.execPath,
      '--no-env-file',
      '-e',
      "import mobile from './config/mobile.ts'; console.log(JSON.stringify([mobile.ios.url, mobile.android.url]))",
    ], { env })
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toEqual([expected, expected])
  }
})

test('the offline fallback contains its stylesheet and each language without external files', async () => {
  const rendered = await renderMobileFallback()
  const retryLabels = { en: 'Try again', de: 'Erneut versuchen', nl: 'Opnieuw proberen' }

  for (const locale of site.i18n.locales) {
    expect(rendered).toContain(`<section id="${locale}" lang="${locale}"`)
    expect(rendered).toContain(`href="#${locale}"`)
    const section = rendered.split(`<section id="${locale}"`)[1]?.split('</section>', 1)[0]
    expect(section).toContain(`href="/.craft/retry">${retryLabels[locale]}</a>`)
  }

  expect(rendered).toContain('.offline-language:not([data-default]):not(:target)')
  expect(rendered).not.toContain('<link')
  expect(rendered).not.toContain('<script')
  expect(rendered).toBe(await Bun.file(mobileFallbackPage).text())
})

test('the platform icon uses the shared Tipami artwork', async () => {
  const icon = await renderMobileAppIcon()
  expect(icon.equals(await Bun.file(mobileAppIcon).bytes())).toBe(true)
  // The website's home screen icon is the same artwork, at the size iOS asks for.
  expect((await renderMobileAppIcon(180)).equals(await Bun.file(touchIcon).bytes())).toBe(true)
})

test('the mark is one shape in every file that carries it', async () => {
  const files = ['tipami.svg', 'tipami-mark.svg', 'tipami-app.svg']
  const shapes = await Promise.all(files.map(async (file) => {
    const svg = await Bun.file(new URL(`../../public/images/logos/${file}`, import.meta.url)).text()
    return /fill-rule="evenodd" d="([^"]+)"/.exec(svg)?.[1]
  }))

  // Redrawn in one and not the others, the app, the tab and the header would stop matching.
  expect(shapes[0]).toBeTruthy()
  expect(new Set(shapes).size).toBe(1)
})

describe('the native activity feed and profile', () => {
  const origin = 'https://tipami.example.invalid'
  const review = {
    id: 'review-7',
    kind: 'review',
    at: '2026-11-20 09:30:00',
    person: { name: 'Maya Okafor', initials: 'MO', hue: 20, handle: 'maya-okafor-abc123' },
    place: { slug: 'fog-and-filter', name: 'Fog & Filter', type: 'cafe', cuisine: 'Coffee', city: 'Santa Monica', hue: 1, hueEnd: 39, icon: 'coffee-01', photo: '', photoSrcset: '', photoBlur: '' },
    rating: 4,
    excerpt: 'A flat white that tastes of coffee.',
    truncated: false,
    verified: false,
    photos: [],
    helpfulCount: 0,
    list: null,
  }
  const profile = {
    handle: 'maya-okafor-abc123',
    name: 'Maya Okafor',
    initials: 'MO',
    hue: 20,
    bio: 'Eats late.',
    city: 'Santa Monica',
    joinedAt: '2026-03-02 10:00:00',
    isPublic: true,
    showsSaved: false,
    isMe: false,
    isFollowing: false,
    counts: { reviews: 1, photos: 0, followers: 3, following: 0, lists: 0 },
    ratings: [0, 1, 0, 0, 0],
    lists: [],
    saved: [],
  }

  /**
   * The pressable on screen whose own text children include `label`. A button
   * is hidden by the wrapper around it, so "on screen" is asked of every
   * ancestor and not only of the pressable.
   */
  function pressableWith(screen: ReturnType<typeof mountNativeScreen>, label: string) {
    const parents = new Map<string, NativeNode>()
    for (const parent of screen.all()) {
      for (const child of parent.children) {
        if (typeof child !== 'string')
          parents.set(child.id, parent)
      }
    }
    const shown = (node: NativeNode | undefined): boolean => !node || (node.style.display !== 'none' && shown(parents.get(node.id)))
    return screen.ofType('Pressable').find(node => shown(node)
      && node.children.some(child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label)))
  }

  test('Home shows who reviewed where and opens their profile', async () => {
    const { code } = await compileNativeBundle({
      screens: { Home: join(process.cwd(), 'resources/native/Home.stx') },
      initialScreen: 'Home',
      root: process.cwd(),
    })
    const screen = mountNativeScreen(code, 'Home', {
      appURL: origin,
      apiBase: origin,
      api(path) {
        if (path.startsWith('/api/activity?'))
          return { data: { items: [review], nextOffset: null } }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Maya Okafor'), 'Home lists the reviewer')
      expect(screen.texts()).toContain('A flat white that tastes of coffee.')
      expect(screen.texts().some(text => text.startsWith('wrote a review for Fog & Filter'))).toBe(true)
      expect(screen.requests.some(request => request.startsWith('GET /api/activity?region=los-angeles'))).toBe(true)

      const entry = screen.all().find(node => node.props.testID === 'native-home-activity')!
      const author = entry.children.find(child => typeof child !== 'string' && child.type === 'Pressable') as NativeNode
      screen.press(author)
      await screen.waitFor(() => screen.opened.length === 1, 'a tap on the reviewer opens their profile')
      expect(screen.opened[0]).toBe('/people/maya-okafor-abc123')
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a profile shows the person and their reviews, and following asks a guest to sign in', async () => {
    const { code } = await compileNativeBundle({
      screens: { Person: join(process.cwd(), 'resources/native/Person.stx') },
      initialScreen: 'Person',
      root: process.cwd(),
    })
    const screen = mountNativeScreen(code, 'Person', {
      appURL: origin,
      apiBase: origin,
      params: { handle: 'maya-okafor-abc123' },
      api(path, request) {
        expect(path).toStartWith('/api/people/maya-okafor-abc123')
        // Nobody is signed in: the profile is read as nobody.
        expect(request.headers?.['X-Visitor']).toBeUndefined()
        return { data: { profile, timeline: { items: [review], nextOffset: null } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Maya Okafor'), 'the profile names the person')
      expect(screen.texts()).toContain('Eats late.')
      expect(screen.texts()).toContain('Fog & Filter')
      expect(screen.texts()).toContain('A flat white that tastes of coffee.')

      const follow = pressableWith(screen, 'Follow')
      expect(follow).toBeDefined()
      screen.press(follow!)
      await screen.waitFor(() => screen.opened.length === 1, 'a guest who taps Follow is taken to sign in')
      expect(screen.opened[0]).toBe('/account')
      expect(screen.requests.some(request => request.includes('/follow'))).toBe(false)
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a profile that is closed or missing says so', async () => {
    const { code } = await compileNativeBundle({
      screens: { Person: join(process.cwd(), 'resources/native/Person.stx') },
      initialScreen: 'Person',
      root: process.cwd(),
    })
    const screen = mountNativeScreen(code, 'Person', {
      appURL: origin,
      apiBase: origin,
      params: { handle: 'nobody-000000' },
      api: () => status(404, { message: 'Nobody here by that name.' }),
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Nobody here by that name'), 'the screen says there is nobody here')
      expect(pressableWith(screen, 'Follow')).toBeUndefined()
    }
    finally {
      screen.unmount()
    }
  }, 75_000)
})

describe('the native community and own profile', () => {
  const origin = 'https://tipami.example.invalid'
  const sessionKey = `tipami.session:${origin}`
  const question = {
    id: 3,
    body: 'Do I need to book for a Friday night?',
    at: '2026-11-20 09:30:00',
    person: { name: 'Sam Whitlock', initials: 'SW', hue: 10, handle: 'sam-whitlock-abc123' },
    mine: false,
    answerCount: 1,
    answers: [{ id: 9, body: 'Book if you can, the bar is for walk-ins.', at: '2026-11-21 09:30:00', fromBusiness: true, mine: false, person: { name: 'Pia Marchetti', initials: 'PM', hue: 30, handle: null } }],
  }

  function placeApi(posted: Array<{ path: string, body: unknown }>) {
    return (path: string, request: { method?: string, body?: unknown }) => {
      if (path.endsWith('/questions?limit=5'))
        return { data: { questions: [question], total: 1, nextOffset: null } }
      if (path.endsWith('/questions') && String(request.method).toUpperCase() === 'POST') {
        posted.push({ path, body: typeof request.body === 'string' ? JSON.parse(request.body) : request.body })
        return { data: { id: 4 } }
      }
      if (path === '/api/saved')
        return { data: [] }
      if (path.endsWith('/menu'))
        return { data: { business: { currency: 'usd', offersPickup: true }, sections: [] } }
      if (path.endsWith('/reviews'))
        return { data: { reviews: [] } }
      if (path.endsWith('/plans'))
        return { data: [] }
      return { data: { business: { name: 'Nonna Pia', slug: 'nonna-pia', is_partner: true } } }
    }
  }

  async function placeBundle() {
    return (await compileNativeBundle({
      screens: { Place: join(process.cwd(), 'resources/native/Place.stx') },
      initialScreen: 'Place',
      root: process.cwd(),
    })).code
  }

  test('a place shows its questions and the business answer, and a guest is asked to sign in', async () => {
    const posted: Array<{ path: string, body: unknown }> = []
    const screen = mountNativeScreen(await placeBundle(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'nonna-pia' },
      secureStorage: { 'tipami.visitor': 'communityguestfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api: placeApi(posted) as never,
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Do I need to book for a Friday night?'), 'the question is shown')
      const communityLink = screen.byTestID('native-place-community-link')!
      const scrollTarget = () => screen.byTestID('native-place-scroll')?.props.scrollTarget
      expect(communityLink.props.accessibilityLabel).toBe('Ask the community')
      expect(scrollTarget()).toBeNull()
      screen.press(communityLink)
      await screen.waitFor(() => Boolean(scrollTarget()), 'the Community button scrolls to the discussion')
      expect(scrollTarget()).toEqual({ id: 'native-place-community', key: 1, animated: false })
      screen.press(communityLink)
      await screen.waitFor(() => (scrollTarget() as { key?: number })?.key === 2, 'the Community button can scroll to the same section again')
      expect(screen.texts()).toContain('Book if you can, the bar is for walk-ins.')
      expect(screen.texts()).toContain('From the business')
      expect(screen.texts()).toContain('Sign in to ask a question')
      screen.press(screen.byTestID('native-community-sign-in')!)
      await screen.waitFor(() => screen.opened.length === 1, 'a guest is taken to sign in')
      expect(screen.opened[0]).toBe('/account')
      expect(posted).toEqual([])
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('your own profile can be edited on the phone', async () => {
    const saved: unknown[] = []
    const mine = {
      handle: 'maya-okafor-abc123', name: 'Maya Okafor', initials: 'MO', hue: 20, bio: 'Eats late.', city: 'Santa Monica',
      joinedAt: '2026-03-02 10:00:00', isPublic: true, showsSaved: false, isMe: true, isFollowing: false,
      counts: { reviews: 0, photos: 0, followers: 0, following: 0, lists: 0 }, ratings: [0, 0, 0, 0, 0], lists: [], saved: [], photos: [], following: [], followers: [],
    }
    const { code } = await compileNativeBundle({ screens: { Person: join(process.cwd(), 'resources/native/Person.stx') }, initialScreen: 'Person', root: process.cwd() })
    const screen = mountNativeScreen(code, 'Person', {
      appURL: origin,
      apiBase: origin,
      params: { handle: 'maya-okafor-abc123' },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'own-profile-token', 'tipami.visitor': 'ownprofilefixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path === '/api/profile' && String(request.method).toUpperCase() === 'POST') {
          saved.push(typeof request.body === 'string' ? JSON.parse(request.body) : request.body)
          return { data: { ...mine, city: 'Venice' } }
        }
        return { data: { profile: mine, timeline: { items: [], nextOffset: null } } }
      },
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-person-edit')) && screen.byTestID('native-person-edit')!.style.display !== 'none', 'your own profile offers editing')
      expect(screen.byTestID('native-person-follow')?.style.display ?? 'none').toBe('none')
      screen.press(screen.byTestID('native-person-edit')!)
      await screen.settle()
      screen.type(screen.byTestID('native-person-city')!, 'Venice')
      screen.press(screen.byTestID('native-person-shows-saved')!)
      await screen.settle()
      screen.press(screen.byTestID('native-person-save')!)
      await screen.waitFor(() => saved.length === 1, 'the profile is saved')
      expect(saved[0]).toEqual({ bio: 'Eats late.', city: 'Venice', isPublic: true, showsSaved: true })
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a place shows its popular dishes, what it offers, and reviews that can be sorted and searched', async () => {
    const dish = (id: number, name: string, popular = false) => ({ id, name, description: '', priceCents: 1200, prepMinutes: 10, availableAtMenuTime: true, timed: false, popular, allergens: [], iconClass: '', photo: '', photoSrcset: '', photoBlur: '', groups: [] })
    const review = (id: number, rating: number, title: string) => ({ id, rating, title, body: '', authorName: 'Guest', authorHandle: null, helpfulCount: 0, photos: [] })
    const screen = mountNativeScreen(await placeBundle(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'nonna-pia' },
      secureStorage: { 'tipami.visitor': 'placedetailsfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path: string) {
        if (path.includes('/questions'))
          return { data: { questions: [], total: 0, nextOffset: null } }
        if (path === '/api/saved')
          return { data: [] }
        if (path.endsWith('/menu')) {
          return { data: {
            business: { currency: 'usd', offersPickup: true, offersDelivery: false, offersDineIn: true },
            sections: [{ name: 'Pasta', items: [dish(1, 'Ragu'), dish(2, 'Cacio e Pepe', true), dish(3, 'Vongole')] }],
          } }
        }
        if (path.endsWith('/reviews'))
          return { data: { reviews: [review(11, 3, 'Fine'), review(12, 5, 'Great pasta'), review(13, 1, 'Cold'), review(14, 4, 'Good')] } }
        if (path.endsWith('/plans'))
          return { data: [] }
        return { data: {
          business: { name: 'Nonna Pia', slug: 'nonna-pia', is_partner: 1, offers_pickup: 1, offers_delivery: 0, offers_dine_in: 1 },
          acceptsWaitlist: true,
          loyaltyProgram: null,
          topDishes: [{ productId: 3 }],
          menu: [{ section: 'Pasta', items: [{ dietaryTags: ['vegetarian'] }] }],
        } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Great pasta'), 'the reviews are shown')
      // Most ordered first, then what the menu marks popular; nothing padded in.
      expect(screen.byTestID('native-place-popular-3')).toBeTruthy()
      expect(screen.byTestID('native-place-popular-2')).toBeTruthy()
      expect(screen.byTestID('native-place-popular-1')).toBeFalsy()

      const facts = screen.byTestID('native-place-facts')!
      const labels = (node: any): string[] => [node.props?.accessibilityLabel, ...(node.children ?? []).flatMap(labels)].filter(Boolean)
      expect(labels(facts)).toEqual(expect.arrayContaining(['Delivery, No', 'Pickup, Yes', 'Waitlist, Yes', 'Loyalty card, No', 'Vegetarian dishes, Yes', 'Vegan dishes, No']))

      // texts() lists nodes as they were made; the order on screen is the tree's.
      const inTreeOrder = (node: any): string[] => (node?.children ?? []).flatMap((child: any) => typeof child === 'string' ? [child] : inTreeOrder(child))
      const order = () => inTreeOrder(screen.byTestID('native-place-reviews')).filter(text => ['Fine', 'Great pasta', 'Cold', 'Good'].includes(text))
      expect(order()).toEqual(['Fine', 'Great pasta', 'Cold', 'Good'])
      // Nobody has voted, so there is no "most helpful" to sort by.
      expect(screen.byTestID('native-place-review-sort-helpful')).toBeFalsy()
      screen.press(screen.byTestID('native-place-review-sort-highest')!)
      await screen.waitFor(() => order()[0] === 'Great pasta', 'the reviews are sorted by rating')
      expect(order()).toEqual(['Great pasta', 'Good', 'Fine', 'Cold'])
      screen.type(screen.byTestID('native-place-review-search')!, 'cold')
      await screen.waitFor(() => order().length === 1, 'the reviews are searched')
      expect(order()).toEqual(['Cold'])
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a place\'s reviews can be voted helpful, reported, and added to', async () => {
    const review = (id: number, extra: Record<string, unknown> = {}) => ({ id, rating: 4, title: `Review ${id}`, body: '', authorName: 'Guest', authorHandle: null, helpfulCount: 0, photos: [], tagLabels: [], dishes: '', ownerResponse: '', votedByMe: false, mine: false, ...extra })
    let list = [
      review(21, { helpfulCount: 2, tagLabels: ['Hot food'], dishes: 'Ragu', ownerResponse: 'Thank you for coming.' }),
      review(22),
    ]
    const posted: any[] = []
    const flagged: any[] = []
    const parse = (body: unknown) => typeof body === 'string' ? JSON.parse(body) : body
    const sessionKey = `tipami.session:${origin}`
    const screen = mountNativeScreen(await placeBundle(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'nonna-pia' },
      secureStorage: { 'tipami.visitor': 'placereviewsfixture', [sessionKey]: 'reviewer-token' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path: string, init) {
        const method = (init?.method ?? 'GET').toUpperCase()
        if (path.includes('/questions'))
          return { data: { questions: [], total: 0, nextOffset: null } }
        if (path === '/api/saved')
          return { data: [] }
        if (path === '/api/reviews/22/helpful' && method === 'POST')
          return { data: { voted: true, helpfulCount: 1 } }
        if (path === '/api/reviews/21/flag' && method === 'POST') {
          flagged.push(parse(init.body))
          return { data: { ok: true } }
        }
        if (path.endsWith('/reviews') && method === 'POST') {
          posted.push(parse(init.body))
          list = [review(23, { title: 'Mine now', mine: true }), ...list]
          return { data: { reviewId: 23, verified: false } }
        }
        if (path.endsWith('/reviews'))
          return { data: { reviews: list, stats: { average: 4, count: list.length, distribution: [0, 0, 0, list.length, 0] }, canReview: true, ratePath: null } }
        if (path.endsWith('/menu'))
          return { data: { business: { currency: 'usd', offersPickup: true }, sections: [] } }
        if (path.endsWith('/plans'))
          return { data: [] }
        return { data: { business: { name: 'Nonna Pia', slug: 'nonna-pia', is_partner: 1 } } }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Review 21'), 'the reviews are shown')
      expect(screen.byTestID('native-place-rating-chart')).toBeTruthy()
      expect(screen.texts()).toEqual(expect.arrayContaining(['4 average from 2', 'Hot food', 'Ordered: Ragu', 'Response from the owner', 'Thank you for coming.', '2 found this helpful']))

      screen.press(screen.byTestID('native-place-review-helpful-22')!)
      await screen.waitFor(() => screen.texts().includes('You found this helpful'), 'the vote is shown')
      expect(screen.texts()).toContain('1 found this helpful')

      screen.press(screen.byTestID('native-place-review-report-21')!)
      await screen.settle()
      screen.press(screen.byTestID('native-place-review-report-reason-fake')!)
      await screen.settle()
      screen.press(screen.byTestID('native-place-review-report-submit-21')!)
      await screen.waitFor(() => flagged.length === 1, 'the report is sent')
      expect(flagged[0]).toEqual({ reason: 'fake', details: '' })
      await screen.waitFor(() => screen.texts().includes('Report sent to Marketplace operations.'), 'the report is confirmed')

      expect(screen.byTestID('native-place-review-composer')).toBeTruthy()
      screen.press(screen.byTestID('native-place-review-star-5')!)
      screen.type(screen.byTestID('native-place-review-title')!, 'Mine now')
      await screen.settle()
      screen.press(screen.byTestID('native-place-review-post')!)
      await screen.waitFor(() => posted.length === 1, 'the review is posted')
      expect(posted[0]).toMatchObject({ rating: 5, title: 'Mine now' })
      await screen.waitFor(() => screen.texts().includes('You have reviewed this place. One each.'), 'one review each')
      expect(screen.texts()).toContain('Your review')
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a profile lists who they follow and who follows them, each a way to that person', async () => {
    const someone = {
      handle: 'priya-natarajan-abc123', name: 'Priya Natarajan', initials: 'PN', hue: 40, bio: '', city: 'Los Angeles',
      joinedAt: '2026-03-02 10:00:00', isPublic: true, showsSaved: false, isMe: false, isFollowing: false,
      counts: { reviews: 0, photos: 0, followers: 1, following: 1, lists: 0 }, ratings: [0, 0, 0, 0, 0], lists: [], saved: [], photos: [],
      following: [{ name: 'Maya Okafor', initials: 'MO', hue: 20, handle: 'maya-okafor-abc123' }],
      followers: [{ name: 'Sam Whitlock', initials: 'SW', hue: 10, handle: 'sam-whitlock-abc123' }],
    }
    const { code } = await compileNativeBundle({ screens: { Person: join(process.cwd(), 'resources/native/Person.stx') }, initialScreen: 'Person', root: process.cwd() })
    const screen = mountNativeScreen(code, 'Person', {
      appURL: origin,
      apiBase: origin,
      params: { handle: someone.handle },
      secureStorage: { 'tipami.visitor': 'followlistsfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api: () => ({ data: { profile: someone, timeline: { items: [], nextOffset: null } } }),
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Sam Whitlock'), 'the follow lists are shown')
      expect(screen.texts()).toContain('Maya Okafor')
      screen.press(screen.byTestID('native-person-follower-row')!)
      await screen.waitFor(() => screen.opened.length === 1, 'a follower opens their profile')
      expect(screen.opened[0]).toBe('/people/sam-whitlock-abc123')
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('a signed-in visitor asks a question', async () => {
    const posted: Array<{ path: string, body: unknown }> = []
    const screen = mountNativeScreen(await placeBundle(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'nonna-pia' },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'community-member-token', 'tipami.visitor': 'communitymemberfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api: placeApi(posted) as never,
    })
    try {
      await screen.waitFor(() => Boolean(screen.byTestID('native-community-ask-input')) && screen.byTestID('native-community-ask-input')!.style.display !== 'none', 'the question box is shown')
      screen.type(screen.byTestID('native-community-ask-input')!, 'Is there a high chair for a toddler?')
      // The button is enabled by what was typed, a render later.
      await screen.settle()
      screen.press(screen.byTestID('native-community-ask')!)
      await screen.waitFor(() => posted.length === 1, 'the question is sent')
      expect(posted[0]).toEqual({ path: '/api/businesses/nonna-pia/questions', body: { body: 'Is there a high chair for a toddler?' } })
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('pages questions and replies, then refreshes the open thread after withdrawal', async () => {
    const fallback = placeApi([])
    const later = { ...question, id: 12, body: 'Is there a quieter room?', mine: true, answerCount: 0, answers: [] }
    let replies = Array.from({ length: 22 }, (_, index) => ({
      ...question.answers[0]!,
      id: 30 + index,
      body: `Reply number ${index + 1}`,
      fromBusiness: index === 0,
      mine: index === 1 || index === 3,
    }))
    const screen = mountNativeScreen(await placeBundle(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'nonna-pia' },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'community-member-token', 'tipami.visitor': 'communitymemberfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        const url = new URL(path, origin)
        if (url.pathname === '/api/businesses/nonna-pia/questions') {
          if (url.searchParams.get('offset') === '5')
            return { data: { questions: [later], total: 6, nextOffset: null } }
          return { data: { questions: [{ ...question, answerCount: replies.length, answers: replies.slice(0, 3) }], total: 6, nextOffset: 5 } }
        }
        if (url.pathname === '/api/questions/3/answers') {
          if (request.method === 'POST') {
            const payload = typeof request.body === 'string' ? JSON.parse(request.body) : request.body
            replies.push({ ...replies[0]!, id: 70, body: payload.body, fromBusiness: false, mine: true })
            return { data: { id: 70, fromBusiness: false } }
          }
          const offset = Number(url.searchParams.get('offset'))
          return { data: replies.slice(offset, offset + Number(url.searchParams.get('limit'))) }
        }
        if (path === '/api/answers/33/withdraw') {
          replies = replies.filter(reply => reply.id !== 33)
          return { data: { ok: true } }
        }
        if (path === '/api/questions/12/withdraw')
          return { data: { ok: true } }
        return fallback(path, request)
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('See all 22 answers'), 'the expansion control is shown')
      expect(screen.texts()).not.toContain('Reply number 4')
      screen.press(screen.byTestID('native-community-more-questions')!)
      await screen.waitFor(() => screen.texts().includes(later.body), 'older questions are appended')
      screen.press(screen.byTestID('native-community-thread-3')!)
      await screen.waitFor(() => screen.texts().includes('Reply number 4'), 'the thread is expanded')
      expect(screen.texts()).toContain('From the business')
      expect(screen.byTestID('native-community-remove-reply-30')?.style.display ?? 'none').toBe('none')
      screen.press(screen.byTestID('native-community-more-replies-3')!)
      await screen.waitFor(() => screen.texts().includes('Reply number 22'), 'the second reply page is shown')
      screen.press(screen.byTestID('native-community-remove-reply-33')!)
      await screen.waitFor(() => !screen.texts().includes('Reply number 4') && screen.texts().includes('Show fewer'), 'the removed reply disappears from the open thread')
      await screen.settle()
      screen.press(screen.byTestID('native-community-remove-question-12')!)
      await screen.waitFor(() => !screen.texts().includes(later.body), 'the buyer can take down the older question')
      expect(screen.requests).toContain('POST /api/answers/33/withdraw')
      expect(screen.requests).toContain('POST /api/questions/12/withdraw')
      await screen.settle()
      screen.press(screen.byTestID('native-community-answer-3')!)
      await screen.waitFor(() => Boolean(screen.byTestID('native-community-reply-input-3')), 'the reply composer mounts')
      screen.type(screen.byTestID('native-community-reply-input-3')!, 'Thanks, we will book ahead.')
      await screen.settle()
      screen.press(screen.byTestID('native-community-reply-submit-3')!)
      await screen.waitFor(() => !screen.byTestID('native-community-reply-input-3'), 'posting unmounts the focused reply composer')
      expect(screen.requests).toContain('POST /api/questions/3/answers')
    }
    finally {
      screen.unmount()
    }
  }, 75_000)
})

describe('unified Craft desktop and native social screens', () => {
  const origin = 'https://tipami.example.invalid'

  test('macOS desktop config shares the exact same Craft native screens and app entry as mobile', async () => {
    const resolved = await loadMacosDesktop(process.cwd(), mobile.ios.version)
    expect(resolved).not.toBeNull()
    expect(validateMacosDesktop(resolved!)).toEqual([])
    expect(desktop.macos.nativeScreensDir).toBe(mobile.ios.nativeScreensDir)
    expect(desktop.macos.nativeScreens).toEqual(Object.values(mobile.ios.nativeScreens!))
    expect(desktop.macos.nativeApp).toBe(mobile.ios.nativeApp)
    expect(desktop.macos.version).toBe(mobile.ios.version)
    expect(desktop.macos.icon).toBe(mobile.ios.appIcon)
    expect(mobile.ios.nativeScreens).toMatchObject({
      '/community': 'Community',
      '/lists/:slug': 'List',
    })
  })

  test('Community screen shows local tasters, curated lists, and switches between Everyone and Following', async () => {
    const { code } = await compileNativeBundle({
      screens: { Community: join(process.cwd(), 'resources/native/Community.stx') },
      initialScreen: 'Community',
      root: process.cwd(),
    })
    const screen = mountNativeScreen(code, 'Community', {
      appURL: origin,
      apiBase: origin,
      api(path) {
        if (path.startsWith('/api/social/people')) {
          return {
            data: [{
              handle: 'maya-okafor-abc123',
              name: 'Maya Okafor',
              initials: 'MO',
              hue: 18,
              city: 'Santa Monica',
              bio: 'Eats late, mostly noodles.',
              counts: { reviews: 3, photos: 4, lists: 1, followers: 2 },
              isFollowing: false,
              isMe: false,
            }],
          }
        }
        if (path.startsWith('/api/social/lists')) {
          return {
            data: [{
              slug: 'late-night-bowls-123456',
              title: 'Late-night bowls',
              description: 'Broth after nine.',
              city: 'Santa Monica',
              itemCount: 3,
              author: { name: 'Maya Okafor', handle: 'maya-okafor-abc123', initials: 'MO', hue: 18 },
              previewPlaces: [],
            }],
          }
        }
        if (path.startsWith('/api/activity') && path.includes('scope=following'))
          return { data: { items: [], nextOffset: null, requiresSignIn: true } }
        if (path.startsWith('/api/activity')) {
          return {
            data: {
              items: [{
                id: 'review-9',
                kind: 'review',
                reviewId: 9,
                at: new Date().toISOString(),
                person: { name: 'Maya Okafor', initials: 'MO', hue: 18, handle: 'maya-okafor-abc123' },
                place: { slug: 'little-bird-ramen', name: 'Little Bird Ramen', type: 'restaurant', cuisine: 'Ramen', city: 'Santa Monica', hue: 20, hueEnd: 35, icon: 'restaurant-01', photo: '', photoSrcset: '', photoBlur: '' },
                rating: 5,
                excerpt: 'Rich chicken paitan.',
                truncated: false,
                verified: true,
                photos: [],
                helpfulCount: 2,
                voted: false,
                list: null,
              }],
              nextOffset: null,
            },
          }
        }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Maya Okafor') && screen.texts().includes('Late-night bowls'), 'tasters and curated lists load')
      expect(screen.texts()).toContain('Rich chicken paitan.')
      screen.press(screen.byTestID('native-community-following')!)
      await screen.waitFor(() => screen.texts().includes('Sign in to see your following feed'), 'guest following tab asks to sign in')
      screen.press(screen.byTestID('native-community-list')!)
      expect(screen.opened).toContain('/lists/late-night-bowls-123456')
      for (const region of ['wuppertal', 'gescher']) {
        screen.press(screen.byTestID(`native-community-region-${region}`)!)
        await screen.waitFor(() => ['/api/activity', '/api/social/people', '/api/social/lists'].every(path =>
          screen.requests.some(request => request.startsWith(`GET ${path}?region=${region}&`))), `the ${region} feed, tasters, and lists load`)
      }
    }
    finally {
      screen.unmount()
    }
  }, 75_000)

  test('List screen loads ranked places and opens a place on tap', async () => {
    const { code } = await compileNativeBundle({
      screens: { List: join(process.cwd(), 'resources/native/List.stx') },
      initialScreen: 'List',
      root: process.cwd(),
    })
    const screen = mountNativeScreen(code, 'List', {
      appURL: origin,
      apiBase: origin,
      params: { slug: 'late-night-bowls-123456' },
      api(path) {
        if (path === '/api/lists/late-night-bowls-123456') {
          return {
            data: {
              id: 1,
              uuid: 'list-uuid',
              slug: 'late-night-bowls-123456',
              title: 'Late-night bowls',
              description: 'Broth after nine.',
              city: 'Santa Monica',
              isPublic: true,
              authorUserId: 1,
              authorName: 'Maya Okafor',
              items: [{
                businessId: 4,
                slug: 'little-bird-ramen',
                name: 'Little Bird Ramen',
                cuisine: 'Ramen',
                city: 'Santa Monica',
                ratingAverage: 4.8,
                priceTier: 2,
                note: 'Sit at the counter.',
                recommendedDish: 'Chicken Paitan',
                position: 1,
              }],
            },
          }
        }
        return { data: null }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes('Late-night bowls') && screen.texts().includes('Little Bird Ramen'), 'curated list renders')
      screen.press(screen.byTestID('native-list-item')!)
      expect(screen.opened).toContain('/places/little-bird-ramen')
    }
    finally {
      screen.unmount()
    }
  }, 75_000)
})

describe('native group orders', () => {
  const origin = 'https://tipami.example.invalid'
  const slug = 'fixture-kitchen'
  const code = 'groupfixture0000000000ab'
  const sessionKey = `tipami.session:${origin}`
  let bundle: ReturnType<typeof compileNativeBundle> | undefined

  async function screens() {
    bundle ??= compileNativeBundle({
      screens: {
        Place: join(process.cwd(), 'resources/native/Place.stx'),
        Checkout: join(process.cwd(), 'resources/native/Checkout.stx'),
      },
      initialScreen: 'Place',
      root: process.cwd(),
      minify: true,
    })
    return (await bundle).code
  }

  const pizza = { id: 1, name: 'Pizza Margherita', description: '', priceCents: 900, groups: [], allergens: [] }
  const menu = { data: { business: { name: 'Fixture Kitchen', currency: 'eur', offersPickup: true, offersDelivery: true }, sections: [{ name: 'Pizza', items: [pizza] }] } }
  const detail = { data: { business: { name: 'Fixture Kitchen', is_partner: true } } }

  function line(id: number, quantity: number) {
    return { id, productId: 1, name: pizza.name, quantity, modifierIds: [], labels: [], notes: '', unitCents: 900, lineCents: 900 * quantity }
  }

  /** The group as the server describes it to one viewer. */
  function view(options: { viewer: 'Ada' | 'Ben', status?: string, ada: number, ben: number, myName?: string }) {
    const members = [
      { name: 'Ada', host: true, mine: options.viewer === 'Ada', lines: options.ada ? [line(5, options.ada)] : [] },
      ...(options.ben ? [{ name: 'Ben', host: false, mine: options.viewer === 'Ben', lines: [line(7, options.ben)] }] : []),
    ].map(member => ({ ...member, subtotalCents: member.lines.reduce((sum, entry) => sum + entry.lineCents, 0) }))
    return {
      code,
      status: options.status ?? 'open',
      hostName: 'Ada',
      isHost: options.viewer === 'Ada',
      myName: options.myName ?? (options.viewer === 'Ada' ? 'Ada' : ''),
      business: { slug, name: 'Fixture Kitchen', currency: 'eur' },
      expiresAt: '2026-12-05T12:00:00.000Z',
      members,
      memberCount: members.length,
      lineCount: members.reduce((sum, member) => sum + member.lines.length, 0),
      subtotalCents: members.reduce((sum, member) => sum + member.subtotalCents, 0),
      trackingToken: null,
    }
  }

  function visibleButton(screen: ReturnType<typeof mountNativeScreen>, label: string) {
    return screen.ofType('Pressable').find(node => node.style.display !== 'none' && node.children.some(
      child => typeof child !== 'string' && child.type === 'Text' && child.children.includes(label),
    ))
  }

  /** Whether this node, or anything it sits in, is hidden. */
  function hiddenWithin(screen: ReturnType<typeof mountNativeScreen>, node: NativeNode): boolean {
    for (let current: NativeNode | undefined = node; current; current = screen.all().find(parent => parent.children.includes(current!))) {
      if (current.style.display === 'none')
        return true
    }
    return false
  }

  const shown = (screen: ReturnType<typeof mountNativeScreen>, id: string) => {
    const node = screen.byTestID(id)
    return Boolean(node && node.style.display !== 'none')
  }

  test('the host starts a group beside Delivery and Pickup, shares it, sees the others and checks out with its code', async () => {
    const shares: any[] = []
    const sentLines: unknown[] = []
    const statuses: unknown[] = []
    let started: unknown
    let ada = 0
    let status = 'open'
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      params: { slug },
      capabilities: ['share'],
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'group-host-fixture', 'tipami.visitor': 'grouphostfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
        if (module === 'Share' && method === 'share') {
          shares.push(args[0])
          return true
        }
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return menu
        if (path === `/api/businesses/${slug}`)
          return detail
        if (path === '/api/groups') {
          started = JSON.parse(String(request.body))
          return { data: view({ viewer: 'Ada', ada, ben: 0 }) }
        }
        if (path === `/api/groups/${code}/lines`) {
          const body = JSON.parse(String(request.body))
          sentLines.push(body)
          ada = body.lines.reduce((sum: number, entry: { quantity: number }) => sum + entry.quantity, 0)
          return { data: view({ viewer: 'Ada', ada, ben: 2, status }) }
        }
        if (path === `/api/groups/${code}/status`) {
          const body = JSON.parse(String(request.body))
          statuses.push(body)
          status = body.status
          return { data: view({ viewer: 'Ada', ada, ben: 2, status }) }
        }
        if (path.startsWith(`/api/groups/${code}?`))
          return { data: view({ viewer: 'Ada', ada, ben: 2, status }) }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => screen.texts().includes(pizza.name) && shown(screen, 'native-place-group'), 'the group button sits beside the handoff toggle')
      const handoff = screen.byTestID('native-place-handoff')!
      const inHandoff = (id: string): boolean => {
        const walk = (node: NativeNode): boolean => node.props.testID === id || node.children.some(child => typeof child !== 'string' && walk(child))
        return walk(handoff)
      }
      expect(inHandoff('native-place-group')).toBe(true)
      expect(inHandoff('native-place-handoff-delivery')).toBe(true)

      await screen.settle()
      screen.press(screen.byTestID('native-place-group')!)
      await screen.waitFor(() => shown(screen, 'native-group-sheet'), 'the group sheet asks for the host’s name')
      expect(screen.texts()).toContain('Start a group order')
      await screen.settle()
      screen.press(screen.byTestID('native-group-submit')!)
      await screen.waitFor(() => screen.texts().includes('Add your name so the others know whose order this is.'), 'a name is required')
      screen.type(screen.byTestID('native-group-name')!, 'Ada')
      await screen.settle()
      screen.press(screen.byTestID('native-group-submit')!)
      await screen.waitFor(() => shares.length === 1, 'the link goes to the native share sheet')
      expect(started).toEqual({ businessSlug: slug, name: 'Ada' })
      expect(shares[0]).toEqual({
        title: 'Group order from Fixture Kitchen',
        text: 'Add what you want to our order from Fixture Kitchen.',
        url: `${origin}/places/${slug}?group=${code}`,
      })
      expect(shown(screen, 'native-group-sheet')).toBe(false)
      expect(screen.byTestID('native-group-banner-text')?.children.join('')).toBe('Your group order. Share the link and everybody adds their own.')

      // The host's basket is their part of the group, and they see everybody else's.
      await screen.settle()
      screen.press(visibleButton(screen, 'Add')!)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Add to basket')), 'the dish confirmation is visible')
      screen.press(visibleButton(screen, 'Add to basket')!)
      await screen.waitFor(() => sentLines.length === 1 && screen.texts().includes('2 × Pizza Margherita'), 'the line syncs and the others show up')
      expect(sentLines[0]).toEqual({ name: 'Ada', lines: [{ productId: 1, quantity: 1, modifierIds: [], notes: '' }] })
      expect(screen.texts()).toContain('Ben')
      await screen.waitFor(() => screen.byTestID('native-review-checkout')?.props.accessibilityLabel === 'View basket · 3', 'the basket counts everybody’s items')
      expect(screen.byTestID('native-group-subtotal')?.children.join('')).toContain('27')

      await screen.settle()
      screen.press(screen.byTestID('native-group-lock')!)
      await screen.waitFor(() => screen.texts().includes('Take additions again'), 'the host stops additions')
      expect(statuses).toEqual([{ status: 'locked' }])

      await screen.settle()
      screen.press(screen.byTestID('native-review-checkout')!)
      await screen.waitFor(() => screen.opened.includes(`/checkout/${slug}?fulfilment=pickup`), 'the host goes on to checkout')
    }
    finally {
      screen.unmount()
    }

    // Checkout reads the group this buyer started here and orders it by its code.
    const stored = { ...screen.secureStorage }
    const host = { secureStorage: { get: (key: string) => stored[key] ?? null } }
    expect((await nativeCheckout(createNativeApi(host, origin), host, slug).read()).group).toEqual({ code, name: 'Ada' })
    const quotes: any[] = []
    const checkout = mountNativeScreen(await screens(), 'Checkout', {
      appURL: origin,
      apiBase: origin,
      params: { slug, fulfilment: 'pickup' },
      sessionTokenKey: sessionKey,
      secureStorage: stored,
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return checkout.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return menu
        if (path.startsWith(`/api/groups/${code}?`))
          return { data: view({ viewer: 'Ada', ada: 1, ben: 2, status: 'locked' }) }
        if (path === '/api/orders/quote') {
          quotes.push(JSON.parse(String(request.body)))
          return { data: { subtotalCents: 2700, totalCents: 2700, discountCents: 0 } }
        }
        return { data: [] }
      },
    })
    try {
      await checkout.waitFor(() => shown(checkout, 'native-checkout-group'), 'checkout says it is for the group')
      expect(checkout.texts()).toContain('Group order · 2 people, 3 items')
      await checkout.settle()
      checkout.press(checkout.byTestID('native-quote-order')!)
      await checkout.waitFor(() => quotes.length === 1, 'the group is quoted')
      expect(quotes[0]).toMatchObject({ businessSlug: slug, fulfilment: 'pickup', groupCode: code, lines: [] })
    }
    finally {
      checkout.unmount()
    }
  }, 45_000)

  test('a tipami:// group link joins the group as a guest, whose basket becomes their part of it', async () => {
    const sentLines: any[] = []
    let ben = 0
    const screen = mountNativeScreen(await screens(), 'Place', {
      appURL: origin,
      apiBase: origin,
      // What the shell routes tipami://places/fixture-kitchen?group=… to.
      routeURL: `tipami://places/${slug}?group=${code}`,
      params: { slug, group: code },
      sessionTokenKey: sessionKey,
      secureStorage: { [sessionKey]: 'group-guest-fixture', 'tipami.visitor': 'groupguestfixture' },
      native(module, method, args) {
        if (module === 'SecureStorage' && method === 'get')
          return screen.secureStorage[String(args[0])] ?? null
      },
      api(path, request) {
        if (path.endsWith('/menu'))
          return menu
        if (path === `/api/businesses/${slug}`)
          return detail
        if (path === `/api/groups/${code}/lines`) {
          const body = JSON.parse(String(request.body))
          sentLines.push(body)
          ben = body.lines.reduce((sum: number, entry: { quantity: number }) => sum + entry.quantity, 0)
          return { data: view({ viewer: 'Ben', ada: 1, ben, myName: 'Ben' }) }
        }
        if (path.startsWith(`/api/groups/${code}?`))
          return { data: view({ viewer: 'Ben', ada: 1, ben, myName: ben ? 'Ben' : '' }) }
        return { data: [] }
      },
    })
    try {
      await screen.waitFor(() => shown(screen, 'native-group-sheet'), 'the link asks the guest for a name')
      expect(screen.texts()).toContain('Join the group order')
      expect(screen.texts()).toContain('You\'re adding to Ada\'s group order.')
      screen.type(screen.byTestID('native-group-name')!, 'Ben')
      await screen.settle()
      screen.press(screen.byTestID('native-group-submit')!)
      await screen.waitFor(() => !shown(screen, 'native-group-sheet') && shown(screen, 'native-group-banner'), 'the guest is in the group')
      expect(screen.byTestID('native-group-banner-text')?.children.join('')).toBe('You\'re adding to Ada\'s group order.')
      // Guests do not start their own group or check out.
      expect(shown(screen, 'native-place-group')).toBe(false)

      await screen.settle()
      screen.press(visibleButton(screen, 'Add')!)
      await screen.waitFor(() => Boolean(visibleButton(screen, 'Add to basket')), 'the dish confirmation is visible')
      screen.press(visibleButton(screen, 'Add to basket')!)
      await screen.waitFor(() => sentLines.length === 1, 'the guest’s line goes to the group')
      expect(sentLines[0]).toEqual({ name: 'Ben', lines: [{ productId: 1, quantity: 1, modifierIds: [], notes: '' }] })
      await screen.waitFor(() => shown(screen, 'native-group-guest-bar'), 'the bar says who checks out')
      // Guests have nothing to check out: the checkout button is hidden.
      expect(hiddenWithin(screen, screen.byTestID('native-review-checkout')!)).toBe(true)
      expect(screen.texts()).toContain('Whoever started the group checks out for everyone.')
      expect(screen.texts()).toContain('Ada · Host')
    }
    finally {
      screen.unmount()
    }
  }, 45_000)
})
