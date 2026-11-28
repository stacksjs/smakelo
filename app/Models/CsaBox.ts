import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** A scheduled share box. Its order owns the fulfilment state. */
export default defineModel({
  name: 'CsaBox',
  table: 'csa_boxes',
  primaryKey: 'id',
  autoIncrement: true,

  traits: { useUuid: true, useTimestamps: true },

  belongsTo: [
    { model: 'CsaSubscription', onDelete: 'restrict' },
    { model: 'Order', onDelete: 'restrict' },
  ],

  indexes: [
    { name: 'csa_boxes_subscription_date_unique', columns: ['csa_subscription_id', 'packing_date'], unique: true },
    { name: 'csa_boxes_order_unique', columns: ['order_id'], unique: true },
  ],

  attributes: {
    packingDate: { required: true, validation: { rule: schema.string().max(10) } },
    planName: { required: true, validation: { rule: schema.string().max(120) } },
    feeds: { validation: { rule: schema.string().max(120) } },
    cadence: { required: true, validation: { rule: schema.enum(['weekly', 'biweekly', 'monthly']) } },
    completedAt: { validation: { rule: schema.timestamp() } },
  },

  dashboard: { enabled: false },
} as const)
