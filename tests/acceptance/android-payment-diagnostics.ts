export const chromePackage = 'com.android.chrome'

export function chromePageKind(value: string, origin: string) {
  if (!URL.canParse(value))
    return 'unaddressed'
  const url = new URL(value)
  if (url.origin === origin) {
    if (url.pathname === '/api/payment/notice')
      return 'sandbox-preflight'
    if (/^\/(?:(?:de|nl)\/)?payment\/native\/?$/.test(url.pathname))
      return 'hosted-payment'
    return 'other-tipami'
  }
  if (url.protocol === 'chrome-error:')
    return 'browser-error-page'
  if (url.protocol === 'about:' || url.protocol === 'chrome:')
    return 'browser-internal-page'
  return 'other-page'
}

export function chromeExitReasons(dump: string) {
  const records = dump.split(/^\s*ApplicationExitInfo #\d+:/m).slice(1)
  return records.flatMap((record) => {
    const pid = /^\s*pid=(\d+)\s*$/m.exec(record)?.[1]
    const process = /^\s*process=(com\.android\.chrome(?::[\w.:]+)?)\s*$/m.exec(record)?.[1]
    const reason = /^\s*reason=(\d+ \([A-Z0-9_ ]+\))\s*$/m.exec(record)?.[1]
    const subreason = /^\s*subreason=(\d+ \([A-Z0-9_ ]+\))\s*$/m.exec(record)?.[1]
    if (!pid || !process || !reason)
      return []
    return [{ pid: Number(pid), process, reason, subreason }]
  }).slice(0, 12)
}
