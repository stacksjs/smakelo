export interface CourierFix {
  latitude: number
  longitude: number
  accuracy?: number
  speed?: number
  heading?: number
  timestamp: number
}

export function courierPing(fix: CourierFix) {
  return {
    latitude: fix.latitude,
    longitude: fix.longitude,
    accuracy: fix.accuracy,
    speed: fix.speed,
    heading: fix.heading,
    recordedAt: Math.floor(fix.timestamp),
  }
}

/** Use the device timestamps and advance the durable cursor only after a receipt. */
export async function uploadCourierRecording(
  fixes: CourierFix[],
  since: number,
  upload: (positions: ReturnType<typeof courierPing>[]) => Promise<boolean>,
  checkpoint: (timestamp: number) => Promise<void> | void,
): Promise<boolean> {
  // The server stores one fix per courier and timestamp. Keep the last fix
  // for a timestamp so a batch boundary cannot split that idempotency key.
  const positions = [...new Map(fixes.map(fix => {
    const position = courierPing(fix)
    return [position.recordedAt, position] as const
  })).values()]
    .filter(fix => Number.isSafeInteger(fix.recordedAt) && fix.recordedAt > since)
    .sort((first, second) => first.recordedAt - second.recordedAt)

  for (let offset = 0; offset < positions.length; offset += 500) {
    const batch = positions.slice(offset, offset + 500)
    if (!await upload(batch))
      return false
    await checkpoint(batch.at(-1)!.recordedAt)
  }

  return true
}
