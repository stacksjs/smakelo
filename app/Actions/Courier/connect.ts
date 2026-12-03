import type { Stripe } from '@stacksjs/payments'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { merchantConnectEnabled } from '../Payment/merchant-connect'
import { sandboxKeys } from '../Payment/sandbox'
import { storefrontOrigin } from '../Request/context'

type Country = 'US' | 'DE'
type Account = Pick<Stripe.Account, 'id' | 'country' | 'metadata' | 'capabilities' | 'payouts_enabled' | 'default_currency'>

export interface CourierConnectProvider {
  create: (params: Stripe.AccountCreateParams, key: string) => Promise<Account>
  retrieve: (id: string) => Promise<Account>
  link: (params: Stripe.AccountLinkCreateParams) => Promise<Pick<Stripe.AccountLink, 'url'>>
}

export interface CourierConnectStatus {
  state: 'disabled' | 'new' | 'onboarding' | 'ready' | 'unavailable'
  payoutsEnabled: boolean
  stripeAccountId: string | null
  settlementCurrency?: 'usd' | 'eur'
}

// Stripe Accounts v1 can prune an idempotency key after 24 hours.
const accountCreationWindow = 23 * 60 * 60

async function stripeCourierConnect(): Promise<CourierConnectProvider | null> {
  if (!merchantConnectEnabled() || 'reason' in sandboxKeys())
    return null
  const { stripe } = await import('@stacksjs/payments')
  return {
    create: (params, idempotencyKey) => stripe.accounts.create(params, { idempotencyKey }),
    retrieve: id => stripe.accounts.retrieve(id),
    link: params => stripe.accountLinks.create(params),
  }
}

type CourierAccount = {
  uuid: string | null
  user_id: number | null
  stripe_account_id: string | null
  stripe_connect_started_at: number | null
  stripe_connect_country: Country | null
}

async function courierAccount(courierId: number) {
  return await db.selectFrom('couriers').where('id', '=', courierId)
    .select(['uuid', 'user_id', 'stripe_account_id', 'stripe_connect_started_at', 'stripe_connect_country'])
    .executeTakeFirst() as CourierAccount | undefined
}

async function courierCountry(courierId: number): Promise<Country | null> {
  const markets = await db.selectFrom('courier_markets').innerJoin('markets', 'markets.id', '=', 'courier_markets.market_id')
    .where('courier_markets.courier_id', '=', courierId).where('markets.is_active', '=', 1)
    .select('markets.country_code').distinct().execute()
  const country = markets[0]?.country_code
  return markets.length === 1 && (country === 'US' || country === 'DE') ? country : null
}

function ownsAccount(account: Account, courier: CourierAccount, country: Country): boolean {
  return /^acct_[a-z0-9]+$/i.test(account.id) && (!courier.stripe_account_id || account.id === courier.stripe_account_id)
    && Boolean(courier.uuid) && account.metadata?.tipamiCourier === courier.uuid && account.country === country
}

export async function courierConnectStatus(courierId: number, loadProvider = stripeCourierConnect): Promise<CourierConnectStatus> {
  const courier = await courierAccount(courierId)
  const stripeAccountId = courier?.stripe_account_id ?? null
  const status = (state: CourierConnectStatus['state']) => ({ state, payoutsEnabled: state === 'ready', stripeAccountId })
  if (!courier)
    return status('unavailable')
  const provider = await loadProvider()
  if (!provider)
    return status('disabled')
  if (!stripeAccountId)
    return status(courier.stripe_connect_started_at ? 'onboarding' : 'new')

  try {
    const country = await courierCountry(courierId)
    const account = country && (!courier.stripe_connect_country || courier.stripe_connect_country === country)
      ? await provider.retrieve(stripeAccountId) : null
    const verified = Boolean(account && country && ownsAccount(account, courier, country))
    const ready = verified && account?.payouts_enabled === true && account.capabilities?.transfers === 'active'
    const saved = await db.updateTable('couriers').set({ stripe_payouts_enabled: Number(ready) })
      .where('id', '=', courierId).where('stripe_account_id', '=', stripeAccountId).returning('id').executeTakeFirst()
    const result = status(saved && verified ? (ready ? 'ready' : 'onboarding') : 'unavailable')
    const currency = account?.default_currency
    return result.state === 'ready' && (currency === 'usd' || currency === 'eur')
      ? { ...result, settlementCurrency: currency }
      : result
  }
  catch {
    return status('unavailable')
  }
}

export async function startCourierConnectOnboarding(
  courierId: number,
  userId: number,
  loadProvider = stripeCourierConnect,
  { resume = false } = {},
): Promise<{ ok: true, url: string, accountId: string } | { ok: false, reason: string }> {
  const provider = await loadProvider()
  if (!provider)
    return { ok: false, reason: 'Stripe Connect payouts are not enabled in this environment.' }

  const unavailable = { ok: false, reason: 'Stripe payout setup is unavailable. Try again later.' } as const
  try {
    const now = Math.floor(Date.now() / 1000)
    const reservation = await db.transaction(async () => {
      const courier = await courierAccount(courierId)
      const country = await courierCountry(courierId)
      if (!courier?.uuid || courier.user_id !== userId || !country || (resume && !courier.stripe_account_id)
        || (courier.stripe_connect_country && courier.stripe_connect_country !== country))
        return
      if (!courier.stripe_account_id && !courier.stripe_connect_started_at) {
        await db.updateTable('couriers').set({ stripe_connect_started_at: now, stripe_connect_country: country })
          .where('id', '=', courierId).where('user_id', '=', userId).execute()
        courier.stripe_connect_started_at = now
      }
      return { courier, country }
    }, sqliteWriteOptions())
    if (!reservation)
      return unavailable

    const { courier, country } = reservation
    const startedAt = courier.stripe_connect_started_at
    if (!courier.stripe_account_id && (!startedAt || startedAt > now || now - startedAt >= accountCreationWindow))
      return unavailable

    // The saved attempt fixes the request country and a stable key even if the
    // API response is lost or another request starts onboarding concurrently.
    const account = courier.stripe_account_id
      ? await provider.retrieve(courier.stripe_account_id)
      : await provider.create({
          type: 'express',
          country,
          capabilities: {
            transfers: { requested: true },
            // German Express accounts under the full agreement require both
            // capabilities. The courier flow only uses transfers and payouts.
            ...(country === 'DE' ? { card_payments: { requested: true } } : {}),
          },
          metadata: { tipamiCourier: courier.uuid! },
        }, `tipami.courier.connect:${courier.uuid}`)
    if (!ownsAccount(account, courier, country))
      return unavailable
    if (resume && account.payouts_enabled && account.capabilities?.transfers === 'active')
      return unavailable

    if (!courier.stripe_account_id) {
      await db.updateTable('couriers').set({ stripe_account_id: account.id })
        .where('id', '=', courierId).where('user_id', '=', userId).where('stripe_account_id', 'is', null).execute()
    }
    const current = await courierAccount(courierId)
    if (current?.user_id !== userId || current.stripe_account_id !== account.id || country !== await courierCountry(courierId))
      return unavailable

    const origin = storefrontOrigin()
    const link = await provider.link({
      account: account.id,
      type: 'account_onboarding',
      return_url: `${origin}/courier?connect=return`,
      refresh_url: `${origin}/courier?connect=refresh`,
    })
    const url = URL.parse(link.url)
    if (url?.protocol !== 'https:' || !['connect.stripe.com', 'accounts.stripe.com'].includes(url.hostname)
      || url.port || url.username || url.password)
      return unavailable
    return { ok: true, url: link.url, accountId: account.id }
  }
  catch {
    return unavailable
  }
}
