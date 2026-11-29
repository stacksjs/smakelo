import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'ListingMerge',
  table: 'listing_merges',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },
  belongsTo: [
    { model: 'Business', foreignKey: 'source_business_id', onDelete: 'restrict' },
    { model: 'Business', foreignKey: 'target_business_id', onDelete: 'restrict' },
    { model: 'User', onDelete: 'set null' },
  ],
  indexes: [{ name: 'listing_merges_source_business_unique', columns: ['source_business_id'], unique: true }],
  attributes: {
    sourceBusinessId: { required: true, validation: { rule: schema.number().required().min(1) } },
    targetBusinessId: { required: true, validation: { rule: schema.number().required().min(1) } },
  },
  dashboard: { enabled: false },
} as const)
