import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'DeliveryRetry',
  table: 'delivery_retries',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },

  belongsTo: [
    { model: 'DeliveryStop', onDelete: 'cascade' },
    { model: 'DeliveryRoute', onDelete: 'restrict' },
    { model: 'User', onDelete: 'set null' },
  ],

  indexes: [
    { name: 'delivery_retries_failed_stop_unique', columns: ['delivery_stop_id'], unique: true },
  ],

  attributes: {
    confirmation: {
      required: true,
      validation: { rule: schema.enum(['pickup_ready', 'replacement_ready']) },
    },
  },

  dashboard: { enabled: false },
} as const)
