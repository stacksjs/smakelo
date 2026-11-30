import type { BugHqMonitoringOptions, MonitoringConfig } from '@stacksjs/types'
import process from 'node:process'
import { createDatabaseErrorReporter } from '@stacksjs/database/error-reporter'
import { createBugHqReporter } from '@stacksjs/error-handling/bughq'
import { initializeIntegration, REMOTE_TELEMETRY_ENVIRONMENTS } from '@stacksjs/env'
import services from './services'

const bughq = {
  key: services.bughq.key,
  dsn: process.env.BUGHQ_DSN,
  host: services.bughq.url,
  project: process.env.BUGHQ_PROJECT || services.bughq.project,
  release: process.env.BUGHQ_RELEASE || undefined,
  environments: REMOTE_TELEMETRY_ENVIRONMENTS,
} satisfies BugHqMonitoringOptions

const bughqInitialization = bughq.key || bughq.dsn
  ? initializeIntegration(bughq, ({ environment }) => createBugHqReporter({ ...bughq, environment }))
  : null

const remoteReporter = bughqInitialization?.initialized
  ? bughqInitialization.value
  : null

/**
 * **Monitoring Configuration**
 *
 * Reports runtime errors to the local database and, in staging/production when
 * `BUGHQ_KEY` or `BUGHQ_DSN` is set, to BugHQ (`https://bughq.org`).
 */
export default {
  enabled: true,
  bughq,
  reporters: [createDatabaseErrorReporter(), ...(remoteReporter ? [remoteReporter] : [])],
} satisfies MonitoringConfig
