# CLI Commands and Background Jobs

Tipami extends the Stacks `./buddy` CLI with eight custom application commands (`app/Commands/`), five background jobs (`app/Jobs/`), and one scheduled task (`app/Scheduler.ts`).

## Custom Buddy Commands

| Command | Options | Purpose |
| --- | --- | --- |
| `./buddy seed:demo` | `--fresh`, `--if-empty` | Seed markets, OpenStreetMap listings, fictional partners, menus, reviews, tables, CSA plans, demo accounts, and 600 demo orders |
| `./buddy import:places` | `--region <slug>`, `--limit <count>`, `--output <file>` | Fetch real restaurants, cafes, bakeries, groceries, and farms from Overpass into `database/data/osm-listings*.ts` or a reviewable JSON file |
| `./buddy import:places:review <file>` | `--only <ids>`, `--apply <revision>` | Preview and apply reviewed directory updates against the live database without overwriting curated/partner rows |
| `./buddy build:images` | - | Download and encode listing/dish photographs into local AVIF/WebP sets (`400px`, `800px`, `1600px`) with SplatHash placeholders |
| `./buddy build:splathash` | - | Bundle `ts-images/splathash` into `public/js/splathash.js` for browser-side placeholder decoding |
| `./buddy build:tiles` | `--refresh` | Fetch OpenFreeMap PMTiles vector tiles (zoom 0 to 13) for every region and listing into `public/tiles/` |
| `./buddy lang:check` | `--strict` | Verify every key in `locales/en.yml` exists in `locales/de.yml` and `locales/nl.yml` (and reject extra keys with `--strict`) |
| `./buddy simulate:delivery` | `--order <id>`, `--steps <count>`, `--interval <ms>` | Dispatch a delivery order and stream simulated GPS pings along the pickup and dropoff legs through the real tracking pipeline |

## Useful Package Scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `bun run dev` | `./buddy dev` | Start storefront views server and `/api` server |
| `bun run build:mobile-assets` | `bun scripts/build-mobile-assets.ts` | Regenerate `public/offline/index.html`, `public/images/logos/tipami-app.png` and `public/apple-touch-icon.png` |
| `bun run sync:map-css` | `bun scripts/sync-map-css.ts` | Sync `ts-maps` CSS stylesheet into `resources/assets/styles/ts-maps.css` |
| `bun run lint` / `lint:fix` | `./buddy lint` / `./buddy lint:fix` | Run Pickier linter |
| `bun run typecheck` | `tsc --noEmit -p tsconfig.json` | Typecheck application code with TypeScript 7 |
| `bun run test` | `./buddy test` | Run unit and feature tests |
| `bun run docs:links:check` | `./buddy docs:links:check` | Verify all internal documentation links resolve |

## Background Jobs and Queues

Tipami runs three dedicated database-backed queues in production (`config/cloud.ts` -> `QUEUE_DRIVER=database`):

| Job | Queue | Trigger and responsibility |
| --- | --- | --- |
| `ExpireDeliveryOffer` | `delivery-offers` | Scheduled with a 60-second delay when a courier receives a delivery offer; expires unanswered offers and dispatches to the next nearest courier |
| `ReconcileDeliveryCancellation` | `delivery-refunds` | Cancels or refunds Stripe payments and reconciles ledger entries when an order is cancelled |
| `ReconcileDineShareRefund` | `dine-refunds` | Processes and verifies Stripe refunds for paid dine-in table check shares |
| `RollCsaBoxes` | Default (scheduled) | Runs hourly in UTC via `app/Scheduler.ts`; reconciles Stripe CSA billing, resumes paused shares, and schedules boxes at `05:00` local market time |
| `SendWelcomeEmail` | `emails` | Triggered by the `user:registered` event (`app/Events.ts`) |

## Automated User Stories

`config/stories.ts` defines ten end-to-end browser journeys covering every persona in Tipami (guest, customer, single restaurant, two restaurants under one account, German restaurant, US farm, German farm, US courier on a phone viewport, German courier on a phone viewport, and operations).

```bash
# Record every story (requires `./buddy dev` running against seeded demo data)
./buddy docs:stories

# Verify committed recordings match config/stories.ts and watched source files
./buddy docs:stories --check
```

A console error, failed HTTP request, or unreachable link fails the story run. See the published recordings under [User Stories](/stories/).
