import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** The amounts reserved before writing one support reversal to Stripe. */
export default defineModel({
  name: 'OrderWalletTransferReversal',
  table: 'order_wallet_transfer_reversals',
  belongsTo: [{ model: 'OrderConnectPayment', onDelete: 'restrict' }],
  indexes: [
    { name: 'order_wallet_transfer_reversals_issue_unique', columns: ['order_issue_id'], unique: true },
    { name: 'order_wallet_transfer_reversals_payment_index', columns: ['order_connect_payment_id'] },
  ],
  attributes: {
    orderConnectPaymentId: { required: true, validation: { rule: schema.number().min(1) } },
    orderIssueId: { required: true, validation: { rule: schema.number().min(1) } },
    sourceCents: { required: true, validation: { rule: schema.number().min(1) } },
    merchantCents: { required: true, validation: { rule: schema.number().min(1) } },
    walletCents: { required: true, validation: { rule: schema.number().min(0) } },
    stripeRefundId: { nullable: true, validation: { rule: schema.string().max(255) } },
    startedAt: { required: true, validation: { rule: schema.number().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
