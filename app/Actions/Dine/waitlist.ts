import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { notifyBuyerOrderMilestone } from '../Notify/dispatch'
import { customerForBuyer } from '../Visitor/identity'

/**
 * Live dine-in waitlist ("Join the line before you walk over").
 *
 * Replaces Yelp Waitlist with a zero-fee host stand queue connected directly
 * to each restaurant's dine-in floor, giving diners honest quoted wait times
 * and instant "Your table is ready" push/email alerts.
 */

export type WaitlistStatus = 'waiting' | 'notified' | 'seated' | 'cancelled' | 'no_show'

export interface WaitlistEntryView {
  id: number
  uuid: string
  businessSlug: string
  guestName: string
  partySize: number
  quotedWaitMinutes: number
  position: number
  status: WaitlistStatus
  notifiedAt: string | null
  seatedAt: string | null
  createdAt: string | null
}

function shapeEntry(row: Record<string, unknown>, businessSlug: string, position: number): WaitlistEntryView {
  return {
    id: Number(row.id),
    uuid: String(row.uuid),
    businessSlug,
    guestName: String(row.guest_name ?? 'Guest'),
    partySize: Number(row.party_size ?? 2),
    quotedWaitMinutes: Number(row.quoted_wait_minutes ?? 15),
    position,
    status: String(row.status ?? 'waiting') as WaitlistStatus,
    notifiedAt: row.notified_at ? String(row.notified_at) : null,
    seatedAt: row.seated_at ? String(row.seated_at) : null,
    createdAt: row.created_at ? String(row.created_at) : null,
  }
}

export async function setWaitlistEnabled(
  businessSlug: string,
  enabled: boolean,
): Promise<{ ok: true, acceptsWaitlist: boolean } | { ok: false, status: 404, reason: string }> {
  const biz = await db.selectFrom('businesses').where('slug', '=', businessSlug).select(['id']).executeTakeFirst() as { id: number } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  await db.updateTable('businesses')
    .set({ accepts_waitlist: enabled ? 1 : 0, updated_at: new Date().toISOString() } as never)
    .where('id', '=', Number(biz.id))
    .execute()

  return { ok: true, acceptsWaitlist: enabled }
}

export async function joinWaitlist(
  businessSlug: string,
  buyer: { visitorToken: unknown, userId: number | null },
  input: { guestName: string, partySize: number, contactPhone?: string },
): Promise<{ ok: true, entry: WaitlistEntryView } | { ok: false, status: 404 | 409 | 422, reason: string }> {
  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .where('deleted_at', 'is', null)
    .select(['id', 'slug', 'name', 'accepts_waitlist', 'offers_dine_in'])
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }
  if (Number(biz.accepts_waitlist ?? 0) !== 1)
    return { ok: false, status: 409, reason: `${biz.name} is not taking live waitlist parties right now.` }

  const guestName = String(input.guestName ?? '').trim().slice(0, 80)
  const partySize = Math.round(Number(input.partySize ?? 2))
  if (guestName.length < 2)
    return { ok: false, status: 422, reason: 'Enter your name for the host stand.' }
  if (!Number.isFinite(partySize) || partySize < 1 || partySize > 20)
    return { ok: false, status: 422, reason: 'Party size must be between 1 and 20.' }

  const customerId = await customerForBuyer(buyer.visitorToken, buyer.userId, guestName)
  const contactPhone = String(input.contactPhone ?? '').trim().slice(0, 32)
  const uuid = crypto.randomUUID()

  const { row, position } = await db.transaction(async () => {
    const active = await db.selectFrom('waitlist_entries')
      .where('business_id', '=', Number(biz.id))
      .where('status', 'in', ['waiting', 'notified'])
      .select(['id', 'party_size'])
      .execute() as unknown as Array<{ id: number, party_size: number }>

    const pos = active.length + 1
    // Honest heuristic: 6 minutes per party ahead + 4 minutes extra for large groups (5+)
    const quotedWaitMinutes = Math.max(5, Math.min(120, pos * 6 + (partySize >= 5 ? 8 : 0)))

    await db.insertInto('waitlist_entries').values({
      uuid,
      business_id: Number(biz.id),
      customer_id: customerId,
      guest_name: guestName,
      party_size: partySize,
      contact_phone: contactPhone,
      quoted_wait_minutes: quotedWaitMinutes,
      status: 'waiting',
    } as never).executeTakeFirst()

    const inserted = await db.selectFrom('waitlist_entries')
      .where('uuid', '=', uuid)
      .selectAll()
      .executeTakeFirst() as Record<string, unknown>

    return { row: inserted, position: pos }
  }, sqliteWriteOptions())

  return { ok: true, entry: shapeEntry(row, String(biz.slug), position) }
}

async function findWaitlistBusiness(slug: string) {
  return db.selectFrom('businesses')
    .where('slug', '=', slug)
    .where('deleted_at', 'is', null)
    .select(['id', 'slug', 'accepts_waitlist'])
    .executeTakeFirst()
}

export async function publicWaitlistStatus(businessSlug: string) {
  const biz = await findWaitlistBusiness(businessSlug)
  if (!biz)
    return null

  const partyCount = await db.selectFrom('waitlist_entries')
    .where('business_id', '=', Number(biz.id))
    .where('status', 'in', ['waiting', 'notified'])
    .count()

  return { acceptsWaitlist: Number(biz.accepts_waitlist ?? 0) === 1, partyCount }
}

export async function businessWaitlist(businessSlug: string): Promise<{
  ok: true
  acceptsWaitlist: boolean
  entries: WaitlistEntryView[]
} | { ok: false, status: 404, reason: string }> {
  const biz = await findWaitlistBusiness(businessSlug)
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const rows = await db.selectFrom('waitlist_entries')
    .where('business_id', '=', Number(biz.id))
    .where('status', 'in', ['waiting', 'notified'])
    .orderBy('id', 'asc')
    .selectAll()
    .execute() as unknown as Array<Record<string, unknown>>

  return {
    ok: true,
    acceptsWaitlist: Number(biz.accepts_waitlist ?? 0) === 1,
    entries: rows.map((r, idx) => shapeEntry(r, String(biz.slug), idx + 1)),
  }
}

export async function advanceWaitlistEntry(
  businessSlug: string,
  entryUuid: string,
  nextStatus: 'notified' | 'seated' | 'cancelled' | 'no_show',
): Promise<{ ok: true, entry: WaitlistEntryView } | { ok: false, status: 404 | 422, reason: string }> {
  if (!['notified', 'seated', 'cancelled', 'no_show'].includes(nextStatus))
    return { ok: false, status: 422, reason: 'Invalid waitlist status.' }

  const biz = await db.selectFrom('businesses')
    .where('slug', '=', businessSlug)
    .select(['id', 'slug', 'name'])
    .executeTakeFirst() as { id: number, slug: string, name: string } | undefined
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const existing = await db.selectFrom('waitlist_entries')
    .where('uuid', '=', entryUuid)
    .where('business_id', '=', Number(biz.id))
    .selectAll()
    .executeTakeFirst() as Record<string, unknown> | undefined
  if (!existing)
    return { ok: false, status: 404, reason: 'Waitlist party not found.' }

  const nowIso = new Date().toISOString()
  const patch: Record<string, unknown> = { status: nextStatus, updated_at: nowIso }
  if (nextStatus === 'notified')
    patch.notified_at = nowIso
  if (nextStatus === 'seated')
    patch.seated_at = nowIso

  await db.updateTable('waitlist_entries')
    .set(patch as never)
    .where('id', '=', Number(existing.id))
    .execute()

  if (nextStatus === 'notified' && existing.customer_id) {
    await notifyBuyerOrderMilestone({
      orderId: 0,
      customerId: Number(existing.customer_id),
      trackingToken: '',
      businessName: String(biz.name),
      stage: `waitlist_${entryUuid.slice(0, 8)}`,
      headline: `Your table at ${biz.name} is ready`,
      detail: `Party of ${existing.party_size}, please check in with the host stand within 10 minutes.`,
    })
  }

  const updated = await db.selectFrom('waitlist_entries')
    .where('id', '=', Number(existing.id))
    .selectAll()
    .executeTakeFirst() as Record<string, unknown>

  return { ok: true, entry: shapeEntry(updated, String(biz.slug), 0) }
}
