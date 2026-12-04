import process from 'node:process'
import { schedule } from '@stacksjs/scheduler'

/**
 * **Scheduler**
 *
 * Define your scheduled tasks here. Jobs, actions, and shell commands
 * can all be scheduled with a fluent, expressive API.
 *
 * @see https://docs.stacksjs.com/scheduling
 */
export default function (): void {
  // The job clocks each farm in its own market and opens packing at 05:00.
  schedule
    .job('RollCsaBoxes')
    .hourly()
    .setTimeZone('UTC')

  // Alert kitchens when a new order has waited more than 4 minutes unacknowledged.
  schedule
    .job('EscalateUnacknowledgedOrders')
    .everyTwoMinutes()
    .setTimeZone('UTC')

  schedule
    .job('ReconcileCourierTransfers')
    .everyMinute()
    .setTimeZone('UTC')

  // Republish daily recurring Rescue Bags and close expired pickup windows.
  schedule
    .job('PublishRecurringSurplusBags')
    .everyThirtyMinutes()
    .setTimeZone('UTC')
}

process.on('SIGINT', () => {
  schedule.gracefulShutdown().then(() => process.exit(0))
})
