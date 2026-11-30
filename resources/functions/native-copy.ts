import type { I18n, Translations } from '@stacksjs/i18n/client'
import type { NativeCraft } from '@stacksjs/stx/native'
import { useI18n } from '@stacksjs/i18n/stx'
import { onMount } from '@stacksjs/stx'
import de from '../../locales/de.yml'
import en from '../../locales/en.yml'
import nl from '../../locales/nl.yml'
import { nativeLanguage, onNativeLanguageChange } from './native-language'

const messages = { en, de, nl } as Translations
const tabs = [
  { id: '/', key: 'nav.home' },
  { id: '/discover', key: 'nav.discover' },
  { id: '/saved', key: 'nav.favorites' },
  { id: '/orders', key: 'nav.orders' },
  { id: '/account', key: 'nav.account' },
]

export function nativeOrderStatus(copy: I18n, status: unknown, orderType?: unknown): string {
  if (status === 'SHIPPED') {
    if (orderType === 'PICKUP')
      return copy.t('tracking.pickup_ready')
    return copy.t(orderType === 'DELIVERY' ? 'tracking.courier_ready' : 'native.tracking.ready_for_handoff')
  }
  const key = `status.${String(status ?? '').toLowerCase()}`
  return copy.t(copy.te(key) ? key : 'status.unavailable')
}

export function nativeBusinessType(copy: I18n, type: unknown): string {
  const key = `type.${String(type ?? '')}`
  return copy.te(key) ? copy.t(key) : ''
}

export function announceNativeCopy(host: NativeCraft, text: string): void {
  // Craft supplies this through the platform prelude. The STX host type does not declare it.
  const accessibility = (host as NativeCraft & {
    accessibility?: { announce: (text: string, options: { polite: boolean }) => Promise<void> }
  }).accessibility
  void accessibility?.announce(text, { polite: true }).catch(() => {})
}

export function useNativeCopy(host: NativeCraft, titleKey?: string, largeTitle = true) {
  const copy = useI18n({ locale: nativeLanguage(host), messages })

  function refresh() {
    copy.setLocale(nativeLanguage(host))
    if (titleKey)
      host.navigation.setOptions({ title: copy.t(titleKey), largeTitle })
    host.navigation.setChrome({
      tabItems: tabs.map(({ id, key }) => {
        const title = copy.t(key)
        return { id, title, accessibilityLabel: title }
      }),
    })
  }

  onMount(() => {
    refresh()
    const unsubscribeLanguage = onNativeLanguageChange(host, refresh)
    const unsubscribeAppear = host.navigation.onAppear(refresh)
    return () => {
      unsubscribeLanguage()
      unsubscribeAppear()
    }
  })

  return { copy, refresh }
}
