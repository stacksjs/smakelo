const paymentLabels = [
  'Stripe test mode',
  'Setting up payment…',
  'Card number',
  'Expiration date',
  'Security code',
  'Pay in test mode',
  'Payment could not be verified. Try again.',
] as const

const fieldNames = {
  cardNumber: ['cardnumber', 'ccnumber'],
  expiration: ['expiration', 'expirationdate', 'expiry', 'ccexp', 'mmyy'],
  securityCode: ['securitycode', 'cvc', 'cvv', 'cccsc'],
  postalCode: ['zipcode', 'postalcode', 'billingpostalcode'],
}

const editableRoles = ['TextField', 'SecureTextField', 'TextView']

/** Identify Apple's payment consent controls without returning their labels. */
export function reportPaymentConsent(snapshot: string) {
  let promptPresent = false
  let continueButtonPresent = false

  for (const line of snapshot.split('\n')) {
    const node = /^\s*(Alert|StaticText|Button),/.exec(line)
    if (!node)
      continue

    if (node[1] === 'Button' && /, label: 'Continue'(?=,|$)/.test(line))
      continueButtonPresent = true
    if (node[1] !== 'Button' && /, label: '[^'\n]*Wants to Use\s+[“"]tipami\.org[”"] to Sign In'(?=,|$)/.test(line))
      promptPresent = true
  }

  return { promptPresent, continueButtonPresent }
}

/** Report the WebKit subtree and known field names without returning any AX text or values. */
export function reportPaymentAccessibility(snapshot: string) {
  const labels: Record<string, boolean> = Object.fromEntries(paymentLabels.map(label => [label, false]))
  const fieldAttributes: Partial<Record<keyof typeof fieldNames, Set<string>>> = {}
  const editableRolesInWebViews: Record<string, number> = {}
  let webViewCount = 0
  let webViewIndent: number | undefined

  for (const line of snapshot.split('\n')) {
    const node = /^(\s*)([a-zA-Z]+),/.exec(line)
    if (!node)
      continue
    const indent = node[1]!.length
    const role = node[2]!
    if (webViewIndent !== undefined && indent <= webViewIndent)
      webViewIndent = undefined
    if (role === 'WebView') {
      webViewCount++
      webViewIndent ??= indent
    }
    if (webViewIndent === undefined)
      continue
    if (editableRoles.includes(role))
      editableRolesInWebViews[role] = (editableRolesInWebViews[role] ?? 0) + 1
    for (const attribute of line.matchAll(/, (label|identifier|placeholderValue|value): '([^']*)'/g)) {
      const name = attribute[1]!
      const value = attribute[2]!
      if (name === 'label' && Object.hasOwn(labels, value))
        labels[value] = true
      if (!editableRoles.includes(role))
        continue
      const normalized = value.toLowerCase().replace(/[^a-z0-9]/g, '')
      for (const field of Object.keys(fieldNames) as (keyof typeof fieldNames)[]) {
        if (fieldNames[field].includes(normalized))
          (fieldAttributes[field] ??= new Set()).add(name)
      }
    }
  }

  return {
    webViewCount,
    labels,
    editableRolesInWebViews,
    fieldAttributes: Object.fromEntries(Object.entries(fieldAttributes).map(([field, attributes]) => [field, [...attributes].sort()])),
  }
}
