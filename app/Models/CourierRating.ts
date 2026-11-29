import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * What a buyer thought of the courier who brought an order.
 *
 * A thumb and a few words chosen from a short list, once per order. Kept
 * apart from the restaurant's review: a late courier is not the kitchen's
 * fault, and a cold burrito is not the courier's.
 */
export default defineModel({
  name: 'CourierRating',
  table: 'courier_ratings',
  primaryKey: 'id',
  autoIncrement: true,

  belongsTo: [{ model: 'Order', onDelete: 'cascade' }, { model: 'Courier', onDelete: 'cascade' }],

  traits: { useUuid: true, useTimestamps: true, useSeeder: { count: 0 } },

  indexes: [{ name: 'courier_ratings_order_unique', columns: ['order_id'], unique: true }],

  attributes: {
    thumbs: {
      order: 1,
      fillable: true,
      required: true,
      validation: { rule: schema.enum(['up', 'down']).required() },
    },

    /** The words picked from the list, as a JSON array of their keys. */
    tags: {
      order: 2,
      fillable: true,
      default: '[]',
      validation: { rule: schema.string().max(500) },
    },
  },

  dashboard: { enabled: false },
} as const)
