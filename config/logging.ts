import type { LogHqLoggingOptions, LoggingConfig } from '@stacksjs/types'
import process from 'node:process'
import { initializeIntegration, REMOTE_TELEMETRY_ENVIRONMENTS } from '@stacksjs/env'
import { createLogHqTransport } from '@stacksjs/logging/loghq'
import { storagePath } from '@stacksjs/path'
import services from './services'

const loghq = {
  key: services.loghq.key,
  baseUrl: services.loghq.url,
  project: process.env.LOGHQ_PROJECT || process.env.APP_NAME || 'Tipami',
  level: 'info',
  environments: REMOTE_TELEMETRY_ENVIRONMENTS,
} satisfies LogHqLoggingOptions

const loghqInitialization = loghq.key
  ? initializeIntegration(loghq, ({ environment }) => createLogHqTransport({ ...loghq, environment }))
  : null

const remoteTransport = loghqInitialization?.initialized
  ? loghqInitialization.value
  : null

/**
 * **Logging Configuration**
 *
 * Ships structured logs to LogHQ (`https://loghq.org`) in staging and
 * production whenever `LOGHQ_KEY` is configured via `./buddy hq:connect loghq`.
 */
export const loggingConfig = {
  logsPath: storagePath('logs/stacks.log'),
  deploymentsPath: storagePath('logs/deployments.log'),
  loghq,
  transports: remoteTransport ? [remoteTransport] : [],
} satisfies LoggingConfig

export default loggingConfig
