import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * Runtime marketplace configuration overrides editable from the Stacks Ops
 * Dashboard or admin API without a redeploy.
 */
export default defineModel({
  name: 'MarketplaceSetting',
  table: 'marketplace_settings',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: true },

  indexes: [
    { name: 'marketplace_settings_key_unique', columns: ['key'], unique: true },
  ],

  attributes: {
    key: {
      order: 1,
      required: true,
      unique: true,
      fillable: true,
      validation: { rule: schema.string().required().max(100) },
    },
    valueJson: {
      order: 2,
      required: true,
      fillable: true,
      default: '{}',
      validation: { rule: schema.string().max(16000) },
    },
  },
} as const)
