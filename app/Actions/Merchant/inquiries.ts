import { db } from '@stacksjs/database/runtime'
import { recordPartnerReferralCodeUse } from './referrals'

export interface PartnerInquiryInput {
  businessName?: unknown
  businessType?: unknown
  city?: unknown
  contactName?: unknown
  contactEmail?: unknown
  monthlyOrders?: unknown
  referralCode?: unknown
  notes?: unknown
}

export type PartnerInquiryResult =
  | { ok: true, inquiry: { id: number, businessName: string, status: string, referralMatched: boolean } }
  | { ok: false, reason: string, status: 422 }

const ALLOWED_TYPES = new Set(['restaurant', 'cafe', 'bakery', 'bar', 'home_kitchen', 'farm', 'grocery'])

export async function submitPartnerInquiry(input: PartnerInquiryInput): Promise<PartnerInquiryResult> {
  const businessName = String(input.businessName ?? '').trim().slice(0, 140)
  const rawType = String(input.businessType ?? 'restaurant').trim().toLowerCase()
  const businessType = ALLOWED_TYPES.has(rawType) ? rawType : 'restaurant'
  const city = String(input.city ?? '').trim().slice(0, 100)
  const contactName = String(input.contactName ?? '').trim().slice(0, 120)
  const contactEmail = String(input.contactEmail ?? '').trim().toLowerCase().slice(0, 200)
  const monthlyOrders = Math.max(0, Math.min(100000, Math.round(Number(input.monthlyOrders ?? 0) || 0)))
  const referralCode = String(input.referralCode ?? '').trim().toUpperCase().slice(0, 48)
  const notes = String(input.notes ?? '').trim().slice(0, 1200)

  if (businessName.length < 2)
    return { ok: false, reason: 'Please enter your kitchen or business name.', status: 422 }
  if (contactName.length < 2)
    return { ok: false, reason: 'Please enter a contact name.', status: 422 }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contactEmail))
    return { ok: false, reason: 'Please enter a valid email address.', status: 422 }

  await db.unsafe(
    `INSERT INTO partner_inquiries (business_name, business_type, city, contact_name, contact_email, monthly_orders, referral_code, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [businessName, businessType, city, contactName, contactEmail, monthlyOrders, referralCode, notes],
  ).execute()

  const inserted = await db.unsafe('SELECT last_insert_rowid() AS id').execute() as unknown as Array<Record<string, unknown>>
  const id = Number(inserted[0]?.id ?? 0)

  const referralMatched = referralCode
    ? await recordPartnerReferralCodeUse(referralCode, businessName).catch(() => false)
    : false

  return {
    ok: true,
    inquiry: { id, businessName, status: 'new', referralMatched },
  }
}
