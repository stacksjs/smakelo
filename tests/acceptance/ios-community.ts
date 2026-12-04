import type { SimulatorStep } from '@stacksjs/mobile/testing'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { communityBuyer, communityMerchant, communityPlace, merchantReply, prepareCommunityFixture } from './community-fixture'

function tapAfterScrolling(id: string): SimulatorStep[] {
  return [{ command: 'scrollto', text: id }, { command: 'tapid', text: id }]
}

export async function prepareIosCommunity(origin: string) {
  const fixture = await prepareCommunityFixture(origin)
  const expand = `native-community-thread-${fixture.threadId}`
  const replyInput = `native-community-reply-input-${fixture.threadId}`
  const openPlace: SimulatorStep[] = [
    { command: 'openurl', url: `tipami://places/${communityPlace}` },
    { command: 'expectid', text: 'native-place-scroll', seconds: 45 },
    ...tapAfterScrolling('native-place-community-link'),
    { command: 'expectid', text: 'native-place-community-title' },
    { command: 'scrollto', text: fixture.threadText },
  ]
  function signIn(email: string): SimulatorStep[] {
    return [
      { command: 'tab', text: 'Account' },
      { command: 'scrollto', text: 'native-account-email' },
      { command: 'typeid', id: 'native-account-email', text: email },
      { command: 'typeid', id: 'native-account-password', text: DEMO_PASSWORD },
      { command: 'return' },
      { command: 'scrollto', text: 'Sign in' },
      { command: 'tapexact', text: 'Sign in' },
      { command: 'expectexact', text: 'Sign out', seconds: 45 },
    ]
  }
  const signOut: SimulatorStep[] = [
    { command: 'back' },
    { command: 'tab', text: 'Account' },
    { command: 'expectid', text: 'native-account-scroll', seconds: 40 },
    { command: 'scrollto', text: 'Sign out' },
    { command: 'tapexact', text: 'Sign out' },
    { command: 'expectid', text: 'native-account-email', seconds: 40 },
  ]
  const dismissKeyboardTip: SimulatorStep = {
    command: 'iftext',
    text: 'Speed up your typing',
    step: { command: 'tapexact', text: 'Continue' },
  }
  const steps: SimulatorStep[] = [
    ...openPlace,
    ...tapAfterScrolling(expand),
    { command: 'scrollto', text: fixture.expandedReply },
    { command: 'shot', name: 'community-guest-expanded' },
    ...signIn(communityBuyer),
    ...openPlace,
    { command: 'absent', text: fixture.expandedReply },
    ...tapAfterScrolling(`native-community-remove-reply-${fixture.withdrawnReplyId}`),
    { command: 'expect', text: fixture.expandedReply, seconds: 25 },
    { command: 'absent', text: fixture.withdrawnReply },
    { command: 'absentid', text: expand },
    ...tapAfterScrolling('native-community-more-questions'),
    { command: 'scrollto', text: fixture.olderText },
    ...tapAfterScrolling(`native-community-remove-question-${fixture.olderId}`),
    ...signOut,
    ...signIn(communityMerchant),
    ...openPlace,
    ...tapAfterScrolling(`native-community-answer-${fixture.threadId}`),
    { command: 'scrollto', text: replyInput },
    { command: 'typeid', id: replyInput, text: merchantReply },
    dismissKeyboardTip,
    { command: 'swipe', direction: 'up' },
    ...tapAfterScrolling(`native-community-reply-submit-${fixture.threadId}`),
    // The draft already contains the reply text. Only the published answer carries the business badge.
    { command: 'expect', text: 'From the business', seconds: 25 },
    { command: 'scrollto', text: merchantReply },
    { command: 'absentid', text: replyInput },
    { command: 'scrollto', text: 'From the business' },
    { command: 'expectexact', text: 'From the business', seconds: 25 },
    dismissKeyboardTip,
    { command: 'shot', name: 'community-business-reply' },
    ...signOut,
    { command: 'tab', text: 'Home' },
  ]
  const observedRoutes = [
    [`GET /api/questions/${fixture.threadId}/answers`, 'read-thread'],
    [`POST /api/answers/${fixture.withdrawnReplyId}/withdraw`, 'withdraw-reply'],
    [`POST /api/questions/${fixture.olderId}/withdraw`, 'withdraw-question'],
    [`POST /api/questions/${fixture.threadId}/answers`, 'publish-reply'],
  ] as const
  return { steps, observedRoutes, verify: fixture.verify }
}
