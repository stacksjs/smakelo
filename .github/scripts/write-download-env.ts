import { appendFileSync } from 'node:fs'
import { appDownloadUrl, appDownloadVariables } from '../../config/downloads'

export function downloadEnvironment(source: Record<string, string | undefined>): string[] {
  return Object.values(appDownloadVariables).flatMap((name) => {
    if (!source[name]?.trim())
      return []
    const url = appDownloadUrl(source[name])
    if (!url)
      throw new Error(`${name} must be a public HTTPS URL without embedded credentials.`)
    return [`${name}=${JSON.stringify(url)}`]
  })
}

if (import.meta.main) {
  try {
    const lines = downloadEnvironment(process.env)
    if (lines.length > 0)
      appendFileSync('.env', `${lines.join('\n')}\n`)
  }
  catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'Could not write app download configuration.'}`)
    process.exitCode = 1
  }
}
