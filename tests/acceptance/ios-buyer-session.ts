import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { createNativeApi } from '../../resources/functions/native-api'
import { buyerSchedule, dish, restaurant, slug } from './android-checkout'

const email = 'customer@tipami.test'
const empty = 'You have not ordered anything yet.'
const historyPath = '/api/orders/mine'

type History = { visitor: string | null, signedIn: boolean, orders: { id: number, trackingToken: string }[] }

export function prepareBuyerSessionJourney(database: Database, origin: string) {
  const history: History[] = []
  let original: { orderId: number, trackingToken: string, visitor: string } | undefined
  let guestBeforeRelaunch: History | undefined
  let guestAfterRelaunch: History | undefined
  let accountHistory: History | undefined
  let newGuest: History | undefined
  let holdNext = false
  let heldHistory: History | undefined
  let releaseOld: (() => void) | undefined
  let oldResponseReleased = false

  function containsFixture(read: History | undefined) {
    const receipt = original
    return Boolean(receipt && read?.orders.some(row => row.id === receipt.orderId && row.trackingToken === receipt.trackingToken))
  }

  async function createReceipt() {
    const initial = history.find(row => !row.signedIn && row.visitor && !row.orders.length)
    assert(initial?.visitor, 'Discover must start from an installed guest’s empty Orders tab')
    const storage = new Map([['tipami.visitor', initial.visitor]])
    const api = createNativeApi({ secureStorage: { get: key => storage.get(key) } }, origin)
    const schedule = await buyerSchedule(origin)
    const menu = await api.send(`/api/businesses/${slug}/menu`)
    assert(menu.ok)
    const item = menu.body?.data?.sections.flatMap((section: { items: { id: number, name: string }[] }) => section.items)
      .find((row: { name: string }) => row.name === dish) as { id: number } | undefined
    assert(item, 'The pickup fixture requires its menu item')
    const draft = {
      businessSlug: slug,
      fulfilment: 'pickup',
      lines: [{ productId: item.id, quantity: 1 }],
      scheduledFor: schedule.slot,
      placementKey: crypto.randomUUID(),
    }
    const quote = await api.send('/api/orders/quote', 'POST', draft)
    assert(quote.ok && Number.isSafeInteger(quote.body?.data?.totalCents))
    const placed = await api.send('/api/orders', 'POST', { ...draft, expectedTotalCents: quote.body.data.totalCents })
    assert.equal(placed.status, 201, 'Create one pickup through Tipami’s normal guest placement route')
    const { orderId, trackingToken } = placed.body.data
    assert(Number.isSafeInteger(orderId) && /^[a-f0-9]{24}$/.test(trackingToken))
    original = { orderId, trackingToken, visitor: initial.visitor }
  }

  const guestOrders: SimulatorStep[] = [
    { command: 'tab', text: 'Orders' },
    { command: 'expectid', text: 'native-orders-scroll', seconds: 40 },
    { command: 'expectexact', text: restaurant, seconds: 35 },
  ]
  const steps: SimulatorStep[] = [
    { command: 'back' },
    ...guestOrders,
    { command: 'shot', name: 'guest-receipt' },
    { command: 'terminate' },
    { command: 'launch' },
    { command: 'expectid', text: 'native-home-scroll', seconds: 60 },
    ...guestOrders,
    { command: 'shot', name: 'guest-relaunched' },
    { command: 'tab', text: 'Account' },
    { command: 'expectid', text: 'native-account-scroll', seconds: 45 },
    { command: 'scrollto', text: 'native-account-email' },
    { command: 'typeid', id: 'native-account-email', text: email },
    { command: 'typeid', id: 'native-account-password', text: DEMO_PASSWORD },
    { command: 'return' },
    { command: 'scrollto', text: 'Sign in' },
    { command: 'tapexact', text: 'Sign in' },
    { command: 'expectexact', text: 'Sign out', seconds: 45 },
    ...guestOrders,
    { command: 'shot', name: 'account-linked-receipt' },
    { command: 'tab', text: 'Account' },
    { command: 'tab', text: 'Orders' },
    { command: 'expectid', text: 'native-orders-scroll', seconds: 40 },
    { command: 'shot', name: 'account-read-pending' },
    { command: 'tab', text: 'Account' },
    { command: 'tapexact', text: 'Sign out' },
    { command: 'expectexact', text: 'Sign in to Tipami', seconds: 45 },
    { command: 'tab', text: 'Orders' },
    { command: 'expectexact', text: empty, seconds: 45 },
    { command: 'exec', name: 'buyer-new-guest-history' },
    { command: 'shot', name: 'new-guest-receipt' },
    { command: 'wait', seconds: 1 },
    { command: 'expectexact', text: empty, seconds: 25 },
    { command: 'absent', text: restaurant },
  ]

  return {
    steps,
    async observe(path: string, headers: Headers, response: Response) {
      if (path !== historyPath || !response.ok)
        return
      const read: History = {
        visitor: headers.get('x-visitor'),
        signedIn: headers.has('authorization'),
        orders: (await response.clone().json()).data,
      }
      history.push(read)
      if (holdNext && read.signedIn && containsFixture(read)) {
        holdNext = false
        heldHistory = read
        await new Promise<void>((resolve) => { releaseOld = resolve })
        oldResponseReleased = true
      }
    },
    async exec(name: string) {
      if (name !== 'buyer-new-guest-history')
        return false

      assert(original && heldHistory && releaseOld, 'The signed-in response must stay pending across sign-out')
      const oldVisitor = original.visitor
      const since = history.indexOf(heldHistory) + 1
      newGuest = await waitFor(
        () => history.slice(since).find(read => !read.signedIn && Boolean(read.visitor) && read.visitor !== oldVisitor),
        12_000,
        { label: 'The installed buyer requested history with a fresh guest identity after signing out' },
      )
      assert.equal(newGuest.orders.length, 0, 'The fresh guest history must be empty')
      releaseOld()
      await waitFor(() => oldResponseReleased, 5_000, { label: 'The delayed signed-in response was released to the app' })
      return true
    },
    close() {
      releaseOld?.()
    },
    async checkpoint(name: string) {
      if (name === 'live-pickup-completed.png')
        await createReceipt()
      if (name === 'guest-receipt.png')
        guestBeforeRelaunch = history.at(-1)
      if (name === 'guest-relaunched.png')
        guestAfterRelaunch = history.at(-1)
      if (name === 'account-linked-receipt.png') {
        accountHistory = history.at(-1)
        holdNext = true
      }
      if (name === 'account-read-pending.png')
        await waitFor(() => heldHistory, 8_000, { label: 'The installed app started a second signed-in history request' })
    },
    verify() {
      for (const read of [guestBeforeRelaunch, guestAfterRelaunch])
        assert(read && !read.signedIn && read.visitor === original?.visitor && containsFixture(read), 'Both guest visits must show the same receipt')
      assert(accountHistory?.signedIn && containsFixture(accountHistory), 'Sign-in must link the exact guest receipt')
      assert(original)
      const buyer = database.query<{ email: string }, [number]>(`
        SELECT users.email FROM orders
        JOIN customers ON customers.id = orders.customer_id
        JOIN users ON users.id = customers.user_id
        WHERE orders.id = ?
      `).get(original.orderId)
      assert.equal(buyer?.email, email)
      assert(heldHistory && oldResponseReleased, 'Release the old authenticated history response after sign-out')
      assert(newGuest, 'Observe the fresh guest’s empty history before verifying the sign-out journey')
      return { sameGuestAfterRelaunch: true, receiptLinked: true, previousResponseReleased: true, newGuestHistoryCount: newGuest.orders.length }
    },
  }
}
