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
  },
})
