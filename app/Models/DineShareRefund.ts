import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** The one full refund allowed for a verified dine-in payment. */
export default defineModel({
  name: 'DineShareRefund',
  table: 'dine_share_refunds',
  traits: { useUuid: true, useTimestamps: true },
  belongsTo: [
    { model: 'DineTabShare', onDelete: 'restrict' },
    { model: 'User', onDelete: 'set null' },
  ],
  indexes: [
    { name: 'dine_share_refunds_share_unique', columns: ['dine_tab_share_id'], unique: true },
    { name: 'dine_share_refunds_provider_unique', columns: ['stripe_refund_id'], unique: true },
  ],
  attributes: {
    dineTabShareId: { required: true, validation: { rule: schema.number().min(1) } },
    userId: { nullable: true, validation: { rule: schema.number().min(1) } },
    state: { required: true, validation: { rule: schema.enum(['pending', 'review', 'refunded']) } },
    reviewReason: { nullable: true, validation: { rule: schema.enum(['ledger', 'payment', 'provider', 'confirmation', 'failed']) } },
    amountCents: { required: true, validation: { rule: schema.number().min(1) } },
    currency: { required: true, validation: { rule: schema.string().max(3) } },
    allocation: { nullable: true, validation: { rule: schema.string() } },
    requestedAt: { required: true, validation: { rule: schema.number().min(1) } },
    checkNumber: { required: true, default: 0, validation: { rule: schema.number().min(0) } },
    stripeRefundId: { nullable: true, validation: { rule: schema.string().max(255) } },
    refundedAt: { nullable: true, validation: { rule: schema.number().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
