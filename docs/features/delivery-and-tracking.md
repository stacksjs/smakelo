# Delivery and Live Tracking

When a partner kitchen marks a platform delivery order ready, Tipami dispatches it to nearby couriers through timed offers, records GPS pings as the courier moves, draws road-following routes via private OSRM engines, and streams live updates to the customer.

![Live order tracking screen with route map and order status](/screens/track/guest-desktop.png)

## Dispatch and Courier Offers

Platform delivery dispatch is orchestrated by `app/Actions/Delivery/dispatch.ts`:

1. When a merchant advances a `DELIVERY` order (where `self_delivery = 0`) to `SHIPPED`, `offerReadyDeliveries()` selects the nearest active courier assigned to that market who has no pending offer and has not already declined or timed out on that order (or retry round).
2. Tipami inserts a pending row in `delivery_offers` expiring in **60 seconds** and schedules an `ExpireDeliveryOffer` job on the `delivery-offers` queue.
3. The courier sees the pickup business name, pickup address, and countdown in their [Courier Console](/apps/merchant-and-courier-portals#courier-console) and responds via `POST /api/delivery-offers/{id}/respond`:
   - **Accept:** Creates a `delivery_routes` row (recording the courier's `vehicle_type`) with two sequential `delivery_stops` (sequence `1` = `pickup`, sequence `2` = `dropoff`), transitions the courier to `on_delivery`, and attributes provisional `delivery_fee` and `tip` ledger entries to that courier.
   - **Decline or expire:** Marks the offer `declined` or `expired` and immediately offers the delivery to the next nearest eligible courier.
4. Taking a courier off shift or removing their market coverage inside a transaction automatically withdraws any pending offer and re-dispatches the order.

Merchants that handle their own drivers set `self_delivery = 1` in Manage; those orders skip platform courier dispatch.

## Courier sandbox payout setup

Couriers start Stripe-hosted onboarding from the Courier Console on web or mobile. Tipami uses the country of their assigned market. Operations can check the same payout status from the courier’s Marketplace balance statement.

Tipami checks Stripe when the courier returns or asks to check again. The account is ready when Stripe confirms active transfers and enabled payouts. Setup and readiness are separate from recording an earned payout in the ledger.

## Stop Progression and GPS Pings

Couriers advance their active stop in strict sequence through `POST /api/courier/stops/{id}/{action}` (`start`, `complete`, or `fail`):

- **Start (`start`):** Moves the stop from `pending` to active and starts the route on pickup so GPS pings begin updating ETAs.
- **Complete (`complete`):** Requires the stop to have been started first; a dropoff cannot be completed until its matching pickup stop is completed. Completing a CSA box dropoff also records the box handoff via `recordCsaBoxHandoff()`. Once dropoff completes, Tipami marks the order `DELIVERED`, unlocks the courier's ledger entries as `available`, and checks for the next waiting delivery.
- **Fail (`fail`):** Requires a human-readable reason (up to 240 characters). Failing a pickup skips its paired pending dropoff. Failed stops surface immediately in Operations under **Delivery issues**.

### Live and Offline GPS Streaming

The courier console and native Craft mobile app stream device coordinates to two endpoints:

- `POST /api/courier/{id}/ping` records a single live GPS fix (`latitude`, `longitude`, optional `accuracy`, `speed`, `heading`, `recordedAt`).
- `POST /api/courier/{id}/pings` uploads an offline batch (up to `courierPingBatchLimit` fixes collected while the phone had no cellular signal). Earlier fixes preserve their original `recordedAt` timestamps while the newest fix advances route ETA calculations.

## Live Buyer Tracking

Every order receives a random 24-character hex `tracking_token`. Anyone with the tracking URL (`/track?code=<token>`) can watch progress without signing in, and tokens cannot be guessed by incrementing order IDs.

- **Snapshot:** `GET /api/orders/track/{token}` returns order status, fulfilment mode, courier progress, ETA, and review link (always served with `Cache-Control: private, no-store`).
- **Real-time push and Live Activities:** `GET /api/orders/tracking/events` (with header `x-tracking-code`) opens a Server-Sent Events stream backed by `@stacksjs/realtime` on channel `private-order.{orderId}.tracking` with an 8-second heartbeat. Whenever the kitchen, courier, or operations updates the order or stop, `publishTrackingChange()` notifies connected clients to refresh the snapshot. Native apps can also register Live Activity push tokens at `POST /api/orders/track/{token}/activity`.
- **Dropoff details, entrance pins, messages, and photos:** Buyers can update handoff preference (`door` vs. `hand`), delivery instructions, contact phone, and entrance/parking pins (`POST /api/orders/track/{token}/delivery`), upload a doorstep guide photo (`POST /api/orders/track/{token}/guide-photo`), and message their assigned courier (`GET/POST /api/orders/track/{token}/messages`). Assigned couriers receive the pins, message thread (`GET/POST /api/courier/{id}/orders/{orderId}/messages`), and can upload proof-of-delivery photos (`POST /api/courier/{id}/stops/{stopId}/photo`).
- **Post-placement order adjustments:** Buyers can quote and apply changes to tip, priority delivery speed, items, or delivery address from the tracking page (`GET/POST /api/orders/track/{token}/adjustments` and `.../adjustments/quote`), settling any positive delta through Stripe (`.../pay`, `.../confirm`).
- **Road route overlay:** `GET /api/orders/track/{token}/route` returns a GeoJSON-derived `[latitude, longitude]` road polyline from the courier's latest confirmed GPS fix to the active stop.
- **Post-delivery rating:** Once delivered, the buyer can rate the restaurant, dishes, and courier together at `GET/POST /api/orders/track/{token}/rating`.

## Private Loopback OSRM Road Routing

Tipami never sends customer or courier coordinates to a public third-party routing API. Instead, `app/Actions/Delivery/road-routing.ts` queries private, loopback-only (`127.0.0.1` or `[::1]`) OSRM engines prepared per market and vehicle profile:

| Market | Car and motor scooter (`motor_vehicle`) | Bicycle (`bicycle`) |
| --- | --- | --- |
| Los Angeles | `TIPAMI_OSRM_LA_CAR_URL` | `TIPAMI_OSRM_LA_BIKE_URL` |
| Nordrhein-Westfalen | `TIPAMI_OSRM_NRW_CAR_URL` | `TIPAMI_OSRM_NRW_BIKE_URL` |

Key routing behaviors:

- Couriers select `bicycle` or `motor_vehicle` when accepting an invitation and can change it anytime in the courier console (`POST /api/courier/{id}/vehicle`).
- Dispatch snapshots `vehicle_type` onto `delivery_routes` so tracking always queries the profile used for that assignment.
- Routes are cached for 30 seconds and refreshed only when the courier moves at least 60 meters (`roadRefreshMeters = 60`), with a 1.8-second request timeout and a 128 KB response cap.
- If an engine is not configured or temporarily unavailable, tracking degrades gracefully: buyers still see the map, pins, status, and ETA.

### Building OSRM Graph Artifacts

Build fresh graphs off the production host using the **Build road graphs** GitHub workflow (`.github/workflows/road-graphs.yml`) with a published Geofabrik archive date (`YYMMDD`):

```bash
gh workflow run road-graphs.yml -f snapshot=261128
```

Each job verifies the Geofabrik checksum, extracts/partitions/customizes the MLD graph in Docker with `--network none`, validates sample routes over loopback, and publishes a 7-day archive with its `sha256sum` file and runtime manifest.

### Installing and Refreshing OSRM Graphs

Use the Linux host that runs the Tipami API so it can reach the private listeners. The host needs Docker Engine 28 or newer with default bridge routing, systemd, `jq`, and `zstd`. Allow disk space for the installed graph, its replacement, and a staging copy of the compressed archive for each slot. Build the archives on GitHub Actions and download the four artifacts from the same successful run. [Docker port publishing](https://docs.docker.com/engine/network/port-publishing/)

Install the service files once on that host from a trusted checkout whose pinned OSRM image matches the artifacts.

```bash
sudo install -D -m 0644 scripts/road-graph-runtime.sh /opt/tipami-road-routing/scripts/road-graph-runtime.sh
sudo install -D -m 0644 scripts/serve-road-graph.sh /opt/tipami-road-routing/scripts/serve-road-graph.sh
sudo install -m 0644 cloud/road-routing/tipami-road-graph@.service /etc/systemd/system/
sudo systemctl daemon-reload
```

Keep each archive with its `.sha256` file. Install or refresh each slot with the same command. The version below is an example. Use the date on the downloaded artifacts.

```bash
sudo bash scripts/install-road-graph.sh los-angeles-car los-angeles-car-261128.tar.zst
sudo bash scripts/install-road-graph.sh los-angeles-bike los-angeles-bike-261128.tar.zst
sudo bash scripts/install-road-graph.sh nordrhein-westfalen-car nordrhein-westfalen-car-261128.tar.zst
sudo bash scripts/install-road-graph.sh nordrhein-westfalen-bike nordrhein-westfalen-bike-261128.tar.zst
```

The installer checks available space before copying the archive or extracting the graph. It verifies the archive and runs a route against the candidate before restarting the service. A failed activation restores the previous graph. After an interrupted activation, the next run restores the last verified graph before starting. Reapplying a healthy version keeps its service running. On boot, the service waits for the graph directory’s filesystem. The OSRM containers bind to loopback, mount their graphs read-only, and suppress request logs.

Point the production deployment variables at `http://127.0.0.1:15080`, `:15081`, `:15082`, and `:15083` in the same order. After deployment, verify an active buyer route in each market and vehicle mode. After those checks, remove older inactive releases from `/var/lib/tipami-road-routing/<slot>/releases`, keeping the active graph and its preceding verified version.

## Delivery Issues, Release, Retry, and Cancellation

When a delivery stalls or fails, operators resolve it from Operations (`/admin`) or the Marketplace Dashboard:

- **Release an unstarted assignment (`POST /api/admin/delivery-assignments/{id}/release`):** Frees a courier who has not started pickup, records a `delivery_assignment_releases` audit row with a reason, and re-offers the order.
- **Retry an interrupted delivery (`POST /api/admin/delivery-issues/{stop}/retry`):** Creates a `delivery_retries` round after operator confirmation and dispatches a replacement pickup.
- **Cancel an undeliverable order (`POST /api/admin/delivery-issues/{stop}/cancel`):** Cancels the order, marks provisional courier earnings `unearned`, and enqueues `ReconcileDeliveryCancellation` on the `delivery-refunds` queue to cancel or refund Stripe payments. Operators can re-trigger payment reconciliation via `POST /api/admin/delivery-issues/{stop}/retry-refund`.
