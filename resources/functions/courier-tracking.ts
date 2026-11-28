import { send } from './session'

/**
 * Streaming the courier's position.
 *
 * Two paths, because a delivery does not happen with the screen on. In a
 * browser this is `watchPosition`, which stops the moment the tab is
 * backgrounded. In the native shell (`config/mobile.ts`) the bridge keeps
 * recording with the phone pocketed and hands over the whole track when the app
 * comes back, which is most of a delivery.
 *
 * Foreground fixes can update the live map. The backfill endpoint preserves
 * the original timestamps for readings recorded away from the network.
 */

export interface TrackingHandle {
  stop: () => void
  native: boolean
}

interface CraftBridge {
  geolocation?: {
    watchPosition?: (cb: (position: any) => void, err?: (error: any) => void, options?: any) => number
    clearWatch?: (id: number) => void
    startRecording?: () => Promise<void>
    stopRecording?: () => Promise<void>
    readRecording?: (since?: number) => Promise<any[]>
  }
}

function bridge(): CraftBridge['geolocation'] | null {
  const craft = (globalThis as any).craft ?? (globalThis as any).Craft

  return craft?.geolocation ?? null
}

/**
 * Start reporting where this courier is.
 *
 * `minIntervalMs` throttles: a phone will happily report twice a second, and a
 * courier's marker does not need to move more often than the map redraws.
 */
export function startTracking(courierId: number, minIntervalMs = 5000): TrackingHandle {
  const native = bridge()

  const supportsRecording = Boolean(native?.startRecording && native.readRecording && native.stopRecording)
  const cursorKey = `smakelo.track.cursor.${courierId}`
  let lastSentAt = 0
  let draining = false
  let stopped = false
  let watchId: number | null = null
  let drainTimer: ReturnType<typeof setInterval> | null = null

  async function report(position: any): Promise<void> {
    const now = Date.now()

    if (stopped || now - lastSentAt < minIntervalMs)
      return

    lastSentAt = now

    await send(`/api/courier/${courierId}/ping`, {
      latitude: position.coords?.latitude ?? position.latitude,
      longitude: position.coords?.longitude ?? position.longitude,
      accuracy: position.coords?.accuracy ?? position.accuracy,
      speed: position.coords?.speed ?? position.speed ?? 0,
      heading: position.coords?.heading ?? position.heading,
      recordedAt: position.timestamp ?? position.recordedAt,
    }).catch(() => undefined)
  }

  if (native?.watchPosition) {
    watchId = native.watchPosition(report, () => undefined, { enableHighAccuracy: true })

    if (supportsRecording) {
      native.startRecording?.().catch(() => undefined)
      drainTimer = setInterval(drainRecording, 30_000)
    }
  }
  else if (typeof navigator !== 'undefined' && navigator.geolocation) {
    watchId = navigator.geolocation.watchPosition(report, () => undefined, {
      enableHighAccuracy: true,
      maximumAge: 5000,
    })
  }

  async function drainRecording(): Promise<void> {
    if (draining || stopped)
      return
    draining = true
    try {
      const since = Number(localStorage.getItem(cursorKey) || 0)
      const recorded = await native?.readRecording?.(since)
      const positions = (recorded ?? []).map(entry => ({
        latitude: entry.latitude ?? entry.coords?.latitude,
        longitude: entry.longitude ?? entry.coords?.longitude,
        accuracy: entry.accuracy ?? entry.coords?.accuracy,
        speed: entry.speed ?? entry.coords?.speed,
        heading: entry.heading ?? entry.coords?.heading,
        recordedAt: Number(entry.timestamp ?? entry.recordedAt),
      })).filter(entry => Number.isSafeInteger(entry.recordedAt) && entry.recordedAt > since)
        .sort((first, second) => first.recordedAt - second.recordedAt)

      for (let offset = 0; offset < positions.length && !stopped; offset += 500) {
        const chunk = positions.slice(offset, offset + 500)
        const response = await send(`/api/courier/${courierId}/pings`, { positions: chunk })
        if (!response.ok)
          break

        const { data } = await response.json()
        if (data?.accepted + data?.rejected !== chunk.length)
          break

        localStorage.setItem(cursorKey, String(chunk.at(-1)!.recordedAt))
      }
    }
    catch {
      // The last acknowledged position is still the cursor for the next upload.
    }
    finally {
      draining = false
    }
  }

  return {
    native: supportsRecording,
    stop() {
      stopped = true
      if (watchId !== null) {
        if (native?.clearWatch)
          native.clearWatch(watchId)
        else if (typeof navigator !== 'undefined')
          navigator.geolocation?.clearWatch(watchId)
      }

      if (drainTimer)
        clearInterval(drainTimer)

      if (supportsRecording)
        native?.stopRecording?.().catch(() => undefined)
    },
  }
}
