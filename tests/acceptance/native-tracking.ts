import type { SimulatorStep } from '@stacksjs/mobile/testing'
import type { Database } from 'bun:sqlite'
import { strict as assert } from 'node:assert'
import { waitFor } from '@stacksjs/testing/browser'
import { DEMO_PASSWORD } from '../../app/Actions/Account/surfaces'
import { createNativeApi } from '../../resources/functions/native-api'

const ready = 'Ready for pickup'
const pickedUp = 'Picked up'
const eventsPath = '/api/orders/tracking/events'

export async function prepareTrackingJourney(database: Database, origin: string) {
  const order = database.query<{ id: number, code: string }, []>(`
    SELECT orders.id, orders.tracking_token AS code
    FROM orders JOIN businesses ON businesses.id = orders.business_id
    WHERE businesses.slug IN ('marisol-cocina', 'the-salted-anchor') AND orders.order_type = 'PICKUP' AND orders.status = 'SHIPPED'
    ORDER BY orders.id DESC LIMIT 1
  `).get()
  assert(order && /^[a-f0-9]{24}$/.test(order.code), 'The seed must include a ready pickup')
  const { id, code } = order

  const storage = new Map<string, string>()
  const merchant = createNativeApi({
    crypto: { randomUUID: async () => crypto.randomUUID() },
    secureStorage: {
      get: key => storage.get(key),
      set: (key, value) => { storage.set(key, value) },
      setIfAbsent(key, value) {
        if (storage.has(key))
          return false
        storage.set(key, value)
        return true
      },
    },
  }, origin)
  const login = await merchant.send('/login', 'POST', { email: 'tworooms@tipami.test', password: DEMO_PASSWORD })
  assert(login.ok && typeof login.body?.access_token === 'string', 'The seeded Two Rooms owner must be able to sign in')
  await merchant.saveToken(login.body.access_token)

  const snapshotPath = '/api/orders/track/' + code
  const steps: SimulatorStep[] = [
    { command: 'openurl', url: `tipami://track?code=${code}` },
    { command: 'expectid', text: 'native-track-scroll', seconds: 45 },
    { command: 'expectexact', text: ready, seconds: 40 },
    { command: 'expectexact', text: pickedUp, seconds: 45 },
    { command: 'shot', name: 'live-pickup-completed' },
  ]

  const reads: { startedAt: number, completedAt: number, status: string }[] = []
  let connected = false
  let frameAt: number | undefined
  let streamClosed = false
  let mutation: Promise<{ startedAt: number, previousSnapshot: number }> | undefined

  async function advance() {
    // A connected stream triggers a second read. Start soon after that read,
    // so the native 15-second polling timer cannot explain the later snapshot.
    const previous = await waitFor(() => {
      const latest = reads.at(-1)
      return connected && reads.length >= 2 && latest?.status === 'SHIPPED'
        && performance.now() - latest.completedAt < 2_000 ? latest : undefined
    }, 26_000, { label: 'The installed buyer connected and refreshed its ready pickup' })
    const startedAt = performance.now()
    const result = await merchant.send(`/api/merchant/orders/${id}/status`, 'POST', { status: 'DELIVERED' })
    assert(result.ok && result.body?.data?.status === 'DELIVERED', 'The real merchant route recorded the handoff')
    return { startedAt, previousSnapshot: previous.completedAt }
  }

  return {
    code,
    steps,
    note(line: string) {
      if (line !== 'PASS expectexact ' + ready || mutation)
        return
      mutation = advance()
      // The test may be waiting on the screen before verify() reads the result.
      void mutation.catch(() => {})
    },
    async observe(path: string, headers: Headers, startedAt: number, response: Response) {
      if (path === snapshotPath && response.ok) {
        const body = await response.clone().json() as { data: { status: string } }
        reads.push({ startedAt, completedAt: performance.now(), status: body.data.status })
      }
      if (path !== eventsPath || !response.ok)
        return response

      const trackingCode = headers.get('x-tracking-code')
      assert.match(trackingCode ?? '', /^[a-f0-9]{24}$/, 'Native SSE must use the order header')
      assert.equal(new URL(response.url).search, '', 'The stream URL must not carry the tracking code')
      assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
      assert.match(response.headers.get('cache-control') ?? '', /private, no-store/)
      if (trackingCode !== code)
        return response

      assert(response.body)
      const streamHeaders = new Headers(response.headers)
      streamHeaders.delete('content-length')
      streamHeaders.delete('transfer-encoding')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read()
          if (done) {
            streamClosed = true
            controller.close()
            return
          }
          buffer += decoder.decode(value, { stream: true })
          for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
            const frame = buffer.slice(0, end)
            buffer = buffer.slice(end + 2)
            if (frame === ': connected')
              connected = true
            if (frame.startsWith('data: ')) {
              const event = JSON.parse(frame.slice(6)) as { event?: string, channel?: string }
              if (event.event === 'order:changed') {
                assert.equal(event.channel, `private-order.${id}.tracking`)
                frameAt ??= performance.now()
              }
            }
          }
          controller.enqueue(value)
        },
        cancel(reason) {
          streamClosed = true
          return reader.cancel(reason)
        },
      }), { status: response.status, headers: streamHeaders })
    },
    async verify() {
      assert(mutation, 'The ready pickup must be visible before changing the merchant state')
      const { startedAt, previousSnapshot } = await mutation
      assert(frameAt !== undefined && frameAt >= startedAt, 'The merchant handoff must send an SSE frame')
      const refreshed = reads.find(read => read.status === 'DELIVERED' && read.startedAt >= frameAt!)
      assert(refreshed && refreshed.startedAt - previousSnapshot < 14_000, 'The buyer must fetch the delivered snapshot before polling')
      await waitFor(() => streamClosed, 8_000, { label: 'The installed buyer closed the stream after pickup' })
      const result = {
        readySnapshots: reads.filter(read => read.status === 'SHIPPED').length,
        streamOpened: connected,
        frameReceived: true,
        refreshAfterFrameMs: Math.round(refreshed.startedAt - frameAt),
        refreshAfterPreviousSnapshotMs: Math.round(refreshed.startedAt - previousSnapshot),
        streamClosed,
      }
      console.log(JSON.stringify(result))
      return result
    },
  }
}
