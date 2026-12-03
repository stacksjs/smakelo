import { apiGet, loadAuthToken, money, send } from './session'

export interface ManagedTableItem {
  id: number
  label: string
  seats: number
  active: boolean
  zone: string
  shape: 'round' | 'square' | 'rectangle' | 'booth' | 'bar'
  posX: number
  posY: number
  notes: string
  qrPath: string
  hasOpenBill: boolean
  openBillCents: number
  revision: string
}

export interface ManagedTableSetup {
  businessName: string
  currency: string
  summary: {
    total: number
    active: number
    totalSeats: number
    openBills: number
    zones: string[]
    floorRows: number
  }
  tables: ManagedTableItem[]
}

export interface TableManagerMessages {
  retire: string
  restore: string
  rotate: string
  retire_details: string
  restore_details: string
  rotate_details: string
  invalid: string
  missing: string
  label_taken: string
  conflict: string
  open_bill: string
  inactive: string
  error: string
  saved: string
  layout_saved: string
}

export const TABLE_ZONE_SUGGESTIONS = ['Main Dining', 'Patio', 'Bar', 'Private Room', 'Counter'] as const
export const TABLE_SEAT_PRESETS = [2, 4, 6, 8] as const

export function snapCoord(value: number, min: number, max: number): number {
  const snapped = Math.round(value / 2) * 2
  return Math.max(min, Math.min(max, snapped))
}

export function createTableManager(options: {
  getSlug: () => string
  messages: TableManagerMessages
  onAfterMutate?: () => Promise<void> | void
  signals: {
    tableSetup: any
    tableDraft: any
    tableConfirmation: any
    tableBulkOpen: any
    tableBulkDraft: any
    tableError: any
    tableSaved: any
    tableSavedMessage: any
    tableWorking: any
    tableViewMode: any
    tableZoneFilter: any
    tableDirtyLayout: any
    copiedTableId: any
  }
}) {
  const { getSlug, messages, onAfterMutate, signals } = options
  let dragging: {
    id: number
    pointerId: number
    startX: number
    startY: number
    posX: number
    posY: number
    width: number
    height: number
    moved: boolean
  } | null = null
  let draggedTableId: number | null = null

  function tablesPath(): string {
    return `/api/manage/${encodeURIComponent(getSlug())}/tables`
  }

  async function loadTableSetup(): Promise<void> {
    const slug = getSlug()
    if (!slug || !await loadAuthToken())
      return

    const response = await apiGet(tablesPath())
    if (response.ok) {
      signals.tableSetup.set((await response.json()).data as ManagedTableSetup)
      signals.tableDirtyLayout.set(false)
    }
  }

  function beginTableDraft(table: ManagedTableItem | null): void {
    signals.tableSaved.set(false)
    signals.tableError.set('')
    signals.tableBulkOpen.set(false)
    signals.tableConfirmation.set(null)
    if (table) {
      signals.tableDraft.set({ ...table })
    }
    else {
      const currentZone = signals.tableZoneFilter()
      signals.tableDraft.set({
        label: '',
        seats: 4,
        zone: currentZone && currentZone !== 'all' ? currentZone : 'Main Dining',
        shape: 'square',
        posX: 50,
        posY: 50,
        notes: '',
      })
    }
  }

  function changeTableDraft(field: string, value: unknown): void {
    const current = signals.tableDraft()
    if (current)
      signals.tableDraft.set({ ...current, [field]: value })
  }

  function openBulkSetup(): void {
    signals.tableSaved.set(false)
    signals.tableError.set('')
    signals.tableDraft.set(null)
    signals.tableConfirmation.set(null)
    const currentZone = signals.tableZoneFilter()
    signals.tableBulkDraft.set({
      prefix: currentZone && currentZone !== 'all' ? currentZone : 'Table',
      startNumber: 1,
      count: 6,
      seats: 4,
      zone: currentZone && currentZone !== 'all' ? currentZone : 'Main Dining',
      shape: 'square',
    })
    signals.tableBulkOpen.set(true)
  }

  function changeBulkDraft(field: string, value: unknown): void {
    const current = signals.tableBulkDraft()
    if (current)
      signals.tableBulkDraft.set({ ...current, [field]: value })
  }

  function confirmTableChange(table: ManagedTableItem, action: 'rotate' | 'retire' | 'restore'): void {
    signals.tableSaved.set(false)
    signals.tableError.set('')
    signals.tableDraft.set(null)
    signals.tableBulkOpen.set(false)
    signals.tableConfirmation.set({
      table,
      action,
      label: messages[action],
      description: messages[`${action}_details`],
    })
  }

  function closeTableDialog(): void {
    if (signals.tableWorking())
      return
    signals.tableDraft.set(null)
    signals.tableConfirmation.set(null)
    signals.tableBulkOpen.set(false)
  }

  async function submitTable(path: string, body: Record<string, unknown>, savedText = messages.saved): Promise<void> {
    if (signals.tableWorking())
      return

    signals.tableWorking.set(true)
    signals.tableError.set('')
    try {
      const response = await send(path, body)
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) {
        const code = typeof payload.code === 'string' ? payload.code : ''
        const lookup = messages as unknown as Record<string, string>
        signals.tableError.set(lookup[code] ?? payload.message ?? messages.error)
        if (response.status === 409)
          await loadTableSetup().catch(() => {})
        return
      }

      signals.tableDraft.set(null)
      signals.tableConfirmation.set(null)
      signals.tableBulkOpen.set(false)
      signals.tableSavedMessage.set(savedText)
      signals.tableSaved.set(true)
      await Promise.all([loadTableSetup(), onAfterMutate?.()])
    }
    catch {
      signals.tableError.set(messages.error)
    }
    finally {
      signals.tableWorking.set(false)
    }
  }

  async function saveTable(): Promise<void> {
    const table = signals.tableDraft()
    if (!table)
      return

    await submitTable(table.id ? `${tablesPath()}/${table.id}` : tablesPath(), {
      action: 'save',
      label: table.label,
      seats: Number(table.seats),
      zone: table.zone,
      shape: table.shape,
      posX: Number(table.posX),
      posY: Number(table.posY),
      notes: table.notes ?? '',
      revision: table.revision,
    })
  }

  async function applyTableChange(): Promise<void> {
    const choice = signals.tableConfirmation()
    if (choice) {
      await submitTable(`${tablesPath()}/${choice.table.id}`, {
        action: choice.action,
        revision: choice.table.revision,
      })
    }
  }

  async function applyRoomPreset(preset: 'bistro' | 'patio' | 'bar'): Promise<void> {
    await submitTable(`${tablesPath()}/bulk`, { preset })
  }

  async function generateBulkTables(): Promise<void> {
    const draft = signals.tableBulkDraft()
    if (!draft)
      return
    await submitTable(`${tablesPath()}/bulk`, {
      prefix: draft.prefix,
      startNumber: Number(draft.startNumber),
      count: Number(draft.count),
      seats: Number(draft.seats),
      zone: draft.zone,
      shape: draft.shape,
    })
  }

  function startTableDrag(table: ManagedTableItem, event: PointerEvent): void {
    if (!event.isPrimary || event.button !== 0)
      return

    const target = event.currentTarget as HTMLElement | null
    const stage = target?.closest('.table-floor-stage') as HTMLElement | null
    if (!stage)
      return
    const { width, height } = stage.getBoundingClientRect()
    if (!width || !height)
      return

    draggedTableId = null
    target?.setPointerCapture?.(event.pointerId)
    dragging = {
      id: table.id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      posX: table.posX,
      posY: table.posY,
      width,
      height,
      moved: false,
    }
  }

  function moveTableDrag(event: PointerEvent): void {
    if (dragging?.pointerId !== event.pointerId)
      return
    const { id, width, height } = dragging
    const dx = event.clientX - dragging.startX
    const dy = event.clientY - dragging.startY
    if (!dragging.moved && Math.hypot(dx, dy) < 5)
      return

    dragging.moved = true
    const relX = dragging.posX + (dx / width) * 100
    const relY = dragging.posY + (dy / height) * 100
    const posX = snapCoord(relX, 8, 92)
    const posY = snapCoord(relY, 12, 88)

    const current = signals.tableSetup() as ManagedTableSetup | null
    if (!current)
      return
    signals.tableSetup.set({
      ...current,
      tables: current.tables.map(item => item.id === id ? { ...item, posX, posY } : item),
    })
  }

  function endTableDrag(event: PointerEvent): void {
    if (dragging?.pointerId !== event.pointerId)
      return
    draggedTableId = dragging.moved ? dragging.id : null
    dragging = null
    if (draggedTableId !== null)
      signals.tableDirtyLayout.set(true)
  }

  function activateFloorTable(table: ManagedTableItem, event: MouseEvent): void {
    // Pointer release can produce a click after a drag. Keyboard activation has no click count.
    const completedDrag = event.detail > 0 && draggedTableId === table.id
    draggedTableId = null
    if (!completedDrag)
      beginTableDraft(table)
  }

  function revealFloorTable(event: FocusEvent): void {
    const target = event.currentTarget as HTMLButtonElement
    if (target.matches(':focus-visible'))
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  function nudgeDraft(dx: number, dy: number): void {
    const current = signals.tableDraft()
    if (!current)
      return
    signals.tableDraft.set({
      ...current,
      posX: snapCoord(Number(current.posX ?? 50) + dx, 8, 92),
      posY: snapCoord(Number(current.posY ?? 50) + dy, 12, 88),
    })
  }

  async function saveFloorLayout(): Promise<void> {
    const current = signals.tableSetup() as ManagedTableSetup | null
    if (!current || !current.tables.length)
      return
    await submitTable(`${tablesPath()}/layout`, {
      positions: current.tables.map(table => ({ id: table.id, posX: table.posX, posY: table.posY })),
    }, messages.layout_saved)
  }

  async function copyTableLink(table: ManagedTableItem): Promise<void> {
    try {
      const fullUrl = new URL(table.qrPath, globalThis.location.origin).href
      await globalThis.navigator?.clipboard?.writeText(fullUrl)
      signals.copiedTableId.set(table.id)
      setTimeout(() => {
        if (signals.copiedTableId() === table.id)
          signals.copiedTableId.set(0)
      }, 2200)
    }
    catch {}
  }

  function formatOpenBill(cents: number): string {
    const currency = (signals.tableSetup() as ManagedTableSetup | null)?.currency || 'usd'
    return money(cents, currency)
  }

  return {
    loadTableSetup,
    beginTableDraft,
    changeTableDraft,
    openBulkSetup,
    changeBulkDraft,
    confirmTableChange,
    closeTableDialog,
    saveTable,
    applyTableChange,
    applyRoomPreset,
    generateBulkTables,
    startTableDrag,
    moveTableDrag,
    endTableDrag,
    activateFloorTable,
    revealFloorTable,
    nudgeDraft,
    saveFloorLayout,
    copyTableLink,
    formatOpenBill,
  }
}
