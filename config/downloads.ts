export const appDownloadVariables = {
  ios: 'IOS_DOWNLOAD_URL',
  android: 'ANDROID_DOWNLOAD_URL',
  desktop: 'DESKTOP_DOWNLOAD_URL',
} as const

export function appDownloadUrl(value?: string): string | undefined {
  const configured = value?.trim()
  if (!configured || !/^https:\/\//i.test(configured) || /\s/.test(configured))
    return

  const url = URL.parse(configured)
  if (url?.protocol === 'https:' && !url.username && !url.password)
    return url.href
}
