import { Job } from '@stacksjs/queue'
import { reconcileDeliveryCancellation } from '../Actions/Delivery/refund'

export default new Job({
  name: 'ReconcileDeliveryCancellation',
  description: 'Cancel or refund payments for an undeliverable order',
  queue: 'delivery-refunds',
  async handle(payload: { cancellationId: number, attempt: number }) {
    await reconcileDeliveryCancellation(payload.cancellationId, payload.attempt)
  },
})
