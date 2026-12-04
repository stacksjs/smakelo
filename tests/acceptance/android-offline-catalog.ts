import type { AcceptanceLocale } from './android-checkout'
import type { CatalogScreen } from './offline-catalog'
import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import { acceptanceCopy, acceptanceLocales } from './android-checkout'
import { startAndroidDevice } from './android-device'
import { createOfflineCatalogProbe } from './offline-catalog'

const [apk, database, artifacts] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
const origin = 'http://localhost:47227'
assert(apk && database && artifacts && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')
assert(process.env.APP_ENV === 'development' && process.env.APP_URL === origin
  && resolve(process.env.DB_DATABASE_PATH ?? '') === resolve(database), 'Use the isolated catalog acceptance environment')

const device = await startAndroidDevice(sdk, artifacts)
const probe = createOfflineCatalogProbe()
const transport = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const attempt = probe.matchingRequest(url, request)
    if (attempt?.unavailable) {
      attempt.record(503)
      return new Response(null, { status: 503 })
    }
    const target = new URL(origin)
    target.pathname = url.pathname
    target.search = url.search
    const headers = new Headers(request.headers)
    for (const name of ['host', 'connection', 'content-length', 'transfer-encoding'])
      headers.delete(name)
    headers.set('accept-encoding', 'identity')
    const response = await fetch(target, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    })
    attempt?.record(response.status)
    return response
  },
})

async function recover(screen: CatalogScreen, locale: AcceptanceLocale) {
  const retryId = `native-${screen}-retry`
  const retryLabel = acceptanceCopy(locale).t('common.retry')
  // The native tabs keep their scroll position between visits.
  await device.visible(`native-${screen}-search`, 'up')
  for (const status of [503, 200] as const) {
    await device.visible(retryId, 'down', true)
    await device.visible(retryLabel)
    probe.next(status)
    await device.press(retryId)
  }
  await probe.finish()
  await device.visible(screen === 'home' ? 'native-home-partner-card' : 'native-discover-card', 'down')
  const nodes = await device.uiNodes()
  assert(!nodes.some(node => node['resource-id'] === retryId), 'Retry disappears after the catalog recovers')
  console.log(`${locale} ${screen} recovered the same catalog query after two failures.`)
}

try {
  await device.adb('reverse', 'tcp:47227', `tcp:${transport.port}`)
  await device.adb('install', apk)
  for (const locale of acceptanceLocales) {
    const copy = acceptanceCopy(locale)
    const language = nativeLanguageOptions.find(option => option.code === locale)!
    await device.open('account')
    await device.visible('native-account-scroll')
    await device.press(`native-language-${locale}`, 'down')
    await device.visible(copy.t('native.account.language_selected', { language: language.label }))

    probe.begin(locale, 'home')
    await device.press(copy.t('nav.home'))
    await recover('home', locale)

    await device.open('discover')
    await device.visible('native-discover-scroll')
    await device.press('Wuppertal')
    const filters = 'native-discover-fulfilment-filters'
    await device.pressInHorizontalRow(copy.t('home.demo_kitchens'), filters, 'start')
    probe.begin(locale, 'discover')
    await device.pressInHorizontalRow(copy.t('order.pickup'), filters, 'end')
    await recover('discover', locale)
    if (locale === 'de') {
      await device.visible('Ayşes Küche', 'down')
      await device.screenshot('discover-german-pickup-card')
    }
    await device.press(copy.t('native.browse.reset_filters'), 'up')
    if (locale === 'de') {
      await device.visible('Die Zwei', 'down')
      await device.screenshot('discover-german-directory-card')
    }
  }
  probe.verify(acceptanceLocales)
}
catch (error) {
  await device.screenshot('offline-catalog-failure').catch(() => {})
  throw error
}
finally {
  try {
    await Bun.write(resolve(artifacts, 'offline-catalog.json'), JSON.stringify(probe.evidence, null, 2))
  }
  finally {
    transport.stop(true)
    await device.dispose()
  }
}
