import { expect, test } from 'bun:test'
import { chromeExitReasons, chromePageKind } from '../acceptance/android-payment-diagnostics'

test('classifies browser targets without exporting URLs, payment grants, or redirect data', () => {
  const origin = 'https://tipami.org'
  expect(chromePageKind(`${origin}/payment/native?attempt=private#grant`, origin)).toBe('hosted-payment')
  expect(chromePageKind(`${origin}/de/payment/native#private`, origin)).toBe('hosted-payment')
  expect(chromePageKind(`${origin}/api/payment/notice`, origin)).toBe('sandbox-preflight')
  expect(chromePageKind('chrome-error://chromewebdata/', origin)).toBe('browser-error-page')
  expect(chromePageKind('https://other.example/payment/native?attempt=private', origin)).toBe('other-page')
  expect(chromePageKind('about:blank', origin)).toBe('browser-internal-page')
  expect(chromePageKind('', origin)).toBe('unaddressed')
})

test('keeps only Chrome process IDs and Android exit codes from the device report', () => {
  const result = chromeExitReasons(`
  ApplicationExitInfo #0:
    timestamp=2026-12-03 20:37:28.743
    pid=4812
    process=com.android.chrome
    reason=5 (CRASH NATIVE)
    subreason=0 (UNKNOWN)
    description=intent=https://tipami.org/payment/native#secret
  ApplicationExitInfo #1:
    pid=4813
    process=com.android.chrome:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0
    reason=2 (SIGNALED)
    subreason=0 (UNKNOWN)
  ApplicationExitInfo #2:
    pid=4814
    process=org.tipami.app
    reason=1 (EXIT SELF)
`)
  expect(result).toEqual([
    { pid: 4812, process: 'com.android.chrome', reason: '5 (CRASH NATIVE)', subreason: '0 (UNKNOWN)' },
    { pid: 4813, process: 'com.android.chrome:sandboxed_process0:org.chromium.content.app.SandboxedProcessService0:0',
      reason: '2 (SIGNALED)', subreason: '0 (UNKNOWN)' },
  ])
})
