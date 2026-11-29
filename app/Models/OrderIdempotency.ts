import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

export default defineModel({
  name: 'OrderIdempotency',
  table: 'order_idempotency',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    useTimestamps: true,
  },

  dashboard: { enabled: false },

  belongsTo: ['Order'],

  attributes: {
    idempotencyKey: {
      fillable: true,
      unique: true,
      validation: {
        rule: schema.string().required().max(255),
      },
    },
    requestFingerprint: {
      nullable: true,
      hidden: true,
      validation: { rule: schema.string().max(64) },
    },
    receipt: {
      nullable: true,
      hidden: true,
      type: 'text',
    },
    orderId: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.number().required(),
      },
    },
  },
} as const)
