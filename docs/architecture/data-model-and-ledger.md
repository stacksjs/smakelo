# Data Model, Ledger, and Imports

Tipami uses Stacks' model-driven SQLite workflow (`app/Models/*.ts` -> `database/migrations/*.sql`) with write transactions guarded by `sqliteWriteOptions()` so concurrent checkout, dispatch, billing, and payout writes stay consistent.

## Domain Models

The 43 application models in `app/Models/` organize cleanly into seven functional groups:

| Domain | Models |
| --- | --- |
| Directory and Discovery | `Market`, `Business`, `BusinessHour`, `BusinessPhoto`, `Category`, `Favorite`, `Claim`, `ListingMerge` |
| Reviews | `BusinessReview`, `ReviewPhoto`, `ReviewVote` |
| Menus and Ordering | `Product`, `ModifierGroup`, `Modifier`, `MenuAvailability`, `Order`, `OrderItem`, `OrderItemModifier`, `OrderIdempotency`, `OrderCancellation`, `Address` |
| Dine-In | `Table`, `Tab`, `DineTabShare`, `DineShareRefund` |
| Delivery and Couriers | `Courier`, `CourierMarket`, `CourierInvitation`, `CourierPing`, `DeliveryOffer`, `DeliveryRoute`, `DeliveryStop`, `DeliveryRetry`, `DeliveryAssignmentRelease` |
| Farm Shares (CSA) | `CsaPlan`, `CsaSubscription`, `CsaEnrollment`, `CsaInvoice`, `CsaBox` |
| Payments and Ledger | `Payment`, `BusinessConnectAccount`, `OrderConnectPayment`, `LedgerEntry` |

## Double-Entry Settlement Ledger

Every balance shown on `/earnings` and in the Marketplace Dashboard is summed directly from `ledger_entries` (`app/Actions/Money/statements.ts` and `settlement.ts`) rather than recomputed from orders.

Each ledger row resolves dynamically to one of three settlement states:

- **`available`:** Cleared funds eligible for payout.
  - Standard merchant revenue after payment settlement (and verified Stripe Connect transfer when linked).
  - Courier `delivery_fee` and `tip` rows once both pickup and dropoff stops are completed and the order is `DELIVERED`.
  - `DINE_IN` order rows once the parent tab is `closed` with all `dine_tab_shares` paid via verified Stripe PaymentIntents (or a verified Stripe `payments` row).
- **`pending`:** Funds attributed to an active order or awaiting Stripe transfer verification, completed courier dropoff, or closed dining tab.
- **`unearned`:** Reversed or forfeited amounts from cancelled/refunded orders or failed/skipped courier delivery stops (unless a later retry route is assigned to the same courier).

Payouts (`POST /api/money/{partyType}/{id}/payout`) accept an optional `requestId` for idempotent recording against a party's available balance in a specific currency (`usd` or `eur`).

## OpenStreetMap Directory Import Workflow

Real directory listings are imported into checked-in regional seed files (`database/data/osm-listings*.ts`) or reviewed against a live marketplace database without hitting Overpass at runtime:

### Updating Checked-In Seed Snapshots

```bash
./buddy import:places --region los-angeles
./buddy import:places --region wuppertal
./buddy import:places --region gescher
```

The importer queries Overpass for `restaurant`, `cafe`, `bakery`, `greengrocer`, and `farm` nodes within each region's bounding box, formats addresses according to `addressStyle` (`number-first` vs `street-first`), parses unambiguous `opening_hours` strings, and deduplicates slugs.

### Reviewing and Applying Updates to a Live Database

To refresh a running marketplace safely, write a snapshot file, preview exact changes, and apply only the reviewed selection:

```bash
./buddy import:places --region los-angeles --output /tmp/places.json
./buddy import:places:review /tmp/places.json
./buddy import:places:review /tmp/places.json --only node/416766635,node/439817143
./buddy import:places:review /tmp/places.json --only node/416766635,node/439817143 --apply "$reviewed_revision"
```

Safety guarantees of `import:places:review`:

- `reviewed_revision` hashes the snapshot and current database state for that exact selection; any change requires a fresh review.
- Claimed, hidden, merged, partner, and hand-curated listings stay protected under curation and are never overwritten.
- When an existing OpenStreetMap ID reports a different business name, the import stops that row for manual review. It keeps the last verified provider name separate from the listing’s public display name.
- Updates preserve existing listing URLs and buyer favorites. New entries remain discoverable directory listings (`is_partner = 0`) and never take orders.

## Regional Data Artifacts

### Ventura County Rooftop Address Index

Checkout and farm-share delivery confirmation read `app/Data/ventura-addresses.sqlite3` locally. The `.github/workflows/ventura-addresses.yml` workflow builds this SQLite index from the published USDOT National Address Database release and verifies sample municipal rooftops and parcel records. To refresh it, verify the artifact against `SHA256SUMS` and replace `app/Data/ventura-addresses.sqlite3`.

### Demo Order History Routes

When seeding an empty marketplace, `./buddy seed:demo` generates 600 invented orders through the real checkout pricing pipeline (576 completed across 36 days, including 384 Los Angeles deliveries with recorded car and bicycle GPS trajectories, plus 24 active kitchen and courier examples).

To regenerate the checked-in route fixtures (`database/data/demo-history-car.json` and `database/data/demo-history-bike.json`), run `.github/workflows/demo-history-routes.yml` with a successful **Build road graphs** run ID and replace both files together.
