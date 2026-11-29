import FrameworkCategory from '@stacksjs/defaults/app/Models/commerce/Category.ts'
import { extendModel } from '@stacksjs/orm'

export default extendModel(FrameworkCategory, {
  belongsTo: ['Business'],
  traits: {
    useApi: { middleware: { read: [], write: ['auth', 'role:admin'] } },
  },
})
