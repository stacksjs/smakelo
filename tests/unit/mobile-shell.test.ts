import { expect, test } from 'bun:test'
import mobile from '../../config/mobile'
import site from '../../config/site'
import { mobileAppIcon, mobileFallbackPage, renderMobileAppIcon, renderMobileFallback } from '../../scripts/build-mobile-assets'

test('both Craft shells open the customer storefront and use the same offline assets', () => {
  for (const shell of [mobile.ios, mobile.android]) {
    expect(shell.renderer).toBe('web')
    expect(shell.appName).toBe(site.name)
    expect(shell.fallbackWebAssets).toBe('public/offline')
    expect(shell.capabilities.deepLinks).toBe(true)
    expect(shell.urlSchemes).toContain('tipami')
  }

  expect(mobile.android.appIcon).toBe(mobile.ios.appIcon)
  expect(mobile.ios.bundleId).toBe('org.tipami.app')
  expect(mobile.android.packageName).toBe(mobile.ios.bundleId)
  expect(mobile.android.version).toBe(mobile.ios.version)
  expect(String(mobile.android.versionCode)).toBe(mobile.ios.buildNumber)
})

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
