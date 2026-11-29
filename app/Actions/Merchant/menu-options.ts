import { createHash } from 'node:crypto'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'

export interface OptionDraft {
  id?: number
  name: string
  delta: number
  available: boolean
  selected: boolean
}

export interface GroupDraft {
  id?: number
  name: string
  description: string
  min: number
  max: number
  options: OptionDraft[]
}

type DraftError = 'invalid' | 'choices' | 'defaults' | 'price'

function validId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0
}

function textWithin(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.trim().length >= min && value.trim().length <= max
}

function integerWithin(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function optionDraft(value: unknown): value is OptionDraft {
  if (!value || typeof value !== 'object')
    return false

  const option = value as Partial<OptionDraft>
  return (option.id === undefined || validId(option.id)) && textWithin(option.name, 1, 120)
    && integerWithin(option.delta, -100_000, 100_000)
    && typeof option.available === 'boolean' && typeof option.selected === 'boolean'
}

function groupDraft(value: unknown): value is GroupDraft {
  if (!value || typeof value !== 'object')
    return false

  const group = value as Partial<GroupDraft>
  return (group.id === undefined || validId(group.id)) && textWithin(group.name, 1, 120)
    && textWithin(group.description, 0, 300) && integerWithin(group.min, 0, 50)
    && integerWithin(group.max, Math.max(1, group.min), 50)
    && Array.isArray(group.options) && group.options.length > 0 && group.options.length <= 50
    && group.options.every(optionDraft)
}

function uniqueRows(rows: Array<{ id?: number, name: string }>): boolean {
  const ids = rows.flatMap(row => row.id === undefined ? [] : [row.id])
  return new Set(ids).size === ids.length && new Set(rows.map(row => row.name.trim().toLowerCase())).size === rows.length
}

async function itemForMenuOptions(slug: string, id: number) {
  if (!validId(id))
    return

  return await db.selectFrom('products')
    .innerJoin('businesses', 'businesses.id', '=', 'products.business_id')
    .where('businesses.slug', '=', slug).where('businesses.is_partner', '=', 1).where('products.id', '=', id)
    .where('products.archived_at', 'is', null)
    .select(['products.id as id', 'products.name as name', 'products.price as price', 'businesses.market_id as marketId'])
    .executeTakeFirst() as { id: number, name: string, price: number, marketId: number | null } | undefined
}

type EditableItem = NonNullable<Awaited<ReturnType<typeof itemForMenuOptions>>>

async function currentGroups(id: number) {
  const groups = await db.selectFrom('modifier_groups').where('product_id', '=', id).where('deleted_at', 'is', null)
    .select(['id', 'name', 'description', 'min_selections', 'max_selections', 'allows_quantity'])
    .orderBy('position').orderBy('id').execute()
  const options = groups.length
    ? await db.selectFrom('modifiers').where('modifier_group_id', 'in', groups.map(group => group.id)).where('deleted_at', 'is', null)
        .select(['id', 'name', 'modifier_group_id', 'price_delta_cents', 'is_available', 'is_default'])
        .orderBy('position').orderBy('id').execute()
    : []

  return groups.map(group => ({
    id: group.id,
    name: group.name,
    description: group.description ?? '',
    min: group.min_selections,
    max: group.max_selections,
    allowsQuantity: Number(group.allows_quantity) === 1,
    options: options.filter(option => option.modifier_group_id === group.id).map(option => ({
      id: option.id,
      name: option.name,
      delta: option.price_delta_cents,
      available: Number(option.is_available) === 1,
      selected: Number(option.is_default) === 1,
    })),
  }))
}

type CurrentGroups = Awaited<ReturnType<typeof currentGroups>>

function revisionFor(item: EditableItem, groups: CurrentGroups): string {
  return createHash('sha256').update(JSON.stringify([item.price, groups])).digest('hex')
}

async function editorView(item: EditableItem, groups: CurrentGroups) {
  const market = item.marketId === null
    ? undefined
    : await db.selectFrom('markets').where('id', '=', item.marketId).select('currency').executeTakeFirst()
  return { item: { id: item.id, name: item.name, price: item.price }, currency: market?.currency ?? 'usd', groups, revision: revisionFor(item, groups) }
}

export async function readMenuOptions(slug: string, id: number) {
  return await db.transaction(async () => {
    const item = await itemForMenuOptions(slug, id)
    return item ? await editorView(item, await currentGroups(item.id)) : null
  })
}

function lowestAdjustment(group: GroupDraft, allowsQuantity: boolean): number {
  const deltas = group.options.filter(option => option.available).map(option => option.delta).sort((a, b) => a - b)
  if (allowsQuantity) {
    const lowest = deltas[0] ?? 0
    return lowest * (lowest < 0 ? group.max : group.min)
  }

  const count = Math.min(group.max, Math.max(group.min, deltas.filter(delta => delta < 0).length))
  return deltas.slice(0, count).reduce((sum, delta) => sum + delta, 0)
}

/** Called under the item write transaction so its option prices cannot change between reads. */
export async function optionPricesFit(itemId: number, basePrice: number): Promise<boolean> {
  const groups = await currentGroups(itemId)
  return basePrice + groups.reduce((sum, group) => sum + lowestAdjustment(group, group.allowsQuantity), 0) > 0
}

function validateGroups(groups: GroupDraft[], saved: CurrentGroups, basePrice: number): DraftError | null {
  if (!uniqueRows(groups))
    return 'invalid'

  let cheapest = basePrice
  for (const group of groups) {
    const prior = saved.find(entry => entry.id === group.id)
    if (!uniqueRows(group.options) || (group.id !== undefined && !prior)
      || group.options.some(option => option.id !== undefined && !prior?.options.some(existing => existing.id === option.id)))
      return 'invalid'

    const available = group.options.filter(option => option.available)
    const distinct = !prior?.allowsQuantity
    if (distinct ? available.length < group.min : group.min > 0 && available.length === 0)
      return 'choices'
    if (group.options.filter(option => option.selected).length > group.max || group.options.some(option => option.selected && !option.available))
      return 'defaults'

    cheapest += lowestAdjustment(group, !distinct)
  }
  return cheapest < 1 ? 'price' : null
}

/** Save one item's menu atomically. Archiving retains the IDs on completed orders. */
export async function saveMenuOptions(slug: string, id: number, revision: unknown, input: unknown) {
  if (typeof revision !== 'string' || !Array.isArray(input) || input.length > 40 || !input.every(groupDraft))
    return { reason: 'invalid' } as const

  return await db.transaction(async () => {
    const item = await itemForMenuOptions(slug, id)
    if (!item)
      return { reason: 'missing' } as const
    const saved = await currentGroups(item.id)
    if (revision !== revisionFor(item, saved))
      return { reason: 'conflict' } as const

    const error = validateGroups(input, saved, item.price)
    if (error)
      return { reason: error } as const

    const archivedAt = new Date().toISOString()
    const groupIds = saved.filter(group => !input.some(draft => draft.id === group.id)).map(group => group.id)
    if (groupIds.length) {
      await db.updateTable('modifier_groups').set({ deleted_at: archivedAt }).where('id', 'in', groupIds).execute()
      await db.updateTable('modifiers').set({ deleted_at: archivedAt }).where('modifier_group_id', 'in', groupIds)
        .where('deleted_at', 'is', null).execute()
    }

    for (const [position, group] of input.entries()) {
      const values = { name: group.name.trim(), description: group.description.trim(), min_selections: group.min, max_selections: group.max, position }
      const groupId = group.id ?? Number((await db.insertInto('modifier_groups').values({
        ...values, uuid: crypto.randomUUID(), product_id: item.id,
      }).returning('id').executeTakeFirstOrThrow()).id)
      if (group.id !== undefined)
        await db.updateTable('modifier_groups').set(values).where('id', '=', groupId).execute()

      const removal = saved.find(entry => entry.id === groupId)?.options.filter(option => !group.options.some(draft => draft.id === option.id)) ?? []
      if (removal.length)
        await db.updateTable('modifiers').set({ deleted_at: archivedAt }).where('id', 'in', removal.map(option => option.id)).execute()

      for (const [position, option] of group.options.entries()) {
        const values = { name: option.name.trim(), price_delta_cents: option.delta, is_available: Number(option.available), is_default: Number(option.selected), position }
        if (option.id === undefined)
          await db.insertInto('modifiers').values({ ...values, uuid: crypto.randomUUID(), modifier_group_id: groupId }).execute()
        else
          await db.updateTable('modifiers').set(values).where('id', '=', option.id).execute()
      }
    }

    return { data: await editorView(item, await currentGroups(item.id)) } as const
  }, sqliteWriteOptions())
}
