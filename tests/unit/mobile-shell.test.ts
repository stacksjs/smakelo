import { expect, test } from 'bun:test'
import mobile from '../../config/mobile'
import site from '../../config/site'
import { mobileAppIcon, mobileFallbackPage, renderMobileAppIcon, renderMobileFallback } from '../../scripts/build-mobile-assets'

test('both Craft shells open the customer storefront and use the same offline assets', () => {
  for (const shell of [mobile.ios, mobile.android]) {
    expect(shell.renderer).toBe('web')
    expect(shell.url).toBe('https://tipami.org/')
    expect(shell.appName).toBe(site.name)
    expect(shell.fallbackWebAssets).toBe('public/offline')
  }

  expect(mobile.android.appIcon).toBe(mobile.ios.appIcon)
  expect(mobile.ios.bundleId).toBe('org.tipami.app')
  expect(mobile.android.packageName).toBe(mobile.ios.bundleId)
  expect(mobile.android.version).toBe(mobile.ios.version)
  expect(String(mobile.android.versionCode)).toBe(mobile.ios.buildNumber)
})

test('the offline fallback contains its stylesheet and each language without external files', async () => {
  const rendered = await renderMobileFallback()

  for (const locale of site.i18n.locales) {
    expect(rendered).toContain(`<section id="${locale}" lang="${locale}"`)
    expect(rendered).toContain(`href="#${locale}"`)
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
