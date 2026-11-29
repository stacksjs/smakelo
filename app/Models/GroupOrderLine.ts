import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * What one person added to a group order.
 *
 * A dish, how many, and the options chosen, under the name they gave. Priced
 * from the menu when the order is placed, like any other line, never from
 * what the request says it costs.
 */
export default defineModel({
  name: 'GroupOrderLine',
  table: 'group_order_lines',
  primaryKey: 'id',
  autoIncrement: true,

  belongsTo: [{ model: 'GroupOrder', onDelete: 'cascade' }, 'Product'],

  traits: { useUuid: true, useTimestamps: true, useSeeder: { count: 0 } },

  attributes: {
    memberName: {
      order: 1,
      fillable: true,
      required: true,
      validation: { rule: schema.string().required().max(80) },
    },

    /** Which browser added it, so only that person can change or remove it. */
    memberKey: {
      order: 2,
      fillable: true,
      required: true,
      validation: { rule: schema.string().required().max(80) },
    },

    quantity: {
      order: 3,
      fillable: true,
      required: true,
      default: 1,
      validation: { rule: schema.number().min(1).max(50) },
    },

    /** The chosen option ids, as a JSON array. */
    modifierIds: {
      order: 4,
      fillable: true,
      default: '[]',
      validation: { rule: schema.string().max(500) },
    },

    notes: {
      order: 5,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(300) },
    },
  },

  dashboard: { enabled: false },
} as const)
