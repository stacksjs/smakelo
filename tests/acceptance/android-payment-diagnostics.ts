export const chromePackage = 'com.android.chrome'

/** Report only known, visible Chrome landmarks. The raw tree can contain payment details. */
export function chromeCheckoutSurface(nodes: Array<Record<string, string>>) {
  const visible = nodes.filter((node) => {
    if (node.package !== chromePackage || node.class === 'android.widget.EditText')
      return false
    const bounds = node.bounds?.match(/-?\d+/g)?.map(Number)
    return bounds?.length === 4 && bounds[2] > bounds[0] && bounds[3] > bounds[1]
  })
  const labels = visible.flatMap(node => [node.text, node['content-desc']]).filter(Boolean)
    .map(label => label.replace(/\s+/g, ' ').trim())
  return {
    checkoutHeading: labels.includes('Pay for your Tipami order'),
    stripeTestMode: labels.includes('Stripe test mode'),
    returnAction: labels.includes('Return to Tipami'),
    tabCrashed: labels.includes('Aw, Snap!'),
    customTabToolbar: visible.some(node => node['resource-id'] === `${chromePackage}:id/custom_tabs_toolbar`),
    browserNetworkError: labels.map(label => /\b(?:net::)?ERR_[A-Z0-9_]+\b/.exec(label)?.[0]).find(Boolean),
  }
}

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

export function chromeProcessKills(log: string, since: number) {
  return log.split('\n').flatMap((line) => {
    const record = /^\s*(\d+\.\d+)\s+.*?\b(am_kill|lmkd|lowmemorykiller)\s*:\s*(.*)$/.exec(line)
    if (!record)
      return []

    const [, timestamp, tag, detail] = record
    const at = Math.round(Number(timestamp) * 1000)
    if (at < since)
      return []

    const source = tag === 'am_kill' ? 'activity-manager' : 'low-memory-killer'
    // am_kill uses a fixed event schema. The native LMKD uses a text log.
    const kill = tag === 'am_kill'
      ? /^\[\d+,(?<pid>\d+),(?<process>[\w.:]+),(?<adj>-?\d+),/.exec(detail)
      : /^Kill '(?<process>[\w.:]+)' \((?<pid>\d+)\), uid \d+, oom_score_adj (?<adj>-?\d+) /.exec(detail)
    const groups = kill?.groups
    if (!groups || !/^com\.android\.chrome(?::[\w.:]+)?$/.test(groups.process))
      return []

    return [{ at, pid: Number(groups.pid), process: groups.process, source, oomScoreAdj: Number(groups.adj) }]
  })
}

export function chromeExitReasons(dump: string) {
  const records = dump.split(/^\s*ApplicationExitInfo #\d+:/m).slice(1)
  return records.flatMap((record) => {
    const pid = /^\s*(?:timestamp=[^\r\n]*?[ \t]+)?pid=(\d+)\b/m.exec(record)?.[1]
    const processLine = /^\s*process=(com\.android\.chrome(?::[\w.:]+)?)(?=\s|$)([^\r\n]*)/m.exec(record)
    const process = processLine?.[1]
    const reason = /\breason=(\d+ \([A-Z0-9_ ]+\))/.exec(processLine?.[2] ?? '')?.[1]
      ?? /^\s*reason=(\d+ \([A-Z0-9_ ]+\))(?=\s|$)/m.exec(record)?.[1]
    const subreason = /\bsubreason=(\d+ \([A-Z0-9_ ]+\))/.exec(processLine?.[2] ?? '')?.[1]
      ?? /^\s*subreason=(\d+ \([A-Z0-9_ ]+\))(?=\s|$)/m.exec(record)?.[1]
    const status = /\bstatus=(-?\d+)(?=\s|$)/.exec(processLine?.[2] ?? '')?.[1]
      ?? /^\s*(?:(?:reason|subreason)=\d+ \([A-Z0-9_ ]+\) +)*status=(-?\d+)(?=\s|$)/m.exec(record)?.[1]
    if (!pid || !process || !reason)
      return []
    return [{ pid: Number(pid), process, reason, subreason, ...(status === undefined ? {} : { status: Number(status) }) }]
  }).slice(0, 12)
}
