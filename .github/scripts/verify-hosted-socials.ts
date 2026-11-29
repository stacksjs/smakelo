import { strict as assert } from 'node:assert'

const origin = new URL(process.env.SITE_URL ?? '').origin
const fetchOptions = { redirect: 'manual', signal: AbortSignal.timeout(15_000) } as const
const account = await fetch(`${origin}/api/account`, fetchOptions)
assert.equal(account.status, 200, 'The Tipami account API must be available.')
const { data } = await account.json()

for (const [provider, available, providerHost, cookiePolicy] of [
  ['google', process.env.OAUTH_GOOGLE === 'true', 'accounts.google.com', /SameSite=Lax/i],
  ['apple', process.env.OAUTH_APPLE === 'true', 'appleid.apple.com', /SameSite=None/i],
] as const) {
  assert.equal(
    data.providers?.find((entry: { name: string }) => entry.name === provider)?.configured,
    available,
    `The account API must report the configured status of ${provider}.`,
  )
  const response = await fetch(`${origin}/auth/${provider}?redirect_to=/account`, fetchOptions)
  assert.equal(response.status, available ? 302 : 404, `Unexpected ${provider} sign-in status.`)
  if (!available)
    continue

  const authorize = new URL(response.headers.get('location') ?? '')
  assert(authorize.protocol === 'https:' && authorize.hostname === providerHost, `Unexpected ${provider} authorization host.`)
  assert(authorize.searchParams.get('redirect_uri') === `${origin}/auth/${provider}/callback`, `Incorrect ${provider} callback URL.`)
  assert(authorize.searchParams.has('state'), `The ${provider} redirect must include state.`)
  const cookie = response.headers.get('set-cookie') ?? ''
  assert(/HttpOnly/i.test(cookie) && /Secure/i.test(cookie) && cookiePolicy.test(cookie), `Incorrect ${provider} OAuth cookie policy.`)
  if (provider === 'apple')
    assert(authorize.searchParams.get('response_mode') === 'form_post' && authorize.searchParams.has('nonce'), 'Apple must use its browser-bound form callback.')
}

console.log('Hosted account provider status and enabled OAuth redirects match deployment configuration.')
