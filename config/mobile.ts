import process from 'node:process'
import type { MobileConfig } from '@stacksjs/types'
import site from './site'

const version = '1.0.0'
const build = 1
const applicationId = 'org.tipami.app'
const androidGoogleServices = process.env.ANDROID_GOOGLE_SERVICES_FILE || undefined
const appUrl = process.env.APP_URL || 'https://tipami.org/'
const mobileUrl = new URL(appUrl.includes('://') ? appUrl : `https://${appUrl}`).href

// Start in the storefront and let the shared STX navigation handle the rest.
const tipamiShell = {
  renderer: 'web' as const,
  appName: site.name,
  version,
  appIcon: 'public/images/logos/tipami-app.png',
  splash: { logo: 'public/images/logos/tipami.svg' },
  url: mobileUrl,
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
    // An order on its way is a Live Activity, and a tap on it comes back in
    // as a `tipami://` link (resources/lib/order-activity.ts).
    liveActivities: true,
    deepLinks: true,
  },
}

export default {
  ios: {
    ...tipamiShell,
    bundleId: applicationId,
    buildNumber: String(build),
    output: process.env.IOS_OUTPUT,
    deploymentTarget: '16.0',
    usageDescriptions: {
      NSLocationWhenInUseUsageDescription: 'Share your courier location so Tipami can assign deliveries and show customers your progress.',
      NSLocationAlwaysAndWhenInUseUsageDescription: 'While courier location sharing is on, Tipami can record your position in the background. You can stop sharing in the courier console.',
    },
    deviceFamilies: ['iphone'],
    orientations: ['portrait'],
    urlSchemes: ['tipami'],
    // Tipami's Apple developer team. Not a secret: it is in every signed build.
    teamId: process.env.APPLE_TEAM_ID || '3JJRNQW6B7',
  },

  android: {
    ...tipamiShell,
    packageName: applicationId,
    versionCode: build,
    output: process.env.ANDROID_OUTPUT,
    googleServicesFile: androidGoogleServices,
    capabilities: {
      ...tipamiShell.capabilities,
      pushNotifications: Boolean(androidGoogleServices),
    },
  },
} satisfies MobileConfig
