import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'CourierTransfer',
  table: 'courier_transfers',
  traits: { useTimestamps: true },
  belongsTo: [{ model: 'Courier', onDelete: 'restrict' }],
  indexes: [
    { name: 'courier_transfers_request_unique', columns: ['request_id'], unique: true },
    { name: 'courier_transfers_stripe_unique', columns: ['stripe_transfer_id'], unique: true },
    { name: 'courier_transfers_courier_currency_index', columns: ['courier_id', 'currency'] },
    { name: 'courier_transfers_due_index', columns: ['stripe_transfer_id', 'next_reconcile_at'] },
  ],
  attributes: {
    courierId: { required: true, validation: { rule: schema.number().min(1) } },
    requestId: { required: true, validation: { rule: schema.string().max(36) } },
    stripeAccountId: { required: true, validation: { rule: schema.string().max(255) } },
    currency: { required: true, validation: { rule: schema.enum(['usd', 'eur']) } },
    amountCents: { required: true, validation: { rule: schema.number().min(1) } },
    fundingCurrency: { nullable: true, validation: { rule: schema.enum(['usd', 'eur']) } },
    fundingCents: { nullable: true, validation: { rule: schema.number().min(1) } },
    fxQuoteId: { nullable: true, validation: { rule: schema.string().max(255) } },
    fxExpiresAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    startedAt: { nullable: true, validation: { rule: schema.number().min(1) } },
    stripeTransferId: { nullable: true, validation: { rule: schema.string().max(255) } },
    nextReconcileAt: { nullable: true, default: 0, validation: { rule: schema.number().min(0) } },
  },
  dashboard: { enabled: false },
} as const)
