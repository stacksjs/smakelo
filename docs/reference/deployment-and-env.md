# Deployment, Docs Auth, and Environment

Tipami deploys automatically from `main` after CI passes (`.github/workflows/ci.yml` -> `.github/workflows/deploy.yml`) onto a shared Hetzner server managed by Stacks (`config/cloud.ts`).

## Production Topology

`config/cloud.ts` declares five sites and processes attached to the `stacks` Hetzner host behind the `rpx` reverse proxy with on-demand TLS:

| Site / Process | Public host | Bind / Port | Role |
| --- | --- | --- | --- |
| `docs` | `tipami.org/docs` (HTTP Basic auth protected) | Static (`dist/docs/.bunpress`) | BunPress documentation site, built during deploy and gated at `rpx` via `DOCS_AUTH_USER` / `DOCS_AUTH_PASSWORD` |
| `main` | `tipami.org` (`www.tipami.org` and legacy `smakelo.stacksjs.com` redirect here) | `127.0.0.1:3210` | Per-request STX views server, scheduler (`RollCsaBoxes`), and database queue workers (`delivery-offers`, `delivery-refunds`, `dine-refunds`, `order-activity`, `merchant-transfers`) |
| `api` | Loopback only (proxied via `/api` from `main`) | `127.0.0.1:3218` | Tipami JSON API with `STACKS_DEFAULT_ROUTES=auth,social` |
| `dashboard` | `smakelo-ops.stacksjs.com` | `127.0.0.1:3220` | Hosted Stacks Admin Dashboard with the Marketplace operations module |
| `dashboard-api` | Loopback only | `127.0.0.1:3228` | Dashboard API with `STACKS_DEFAULT_ROUTES=auth,dashboard` sharing Tipami's live SQLite database |

## Password-Protected Documentation and Automated Captures

Tipami's documentation site is served at `https://tipami.org/docs/` behind `rpx` HTTP Basic authentication (equivalent to nginx `htpasswd`):

- **Credentials live only in secrets:** `DOCS_AUTH_USER` and `DOCS_AUTH_PASSWORD` are stored in the GitHub `production` environment secrets (never committed in the repository) and passed only to the deploy step so `config/cloud.ts` wires them into the `rpx` `/docs` route.
- **Deploy-time enforcement:** `.github/workflows/deploy.yml` refuses to deploy if `DOCS_AUTH_USER` or `DOCS_AUTH_PASSWORD` is missing, and verifies post-deploy that `GET https://tipami.org/docs/` returns `401` unauthenticated and `200` with valid credentials.
- **Crawler protection:** `config/docs.ts` emits `robots.txt` with `Disallow: /` and `<meta name="robots" content="noindex, nofollow">` on every docs page.
- **Automated screenshots and user stories:** `.github/workflows/docs-media.yml` runs `./buddy docs:screenshots` (`config/screenshots.ts`) and `./buddy docs:stories` (`config/stories.ts`) automatically whenever views or components change (and on a weekly schedule), updating `/screens` (`docs/screens.md`), `docs/public/screens/`, `/stories/` (`docs/stories/`), and every embedded guide screenshot without manual link edits.
- **Docs-only releases:** After main CI passes, the deploy reads the active release on each site. When a commit changes only `docs/` and all four application sites already serve the tested application content, Buddy publishes the documentation site by itself. If a previous application change is still pending or a release cannot be verified, the tested revision goes through the full deploy. Use the maintainer's **Deploy** workflow for an environment or secret change.

### Persistent SQLite Database and Uploads

All four processes share `/var/lib/smakelo/smakelo.sqlite`, and `STORAGE_ROOT` points local file storage at `/var/lib/smakelo/uploads` beside it, both outside the release directory so deployments never discard live orders, claims, favorites, table QR codes, or uploaded delivery and guide photos.

On release startup (`preStart`), `main` runs:

1. `bun install --frozen-lockfile`
2. `buddy migrate --no-generate`
3. `buddy seed:demo --if-empty` (seeds only an uninitialized database; existing databases are preserved intact)

## Post-Deploy Verification

`.github/workflows/deploy.yml` verifies the live deployment before reporting success:

- For a full production release, polls `https://tipami.org/` until `<meta name="stx-build">` changes to the new release build ID.
- For a docs-only release, probes checkout during deployment and checks that the tested docs revision is live while all four application release IDs and the storefront and dashboard build IDs stay the same.
- Confirms `resources/assets/styles/ts-maps.css` matches `/assets/styles/ts-maps.css` byte for byte.
- Verifies configured Google and Apple social sign-in providers and redirect URLs.
- When Stripe sandbox secrets are present, verifies `/api/payment/notice`, `/api/payment/order-webhook`, `/api/csa/cardoon-farm/plans`, `/api/csa/billing/webhook`, and `/api/dine/billing/webhook` enforce signed webhooks.
- Verifies `https://smakelo-ops.stacksjs.com/marketplace` redirects unauthenticated requests to `/login`, serves dashboard CSS assets, and returns `401` on unauthenticated admin API requests.

## Environment Variables and Secrets

### Core Application and Database

| Variable | Required | Description |
| --- | --- | --- |
| `APP_NAME` | Yes | Application display name (`Tipami`) |
| `APP_ENV` | Yes | `local`, `development`, `staging`, `production`, or `test` |
| `APP_KEY` | Yes | Signs session tokens and delivery-address confirmation tokens. Never rotate unintentionally in production. |
| `APP_DOMAIN` | Production | Public domain (defaults to `tipami.org`) |
| `APP_URL` | Yes | Public origin (`https://tipami.org`) used in QR codes, OAuth callbacks, and Craft mobile builds |
| `DB_CONNECTION` | Yes | `sqlite` |
| `DB_DATABASE`, `DB_DATABASE_PATH` | Production | Path to persistent SQLite file (`/var/lib/smakelo/smakelo.sqlite`) |
| `STORAGE_ROOT` | Production | Persistent uploads directory outside the release directory (`/var/lib/smakelo/uploads`; local dev defaults to `storage/app`) |
| `QUEUE_DRIVER` | Production | `database` |

### Stripe Sandbox and Connect

| Variable | Required | Description |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | Optional | Stripe test secret key (`sk_test_...`). Live keys are rejected. |
| `STRIPE_PUBLISHABLE_KEY` | Optional | Stripe test publishable key (`pk_test_...`) from the same sandbox |
| `TIPAMI_STRIPE_CONNECT_ENABLED` | Optional | `true` to enable merchant Stripe Connect onboarding and destination charges |
| `STRIPE_ORDER_WEBHOOK_SECRET` | Required for hosted card checkout | Sandbox platform signing secret (`whsec_...`) for `POST /api/payment/order-webhook` (`payment_intent.succeeded`, `payment_intent.canceled`, `charge.updated`, `refund.failed`) |
| `STRIPE_CSA_WEBHOOK_SECRET` | Optional | Signing secret (`whsec_...`) for `POST /api/csa/billing/webhook` |
| `STRIPE_DINE_WEBHOOK_SECRET` | Optional | Signing secret (`whsec_...`) for `POST /api/dine/billing/webhook` |

### Private Loopback OSRM Routing

All four variables must be loopback HTTP/HTTPS origins (`http://127.0.0.1:<port>` or `http://[::1]:<port>`):

| Variable | Market and Profile | Installed service origin |
| --- | --- | --- |
| `TIPAMI_OSRM_LA_CAR_URL` | Los Angeles car and motor scooter routing | `http://127.0.0.1:15080` |
| `TIPAMI_OSRM_LA_BIKE_URL` | Los Angeles bicycle routing | `http://127.0.0.1:15081` |
| `TIPAMI_OSRM_NRW_CAR_URL` | Nordrhein-Westfalen car and motor scooter routing | `http://127.0.0.1:15082` |
| `TIPAMI_OSRM_NRW_BIKE_URL` | Nordrhein-Westfalen bicycle routing | `http://127.0.0.1:15083` |

[Install and refresh the private road graphs](/features/delivery-and-tracking#installing-and-refreshing-osrm-graphs)

### Optional Social Sign-In and Mobile Builds

| Variable | Purpose |
| --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Enables Google OAuth sign-in |
| `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` | Enables Sign in with Apple (`.p8` key contents) |
| `ANDROID_GOOGLE_SERVICES_FILE` | Path to Firebase `google-services.json` to enable Android push notifications |
| `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_PRIVATE_KEY` | An Apple Push Notifications key (`.p8` contents on one line, `\n` for line breaks), for order Live Activity updates |
| `APNS_TOPIC` | The iOS bundle ID (`org.tipami.app`, the default). The Live Activity topic suffix is added on send |
| `APNS_ENVIRONMENT` | `production` (default; TestFlight and App Store builds) or `sandbox` (builds run from Xcode) |
| `IOS_OUTPUT`, `ANDROID_OUTPUT` | Custom output directories for `./buddy build:ios` and `./buddy build:android` |

### Order Live Activity updates

In the iPhone app an order on its way is a Live Activity on the lock screen and in the Dynamic Island. The app updates it while it is open. For the rest of the time it leaves the activity's push token with the server (`POST /api/orders/track/{code}/activity`, table `order_activity_tokens`), sent again whenever Apple replaces it.

The server builds what the activity is told from the same reading the tracking page shows (`app/Actions/Order/activity-push.ts`): the headline, arrival window and progress, in the language the buyer was reading. A token is dropped when its order ends or when Apple reports the activity gone.

Two states are more than a line of status:

- **Around the corner.** The headline is "Almost here!", the detail reads "On-time" (green) or "Running late" (orange) before "Arriving now", and the two buttons become "Call" and "Message". A widget can do neither, so they are links into the tracking page (`&call=1`, `&message=1`), which dials the courier or opens the thread.
- **Delivered.** The activity ends on "Order delivered at 12:27 PM" and, where the place takes reviews, "Tap to rate" over a row of stars. It stays for half an hour counted from the delivery, then clears. Its tap opens the tracking page, which sends a delivered, unrated order on to `/rate`. A cancelled order stays fifteen minutes.

Every change to an order queues the job `PushOrderActivity` on the `order-activity` queue (`queueActivityPush` in `app/Actions/Order/tracking-stream.ts`), at most one per two seconds per order, and only for an order some phone follows. The job sends nothing to a phone that already shows the state. A new stage goes at Apple's high priority; a state that only counted its minutes down goes at the free one.

Delivery through Apple uses the five `APNS_*` values above, set in the production environment like any other secret:

```bash
./buddy env:set APNS_KEY_ID <key id> --file .env.production
pbpaste | ./buddy env:set APNS_PRIVATE_KEY --stdin --file .env.production
```

Without them no connection is opened and nothing fails: the activity marks itself stale at the end of its arrival window and says to open Tipami. The stars, the accent and the lingering end need an app shell built with `craft-native` 0.0.555 or newer; an older shell shows the same states without them.

### Observability HQ Suite and Stacks Mail

| Variable | Purpose |
| --- | --- |
| `BUGHQ_KEY`, `BUGHQ_READ_KEY`, `BUGHQ_PROJECT_ID` | BugHQ error and crash reporting (`config/bughq.ts`) |
| `LOGHQ_KEY`, `LOGHQ_READ_KEY`, `LOGHQ_PROJECT_ID` | LogHQ structured server log shipping (`config/loghq.ts`) |
| `COMMSHQ_KEY`, `COMMSHQ_READ_KEY` | CommsHQ support and outbound messaging (`config/commshq.ts`) |
| `ANALYTICSHQ_READ_KEY`, `ANALYTICSHQ_SITE_ID` | AnalyticsHQ traffic and conversion reporting (`config/analyticshq.ts`) |
| `MAIL_MAILER`, `MAIL_HOST`, `MAIL_PORT`, `MAIL_API_KEY`, `MAIL_FROM_ADDRESS`, `MAIL_FROM_NAME` | Stacks Mail transactional delivery (`mail.stacksjs.com`) |

### GitHub Production Environment Infrastructure Secrets

Automated deploys require `DEPLOY_SSH_KEY`, `DOTENV_PRIVATE_KEY_PRODUCTION`, `APP_KEY`, `HCLOUD_TOKEN`, `PORKBUN_API_KEY`, `PORKBUN_SECRET_KEY`, `DOCS_AUTH_USER`, and `DOCS_AUTH_PASSWORD` (plus `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` for legacy domain DNS).
