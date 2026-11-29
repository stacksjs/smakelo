import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { reconcileShareBillingChanges } from '../Actions/Csa/billing-state'
import { packCsaBoxes } from '../Actions/Csa/boxes'

export default new Job({
  name: 'RollCsaBoxes',
  description: 'Create due farm boxes and resume shares after their pause',
  tries: 2,
  backoff: 120,
  timeout: 60,

  async handle() {
    await reconcileShareBillingChanges()
    const { packed, resumed } = await packCsaBoxes()
    if (packed || resumed)
      log.info(`[job] RollCsaBoxes: ${packed} boxes scheduled, ${resumed} shares resumed`)
  },
})
