import type { AnalyticsConfig } from '@stacksjs/types'
import services from './services'

/**
 * **Analytics Configuration**
 *
 * Privacy-first cookieless web and app analytics powered by AnalyticsHQ
 * (`https://analyticshq.org`). Connect via `./buddy hq:connect analyticshq`.
 */
export default {
  driver: 'analyticshq',
  environments: ['production', 'staging'],

  drivers: {
    analyticshq: {
      siteId: services.analyticshq.project || '',
    },
  },
} satisfies AnalyticsConfig
