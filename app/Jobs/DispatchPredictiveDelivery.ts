import { Job } from '@stacksjs/queue'
import { offerPredictiveDelivery } from '../Actions/Delivery/predictive-dispatch'

export default new Job({
  name: 'DispatchPredictiveDelivery',
  description: 'Dispatches a courier offer ahead of kitchen completion so pickup aligns with prep time.',
  queue: 'delivery-offers',
  tries: 3,
  backoff: [5, 15, 30],

  async handle(payload: { orderId?: number } = {}) {
    if (Number.isSafeInteger(payload.orderId) && Number(payload.orderId) > 0)
      await offerPredictiveDelivery(Number(payload.orderId))
  },
})
