import { strict as assert } from 'node:assert'
import { resolve } from 'node:path'
import process from 'node:process'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { startAndroidDevice } from './android-device'
import { communityBuyer, communityMerchant, communityPlace, merchantReply, prepareCommunityFixture } from './community-fixture'

const [apk, , artifacts] = Bun.argv.slice(2)
const sdk = process.env.ANDROID_HOME
assert(apk && artifacts && sdk, 'Supply the QA APK, seeded database, artifact directory, and Android SDK')
const fixture = await prepareCommunityFixture('http://localhost:47227')
const device = await startAndroidDevice(sdk, artifacts)

async function openPlace() {
  await device.open(`places/${communityPlace}`)
  await device.visible('native-place-scroll')
  await device.press('native-place-community-link', 'down')
  await device.visible('native-place-community-title')
  await device.visible(fixture.threadText, 'down')
}

async function signIn(email: string) {
  await device.press('Account')
  await device.enterText('native-account-email', email)
  await device.enterText('native-account-password', DEMO_PASSWORD, false)
  await device.press('Sign in')
  await device.visible('Sign out', 'up')
  await device.press('Home')
}

try {
  await device.adb('reverse', 'tcp:47227', 'tcp:47227')
  await device.adb('install', apk)
  await openPlace()
  await device.press(`native-community-thread-${fixture.threadId}`, 'down')
  await device.visible(fixture.expandedReply, 'down')
  await device.screenshot('community-guest-expanded')
  await device.press('Back')
  console.log('Android guest expanded the discussion and read its fourth reply.')

  await signIn(communityBuyer)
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
  await device.press('Account')
  await device.press('Sign out', 'up')
  await device.visible('Sign in to Tipami')

  await signIn(communityMerchant)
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
  await device.dispose()
}
