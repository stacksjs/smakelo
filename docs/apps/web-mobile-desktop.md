# Web, Mobile, and Desktop Apps

Tipami uses STX for the web and for the native iOS and Android screens. Craft packages the mobile screens and exposes device capabilities. Desktop packaging uses the web storefront and operator portals.

## Shared Architecture

- The storefront and operator portals use `resources/views/` and `resources/components/`. Native screens live in `resources/native/`, with the shared mobile entry point in `resources/mobile-app.ts`.
- Web, mobile, and desktop use `/api/*` and the same actions in `app/Actions/`.
- Web and mobile share light and dark brand colors and the English, German, and Dutch translation catalogs. In the app, choose a language in Account or follow the device language. The selected market still determines the currency and local fulfilment times. Native device acceptance is tracked in [Tipami issue #91](https://github.com/stacksjs/tipami/issues/91).

## Native Mobile Apps (iOS and Android via Craft)

`config/mobile.ts` declares both shells with Craft's native renderer. `APP_URL` sets the origin for API requests and hosted pages. The app bundles its native screens during the build.

| Setting | Value |
| --- | --- |
| Application / Bundle ID | `org.tipami.app` |
| App Name | `Tipami` (from `config/site.ts`) |
| Default Target URL | `APP_URL` (defaults to `https://tipami.org/`) |
| Offline Fallback | `public/offline` (generated from `resources/components/MobileOffline.stx`) |
| App Icon | `public/images/logos/tipami-app.png` (1024x1024 rendered from `tipami-app.svg`, the full-bleed artwork; see [Brand](/reference/brand)) |
| Splash Logo | `public/images/logos/tipami.svg` |
| iOS Deployment Target | iOS `16.0` (iPhone, portrait) |
| Android Target | Android SDK `36` (`build-tools;36.0.0`) |

### Enabled Craft Native Capabilities

`config/mobile.ts` enables native capabilities for customers and couriers.

- **`geolocation` and `backgroundLocation`** let couriers choose Share position and grant location access. Craft can continue recording in the background while sharing is on. Tipami syncs the recorded fixes when the app is in the foreground with a connection.
- **`secureStorage`** stores native sign-in tokens and buyer checkout state in the device's secure store.
- **`pushNotifications`** is enabled on iOS and on Android when `ANDROID_GOOGLE_SERVICES_FILE` points to a Firebase `google-services.json` file.
- **`haptics`** provides tactile feedback for native controls.

Account opens the published terms and privacy policy in the system browser. Card checkout uses the same browser to open Stripe test checkout, then asks the Tipami API for the order's payment status on return.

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
- `.github/workflows/mobile-build.yml` compiles the iOS simulator app on `macos-15`, builds the Android debug APK on `ubuntu-latest`, and runs the native Android buyer and courier journeys against isolated Tipami instances.

For a hosted Android checkout run, dispatch the mobile workflow from `main` after the storefront deploys:

```bash
gh workflow run mobile-build.yml --ref main -f hosted_android_payment=true
```

The hosted job uses the installed APK and Chrome to exercise a declined Stripe test card, a successful retry, and the return to native delivery tracking. It checks the demo kitchen before and after payment, then cancels and refunds the sandbox order.

## Preparing an Android Play release

Run **Prepare Android release bundle** from `main` with the next version code accepted by Play Console. `ANDROID_VERSION_CODE` applies only to this Android build. The release name comes from the shared native version in `config/mobile.ts`.

Configure the upload key in the repository secrets `ANDROID_RELEASE_KEYSTORE_BASE64`, `ANDROID_RELEASE_KEYSTORE_PASSWORD`, and `ANDROID_RELEASE_KEY_ALIAS`. Set `ANDROID_RELEASE_KEY_PASSWORD` if it differs from the keystore password. Set the repository variable `ANDROID_RELEASE_CERT_SHA256` to the **upload certificate** SHA-256 listed in Play Console. If Firebase is enabled, `ANDROID_GOOGLE_SERVICES_JSON` supplies the existing Tipami Android configuration.

The workflow builds with `./buddy build:android --bundle`, checks the signature and Android API 36 target, and attaches the `.aab` and checksum as a run artifact. Upload the bundle to the intended Play track, install from that track, and verify the storefront’s `ANDROID_DOWNLOAD_URL` once the listing is available.

## Releasing to TestFlight

One command builds, signs, uploads and hands a build to the testers. There is no Xcode Cloud product behind Tipami and none is needed:

```bash
bun run release:ios --dry-run   # the tag and tester notes it would use; nothing is built or published
bun run release:ios             # a new build of the current version
bun run release:ios --bump minor
```

`bun run release:ios` is `./buddy release:ios` with `APP_URL=https://tipami.org`. The build points to the hosted storefront for its API and hosted pages. The release command rejects local origins before tagging. It performs these steps.

1. Takes the next build number, one above what App Store Connect and the `v<version>-build.*` tags have used.
2. Generates the Craft project, archives it and exports a signed IPA. Signing uses the Apple Distribution certificate in the keychain and an App Store profile per bundle id, which it finds or creates through the App Store Connect API (the app and its `org.tipami.app.liveactivity` widget extension).
3. Tags `v<version>-build.<n>`, pushes main with the tag, and writes the GitHub release from the commits since the last build.
4. Uploads the IPA, waits for Apple to process it, sets What to Test, adds the build to the `Internal Testing` group and waits until it is available to testers.

It needs a Mac with Xcode, `./buddy setup:ios` run once, and an App Store Connect API key: `APP_STORE_CONNECT_KEY_ID` and `APP_STORE_CONNECT_ISSUER_ID` in `.env`, with the key file at `~/.appstoreconnect/private_keys/AuthKey_<key id>.p8`. If an upload fails, `./buddy release:testflight <tag>` resumes it from the kept IPA without a second build.

Testers are the addresses in `ios.testFlightTesters` (`config/mobile.ts`). Every release syncs them, and so does `bun run release:testers` on its own. An internal group only takes App Store Connect team members: a member who cannot see Tipami yet is given access to this one app, and an address that is not on the team is reported, never invited. To bring such a person in, invite them by name:

```bash
./buddy release:testers --invite pat@example.com --first-name Pat --last-name Lee
```

That sends Apple's team invitation with the Customer Support role and access to Tipami only. Run `bun run release:testers` again once they accept.

Apple only lets an API key with the Admin role send that invitation. With any other key the command says so and sends nothing: invite the person in App Store Connect under Users and Access (Customer Support, access to Tipami only), then run `bun run release:testers`.

## Desktop Apps via Craft

`config/desktop.ts` declares Tipami's native macOS Craft AppKit app (`org.tipami.app.desktop`) sharing the exact same `resources/native/` STX screens, `resources/mobile-app.ts` entry point, version, icon, and `tipami://` URL scheme as `config/mobile.ts`. That means iOS, Android, and macOS Desktop all build from one unified STX + Craft UI alongside the web storefront.

Run or package the desktop app with Stacks:

```bash
./buddy dev:desktop
./buddy build:desktop
./buddy build:dmg
```

Use `bun run release:desktop --package-only` to sign a macOS disk image targeting the hosted Tipami API. This command keeps the signed image on your machine. Public distribution requires notarization and a verified launch on the declared minimum macOS version. Keep the package version aligned with the shared native app version before preparing a new release.

For Mac App Store / desktop signing readiness checks, Stacks provides `./buddy desktop:apple:doctor`.

After verifying public installation, set `IOS_DOWNLOAD_URL`, `ANDROID_DOWNLOAD_URL`, or `DESKTOP_DOWNLOAD_URL` in the production GitHub Actions environment variables and deploy. Each variable supplies the HTTPS installation link for that platform. Platforms without a link show their download status. The release notes link opens GitHub separately.
