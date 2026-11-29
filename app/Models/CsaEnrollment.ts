import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** A buyer's plan and delivery choices reserved before opening Stripe Checkout. */
export default defineModel({
  name: 'CsaEnrollment',
  table: 'csa_enrollments',
  traits: { useUuid: true, useTimestamps: true },
  belongsTo: [
    { model: 'CsaPlan', onDelete: 'restrict' },
    { model: 'Customer', onDelete: 'restrict' },
    { model: 'CsaSubscription', onDelete: 'restrict' },
  ],
  indexes: [
    { name: 'csa_enrollments_pending_buyer_plan', columns: ['customer_id', 'csa_plan_id'], unique: true, where: "status = 'pending'" },
    { name: 'csa_enrollments_checkout_unique', columns: ['stripe_checkout_id'], unique: true },
    { name: 'csa_enrollments_provider_subscription_unique', columns: ['stripe_subscription_id'], unique: true },
    { name: 'csa_enrollments_membership_unique', columns: ['csa_subscription_id'], unique: true },
  ],
  attributes: {
    csaPlanId: { required: true, validation: { rule: schema.number().min(1) } },
    customerId: { required: true, validation: { rule: schema.number().min(1) } },
    status: { required: true, default: 'pending', validation: { rule: schema.enum(['pending', 'completed', 'expired']) } },
    planName: { required: true, validation: { rule: schema.string().max(120) } },
    cadence: { required: true, validation: { rule: schema.enum(['weekly', 'biweekly', 'monthly']) } },
    amountCents: { required: true, validation: { rule: schema.number().min(1) } },
    currency: { required: true, validation: { rule: schema.string().max(3) } },
    fulfilment: { required: true, validation: { rule: schema.enum(['pickup', 'delivery']) } },
    deliveryAddress: { nullable: true, validation: { rule: schema.string().max(255) } },
    deliveryLatitude: { nullable: true, validation: { rule: schema.float().min(-90).max(90) } },
    deliveryLongitude: { nullable: true, validation: { rule: schema.float().min(-180).max(180) } },
    note: { nullable: true, validation: { rule: schema.string().max(500) } },
    expiresAt: { required: true, validation: { rule: schema.number().min(1) } },
    stripeCheckoutId: { nullable: true, validation: { rule: schema.string().max(255) } },
    stripeSubscriptionId: { nullable: true, validation: { rule: schema.string().max(255) } },
    csaSubscriptionId: { nullable: true, validation: { rule: schema.number().min(1) } },
    billingOperationId: { nullable: true, validation: { rule: schema.string().max(36) } },
    billingAction: { nullable: true, validation: { rule: schema.enum(['pause', 'resume', 'cancel']) } },
    billingPauseUntil: { nullable: true, validation: { rule: schema.string().max(10) } },
    billingResumesAt: { nullable: true, validation: { rule: schema.number().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
