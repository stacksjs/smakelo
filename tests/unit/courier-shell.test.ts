import { expect, test } from 'bun:test'
import mobile from '../../config/mobile'
import site from '../../config/site'
import { courierAppIcon, courierFallbackDirectory, renderCourierAppIcon, renderCourierFallbacks } from '../../scripts/build-courier-assets'

test('both Craft shells launch the shared courier route and use the same offline assets', () => {
  for (const shell of [mobile.ios, mobile.android]) {
    expect(shell.renderer).toBe('web')
    expect(new URL(shell.url).pathname).toBe('/courier')
    expect(shell.fallbackWebAssets).toBe('public/offline')
  }

  expect(mobile.android.url).toBe(mobile.ios.url)
  expect(mobile.android.appIcon).toBe(mobile.ios.appIcon)
})

test('the bundled offline pages match their STX and locale sources', async () => {
  const pages = await renderCourierFallbacks()

  for (const locale of site.i18n.locales) {
    const file = locale === site.i18n.defaultLocale ? 'index.html' : `${locale}.html`
    const rendered = pages[file]
    expect(rendered).toContain(`<html lang="${locale}">`)
    expect(rendered).not.toContain('<script')
    expect(rendered).toBe(await Bun.file(new URL(file, courierFallbackDirectory)).text())
  }
})

test('the platform icon uses the shared Tipami artwork', async () => {
  const icon = await renderCourierAppIcon()
  expect(icon.equals(await Bun.file(courierAppIcon).bytes())).toBe(true)
})
