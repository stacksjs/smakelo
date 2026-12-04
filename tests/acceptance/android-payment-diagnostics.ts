export const chromePackage = 'com.android.chrome'

/** Keep buyer-visible sandbox error copy while removing addresses, IDs, and credentials. */
export function redactCheckoutAlert(message: string): string {
  return message.trim()
    .replace(/Tipami Sandbox Buyer/gi, '[buyer]')
    .replace(/\S*@\S+/g, '[email]')
    .replace(/[a-z][a-z\d+.-]*:\/\/\S+/gi, '[url]')
    .replace(/\b[a-z]+_[a-z\d_]+\b/gi, '[identifier]')
    .replace(/\S*\d\S*/g, '[value]')
    .replace(/\s+/g, ' ')
    .slice(0, 240)
}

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
  if (url.protocol === 'https:' && url.hostname === 'pm-redirects.stripe.com')
    return 'stripe-payment-redirect'
  if (url.protocol === 'https:' && url.hostname.endsWith('.stripe.com'))
    return 'stripe-page'
  return 'other-page'
}

export function androidActivityFinishReason(detail: string): string | undefined {
  // wm_finish_activity contains user, activity token, task, component, and reason.
  return /^\[-?\d+,-?\d+,-?\d+,[\w.$/]+,([a-z][a-z -]{0,63})\]$/i.exec(detail)?.[1]
}

export function chromeExitReasons(dump: string) {
  const records = dump.split(/^\s*ApplicationExitInfo #\d+:/m).slice(1)
  return records.flatMap((record) => {
    const pid = /^\s*(?:timestamp=[^\r\n]*?[ \t]+)?pid=(\d+)\b/m.exec(record)?.[1]
    const processLine = /^\s*process=(com\.android\.chrome(?::[\w.:]+)?)(?=\s|$)([^\r\n]*)/m.exec(record)
    const process = processLine?.[1]
    const reason = /\breason=(\d+ \([A-Z0-9_ ]+\))/.exec(processLine?.[2] ?? '')?.[1]
      ?? /^\s*reason=(\d+ \([A-Z0-9_ ]+\))\s*$/m.exec(record)?.[1]
    const subreason = /\bsubreason=(\d+ \([A-Z0-9_ ]+\))/.exec(processLine?.[2] ?? '')?.[1]
      ?? /^\s*subreason=(\d+ \([A-Z0-9_ ]+\))\s*$/m.exec(record)?.[1]
    if (!pid || !process || !reason)
      return []
    return [{ pid: Number(pid), process, reason, subreason }]
  }).slice(0, 12)
}
