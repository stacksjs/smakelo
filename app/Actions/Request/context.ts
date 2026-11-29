import { config, scopedRequestSnapshot, useRequestEvent } from '@stacksjs/config'

/** Parameters from the request being rendered, or an empty record during a build. */
export function requestQuery(): Record<string, string> {
  return useRequestEvent().query
}

/** Locale chosen by the views server, with the app default for requestless renders. */
export function requestLocale(): string {
  return scopedRequestSnapshot()?.locale || config.app?.locale || 'en'
}

/** The public storefront origin used by printed and digital QR codes. */
export function storefrontOrigin(): string {
  const configured = String(config.app?.url ?? '')

  if (!configured)
    return 'http://localhost:3000'

  const url = /^https?:\/\//.test(configured) ? configured : `https://${configured}`
  return new URL(url).origin
}
