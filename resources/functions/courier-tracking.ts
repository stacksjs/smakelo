import { getNativeMobileBridge, lifecycle, location, onResume, permissions } from '@stacksjs/mobile'
import type { Location } from '@stacksjs/mobile'
import { send } from './session'

export interface TrackingHandle {
  stop: () => Promise<void>
  native: boolean
}

const positionOptions = { enableHighAccuracy: true, maximumAge: 5000 }

function ping(position: Location) {
  return {
    latitude: position.latitude,
    longitude: position.longitude,
    accuracy: position.accuracy,
    speed: position.speed,
    heading: position.heading,
    recordedAt: Math.floor(position.timestamp),
  }
}

/**
 * Report live positions in either shell. Craft can also record positions while
 * the page is suspended and upload them with their original timestamps.
 */
export function startTracking(courierId: number, minIntervalMs = 5000): Promise<TrackingHandle> {
  return openTracking(courierId, minIntervalMs, false)
}

/** Resume the recording the signed-in courier previously started on this device. */
export function restoreTracking(courierId: number, minIntervalMs = 5000): Promise<TrackingHandle | null> {
  return openTracking(courierId, minIntervalMs, true)
}

function openTracking(courierId: number, minIntervalMs: number, restoreOnly: false): Promise<TrackingHandle>
function openTracking(courierId: number, minIntervalMs: number, restoreOnly: true): Promise<TrackingHandle | null>
async function openTracking(courierId: number, minIntervalMs: number, restoreOnly: boolean): Promise<TrackingHandle | null> {
  if (!restoreOnly && getNativeMobileBridge()?.platform === 'android' && await permissions.request('location') !== 'granted')
    throw new Error('Location permission was denied')

  const firstPosition = restoreOnly ? null : await location.getCurrentPosition(positionOptions)
  const url = `/api/courier/${courierId}`
  const cursorKey = `tipami.track.cursor.${courierId}`
  const recordingKey = `tipami.track.recording.${courierId}`
  let lastSentAt = -Infinity
  let stopped = false
  let recordingStopped = false
  let drainInFlight: Promise<boolean> | null = null

  function drainRecording(expectedId: string): Promise<boolean> {
    if (drainInFlight)
      return drainInFlight

    drainInFlight = (async () => {
      const since = Number(localStorage.getItem(cursorKey) || 0)
      const recorded = await location.readRecording({ expectedId, since })
      const positions = recorded.map(ping)
        .filter(entry => Number.isSafeInteger(entry.recordedAt) && entry.recordedAt > since)
        .sort((first, second) => first.recordedAt - second.recordedAt)

      for (let offset = 0; offset < positions.length; offset += 500) {
        const chunk = positions.slice(offset, offset + 500)
        const response = await send(`${url}/pings`, { positions: chunk })
        if (!response.ok)
          return false

        const { data } = await response.json()
        if (data?.accepted + data?.rejected !== chunk.length)
          return false

        localStorage.setItem(cursorKey, String(chunk.at(-1)!.recordedAt))
      }

      return true
    })().catch(() => false).finally(() => { drainInFlight = null })

    return drainInFlight
  }

  async function acknowledge(expectedId: string): Promise<boolean> {
    if (!await drainRecording(expectedId) || !await location.acknowledgeRecording({ expectedId }))
      return false

    localStorage.removeItem(recordingKey)
    return true
  }

  async function startRecording(): Promise<string | null> {
    if (!location.supportsRecordingIntentIdentity())
      return null

    const savedId = localStorage.getItem(recordingKey)
    if (savedId) {
      const state = await location.getRecordingState({ expectedId: savedId })
      if (state.id === savedId) {
        if (state.active) {
          const running = state.paused ? await location.resumeRecording({ expectedId: savedId }) : state
          return running.id === savedId && running.active && !running.paused ? savedId : null
        }
        if (!await acknowledge(savedId))
          return null
      }
    }

    if (restoreOnly)
      return null

    // Persist the identity before asking Craft to start so a resumed page can
    // recover its own recording without claiming another courier's data.
    const requestedId = savedId && localStorage.getItem(recordingKey) ? savedId : crypto.randomUUID()
    localStorage.setItem(recordingKey, requestedId)
    const state = await location.startRecording({ ...positionOptions, recordingId: requestedId })
    return state.active && state.id === requestedId ? requestedId : null
  }

  function report(position: Location): void {
    const now = Date.now()
    if (stopped || now - lastSentAt < minIntervalMs)
      return

    lastSentAt = now
    void send(`${url}/ping`, ping(position)).catch(() => undefined)
  }

  const currentRecording = restoreOnly ? await startRecording() : await startRecording().catch(() => null)
  if (restoreOnly && !currentRecording)
    return null

  const watchId = location.watchPosition(report, positionOptions)
  if (firstPosition)
    report(firstPosition)
  if (restoreOnly && currentRecording)
    void drainRecording(currentRecording)
  const timer = currentRecording ? setInterval(() => drainRecording(currentRecording), 30_000) : null

  async function syncOnForeground() {
    // An earlier upload may have read the recording before the latest fix.
    await drainInFlight
    if (currentRecording && !stopped)
      await drainRecording(currentRecording)
  }

  const stopListeningForResume = currentRecording ? onResume(() => { void syncOnForeground() }) : null
  const stopListeningForState = currentRecording ? lifecycle.onStateChange((state) => {
    if (state === 'active')
      void syncOnForeground()
  }) : null

  return {
    native: Boolean(currentRecording),
    async stop() {
      if (!stopped) {
        stopped = true
        if (timer !== null)
          clearInterval(timer)
        stopListeningForResume?.()
        stopListeningForState?.()
        location.clearWatch(watchId)
      }

      if (currentRecording && !recordingStopped) {
        await location.stopRecording({ expectedId: currentRecording })
        recordingStopped = true
        // An earlier interval read may have started before the last fix.
        await drainInFlight
        await acknowledge(currentRecording)
      }
    },
  }
}
