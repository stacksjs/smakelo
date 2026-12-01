# Dummy Test Accounts

Every seeded demo account in Tipami uses an `@tipami.test` address (RFC 2606 reserved `.test` TLD, unreachable by real email) and shares the development and demo password **`tipami-demo`** (defined once as `DEMO_PASSWORD` in `app/Actions/Account/surfaces.ts` and seeded by `./buddy seed:demo`).

Sign in on `/account` (or `/de/account` for German-locale accounts) with any email and password below.

![Tipami account sign-in screen](/screens/account/guest-desktop.png)

## All Seeded Test Users

| Username (Email) | Password | Name | Role | Market / Locale | What they operate |
| --- | --- | --- | --- | --- | --- |
| `customer@tipami.test` | `tipami-demo` | Alex Rivera | `customer` | Los Angeles (`en`) | Buyer account: saved places, delivery addresses, orders, wallet, loyalty, and farm shares |
| `nonna@tipami.test` | `tipami-demo` | Pia Marchetti | `merchant` | Los Angeles (`en`) | Single-restaurant merchant: Nonna Pia (`nonna-pia`) - kitchen board, manage, table QR codes, earnings |
| `tworooms@tipami.test` | `tipami-demo` | Dora Ellis | `merchant` | Los Angeles (`en`) | Multi-business merchant (team `Two Rooms`): Marisol Cocina (`marisol-cocina`) and The Salted Anchor (`the-salted-anchor`) |
| `laterne@tipami.test` | `tipami-demo` | Sabine Wirtz | `merchant` | Wuppertal, NRW (`de`) | German restaurant merchant: Zur Schwebenden Laterne (`zur-schwebenden-laterne`) |
| `cardoon@tipami.test` | `tipami-demo` | Iris Calloway | `farmer` | Los Angeles (`en`) | CSA farm operator: Cardoon Farm (`cardoon-farm`) - orders board, manage + seasonal shares, earnings |
| `berkelaue@tipami.test` | `tipami-demo` | Jost Wiggering | `farmer` | Gescher, NRW (`de`) | German CSA farm operator: Hofladen Berkelaue (`hofladen-berkelaue`) |
| `courier@tipami.test` | `tipami-demo` | Rosa Delgado | `courier` | Los Angeles (`en`) | Los Angeles courier (`Vespa Primavera`, `Vespa 2141`, `motor_vehicle`) - courier console and earnings |
| `courier-de@tipami.test` | `tipami-demo` | Mara Stein | `courier` | Nordrhein-Westfalen (`de`) | NRW German courier (`Riese & Müller Load`, `Bike 4201`, `bicycle`) - courier console and earnings |
| `ops@tipami.test` | `tipami-demo` | Nadia Osei | `demo-operator` | All markets (`en`/`de`/`nl`) | Marketplace operations: 6 safety guards (`/admin`), claims (`/claims`), full balance sheet and payouts (`/earnings`), Marketplace dashboard |

## Persona Breakdown and Screens Unlocked

When you sign in, `GET /api/me` (`app/Actions/Account/surfaces.ts`) inspects your roles, permissions, team businesses, and courier profile and links only the screens you can open.

### Customer (`customer@tipami.test`)

- **Credentials:** `customer@tipami.test` / `tipami-demo`
- **Screens:** `/account`, `/orders`, `/saved`, `/shares`, `/discover`, `/places/[slug]`, `/track`
- **Best for testing:** Saved delivery addresses, 1-tap reorder, Tipami wallet credit, loyalty punch cards, group split-pay orders, self-service support/refunds, and farm-share subscriptions.

### Single-Location Merchant (`nonna@tipami.test` and `laterne@tipami.test`)

- **English (Los Angeles):** `nonna@tipami.test` / `tipami-demo` (Pia Marchetti, Nonna Pia)
- **German (Wuppertal):** `laterne@tipami.test` / `tipami-demo` (Sabine Wirtz, Zur Schwebenden Laterne - open `/de/account`)
- **Screens:** `/kitchen?business=<slug>`, `/manage?business=<slug>`, `/codes/<slug>`, `/earnings?party=business:<id>`
- **Best for testing:** Kitchen orders board, busy mode and order pauses, menu/modifier editing, availability windows, paste-text menu import, photo uploads, dine-in waitlist, printable table QR codes, and merchant analytics.

### Multi-Restaurant Merchant (`tworooms@tipami.test`)

- **Credentials:** `tworooms@tipami.test` / `tipami-demo` (Dora Ellis, team `Two Rooms`)
- **Businesses:** `marisol-cocina` (Marisol Cocina) and `the-salted-anchor` (The Salted Anchor)
- **Best for testing:** The multi-business account hub grouping and `/manage` business picker when a single operator owns more than one venue.

### CSA Farm Operators (`cardoon@tipami.test` and `berkelaue@tipami.test`)

- **English (Los Angeles):** `cardoon@tipami.test` / `tipami-demo` (Iris Calloway, Cardoon Farm)
- **German (Gescher):** `berkelaue@tipami.test` / `tipami-demo` (Jost Wiggering, Hofladen Berkelaue - open `/de/account`)
- **Screens:** `/kitchen?business=<slug>`, `/manage?business=<slug>` (includes the seasonal CSA shares panel), `/earnings?party=business:<id>`
- **Note:** Farms do not serve dine-in tables, so `/codes/<slug>` is intentionally omitted from their account hub.

### Couriers (`courier@tipami.test` and `courier-de@tipami.test`)

- **English (Los Angeles, motor vehicle):** `courier@tipami.test` / `tipami-demo` (Rosa Delgado, `Vespa Primavera` / `Vespa 2141`)
- **German (NRW, bicycle):** `courier-de@tipami.test` / `tipami-demo` (Mara Stein, `Riese & Müller Load` / `Bike 4201` - open `/de/account`)
- **Screens:** `/courier?courier=<id>`, `/earnings?party=courier:<id>`
- **Best for testing:** Shift toggle, vehicle switching (`bicycle` vs `motor_vehicle`), 60-second delivery offers with upfront pay breakdown, pickup/dropoff stops, live and batched GPS pings, and courier earnings statements.
- **Additional fleet couriers (no login):** Seven additional LA demo couriers (`Tomas Neal`, `Priya Raman`, `Bea Whitfield`, `Ade Okonjo`, `Sam Ruiz`, `Nia Fletcher`, and `Ivan Petrov`) are seeded in the `couriers` table to populate fleet dispatch coverage and historical GPS delivery routes.

### Marketplace Operations (`ops@tipami.test`)

- **Credentials:** `ops@tipami.test` / `tipami-demo` (Nadia Osei, role `demo-operator`)
- **Screens:** `/admin`, `/claims`, `/earnings`, plus the Marketplace Operations tabs in the Stacks Dashboard
- **Best for testing:** The six automated safety guards, business ownership/removal claims, listing curation, courier coverage, delivery failure retries/cancellations, farm box holds, payment review, and platform-wide balances and payouts.

## Creating a Full Framework Admin Locally

`ops@tipami.test` carries the `demo-operator` role, which intentionally excludes destructive or framework-level `admin` permissions (`listings.merge`, `markets.manage`, `couriers.invite`, and framework administration in the Stacks Dashboard).

To create a local `admin` account for `./buddy dev --dashboard`:

```bash
./buddy user:add admin@example.com --role admin
```

## Ways to Sign In

### 1. Storefront, Mobile, and Desktop (`/account`)

Open `/account` (or `/de/account`, `/nl/account`), enter any email and `tipami-demo`, and submit. Native Craft iOS and Android apps store the returned bearer token in OS secure storage.

### 2. Local Debugbar One-Click Switcher (Development Only)

When running `./buddy dev` locally, `config/debugbar.ts` populates the Stacks Debugbar **Sign in as** picker directly from the seeded `@tipami.test` rows so you can switch personas in one click without typing credentials. The debugbar is automatically disabled in production.

### 3. Direct HTTP Login (`POST /login`)

For API testing with `curl` or scripts, exchange any demo email and password for a bearer token via the Stacks auth endpoint:

```bash
curl -sS -X POST http://localhost:3000/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"nonna@tipami.test","password":"tipami-demo"}'
```

Pass the returned `token` as `Authorization: Bearer <token>` on subsequent `/api/...` requests.

## Re-Seeding Demo Accounts

If you modify demo users locally and want to restore the clean fixture set:

```bash
./buddy seed:demo --fresh
```

`seed:demo --fresh` removes `.test` demo accounts and rebuilds all 9 personas, teams, menus, couriers, and historical orders while leaving any real non-`.test` user accounts untouched.

See [Roles, Teams, and Accounts](/architecture/roles-and-permissions) for the full RBAC permission matrix and [User Stories](/stories/) to watch recorded end-to-end walkthroughs for every single account above.
