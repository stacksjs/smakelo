import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'DeliveryCancellation',
  table: 'delivery_cancellations',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useUuid: true, useTimestamps: true },

  belongsTo: [
    { model: 'Order', onDelete: 'restrict' },
    { model: 'DeliveryStop', onDelete: 'restrict' },
    { model: 'User', onDelete: 'set null' },
  ],

  indexes: [
    { name: 'delivery_cancellations_order_unique', columns: ['order_id'], unique: true },
    { name: 'delivery_cancellations_stop_unique', columns: ['delivery_stop_id'], unique: true },
  ],

  attributes: {
    paymentState: {
      required: true,
      validation: { rule: schema.enum(['none', 'pending', 'refunded', 'review']) },
    },
  },

  dashboard: { enabled: false },
} as const)
