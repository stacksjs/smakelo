import { db } from '@stacksjs/database/runtime'
import { Job } from '@stacksjs/queue'
import { notifyCourierOffer } from '../Actions/Notify/dispatch'

export default new Job({
  name: 'SendCourierOfferPush',
  description: 'Notifies the assigned Android courier while the offer remains pending.',
  queue: 'delivery-offers',
  tries: 1,
  async handle(payload: { offerId: number }) {
    const offer = await db.selectFrom('delivery_offers').select(['id', 'courier_id', 'expires_at'])
      .where('id', '=', payload.offerId).where('status', '=', 'pending')
      .where('expires_at', '>', Math.floor(Date.now() / 1000)).executeTakeFirst()
    if (offer)
      await notifyCourierOffer(offer.courier_id, { offerId: offer.id, expiresAt: offer.expires_at })
  },
})
