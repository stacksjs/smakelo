import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'StoreCredit',
  table: 'store_credits',
  indexes: [{ name: 'store_credits_customer_idx', columns: ['customer_id', 'currency'] }],
  attributes: {
    uuid: { required: true, unique: true, validation: { rule: schema.string() } },
    customerId: { required: true, validation: { rule: schema.number().min(1) }, foreignKey: { table: 'customers', onDelete: 'restrict' } },
    businessId: { nullable: true, validation: { rule: schema.number().min(1) }, foreignKey: { table: 'businesses', onDelete: 'restrict' } },
    amountCents: { required: true, validation: { rule: schema.number() } },
    currency: { required: true, default: 'usd', validation: { rule: schema.string() } },
    reason: { required: true, default: '', validation: { rule: schema.string() } },
    orderId: { nullable: true, validation: { rule: schema.number().min(1) }, foreignKey: { table: 'orders', onDelete: 'restrict' } },
    expiresAt: { nullable: true, validation: { rule: schema.timestamp() } },
    createdAt: { nullable: true, default: 'CURRENT_TIMESTAMP', validation: { rule: schema.timestamp() } },
  },
  dashboard: { enabled: false },
} as const)
