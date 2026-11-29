import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * Where to send an order's Live Activity updates.
 *
 * An iPhone showing an order on its lock screen hands the app a token, and
 * Apple delivers whatever is sent to that token to that one activity. It is
 * kept for as long as the order is live, so the lock screen keeps up with the
 * kitchen and the courier while the app itself is closed.
 */
export default defineModel({
  name: 'OrderActivityToken',
  table: 'order_activity_tokens',
  primaryKey: 'id',
  autoIncrement: true,

  belongsTo: [{ model: 'Order', onDelete: 'cascade' }],

  traits: { useUuid: true, useTimestamps: true, useSeeder: { count: 0 } },

  indexes: [{ name: 'order_activity_tokens_order_token_unique', columns: ['order_id', 'token'], unique: true }],

  attributes: {
    /** The activity's push token, as hex. Rotates, so a newer one replaces it. */
    token: {
      order: 1,
      fillable: true,
      required: true,
      validation: { rule: schema.string().required().max(400) },
    },

    /** The language the buyer was reading, so the lock screen speaks it too. */
    locale: {
      order: 2,
      fillable: true,
      default: 'en',
      validation: { rule: schema.string().max(8) },
    },

    /**
     * What this phone was last told, as the state that was sent. An order
     * changes many times a minute while a courier rides, and most of those
     * changes say nothing new to a lock screen: an unchanged state is not sent
     * again, and one that only moved its minutes goes at Apple's free priority.
     */
    lastState: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().max(4096) },
    },
  },

  dashboard: { enabled: false },
} as const)
