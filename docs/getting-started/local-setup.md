# Local Setup

Run the full Tipami storefront, JSON API, queue workers, and admin dashboard locally in a few minutes.

## Requirements

- **Bun** `>= 1.3.0` (the repository pins `.bun-version` for CI and deploy runners)
- **SQLite** `>= 3.47.2`
- **Optional:** Docker if you want to build or run local OSRM road-routing engines; Xcode (macOS) or Android SDK 36 + Java 17 for building native Craft mobile binaries

## Quick Start

```bash
bun install --frozen-lockfile
cp .env.example .env
./buddy key:generate
./buddy migrate
./buddy seed:demo
./buddy dev
```

What each step does:

1. `bun install --frozen-lockfile` installs exact pinned versions of Stacks, STX, Craft, `ts-maps`, `ts-images`, and `ts-qr-codes`.
2. `./buddy key:generate` writes `APP_KEY` into `.env`. `APP_KEY` signs session tokens and delivery-address confirmation tokens.
3. `./buddy migrate` applies every SQL migration in `database/migrations/` to the local SQLite database (`database/smakelo.sqlite`).
4. `./buddy seed:demo` populates both markets (`los-angeles` and `nordrhein-westfalen`), real OpenStreetMap listings, fictional partner merchants with menus, reviews, tables, CSA plans, demo accounts, and 600 invented orders spanning 36 days (including 384 deliveries with recorded road-route GPS histories). Use `./buddy seed:demo --fresh` on a disposable demo database to delete marketplace activity and rebuild the demo. If the reset fails, it rolls back to the previous data. Use `--if-empty` to seed only a blank marketplace.
5. `./buddy dev` starts the STX storefront views server and the `/api` server together.

## Running Background Workers and Dashboard

Several marketplace flows rely on background queues or the Stacks admin dashboard:

```bash
# Expire unanswered 60-second courier delivery offers and re-dispatch
QUEUE_DRIVER=database ./buddy queue:work --queue delivery-offers

# Reconcile payment refunds for cancelled deliveries
QUEUE_DRIVER=database ./buddy queue:work --queue delivery-refunds

# Reconcile refunds for paid dine-in tab shares
QUEUE_DRIVER=database ./buddy queue:work --queue dine-refunds

# Start the Stacks admin dashboard (includes the Marketplace operations section)
./buddy dev --dashboard
```

To sign in to the local Stacks admin dashboard, create an administrator account:

```bash
./buddy user:add admin@example.com --role admin
```

## Demo Accounts and the Debugbar

Every seeded demo account uses an `@tipami.test` email and the shared password **`tipami-demo`** (defined once in `app/Actions/Account/surfaces.ts`). See [Dummy Test Accounts](/getting-started/test-accounts) for persona details, unlocked screens, and `curl` login examples.

In development, `config/debugbar.ts` populates the Stacks Debugbar **Sign in as** picker directly from the database so you can switch between customers, restaurants, multi-location owners, farms, couriers, and operations in one click. The debugbar is automatically disabled in production.

| Username (Email) | Password | Name | Role | What they operate |
| --- | --- | --- | --- | --- |
| `ops@tipami.test` | `tipami-demo` | Nadia Osei | `demo-operator` | Marketplace operations: guards, listings, claims, full ledger |
| `nonna@tipami.test` | `tipami-demo` | Pia Marchetti | `merchant` | Nonna Pia (Los Angeles restaurant) |
| `tworooms@tipami.test` | `tipami-demo` | Dora Ellis | `merchant` | Marisol Cocina and The Salted Anchor (multi-business owner) |
| `laterne@tipami.test` | `tipami-demo` | Sabine Wirtz | `merchant` | Zur Schwebenden Laterne (Wuppertal restaurant, German) |
| `cardoon@tipami.test` | `tipami-demo` | Iris Calloway | `farmer` | Cardoon Farm (Los Angeles CSA farm) |
| `berkelaue@tipami.test` | `tipami-demo` | Jost Wiggering | `farmer` | Hofladen Berkelaue (Gescher farm, German) |
| `courier@tipami.test` | `tipami-demo` | Rosa Delgado | `courier` | Los Angeles courier console and earnings |
| `courier-de@tipami.test` | `tipami-demo` | Mara Stein | `courier` | Nordrhein-Westfalen courier console and earnings (German) |
| `customer@tipami.test` | `tipami-demo` | Alex Rivera | `customer` | Saved places, delivery addresses, orders, and farm shares |

## Simulating a Live Delivery

Because demo couriers are fictional, no physical phone is streaming GPS locally. Use the built-in simulator to assign a ready delivery order and walk a courier through pickup and dropoff using the real GPS ping pipeline:

```bash
./buddy simulate:delivery
# Or target a specific order with custom pacing
./buddy simulate:delivery --order 42 --steps 16 --interval 750
```

Open the order's `/track?code=<token>` page in your browser while the command runs to watch the courier move, status transitions stream via SSE, and the ETA recalculate live.

## Optional Local Integrations

### Stripe Sandbox Payments

Tipami works without Stripe keys by recording demo orders directly. To exercise card checkout, destination charges, farm-share billing, and dine-in split check payments locally, add keys from a **Stripe test sandbox** to `.env`:

```env
STRIPE_SECRET_KEY=sk_test_...
STRIPE_PUBLISHABLE_KEY=pk_test_...
TIPAMI_STRIPE_CONNECT_ENABLED=true
STRIPE_ORDER_WEBHOOK_SECRET=whsec_...
STRIPE_CSA_WEBHOOK_SECRET=whsec_...
STRIPE_DINE_WEBHOOK_SECRET=whsec_...
```

Live Stripe keys (`sk_live_` / `pk_live_`) are rejected unconditionally in code and flagged by the `payments` safety guard.

### Local Private OSRM Road Routing

When no OSRM engine is configured, buyer tracking still displays the map, courier pin, and order status. To draw road-following polylines for car and bicycle couriers locally, start loopback-only OSRM instances and point `.env` at them:

```env
TIPAMI_OSRM_LA_CAR_URL=http://127.0.0.1:15080
TIPAMI_OSRM_LA_BIKE_URL=http://127.0.0.1:15081
TIPAMI_OSRM_NRW_CAR_URL=http://127.0.0.1:15082
TIPAMI_OSRM_NRW_BIKE_URL=http://127.0.0.1:15083
```

See [Delivery and Live Tracking](/features/delivery-and-tracking) for graph-building details.

## Verification Commands

Before committing changes, run Tipami's standard verification suite:

```bash
./buddy lint                 # Pickier linter (auto-fix with ./buddy lint:fix)
./buddy typecheck            # TypeScript 7 check across app/, config/, resources/, routes/
./buddy lang:check --strict  # Verify en/de/nl translation parity
./buddy test                 # Unit and feature test suite
./buddy docs:links:check     # Verify internal documentation links resolve
./buddy build:docs           # Build the BunPress documentation site
```
