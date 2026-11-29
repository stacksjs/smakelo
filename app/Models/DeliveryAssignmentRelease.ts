import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'DeliveryAssignmentRelease',
  table: 'delivery_assignment_releases',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },

  belongsTo: [
    { model: 'DeliveryRoute', onDelete: 'restrict' },
    { model: 'DeliveryStop', onDelete: 'restrict' },
    { model: 'DeliveryOffer', onDelete: 'restrict' },
    { model: 'User', onDelete: 'set null' },
  ],

  indexes: [
    { name: 'delivery_assignment_releases_route_unique', columns: ['delivery_route_id'], unique: true },
    { name: 'delivery_assignment_releases_stop_unique', columns: ['delivery_stop_id'], unique: true },
    { name: 'delivery_assignment_releases_offer_unique', columns: ['delivery_offer_id'], unique: true },
  ],

  attributes: {
    reason: { required: true, validation: { rule: schema.string().required().max(240) } },
  },

  dashboard: { enabled: false },
} as const)
