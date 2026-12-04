import type { AcceptanceLocale } from './android-checkout'
import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { NATIVE_REGIONS } from '../../resources/functions/native-api'

export type CatalogScreen = 'home' | 'discover'

interface Attempt {
  expectedStatus: 503 | 200
  requests: { query: string, language: string, status: number }[]
}

interface CatalogVisit {
  locale: AcceptanceLocale
  screen: CatalogScreen
  attempts: Attempt[]
}

const wuppertal = NATIVE_REGIONS.find(region => region.slug === 'wuppertal')!

function filteredPickup(params: URLSearchParams) {
  return params.get('lat') === String(wuppertal.latitude) && params.get('lng') === String(wuppertal.longitude)
    && params.get('fulfilment') === 'pickup' && params.get('partners_only') === '1'
}

export function createOfflineCatalogProbe() {
  const evidence: CatalogVisit[] = []
  let active: CatalogVisit | undefined

  return {
    evidence,
    begin(locale: AcceptanceLocale, screen: CatalogScreen) {
      assert.equal(active, undefined)
      active = { locale, screen, attempts: [{ expectedStatus: 503, requests: [] }] }
      evidence.push(active)
    },
    next(expectedStatus: 503 | 200) {
      assert(active)
      const previous = active.attempts.at(-1)!
      assert(previous.requests.some(request => request.status === 503), 'The catalog returned an outage before Retry appeared')
      active.attempts.push({ expectedStatus, requests: [] })
    },
    async finish() {
      assert(active)
      const { locale, screen, attempts } = active
      const final = attempts.at(-1)!
      await waitFor(() => final.requests.some(request => request.status === 200), 20_000, { label: 'Retry reaches the recovered catalog' })
      assert.deepEqual(attempts.map(attempt => attempt.expectedStatus), [503, 503, 200])
      assert(attempts.every(attempt => attempt.requests.every(request => request.status === attempt.expectedStatus && request.language === locale)))
      const queries = [...new Set(attempts.flatMap(attempt => attempt.requests.map(request => request.query)))]
      assert.equal(queries.length, 1, 'Every retry preserves the original catalog query')
      if (screen === 'discover')
        assert(filteredPickup(new URLSearchParams(queries[0])), 'Discover keeps Wuppertal, pickup, and orderable-only')
      active = undefined
    },
    matchingRequest(url: URL, request: Request) {
      const params = url.searchParams
      if (!active || request.method !== 'GET' || url.pathname !== '/api/businesses')
        return undefined
      if (params.get('limit') !== (active.screen === 'home' ? '80' : '20'))
        return undefined
      const language = request.headers.get('accept-language') ?? ''
      // A previous language or Discover's default filters can still be
      // loading on entry. Once the target search begins, record every retry.
      if (active.attempts.length === 1 && (language !== active.locale || (active.screen === 'discover' && !filteredPickup(params))))
        return undefined
      const attempt = active.attempts.at(-1)!
      return {
        unavailable: attempt.expectedStatus === 503,
        record(status: number) {
          attempt.requests.push({ query: params.toString(), language, status })
        },
      }
    },
    verify(locales: readonly AcceptanceLocale[]) {
      assert.equal(active, undefined)
      assert.deepEqual(evidence.map(({ locale, screen }) => [locale, screen]), locales.flatMap(locale => [[locale, 'home'], [locale, 'discover']]))
      assert(evidence.every(visit => visit.attempts.length === 3))
      return evidence
    },
  }
}
