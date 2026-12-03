import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'DemoSeedBatch',
  table: 'demo_seed_batches',
  traits: { useTimestamps: true },
  indexes: [{ name: 'demo_seed_batches_name_unique', columns: ['name'], unique: true }],
  attributes: {
    name: { required: true, validation: { rule: schema.string().max(80) } },
  },
  dashboard: { enabled: false },
} as const)
