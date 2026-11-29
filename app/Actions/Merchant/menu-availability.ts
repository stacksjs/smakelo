import { createHash } from 'node:crypto'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { marketTimezone } from '../Business/business-hours'
import { decodeMenuWindows, menuWindows } from '../Order/menu-availability'
import { menuSectionsFor } from './menu-item'

type MenuScope = 'item' | 'section'

async function menuBusiness(slug: string) {
  const row = await db.selectFrom('businesses')
    .leftJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', slug)
    .where('businesses.is_partner', '=', 1)
    .where('businesses.deleted_at', 'is', null)
    .select(['businesses.id', 'businesses.name', 'markets.timezone'])
    .executeTakeFirst()
  return row ? { id: Number(row.id), name: String(row.name), timezone: row.timezone } : null
}

function productTargets(businessId: number) {
  return db.selectFrom('products').where('business_id', '=', businessId)
    .where('archived_at', 'is', null).select(['id', 'name'])
}

function targetView(scope: MenuScope, id: number, name: string, stored: unknown) {
  return {
    scope,
    id,
    name,
    windows: decodeMenuWindows(stored),
    revision: createHash('sha256').update(JSON.stringify([scope, id, stored])).digest('hex'),
  }
}

export async function menuAvailabilityEditor(slug: string) {
  const business = await menuBusiness(slug)
  if (!business)
    return null

  const sections = await menuSectionsFor(business.id)
  const items = await productTargets(business.id).orderBy('name').orderBy('id').execute()
  const rules = await db.selectFrom('menu_availabilities').where('business_id', '=', business.id)
    .select(['product_id', 'category_id', 'windows']).execute()
  const itemWindows = new Map(rules.map(rule => [rule.product_id, rule.windows]))
  const sectionWindows = new Map(rules.map(rule => [rule.category_id, rule.windows]))

  return {
    business: { name: business.name, timeZone: marketTimezone(business.timezone) },
    targets: [
      ...sections.map(section => targetView('section', section.id, section.name, sectionWindows.get(section.id) ?? null)),
      ...items.map(item => targetView('item', item.id, item.name ?? '', itemWindows.get(item.id) ?? null)),
    ],
  }
}

type MenuTarget = ReturnType<typeof targetView>
type SaveResult = { target: MenuTarget } | { reason: 'missing' | 'invalid' } | { reason: 'conflict', target: MenuTarget }

export async function saveMenuAvailability(slug: string, input: {
  scope?: unknown
  id?: unknown
  revision?: unknown
  windows?: unknown
}): Promise<SaveResult> {
  const { scope, id, revision } = input
  const windows = menuWindows(input.windows)
  if ((scope !== 'item' && scope !== 'section') || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1
    || typeof revision !== 'string' || !windows)
    return { reason: 'invalid' } as const

  return await db.transaction(async () => {
    const business = await menuBusiness(slug)
    if (!business)
      return { reason: 'missing' } as const

    const target = scope === 'item'
      ? await productTargets(business.id).where('id', '=', id).executeTakeFirst()
      : (await menuSectionsFor(business.id)).find(section => section.id === id)
    if (!target)
      return { reason: 'missing' } as const

    const column = scope === 'item' ? 'product_id' : 'category_id'
    const existing = await db.selectFrom('menu_availabilities').where('business_id', '=', business.id)
      .where(column, '=', id).select(['id', 'windows']).executeTakeFirst()
    const current = targetView(scope, id, target.name ?? '', existing?.windows ?? null)
    const encoded = windows.length ? JSON.stringify(windows) : null

    if (encoded === (existing?.windows ?? null))
      return { target: current } as const
    if (revision !== current.revision)
      return { reason: 'conflict', target: current } as const

    if (encoded === null) {
      if (existing)
        await db.deleteFrom('menu_availabilities').where('id', '=', existing.id).execute()
    }
    else if (existing) {
      await db.updateTable('menu_availabilities').set({ windows: encoded }).where('id', '=', existing.id).execute()
    }
    else
      await db.insertInto('menu_availabilities').values({
        business_id: business.id,
        product_id: scope === 'item' ? id : null,
        category_id: scope === 'section' ? id : null,
        windows: encoded,
      }).execute()

    return { target: targetView(scope, id, target.name ?? '', encoded) } as const
  }, sqliteWriteOptions())
}
