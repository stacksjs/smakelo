import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'
import { syncRecurringSurplusBags } from '../Actions/Business/surplus-schedule'

export default new Job({
  name: 'PublishRecurringSurplusBags',
  description: 'Republish scheduled daily rescue bags and close expired pickup windows',
  tries: 2,
  backoff: 60,
  timeout: 60,

  async handle() {
    const { republished, expired } = await syncRecurringSurplusBags()
    if (republished || expired)
      log.info(`[job] PublishRecurringSurplusBags: ${republished} republished, ${expired} expired`)
  },
})
