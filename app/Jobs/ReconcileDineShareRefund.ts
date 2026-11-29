import { Job } from '@stacksjs/queue'
import { reconcileDineShareRefund } from '../Actions/Dine/refunds'

export default new Job({
  name: 'ReconcileDineShareRefund',
  description: 'Reconcile a refund for one paid restaurant check share',
  queue: 'dine-refunds',
  async handle(payload: { id: number, check: number, attempt: number, readOnly: boolean }) {
    await reconcileDineShareRefund(payload.id, payload.check, payload.attempt, payload.readOnly)
  },
})
