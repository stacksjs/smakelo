import { expect, test } from 'bun:test'
import mobile from '../../config/mobile'
import site from '../../config/site'
import { courierAppIcon, courierFallbackPage, renderCourierAppIcon, renderCourierFallback } from '../../scripts/build-courier-assets'

test('both Craft shells launch the shared courier route and use the same offline assets', () => {
  for (const shell of [mobile.ios, mobile.android]) {
    expect(shell.renderer).toBe('web')
    expect(new URL(shell.url).pathname).toBe('/courier')
    expect(shell.fallbackWebAssets).toBe('public/offline')
  }

  expect(mobile.android.url).toBe(mobile.ios.url)
  expect(mobile.android.appIcon).toBe(mobile.ios.appIcon)
})

test('the offline fallback contains its stylesheet and each language without external files', async () => {
  const rendered = await renderCourierFallback()

  for (const locale of site.i18n.locales) {
    expect(rendered).toContain(`<section id="${locale}" lang="${locale}"`)
    expect(rendered).toContain(`href="#${locale}"`)
  }

  expect(rendered).toContain('.offline-language:not([data-default]):not(:target)')
  expect(rendered).not.toContain('<link')
  expect(rendered).not.toContain('<script')
  expect(rendered).toBe(await Bun.file(courierFallbackPage).text())
})

test('the platform icon uses the shared Tipami artwork', async () => {
  const icon = await renderCourierAppIcon()
  expect(icon.equals(await Bun.file(courierAppIcon).bytes())).toBe(true)
})
