import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * One order that several people fill.
 *
 * Somebody starts it at a restaurant and shares its link. Everybody who opens
 * the link adds what they want under their own name, and the person who
 * started it checks out once for all of it.
 */
export default defineModel({
  name: 'GroupOrder',
  table: 'group_orders',
  primaryKey: 'id',
  autoIncrement: true,

  belongsTo: [{ model: 'Business', onDelete: 'cascade' }, 'Customer'],

  traits: { useUuid: true, useTimestamps: true, useSeeder: { count: 0 } },

  attributes: {
    /** What the shared link carries. Long and random: it is the invitation. */
    code: {
      order: 1,
      fillable: true,
      required: true,
      unique: true,
      validation: { rule: schema.string().required().max(40) },
    },

    hostName: {
      order: 2,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(80) },
    },

    /** 'open' takes additions, 'locked' is being checked out, 'ordered' is placed, 'cancelled' was abandoned. */
    status: {
      order: 3,
      fillable: true,
      required: true,
      default: 'open',
      validation: { rule: schema.enum(['open', 'locked', 'ordered', 'cancelled']) },
    },
  },

  dashboard: { enabled: false },
} as const)
