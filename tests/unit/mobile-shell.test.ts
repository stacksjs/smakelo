import type { NativeCraft } from '@stacksjs/stx/native'
import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen } from '@stacksjs/stx/native/testing'
import mobile from '../../config/mobile'
import site from '../../config/site'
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
}, 30_000)

test('native Account opens the published policies from the configured storefront', async () => {
  const origin = 'https://tipami.example.invalid'
  const compiled = await compileNativeBundle({
    screens: { Account: join(process.cwd(), 'resources/native/Account.stx') },
    initialScreen: 'Account',
    root: process.cwd(),
    minify: true,
  })
  const opened: unknown[] = []
  const account = mountNativeScreen(compiled.code, 'Account', {
    appURL: origin,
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
    await account.waitFor(() => account.texts().includes('Terms of service'), 'Account terms')
    account.press(account.byTestID('native-account-terms')!)
    await account.waitFor(() => opened.length === 1, 'Terms opened in the browser')
    account.press(account.byTestID('native-account-privacy')!)
    await account.waitFor(() => opened.length === 2, 'Privacy policy opened in the browser')
    expect(opened).toEqual([`${origin}/terms`, `${origin}/privacy`])
    expect(account.mutationErrors).toEqual([])
  }
  finally {
    account.unmount()
  }
}, 15_000)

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
