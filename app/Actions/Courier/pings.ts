import { shippings } from '@stacksjs/commerce'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { publishTrackingChangeForStop } from '../Order/tracking-stream'

export const courierPingBatchLimit = 500

// Only a recent fix can move the courier on the live map or change a stop.
export const livePositionMaxAge = 120_000

export interface PingInput {
  latitude: number
  longitude: number
  accuracy?: number
  speed?: number
  heading?: number
  /** Milliseconds since the epoch, for a fix taken by the courier's device. */
  recordedAt?: number
}

type Position = Omit<PingInput, 'recordedAt'> & { recordedAt: string }

export async function recordPing(courierId: number, input: PingInput): Promise<{ ok: boolean, reason?: string }> {
  const now = Date.now()
  const position = parsePosition(input, now, false)
  if (typeof position === 'string')
    return { ok: false, reason: position }

  await recordPositions(courierId, [position], now)
  return { ok: true }
}

export async function recordBatch(courierId: number, positions: PingInput[]): Promise<{ ok: true, accepted: number, rejected: number }> {
  const now = Date.now()
  const valid = positions.map(position => parsePosition(position, now, true)).filter(position => typeof position !== 'string')

  if (valid.length)
    await recordPositions(courierId, valid, now)

  return { ok: true, accepted: valid.length, rejected: positions.length - valid.length }
}

async function recordPositions(courierId: number, positions: Position[], now: number): Promise<void> {
  const distinct = new Map(positions.map(position => [position.recordedAt, position]))
  const ordered = [...distinct.values()].sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))
  const latest = ordered.at(-1)!

  const stopId = await db.transaction(async () => {
    const courier = await db.selectFrom('couriers').where('id', '=', courierId)
      .select('last_ping_at').executeTakeFirstOrThrow()
    const routes = await db.unsafe(`
      SELECT id, started_at, completed_at, status FROM delivery_routes
      WHERE courier_id = ? AND (status = 'active' OR (started_at <= ? AND completed_at >= ?))
      ORDER BY id DESC
    `, [courierId, latest.recordedAt, ordered[0]!.recordedAt]).execute() as Array<{
      id: number, started_at: string | null, completed_at: string | null, status: string
    }>
    const activeRoute = routes.find(route => route.status === 'active')
    const lastPing = Date.parse(String(courier.last_ping_at ?? ''))
    const routeStart = Date.parse(activeRoute?.started_at ?? '')
    const known = await db.selectFrom('courier_pings').where('courier_id', '=', courierId)
      .where('recorded_at', 'in', [...distinct.keys()]).select('recorded_at').execute()
    const storedTimes = new Set(known.map(row => String(row.recorded_at)))
    let changedStop: number | null = null

    for (const position of ordered) {
      if (storedTimes.has(position.recordedAt))
        continue

      const time = Date.parse(position.recordedAt)
      const live = position === latest && time >= now - livePositionMaxAge
        && (!Number.isFinite(lastPing) || time > lastPing)
        && (!activeRoute || (Number.isFinite(routeStart) && time >= routeStart))
      if (live) {
        const result = await shippings.tracking.recordCourierPing({ courierId, ...position })
        changedStop = result.stopId
      }
      else {
        // A replay can arrive after handoff or after another route starts.
        const route = routes.find(route => route.started_at && position.recordedAt >= route.started_at
          && (route.status === 'active' || (route.completed_at && position.recordedAt <= route.completed_at)))
        await storeHistory(courierId, position, route?.id ?? null)
      }
    }

    return changedStop
  }, sqliteWriteOptions())

  await publishTrackingChangeForStop(stopId)
}

async function storeHistory(courierId: number, position: Position, routeId: number | null): Promise<void> {
  await db.insertInto('courier_pings').values({
    uuid: crypto.randomUUID(),
    courier_id: courierId,
    delivery_route_id: routeId,
    latitude: position.latitude,
    longitude: position.longitude,
    accuracy: position.accuracy,
    speed: position.speed,
    heading: position.heading,
    recorded_at: position.recordedAt,
  }).execute()
}

function parsePosition(input: PingInput | null, now: number, timestampRequired: boolean): Position | string {
  const { latitude, longitude, accuracy = 25, speed = 0, heading } = input ?? {}
  const time = input?.recordedAt ?? (timestampRequired ? NaN : now)

  if (typeof latitude !== 'number' || typeof longitude !== 'number' || !Number.isFinite(latitude) || !Number.isFinite(longitude))
    return 'That is not a position.'

  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180 || (latitude === 0 && longitude === 0))
    return 'That position is outside the supported range.'

  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > 250)
    return 'Too vague to place. Stored positions have to mean something.'

  if (!Number.isSafeInteger(time) || time < 1 || time > now + 30_000)
    return 'That position needs a valid recording time.'

  return {
    latitude,
    longitude,
    accuracy,
    speed: Number.isFinite(speed) && speed >= 0 ? speed : 0,
    heading: heading !== undefined && Number.isFinite(heading) && heading >= 0 && heading < 360 ? heading : undefined,
    recordedAt: new Date(time).toISOString(),
  }
}
