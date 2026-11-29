import type { DeliveryAddress } from './address-registry'
import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { config } from '@stacksjs/config'
import { db } from '@stacksjs/database'
import { t } from '../Locale/translate'
import { isVisitorToken } from '../Visitor/identity'
import { addressFromRegistry, validAddressPoint } from './address-registry'

interface BuyerIdentity {
  userId?: number | null
  visitorToken?: unknown
}

interface Confirmation extends DeliveryAddress {
  market: string
  expiresAt: number
}

const confirmationLifetime = 30 * 60 * 1000

export async function confirmDeliveryAddress(input: BuyerIdentity & { businessSlug: string, line: string, city: string, postalCode: string }) {
  const buyer = buyerKey(input)
  const key = config.app?.key
  if (!buyer || !key)
    return { ok: false as const, reason: t('checkout.address_lookup_unavailable'), status: 503 }

  const line = input.line.trim().normalize('NFC')
  const city = input.city.trim().normalize('NFC')
  const postalCode = input.postalCode.trim()
  if (line.length < 3 || line.length > 120 || !city || city.length > 80 || /[\p{Cc}]/u.test(line + city))
    return { ok: false as const, reason: t('checkout.address_incomplete'), status: 422 }

  const business = await db.selectFrom('businesses')
    .innerJoin('markets', 'markets.id', '=', 'businesses.market_id')
    .where('businesses.slug', '=', input.businessSlug)
    .where('businesses.deleted_at', 'is', null)
    .where('businesses.is_partner', '=', 1)
    .where('businesses.offers_delivery', '=', 1)
    .where('markets.is_active', '=', 1)
    .select('markets.slug as market')
    .executeTakeFirst()

  const market = business?.market
  if (typeof market !== 'string' || !market)
    return { ok: false as const, reason: t('checkout.address_lookup_unavailable'), status: 422 }
  if (market === 'los-angeles' && !/^\d{5}$/.test(postalCode))
    return { ok: false as const, reason: t('checkout.address_postal_required'), status: 422 }

  let address: DeliveryAddress | null
  try {
    address = await addressFromRegistry(market, { line, city, postalCode })
  }
  catch {
    return { ok: false as const, reason: t('checkout.address_lookup_unavailable'), status: 503 }
  }

  if (!address)
    return { ok: false as const, reason: t('checkout.address_no_match'), status: 422 }

  const confirmation: Confirmation = { ...address, market, expiresAt: Date.now() + confirmationLifetime }
  const payload = Buffer.from(JSON.stringify(confirmation)).toString('base64url')
  const signature = signConfirmation(payload, buyer, key).toString('base64url')
  return { ok: true as const, address, market, token: `${payload}.${signature}` }
}

export function readConfirmedAddress(token: unknown, identity: BuyerIdentity): Confirmation | null {
  if (typeof token !== 'string' || token.length > 1800 || !/^[\w-]+\.[\w-]{43}$/.test(token))
    return null

  const buyer = buyerKey(identity)
  const key = config.app?.key
  if (!buyer || !key)
    return null

  const [payload, signature] = token.split('.')
  if (!payload || !signature)
    return null
  const supplied = Buffer.from(signature, 'base64url')
  // A token lives thirty minutes, so one signed just before the rename shipped
  // is still in a buyer's open checkout: honour the old context until it expires.
  if (!timingSafeEqual(supplied, signConfirmation(payload, buyer, key)) && !timingSafeEqual(supplied, signConfirmation(payload, buyer, key, LEGACY_CONTEXT)))
    return null

  try {
    const confirmation = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Confirmation
    return confirmation.expiresAt > Date.now() && validAddressPoint(confirmation) ? confirmation : null
  }
  catch {
    return null
  }
}

const CONTEXT = 'tipami:delivery-address:v1'
const LEGACY_CONTEXT = 'smakelo:delivery-address:v1'

function signConfirmation(payload: string, buyer: string, key: string, context = CONTEXT): Buffer {
  return createHmac('sha256', key).update(`${context}:${buyer}:${payload}`).digest()
}

function buyerKey({ userId, visitorToken }: BuyerIdentity): string | null {
  if (userId)
    return `user:${userId}`
  return isVisitorToken(visitorToken) ? `visitor:${visitorToken.toLowerCase()}` : null
}
