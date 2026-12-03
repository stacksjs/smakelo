import FrameworkPayment from '@stacksjs/defaults/app/Models/commerce/Payment.ts'
import { extendModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default extendModel(FrameworkPayment, {
  attributes: {
    // When Tipami first verified the captured amount with the provider.
    providerCapturedAt: { nullable: true, validation: { rule: schema.number().min(1) } },
  },
  indexes: [
    { name: 'payments_order_id_index', columns: ['order_id'] },
  ],
})
