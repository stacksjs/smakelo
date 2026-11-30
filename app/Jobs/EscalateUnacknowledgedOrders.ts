import { Job } from '@stacksjs/queue'
import { escalateUnacknowledgedOrders } from '../Actions/Merchant/kitchen-ops'

/**
 * Checks for pending orders that have waited > 4 minutes without kitchen
 * acknowledgement and triggers an urgent merchant alert so orders never stall.
 */
export default new Job({
  name: 'EscalateUnacknowledgedOrders',
  description: 'Escalate pending delivery and pickup orders not acknowledged by the kitchen within 4 minutes.',
  tries: 2,
  backoff: 30,
  async handle() {
    return await escalateUnacknowledgedOrders()
  },
})
