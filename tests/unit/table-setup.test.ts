import { describe, expect, test } from 'bun:test'
import { addManagedTable, bulkAddManagedTables, changeManagedTable, managedTables, saveManagedTableLayout } from '../../app/Actions/Dine/manage-tables'
import { factory, refreshDatabase } from '../support/database'

const database = refreshDatabase()

describe('restaurant table setup and floor plan studio', () => {
  test('supports zones, shapes, notes, room presets, custom batch setup, and layout persistence', async () => {
    const slug = 'bistro-floor-test'
    const [marketId] = database.seed('markets', [factory.market()])
    database.seed('businesses', [factory.business({
      name: 'Atelier Floor Test', slug, market_id: marketId, is_partner: 1, offers_dine_in: 1,
    })])

    const added = await addManagedTable(slug, {
      label: 'Window 1',
      seats: 4,
      zone: 'Main Dining',
      shape: 'round',
      posX: 24,
      posY: 30,
      notes: 'Corner window',
    })
    expect('data' in added).toBe(true)

    const preset = await bulkAddManagedTables(slug, { preset: 'patio' })
    expect('data' in preset && preset.data.created).toBe(4)

    const custom = await bulkAddManagedTables(slug, {
      prefix: 'Booth',
      startNumber: 1,
      count: 3,
      seats: 6,
      zone: 'Private Room',
      shape: 'booth',
    })
    expect('data' in custom && custom.data.created).toBe(3)

    const loaded = await managedTables(slug)
    expect(loaded).not.toBeNull()
    expect(loaded!.summary.total).toBe(8)
    expect(loaded!.summary.active).toBe(8)
    expect(loaded!.summary.totalSeats).toBe(4 + 2 + 4 + 4 + 6 + 18)
    expect(loaded!.summary.zones).toEqual(expect.arrayContaining(['Main Dining', 'Patio', 'Private Room']))

    const windowTable = loaded!.tables.find(t => t.label === 'Window 1')!
    expect(windowTable.shape).toBe('round')
    expect(windowTable.posX).toBe(24)
    expect(windowTable.posY).toBe(30)
    expect(windowTable.notes).toBe('Corner window')
    expect(windowTable.qrPath).toMatch(/^\/t\//)

    const moved = await saveManagedTableLayout(slug, {
      positions: [{ id: windowTable.id, posX: 68, posY: 44 }],
    })
    expect('data' in moved && moved.data.updated).toBe(1)

    const afterMove = await managedTables(slug)
    const movedTable = afterMove!.tables.find(t => t.id === windowTable.id)!
    expect(movedTable.posX).toBe(68)
    expect(movedTable.posY).toBe(44)

    const updated = await changeManagedTable(slug, movedTable.id, {
      action: 'save',
      revision: movedTable.revision,
      label: 'Window 1A',
      seats: 6,
      zone: 'Patio',
      shape: 'rectangle',
      posX: 70,
      posY: 46,
      notes: 'Shaded patio corner',
    })
    expect('data' in updated).toBe(true)

    const finalState = await managedTables(slug)
    const finalTable = finalState!.tables.find(t => t.id === windowTable.id)!
    expect(finalTable.label).toBe('Window 1A')
    expect(finalTable.seats).toBe(6)
    expect(finalTable.zone).toBe('Patio')
    expect(finalTable.shape).toBe('rectangle')
    expect(finalTable.notes).toBe('Shaded patio corner')
  })
})
