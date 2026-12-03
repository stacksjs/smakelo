import { db } from '@stacksjs/database/runtime'
import { operates, viewerFor } from '../Account/access'
import { personMark, publicHandles } from './profile'

/**
 * Ask the community: questions about a place, answered by the people who have
 * been there and by the place itself.
 *
 * Asking and answering both take an account. An answer from someone who runs
 * the place is marked `fromBusiness` when it is written, and is listed first,
 * because "do I need to book?" is best answered by whoever takes the bookings.
 * Everybody else's answers follow in the order they came.
 */

export interface CommunityPerson {
  name: string
  initials: string
  hue: number
  /** The address of their profile, or null when it is closed. */
  handle: string | null
}

export interface CommunityAnswer {
  id: number
  body: string
  at: string
  fromBusiness: boolean
  person: CommunityPerson
  mine: boolean
}

export interface CommunityQuestion {
  id: number
  body: string
  at: string
  person: CommunityPerson
  mine: boolean
  answerCount: number
  /** The first few: the business's own first, then the rest by age. */
  answers: CommunityAnswer[]
}

const QUESTION_MIN = 8
const QUESTION_MAX = 300
const ANSWER_MIN = 2
const ANSWER_MAX = 1000
const SHOWN_ANSWERS = 3

async function rows(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
  return await db.unsafe(sql, params).execute() as unknown as Array<Record<string, unknown>>
}

function person(name: string, userId: number, handles: Map<number, string>): CommunityPerson {
  const shown = name || 'Guest'
  return { name: shown, ...personMark(shown), handle: handles.get(userId) ?? null }
}

/** A listed place's id, or null. */
export async function placeIdBySlug(slug: string): Promise<number | null> {
  const [row] = await rows('SELECT id FROM businesses WHERE slug = ? AND deleted_at IS NULL LIMIT 1', [String(slug ?? '')])
  return row ? Number(row.id) : null
}

/** The questions asked about a place, newest first, each with its first answers. */
export async function questionsFor(
  businessId: number,
  options: { viewerUserId?: number | null, limit?: number, offset?: number } = {},
): Promise<{ questions: CommunityQuestion[], total: number, nextOffset: number | null }> {
  const limit = Math.min(Math.max(Math.trunc(Number(options.limit) || 5), 1), 20)
  const offset = Math.max(Math.trunc(Number(options.offset) || 0), 0)
  const viewer = Number(options.viewerUserId) || 0

  const [counted] = await rows('SELECT COUNT(*) AS n FROM place_questions WHERE business_id = ? AND is_published = 1', [businessId])
  const total = Number(counted?.n ?? 0)

  const questionRows = await rows(`
    SELECT q.id, q.body, q.created_at, q.user_id, u.name AS author_name,
      (SELECT COUNT(*) FROM place_answers a WHERE a.place_question_id = q.id AND a.is_published = 1) AS answer_count
    FROM place_questions q
    JOIN users u ON u.id = q.user_id
    WHERE q.business_id = ? AND q.is_published = 1
    ORDER BY q.created_at DESC, q.id DESC
    LIMIT ? OFFSET ?`, [businessId, limit, offset])

  const ids = questionRows.map(row => Number(row.id))
  const answerRows = ids.length === 0
    ? []
    : await rows(`
      SELECT a.id, a.body, a.created_at, a.from_business, a.user_id, a.place_question_id, u.name AS author_name
      FROM place_answers a
      JOIN users u ON u.id = a.user_id
      WHERE a.place_question_id IN (${ids.map(() => '?').join(',')}) AND a.is_published = 1
      ORDER BY a.from_business DESC, a.created_at ASC, a.id ASC`, ids)

  const handles = await publicHandles([
    ...questionRows.map(row => Number(row.user_id)),
    ...answerRows.map(row => Number(row.user_id)),
  ])

  const answersByQuestion = new Map<number, CommunityAnswer[]>()
  for (const row of answerRows) {
    const questionId = Number(row.place_question_id)
    const list = answersByQuestion.get(questionId) ?? []
    if (list.length < SHOWN_ANSWERS) {
      list.push({
        id: Number(row.id),
        body: String(row.body),
        at: String(row.created_at ?? ''),
        fromBusiness: Number(row.from_business) === 1,
        person: person(String(row.author_name ?? ''), Number(row.user_id), handles),
        mine: viewer > 0 && Number(row.user_id) === viewer,
      })
    }
    answersByQuestion.set(questionId, list)
  }

  const questions = questionRows.map(row => ({
    id: Number(row.id),
    body: String(row.body),
    at: String(row.created_at ?? ''),
    person: person(String(row.author_name ?? ''), Number(row.user_id), handles),
    mine: viewer > 0 && Number(row.user_id) === viewer,
    answerCount: Number(row.answer_count ?? 0),
    answers: answersByQuestion.get(Number(row.id)) ?? [],
  }))

  return { questions, total, nextOffset: offset + questions.length < total ? offset + questions.length : null }
}

/** Every answer to one question, for "see all answers". */
export async function answersFor(questionId: number, viewerUserId?: number | null): Promise<CommunityAnswer[]> {
  const viewer = Number(viewerUserId) || 0
  const answerRows = await rows(`
    SELECT a.id, a.body, a.created_at, a.from_business, a.user_id, u.name AS author_name
    FROM place_answers a
    JOIN users u ON u.id = a.user_id
    JOIN place_questions q ON q.id = a.place_question_id
    WHERE a.place_question_id = ? AND a.is_published = 1 AND q.is_published = 1
    ORDER BY a.from_business DESC, a.created_at ASC, a.id ASC
    LIMIT 100`, [questionId])
  const handles = await publicHandles(answerRows.map(row => Number(row.user_id)))

  return answerRows.map(row => ({
    id: Number(row.id),
    body: String(row.body),
    at: String(row.created_at ?? ''),
    fromBusiness: Number(row.from_business) === 1,
    person: person(String(row.author_name ?? ''), Number(row.user_id), handles),
    mine: viewer > 0 && Number(row.user_id) === viewer,
  }))
}

type Refusal = { ok: false, status: 401 | 404 | 422, reason: string }

function cleaned(text: unknown): string {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

export async function askQuestion(userId: number | null, businessSlug: string, body: unknown): Promise<{ ok: true, id: number } | Refusal> {
  if (!userId)
    return { ok: false, status: 401, reason: 'Sign in to ask a question.' }

  const text = cleaned(body)
  if (text.length < QUESTION_MIN)
    return { ok: false, status: 422, reason: `Ask in at least ${QUESTION_MIN} characters.` }
  if (text.length > QUESTION_MAX)
    return { ok: false, status: 422, reason: `Keep a question to ${QUESTION_MAX} characters.` }

  const [business] = await rows('SELECT id, is_partner FROM businesses WHERE slug = ? AND deleted_at IS NULL LIMIT 1', [businessSlug])
  if (!business)
    return { ok: false, status: 404, reason: 'That place is not listed.' }
  // The same line reviews draw: a real place listed from open data agreed to
  // nothing, so nobody's words about it are published here.
  if (Number(business.is_partner) !== 1)
    return { ok: false, status: 422, reason: 'Questions are open on partner places only.' }

  await db.unsafe('INSERT INTO place_questions (business_id, user_id, body) VALUES (?, ?, ?)', [Number(business.id), userId, text]).execute()
  const [made] = await rows('SELECT id FROM place_questions WHERE business_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1', [Number(business.id), userId])
  return { ok: true, id: Number(made?.id) }
}

export async function answerQuestion(userId: number | null, questionId: number, body: unknown): Promise<{ ok: true, id: number, fromBusiness: boolean } | Refusal> {
  if (!userId)
    return { ok: false, status: 401, reason: 'Sign in to answer.' }

  const text = cleaned(body)
  if (text.length < ANSWER_MIN)
    return { ok: false, status: 422, reason: 'Write an answer first.' }
  if (text.length > ANSWER_MAX)
    return { ok: false, status: 422, reason: `Keep an answer to ${ANSWER_MAX} characters.` }

  const [question] = await rows(`
    SELECT q.id, b.slug FROM place_questions q
    JOIN businesses b ON b.id = q.business_id
    WHERE q.id = ? AND q.is_published = 1 LIMIT 1`, [questionId])
  if (!question)
    return { ok: false, status: 404, reason: 'That question is no longer there.' }

  const fromBusiness = await operates(await viewerFor(userId), String(question.slug))

  await db.unsafe(
    'INSERT INTO place_answers (place_question_id, user_id, body, from_business) VALUES (?, ?, ?, ?)',
    [questionId, userId, text, fromBusiness ? 1 : 0],
  ).execute()
  const [made] = await rows('SELECT id FROM place_answers WHERE place_question_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1', [questionId, userId])
  return { ok: true, id: Number(made?.id), fromBusiness }
}

/** The author takes their own question or answer down; it is hidden, not deleted. */
export async function withdraw(userId: number | null, kind: 'question' | 'answer', id: number): Promise<{ ok: boolean }> {
  if (!userId)
    return { ok: false }
  const table = kind === 'question' ? 'place_questions' : 'place_answers'
  const [row] = await rows(`SELECT id FROM ${table} WHERE id = ? AND user_id = ? AND is_published = 1`, [id, userId])
  if (!row)
    return { ok: false }
  await db.unsafe(`UPDATE ${table} SET is_published = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [id]).execute()
  return { ok: true }
}
