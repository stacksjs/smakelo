import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'OrderLoyaltyRedemption',
  table: 'order_loyalty_redemptions',
  traits: { useTimestamps: true },
  belongsTo: [{ model: 'Order', onDelete: 'restrict' }],
  attributes: {
    orderId: { required: true, unique: true, validation: { rule: schema.number().min(1) } },
    loyaltyCardId: { required: true, validation: { rule: schema.number().min(1) }, foreignKey: { table: 'loyalty_cards', onDelete: 'restrict' } },
    stampsSpent: { required: true, validation: { rule: schema.number().min(1) } },
    discountCents: { required: true, validation: { rule: schema.number().min(1) } },
    restoredAt: { nullable: true, validation: { rule: schema.timestamp() } },
  },
  dashboard: { enabled: false },
} as const)
