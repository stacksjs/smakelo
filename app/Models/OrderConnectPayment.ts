import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** The checkout allocation, tender, and reconciled Stripe references for a Connect order. */
export default defineModel({
  name: 'OrderConnectPayment',
  table: 'order_connect_payments',
  traits: { useUuid: true, useTimestamps: true },
  belongsTo: [
    { model: 'Order', onDelete: 'restrict' },
    { model: 'BusinessConnectAccount', onDelete: 'restrict' },
  ],
  indexes: [
    { name: 'order_connect_payments_order_unique', columns: ['order_id'], unique: true },
    { name: 'order_connect_payments_charge_unique', columns: ['stripe_charge_id'], unique: true },
    { name: 'order_connect_payments_transfer_unique', columns: ['stripe_transfer_id'], unique: true },
    { name: 'order_connect_payments_fee_unique', columns: ['stripe_fee_id'], unique: true },
  ],
  attributes: {
    orderId: { required: true, validation: { rule: schema.number().min(1) } },
    businessConnectAccountId: { required: true, validation: { rule: schema.number().min(1) } },
    stripeAccountId: { required: true, validation: { rule: schema.string().max(255) } },
    currency: { required: true, validation: { rule: schema.enum(['usd', 'eur']) } },
    totalCents: { required: true, validation: { rule: schema.number().min(1) } },
    // Both columns are null on older destination charges, which were cash-only.
    cashCents: { nullable: true, validation: { rule: schema.number().min(0) } },
    walletCreditCents: { nullable: true, validation: { rule: schema.number().min(0) } },
    merchantCents: { required: true, validation: { rule: schema.number().min(1) } },
    platformCents: { required: true, validation: { rule: schema.number().min(0) } },
    courierCents: { required: true, validation: { rule: schema.number().min(0) } },
    taxCents: { required: true, validation: { rule: schema.number().min(0) } },
    intentStartedAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    transferFundingCurrency: { nullable: true, validation: { rule: schema.enum(['usd', 'eur']) } },
    transferFundingCents: { nullable: true, validation: { rule: schema.number().min(1) } },
    transferFxQuoteId: { nullable: true, validation: { rule: schema.string().max(255) } },
    transferFxExpiresAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    transferStartedAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    transferState: { nullable: true, validation: { rule: schema.enum(['awaiting_balance', 'awaiting_confirmation', 'review', 'settled']) } },
    stripeChargeId: { nullable: true, validation: { rule: schema.string().max(255) } },
    stripeTransferId: { nullable: true, validation: { rule: schema.string().max(255) } },
    stripeFeeId: { nullable: true, validation: { rule: schema.string().max(255) } },
    reversedAt: { nullable: true, validation: { rule: schema.number().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
