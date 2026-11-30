export const KITCHEN_ACTIVE_STATUSES = ['PENDING', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY']

export function isMerchantDelivery(order: { order_type?: unknown, merchant_delivery?: unknown }, businessSelfDelivery: unknown): boolean {
  return order.order_type === 'DELIVERY' && Number(order.merchant_delivery ?? businessSelfDelivery) === 1
}
