import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { merchantConnectEnabled } from '../Payment/merchant-connect'
import { sandboxKeys } from '../Payment/sandbox'
import { storefrontOrigin } from '../Request/context'

/**
 * Automated Stripe Connect Express onboarding and payout readiness for
 * marketplace couriers so couriers receive automatic payouts rather than
 * manual ledger settlements.
 */

export interface CourierConnectStatus {
  state: 'disabled' | 'new' | 'onboarding' | 'ready' | 'unavailable'
  payoutsEnabled: boolean
  stripeAccountId: string | null
}

export async function courierConnectStatus(courierId: number): Promise<CourierConnectStatus> {
  const courier = await db.selectFrom('couriers')
    .where('id', '=', courierId)
    .select(['id', 'stripe_account_id', 'stripe_payouts_enabled'])
    .executeTakeFirst() as { id: number, stripe_account_id?: string | null, stripe_payouts_enabled?: number } | undefined

  if (!courier)
    return { state: 'unavailable', payoutsEnabled: false, stripeAccountId: null }

  if (!merchantConnectEnabled() || 'reason' in sandboxKeys())
    return { state: 'disabled', payoutsEnabled: Boolean(courier.stripe_payouts_enabled), stripeAccountId: courier.stripe_account_id ?? null }

  if (!courier.stripe_account_id)
    return { state: 'new', payoutsEnabled: false, stripeAccountId: null }

  return {
    state: Number(courier.stripe_payouts_enabled) === 1 ? 'ready' : 'onboarding',
    payoutsEnabled: Number(courier.stripe_payouts_enabled) === 1,
    stripeAccountId: courier.stripe_account_id,
  }
}

export async function startCourierConnectOnboarding(
  courierId: number,
  userEmail: string,
  country: 'US' | 'DE' = 'US',
): Promise<{ ok: true, url: string, accountId: string } | { ok: false, reason: string }> {
  if (!merchantConnectEnabled() || 'reason' in sandboxKeys())
    return { ok: false, reason: 'Stripe Connect payouts are not enabled in this environment.' }

  const origin = storefrontOrigin()
  const courier = await db.selectFrom('couriers')
    .where('id', '=', courierId)
    .select(['id', 'uuid', 'name', 'stripe_account_id'])
    .executeTakeFirst() as { id: number, uuid: string, name: string, stripe_account_id?: string | null } | undefined

  if (!courier)
    return { ok: false, reason: 'Courier profile not found.' }

  try {
    const { stripe } = await import('@stacksjs/payments')
    let accountId = courier.stripe_account_id ?? null

    if (!accountId) {
      const created = await stripe.accounts.create({
        type: 'express',
        country,
        email: userEmail,
        capabilities: { transfers: { requested: true } },
        metadata: { tipamiCourier: courier.uuid },
      })
      accountId = created.id
      await db.transaction(async () => {
        await db.updateTable('couriers')
          .set({ stripe_account_id: accountId, stripe_payouts_enabled: created.payouts_enabled ? 1 : 0 } as never)
          .where('id', '=', courierId)
          .execute()
      }, sqliteWriteOptions())
    }

    const link = await stripe.accountLinks.create({
      account: accountId,
      type: 'account_onboarding',
      return_url: `${origin}/courier?connect=return`,
      refresh_url: `${origin}/courier?connect=refresh`,
    })

    return { ok: true, url: link.url, accountId }
  }
  catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'Unable to start courier payout setup.' }
  }
}
