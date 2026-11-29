import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { t } from '../Locale/translate'
import { customerIdsForBuyer } from '../Visitor/identity'
import { shareBillingConfigured } from './billing'

type BillingAction = 'pause' | 'resume' | 'cancel'
type BillingResult = { ok: true, status: string, nextBoxAt?: string | null } | { ok: false, reason: string }

/** Convert a farm-local calendar date to the instant Stripe should resume collection. */
export function collectionResumesAt(date: string, timezone: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    return null
  const utcMidnight = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(utcMidnight) || new Date(utcMidnight).toISOString().slice(0, 10) !== date)
    return null

  const offsetFormat = new Intl.DateTimeFormat('en', { timeZone: timezone, timeZoneName: 'longOffset' })
  let localMidnight = utcMidnight
  for (let attempt = 0; attempt < 2; attempt++) {
    const zone = offsetFormat.formatToParts(localMidnight).find(part => part.type === 'timeZoneName')?.value
    const offset = /^GMT([+-])(\d{2}):(\d{2})$/.exec(zone ?? '')
    const minutes = offset ? (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === '-' ? -1 : 1) : 0
    localMidnight = utcMidnight - minutes * 60_000
  }
  return localMidnight / 1000
}

export async function changeBilledMembership(
  membershipId: number,
  visitorToken: string,
  userId: number | null,
  action: string,
  until: string,
): Promise<BillingResult | null> {
  const reservation = await db.transaction(async () => {
    const enrollment = await db.selectFrom('csa_enrollments').selectAll()
      .where('csa_subscription_id', '=', membershipId).where('status', '=', 'completed').executeTakeFirst()
    if (!enrollment)
      return null

    const customerIds = await customerIdsForBuyer(visitorToken, userId)
    if (!customerIds.includes(enrollment.customer_id) || !shareBillingConfigured()
      || (action !== 'pause' && action !== 'resume' && action !== 'cancel'))
      return { reason: t('shares.request_failed') }

    const member = await db.selectFrom('csa_subscriptions').select(['status', 'next_box_at'])
      .where('id', '=', membershipId).executeTakeFirst()
    if (!member || member.status === 'cancelled')
      return { reason: t('shares.request_failed') }

    if (enrollment.billing_operation_id) {
      return enrollment.billing_action === action && (action !== 'pause' || enrollment.billing_pause_until === until)
        ? { operationId: enrollment.billing_operation_id }
        : { reason: t('shares.billing_pending') }
    }

    let resumesAt: number | null = null
    if (action === 'pause') {
      const market = await db.selectFrom('csa_plans')
        .innerJoin('businesses', 'businesses.id', '=', 'csa_plans.business_id')
        .innerJoin('markets', 'markets.id', '=', 'businesses.market_id')
        .select('markets.timezone').where('csa_plans.id', '=', enrollment.csa_plan_id).executeTakeFirst()
      resumesAt = typeof market?.timezone === 'string' ? collectionResumesAt(until, market.timezone) : null
      if (!resumesAt || resumesAt <= Date.now() / 1000)
        return { reason: t('shares.billing_future_date') }
    }

    const operationId = crypto.randomUUID()
    await db.updateTable('csa_enrollments').set({
      billing_operation_id: operationId, billing_action: action,
      billing_pause_until: action === 'pause' ? until : null, billing_resumes_at: resumesAt,
    }).where('id', '=', enrollment.id).execute()
    return { operationId }
  }, sqliteWriteOptions())

  if (!reservation)
    return null
  if (!reservation.operationId)
    return { ok: false, reason: reservation.reason ?? t('shares.request_failed') }

  return await applyBillingChange(reservation.operationId) ?? { ok: false, reason: t('shares.billing_pending') }
}

async function applyBillingChange(operationId: string): Promise<BillingResult | null> {
  const enrollment = await db.selectFrom('csa_enrollments').selectAll().where('billing_operation_id', '=', operationId).executeTakeFirst()
  if (!enrollment?.csa_subscription_id || !enrollment.stripe_subscription_id || !enrollment.billing_action)
    return null

  const subscriptionId = enrollment.stripe_subscription_id
  const action: BillingAction = enrollment.billing_action
  const resumesAt = enrollment.billing_resumes_at
  const { stripe, stacksIdempotencyKey } = await import('@stacksjs/payments')
  const options = { idempotencyKey: stacksIdempotencyKey('tipami.csa.collection', operationId) }

  try {
    let subscription = await stripe.subscriptions.retrieve(subscriptionId)
    if (subscription.livemode || subscription.metadata.tipamiCsaEnrollment !== enrollment.uuid)
      return null

    if (subscription.status !== 'canceled') {
      if (action === 'cancel')
        subscription = await stripe.subscriptions.cancel(subscriptionId, {}, options)
      else if (action === 'resume')
        subscription = await stripe.subscriptions.update(subscriptionId, { pause_collection: '' }, options)
      else if (resumesAt && resumesAt > Date.now() / 1000)
        subscription = await stripe.subscriptions.update(subscriptionId, { pause_collection: { behavior: 'void', resumes_at: resumesAt } }, options)
    }

    const status = subscription.status === 'canceled' ? 'cancelled' : subscription.pause_collection ? 'paused' : 'active'
    return await db.transaction(async () => {
      const released = await db.updateTable('csa_enrollments').set({
        billing_operation_id: null, billing_action: null, billing_pause_until: null, billing_resumes_at: null,
      }).where('id', '=', enrollment.id).where('billing_operation_id', '=', operationId).returning('id').executeTakeFirst()
      if (!released)
        return null

      const member = await db.updateTable('csa_subscriptions').set({
        status, paused_until: status === 'paused' ? enrollment.billing_pause_until : '',
      }).where('id', '=', enrollment.csa_subscription_id!).returning(['status', 'next_box_at']).executeTakeFirstOrThrow()
      return { ok: true, status: String(member.status), nextBoxAt: String(member.next_box_at ?? '') }
    }, sqliteWriteOptions())
  }
  catch {
    // Stripe may have applied the change even when the request timed out.
    // The same operation and idempotency key remain available for reconciliation.
    return null
  }
}

export async function reconcileShareBillingChanges(): Promise<void> {
  if (!shareBillingConfigured())
    return
  const changes = await db.selectFrom('csa_enrollments').select('billing_operation_id')
    .where('billing_operation_id', 'is not', null).orderBy('id', 'asc').execute()
  for (const change of changes) {
    if (typeof change.billing_operation_id === 'string')
      await applyBillingChange(change.billing_operation_id)
  }
}
