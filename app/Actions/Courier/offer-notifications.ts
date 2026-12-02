import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'

interface OfferDevice {
  userId: number
  courierId: number
  deviceId: string
}

const deviceIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i

export function isOfferDeviceId(value: unknown): value is string {
  return typeof value === 'string' && deviceIdPattern.test(value)
}

export async function registerCourierOfferDevice(device: OfferDevice, token: string, locale: string): Promise<boolean> {
  return await db.transaction(async () => {
    const { userId, courierId, deviceId } = device
    const existing = await db.selectFrom('push_devices').where('uuid', '=', deviceId)
      .select(['user_id', 'courier_id', 'platform', 'active', 'token']).executeTakeFirst()
    if (existing && (existing.user_id !== userId || existing.courier_id !== courierId || existing.platform !== 'android'
      || existing.token === `revoked:${deviceId}` || (!existing.active && existing.token === token)))
      return false

    const other = await db.selectFrom('push_devices').where('platform', '=', 'android').where('token', '=', token)
      .where('uuid', '!=', deviceId).select('uuid').executeTakeFirst()
    if (other)
      return false

    if (existing) {
      await db.updateTable('push_devices').set({ token, locale, active: 1, updated_at: new Date().toISOString() })
        .where('uuid', '=', deviceId).execute()
    }
    else {
      await db.insertInto('push_devices').values({
        uuid: deviceId, user_id: userId, courier_id: courierId, platform: 'android', token, locale, active: 1,
      }).execute()
    }
    return true
  }, sqliteWriteOptions())
}

export async function revokeCourierOfferDevice({ userId, courierId, deviceId }: OfferDevice): Promise<boolean> {
  return await db.transaction(async () => {
    const existing = await db.selectFrom('push_devices').where('uuid', '=', deviceId)
      .select(['user_id', 'courier_id', 'platform']).executeTakeFirst()
    const token = `revoked:${deviceId}`

    // Keep an inactive row so a registration already in flight cannot reopen it.
    if (!existing) {
      await db.insertInto('push_devices').values({
        uuid: deviceId, user_id: userId, courier_id: courierId, platform: 'android', token, active: 0,
      }).execute()
      return true
    }
    if (existing.user_id !== userId || existing.courier_id !== courierId || existing.platform !== 'android')
      return false

    await db.updateTable('push_devices').set({ active: 0, token, updated_at: new Date().toISOString() })
      .where('uuid', '=', deviceId).execute()
    return true
  }, sqliteWriteOptions())
}
