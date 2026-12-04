import { recordLoyaltyStamp } from '../Actions/Loyalty/rewards'
import { qualifyMerchantReferral } from '../Actions/Merchant/referrals'

export interface OrderDeliveredPayload {
  orderId: number
  businessId: number
  customerId?: number
  subtotalCents: number
}

/**
 * Post-delivery domain handler wired into Stacks Events and `advanceOrder`.
 * Awards loyalty punch-card stamps and qualifies B2B restaurant referral bonuses.
 */
export async function handleOrderDelivered(payload: OrderDeliveredPayload): Promise<void> {
  if (payload.customerId) {
    await recordLoyaltyStamp(payload.businessId, payload.customerId, payload.subtotalCents).catch(() => {})
  }
  await qualifyMerchantReferral(payload.businessId, payload.orderId, payload.subtotalCents).catch(() => {})
}

export default handleOrderDelivered
