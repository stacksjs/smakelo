import type { NativeCraft } from '@stacksjs/stx/native'
import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen } from '@stacksjs/stx/native/testing'
import mobile from '../../config/mobile'
import site from '../../config/site'
import { createNativeApi } from '../../resources/functions/native-api'
import { nativeCheckout } from '../../resources/lib/native-checkout'
import launchTipami from '../../resources/mobile-app'
import { mobileAppIcon, mobileFallbackPage, renderMobileAppIcon, renderMobileFallback } from '../../scripts/build-mobile-assets'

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

test('Craft routes cold and warm table links without navigating away from payment on return', async () => {
  const paths: string[] = []
  let emit: (link: unknown) => void = () => {}
  const host = {
    app: { url: 'https://tipami.org/' },
    navigation: { open(path: string) { paths.push(path); return path } },
    deepLinks: {
      getInitialURL: async () => 'tipami://places/a-shop',
      onLink(callback: (link: unknown) => void) {
        emit = callback
        return () => {}
      },
    },
  } as unknown as NativeCraft
  const stop = launchTipami(host)
  await Promise.resolve()
  emit({ url: 'https://tipami.org/t/table-fixture' })
  emit({ url: 'https://example.invalid/places/ignored' })
  emit('tipami://payment-return')
  stop()
  expect(paths).toEqual(['/places/a-shop', '/t/table-fixture'])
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
        api: () => ({ data: [], total: 0, nextOffset: null }),
      })
      try {
        await screen.waitFor(() => Boolean(screen.byTestID(scrollId)), `${name} prepares its hidden view`)
        if (name === 'Discover')
          screen.newParams({ region: 'wuppertal', fulfilment: 'delivery', q: 'Sushi & Ramen' })
        await screen.settle()
        expect(screen.requests).toEqual([])
        expect(visitorReads).toBe(0)
        screen.appear()
        await screen.waitFor(() => screen.requests.some(request => request.startsWith(`GET ${expectedPath}`)), `${name} loads on appearance`)
        expect(visitorReads).toBeGreaterThan(0)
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
      screen.type(field('Street and number')!, street)
      screen.type(field('City')!, city)
      await screen.settle()
      if (market === 'los-angeles') {
        expect(button('Confirm address')?.props.disabled).toBe(true)
        screen.type(postalCode()!, zip)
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
        return { data: [{ id: 1, businessName: 'Example Kitchen', status: 'SHIPPED', orderType: 'PICKUP', totalCents: 2399, currency: 'eur' }] }
      },
    })
    try {
      await history.waitFor(() => history.texts().includes('23,99\u00A0€'), 'German market price formatting')
      expect(history.texts()).toContain('Laufende Bestellungen')
      expect(history.texts()).toContain('Bereit zur Abholung')
      history.keepSnapshot('tipami-language', 'nl')
      await history.waitFor(() => history.texts().includes('Lopende bestellingen'), 'the mounted Orders tab updates to Dutch')
      expect(history.texts()).toContain('Example Kitchen')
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
})
