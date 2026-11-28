import type { DeliveryAddress } from './address-registry'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { t } from '../Locale/translate'
import { customerForBuyer, customerIdsForBuyer } from '../Visitor/identity'
import { readConfirmedAddress } from './address-confirmation'
import { validAddressPoint } from './address-registry'

export interface AddressRow {
  id: number
  label: string
  line: string
  city: string
  postalCode: string
  latitude: number | null
  longitude: number | null
  verifiedMarket: string | null
  notes: string
  isDefault: boolean
}

export async function addressesFor(visitorToken: unknown, userId?: number | null): Promise<AddressRow[]> {
  const customerIds = await customerIdsForBuyer(visitorToken, userId)

  if (customerIds.length === 0)
    return []

  const rows = await db.selectFrom('addresses')
    .where('customer_id', 'in', customerIds)
    .orderBy('is_default', 'desc')
    .orderBy('id', 'desc')
    .selectAll()
    .execute()

  // A buyer can import more than one guest profile, each with a past default.
  return rows.map((row, index) => ({ ...shape(row), isDefault: index === 0 }))
}

export interface SaveAddressInput {
  visitorToken: unknown
  userId?: number | null
  label: string
  line: string
  city?: string
  postalCode?: string
  confirmationToken?: unknown
  notes?: string
}

export async function saveAddress(input: SaveAddressInput): Promise<{ ok: boolean, address?: AddressRow, reason?: string }> {
  const confirmed = readConfirmedAddress(input.confirmationToken, input)
  if (input.confirmationToken && !confirmed)
    return { ok: false, reason: t('checkout.address_unconfirmed') }

  const line = confirmed?.line ?? String(input.line ?? '').trim()

  if (!confirmed && line.length < 5)
    return { ok: false, reason: 'That is not enough of an address to find.' }

  return await db.transaction(async () => {
    const customerId = await customerForBuyer(input.visitorToken, input.userId)

    if (customerId === null)
      return { ok: false, reason: 'Could not identify this buyer.' }

    const customerIds = input.userId ? await customerIdsForBuyer(input.visitorToken, input.userId) : [customerId]
    const existing = await db.selectFrom('addresses')
      .where('customer_id', 'in', customerIds)
      .orderBy('is_default', 'desc')
      .orderBy('id', 'desc')
      .select(['id', 'is_default'])
      .executeTakeFirst()

    if (existing && Number(existing.is_default) !== 1) {
      await db.updateTable('addresses')
        .set({ is_default: 1 })
        .where('id', '=', Number(existing.id))
        .execute()
    }

    const created = await db.insertInto('addresses').values({
      uuid: crypto.randomUUID(),
      customer_id: customerId,
      label: String(input.label ?? 'Home').trim().slice(0, 40) || 'Home',
      line: line.slice(0, 255),
      city: confirmed?.city ?? String(input.city ?? '').slice(0, 120),
      postal_code: confirmed?.postalCode ?? String(input.postalCode ?? '').slice(0, 20),
      latitude: confirmed?.latitude ?? null,
      longitude: confirmed?.longitude ?? null,
      verified_market: confirmed?.market ?? null,
      notes: String(input.notes ?? '').slice(0, 300),
      is_default: existing ? 0 : 1,
    } as never).returningAll().executeTakeFirst()

    if (!created)
      throw new Error('The saved address could not be loaded.')

    return { ok: true, address: shape(created) }
  }, sqliteWriteOptions())
}

export async function confirmedSavedAddress(
  id: number, market: string, visitorToken: unknown, userId?: number | null,
): Promise<DeliveryAddress | null> {
  const customerIds = await customerIdsForBuyer(visitorToken, userId)
  if (customerIds.length === 0)
    return null
  const row = await db.selectFrom('addresses').where('id', '=', id)
    .where('customer_id', 'in', customerIds).where('verified_market', '=', market)
    .selectAll().executeTakeFirst()
  if (!row)
    return null
  const address = shape(row)
  if (address.latitude === null || address.longitude === null)
    return null
  return { ...address, latitude: address.latitude, longitude: address.longitude }
}

export async function removeAddress(id: number, visitorToken: unknown, userId?: number | null): Promise<boolean> {
  return await db.transaction(async () => {
    const customerIds = await customerIdsForBuyer(visitorToken, userId)

    if (customerIds.length === 0)
      return false

    const deleted = await db.deleteFrom('addresses')
      .where('id', '=', id)
      .where('customer_id', 'in', customerIds)
      .returning(['is_default'])
      .executeTakeFirst()

    if (!deleted)
      return false

    if (Number(deleted.is_default) === 1) {
      const next = await db.selectFrom('addresses')
        .where('customer_id', 'in', customerIds)
        .orderBy('is_default', 'desc')
        .orderBy('id', 'desc')
        .select(['id', 'is_default'])
        .executeTakeFirst()

      if (next && Number(next.is_default) !== 1) {
        await db.updateTable('addresses')
          .set({ is_default: 1 })
          .where('id', '=', Number(next.id))
          .execute()
      }
    }

    return true
  }, sqliteWriteOptions())
}

function shape(row: Record<string, unknown>): AddressRow {
  const position = { latitude: row.latitude, longitude: row.longitude }
  const verifiedMarket = typeof row.verified_market === 'string' && validAddressPoint(position)
    ? row.verified_market || null
    : null
  return {
    id: Number(row.id),
    label: String(row.label ?? 'Home'),
    line: String(row.line ?? ''),
    city: String(row.city ?? ''),
    postalCode: String(row.postal_code ?? ''),
    latitude: verifiedMarket ? Number(row.latitude) : null,
    longitude: verifiedMarket ? Number(row.longitude) : null,
    verifiedMarket,
    notes: String(row.notes ?? ''),
    isDefault: Number(row.is_default) === 1,
  }
}
