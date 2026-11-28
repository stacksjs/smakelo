import { Job } from '@stacksjs/queue'
import { reconcileOrderCancellation } from '../Actions/Order/refund'

export default new Job({
  name: 'ReconcileDeliveryCancellation',
  description: 'Cancel or refund payments for a cancelled order',
  queue: 'delivery-refunds',
  async handle(payload: { cancellationId: number, attempt: number }) {
    await reconcileOrderCancellation(payload.cancellationId, payload.attempt)
  },
})
