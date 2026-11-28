import { expect, mock, test } from 'bun:test'

test('uploads an offline recording in acknowledged chunks and retries only the remainder', async () => {
  const timestamp = 1_700_000_000_000
  const recording = Array.from({ length: 701 }, (_, index) => ({
    latitude: 34.01,
    longitude: -118.49,
    timestamp: timestamp + index,
  })).reverse()
  const uploads: number[][] = []
  const fetchRecording = mock(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { positions: Array<{ recordedAt: number }> }
    const times = body.positions.map(position => position.recordedAt)
    uploads.push(times)
    if (uploads.length === 2)
      return new Response(null, { status: 502 })
    return Response.json({ data: { accepted: times.length, rejected: 0 } })
  })

  const global = globalThis as typeof globalThis & { craft?: unknown }
  const previous = Object.getOwnPropertyDescriptors(global)
  const cursors = new Map<string, string>()
  let drain: () => Promise<void> = async () => { throw new Error('Recording drain was not scheduled.') }
  const readRecording = mock(async () => recording)
  Object.defineProperties(global, {
    craft: { configurable: true, value: { geolocation: {
      watchPosition: () => 1,
      startRecording: async () => {},
      stopRecording: async () => {},
      readRecording,
    } } },
    document: { configurable: true, value: { cookie: '' } },
    fetch: { configurable: true, value: fetchRecording },
    localStorage: { configurable: true, value: {
      getItem: (key: string) => cursors.get(key) ?? null,
      setItem: (key: string, value: string) => cursors.set(key, value),
    } },
    setInterval: { configurable: true, value: (callback: () => Promise<void>) => { drain = callback; return 1 } },
    clearInterval: { configurable: true, value: () => {} },
  })

  try {
    const { startTracking } = await import('../../resources/functions/courier-tracking')
    const handle = startTracking(19)
    expect(handle.native).toBe(true)

    await drain()
    expect(uploads.map(chunk => chunk.length)).toEqual([500, 201])
    expect(cursors.get('smakelo.track.cursor.19')).toBe(String(timestamp + 499))

    await drain()
    expect(uploads[0]).toEqual(Array.from({ length: 500 }, (_, index) => timestamp + index))
    expect(uploads[2]).toEqual(uploads[1]!)
    expect(cursors.get('smakelo.track.cursor.19')).toBe(String(timestamp + 700))

    await drain()
    expect(uploads).toHaveLength(3)
    handle.stop()
    await drain()
    expect(readRecording).toHaveBeenCalledTimes(3)
  }
  finally {
    for (const name of ['craft', 'fetch', 'document', 'localStorage', 'setInterval', 'clearInterval'] as const) {
      const descriptor = previous[name]
      if (descriptor)
        Object.defineProperty(global, name, descriptor)
      else
        Reflect.deleteProperty(global, name)
    }
  }
})
