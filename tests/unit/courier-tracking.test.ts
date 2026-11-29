import { expect, mock, test } from 'bun:test'

test('uploads on foregrounding and retries only the unacknowledged recording chunks', async () => {
  const timestamp = 1_700_000_000_000
  const recording = Array.from({ length: 701 }, (_, index) => ({
    latitude: 34.01,
    longitude: -118.49,
    timestamp: timestamp + index,
  })).reverse()
  const uploads: number[][] = []
  const requestStarted = Promise.withResolvers<void>()
  const allowResponse = Promise.withResolvers<void>()
  const permissionRequested = Promise.withResolvers<void>()
  const permissionResult = Promise.withResolvers<'granted' | 'denied'>()
  const fetchRecording = mock(async (url: string, init: RequestInit) => {
    if (url.endsWith('/ping'))
      return Response.json({ data: {} })

    const body = JSON.parse(String(init.body)) as { positions: Array<{ recordedAt: number }> }
    const times = body.positions.map(position => position.recordedAt)
    uploads.push(times)
    if (times[0] === timestamp + 701) {
      requestStarted.resolve()
      await allowResponse.promise
    }
    if (uploads.length === 2)
      return new Response(null, { status: 502 })
    return Response.json({ data: { accepted: times.length, rejected: 0 } })
  })

  const global = globalThis
  const previous = Object.getOwnPropertyDescriptors(global)
  const cursors = new Map<string, string>()
  let drain: () => Promise<void> = async () => { throw new Error('Recording drain was not scheduled.') }
  let changeState: (state: 'active' | 'background') => void = () => {}
  const stopWatchingState = mock(() => {})
  const readRecording = mock(async (_options: { expectedId: string, since?: number }) => recording)
  const stopRecording = mock(async (_options: { expectedId: string }) => ({}))
  const acknowledgeRecording = mock(async (_options: { expectedId: string }) => true)
  const clearWatch = mock(() => {})
  const resumeRecording = mock(async ({ expectedId }: { expectedId: string }) => ({ id: expectedId, active: true, paused: false }))
  const getRecordingState = mock(async ({ expectedId }: { expectedId: string }) => ({ id: expectedId, active: true, paused: true }))
  const getCurrentPosition = mock(async () => ({ ...recording.at(-1)!, timestamp: timestamp + 0.75 }))
  const requestPermission = mock(async (_permission: string) => {
    permissionRequested.resolve()
    return permissionResult.promise
  })
  const startRecording = mock(async ({ recordingId }: { recordingId: string }) => ({ id: recordingId, active: true }))
  const nativeEvents = new EventTarget()
  Object.defineProperties(global, {
    window: { configurable: true, value: Object.assign(nativeEvents, { craft: {
      platform: 'android',
      capabilities: { locationRecordingOwnership: true, locationRecordingIntentIdentity: true },
      permissions: { request: requestPermission },
      lifecycle: {
        onStateChange(callback: typeof changeState) {
          changeState = callback
          return stopWatchingState
        },
      },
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
    expect(requestPermission).not.toHaveBeenCalled()
    const sharing = startTracking(19)
    await Promise.race([
      permissionRequested.promise,
      sharing.then(() => { throw new Error('Sharing started before Android granted permission') }),
    ])
    expect(requestPermission).toHaveBeenCalledWith('location')
    expect(getCurrentPosition).not.toHaveBeenCalled()
    permissionResult.resolve('granted')
    const handle = await sharing
    expect(handle.native).toBe(true)
    const expectedId = cursors.get('tipami.track.recording.19')!
    expect(startRecording.mock.calls[0]?.[0].recordingId).toBe(expectedId)

    changeState('background')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(uploads).toHaveLength(0)
    changeState('active')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(uploads.map(chunk => chunk.length)).toEqual([500, 201])
    expect(cursors.get('tipami.track.cursor.19')).toBe(String(timestamp + 499))

    await drain()
    expect(uploads[0]).toEqual(Array.from({ length: 500 }, (_, index) => timestamp + index))
    expect(uploads[2]).toEqual(uploads[1]!)
    expect(cursors.get('tipami.track.cursor.19')).toBe(String(timestamp + 700))

    await drain()
    expect(uploads).toHaveLength(3)

    recording.push({ ...recording[0]!, timestamp: timestamp + 701 })
    const inFlight = drain()
    await requestStarted.promise
    recording.push({ ...recording[0]!, timestamp: timestamp + 702 })
    changeState('active')
    allowResponse.resolve()
    await inFlight
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(uploads.slice(3)).toEqual([[timestamp + 701], [timestamp + 702]])

    const restored = await restoreTracking(19)
    expect(restored?.native).toBe(true)
    expect(getCurrentPosition).toHaveBeenCalledTimes(1)
    expect(resumeRecording).toHaveBeenCalledWith({ expectedId })
    expect(startRecording).toHaveBeenCalledTimes(1)

    await restored?.stop()
    expect(readRecording.mock.calls.at(-1)?.[0]).toEqual({ expectedId, since: timestamp + 702 })
    expect(stopRecording).toHaveBeenCalledWith({ expectedId })
    expect(acknowledgeRecording).toHaveBeenCalledWith({ expectedId })
    expect(cursors.has('tipami.track.recording.19')).toBe(false)
    expect(clearWatch).toHaveBeenCalledTimes(1)
    expect(stopWatchingState).toHaveBeenCalledTimes(1)
    expect(await restoreTracking(19)).toBeNull()
    expect(startRecording).toHaveBeenCalledTimes(1)
    requestPermission.mockResolvedValueOnce('denied')
    await expect(startTracking(19)).rejects.toThrow('Location permission was denied')
    expect(getCurrentPosition).toHaveBeenCalledTimes(1)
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
