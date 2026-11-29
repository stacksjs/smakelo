import process from 'node:process'
import type { MobileConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'
import site from './site'

const appUrl = env.APP_URL || 'https://tipami.org'
const androidGoogleServices = process.env.ANDROID_GOOGLE_SERVICES_FILE || undefined
const origin = /^https?:\/\//.test(appUrl) ? appUrl : `https://${appUrl}`

// Start in the storefront and let the shared STX navigation handle the rest.
const tipamiShell = {
  renderer: 'web' as const,
  appName: site.name,
  appIcon: 'public/images/logos/tipami-app.png',
  splash: { logo: 'public/images/logos/tipami.svg' },
  url: new URL('/', origin).href,
  fallbackWebAssets: 'public/offline',
  darkMode: true,
  backgroundColor: '#faf9f7',
  backgroundColorDark: '#0c0b0a',
  capabilities: {
    geolocation: true,
    backgroundLocation: true,
    keepAwake: true,
    pushNotifications: true,
    secureStorage: true,
    haptics: true,
  },
}

export default {
  ios: {
    ...tipamiShell,
    // Keep the existing application identity and WebView data on upgrade.
    bundleId: 'com.smakelo.courier',
    version: '0.1.0',
    buildNumber: '1',
    deploymentTarget: '16.0',
    orientations: ['portrait'],
  },

  android: {
    ...tipamiShell,
    packageName: 'com.smakelo.courier',
    googleServicesFile: androidGoogleServices,
    capabilities: {
      ...tipamiShell.capabilities,
      pushNotifications: Boolean(androidGoogleServices),
    },
  },
} satisfies MobileConfig
