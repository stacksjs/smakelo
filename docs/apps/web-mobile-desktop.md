# Web, Mobile, and Desktop Apps

Tipami ships across **web**, **iOS**, **Android**, and **desktop** from one codebase. STX renders the storefront and operator portals once, and Craft (`@stacksjs/mobile` and `@stacksjs/stx/craft`) packages that same interface into native app shells with device capabilities.

## Shared Architecture

Instead of maintaining separate UI rewrites per platform:

- **One STX UI:** Every storefront page (`/`, `/discover`, `/places/[slug]`, `/orders`, `/saved`, `/shares`, `/track`, `/account`) and operator surface (`/kitchen`, `/manage`, `/courier`, `/earnings`, `/admin`, `/claims`) lives in `resources/views/` and `resources/components/`.
- **One JSON API:** Web pages, iOS/Android shells, and desktop windows all talk to `/api/*` backed by the same actions in `app/Actions/`.
- **One Theme and i18n Layer:** Light (`#faf9f7`) and dark (`#0c0b0a`) backgrounds and `en` / `de` / `nl` translations work identically everywhere.

## Native Mobile Apps (iOS and Android via Craft)

Mobile shells are declared in `config/mobile.ts` using `@stacksjs/mobile` (Craft web renderer):

| Setting | Value |
| --- | --- |
| Application / Bundle ID | `org.tipami.app` |
| App Name | `Tipami` (from `config/site.ts`) |
| Default Target URL | `APP_URL` (defaults to `https://tipami.org/`) |
| Offline Fallback | `public/offline` (generated from `resources/components/MobileOffline.stx`) |
| App Icon | `public/images/logos/tipami-app.png` (1024x1024 rendered from `tipami.svg`) |
| Splash Logo | `public/images/logos/tipami.svg` |
| iOS Deployment Target | iOS `16.0` (iPhone, portrait) |
| Android Target | Android SDK `36` (`build-tools;36.0.0`) |

### Enabled Craft Native Capabilities

`config/mobile.ts` enables six native bridges shared by customers and couriers:

- **`geolocation` and `backgroundLocation`:** Lets couriers stream GPS fixes while delivering, including in the background when the courier console is active. iOS declares both `NSLocationWhenInUseUsageDescription` and `NSLocationAlwaysAndWhenInUseUsageDescription`.
- **`secureStorage`:** Persists native sign-in bearer tokens in the device's OS keychain/keystore rather than relying solely on browser storage.
- **`keepAwake`:** Keeps the screen awake during active courier runs and kitchen board use.
- **`pushNotifications`:** Enabled on iOS and enabled automatically on Android when `ANDROID_GOOGLE_SERVICES_FILE` points to a Firebase `google-services.json` file.
- **`haptics`:** Native tactile feedback for order actions and stop confirmations.

### Building Mobile Assets and Binaries

Whenever you edit `resources/components/MobileOffline.stx`, `resources/assets/styles/mobile-offline.css`, `locales/*.yml`, or `public/images/logos/tipami.svg`, regenerate the bundled offline page and 1024px app icon:

```bash
bun run build:mobile-assets
```

Then build the native Craft projects:

```bash
# Point at a local or staging server if desired (defaults to https://tipami.org/)
APP_URL=https://tipami.org ./buddy setup:ios
APP_URL=https://tipami.org ./buddy build:ios
APP_URL=https://tipami.org ./buddy build:android
```

- Output directories can be overridden via `IOS_OUTPUT` and `ANDROID_OUTPUT`.
- `.github/workflows/mobile-build.yml` compiles the iOS simulator Xcode project (`storage/framework/mobile/ios/Tipami.xcodeproj`, scheme `Tipami`) on `macos-15` and builds the Android debug APK (`app-debug.apk`) on `ubuntu-latest` whenever mobile config, assets, or dependencies change.

## Desktop Apps via Craft

Stacks and STX include Craft desktop packaging (`./buddy dev:desktop`, `./buddy build:desktop`, and desktop port `config/ports.ts` -> `PORT_DESKTOP`), allowing the same Tipami storefront, kitchen order board, or operations workspace to run as a native desktop window with zero duplicated frontend code.

For Mac App Store / desktop signing readiness checks, Stacks provides `./buddy desktop:apple:doctor`.
