import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export async function forwardTrackingStream(
  target: URL,
  headers: Headers,
  reply: ServerResponse,
  observe?: (response: Response) => Promise<Response>,
): Promise<void> {
  const upstream = new AbortController()
  const disconnect = () => upstream.abort()
  reply.once('close', disconnect)
  try {
    const response = await fetch(target, { headers, redirect: 'manual', signal: upstream.signal })
    const observed = observe ? await observe(response) : response
    observed.headers.forEach((value, name) => {
      if (!['connection', 'content-encoding', 'content-length', 'set-cookie', 'transfer-encoding'].includes(name))
        reply.setHeader(name, value)
    })
    reply.writeHead(observed.status)
    reply.flushHeaders()
    if (observed.body)
      await pipeline(Readable.fromWeb(observed.body), reply)
    else
      reply.end()
  }
  catch (error) {
    const closed = error instanceof Error && (error.name === 'AbortError' || (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE')
    if (!closed || !upstream.signal.aborted)
      throw error
  }
  finally {
    reply.off('close', disconnect)
  }
}
