import { expect, test } from 'bun:test'
import { reportPaymentAccessibility, reportPaymentConsent } from '../acceptance/ios-payment-accessibility'

test('iOS payment diagnostics report only the consent prompt and button in the inspected hierarchy', () => {
  const report = reportPaymentConsent(`
    Alert, 0x1
      StaticText, 0x2, label: '“Tipami” Wants to Use “tipami.org” to Sign In'
      Button, 0x3, label: 'Continue', value: 'private-session-value'
  `)
  expect(report).toEqual({ promptPresent: true, continueButtonPresent: true })
  expect(JSON.stringify(report)).not.toContain('private-session-value')
  expect(reportPaymentConsent(`
    Alert, 0x1, label: '“Tipami” Wants to Use “another.example” to Sign In'
      StaticText, 0x2, label: 'Continue'
  `)).toEqual({ promptPresent: false, continueButtonPresent: false })
})

test('iOS payment diagnostics distinguish exposed Stripe inputs from the surrounding checkout', () => {
  const report = reportPaymentAccessibility(`
    Other, 0x1, identifier: 'tipami-state', value: 'private-session-value'
      TextField, 0x2, label: 'Card number', value: 'sensitive outside field'
      WebView, 0x3, value: 'https://tipami.org/payment/native?attempt=private'
        StaticText, 0x4, label: 'Stripe test mode'
        StaticText, 0x5, label: 'Card number'
        WebView, 0x6
          TextField, 0x7, identifier: 'cc-number', value: '4111111111111111'
          TextField, 0x8, placeholderValue: 'MM / YY'
          SecureTextField, 0x9, label: 'Security code', value: '123'
        Button, 0x10, label: 'Pay in test mode'
      TextField, 0x10, label: 'ZIP code'
  `)

  expect(report.webViewCount).toBe(2)
  expect(report.editableRolesInWebViews).toEqual({ TextField: 2, SecureTextField: 1 })
  expect(report.fieldAttributes).toEqual({ cardNumber: ['identifier'], expiration: ['placeholderValue'], securityCode: ['label'] })
  expect(report.labels['Pay in test mode']).toBe(true)
  const serialized = JSON.stringify(report)
  for (const secret of ['private-session-value', 'sensitive outside field', 'attempt=private', '4111111111111111', '0x8'])
    expect(serialized).not.toContain(secret)
})

test('iOS payment diagnostics can represent a rendered checkout whose editable fields are missing', () => {
  const report = reportPaymentAccessibility(`
    WebView, 0x1
      StaticText, 0x2, label: 'Stripe test mode'
      Other, 0x3, label: 'Secure payment input frame'
      Button, 0x4, label: 'Pay in test mode'
  `)

  expect(report.webViewCount).toBe(1)
  expect(report.labels['Stripe test mode']).toBe(true)
  expect(report.labels['Card number']).toBe(false)
  expect(report.editableRolesInWebViews).toEqual({})
  expect(report.fieldAttributes).toEqual({})
})
