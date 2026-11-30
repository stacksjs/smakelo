import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'BusinessConnectAccount',
  table: 'business_connect_accounts',
  primaryKey: 'id',
  autoIncrement: true,
  belongsTo: [{ model: 'Business', onDelete: 'restrict' }],
  indexes: [
    { name: 'business_connect_accounts_business_unique', columns: ['business_id'], unique: true },
    { name: 'business_connect_accounts_stripe_account_unique', columns: ['stripe_account_id'], unique: true },
  ],
  traits: { useUuid: true, useTimestamps: true },
  attributes: {
    businessId: { required: true, validation: { rule: schema.number().min(1) } },
    country: { required: true, validation: { rule: schema.enum(['US', 'DE']) } },
    stripeAccountId: { nullable: true, validation: { rule: schema.string().max(255) } },
    onboardingContactEmail: { nullable: true, hidden: true, validation: { rule: schema.string().email() } },
  },
  dashboard: { enabled: false },
} as const)
