import { expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { waitFor } from '@stacksjs/testing/browser'
import { forwardTrackingStream } from '../acceptance/android-tracking-stream'

test('relays private tracking frames before EOF and cancels the upstream on disconnect', async () => {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  let trackingCode: string | null = null
  let cancelled = false
  let relayError: unknown
  const upstream = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      trackingCode = request.headers.get('x-tracking-code')
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller
          controller.enqueue(encoder.encode(': connected\n\n'))
        },
        cancel() {
          cancelled = true
        },
      }), { headers: { 'content-type': 'text/event-stream', 'cache-control': 'private, no-store' } })
    },
  })
  const relay = createServer((_, reply) => {
    void forwardTrackingStream(upstream.url, new Headers({ 'x-tracking-code': 'fixture' }), reply)
      .catch((error) => {
        relayError = error
        reply.destroy()
      })
  })
  try {
    await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve))
    const address = relay.address()
    if (!address || typeof address === 'string')
      throw new Error('The tracking relay did not bind a port')
    const result = await fetch(`http://127.0.0.1:${address.port}/`, { signal: AbortSignal.timeout(4_000) })
    expect(result.headers.get('cache-control')).toBe('private, no-store')
    expect(result.headers.get('content-type')).toBe('text/event-stream')
    expect(trackingCode).toBe('fixture')
    const reader = result.body!.getReader()
    expect(decoder.decode((await reader.read()).value)).toBe(': connected\n\n')
    stream!.enqueue(encoder.encode('event: order:changed\n\n'))
    expect(decoder.decode((await reader.read()).value)).toBe('event: order:changed\n\n')
    await reader.cancel()
    await waitFor(() => cancelled, 2_000, { label: 'the buyer disconnect cancels upstream SSE' })
    expect(relayError).toBeUndefined()
  }
  finally {
    relay.closeAllConnections()
    relay.close()
    upstream.stop(true)
  }
})
