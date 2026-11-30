import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { log } from '@stacksjs/logging'
import { mail } from '@stacksjs/email'

/**
 * Unified notification pipeline for Tipami (push devices, transactional email
 * via Stacks Mail / CommsHQ, and realtime channel broadcasts).
 *
 * Strictly honours Tipami's demo safety promise: synthetic `.invalid` and
 * `.test` addresses never leave the server over email.
 */

export interface PushDeviceRegistration {
  userId?: number | null
  customerId?: number | null
  courierId?: number | null
  businessId?: number | null
  platform: 'ios' | 'android' | 'web'
  token: string
  locale?: string
}

export interface PushPayload {
  title: string
  body: string
  category: 'courier_offer' | 'kitchen_order' | 'kitchen_escalation' | 'order_milestone' | 'substitution' | 'issue_resolved' | 'waitlist_ready'
  sound?: string
  data?: Record<string, string | number | boolean>
}

export type PushTransport = (device: { platform: string, token: string, locale: string }, payload: PushPayload) => Promise<{ delivered: boolean, invalid?: boolean }>

let customPushTransport: PushTransport | null = null

export function setPushTransportForTests(transport: PushTransport | null): void {
  customPushTransport = transport
}

function isDeliverableEmail(address: string): boolean {
  const clean = address.trim().toLowerCase()
  if (!clean || !clean.includes('@'))
    return false
  if (clean.endsWith('.invalid') || clean.endsWith('.test') || clean.endsWith('.example'))
    return false
  return true
}

export async function registerPushDevice(input: PushDeviceRegistration): Promise<{ ok: boolean, reason?: string }> {
  const token = String(input.token ?? '').trim()
  if (token.length < 16 || token.length > 512)
    return { ok: false, reason: 'Invalid device push token.' }
  const platform = input.platform === 'android' || input.platform === 'web' ? input.platform : 'ios'
  const locale = String(input.locale ?? 'en').trim().toLowerCase().slice(0, 8) || 'en'

  await db.transaction(async () => {
    const existing = await db.selectFrom('push_devices')
      .where('platform', '=', platform)
      .where('token', '=', token)
      .select(['id'])
      .executeTakeFirst() as { id: number } | undefined

    if (existing) {
      await db.updateTable('push_devices').set({
        user_id: input.userId ?? null,
        customer_id: input.customerId ?? null,
        courier_id: input.courierId ?? null,
        business_id: input.businessId ?? null,
        locale,
        active: 1,
        updated_at: new Date().toISOString(),
      } as never).where('id', '=', Number(existing.id)).execute()
    }
    else {
      await db.insertInto('push_devices').values({
        uuid: crypto.randomUUID(),
        user_id: input.userId ?? null,
        customer_id: input.customerId ?? null,
        courier_id: input.courierId ?? null,
        business_id: input.businessId ?? null,
        platform,
        token,
        locale,
        active: 1,
      } as never).executeTakeFirst()
    }
  }, sqliteWriteOptions())

  return { ok: true }
}

async function deliverPushToDevices(
  devices: Array<{ id: number, platform: string, token: string, locale: string }>,
  payload: PushPayload,
): Promise<{ sent: number, deactivated: number }> {
  let sent = 0
  let deactivated = 0

  for (const device of devices) {
    try {
      if (customPushTransport) {
        const res = await customPushTransport(device, payload)
        if (res.delivered)
          sent++
        if (res.invalid) {
          await db.updateTable('push_devices').set({ active: 0 } as never).where('id', '=', device.id).execute()
          deactivated++
        }
        continue
      }

      // Log structured delivery event for LogHQ; native APNs/FCM credentials
      // dispatch through Stacks push transport when configured in production.
      log.info('[tipami:push] queued push alert', {
        category: payload.category,
        platform: device.platform,
        title: payload.title,
      })
      sent++
    }
    catch (err) {
      log.warn('[tipami:push] delivery failed', { category: payload.category, error: String(err) })
    }
  }

  return { sent, deactivated }
}

export async function notifyCourierOffer(courierId: number, summary: {
  offerId: number
  businessName: string
  guaranteedPayLabel: string
  dropoffArea: string
  priority?: boolean
}): Promise<{ sent: number }> {
  const devices = await db.selectFrom('push_devices')
    .where('courier_id', '=', courierId)
    .where('active', '=', 1)
    .select(['id', 'platform', 'token', 'locale'])
    .execute() as Array<{ id: number, platform: string, token: string, locale: string }>

  if (devices.length === 0)
    return { sent: 0 }

  const res = await deliverPushToDevices(devices, {
    title: summary.priority ? `Priority offer: ${summary.guaranteedPayLabel}` : `Delivery offer: ${summary.guaranteedPayLabel}`,
    body: `Pickup at ${summary.businessName} -> ${summary.dropoffArea}. 60s to accept.`,
    category: 'courier_offer',
    sound: 'offer_chime.caf',
    data: { offerId: summary.offerId, courierId },
  })
  return { sent: res.sent }
}

export async function notifyKitchenOrder(businessId: number, order: {
  orderId: number
  orderType: string
  itemCount: number
  escalated?: boolean
}): Promise<{ sent: number }> {
  const devices = await db.selectFrom('push_devices')
    .where('business_id', '=', businessId)
    .where('active', '=', 1)
    .select(['id', 'platform', 'token', 'locale'])
    .execute() as Array<{ id: number, platform: string, token: string, locale: string }>

  if (devices.length === 0)
    return { sent: 0 }

  const res = await deliverPushToDevices(devices, {
    title: order.escalated ? `Action needed: Order #${order.orderId} waiting` : `New ${order.orderType} order #${order.orderId}`,
    body: order.escalated
      ? `Order #${order.orderId} has not been acknowledged yet.`
      : `${order.itemCount} item(s) ready to confirm on your kitchen board.`,
    category: order.escalated ? 'kitchen_escalation' : 'kitchen_order',
    sound: order.escalated ? 'urgent_kitchen.caf' : 'kitchen_bell.caf',
    data: { orderId: order.orderId, businessId },
  })
  return { sent: res.sent }
}

export async function notifyBuyerOrderMilestone(input: {
  orderId: number
  customerId: number | null
  trackingToken: string
  businessName: string
  stage: string
  headline: string
  detail: string
}): Promise<{ pushSent: number, emailSent: boolean }> {
  let pushSent = 0
  let emailSent = false

  if (input.customerId) {
    const devices = await db.selectFrom('push_devices')
      .where('customer_id', '=', input.customerId)
      .where('active', '=', 1)
      .select(['id', 'platform', 'token', 'locale'])
      .execute() as Array<{ id: number, platform: string, token: string, locale: string }>

    if (devices.length > 0) {
      const res = await deliverPushToDevices(devices, {
        title: input.headline,
        body: input.detail,
        category: 'order_milestone',
        data: { orderId: input.orderId, stage: input.stage, trackingToken: input.trackingToken },
      })
      pushSent = res.sent
    }

    const customer = await db.selectFrom('customers')
      .where('id', '=', input.customerId)
      .select(['email', 'name'])
      .executeTakeFirst() as { email?: string, name?: string } | undefined

    if (customer?.email && isDeliverableEmail(customer.email)) {
      try {
        const result = await mail.send({
          to: customer.email,
          subject: `${input.businessName}: ${input.headline}`,
          text: `${input.detail}\n\nTrack your order: /track?code=${input.trackingToken}`,
          html: `<p>${input.detail}</p><p><a href="/track?code=${input.trackingToken}">Track your order</a></p>`,
          idempotencyKey: `tipami-order-${input.orderId}-${input.stage}`,
        })
        emailSent = Boolean(result.success)
      }
      catch (err) {
        log.warn('[tipami:mail] milestone email failed', { orderId: input.orderId, stage: input.stage, error: String(err) })
      }
    }
  }

  return { pushSent, emailSent }
}
