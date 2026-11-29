import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * A change to an order after it was placed, and what it costs.
 *
 * A larger tip, a switch to priority, something added, another address. Each
 * moves the total, and money an order has already been paid for cannot be
 * moved by editing a number: the difference is its own charge, recorded here
 * until it is paid and only then applied to the order and its ledger.
 */
export default defineModel({
  name: 'OrderAdjustment',
  table: 'order_adjustments',
  primaryKey: 'id',
  autoIncrement: true,

  belongsTo: [{ model: 'Order', onDelete: 'cascade' }],

  traits: { useUuid: true, useTimestamps: true, useSeeder: { count: 0 } },

  attributes: {
    kind: {
      order: 1,
      fillable: true,
      required: true,
      validation: { rule: schema.enum(['tip', 'priority', 'items', 'address']).required() },
    },

    /** What the change adds to the total, in cents. */
    amountCents: {
      order: 2,
      fillable: true,
      required: true,
      default: 0,
      validation: { rule: schema.number().min(0) },
    },

    /** The change itself, as JSON: the lines added, the new address, the tip. */
    payload: {
      order: 3,
      fillable: true,
      default: '{}',
      validation: { rule: schema.string().max(8000) },
    },

    status: {
      order: 4,
      fillable: true,
      required: true,
      default: 'pending',
      validation: { rule: schema.enum(['pending', 'paid', 'applied', 'void']) },
    },

    /** The payment provider's reference for the charge, once there is one. */
    paymentReference: {
      order: 5,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(255) },
    },
  },

  dashboard: { enabled: false },
} as const)
