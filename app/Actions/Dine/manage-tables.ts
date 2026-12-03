import { createHash } from 'node:crypto'
import type { DatabaseSchema } from '@stacksjs/database'
import { db, sqliteWriteOptions } from '@stacksjs/database'

export const TABLE_SHAPES = ['round', 'square', 'rectangle', 'booth', 'bar'] as const
export type TableShape = typeof TABLE_SHAPES[number]

const tableFields = ['id', 'label', 'seats', 'is_active', 'qr_token', 'zone', 'shape', 'pos_x', 'pos_y', 'notes'] as const
const openTabStates = ['open', 'awaiting_payment'] as const
const tablesPerRow = 4
const maxQuickSetupTables = 24

interface ManagedTableRow {
  id: number
  label: string
  seats: number
  is_active: number | boolean
  qr_token: string
  zone?: string | null
  shape?: string | null
  pos_x?: number | null
  pos_y?: number | null
  notes?: string | null
}

function restaurant(slug: string) {
  return db.selectFrom('businesses').select(['id', 'name', 'market_id'])
    .where('slug', '=', slug).where('deleted_at', 'is', null)
    .where('is_partner', '=', 1).where('offers_dine_in', '=', 1).executeTakeFirst()
}

function restaurantTables(businessId: number) {
  return db.selectFrom('tables').select([...tableFields] as never).where('business_id', '=', businessId)
}

function tableRevision(table: ManagedTableRow) {
  return createHash('sha256').update(JSON.stringify(tableFields.map(field => table[field] ?? null))).digest('hex')
}

function openTabs(businessId: number) {
  return db.selectFrom('tabs').select(['table_id', 'total_cents']).where('business_id', '=', businessId)
    .where('status', 'in', [...openTabStates])
}

function clampCoord(value: unknown, min: number, max: number): number | null {
  if (value === undefined || value === null || value === '')
    return null
  const num = Number(value)
  if (!Number.isFinite(num))
    return null
  return Math.max(min, Math.min(max, Math.round(num)))
}

function cleanZone(value: unknown): string {
  if (typeof value !== 'string')
    return 'Main Dining'
  const trimmed = value.trim().replace(/\s+/g, ' ')
  return trimmed && trimmed.length <= 40 ? trimmed : 'Main Dining'
}

function cleanShape(value: unknown): TableShape {
  return typeof value === 'string' && (TABLE_SHAPES as readonly string[]).includes(value)
    ? value as TableShape
    : 'square'
}

function cleanNotes(value: unknown): string | null {
  if (typeof value !== 'string')
    return null
  const trimmed = value.trim().replace(/\s+/g, ' ')
  return trimmed ? trimmed.slice(0, 160) : null
}

function autoPosition(index: number, roomRows = 3): { posX: number, posY: number } {
  const col = index % tablesPerRow
  const row = Math.floor(index / tablesPerRow)
  // Spread larger rooms across the canvas on the editor's two-percent grid.
  const posY = roomRows > 3
    ? 12 + Math.round((row * 38) / (roomRows - 1)) * 2
    : Math.min(84, 20 + row * 24)
  return {
    posX: Math.min(86, 16 + col * 22),
    posY,
  }
}

export async function managedTables(slug: string) {
  const business = await restaurant(slug)
  if (!business)
    return null

  const tables = await restaurantTables(business.id).orderBy('label').orderBy('id').execute() as unknown as ManagedTableRow[]
  const activeTabs = await openTabs(business.id).execute() as Array<{ table_id: number, total_cents?: number | null }>
  const occupiedCents = new Map<number, number>()
  for (const row of activeTabs) {
    const prev = occupiedCents.get(row.table_id) ?? 0
    occupiedCents.set(row.table_id, prev + Number(row.total_cents ?? 0))
  }

  const zoneSizes = new Map<string, number>()
  let largestZone = 0
  const mapped = tables.map((table, index) => {
    const zone = cleanZone(table.zone)
    const zoneSize = (zoneSizes.get(zone) ?? 0) + 1
    zoneSizes.set(zone, zoneSize)
    largestZone = Math.max(largestZone, zoneSize)
    const fallback = autoPosition(index)
    const posX = clampCoord(table.pos_x, 6, 94) ?? fallback.posX
    const posY = clampCoord(table.pos_y, 10, 90) ?? fallback.posY
    const hasOpenBill = occupiedCents.has(table.id)
    return {
      id: table.id,
      label: table.label,
      seats: table.seats,
      active: Boolean(table.is_active),
      zone,
      shape: cleanShape(table.shape),
      posX,
      posY,
      notes: table.notes ?? '',
      qrPath: `/t/${encodeURIComponent(table.qr_token)}`,
      hasOpenBill,
      openBillCents: hasOpenBill ? (occupiedCents.get(table.id) ?? 0) : 0,
      revision: tableRevision(table),
    }
  })

  const activeCount = mapped.filter(table => table.active).length
  const totalSeats = mapped.filter(table => table.active).reduce((sum, table) => sum + Number(table.seats || 0), 0)
  const openBills = mapped.filter(table => table.hasOpenBill).length

  const marketId = (business as { market_id?: number | null }).market_id
  const market = marketId
    ? await db.selectFrom('markets').select(['currency']).where('id', '=', marketId).executeTakeFirst() as { currency?: string | null } | undefined
    : undefined
  const currency = String(market?.currency || 'usd').toLowerCase()

  return {
    businessName: business.name,
    currency,
    summary: {
      total: mapped.length,
      active: activeCount,
      totalSeats,
      openBills,
      zones: [...zoneSizes.keys()],
      floorRows: Math.ceil(Math.min(largestZone, maxQuickSetupTables) / tablesPerRow),
    },
    tables: mapped,
  }
}

interface TableInput {
  label?: unknown
  seats?: unknown
  zone?: unknown
  shape?: unknown
  posX?: unknown
  posY?: unknown
  notes?: unknown
}

function tableDetails(input: TableInput) {
  const label = typeof input.label === 'string' ? input.label.trim().replace(/\s+/g, ' ') : ''
  const seats = input.seats
  if (!label || label.length > 40 || typeof seats !== 'number' || !Number.isSafeInteger(seats) || seats < 1 || seats > 40)
    return null

  const zone = input.zone === undefined ? undefined : cleanZone(input.zone)
  const shape = input.shape === undefined ? undefined : cleanShape(input.shape)
  const posX = input.posX === undefined ? undefined : clampCoord(input.posX, 6, 94)
  const posY = input.posY === undefined ? undefined : clampCoord(input.posY, 10, 90)
  const notes = input.notes === undefined ? undefined : cleanNotes(input.notes)

  return {
    label,
    seats,
    ...(zone !== undefined ? { zone } : {}),
    ...(shape !== undefined ? { shape } : {}),
    ...(posX !== undefined ? { pos_x: posX } : {}),
    ...(posY !== undefined ? { pos_y: posY } : {}),
    ...(notes !== undefined ? { notes } : {}),
  }
}

async function labelInUse(businessId: number, label: string, tableId?: number) {
  const rows = await db.selectFrom('tables').select(['id', 'label']).where('business_id', '=', businessId).execute()
  const name = label.toLowerCase()
  return rows.some(table => table.id !== tableId && table.label.trim().replace(/\s+/g, ' ').toLowerCase() === name)
}

function newCode() {
  return crypto.randomUUID().replaceAll('-', '')
}

export async function addManagedTable(slug: string, input: TableInput) {
  const details = tableDetails(input)
  if (!details)
    return { reason: 'invalid' } as const

  return await db.transaction(async () => {
    const business = await restaurant(slug)
    if (!business)
      return { reason: 'missing' } as const
    if (await labelInUse(business.id, details.label))
      return { reason: 'label_taken' } as const

    const existingCount = (await db.selectFrom('tables').select('id').where('business_id', '=', business.id).execute()).length
    const fallback = autoPosition(existingCount)
    const table = await db.insertInto('tables').values({
      label: details.label,
      seats: details.seats,
      zone: details.zone ?? 'Main Dining',
      shape: details.shape ?? 'square',
      pos_x: details.pos_x ?? fallback.posX,
      pos_y: details.pos_y ?? fallback.posY,
      notes: details.notes ?? null,
      uuid: crypto.randomUUID(),
      business_id: business.id,
      qr_token: newCode(),
      is_active: 1,
    } as DatabaseSchema['tables']).returning('id').executeTakeFirstOrThrow()
    return { data: { id: Number(table.id) } } as const
  }, sqliteWriteOptions())
}

interface PresetTableSpec {
  label: string
  seats: number
  zone: string
  shape: TableShape
  posX: number
  posY: number
}

const ROOM_PRESETS: Record<string, PresetTableSpec[]> = {
  bistro: [
    { label: 'Table 1', seats: 2, zone: 'Main Dining', shape: 'round', posX: 18, posY: 24 },
    { label: 'Table 2', seats: 2, zone: 'Main Dining', shape: 'round', posX: 40, posY: 24 },
    { label: 'Table 3', seats: 4, zone: 'Main Dining', shape: 'square', posX: 64, posY: 24 },
    { label: 'Table 4', seats: 4, zone: 'Main Dining', shape: 'square', posX: 84, posY: 24 },
    { label: 'Table 5', seats: 4, zone: 'Main Dining', shape: 'booth', posX: 22, posY: 58 },
    { label: 'Table 6', seats: 6, zone: 'Main Dining', shape: 'rectangle', posX: 50, posY: 58 },
    { label: 'Patio 1', seats: 4, zone: 'Patio', shape: 'round', posX: 78, posY: 56 },
    { label: 'Patio 2', seats: 4, zone: 'Patio', shape: 'round', posX: 78, posY: 80 },
  ],
  patio: [
    { label: 'Patio 1', seats: 2, zone: 'Patio', shape: 'round', posX: 22, posY: 32 },
    { label: 'Patio 2', seats: 4, zone: 'Patio', shape: 'round', posX: 48, posY: 32 },
    { label: 'Patio 3', seats: 4, zone: 'Patio', shape: 'round', posX: 74, posY: 32 },
    { label: 'Patio 4', seats: 6, zone: 'Patio', shape: 'rectangle', posX: 48, posY: 68 },
  ],
  bar: [
    { label: 'Bar 1', seats: 1, zone: 'Bar', shape: 'bar', posX: 15, posY: 45 },
    { label: 'Bar 2', seats: 1, zone: 'Bar', shape: 'bar', posX: 29, posY: 45 },
    { label: 'Bar 3', seats: 1, zone: 'Bar', shape: 'bar', posX: 43, posY: 45 },
    { label: 'Bar 4', seats: 1, zone: 'Bar', shape: 'bar', posX: 57, posY: 45 },
    { label: 'Bar 5', seats: 1, zone: 'Bar', shape: 'bar', posX: 71, posY: 45 },
    { label: 'Bar 6', seats: 1, zone: 'Bar', shape: 'bar', posX: 85, posY: 45 },
  ],
}

export async function bulkAddManagedTables(slug: string, input: {
  preset?: unknown
  prefix?: unknown
  startNumber?: unknown
  count?: unknown
  seats?: unknown
  zone?: unknown
  shape?: unknown
}) {
  let specs: PresetTableSpec[] = []

  if (typeof input.preset === 'string' && ROOM_PRESETS[input.preset]) {
    specs = ROOM_PRESETS[input.preset]!
  }
  else {
    const prefix = typeof input.prefix === 'string' ? input.prefix.trim().replace(/\s+/g, ' ') : 'Table'
    const start = Number(input.startNumber ?? 1)
    const count = Number(input.count ?? 0)
    const seats = Number(input.seats ?? 4)
    if (!Number.isSafeInteger(start) || start < 1 || start > 900
      || !Number.isSafeInteger(count) || count < 1 || count > maxQuickSetupTables
      || !Number.isSafeInteger(seats) || seats < 1 || seats > 40
      || prefix.length > 30) {
      return { reason: 'invalid' } as const
    }
    const zone = cleanZone(input.zone)
    const shape = cleanShape(input.shape)
    const rows = Math.ceil(count / tablesPerRow)
    for (let i = 0; i < count; i++) {
      const label = prefix ? `${prefix} ${start + i}` : String(start + i)
      const pos = autoPosition(i, rows)
      specs.push({ label, seats, zone, shape, posX: pos.posX, posY: pos.posY })
    }
  }

  return await db.transaction(async () => {
    const business = await restaurant(slug)
    if (!business)
      return { reason: 'missing' } as const

    const existing = await db.selectFrom('tables').select(['label']).where('business_id', '=', business.id).execute()
    const taken = new Set(existing.map(row => row.label.trim().replace(/\s+/g, ' ').toLowerCase()))
    const ids: number[] = []

    for (const spec of specs) {
      let candidate = spec.label
      let suffix = 2
      while (taken.has(candidate.toLowerCase()) && suffix < 100) {
        candidate = `${spec.label} (${suffix++})`
      }
      if (taken.has(candidate.toLowerCase()))
        continue
      taken.add(candidate.toLowerCase())

      const row = await db.insertInto('tables').values({
        label: candidate.slice(0, 40),
        seats: spec.seats,
        zone: spec.zone,
        shape: spec.shape,
        pos_x: spec.posX,
        pos_y: spec.posY,
        uuid: crypto.randomUUID(),
        business_id: business.id,
        qr_token: newCode(),
        is_active: 1,
      } as DatabaseSchema['tables']).returning('id').executeTakeFirstOrThrow()
      ids.push(Number(row.id))
    }

    return { data: { created: ids.length, ids } } as const
  }, sqliteWriteOptions())
}

export async function saveManagedTableLayout(slug: string, input: {
  positions?: unknown
}) {
  if (!Array.isArray(input.positions) || input.positions.length === 0 || input.positions.length > 200)
    return { reason: 'invalid' } as const

  const entries: Array<{ id: number, posX: number, posY: number }> = []
  for (const raw of input.positions) {
    if (!raw || typeof raw !== 'object')
      return { reason: 'invalid' } as const
    const item = raw as { id?: unknown, posX?: unknown, posY?: unknown }
    const id = Number(item.id)
    const posX = clampCoord(item.posX, 6, 94)
    const posY = clampCoord(item.posY, 10, 90)
    if (!Number.isSafeInteger(id) || id < 1 || posX === null || posY === null)
      return { reason: 'invalid' } as const
    entries.push({ id, posX, posY })
  }

  return await db.transaction(async () => {
    const business = await restaurant(slug)
    if (!business)
      return { reason: 'missing' } as const

    const now = new Date().toISOString()
    let updated = 0
    for (const entry of entries) {
      await db.updateTable('tables')
        .set({ pos_x: entry.posX, pos_y: entry.posY, updated_at: now } as Partial<DatabaseSchema['tables']>)
        .where('id', '=', entry.id)
        .where('business_id', '=', business.id)
        .execute()
      updated++
    }
    return { data: { updated } } as const
  }, sqliteWriteOptions())
}

export async function changeManagedTable(slug: string, id: number, input: TableInput & { action?: unknown, revision?: unknown }) {
  const { action, revision } = input
  if (!Number.isSafeInteger(id) || id < 1 || typeof revision !== 'string'
    || (action !== 'save' && action !== 'retire' && action !== 'restore' && action !== 'rotate'))
    return { reason: 'invalid' } as const

  const details = action === 'save' ? tableDetails(input) : null
  if (action === 'save' && !details)
    return { reason: 'invalid' } as const

  return await db.transaction(async () => {
    const business = await restaurant(slug)
    const table = business ? await restaurantTables(business.id).where('id', '=', id).executeTakeFirst() as unknown as ManagedTableRow | undefined : undefined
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
    await db.updateTable('tables').set({ ...change, updated_at: new Date().toISOString() } as Partial<DatabaseSchema['tables']>)
      .where('id', '=', id).execute()
    return { data: { id } } as const
  }, sqliteWriteOptions())
}
