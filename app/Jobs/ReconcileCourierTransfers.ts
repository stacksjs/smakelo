import { Job } from '@stacksjs/queue'
import { reconcilePendingCourierTransfers } from '../Actions/Courier/transfer'
import { merchantConnectEnabled } from '../Actions/Payment/merchant-connect'

export default new Job({
  name: 'ReconcileCourierTransfers',
  description: 'Reconcile pending courier transfers with Stripe and record confirmed credits.',
  async handle() {
    if (merchantConnectEnabled())
      await reconcilePendingCourierTransfers()
  },
})
