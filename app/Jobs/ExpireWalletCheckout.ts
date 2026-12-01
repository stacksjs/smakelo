import { Job } from '@stacksjs/queue'
import { expireWalletCheckout } from '../Actions/Order/wallet-checkout'

export default new Job({
  name: 'ExpireWalletCheckout',
  description: 'Release expired wallet checkout reservations and reconcile their card payments',
  queue: 'delivery-refunds',
  async handle(payload: { orderId: number }) {
    await expireWalletCheckout(payload.orderId)
  },
})
