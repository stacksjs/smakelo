import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'MerchantReferral',
  table: 'merchant_referrals',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useUuid: true },

  attributes: {
    referrerBusinessId: {
      order: 1,
      required: true,
      fillable: true,
      validation: { rule: schema.number().min(1) },
    },
    code: {
      order: 2,
      required: true,
      unique: true,
      fillable: true,
      validation: { rule: schema.string().required().max(64) },
    },
    referredBusinessName: {
      order: 3,
      required: true,
      fillable: true,
      default: '',
      validation: { rule: schema.string().max(140) },
    },
    referredBusinessId: {
      order: 4,
      fillable: true,
      validation: { rule: schema.number().min(1) },
    },
    bonusCents: {
      order: 5,
      required: true,
      fillable: true,
      default: 5000,
      validation: { rule: schema.number().min(0) },
    },
    currency: {
      order: 6,
      required: true,
      fillable: true,
      default: 'usd',
      validation: { rule: schema.string().max(8) },
    },
    status: {
      order: 7,
      required: true,
      fillable: true,
      default: 'open',
      validation: { rule: schema.enum(['open', 'pending', 'qualified', 'paid']) },
    },
    qualifiedOrderId: {
      order: 8,
      fillable: true,
      validation: { rule: schema.number().min(1) },
    },
    qualifiedAt: {
      order: 9,
      fillable: true,
      validation: { rule: schema.string().max(64) },
    },
    ledgerCreditedAt: {
      order: 10,
      fillable: true,
      validation: { rule: schema.string().max(64) },
    },
  },
} as const)
