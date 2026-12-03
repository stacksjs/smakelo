import { strict as assert } from 'node:assert'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { createNativeApi } from '../../resources/functions/native-api'

export const communityPlace = 'nonna-pia'
export const communityBuyer = 'customer@tipami.test'
export const communityMerchant = 'nonna@tipami.test'
export const merchantReply = 'The side room can seat six. Call when you are on the way.'

export async function prepareCommunityFixture(origin: string) {
  const local = new URL(origin)
  assert(['127.0.0.1', 'localhost'].includes(local.hostname), 'Community acceptance requires a disposable local storefront')
  const questionPath = `/api/businesses/${communityPlace}/questions`
  const visitor = crypto.randomUUID().replaceAll('-', '')
  const storage = new Map([['tipami.visitor', visitor]])
  const author = createNativeApi({
    secureStorage: { get: key => storage.get(key), set: (key, value) => { storage.set(key, value) } },
  }, origin)
  const login = await author.send('/login', 'POST', { email: communityBuyer, password: DEMO_PASSWORD })
  assert(login.ok && login.body?.access_token)
  await author.saveToken(login.body.access_token)
  const tag = crypto.randomUUID().slice(0, 8)
  const olderText = `Is the side room open on weekday afternoons? ${tag}`
  const threadText = `Can I bring six people for an early dinner? ${tag}`
  async function ask(body: string) {
    const posted = await author.send(questionPath, 'POST', { body })
    assert.equal(posted.status, 201)
    return Number(posted.body.data.id)
  }
  const olderId = await ask(olderText)
  for (const question of ['a booth', 'a high chair', 'a patio seat', 'a quiet table'])
    await ask(`Can I request ${question}? ${tag}`)
  const threadId = await ask(threadText)
  const repliesPath = `/api/questions/${threadId}/answers`
  const withdrawnReply = 'We have two children.'
  const expandedReply = `We can also arrive before six. ${tag}`
  let withdrawnReplyId = 0
  for (const body of [withdrawnReply, 'We can come on Thursday.', 'One guest uses a walker.', expandedReply]) {
    const posted = await author.send(repliesPath, 'POST', { body })
    assert.equal(posted.status, 201)
    if (body === withdrawnReply)
      withdrawnReplyId = Number(posted.body.data.id)
  }
  return {
    olderId,
    olderText,
    threadId,
    threadText,
    expandedReply,
    withdrawnReply,
    withdrawnReplyId,
    async verify() {
      const answers = await author.readPublic(repliesPath)
      assert(answers.ok)
      const replies = answers.body.data as { id: number, body: string, fromBusiness: boolean }[]
      assert.equal(replies.length, 4, 'The buyer withdrew one reply and the owner added one')
      assert(!replies.some(item => item.id === withdrawnReplyId), 'The withdrawn reply is no longer public')
      assert(replies[0]?.fromBusiness && replies[0].body === merchantReply, 'The native owner reply appears first with a business badge')
      const questions = await author.readPublic(`${questionPath}?limit=20`)
      assert(questions.ok && !questions.body.data.questions.some((item: { id: number }) => item.id === olderId), 'The older question was withdrawn')
      return { expandedReply: true, olderQuestionWithdrawn: true, replyWithdrawn: true, nativeBusinessReply: true }
    },
  }
}
