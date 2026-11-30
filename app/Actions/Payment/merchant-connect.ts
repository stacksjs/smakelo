import type { Stripe } from '@stacksjs/payments'
import type { Viewer } from '../Account/access'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { can, viewerFor } from '../Account/access'
import { storefrontOrigin } from '../Request/context'
import { sandboxKeys } from './sandbox'

type Country = 'US' | 'DE'
type ConnectState = 'disabled' | 'new' | 'onboarding' | 'ready' | 'review' | 'unavailable'
type ConnectAccount = Pick<Stripe.V2.Core.Account, 'id' | 'livemode' | 'closed' | 'identity' | 'metadata' | 'configuration'>
type AccountLink = Pick<Stripe.V2.Core.AccountLink, 'account' | 'livemode' | 'url'>

interface Merchant {
  id: number
  uuid: string
  slug: string
  country: Country
  canOnboard: boolean
  viewerId: number
  contactEmail: string
}

interface Association {
  uuid: string
  country: Country
  id: number
  stripe_account_id: string | null
  onboarding_contact_email: string | null
  created_at: string
}

export interface MerchantConnectProvider {
  create: (params: Stripe.V2.Core.AccountCreateParams, idempotencyKey: string) => Promise<ConnectAccount>
  retrieve: (accountId: string) => Promise<ConnectAccount>
  onboardingLink: (params: Stripe.V2.Core.AccountLinkCreateParams) => Promise<AccountLink>
}

const accountFields = ['configuration.recipient', 'identity'] as const
// Stripe Accounts v2 guarantees idempotent replays within 30 days.
const accountCreationWindow = 29 * 24 * 60 * 60 * 1000

export function merchantConnectEnabled(): boolean {
  return env.TIPAMI_STRIPE_CONNECT_ENABLED === true
}

async function stripeMerchantConnect(): Promise<MerchantConnectProvider | null> {
  if (!merchantConnectEnabled() || 'reason' in sandboxKeys())
    return null

  const { stripe } = await import('@stacksjs/payments')
  return {
    create: (params, idempotencyKey) => stripe.v2.core.accounts.create(params, { idempotencyKey }),
    retrieve: accountId => stripe.v2.core.accounts.retrieve(accountId, { include: [...accountFields, 'configuration.merchant'] }),
    onboardingLink: params => stripe.v2.core.accountLinks.create(params),
  }
}

export async function merchantConnectAccess(viewer: Viewer | null, slug: string): Promise<Merchant | null> {
  if (!viewer || (!can(viewer, 'earnings.read.all') && !can(viewer, 'business.manage')))
    return null

  const business = await db.selectFrom('businesses')
    .innerJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', slug)
    .where('businesses.is_partner', '=', 1)
    .where('businesses.deleted_at', 'is', null)
    .select(['businesses.id', 'businesses.uuid', 'businesses.team_id', 'markets.slug as market'])
    .executeTakeFirst() as { id: number, uuid: string | null, team_id: number | null, market: string } | undefined
  if (!business?.uuid)
    return null

  const country = connectCountry(business.market)
  const canOnboard = can(viewer, 'business.manage')
    && viewer.teams.some(team => team.teamId === business.team_id && team.role === 'owner')
  if (!country || (!canOnboard && !can(viewer, 'earnings.read.all')))
    return null

  return { id: business.id, uuid: business.uuid, slug, country, canOnboard, viewerId: viewer.id, contactEmail: viewer.email }
}

function connectCountry(market: string): Country | null {
  return market === 'los-angeles' ? 'US' : market === 'nordrhein-westfalen' ? 'DE' : null
}

export async function destinationIsReady(businessId: number, associationId: number, accountId: string, loadProvider = stripeMerchantConnect): Promise<boolean> {
  const provider = await loadProvider()
  if (!provider)
    return false

  const business = await db.selectFrom('businesses')
    .innerJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.id', '=', businessId)
    .where('businesses.is_partner', '=', 1)
    .where('businesses.deleted_at', 'is', null)
    .select(['businesses.uuid', 'markets.slug as market'])
    .executeTakeFirst()
  const country = typeof business?.market === 'string' && connectCountry(business.market)
  const association = await associationFor(businessId)
  if (typeof business?.uuid !== 'string' || !business.uuid || !country || association?.id !== associationId || association.stripe_account_id !== accountId)
    return false

  const merchant = { uuid: business.uuid, country }
  const account = await provider.retrieve(accountId)
  return ownsStripeAccount(account, merchant, association) && stripeAccountState(account) === 'ready'
}

async function associationFor(businessId: number): Promise<Association | undefined> {
  return await db.selectFrom('business_connect_accounts')
    .where('business_id', '=', businessId)
    .select(['id', 'uuid', 'country', 'stripe_account_id', 'onboarding_contact_email', 'created_at'])
    .executeTakeFirst() as Association | undefined
}

function creationIsRecoverable(association: Association): boolean {
  const created = Date.parse(association.created_at.replace(' ', 'T') + (association.created_at.includes('T') ? '' : 'Z'))
  const age = Date.now() - created
  return age >= 0 && age < accountCreationWindow
}

function ownsStripeAccount(account: ConnectAccount, merchant: Pick<Merchant, 'uuid' | 'country'>, association: Association): boolean {
  return account.livemode === false
    && /^acct_[A-Z\d]+$/i.test(account.id)
    && (!association.stripe_account_id || account.id === association.stripe_account_id)
    && account.metadata?.tipamiBusiness === merchant.uuid
    && account.metadata?.tipamiConnect === association.uuid
    && account.identity?.country?.toUpperCase() === association.country
    && association.country === merchant.country
}

function stripeAccountState(account: ConnectAccount): 'ready' | 'onboarding' | 'review' {
  const transfer = account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status
  const cardPayments = account.identity?.country?.toUpperCase() === 'DE'
    ? account.configuration?.merchant?.capabilities?.card_payments?.status
    : 'active'
  if (account.closed || [transfer, cardPayments].some(status => status === 'rejected' || status === 'unsupported'))
    return 'review'

  return transfer === 'active' && cardPayments === 'active' ? 'ready' : 'onboarding'
}

export async function merchantConnectStatus(merchant: Merchant, loadProvider = stripeMerchantConnect) {
  const data = (state: ConnectState, connected = false) => ({ state, connected, canOnboard: merchant.canOnboard })
  const provider = await loadProvider()
  if (!provider)
    return data('disabled')

  const association = await associationFor(merchant.id)
  if (!association)
    return data('new')
  if (association.country !== merchant.country)
    return data('review')
  if (!association.stripe_account_id)
    return data(creationIsRecoverable(association) ? 'onboarding' : 'review')

  try {
    const account = await provider.retrieve(association.stripe_account_id)
    if (!ownsStripeAccount(account, merchant, association))
      return data('review')

    const state = stripeAccountState(account)
    return data(state, state !== 'review')
  }
  catch {
    return data('unavailable')
  }
}

function onboardingReturn(origin: string, slug: string, action: 'return' | 'refresh'): string {
  const url = new URL('/manage', origin)
  url.searchParams.set('business', slug)
  url.searchParams.set('connect', action)
  url.hash = 'stripe-connect'
  return url.href
}

function trustedAccountLink(link: AccountLink, accountId: string): boolean {
  const url = URL.parse(link.url)
  return link.livemode === false && link.account === accountId
    && url?.protocol === 'https:' && (url.hostname === 'accounts.stripe.com' || url.hostname === 'connect.stripe.com')
    && !url.port && !url.username && !url.password
}

export async function startMerchantConnect(merchant: Merchant, resumeOnly: boolean, loadProvider = stripeMerchantConnect) {
  if (!merchant.canOnboard)
    return { reason: 'forbidden' } as const

  const provider = await loadProvider()
  const origin = storefrontOrigin()
  if (!provider || !origin.startsWith('https://'))
    return { reason: 'disabled' } as const

  const association = await db.transaction(async () => {
    const existing = await associationFor(merchant.id)
    if (resumeOnly || existing?.stripe_account_id || existing?.onboarding_contact_email)
      return existing

    if (existing) {
      if (existing.country !== merchant.country || !creationIsRecoverable(existing))
        return existing
      await db.updateTable('business_connect_accounts').set({ onboarding_contact_email: merchant.contactEmail })
        .where('id', '=', existing.id).execute()
    }
    else {
      await db.insertInto('business_connect_accounts').values({
        uuid: crypto.randomUUID(), country: merchant.country, business_id: merchant.id,
        onboarding_contact_email: merchant.contactEmail,
      }).execute()
    }
    return await associationFor(merchant.id)
  }, sqliteWriteOptions())
  if (!association || (resumeOnly && !association.stripe_account_id))
    return { reason: 'missing' } as const
  if (association.country !== merchant.country
    || (!association.stripe_account_id && (!creationIsRecoverable(association) || !association.onboarding_contact_email)))
    return { reason: 'review' } as const

  try {
    // Stripe requires card payments to be requested for German recipients.
    const requiresCardPayments = association.country === 'DE'
    const account = association.stripe_account_id
      ? await provider.retrieve(association.stripe_account_id)
      : await provider.create({
          dashboard: 'express',
          contact_email: association.onboarding_contact_email ?? undefined,
          identity: { country: association.country.toLowerCase() },
          defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
          configuration: {
            recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
            ...(requiresCardPayments ? { merchant: { capabilities: { card_payments: { requested: true } } } } : {}),
          },
          include: requiresCardPayments ? [...accountFields, 'configuration.merchant'] : [...accountFields],
          metadata: { tipamiBusiness: merchant.uuid, tipamiConnect: association.uuid },
        }, association.uuid)

    if (!ownsStripeAccount(account, merchant, association))
      return { reason: 'review' } as const

    if (!association.stripe_account_id) {
      await db.updateTable('business_connect_accounts').set({ stripe_account_id: account.id, onboarding_contact_email: null })
        .where('business_id', '=', merchant.id).where('uuid', '=', association.uuid)
        .where('stripe_account_id', 'is', null).execute()
      if ((await associationFor(merchant.id))?.stripe_account_id !== account.id)
        return { reason: 'review' } as const
    }

    const current = await merchantConnectAccess(await viewerFor(merchant.viewerId), merchant.slug)
    if (!current?.canOnboard || current.id !== merchant.id || current.country !== merchant.country)
      return { reason: 'forbidden' } as const

    const state = stripeAccountState(account)
    if (state === 'review')
      return { reason: 'review' } as const
    if (state === 'ready')
      return { data: { state } } as const

    const link = await provider.onboardingLink({
      account: account.id,
      use_case: {
        type: 'account_onboarding',
        account_onboarding: {
          return_url: onboardingReturn(origin, merchant.slug, 'return'),
          refresh_url: onboardingReturn(origin, merchant.slug, 'refresh'),
        },
      },
    })
    if (!trustedAccountLink(link, account.id))
      return { reason: 'review' } as const

    return { data: { state: 'onboarding', url: link.url } } as const
  }
  catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    return { reason: code === 'account_creation_losses_collector_unavailable' || code === 'accounts_v2_access_blocked'
      ? 'provider_setup'
      : 'unavailable' } as const
  }
}
