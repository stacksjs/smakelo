import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** Credit returned to one original wallet grant by an approved support refund. */
export default defineModel({
  name: 'OrderWalletRestoration',
  table: 'order_wallet_restorations',
  belongsTo: [{ model: 'OrderWalletAllocation', onDelete: 'restrict' }],
  indexes: [
    { name: 'order_wallet_restorations_allocation_issue_unique', columns: ['order_wallet_allocation_id', 'order_issue_id'], unique: true },
    { name: 'order_wallet_restorations_issue_index', columns: ['order_issue_id'] },
  ],
  attributes: {
    orderWalletAllocationId: { required: true, validation: { rule: schema.number().min(1) } },
    orderIssueId: { required: true, validation: { rule: schema.number().min(1) } },
    amountCents: { required: true, validation: { rule: schema.number().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
