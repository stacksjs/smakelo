import { strict as assert } from 'node:assert'
import { DEMO_OPERATOR_EMAIL, DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { dashboardLanguages, dashboardOrigin } from '../../config/dashboard'

const origin = new URL(Bun.argv[2] ?? dashboardOrigin).origin
const cookies = new Map<string, string>()

async function dashboardRequest(path: string | URL, options: RequestInit = {}) {
  const url = new URL(path, origin)
  assert.equal(url.origin, origin, 'The dashboard redirected outside its origin')
  const headers = new Headers(options.headers)
  if (cookies.size)
    headers.set('Cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '))

  const response = await fetch(url, { ...options, headers, redirect: 'manual', signal: AbortSignal.timeout(15_000) })
  for (const cookie of response.headers.getSetCookie()) {
    const [pair = ''] = cookie.split(';', 1)
    const separator = pair.indexOf('=')
    if (separator > 0)
      cookies.set(pair.slice(0, separator), pair.slice(separator + 1))
  }
  return response
}

const loginPage = await dashboardRequest('/login')
await loginPage.body?.cancel()
assert.equal(loginPage.status, 200, 'The dashboard sign-in page must load')
const csrf = cookies.get('X-CSRF-Token')
assert(csrf, 'The dashboard sign-in page must issue a CSRF token')

const login = await dashboardRequest('/login', {
  method: 'POST',
  headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'Origin': origin, 'X-CSRF-Token': csrf },
  body: JSON.stringify({ email: DEMO_OPERATOR_EMAIL, password: DEMO_PASSWORD }),
})
await login.body?.cancel()
assert.equal(login.status, 200, 'The demo operator must sign in')
assert(cookies.has('auth-token'), 'The dashboard must issue an operator session')

for (const { code } of dashboardLanguages) {
  const switched = await dashboardRequest(`/marketplace?section=orderSupport&locale=${code}`)
  await switched.body?.cancel()
  assert.equal(switched.status, 303, `Marketplace must redirect after selecting ${code}`)
  const location = switched.headers.get('Location')
  assert(location, `Marketplace must return a page for ${code}`)

  const page = await dashboardRequest(location)
  assert.equal(page.status, 200, `Order Support must load in ${code}`)
  let language: string | null = null
  let orderSupport = false
  const stylesheets = new Set<string>()
  await new HTMLRewriter()
    .on('section.marketplace-shell', { element: element => { language = element.getAttribute('lang') } })
    .on('#marketplace-order-support', { element: () => { orderSupport = true } })
    .on('link[rel=stylesheet][data-css=generated]', {
      element(element) {
        const href = element.getAttribute('href')
        if (href)
          stylesheets.add(href)
      },
    })
    .transform(page).text()

  assert.equal(language, code, 'Marketplace must render in the selected language')
  assert(orderSupport, `Marketplace must preserve the Order Support page in ${code}`)
  assert(stylesheets.size, `Order Support must link to a generated stylesheet in ${code}`)
  for (const href of stylesheets) {
    const url = new URL(href, page.url)
    assert.equal(url.origin, origin, 'The generated stylesheet must be served by the dashboard')
    const css = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) })
    assert.equal(css.status, 200, `Generated stylesheet ${url.pathname} must load in ${code}`)
    assert.match(css.headers.get('Content-Type') ?? '', /^text\/css(?:;|$)/i, `Generated stylesheet ${url.pathname} must be CSS`)
    assert((await css.text()).trim(), `Generated stylesheet ${url.pathname} must contain CSS`)
    console.log(`Order Support ${code} loaded ${url.pathname}`)
  }
}
