import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * A photograph attached to an order.
 *
 * Three kinds, seen by different people: `dropoff` is the courier's proof of
 * where they left it, for the buyer; `instruction` is the buyer showing the
 * courier which door; `dish` is the buyer's picture of the food, which becomes
 * public only with a published review. The file itself lives in storage, with
 * its location metadata removed before it is kept.
 */
export default defineModel({
  name: 'OrderPhoto',
  table: 'order_photos',
  primaryKey: 'id',
  autoIncrement: true,

  belongsTo: [{ model: 'Order', onDelete: 'cascade' }],

  traits: { useUuid: true, useTimestamps: true, useSeeder: { count: 0 } },

  attributes: {
    kind: {
      order: 1,
      fillable: true,
      required: true,
      validation: { rule: schema.enum(['dropoff', 'instruction', 'dish']).required() },
    },

    /** Who added it. */
    uploader: {
      order: 2,
      fillable: true,
      required: true,
      validation: { rule: schema.enum(['buyer', 'courier']).required() },
    },

    /** Where the stored file is, relative to the storage root. Never a URL a browser can guess. */
    path: {
      order: 3,
      fillable: true,
      required: true,
      validation: { rule: schema.string().required().max(255) },
    },

    mime: {
      order: 4,
      fillable: true,
      required: true,
      validation: { rule: schema.string().required().max(40) },
    },

    bytes: {
      order: 5,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().min(0) },
    },

    width: {
      order: 6,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().min(0) },
    },

    height: {
      order: 7,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().min(0) },
    },
  },

  dashboard: { enabled: false },
} as const)
