import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { startAndroidDevice } from './android-device'
import { communityBuyer, communityMerchant, communityPlace, merchantReply, prepareCommunityFixture } from './community-fixture'

const [apk, , artifacts] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
assert(apk && artifacts && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')
const origin = 'http://localhost:47227'
const fixture = await prepareCommunityFixture(origin)
const device = await startAndroidDevice(sdk, artifacts)
const authTrace: {
  stage: string
  path: string
  status: number
  fixture?: { emailMatches: boolean, passwordMatches: boolean }
}[] = []
const accountTaps: { stage: string, bounds: string, x: number, y: number }[] = []
let stage = 'guest-discussion'
let signInStep = ''

// Use the same storefront through the device transport and retain only auth outcomes.
const upstream = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    const target = new URL(origin)
    target.pathname = url.pathname
    target.search = url.search
    const requestStage = stage
    const expectedBuyer = requestStage === 'buyer-sign-in' ? communityBuyer : communityMerchant
    const login = request.method === 'POST' && url.pathname === '/login'
    const input = login ? await request.clone().json().catch(() => null) as { email?: unknown, password?: unknown } | null : null
    const headers = new Headers(request.headers)
    for (const name of ['host', 'connection', 'content-length', 'transfer-encoding'])
      headers.delete(name)
    headers.set('accept-encoding', 'identity')
    const response = await fetch(target, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    })
    if (request.method === 'POST' && ['/login', '/logout', '/api/account/link'].includes(url.pathname))
      authTrace.push({
        stage: requestStage,
        path: url.pathname,
        status: response.status,
        ...(login ? { fixture: { emailMatches: input?.email === expectedBuyer, passwordMatches: input?.password === DEMO_PASSWORD } } : {}),
      })
    return response
  },
})

async function openPlace() {
  await device.open(`places/${communityPlace}`)
  await device.visible('native-place-scroll')
  await device.press('native-place-community-link', 'down')
  await device.visible('native-place-community-title')
  await device.visible(fixture.threadText, 'down')
}

async function openAccount() {
  const tab = await device.visible('craft-tab-/account', undefined, true)
  accountTaps.push({ stage, bounds: tab.bounds!, ...await device.tapNode(tab) })
  await device.visible('native-account-scroll')
}

async function signIn(email: string) {
  signInStep = 'open-account'
  await openAccount()
  signInStep = 'enter-credentials'
  await device.enterText('native-account-email', email)
  await device.enterText('native-account-password', DEMO_PASSWORD, false)
  signInStep = 'submit'
  await device.press('Sign in')
  signInStep = 'wait-for-sign-out'
  await device.visible('Sign out', 'up')
  signInStep = 'return-home'
  await device.press('Home')
  signInStep = ''
}

try {
  await device.adb('reverse', 'tcp:47227', `tcp:${upstream.port}`)
  await device.adb('install', apk)
  await openPlace()
  await device.press(`native-community-thread-${fixture.threadId}`, 'down')
  await device.visible(fixture.expandedReply, 'down')
  await device.screenshot('community-guest-expanded')
  await device.press('Back')
  console.log('Android guest expanded the discussion and read its fourth reply.')

  stage = 'buyer-sign-in'
  await signIn(communityBuyer)
  stage = 'buyer-withdrawals'
  await openPlace()
  await device.press(`native-community-remove-reply-${fixture.withdrawnReplyId}`, 'down')
  await device.visible(fixture.expandedReply, 'down')
  await device.visible(`native-community-answer-${fixture.threadId}`, 'down')
  const preview = await device.uiNodes()
  assert(!preview.some(node => node['resource-id'] === `native-community-thread-${fixture.threadId}`), 'Three answers fit in the preview')
  await device.press('native-community-more-questions', 'down')
  await device.visible(fixture.olderText, 'down')
  await device.press(`native-community-remove-question-${fixture.olderId}`, 'down')
  await device.press('Back')
  stage = 'buyer-sign-out'
  await openAccount()
  await device.press('Sign out', 'up')
  await device.visible('Sign in to Tipami')

  stage = 'merchant-sign-in'
  await signIn(communityMerchant)
  stage = 'merchant-reply'
  await openPlace()
  await device.press(`native-community-answer-${fixture.threadId}`, 'down')
  const replyInput = `native-community-reply-input-${fixture.threadId}`
  await device.visible(replyInput, 'down')
  await device.enterText(replyInput, merchantReply)
  await device.press(`native-community-reply-submit-${fixture.threadId}`, 'down')
  await device.visible('From the business', 'up')
  await device.visible(merchantReply, 'down')
  await device.screenshot('community-business-reply')
  await Bun.write(resolve(artifacts, 'community.json'), JSON.stringify(await fixture.verify(), null, 2))
  console.log('Android verified both buyer withdrawals and the restaurant’s business reply.')
}
catch (error) {
  const nodes = await device.uiNodes()
  await Bun.write(resolve(artifacts, 'community-ui.json'), JSON.stringify(nodes.map(node => ({
    id: node['resource-id'],
    label: node.class === 'android.widget.EditText' ? undefined : node.text || node['content-desc'],
    bounds: node.bounds,
    enabled: node.enabled,
  })), null, 2))
  throw error
}
finally {
  try {
    await Bun.write(resolve(artifacts, 'community-auth-trace.json'), JSON.stringify({ stage, signInStep, accountTaps, requests: authTrace }, null, 2))
  }
  finally {
    upstream.stop(true)
    await device.dispose()
  }
}
