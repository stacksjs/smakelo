import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { AcceptanceLocale } from './android-checkout'
import { nativeLanguageOptions } from '../../resources/functions/native-language'
import { acceptanceCopy } from './android-checkout'
import { createOfflineCatalogProbe } from './offline-catalog'

export function prepareIosOfflineCatalog(locales: readonly AcceptanceLocale[]) {
  const steps: SimulatorStep[] = []
  const checkpoints = new Map<string, () => void | Promise<void>>()
  const probe = createOfflineCatalogProbe()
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
      steps.push(
        { command: 'exec', name: start },
        screen === 'home'
          ? { command: 'tab', text: copy.t('nav.home') }
          : { command: 'openurl', url: 'tipami://discover?region=wuppertal&fulfilment=pickup&partners=1' },
      )
      checkpoints.set(start, () => probe.begin(locale, screen))
      for (const [step, expectedStatus] of [['retry', 503], ['recover', 200]] as const) {
        const name = `${start}-${step}`
        steps.push(
          { command: 'scrollto', text: retry },
          { command: 'expectexact', text: copy.t('common.retry'), seconds: 20 },
          { command: 'exec', name },
          { command: 'tapid', text: retry },
        )
        checkpoints.set(name, () => probe.next(expectedStatus))
      }
      const finish = `${start}-finish`
      steps.push(
        { command: 'exec', name: finish },
        { command: 'expectid', text: screen === 'home' ? 'native-home-partner-card' : 'native-discover-card', seconds: 35 },
        { command: 'absentid', text: retry },
      )
      checkpoints.set(finish, probe.finish)
    }
  }

  return {
    steps,
    evidence: probe.evidence,
    async checkpoint(name: string) {
      const checkpoint = checkpoints.get(name)
      if (!checkpoint)
        return false
      await checkpoint()
      return true
    },
    matchingRequest: probe.matchingRequest,
    verify: () => probe.verify(locales),
  }
}
