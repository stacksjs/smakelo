import FrameworkOrderItem from '@stacksjs/defaults/app/Models/commerce/OrderItem.ts'
import { extendModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default extendModel(FrameworkOrderItem, {
  attributes: {
    productName: {
      type: 'string',
      nullable: true,
      validation: { rule: schema.string().max(100) },
    },

    /** What the buyer thought of this dish: 1 for a thumb up, -1 for a thumb down, null when they did not say. */
    rating: {
      type: 'integer',
      nullable: true,
      validation: { rule: schema.number().min(-1).max(1) },
    },
  },

  dashboard: {
    section: 'commerce',
  },
})
