import { createHash } from 'node:crypto'
import type { DatabaseSchema } from '@stacksjs/database'
import { db, sqliteWriteOptions } from '@stacksjs/database'

const tableFields = ['id', 'label', 'seats', 'is_active', 'qr_token'] as const
const openTabStates = ['open', 'awaiting_payment'] as const

function restaurant(slug: string) {
  return db.selectFrom('businesses').select(['id', 'name'])
    .where('slug', '=', slug).where('deleted_at', 'is', null)
    .where('is_partner', '=', 1).where('offers_dine_in', '=', 1).executeTakeFirst()
}

function restaurantTables(businessId: number) {
  return db.selectFrom('tables').select([...tableFields]).where('business_id', '=', businessId)
}

type ManagedTableRow = Pick<DatabaseSchema['tables'], typeof tableFields[number]>

function tableRevision(table: ManagedTableRow) {
  return createHash('sha256').update(JSON.stringify(tableFields.map(field => table[field]))).digest('hex')
}

function openTabs(businessId: number) {
  return db.selectFrom('tabs').select('table_id').where('business_id', '=', businessId)
    .where('status', 'in', [...openTabStates])
}

export async function managedTables(slug: string) {
  const business = await restaurant(slug)
  if (!business)
    return null

  const tables = await restaurantTables(business.id).orderBy('label').orderBy('id').execute()
  const occupied = new Set((await openTabs(business.id).execute()).map(row => row.table_id))
  return {
    businessName: business.name,
    tables: tables.map(table => ({
      id: table.id, label: table.label, seats: table.seats, active: Boolean(table.is_active),
      hasOpenBill: occupied.has(table.id), revision: tableRevision(table),
    })),
  }
}

function tableDetails(input: { label?: unknown, seats?: unknown }) {
  const label = typeof input.label === 'string' ? input.label.trim().replace(/\s+/g, ' ') : ''
  const seats = input.seats
  return label && label.length <= 40 && typeof seats === 'number' && Number.isSafeInteger(seats) && seats >= 1 && seats <= 40
    ? { label, seats }
    : null
}

async function labelInUse(businessId: number, label: string, tableId?: number) {
  const rows = await db.selectFrom('tables').select(['id', 'label']).where('business_id', '=', businessId).execute()
  const name = label.toLowerCase()
  return rows.some(table => table.id !== tableId && table.label.trim().replace(/\s+/g, ' ').toLowerCase() === name)
}

function newCode() {
  return crypto.randomUUID().replaceAll('-', '')
}

export async function addManagedTable(slug: string, input: { label?: unknown, seats?: unknown }) {
  const details = tableDetails(input)
  if (!details)
    return { reason: 'invalid' } as const

  return await db.transaction(async () => {
    const business = await restaurant(slug)
    if (!business)
      return { reason: 'missing' } as const
    if (await labelInUse(business.id, details.label))
      return { reason: 'label_taken' } as const

    const table = await db.insertInto('tables').values({
      ...details, uuid: crypto.randomUUID(), business_id: business.id, qr_token: newCode(), is_active: 1,
    }).returning('id').executeTakeFirstOrThrow()
    return { data: { id: Number(table.id) } } as const
  }, sqliteWriteOptions())
}

export async function changeManagedTable(slug: string, id: number, input: { action?: unknown, revision?: unknown, label?: unknown, seats?: unknown }) {
  const { action, revision } = input
  if (!Number.isSafeInteger(id) || id < 1 || typeof revision !== 'string'
    || (action !== 'save' && action !== 'retire' && action !== 'restore' && action !== 'rotate'))
    return { reason: 'invalid' } as const

  const details = action === 'save' ? tableDetails(input) : null
  if (action === 'save' && !details)
    return { reason: 'invalid' } as const

  return await db.transaction(async () => {
    const business = await restaurant(slug)
    const table = business ? await restaurantTables(business.id).where('id', '=', id).executeTakeFirst() : null
    if (!business || !table)
      return { reason: 'missing' } as const
    if (revision !== tableRevision(table))
      return { reason: 'conflict' } as const
    if (details && await labelInUse(business.id, details.label, id))
      return { reason: 'label_taken' } as const
    if ((action === 'retire' || action === 'rotate') && await openTabs(business.id).where('table_id', '=', id).executeTakeFirst())
      return { reason: 'open_bill' } as const
    if (action === 'rotate' && !table.is_active)
      return { reason: 'inactive' } as const

    const change = details ?? (action === 'rotate' ? { qr_token: newCode() } : { is_active: action === 'restore' ? 1 : 0 })
    await db.updateTable('tables').set({ ...change, updated_at: new Date().toISOString() })
      .where('id', '=', id).execute()
    return { data: { id } } as const
  }, sqliteWriteOptions())
}
