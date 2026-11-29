import FrameworkCategory from '@stacksjs/defaults/app/Models/commerce/Category.ts'
import { extendModel } from '@stacksjs/orm'

export default extendModel(FrameworkCategory, {
  belongsTo: ['Business'],
  traits: {
    useApi: {
      uri: 'product-categories',
      middleware: { read: ['auth', 'role:admin'], write: ['auth', 'role:admin'] },
    },
  },
})
