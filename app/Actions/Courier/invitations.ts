import { Rbac } from '@stacksjs/auth'
import { db, sqliteWriteOptions } from '@stacksjs/database'
import { signUrl, verifySignedUrl } from '@stacksjs/router'
import { GUARD } from '../../Permissions'
import type { Viewer } from '../Account/access'
import { storefrontOrigin } from '../Request/context'
import { isCourierVehicleType } from './vehicle-type'

const inviteLifetime = 7 * 24 * 60 * 60
const inviteFields = ['id', 'uuid', 'market_id', 'email', 'expires_at', 'status', 'accepted_by_user_id'] as const

function inviteUrl() {
  return new URL('/account', storefrontOrigin())
}

function invitationLink(uuid: string, expiresAt: number) {
  const url = inviteUrl()
  url.searchParams.set('courier-invite', uuid)
  const signed = new URL(signUrl(url.href, { expiresAt }))
  signed.hash = signed.search.slice(1)
  signed.search = ''
  return signed.href
}

function inviteIdentity(challenge: unknown) {
  if (typeof challenge !== 'string' || challenge.length > 240)
    return { reason: 'unavailable' } as const
  const url = inviteUrl()
  url.search = challenge
  const uuid = url.searchParams.get('courier-invite')
  const signature = url.searchParams.get('signature')
  if (!uuid || !/^[\da-f-]{36}$/.test(uuid) || !signature || !/^[\da-f]{64}$/.test(signature))
    return { reason: 'unavailable' } as const

  const verified = verifySignedUrl(url)
  if (!verified.valid)
    return { reason: verified.reason === 'expired' ? 'expired' : 'unavailable' } as const
  return { uuid } as const
}

function activeMarket(marketId: number) {
  return db.selectFrom('markets').where('id', '=', marketId).where('is_active', '=', 1)
    .select(['id', 'name']).executeTakeFirst()
}

export async function courierInvitations() {
  const rows = await db.selectFrom('courier_invitations')
    .innerJoin('markets', 'markets.id', '=', 'courier_invitations.market_id')
    .select([
      'courier_invitations.id as id', 'courier_invitations.email as email', 'courier_invitations.status as status',
      'courier_invitations.expires_at as expiresAt', 'markets.name as marketName',
    ]).orderBy('courier_invitations.id', 'desc').execute() as Array<{
      id: number
      email: string
      status: 'pending' | 'accepted' | 'revoked'
      expiresAt: string
      marketName: string
    }>
  const now = Date.now()
  return rows.map(row => ({
    ...row,
    status: row.status === 'pending' && Date.parse(row.expiresAt) <= now ? 'expired' : row.status,
  }))
}

export async function createCourierInvitation(recipient: unknown, marketId: unknown, actorId: number) {
  const email = typeof recipient === 'string' ? recipient.trim().toLowerCase() : ''
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 320 || email.endsWith('@tipami.test')
    || typeof marketId !== 'number' || !Number.isSafeInteger(marketId) || marketId < 1)
    return { reason: 'invalid' } as const

  return await db.transaction(async () => {
    if (!await activeMarket(marketId))
      return { reason: 'market_unavailable' } as const

    const now = new Date().toISOString()
    const existing = await db.selectFrom('courier_invitations').select('id')
      .where('email', '=', email).where('market_id', '=', marketId)
      .where('status', '=', 'pending').where('expires_at', '>', now).executeTakeFirst()
    if (existing)
      return { reason: 'already_invited' } as const

    const uuid = crypto.randomUUID()
    const expires = Math.floor(Date.now() / 1000) + inviteLifetime
    const expiresAt = new Date(expires * 1000).toISOString()
    const link = invitationLink(uuid, expires)
    const row = await db.insertInto('courier_invitations').values({
      uuid, email, market_id: marketId, expires_at: expiresAt, invited_by_user_id: actorId, status: 'pending',
    }).returning('id').executeTakeFirstOrThrow()
    return { data: { id: Number(row.id), link, expiresAt } } as const
  }, sqliteWriteOptions())
}

export async function courierInvitationLink(id: number) {
  if (!Number.isSafeInteger(id) || id < 1)
    return null
  const row = await db.selectFrom('courier_invitations').select(['id', 'uuid', 'expires_at'])
    .where('id', '=', id).where('status', '=', 'pending')
    .where('expires_at', '>', new Date().toISOString()).executeTakeFirst()
  return row?.uuid
    ? { id: row.id, expiresAt: row.expires_at, link: invitationLink(row.uuid, Date.parse(row.expires_at) / 1000) }
    : null
}

export async function revokeCourierInvitation(id: number) {
  if (!Number.isSafeInteger(id) || id < 1)
    return false
  const now = new Date().toISOString()
  const row = await db.updateTable('courier_invitations').set({ status: 'revoked', updated_at: now })
    .where('id', '=', id).where('status', '=', 'pending').where('expires_at', '>', now)
    .returning('id').executeTakeFirst()
  return Boolean(row)
}

async function invitationFor(uuid: string, viewer: Viewer) {
  const invitation = await db.selectFrom('courier_invitations').select([...inviteFields])
    .where('uuid', '=', uuid).executeTakeFirst()
  if (!invitation || invitation.status === 'revoked')
    return { reason: 'unavailable' } as const
  if (viewer.email.trim().toLowerCase() !== invitation.email)
    return { reason: 'wrong_account' } as const
  if (invitation.status === 'accepted' && invitation.accepted_by_user_id !== viewer.id)
    return { reason: 'unavailable' } as const
  if (Date.parse(invitation.expires_at) <= Date.now())
    return { reason: 'expired' } as const
  const market = await activeMarket(invitation.market_id)
  if (!market)
    return { reason: 'market_unavailable' } as const
  return { invitation, market } as const
}

export async function previewCourierInvitation(challenge: unknown, viewer: Viewer) {
  const identity = inviteIdentity(challenge)
  if ('reason' in identity)
    return identity
  const result = await invitationFor(identity.uuid, viewer)
  if ('reason' in result)
    return { reason: result.reason } as const
  const profile = await db.selectFrom('couriers').select('vehicle_type').where('user_id', '=', viewer.id).executeTakeFirst()
  const vehicleType = isCourierVehicleType(profile?.vehicle_type) ? profile.vehicle_type : null
  return { data: { market: result.market.name, accepted: result.invitation.status === 'accepted', vehicleType } } as const
}

export async function acceptCourierInvitation(challenge: unknown, viewer: Viewer, vehicleType: unknown) {
  const identity = inviteIdentity(challenge)
  if ('reason' in identity)
    return identity

  return await db.transaction(async () => {
    const result = await invitationFor(identity.uuid, viewer)
    if ('reason' in result)
      return { reason: result.reason } as const

    const { invitation, market } = result
    const profile = await db.selectFrom('couriers').select(['id', 'vehicle_type']).where('user_id', '=', viewer.id).executeTakeFirst()
    if (invitation.status === 'accepted')
      return profile ? { data: { accepted: true } } as const : { reason: 'unavailable' } as const

    const existingVehicle = isCourierVehicleType(profile?.vehicle_type) ? profile.vehicle_type : null
    const selectedVehicle = existingVehicle ?? vehicleType
    if (!isCourierVehicleType(selectedVehicle))
      return { reason: 'vehicle_required' } as const

    const courier = profile ?? await db.insertInto('couriers').values({
      uuid: crypto.randomUUID(), user_id: viewer.id, name: viewer.name, status: 'offline',
      phone: '', vehicle_number: '', license: '', vehicle_type: selectedVehicle,
    }).returning('id').executeTakeFirstOrThrow()
    const courierId = Number(courier.id)
    if (profile && !existingVehicle)
      await db.updateTable('couriers').set({ vehicle_type: selectedVehicle }).where('id', '=', courierId).execute()

    const existing = await db.selectFrom('courier_markets').select('id')
      .where('courier_id', '=', courierId).where('market_id', '=', market.id).executeTakeFirst()
    if (!existing)
      await db.insertInto('courier_markets').values({ courier_id: courierId, market_id: market.id }).execute()

    await Rbac.assignRole(viewer.id, 'courier', GUARD)
    await db.updateTable('courier_invitations')
      .set({ status: 'accepted', accepted_by_user_id: viewer.id, updated_at: new Date().toISOString() })
      .where('id', '=', invitation.id).execute()
    return { data: { accepted: true } } as const
  }, sqliteWriteOptions())
}
