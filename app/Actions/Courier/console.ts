import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import type { CourierOffer } from '../Delivery/dispatch'
import { distanceInMeters } from '../Business/geo'
import { offerForCourier, offerReadyDeliveries, withdrawCourierOffer } from '../Delivery/dispatch'
import { completedDropoff, ledgerSettlement } from '../Money/settlement'
import { parseStoredPins } from '../Order/pins'
import { unreadMessages } from '../Order/messages'
import type { PhotoRef } from '../Order/photos'
import { guidePhotoFor } from '../Order/photos'
import type { CourierVehicleType } from './vehicle-type'
import { isCourierVehicleType } from './vehicle-type'

/**
 * What a courier sees and does.
 *
 * The courier's screen is the one used one-handed, outdoors, on a phone that is
 * also the navigation. So it answers only what is true right now: whether they
 * are on shift, what they are carrying, where the next stop is, and what the
 * day has paid.
 *
 * Earnings are read from the ledger rather than recomputed, so the figure a
 * courier sees is the same figure the platform owes. Two implementations of
 * "what am I owed" is how a delivery company ends up in front of a tribunal.
 */

export interface CourierRun {
  routeId: number
  orderId: number
  stopId: number
  type: 'pickup' | 'dropoff'
  status: string
  address: string
  recipientName: string
  latitude: number | null
  longitude: number | null
  distanceMeters: number | null
  businessName: string
  etaAt: unknown
  /** For a drop-off: how to hand it over, what the buyer said about the door, and a number to call. */
  dropoffOption: 'door' | 'hand'
  instructions: string
  pins: ReturnType<typeof parseStoredPins> | null
  phone: string
  priority: boolean
  /** The buyer's pictures of the door, and one they kept from an earlier delivery here. */
  instructionPhotos: PhotoRef[]
  guidePhoto: string
  /** The courier's own picture of where they left it, once they have taken one. */
  proofPhoto: string
  /** Lines from the buyer the courier has not opened yet. */
  unreadMessages: number
}

export interface CourierConsole {
  courier: {
    id: number
    name: string
    vehicle: string
    /** What they ride or drive, as a buyer would recognise it at the kerb. */
    vehicleModel: string
    vehicleType: CourierVehicleType | null
    status: string
    latitude: number | null
    longitude: number | null
  }
  offer: CourierOffer | null
  /** The stop being served, or null when nothing is assigned. */
  current: CourierRun | null
  /** Everything else on the same run, in order. */
  remaining: CourierRun[]
  earnings: {
    deliveries: number
    amounts: Array<{ currency: string, feeCents: number, tipCents: number }>
  }
}

export async function consoleFor(courierId: number): Promise<CourierConsole | null> {
  const courier = await db.selectFrom('couriers')
    .where('id', '=', courierId)
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined

  if (!courier)
    return null

  const stops = await openCourierStops(courierId)
  const runs: CourierRun[] = []

  for (const stop of stops) {
    const order = await db.selectFrom('orders')
      .where('id', '=', Number(stop.order_id))
      .select(['business_id', 'dropoff_option', 'delivery_instructions', 'contact_phone', 'delivery_speed', 'delivery_pins'])
      .executeTakeFirst() as { business_id?: number, dropoff_option?: string, delivery_instructions?: string, contact_phone?: string, delivery_speed?: string, delivery_pins?: string } | undefined

    const business = order?.business_id
      ? await db.selectFrom('businesses').where('id', '=', Number(order.business_id)).select(['name']).executeTakeFirst() as { name?: string } | undefined
      : undefined

    const hasPosition = courier.latitude != null && stop.latitude != null
    const dropoff = stop.type === 'dropoff' && stop.order_id != null
    const photos = dropoff
      ? await db.selectFrom('order_photos').where('order_id', '=', Number(stop.order_id)).where('kind', 'in', ['instruction', 'dropoff'])
          .orderBy('id').select(['uuid', 'kind']).execute() as Array<{ uuid: string, kind: 'instruction' | 'dropoff' }>
      : []
    const guide = dropoff ? await guidePhotoFor(Number(stop.order_id)) : ''
    const proof = photos.filter(photo => photo.kind === 'dropoff').at(-1)

    runs.push({
      routeId: Number(stop.delivery_route_id),
      orderId: Number(stop.order_id ?? 0),
      stopId: Number(stop.id),
      type: String(stop.type ?? 'dropoff') as 'pickup' | 'dropoff',
      status: String(stop.status),
      address: String(stop.address ?? ''),
      recipientName: String(stop.recipient_name ?? ''),
      latitude: stop.latitude == null ? null : Number(stop.latitude),
      longitude: stop.longitude == null ? null : Number(stop.longitude),
      distanceMeters: hasPosition
        ? Math.round(distanceInMeters(
            { latitude: Number(courier.latitude), longitude: Number(courier.longitude) },
            { latitude: Number(stop.latitude), longitude: Number(stop.longitude) },
          ))
        : null,
      businessName: String(business?.name ?? ''),
      etaAt: stop.eta_at ?? null,
      // Read from the order, not the stop: a buyer may still correct the
      // instructions after the courier has been assigned.
      dropoffOption: order?.dropoff_option === 'hand' ? 'hand' : 'door',
      instructions: stop.type === 'dropoff' ? String(order?.delivery_instructions ?? '') : '',
      pins: stop.type === 'dropoff' ? parseStoredPins(order?.delivery_pins) : null,
      phone: stop.type === 'dropoff' ? String(order?.contact_phone ?? '') : '',
      priority: order?.delivery_speed === 'priority',
      instructionPhotos: photos.filter(photo => photo.kind === 'instruction')
        .map(photo => ({ id: photo.uuid, url: `/api/orders/photos/${photo.uuid}`, kind: photo.kind })),
      guidePhoto: guide ? `/api/orders/photos/${guide}` : '',
      proofPhoto: proof ? `/api/orders/photos/${proof.uuid}` : '',
      unreadMessages: dropoff ? await unreadMessages(Number(stop.order_id), 'courier') : 0,
    })
  }

  return {
    courier: {
      id: courierId,
      name: String(courier.name),
      vehicle: String(courier.vehicle_number ?? ''),
      vehicleModel: String(courier.vehicle_model ?? ''),
      vehicleType: isCourierVehicleType(courier.vehicle_type) ? courier.vehicle_type : null,
      status: String(courier.status),
      latitude: courier.latitude == null ? null : Number(courier.latitude),
      longitude: courier.longitude == null ? null : Number(courier.longitude),
    },
    offer: runs.length ? null : await offerForCourier(courierId),
    current: runs[0] ?? null,
    remaining: runs.slice(1),
    earnings: await courierEarnings(courierId),
  }
}

export async function setCourierVehicleType(courierId: number, userId: number, vehicleType: CourierVehicleType): Promise<boolean> {
  const updated = await db.updateTable('couriers').set({ vehicle_type: vehicleType })
    .where('id', '=', courierId).where('user_id', '=', userId).returning('id').executeTakeFirst()
  return Boolean(updated)
}

/**
 * What a courier rides or drives, in their own words.
 *
 * Shown to the buyer who is looking out of a window for them, so it is the
 * thing a stranger would recognise: "Toyota bZ", "blue cargo bike". Free text,
 * cut to a line, with anything that is not a letter, digit or ordinary
 * punctuation dropped.
 */
export function cleanVehicleModel(value: unknown): string {
  return typeof value === 'string'
    ? value.replace(/[^\p{L}\p{N} .,'()/&+-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60)
    : ''
}

export async function setCourierVehicleModel(courierId: number, userId: number, vehicleModel: unknown): Promise<string | null> {
  const model = cleanVehicleModel(vehicleModel)
  const updated = await db.updateTable('couriers').set({ vehicle_model: model } as never)
    .where('id', '=', courierId).where('user_id', '=', userId).returning('id').executeTakeFirst()
  return updated ? model : null
}

async function courierEarnings(courierId: number): Promise<CourierConsole['earnings']> {
  // Show the completed count and earned amounts from the same delivery state.
  return await db.transaction(async () => {
    const currencies = await db.unsafe(`
      SELECT DISTINCT markets.currency
      FROM courier_markets
      JOIN markets ON markets.id = courier_markets.market_id
      WHERE courier_markets.courier_id = ?
    `, [courierId]).execute() as Array<{ currency: string }>
    const ledger = await db.unsafe(`
      WITH settled AS (
        SELECT lower(ledger.currency) AS currency, ledger.kind, ledger.amount_cents, ${ledgerSettlement} AS settlement
        FROM ledger_entries AS ledger
        WHERE ledger.party_type = 'courier' AND ledger.party_id = ?
          AND ledger.kind IN ('delivery_fee', 'tip')
      )
      SELECT currency,
        SUM(CASE WHEN kind = 'delivery_fee' AND settlement = 'available' THEN amount_cents ELSE 0 END) AS feeCents,
        SUM(CASE WHEN kind = 'tip' AND settlement = 'available' THEN amount_cents ELSE 0 END) AS tipCents
      FROM settled
      GROUP BY currency
    `, [courierId]).execute() as Array<{ currency: string, feeCents: number, tipCents: number }>

    const [completed] = await db.unsafe(`
      SELECT COUNT(DISTINCT dropoff.order_id) AS deliveries
      FROM delivery_stops AS dropoff
      JOIN delivery_routes AS route ON route.id = dropoff.delivery_route_id
      JOIN orders ON orders.id = dropoff.order_id
      WHERE route.courier_id = ? AND ${completedDropoff}
    `, [courierId]).execute() as Array<{ deliveries: number }>

    const amounts = new Map(currencies.map(({ currency }) => [currency.toLowerCase(), { currency: currency.toLowerCase(), feeCents: 0, tipCents: 0 }]))
    for (const row of ledger)
      amounts.set(row.currency, row)

    return {
      deliveries: completed?.deliveries ?? 0,
      amounts: [...amounts.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    }
  })
}

export async function openCourierStops(courierId: number): Promise<Array<Record<string, unknown>>> {
  /*
   * `planned` counts, not just `active`.
   *
   * Dispatch creates a route as planned; it becomes active when the courier
   * actually sets off. Looking only for active routes meant a courier who had
   * just been given a job saw "nothing assigned" - the one screen where that is
   * exactly wrong, since the job is the reason they are looking.
   */
  const route = await db.selectFrom('delivery_routes')
    .where('courier_id', '=', courierId)
    .where('status', 'in', ['planned', 'active'])
    .orderBy('id', 'desc')
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  const stops = route
    ? await db.selectFrom('delivery_stops')
        .where('delivery_route_id', '=', Number(route.id))
        .orderBy('sequence', 'asc')
        .selectAll()
        .execute() as Array<Record<string, unknown>>
    : []

  return stops.filter(stop => !['completed', 'failed', 'skipped'].includes(String(stop.status)))
}

/**
 * Go on or off shift.
 *
 * A courier already carrying something cannot go offline: the order in their
 * bag does not stop existing because they pressed a button, and letting it
 * happen leaves a customer watching a courier who is no longer coming.
 */
export async function setShift(courierId: number, online: boolean): Promise<{ ok: boolean, status?: string, reason?: string }> {
  return await db.transaction(async () => {
    const courier = await db.selectFrom('couriers')
      .where('id', '=', courierId)
      .select(['id', 'status'])
      .executeTakeFirst() as { id: number, status: string } | undefined

    if (!courier)
      return { ok: false, reason: 'No such courier.' }

    if (courier.status === 'on_delivery') {
      return online
        ? { ok: true, status: courier.status }
        : { ok: false, reason: 'Finish the delivery you are carrying first.' }
    }

    const status = online ? 'active' : 'offline'

    await db.updateTable('couriers')
      .set({ status } as never)
      .where('id', '=', courierId)
      .execute()

    const releasedOrderId = online ? undefined : await withdrawCourierOffer(courierId)
    await offerReadyDeliveries(releasedOrderId)

    return { ok: true, status }
  }, sqliteWriteOptions())
}

/** Every courier, for the demo's courier picker. */
export async function allCouriers(): Promise<Array<{ id: number, name: string, status: string }>> {
  const rows = await db.selectFrom('couriers')
    .orderBy('name', 'asc')
    .select(['id', 'name', 'status'])
    .execute() as Array<{ id: number, name: string, status: string }>

  return rows.map(row => ({ id: Number(row.id), name: String(row.name), status: String(row.status) }))
}
