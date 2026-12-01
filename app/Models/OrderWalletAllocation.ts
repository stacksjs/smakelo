import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** One order's reservation of funds from one wallet grant. */
export default defineModel({
  name: 'OrderWalletAllocation',
  table: 'order_wallet_allocations',
  belongsTo: [
    { model: 'Order', onDelete: 'restrict' },
    { model: 'StoreCredit', onDelete: 'restrict' },
  ],
  indexes: [
    { name: 'order_wallet_allocations_order_credit_unique', columns: ['order_id', 'store_credit_id'], unique: true },
    { name: 'order_wallet_allocations_credit_index', columns: ['store_credit_id'] },
  ],
  attributes: {
    orderId: { required: true, validation: { rule: schema.number().min(1) } },
    storeCreditId: { required: true, validation: { rule: schema.number().min(1) } },
    amountCents: { required: true, validation: { rule: schema.number().min(1) } },
    capturedAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    releasedAt: { nullable: true, validation: { rule: schema.number().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
