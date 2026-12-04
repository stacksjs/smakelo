import process from 'node:process'
import type { MobileConfig } from '@stacksjs/types'
import site from './site'

const build = 1
const applicationId = 'org.tipami.app'
const androidVersionCode = process.env.ANDROID_VERSION_CODE
if (androidVersionCode !== undefined && (!/^[1-9][0-9]{0,9}$/.test(androidVersionCode) || Number(androidVersionCode) > 2_100_000_000))
  throw new Error('ANDROID_VERSION_CODE must be a positive integer no greater than 2100000000.')
const androidGoogleServices = process.env.ANDROID_GOOGLE_SERVICES_FILE || undefined
const appUrl = process.env.APP_URL || 'https://tipami.org/'
const mobileUrl = new URL(appUrl.includes('://') ? appUrl : `https://${appUrl}`).href

// Native STX screens rendered by Craft on iOS (UIKit/SwiftUI), Android Views,
// and macOS AppKit (`config/desktop.ts`). One shared native UI everywhere.
const nativeScreens = {
  '/': 'Home',
  '/discover': 'Discover',
  '/search': 'Search',
  '/carts': 'Carts',
  '/community': 'Community',
  '/places/:slug': 'Place',
  '/people/:handle': 'Person',
  '/lists/:slug': 'List',
  '/checkout/:slug': 'Checkout',
  '/t/:token': 'Table',
  '/saved': 'Saved',
  '/orders': 'Orders',
  '/shares': 'Shares',
  '/home-kitchens': 'HomeKitchens',
  '/track': 'Track',
  '/rate': 'Rate',
  '/account': 'Account',
  '/courier': 'Courier',
  '/operator/:slug': 'Operator',
  '/admin': 'Admin',
}

const nativeTabs = [
  { id: '/', title: 'Home', symbol: 'house.fill' },
  { id: '/discover', title: 'Discover', symbol: 'magnifyingglass' },
  { id: '/saved', title: 'Saved', symbol: 'heart.fill' },
  { id: '/orders', title: 'Orders', symbol: 'bag.fill' },
  { id: '/account', title: 'Account', symbol: 'person.crop.circle.fill' },
]

const tipamiShell = {
  renderer: 'native' as const,
  nativeApp: 'resources/mobile-app.ts',
  nativeScreensDir: 'resources/native',
  nativeScreens,
  tabs: nativeTabs,
  appName: site.name,
  appIcon: 'public/images/logos/tipami-app.png',
  splash: {
    logo: 'public/images/logos/tipami.svg',
    text: site.name,
    font: 'node_modules/@expo-google-fonts/geist/700Bold/Geist_700Bold.ttf',
    accent: '#fa5f2c',
    size: 96,
  },
  url: mobileUrl,
  urlSchemes: ['tipami'],
  appearance: 'system' as const,
  darkMode: true,
  // Tangerine for the tab bar and navigation, a step deeper than the tile's so
  // a text button in it stays readable. The page colours are config/css.ts's `page`.
  tintColor: '#f4511e',
  backgroundColor: '#f5f5f7',
  backgroundColorDark: '#161617',
  capabilities: {
    geolocation: true,
    backgroundLocation: true,
    keepAwake: true,
    pushNotifications: true,
    secureStorage: true,
    haptics: true,
    share: true,
    // A buyer shows the courier their door: a photo taken or chosen on the
    // device, sent from tracking (resources/native/Track.stx).
    camera: true,
    filePicker: true,
    // An order on its way is a Live Activity, and a tap on it comes back in
    // as a `tipami://` link (resources/lib/order-activity.ts).
    liveActivities: true,
    deepLinks: true,
  },
}

const shells = {
  ios: {
    ...tipamiShell,
    /*
     * The app's version, written here and nowhere else: `buddy release:ios`
     * reads it from this block and `--bump` rewrites it in place. Android
     * takes it from here below, so the two stores never disagree.
     */
    version: '1.0.0',
    bundleId: applicationId,
    buildNumber: String(build),
    output: process.env.IOS_OUTPUT,
    deploymentTarget: '16.0',
    nativeScriptThread: 'background' as const,
    usageDescriptions: {
      NSLocationWhenInUseUsageDescription: 'Share your courier location so Tipami can assign deliveries and show customers your progress.',
      NSLocationAlwaysAndWhenInUseUsageDescription: 'While courier location sharing is on, Tipami can record your position in the background. You can stop sharing in the courier console.',
      NSCameraUsageDescription: 'Take a photo of your door or entrance so your courier knows where to leave your order.',
      NSPhotoLibraryUsageDescription: 'Choose a photo of your door or entrance so your courier knows where to leave your order.',
    },
    deviceFamilies: ['iphone'],
    orientations: ['portrait'],
    // Tipami's Apple developer team. Not a secret: it is in every signed build.
    teamId: process.env.APPLE_TEAM_ID || '3JJRNQW6B7',
    /*
     * `buddy release:ios` archives, signs and uploads the build from the
     * machine that runs it, then hands it to the testers below. There is no
     * Xcode Cloud product behind this app, and the release needs none.
     */
    testFlightDelivery: 'upload',
    testFlightGroups: ['Internal Testing'],
    testFlightTesters: ['chrisbreuer93@gmail.com', 'max.diepenthal@gmail.com'],
  },

  android: {
    ...tipamiShell,
    mapProvider: 'maplibre',
    packageName: applicationId,
    versionCode: androidVersionCode === undefined ? build : Number(androidVersionCode),
    targetSdk: 36,
    output: process.env.ANDROID_OUTPUT,
    googleServicesFile: androidGoogleServices,
    capabilities: {
      ...tipamiShell.capabilities,
      pushNotifications: Boolean(androidGoogleServices),
    },
  },
} satisfies MobileConfig

export default {
  ...shells,
  android: { ...shells.android, version: shells.ios.version },
} satisfies MobileConfig
