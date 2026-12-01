import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { customerForBuyer } from '../Visitor/identity'

/**
 * Community review moderation: diners or owners flag abusive, fake, or
 * off-topic reviews, and operations resolves the queue cleanly while keeping
 * published ratings honest and recalculating the business average when hidden.
 */

export type ReviewFlagReason = 'spam' | 'off_topic' | 'harassment' | 'fake' | 'conflict_of_interest'

const VALID_REASONS: readonly ReviewFlagReason[] = [
  'spam',
  'off_topic',
  'harassment',
  'fake',
  'conflict_of_interest',
]

export interface ReviewFlagRecord {
  id: number
  uuid: string
  reviewId: number
  businessId: number
  businessName: string
  reviewTitle: string
  reviewBody: string
  reason: ReviewFlagReason
  details: string
  status: 'pending' | 'dismissed' | 'hidden'
  createdAt: string | null
}

export async function flagReview(
  reviewId: number,
  reporter: { visitorToken: unknown, userId: number | null },
  input: { reason: ReviewFlagReason, details?: string },
): Promise<{ ok: true, flagId: number } | { ok: false, status: 403 | 404 | 409 | 422, reason: string }> {
  if (!VALID_REASONS.includes(input.reason))
    return { ok: false, status: 422, reason: 'Please choose a valid flag reason.' }

  const customerId = await customerForBuyer(reporter.visitorToken, reporter.userId, 'Community Member')
  if (!customerId)
    return { ok: false, status: 403, reason: 'Sign in or enable cookies to report a review.' }

  return await db.transaction(async () => {
    const review = await db.selectFrom('business_reviews')
      .where('id', '=', reviewId)
      .where('is_published', '=', 1)
      .select(['id'])
      .executeTakeFirst()
    if (!review)
      return { ok: false as const, status: 404 as const, reason: 'Review not found.' }

    const duplicate = await db.selectFrom('review_flags')
      .where('business_review_id', '=', reviewId)
      .where('customer_id', '=', customerId)
      .where('status', '=', 'pending')
      .select(['id'])
      .executeTakeFirst()
    if (duplicate)
      return { ok: false as const, status: 409 as const, reason: 'You have already reported this review.' }

    const created = await db.insertInto('review_flags').values({
      uuid: crypto.randomUUID(),
      business_review_id: reviewId,
      customer_id: customerId,
      reason: input.reason,
      details: String(input.details ?? '').trim().slice(0, 600),
      status: 'pending',
    } as never).returning(['id']).executeTakeFirst() as { id: number }

    return { ok: true as const, flagId: Number(created.id) }
  }, sqliteWriteOptions())
}

export async function pendingReviewFlags(): Promise<ReviewFlagRecord[]> {
  const rows = await db.unsafe(`
    SELECT
      rf.id, rf.uuid, rf.business_review_id, rf.reason, rf.details, rf.status, rf.created_at,
      br.business_id, br.title AS review_title, br.body AS review_body,
      b.name AS business_name
    FROM review_flags rf
    JOIN business_reviews br ON br.id = rf.business_review_id
    JOIN businesses b ON b.id = br.business_id
    WHERE rf.status = 'pending'
    ORDER BY rf.id ASC
    LIMIT 100
  `).execute() as Array<Record<string, unknown>>

  return rows.map(r => ({
    id: Number(r.id),
    uuid: String(r.uuid),
    reviewId: Number(r.business_review_id),
    businessId: Number(r.business_id),
    businessName: String(r.business_name ?? ''),
    reviewTitle: String(r.review_title ?? ''),
    reviewBody: String(r.review_body ?? ''),
    reason: String(r.reason) as ReviewFlagReason,
    details: String(r.details ?? ''),
    status: String(r.status) as ReviewFlagRecord['status'],
    createdAt: r.created_at ? String(r.created_at) : null,
  }))
}

export async function decideReviewFlag(
  flagId: number,
  decision: 'dismiss' | 'hide_review',
): Promise<{ ok: true, status: 'dismissed' | 'hidden' } | { ok: false, reason: string }> {
  return await db.transaction(async () => {
    const flag = await db.selectFrom('review_flags')
      .where('id', '=', flagId)
      .select(['id', 'business_review_id', 'status'])
      .executeTakeFirst() as { id: number, business_review_id: number, status: string } | undefined
    if (!flag)
      return { ok: false as const, reason: 'Review flag not found.' }
    if (flag.status !== 'pending')
      return { ok: false as const, reason: 'This flag has already been decided.' }

    const nextStatus = decision === 'hide_review' ? 'hidden' : 'dismissed'
    await db.updateTable('review_flags')
      .set({ status: nextStatus, updated_at: new Date().toISOString() } as never)
      .where('id', '=', flagId)
      .execute()

    if (decision === 'hide_review') {
      const review = await db.selectFrom('business_reviews')
        .where('id', '=', Number(flag.business_review_id))
        .select(['business_id'])
        .executeTakeFirst() as { business_id: number } | undefined

      await db.updateTable('business_reviews')
        .set({ is_published: 0 } as never)
        .where('id', '=', Number(flag.business_review_id))
        .execute()

      // Dismiss any other pending flags for the same hidden review
      await db.updateTable('review_flags')
        .set({ status: 'hidden', updated_at: new Date().toISOString() } as never)
        .where('business_review_id', '=', Number(flag.business_review_id))
        .where('status', '=', 'pending')
        .execute()

      if (review) {
        const remaining = await db.selectFrom('business_reviews')
          .where('business_id', '=', Number(review.business_id))
          .where('is_published', '=', 1)
          .select(['rating'])
          .execute() as unknown as Array<{ rating: number }>
        const count = remaining.length
        const avg = count === 0 ? 0 : Math.round((remaining.reduce((s, r) => s + Number(r.rating), 0) / count) * 10) / 10
        await db.updateTable('businesses')
          .set({ rating_average: avg, rating_count: count } as never)
          .where('id', '=', Number(review.business_id))
          .execute()
      }
    }

    return { ok: true as const, status: nextStatus }
  }, sqliteWriteOptions())
}
