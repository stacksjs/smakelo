import { describe, expect, test } from 'bun:test'
import { answerQuestion, answersFor, askQuestion, questionsFor, withdraw } from '../../app/Actions/Social/community'
import { ensureProfile } from '../../app/Actions/Social/profile'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase({ auth: true })

/** A place run by a team, its owner, and two diners. */
function seedScene() {
  const [marketId] = database.seed('markets', [factory.market()])
  const [teamId] = database.seed('teams', [{ name: 'Taqueria Sol', uuid: crypto.randomUUID() }])
  const [placeId] = database.seed('businesses', [factory.business({ slug: 'taqueria-sol', name: 'Taqueria Sol', is_partner: 1, market_id: marketId, team_id: teamId })])
  const [ownerId, mayaId, noorId] = database.seed('users', [
    { uuid: crypto.randomUUID(), name: 'Sol Owner', email: 'owner@demo.tipami.invalid', password: 'hash' },
    { uuid: crypto.randomUUID(), name: 'Maya Okafor', email: 'maya@demo.tipami.invalid', password: 'hash' },
    { uuid: crypto.randomUUID(), name: 'Noor Haddad', email: 'noor@demo.tipami.invalid', password: 'hash' },
  ])
  database.seed('team_members', [{ team_id: teamId, user_id: ownerId, role: 'owner', status: 'active' }])
  return { placeId: placeId!, ownerId: ownerId!, mayaId: mayaId!, noorId: noorId! }
}

describe('asking the community', () => {
  test('takes an account and a real question', async () => {
    seedScene()
    expect(await askQuestion(null, 'taqueria-sol', 'Do I need to book on a Friday?')).toMatchObject({ ok: false, status: 401 })
    expect(await answerQuestion(null, 1, 'Walk in.')).toMatchObject({ ok: false, status: 401 })
  })

  test('refuses a question that is too short, too long, or about nowhere', async () => {
    const { mayaId } = seedScene()
    expect(await askQuestion(mayaId, 'taqueria-sol', 'Book?')).toMatchObject({ ok: false, status: 422 })
    expect(await askQuestion(mayaId, 'taqueria-sol', 'x'.repeat(301))).toMatchObject({ ok: false, status: 422 })
    expect(await askQuestion(mayaId, 'nowhere-at-all', 'Do I need to book on a Friday?')).toMatchObject({ ok: false, status: 404 })

    database.seed('businesses', [factory.business({ slug: 'open-data-diner', name: 'Open Data Diner', is_partner: 0 })])
    expect(await askQuestion(mayaId, 'open-data-diner', 'Do I need to book on a Friday?')).toMatchObject({ ok: false, status: 422 })
  })

  test('lists questions newest first, with the business answer ahead of the rest', async () => {
    const { placeId, ownerId, mayaId, noorId } = seedScene()
    await ensureProfile(noorId)

    const first = await askQuestion(mayaId, 'taqueria-sol', 'Is there anywhere to park nearby?')
    const second = await askQuestion(mayaId, 'taqueria-sol', '  Do I need   to book on a Friday? ')
    expect(first.ok && second.ok).toBe(true)
    const secondId = second.ok ? second.id : 0

    const diner = await answerQuestion(noorId, secondId, 'We walked in at seven and waited ten minutes.')
    const owner = await answerQuestion(ownerId, secondId, 'Walk-ins only, the bar turns over fast.')
    expect(diner).toMatchObject({ ok: true, fromBusiness: false })
    expect(owner).toMatchObject({ ok: true, fromBusiness: true })

    const listed = await questionsFor(placeId, { viewerUserId: mayaId })
    expect(listed.total).toBe(2)
    expect(listed.questions.map(question => question.body)).toEqual(['Do I need to book on a Friday?', 'Is there anywhere to park nearby?'])

    const [asked] = listed.questions
    expect(asked!.mine).toBe(true)
    expect(asked!.answerCount).toBe(2)
    expect(asked!.answers.map(answer => answer.fromBusiness)).toEqual([true, false])
    expect(asked!.answers[1]!.person.name).toBe('Noor Haddad')
    expect(asked!.answers[1]!.person.handle).toMatch(/^noor-haddad-/)
  })

  test('shows three answers in the list and every answer on request', async () => {
    const { placeId, mayaId, noorId } = seedScene()
    const asked = await askQuestion(mayaId, 'taqueria-sol', 'What should I order the first time?')
    const id = asked.ok ? asked.id : 0
    for (const dish of ['The birria.', 'Al pastor, always.', 'The quesadilla.', 'Horchata, whatever else.'])
      await answerQuestion(noorId, id, dish)

    const listed = await questionsFor(placeId)
    expect(listed.questions[0]!.answerCount).toBe(4)
    expect(listed.questions[0]!.answers).toHaveLength(3)
    expect(await answersFor(id)).toHaveLength(4)
    expect((await answersFor(id, noorId, { offset: 2, limit: 1 })).map(answer => [answer.body, answer.mine])).toEqual([['The quesadilla.', true]])
    expect((await answersFor(id, null, { offset: 3, limit: 1 })).map(answer => answer.body)).toEqual(['Horchata, whatever else.'])
  })

  test('lets the author withdraw their own question, and nobody else', async () => {
    const { placeId, mayaId, noorId } = seedScene()
    const asked = await askQuestion(mayaId, 'taqueria-sol', 'Can I bring the dog on the patio?')
    const id = asked.ok ? asked.id : 0

    expect(await withdraw(noorId, 'question', id)).toEqual({ ok: false })
    expect((await questionsFor(placeId)).total).toBe(1)

    expect(await withdraw(mayaId, 'question', id)).toEqual({ ok: true })
    expect((await questionsFor(placeId)).total).toBe(0)
    expect(await answerQuestion(noorId, id, 'Yes, on the patio.')).toMatchObject({ ok: false, status: 404 })
  })

  test('returns each submitted question and answer ID to the request that created it', async () => {
    const { placeId, mayaId, noorId } = seedScene()
    const prompts = ['Do you open for lunch on Sunday?', 'Does the patio have step-free access?']
    const results = await Promise.all(prompts.map(prompt => askQuestion(mayaId, 'taqueria-sol', prompt)))
    const questions = (await questionsFor(placeId)).questions
    for (const [index, result] of results.entries()) {
      expect(result.ok).toBe(true)
      expect(result.ok && questions.find(question => question.id === result.id)?.body).toBe(prompts[index])
    }
    const [question] = questions
    const replies = ['Our table was easy to reach.', 'There was a ramp by the entrance.']
    const answers = await Promise.all(replies.map(reply => answerQuestion(noorId, question!.id, reply)))
    const published = await answersFor(question!.id)
    for (const [index, result] of answers.entries()) {
      expect(result.ok).toBe(true)
      expect(result.ok && published.find(reply => reply.id === result.id)?.body).toBe(replies[index])
    }
  })

  test('withdraws an answer once and closes discussions when the partner listing is retired', async () => {
    const { placeId, mayaId, noorId } = seedScene()
    const asked = await askQuestion(mayaId, 'taqueria-sol', 'Can I bring the dog on the patio?')
    const id = asked.ok ? asked.id : 0
    const reply = await answerQuestion(noorId, id, 'Yes, on the patio.')
    const replyId = reply.ok ? reply.id : 0
    const results = await Promise.all([withdraw(noorId, 'answer', replyId), withdraw(noorId, 'answer', replyId)])
    expect(results.filter(result => result.ok)).toHaveLength(1)
    expect(await answersFor(id)).toEqual([])

    await answerQuestion(noorId, id, 'Confirm with the host when you arrive.')
    database.connection().query('UPDATE businesses SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?').run(placeId)
    expect(await questionsFor(placeId)).toMatchObject({ questions: [], total: 0 })
    expect(await answersFor(id)).toEqual([])
    expect(await answerQuestion(noorId, id, 'New reply')).toMatchObject({ ok: false, status: 404 })
  })
})
