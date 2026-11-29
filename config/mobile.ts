import process from 'node:process'
import type { MobileConfig } from '@stacksjs/types'
import site from './site'

const version = '1.0.0'
const build = 1
const androidGoogleServices = process.env.ANDROID_GOOGLE_SERVICES_FILE || undefined

// Start in the storefront and let the shared STX navigation handle the rest.
const tipamiShell = {
  renderer: 'web' as const,
  appName: site.name,
  version,
  appIcon: 'public/images/logos/tipami-app.png',
  splash: { logo: 'public/images/logos/tipami.svg' },
  url: 'https://tipami.org/',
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
    buildNumber: String(build),
    output: process.env.IOS_OUTPUT,
    deploymentTarget: '16.0',
    orientations: ['portrait'],
  },

  android: {
    ...tipamiShell,
    packageName: 'com.smakelo.courier',
    versionCode: build,
    output: process.env.ANDROID_OUTPUT,
    googleServicesFile: androidGoogleServices,
    capabilities: {
      ...tipamiShell.capabilities,
      pushNotifications: Boolean(androidGoogleServices),
    },
  },
} satisfies MobileConfig
