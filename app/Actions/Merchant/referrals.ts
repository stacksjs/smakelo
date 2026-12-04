import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { getMarketplaceConfig } from '../Config/marketplace'

/**
 * Restaurant-to-Restaurant Referral Program ("Empfehlungsprogramm").
 *
 * A partner kitchen shares its unique code with another local restaurant.
 * Once the referred restaurant joins Tipami and completes its first order,
 * both sides earn a configurable bonus booked into `ledger_entries`.
 */

export const DEFAULT_MERCHANT_REFERRAL_BONUS_CENTS = 5000

async function configuredBonusCents(currency: string): Promise<number> {
  const cfg = await getMarketplaceConfig()
  const key = currency.toLowerCase()
  return Number(cfg.referrals.merchantBonusCents[key] ?? cfg.referrals.merchantBonusCents.usd ?? DEFAULT_MERCHANT_REFERRAL_BONUS_CENTS)
}

export interface MerchantReferralItem {
  id: number
  code: string
  referredBusinessName: string
  referredBusinessId: number | null
  bonusCents: number
  currency: string
  status: 'open' | 'pending' | 'qualified' | 'paid'
  qualifiedOrderId: number | null
  createdAt: string
  qualifiedAt: string | null
}

export interface MerchantReferralSummary {
  businessSlug: string
  businessName: string
  shareCode: string
  bonusCents: number
  currency: string
  qualifiedCount: number
  totalEarnedCents: number
  referrals: MerchantReferralItem[]
}

function makeCode(slug: string): string {
  const prefix = slug
    .replace(/[^a-z0-9]/gi, '')
    .toUpperCase()
    .slice(0, 6) || 'KITCHEN'
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 4).toUpperCase()
  return `TIPAMI-${prefix}-${suffix}`
}

async function resolveBusiness(slug: string): Promise<{ id: number, slug: string, name: string, currency: string } | null> {
  const rows = await db.unsafe(`
    SELECT b.id, b.slug, b.name, COALESCE(m.currency, 'usd') AS currency
    FROM businesses b
    LEFT JOIN markets m ON m.id = b.market_id
    WHERE b.slug = ? AND b.deleted_at IS NULL
    LIMIT 1
  `, [slug]).execute() as unknown as Array<Record<string, unknown>>
  const row = rows[0]
  if (!row)
    return null
  return {
    id: Number(row.id),
    slug: String(row.slug),
    name: String(row.name),
    currency: String(row.currency ?? 'usd').toLowerCase(),
  }
}

export async function merchantReferralSummary(businessSlug: string): Promise<MerchantReferralSummary | null> {
  const biz = await resolveBusiness(businessSlug)
  if (!biz)
    return null

  let rows = await db.unsafe(`
    SELECT *
    FROM merchant_referrals
    WHERE referrer_business_id = ?
    ORDER BY id DESC
  `, [biz.id]).execute() as unknown as Array<Record<string, unknown>>

  let openRow = rows.find(r => String(r.status) === 'open')
  const bonusCents = await configuredBonusCents(biz.currency)
  if (!openRow) {
    const code = makeCode(biz.slug)
    await db.unsafe(`
      INSERT INTO merchant_referrals
        (uuid, referrer_business_id, code, referred_business_name, bonus_cents, currency, status)
      VALUES (?, ?, ?, '', ?, ?, 'open')
    `, [crypto.randomUUID(), biz.id, code, bonusCents, biz.currency]).execute()

    rows = await db.unsafe(`
      SELECT *
      FROM merchant_referrals
      WHERE referrer_business_id = ?
      ORDER BY id DESC
    `, [biz.id]).execute() as unknown as Array<Record<string, unknown>>
    openRow = rows.find(r => String(r.status) === 'open')
  }

  const invites = rows
    .filter(r => String(r.status) !== 'open')
    .map(r => ({
      id: Number(r.id),
      code: String(r.code),
      referredBusinessName: String(r.referred_business_name ?? ''),
      referredBusinessId: r.referred_business_id == null ? null : Number(r.referred_business_id),
      bonusCents: Number(r.bonus_cents ?? DEFAULT_MERCHANT_REFERRAL_BONUS_CENTS),
      currency: String(r.currency ?? biz.currency).toLowerCase(),
      status: String(r.status ?? 'pending') as MerchantReferralItem['status'],
      qualifiedOrderId: r.qualified_order_id == null ? null : Number(r.qualified_order_id),
      createdAt: String(r.created_at ?? ''),
      qualifiedAt: r.qualified_at ? String(r.qualified_at) : null,
    }))

  const qualified = invites.filter(i => i.status === 'qualified' || i.status === 'paid')
  const totalEarnedCents = qualified.reduce((sum, i) => sum + i.bonusCents, 0)

  return {
    businessSlug: biz.slug,
    businessName: biz.name,
    shareCode: String(openRow?.code ?? makeCode(biz.slug)),
    bonusCents: Number(openRow?.bonus_cents ?? DEFAULT_MERCHANT_REFERRAL_BONUS_CENTS),
    currency: biz.currency,
    qualifiedCount: qualified.length,
    totalEarnedCents,
    referrals: invites,
  }
}

export async function inviteReferredRestaurant(
  businessSlug: string,
  input: { referredBusinessName?: unknown, referredBusinessId?: unknown },
): Promise<{ ok: true, referral: MerchantReferralItem } | { ok: false, status: 404 | 422, reason: string }> {
  const biz = await resolveBusiness(businessSlug)
  if (!biz)
    return { ok: false, status: 404, reason: 'Business not found.' }

  const referredBusinessName = String(input.referredBusinessName ?? '').trim().slice(0, 140)
  if (referredBusinessName.length < 2)
    return { ok: false, status: 422, reason: 'Enter the name of the restaurant you are recommending.' }

  const referredBusinessId = input.referredBusinessId && Number(input.referredBusinessId) > 0
    ? Number(input.referredBusinessId)
    : null

  const code = makeCode(biz.slug)
  const bonusCents = await configuredBonusCents(biz.currency)
  await db.unsafe(`
    INSERT INTO merchant_referrals
      (uuid, referrer_business_id, code, referred_business_name, referred_business_id, bonus_cents, currency, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
  `, [
    crypto.randomUUID(),
    biz.id,
    code,
    referredBusinessName,
    referredBusinessId,
    bonusCents,
    biz.currency,
  ]).execute()

  const inserted = await db.unsafe('SELECT * FROM merchant_referrals WHERE code = ? LIMIT 1', [code]).execute() as unknown as Array<Record<string, unknown>>
  const row = inserted[0]!
  return {
    ok: true,
    referral: {
      id: Number(row.id),
      code: String(row.code),
      referredBusinessName: String(row.referred_business_name ?? ''),
      referredBusinessId: row.referred_business_id == null ? null : Number(row.referred_business_id),
      bonusCents: Number(row.bonus_cents ?? DEFAULT_MERCHANT_REFERRAL_BONUS_CENTS),
      currency: String(row.currency ?? biz.currency),
      status: 'pending',
      qualifiedOrderId: null,
      createdAt: String(row.created_at ?? ''),
      qualifiedAt: null,
    },
  }
}

export async function recordPartnerReferralCodeUse(referralCode: string, referredBusinessName: string): Promise<boolean> {
  const clean = referralCode.trim().toUpperCase()
  if (!clean)
    return false

  const rows = await db.unsafe(
    'SELECT id, referrer_business_id, bonus_cents, currency, status FROM merchant_referrals WHERE UPPER(code) = ? LIMIT 1',
    [clean],
  ).execute() as unknown as Array<Record<string, unknown>>
  const source = rows[0]
  if (!source)
    return false

  if (String(source.status) === 'open') {
    const inviteCode = `${clean}-${crypto.randomUUID().replaceAll('-', '').slice(0, 4).toUpperCase()}`
    await db.unsafe(`
      INSERT INTO merchant_referrals
        (uuid, referrer_business_id, code, referred_business_name, bonus_cents, currency, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')
    `, [
      crypto.randomUUID(),
      Number(source.referrer_business_id),
      inviteCode,
      referredBusinessName.trim().slice(0, 140),
      Number(source.bonus_cents ?? DEFAULT_MERCHANT_REFERRAL_BONUS_CENTS),
      String(source.currency ?? 'usd'),
    ]).execute()
    return true
  }

  return false
}

/**
 * Qualify a pending restaurant referral once the referred restaurant completes
 * its first order on Tipami, unlocking the dual-sided bonus and optionally
 * posting real `ledger_entries` adjustments for both kitchens.
 */
export async function qualifyMerchantReferral(
  referredBusinessId: number,
  firstOrderId: number,
  firstOrderSubtotalCents = 0,
): Promise<{ qualified: boolean, bonusCents: number, ledgerCredited: boolean, referralId?: number }> {
  if (!Number.isSafeInteger(referredBusinessId) || referredBusinessId < 1)
    return { qualified: false, bonusCents: 0, ledgerCredited: false }

  const cfg = await getMarketplaceConfig()
  if (!cfg.features.merchantReferrals)
    return { qualified: false, bonusCents: 0, ledgerCredited: false }
  if (cfg.referrals.merchantMinFirstOrderCents > 0 && firstOrderSubtotalCents > 0 && firstOrderSubtotalCents < cfg.referrals.merchantMinFirstOrderCents)
    return { qualified: false, bonusCents: 0, ledgerCredited: false }

  return await db.transaction(async () => {
    const rows = await db.unsafe(`
      SELECT id, referrer_business_id, referred_business_id, code, bonus_cents, currency
      FROM merchant_referrals
      WHERE referred_business_id = ?
        AND status = 'pending'
      ORDER BY id ASC
      LIMIT 1
    `, [referredBusinessId]).execute() as unknown as Array<Record<string, unknown>>

    const row = rows[0]
    if (!row || Number(row.referrer_business_id) === referredBusinessId)
      return { qualified: false, bonusCents: 0, ledgerCredited: false }

    const now = new Date().toISOString()
    const bonusCents = Number(row.bonus_cents ?? DEFAULT_MERCHANT_REFERRAL_BONUS_CENTS)
    const currency = String(row.currency ?? 'usd').toLowerCase()
    const code = String(row.code ?? '')

    let ledgerCredited = false
    if (cfg.referrals.autoCreditLedger && bonusCents > 0) {
      const orderExists = await db.unsafe('SELECT id FROM orders WHERE id = ? LIMIT 1', [firstOrderId]).execute() as unknown as Array<{ id: number }>
      const ledgerOrderId = orderExists[0] ? firstOrderId : null
      for (const targetBusinessId of [Number(row.referrer_business_id), referredBusinessId]) {
        const label = targetBusinessId === Number(row.referrer_business_id)
          ? `Restaurant referral bonus (${code})`
          : `Welcome restaurant referral bonus (${code})`
        await db.unsafe(`
          INSERT INTO ledger_entries
            (uuid, order_id, party_type, party_id, kind, amount_cents, currency, description, created_at, updated_at)
          VALUES (?, ?, 'business', ?, 'adjustment', ?, ?, ?, ?, ?)
        `, [
          crypto.randomUUID(),
          ledgerOrderId,
          targetBusinessId,
          bonusCents,
          currency,
          label,
          now,
          now,
        ]).execute()
      }
      ledgerCredited = true
    }

    await db.unsafe(`
      UPDATE merchant_referrals
      SET status = 'qualified',
          qualified_order_id = ?,
          qualified_at = ?,
          ledger_credited_at = ?
      WHERE id = ?
    `, [firstOrderId, now, ledgerCredited ? now : null, Number(row.id)]).execute()

    return {
      qualified: true,
      bonusCents,
      ledgerCredited,
      referralId: Number(row.id),
    }
  }, sqliteWriteOptions())
}
