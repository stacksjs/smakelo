import { createPrivateKey } from 'node:crypto'
import { appendFileSync } from 'node:fs'

export function socialEnvironment(source: Record<string, string | undefined>): string[] {
  const lines: string[] = []
  const domain = source.APP_DOMAIN ?? ''
  const google = {
    GOOGLE_CLIENT_ID: source.GOOGLE_CLIENT_ID ?? '',
    GOOGLE_CLIENT_SECRET: source.GOOGLE_CLIENT_SECRET ?? '',
  }
  const apple = {
    APPLE_CLIENT_ID: source.APPLE_CLIENT_ID ?? '',
    APPLE_TEAM_ID: source.APPLE_TEAM_ID ?? '',
    APPLE_KEY_ID: source.APPLE_KEY_ID ?? '',
  }
  const appleKey = source.APPLE_PRIVATE_KEY ?? ''
  const token = /^[\w.-]+$/
  const configured = (values: Record<string, string>) => Object.values(values).some(Boolean)

  if (configured(google) || configured(apple) || appleKey) {
    if (!/^[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(domain))
      throw new Error('Social sign-in requires the canonical APP_DOMAIN.')
  }

  if (configured(google)) {
    if (!Object.values(google).every(value => token.test(value)))
      throw new Error('Set both Google OAuth secrets on the deployment environment.')

    lines.push(...Object.entries(google).map(([name, value]) => `${name}=${value}`))
    lines.push(`GOOGLE_REDIRECT_URL=https://${domain}/auth/google/callback`)
  }

  if (configured(apple) || appleKey) {
    if (!Object.values(apple).every(value => token.test(value)) || !appleKey)
      throw new Error('Set all four Sign in with Apple secrets on the deployment environment.')

    const pem = appleKey.trim().replace(/\\n/g, '\n').replace(/\r\n/g, '\n')
    try {
      if (!/^-----BEGIN PRIVATE KEY-----\n(?:[A-Za-z0-9+/=]+\n)+-----END PRIVATE KEY-----$/.test(pem)
        || createPrivateKey(pem).asymmetricKeyDetails?.namedCurve !== 'prime256v1')
        throw new Error('Expected a P-256 private key.')
    }
    catch {
      throw new Error('APPLE_PRIVATE_KEY must contain the Sign in with Apple P-256 .p8 private key.')
    }

    lines.push(...Object.entries(apple).map(([name, value]) => `${name}=${value}`))
    lines.push(`APPLE_PRIVATE_KEY=${pem.replaceAll('\n', '\\n')}`)
    lines.push(`APPLE_REDIRECT_URL=https://${domain}/auth/apple/callback`)
  }

  return lines
}

if (import.meta.main) {
  try {
    const lines = socialEnvironment(process.env)
    if (lines.length > 0)
      appendFileSync('.env', `${lines.join('\n')}\n`)
    if (process.env.GITHUB_OUTPUT) {
      const google = lines.some(line => line.startsWith('GOOGLE_REDIRECT_URL='))
      const apple = lines.some(line => line.startsWith('APPLE_REDIRECT_URL='))
      appendFileSync(process.env.GITHUB_OUTPUT, `oauth_google=${google}\noauth_apple=${apple}\n`)
    }
  }
  catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : 'Could not write social sign-in configuration.'}`)
    process.exitCode = 1
  }
}
