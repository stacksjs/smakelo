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
    icon: mobile.ios.appIcon,
    urlSchemes: mobile.ios.urlSchemes,
    window: {
      width: 1220,
      height: 800,
      minWidth: 880,
      minHeight: 560,
      titlebarStyle: 'transparent',
    },
    permissions: {
      network: true,
      location: 'Find nearby kitchens, restaurants, farms, and live courier progress.',
    },
  },
} satisfies DesktopConfig
