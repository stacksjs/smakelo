import type { DesktopConfig } from '@stacksjs/types'
import mobile from './mobile'
import site from './site'

/**
 * Tipami Desktop (Craft native AppKit host on macOS).
 *
 * Shares the exact same `resources/native/` STX screens, routes, version,
 * bundle identifier family, icon, and deep-link scheme as `config/mobile.ts`,
 * so iOS, Android, and macOS Desktop all build from one unified STX/Craft UI.
 */
export default {
  macos: {
    appName: site.name,
    bundleId: `${mobile.ios.bundleId}.desktop`,
    teamId: mobile.ios.teamId,
    version: mobile.ios.version,
    buildNumber: mobile.ios.buildNumber,
    minimumSystemVersion: '13.0',
    category: 'public.app-category.food-and-drink',
    url: mobile.ios.url,
    nativeScreensDir: mobile.ios.nativeScreensDir,
    nativeScreens: Object.values(mobile.ios.nativeScreens!),
    initialScreen: 'Home',
    nativeApp: mobile.ios.nativeApp,
    shareStorage: { auth_token: 'auth.token' },
    icon: mobile.ios.appIcon,
    urlSchemes: mobile.ios.urlSchemes,
    maps: true,
    window: {
      width: 1280,
      height: 840,
      minWidth: 920,
      minHeight: 600,
      titlebarStyle: 'transparent',
      trafficLights: [18, 18],
    },
    dockMenu: [
      { title: 'Home', action: 'nav:/' },
      { title: 'Discover Nearby', action: 'nav:/discover' },
      { title: 'Search Hub', action: 'nav:/search' },
      { title: 'Active Carts', action: 'nav:/carts' },
      { title: 'Rescue Bags', action: 'nav:/discover?rescue=1' },
      { title: 'Community', action: 'nav:/community' },
      { title: 'Saved Places', action: 'nav:/saved' },
      { title: 'Your Orders', action: 'nav:/orders' },
      { title: 'Farms & Shares', action: 'nav:/shares' },
      { title: 'Home Kitchens', action: 'nav:/home-kitchens' },
      { title: 'Account & Dietary Profile', action: 'nav:/account' },
    ],
    permissions: {
      network: true,
      location: 'Find nearby kitchens, restaurants, farms, and live courier progress.',
    },
    privacy: {
      tracking: false,
      collectedDataTypes: [
        { type: 'NSPrivacyCollectedDataTypeEmailAddress', linked: true, tracking: false, purposes: ['NSPrivacyCollectedDataTypePurposeAppFunctionality'] },
        { type: 'NSPrivacyCollectedDataTypeName', linked: true, tracking: false, purposes: ['NSPrivacyCollectedDataTypePurposeAppFunctionality'] },
        { type: 'NSPrivacyCollectedDataTypeCoarseLocation', linked: false, tracking: false, purposes: ['NSPrivacyCollectedDataTypePurposeAppFunctionality'] },
      ],
      accessedApiTypes: [
        { type: 'NSPrivacyAccessedAPICategoryUserDefaults', reasons: ['CA92.1'] },
      ],
    },
  },
} satisfies DesktopConfig
