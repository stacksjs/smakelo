import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'MenuAvailability',
  table: 'menu_availabilities',
  primaryKey: 'id',
  autoIncrement: true,

  belongsTo: [
    { model: 'Business', onDelete: 'cascade' },
    { model: 'Product', onDelete: 'cascade' },
    { model: 'Category', onDelete: 'cascade' },
  ],

  indexes: [
    { name: 'menu_availabilities_product_unique', columns: ['business_id', 'product_id'], unique: true },
    { name: 'menu_availabilities_category_unique', columns: ['business_id', 'category_id'], unique: true },
  ],

  attributes: {
    businessId: { required: true, validation: { rule: schema.number().required().min(1) } },
    productId: { nullable: true, validation: { rule: schema.number().min(1) } },
    categoryId: { nullable: true, validation: { rule: schema.number().min(1) } },
    windows: { type: 'string', required: true },
  },

  dashboard: { enabled: false },
} as const)
