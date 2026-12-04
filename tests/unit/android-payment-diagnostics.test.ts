import { expect, test } from 'bun:test'
import { androidActivityFinishReason, chromeCheckoutSurface, chromeExitReasons, chromePageKind, chromeProcessKills, redactCheckoutAlert } from '../acceptance/android-payment-diagnostics'

test('keeps the sandbox payment alert actionable and redacts fixture and provider values', () => {
  expect(redactCheckoutAlert('  Your bank did not approve the payment.\n Try again. ')).toBe('Your bank did not approve the payment. Try again.')
  expect(redactCheckoutAlert('Could not verify Tipami Sandbox Buyer, buyer@example.com, pi_Abc_secret_Def, https://example.com/private and 123456.'))
    .toBe('Could not verify [buyer], [email] [identifier], [url] and [value]')
})

test('classifies browser targets without exporting URLs, payment grants, or redirect data', () => {
  const origin = 'https://tipami.org'
  expect(chromePageKind(`${origin}/payment/native?attempt=private#grant`, origin)).toBe('hosted-payment')
  expect(chromePageKind(`${origin}/de/payment/native#private`, origin)).toBe('hosted-payment')
  expect(chromePageKind(`${origin}/api/payment/notice`, origin)).toBe('sandbox-preflight')
  expect(chromePageKind('chrome-error://chromewebdata/', origin)).toBe('browser-error-page')
  expect(chromePageKind('https://other.example/payment/native?attempt=private', origin)).toBe('other-page')
  expect(chromePageKind('https://pm-redirects.stripe.com/redirect/private', origin)).toBe('stripe-payment-redirect')
  expect(chromePageKind('https://hooks.stripe.com/redirect?client_secret=private', origin)).toBe('stripe-page')
  expect(chromePageKind('about:blank', origin)).toBe('browser-internal-page')
  expect(chromePageKind('', origin)).toBe('unaddressed')
})

test('reports visible Chrome checkout landmarks without retaining fields, hidden content, or arbitrary labels', () => {
  const node = { package: 'com.android.chrome', bounds: '[10,20][100,200]', class: 'android.widget.TextView' }

  expect(chromeCheckoutSurface([
    { ...node, text: 'Pay for your Tipami order' },
    { ...node, 'content-desc': '  Stripe  test mode  ' },
    { ...node, 'resource-id': 'com.android.chrome:id/custom_tabs_toolbar', text: 'https://tipami.org/payment/native#private' },
    { ...node, class: 'android.widget.EditText', text: 'Aw, Snap!' },
    { ...node, bounds: '[0,0][0,0]', text: 'net::ERR_CONNECTION_RESET' },
    { ...node, package: 'org.tipami.app', text: 'Return to Tipami' },
    { ...node, text: 'Page unavailable: net::ERR_ADDRESS_UNREACHABLE https://tipami.org/payment/native#private' },
  ])).toEqual({
    checkoutHeading: true,
    stripeTestMode: true,
    returnAction: false,
    tabCrashed: false,
    customTabToolbar: true,
    browserNetworkError: 'net::ERR_ADDRESS_UNREACHABLE',
  })
})

test('extracts the Android activity finish reason without preserving unchecked details', () => {
  const activity = '[0,48264,19,com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity,'
  expect(androidActivityFinishReason(activity + 'app-request]')).toBe('app-request')
  expect(androidActivityFinishReason(activity + 'https://tipami.org/payment/native?attempt=private]')).toBeUndefined()
})

test('keeps only Chrome process IDs and Android exit codes from the device report', () => {
  const result = chromeExitReasons(`
  ApplicationExitInfo #0:
    timestamp=2026-12-03 20:37:28.743 pid=4812 realUid=10154 packageUid=10154 definingUid=10154 user=0
    process=com.android.chrome reason=5 (CRASH_NATIVE) subreason=0 (UNKNOWN) status=0
    importance=100 pss=0 rss=0 description=intent=https://tipami.org/payment/native#secret state=empty trace=null
  ApplicationExitInfo #1:
    pid=4813
    process=com.android.chrome:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0
    reason=2 (SIGNALED) status=9
    subreason=0 (UNKNOWN)
  ApplicationExitInfo #2:
    pid=4814
    process=org.tipami.app
    reason=1 (EXIT SELF)
`)
  expect(result).toEqual([
    { pid: 4812, process: 'com.android.chrome', reason: '5 (CRASH_NATIVE)', subreason: '0 (UNKNOWN)', status: 0 },
    { pid: 4813, process: 'com.android.chrome:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0',
      reason: '2 (SIGNALED)', subreason: '0 (UNKNOWN)', status: 9 },
  ])
})

test('correlates Android process-kill records without exposing their raw descriptions', () => {
  const log = `
1770000001.240  443  443 I lowmemorykiller: Kill 'com.android.chrome' (4812), uid 10112, oom_score_adj 0 to free 1000kB rss; reason: device detail
1770000001.320  785  920 I am_kill : [0,4813,com.android.chrome:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0,950, private detail,300]
1770000001.331  785  920 I am_kill : [0,4814,org.tipami.app,900,cached,250]
1770000001.350  785  920 I am_kill : [0,4815,unrelated.com.android.chrome,900,cached,250]
1769999999.900  443  443 I lowmemorykiller: Kill 'com.android.chrome' (4800), uid 10112, oom_score_adj 0 to free 1000kB rss
`
  expect(chromeProcessKills(log, 1770000000000)).toEqual([
    { at: 1770000001240, pid: 4812, process: 'com.android.chrome', source: 'low-memory-killer', oomScoreAdj: 0 },
    { at: 1770000001320, pid: 4813, process: 'com.android.chrome:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0', source: 'activity-manager', oomScoreAdj: 950 },
  ])
})
