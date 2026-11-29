import FrameworkPayment from '@stacksjs/defaults/app/Models/commerce/Payment.ts'
import { extendModel } from '@stacksjs/orm'

export default extendModel(FrameworkPayment, {
  indexes: [
    { name: 'payments_order_id_index', columns: ['order_id'] },
  ],
})
