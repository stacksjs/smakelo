import process from 'node:process'
import type { MobileConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

const appUrl = env.APP_URL || 'https://tipami.org'
const androidGoogleServices = process.env.ANDROID_GOOGLE_SERVICES_FILE || undefined
const origin = /^https?:\/\//.test(appUrl) ? appUrl : `https://${appUrl}`

// Craft loads the same STX route as a browser. Both shells use the same
// compiled offline assets until the courier console is reachable again.
const courierShell = {
  renderer: 'web' as const,
  appName: 'Tipami Courier',
  appIcon: 'public/images/logos/tipami-app.png',
  splash: { logo: 'public/images/logos/tipami.svg' },
  url: new URL('/courier', origin).href,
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
    ...courierShell,
    bundleId: 'com.smakelo.courier',
    version: '0.1.0',
    buildNumber: '1',
    deploymentTarget: '16.0',
    orientations: ['portrait'],
  },

  android: {
    ...courierShell,
    packageName: 'com.smakelo.courier',
    googleServicesFile: androidGoogleServices,
    capabilities: {
      ...courierShell.capabilities,
      pushNotifications: Boolean(androidGoogleServices),
    },
  },
} satisfies MobileConfig
