import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'OrderCancellation',
  // Keep the table name used by existing cancellation records and queued jobs.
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
    source: {
      required: true,
      default: 'delivery',
      validation: { rule: schema.enum(['delivery', 'kitchen', 'checkout']) },
    },
    paymentState: {
      required: true,
      validation: { rule: schema.enum(['none', 'pending', 'refunded', 'review']) },
    },
  },

  dashboard: { enabled: false },
} as const)
