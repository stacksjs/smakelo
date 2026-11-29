import { expect, mock, test } from 'bun:test'

test('uploads an offline recording in acknowledged chunks and retries only the remainder', async () => {
  const timestamp = 1_700_000_000_000
  const recording = Array.from({ length: 701 }, (_, index) => ({
    latitude: 34.01,
    longitude: -118.49,
    timestamp: timestamp + index,
  })).reverse()
  const uploads: number[][] = []
  const fetchRecording = mock(async (url: string, init: RequestInit) => {
    if (url.endsWith('/ping'))
      return Response.json({ data: {} })

    const body = JSON.parse(String(init.body)) as { positions: Array<{ recordedAt: number }> }
    const times = body.positions.map(position => position.recordedAt)
    uploads.push(times)
    if (uploads.length === 2)
      return new Response(null, { status: 502 })
    return Response.json({ data: { accepted: times.length, rejected: 0 } })
  })

  const global = globalThis
  const previous = Object.getOwnPropertyDescriptors(global)
  const cursors = new Map<string, string>()
  let drain: () => Promise<void> = async () => { throw new Error('Recording drain was not scheduled.') }
  const readRecording = mock(async (_options: { expectedId: string, since?: number }) => recording)
  const stopRecording = mock(async (_options: { expectedId: string }) => ({}))
  const acknowledgeRecording = mock(async (_options: { expectedId: string }) => true)
  const clearWatch = mock(() => {})
  const resumeRecording = mock(async ({ expectedId }: { expectedId: string }) => ({ id: expectedId, active: true, paused: false }))
  const getRecordingState = mock(async ({ expectedId }: { expectedId: string }) => ({ id: expectedId, active: true, paused: true }))
  const getCurrentPosition = mock(async () => ({ ...recording.at(-1)!, timestamp: timestamp + 0.75 }))
  const startRecording = mock(async ({ recordingId }: { recordingId: string }) => ({ id: recordingId, active: true }))
  const nativeEvents = new EventTarget()
  Object.defineProperties(global, {
    window: { configurable: true, value: Object.assign(nativeEvents, { craft: {
      platform: 'ios',
      capabilities: { locationRecordingOwnership: true, locationRecordingIntentIdentity: true },
      location: {
        getCurrentPosition,
        watchPosition: () => 1,
        clearWatch,
        startRecording,
        stopRecording,
        pauseRecording: async () => ({}),
        resumeRecording,
        getRecordingState,
        readRecording,
        acknowledgeRecording,
      },
    } }) },
    document: { configurable: true, value: { cookie: '' } },
    fetch: { configurable: true, value: fetchRecording },
    localStorage: { configurable: true, value: {
      getItem: (key: string) => cursors.get(key) ?? null,
      setItem: (key: string, value: string) => cursors.set(key, value),
      removeItem: (key: string) => cursors.delete(key),
    } },
    setInterval: { configurable: true, value: (callback: () => Promise<void>) => { drain = callback; return 1 } },
    clearInterval: { configurable: true, value: () => {} },
  })

  try {
    const { restoreTracking, startTracking } = await import('../../resources/functions/courier-tracking')
    expect(await restoreTracking(19)).toBeNull()
    expect(getCurrentPosition).not.toHaveBeenCalled()
    const handle = await startTracking(19)
    expect(handle.native).toBe(true)
    const expectedId = cursors.get('smakelo.track.recording.19')!
    expect(startRecording.mock.calls[0]?.[0].recordingId).toBe(expectedId)

    await drain()
    expect(uploads.map(chunk => chunk.length)).toEqual([500, 201])
    expect(cursors.get('smakelo.track.cursor.19')).toBe(String(timestamp + 499))

    await drain()
    expect(uploads[0]).toEqual(Array.from({ length: 500 }, (_, index) => timestamp + index))
    expect(uploads[2]).toEqual(uploads[1]!)
    expect(cursors.get('smakelo.track.cursor.19')).toBe(String(timestamp + 700))

    await drain()
    expect(uploads).toHaveLength(3)
    const restored = await restoreTracking(19)
    expect(restored?.native).toBe(true)
    expect(getCurrentPosition).toHaveBeenCalledTimes(1)
    expect(resumeRecording).toHaveBeenCalledWith({ expectedId })
    expect(startRecording).toHaveBeenCalledTimes(1)

    await restored?.stop()
    expect(readRecording.mock.calls.at(-1)?.[0]).toEqual({ expectedId, since: timestamp + 700 })
    expect(stopRecording).toHaveBeenCalledWith({ expectedId })
    expect(acknowledgeRecording).toHaveBeenCalledWith({ expectedId })
    expect(cursors.has('smakelo.track.recording.19')).toBe(false)
    expect(clearWatch).toHaveBeenCalledTimes(1)
    expect(await restoreTracking(19)).toBeNull()
    expect(startRecording).toHaveBeenCalledTimes(1)
  }
  finally {
    for (const name of ['window', 'fetch', 'document', 'localStorage', 'setInterval', 'clearInterval'] as const) {
      const descriptor = previous[name]
      if (descriptor)
        Object.defineProperty(global, name, descriptor)
      else
        Reflect.deleteProperty(global, name)
    }
  }
})
