import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** A verified Stripe payment that can authorize one scheduled share box. */
export default defineModel({
  name: 'CsaInvoice',
  table: 'csa_invoices',
  traits: { useUuid: true, useTimestamps: true },
  belongsTo: [
    { model: 'CsaSubscription', onDelete: 'restrict' },
    { model: 'CsaBox', onDelete: 'restrict' },
  ],
  indexes: [
    { name: 'csa_invoices_stripe_invoice_unique', columns: ['stripe_invoice_id'], unique: true },
    { name: 'csa_invoices_membership_period_unique', columns: ['csa_subscription_id', 'period_start'], unique: true },
    { name: 'csa_invoices_box_unique', columns: ['csa_box_id'], unique: true },
  ],
  attributes: {
    csaSubscriptionId: { required: true, validation: { rule: schema.number().min(1) } },
    csaBoxId: { nullable: true, validation: { rule: schema.number().min(1) } },
    stripeInvoiceId: { required: true, validation: { rule: schema.string().max(255) } },
    amountCents: { required: true, validation: { rule: schema.number().min(1) } },
    currency: { required: true, validation: { rule: schema.string().max(3) } },
    periodStart: { required: true, validation: { rule: schema.number().min(1) } },
    periodEnd: { required: true, validation: { rule: schema.number().min(1) } },
    paidAt: { required: true, validation: { rule: schema.number().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
