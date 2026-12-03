import { expect, test } from 'bun:test'
import type { CourierConnectProvider } from '../../app/Actions/Courier/connect'
import { courierConnectStatus, startCourierConnectOnboarding } from '../../app/Actions/Courier/connect'
import { assertDatabaseHas, factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

function setup() {
  const [userId, otherId] = database.seed('users', [
    { name: 'Courier', email: 'courier@example.invalid', password: 'fixture' },
    { name: 'Other courier', email: 'other-courier@example.invalid', password: 'fixture' },
  ])
  const courierUuid = crypto.randomUUID()
  const [courierId] = database.seed('couriers', [factory.courier({ uuid: courierUuid, user_id: userId })])
  const [marketId] = database.seed('markets', [factory.market({ country_code: 'DE', is_active: 1 })])
  database.seed('courier_markets', [{ courier_id: courierId, market_id: marketId }])
  const account: Awaited<ReturnType<CourierConnectProvider['create']>> = {
    id: 'acct_courierTest', country: 'DE', metadata: { tipamiCourier: courierUuid },
    capabilities: { transfers: 'pending' }, payouts_enabled: false, default_currency: 'eur',
  }
  const requests: Array<{ key: string, country: string | undefined, cardPayments: boolean | undefined }> = []
  const provider: CourierConnectProvider = {
    create: async (params, key) => {
      requests.push({ key, country: params.country, cardPayments: params.capabilities?.card_payments?.requested })
      return account
    },
    retrieve: async () => account,
    link: async () => ({ url: 'https://connect.stripe.com/setup/test-fixture' }),
  }
  return { userId: userId!, otherId: otherId!, courierId: courierId!, account, requests, provider }
}

test('only the assigned courier can start onboarding, using the country of their market', async () => {
  const { userId, otherId, courierId, requests, provider } = setup()
  const load = async () => provider
  expect(await startCourierConnectOnboarding(courierId, otherId, load)).toMatchObject({ ok: false })
  expect(requests).toHaveLength(0)
  expect(await startCourierConnectOnboarding(courierId, userId, load)).toMatchObject({ ok: true })
  expect(requests).toEqual([{ key: expect.any(String), country: 'DE', cardPayments: true }])
})

test('refreshes the payout and transfer capabilities and refuses a mismatched Stripe account', async () => {
  const { userId, courierId, account, provider } = setup()
  const load = async () => provider
  expect(await startCourierConnectOnboarding(courierId, userId, load)).toMatchObject({ ok: true })
  expect(await courierConnectStatus(courierId, load)).toMatchObject({ state: 'onboarding', payoutsEnabled: false })
  account.payouts_enabled = true
  account.capabilities = { transfers: 'active' }
  expect(await courierConnectStatus(courierId, load)).toMatchObject({ state: 'ready', payoutsEnabled: true, settlementCurrency: 'eur' })
  assertDatabaseHas('couriers', { id: courierId, stripe_payouts_enabled: 1 })
  account.capabilities = { transfers: 'inactive' }
  expect(await courierConnectStatus(courierId, load)).toMatchObject({ state: 'onboarding', payoutsEnabled: false })
  account.metadata = { tipamiCourier: 'different-courier' }
  expect(await courierConnectStatus(courierId, load)).toMatchObject({ state: 'unavailable', payoutsEnabled: false })
  assertDatabaseHas('couriers', { id: courierId, stripe_payouts_enabled: 0 })
})

test('resumes the same account after a lost Stripe response and stops when safe replay expires', async () => {
  const { userId, courierId, provider, requests } = setup()
  const create = provider.create
  const load = async () => provider
  provider.create = async (params, key) => {
    const result = await create(params, key)
    if (requests.length === 1)
      throw new Error('response lost')
    return result
  }
  expect(await startCourierConnectOnboarding(courierId, userId, load)).toMatchObject({ ok: false })
  expect(await startCourierConnectOnboarding(courierId, userId, load)).toMatchObject({ ok: true })
  expect(requests.map(row => row.key)).toEqual([requests[0]?.key, requests[0]?.key])
  database.connection().query('UPDATE couriers SET stripe_account_id = NULL, stripe_connect_started_at = ? WHERE id = ?')
    .run(Math.floor(Date.now() / 1000) - 24 * 60 * 60, courierId)
  expect(await startCourierConnectOnboarding(courierId, userId, load)).toMatchObject({ ok: false })
  expect(requests).toHaveLength(2)
})

test('replaces an expired onboarding link only for an existing pending account', async () => {
  const { userId, courierId, account, provider, requests } = setup()
  const links: Array<Parameters<CourierConnectProvider['link']>[0]> = []
  provider.link = async (params) => {
    links.push(params)
    return { url: `https://connect.stripe.com/setup/fixture-${links.length}` }
  }
  const load = async () => provider

  expect(await startCourierConnectOnboarding(courierId, userId, load, { resume: true })).toMatchObject({ ok: false })
  expect(requests).toHaveLength(0)
  expect(await startCourierConnectOnboarding(courierId, userId, load)).toMatchObject({ ok: true, url: expect.stringMatching(/fixture-1$/) })
  expect(await startCourierConnectOnboarding(courierId, userId, load, { resume: true })).toMatchObject({ ok: true, url: expect.stringMatching(/fixture-2$/) })
  expect(requests).toHaveLength(1)
  expect(links).toHaveLength(2)
  expect(links[1]).toEqual(links[0])

  account.payouts_enabled = true
  account.capabilities = { transfers: 'active' }
  expect(await startCourierConnectOnboarding(courierId, userId, load, { resume: true })).toMatchObject({ ok: false })
  expect(links).toHaveLength(2)
})
