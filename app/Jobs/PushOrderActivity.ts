import { Job } from '@stacksjs/queue'
import { pushOrderActivity } from '../Actions/Order/activity-push'
import { sendToApple } from '../Actions/Order/activity-sender'

export default new Job({
  name: 'PushOrderActivity',
  description: 'Tell the phones following an order on their lock screen where it is now',
  queue: 'order-activity',
  async handle(payload: { orderId: number }) {
    await pushOrderActivity(payload.orderId, sendToApple)
  },
})
