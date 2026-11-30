import type { NativeCraft } from '@stacksjs/stx/native'
import site from '../../config/site'

export type NativeLanguage = keyof typeof site.i18n.labels
export const NATIVE_LANGUAGE_PREFERENCE = 'tipami-language'
export const nativeLanguageOptions = (Object.keys(site.i18n.labels) as NativeLanguage[]).map(code => ({
  code,
  label: site.i18n.labels[code],
}))

export interface NativeLanguageHost {
  snapshots?: { get: (name: string) => unknown }
}

function supportedLanguage(value: string): NativeLanguage | undefined {
  const code = value.toLowerCase().split('-')[0]
  return nativeLanguageOptions.find(entry => entry.code === code)?.code
}

export function nativeLanguage(host: NativeLanguageHost): NativeLanguage {
  const preference = host.snapshots?.get(NATIVE_LANGUAGE_PREFERENCE)
  if (typeof preference === 'string') {
    const language = supportedLanguage(preference)
    if (language)
      return language
  }

  const device = globalThis.navigator
  for (const tag of device?.languages ?? [device?.language ?? '']) {
    const language = supportedLanguage(tag)
    if (language)
      return language
  }
  return site.i18n.defaultLocale as NativeLanguage
}

export function nativeLocalizedPath(path: `/${string}`, language: string): string {
  return language === site.i18n.defaultLocale ? path : `/${language}${path}`
}

export function onNativeLanguageChange(host: NativeCraft, callback: () => void): () => void {
  return host.snapshots.onChange((name) => {
    if (name === NATIVE_LANGUAGE_PREFERENCE)
      callback()
  })
}
