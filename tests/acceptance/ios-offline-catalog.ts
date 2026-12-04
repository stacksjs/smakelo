import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { AcceptanceLocale } from './android-checkout'
import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { NATIVE_REGIONS } from '../../resources/functions/native-api'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import { acceptanceCopy } from './android-checkout'

type Screen = 'home' | 'discover'
type Attempt = { requests: { query: string, language: string, status: number }[], expectedStatus: 503 | 200 }

export function prepareIosOfflineCatalog(locales: readonly AcceptanceLocale[]) {
  const steps: SimulatorStep[] = []
  const checkpoints = new Map<string, () => void | Promise<void>>()
  const evidence: { locale: AcceptanceLocale, screen: Screen, attempts: Attempt[] }[] = []
  const location = NATIVE_REGIONS.find(region => region.slug === 'wuppertal')!
  let active: { screen: Screen, attempt: Attempt, opening: boolean } | undefined
  let previousLocale: AcceptanceLocale = 'en'

  for (const locale of locales) {
    const copy = acceptanceCopy(locale)
    const option = nativeLanguageOptions.find(item => item.code === locale)!
    steps.push(
      { command: 'tab', text: acceptanceCopy(previousLocale).t('nav.account') },
      { command: 'expectid', text: 'native-account-scroll', seconds: 25 },
    )
    if (locale !== previousLocale) {
      const id = `native-language-${locale}`
      steps.push(
        { command: 'scrollto', text: id },
        { command: 'tapid', text: id },
        { command: 'labelid', id, text: copy.t('native.account.language_selected', { language: option.label }) },
      )
    }
    previousLocale = locale

    for (const screen of ['home', 'discover'] as const) {
      const start = `offline-${locale}-${screen}`
      const retry = `native-${screen}-retry`
      const attempts: Attempt[] = []
      evidence.push({ locale, screen, attempts })
      steps.push(
        { command: 'exec', name: start },
        screen === 'home'
          ? { command: 'tab', text: copy.t('nav.home') }
          : { command: 'openurl', url: 'tipami://discover?region=wuppertal&fulfilment=pickup&partners=1' },
      )
      checkpoints.set(start, () => {
        assert.equal(active, undefined)
        const attempt: Attempt = { requests: [], expectedStatus: 503 }
        attempts.push(attempt)
        active = { screen, attempt, opening: true }
      })
      for (const [step, expectedStatus] of [['retry', 503], ['recover', 200]] as const) {
        const name = `${start}-${step}`
        steps.push(
          { command: 'scrollto', text: retry },
          { command: 'expectexact', text: copy.t('common.retry'), seconds: 20 },
          { command: 'exec', name },
          { command: 'tapid', text: retry },
        )
        checkpoints.set(name, () => {
          assert(active?.screen === screen)
          assert(active.attempt.requests.some(request => request.status === 503), 'The catalog returned an outage before Retry appeared')
          const attempt: Attempt = { requests: [], expectedStatus }
          attempts.push(attempt)
          active = { screen, attempt, opening: false }
        })
      }
      const finish = `${start}-finish`
      steps.push(
        { command: 'exec', name: finish },
        { command: 'expectid', text: screen === 'home' ? 'native-home-partner-card' : 'native-discover-card', seconds: 35 },
        { command: 'absentid', text: retry },
      )
      checkpoints.set(finish, async () => {
        const final = attempts.at(-1)
        assert(final && active?.attempt === final)
        await waitFor(() => final.requests.some(request => request.status === 200), 20_000, { label: 'Retry reaches the recovered catalog' })
        assert.deepEqual(attempts.map(attempt => attempt.expectedStatus), [503, 503, 200])
        assert(attempts.every(attempt => attempt.requests.every(request => request.status === attempt.expectedStatus && request.language === locale)))
        const queries = [...new Set(attempts.flatMap(attempt => attempt.requests.map(request => request.query)))]
        assert.equal(queries.length, 1, 'Every retry preserves the original catalog query')
        if (screen === 'discover') {
          const params = new URLSearchParams(queries[0])
          assert.equal(params.get('lat'), String(location.latitude))
          assert.equal(params.get('lng'), String(location.longitude))
          assert.equal(params.get('fulfilment'), 'pickup')
          assert.equal(params.get('partners_only'), '1')
        }
        active = undefined
      })
    }
  }

  return {
    steps,
    evidence,
    async checkpoint(name: string) {
      const checkpoint = checkpoints.get(name)
      if (!checkpoint)
        return false
      await checkpoint()
      return true
    },
    matchingRequest(url: URL, request: Request) {
      const params = url.searchParams
      if (!active || request.method !== 'GET' || url.pathname !== '/api/businesses')
        return undefined
      if (params.get('limit') !== (active.screen === 'home' ? '80' : '20'))
        return undefined
      // Discover can mount with its default catalog before it receives the deep link.
      // Wait for the requested search on entry, then record every retry.
      if (active.screen === 'discover' && active.opening
        && (params.get('lat') !== String(location.latitude) || params.get('lng') !== String(location.longitude)
        || params.get('fulfilment') !== 'pickup' || params.get('partners_only') !== '1'))
        return undefined
      const { attempt } = active
      return {
        unavailable: attempt.expectedStatus === 503,
        record(status: number) {
          attempt.requests.push({ query: params.toString(), language: request.headers.get('accept-language') ?? '', status })
        },
      }
    },
    verify() {
      assert.equal(active, undefined)
      assert.equal(evidence.length, locales.length * 2)
      assert(evidence.every(visit => visit.attempts.length === 3))
      return evidence
    },
  }
}
