# HTTP API Reference

Tipami mounts its JSON API under `/api` (`routes/api.ts`). Every endpoint calls the same action modules as the STX views so web pages, native Craft mobile/desktop apps, and external clients share identical behavior.

## Conventions

- **Authentication:** Send `Authorization: Bearer <token>` for account, merchant, courier, and operator endpoints. Missing credentials return `401`; insufficient role or team ownership returns `403`.
- **Guest identity:** Send `x-visitor: <token>` for anonymous browsing state (cart/checkout, saved places, guest addresses, guest orders, reviews, and CSA shares).
- **Caching:** Private, payment, tracking, and operator endpoints return `Cache-Control: private, no-store`.
- **Response envelope:** Successful responses return `{ "data": ... }`; errors return `{ "message": "...", "code": "..." }` with standard HTTP status codes (`401`, `403`, `404`, `409`, `422`, `502`, `503`).

## Discovery, Menus, and Reviews

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/businesses` | Public | Search places (`lat`, `lng`, `radius`, `q`, `type`, `open_now`, `partners_only`, `sort`, `limit`) |
| `GET /api/businesses/{slug}` | Public | Place details, hours, summary menu, reviews (`308` redirect if merged) |
| `GET /api/businesses/{slug}/menu` | Public | Full menu with modifier groups; accepts `?scheduledFor=<ISO-UTC>` |
| `GET /api/businesses/{slug}/order-times` | Public | Live 15-minute scheduling slots up to 7 days in market time |
| `GET /api/businesses/{slug}/reviews` | Public / Visitor | Reviews, rating stats, and `canReview` flag |
| `POST /api/businesses/{slug}/reviews` | Visitor / User | Submit a partner business review (1-5 stars, >= 20 chars) |
| `POST /api/reviews/{id}/helpful` | Visitor / User | Toggle a helpful vote on a review |
| `POST /api/reviews/{id}/respond` | Merchant | Publish an owner reply to a review |
| `GET /api/saved` | Visitor / User | List saved places |
| `POST /api/businesses/{slug}/save` | Visitor / User | Save or unsave a place |
| `POST /api/businesses/{slug}/claim` | Public | File a business ownership, correction, or removal claim |
| `POST /api/subscribe` | Public | Subscribe an email address (constant response for new vs. existing) |

## Ordering, Tracking, and Payments

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `POST /api/orders/quote` | Visitor / User | Price an order server-side without placing it |
| `POST /api/orders` | Visitor / User | Place an order with optional `placementKey` idempotency (`201` new, `200` replay, `409` conflict) |
| `GET /api/orders/attempts/{key}` | Visitor / User | Recover a placed order receipt after a lost response |
| `GET /api/orders/mine` | Visitor / User | Buyer's order history |
| `GET /api/orders/track/{token}` | Token | Public tracking snapshot for one order |
| `GET /api/orders/track/{token}/route` | Token | Private OSRM road polyline to the current stop |
| `GET /api/orders/tracking/events` | `x-tracking-code` | Live SSE stream of order and stop updates |
| `POST /api/orders/track/{token}/delivery` | Token | Update dropoff option, delivery instructions, entrance/parking pins, or contact phone |
| `POST /api/orders/track/{token}/activity` | Token | Register a native Live Activity push token for live order updates |
| `GET/POST /api/orders/track/{token}/messages` | Token | Read or send buyer-courier messages on an active delivery |
| `POST /api/orders/track/{token}/photos`, `DELETE .../photos/{uuid}`, `POST .../guide-photo`, `GET /api/orders/photos/{uuid}` | Token | Upload, delete, or read buyer guide photos and delivery proof photos |
| `GET/POST /api/orders/track/{token}/adjustments`, `POST .../quote`, `POST .../{id}/pay`, `POST .../{id}/confirm` | Token | Quote, submit, and settle post-placement edits (tip, priority, items, delivery address) |
| `GET/POST /api/orders/track/{token}/rating` | Token | Read or submit a post-delivery order, dish, and courier rating |
| `GET /api/orders/track/{token}/review-code` | Token | SVG receipt QR code opening the public review form |
| `POST /api/groups`, `GET /api/groups/{code}` | Visitor / User | Start or read a shared group order at a restaurant (rate-limited 10/min on create) |
| `POST /api/groups/{code}/lines`, `POST .../lines/{id}/remove` | Visitor / User | Add, update, or remove lines in a group order |
| `POST /api/groups/{code}/name`, `POST .../status` | Visitor / User | Rename a group member or change group status (`open`, `locked`, `cancelled`) |
| `GET /api/payment/notice` | Public | Reports whether Stripe sandbox checkout is configured |
| `POST /api/payment/{orderId}/intent` | Visitor / User | Create a Stripe sandbox PaymentIntent for an order |
| `POST /api/payment/confirm` | Visitor / User | Confirm a Stripe sandbox transaction |
| `POST /api/payment/order-webhook` | Stripe Sig | Signed webhook for Stripe Connect order settlement and reversals |

## Dine-In Tables and Split Check

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/table-sessions/{token}` | Table token | Resolve table QR, auto-open or join tab, return rounds and frozen bill |
| `POST /api/tabs/{id}/bill` | Table token | Freeze check with `single_payer`, `even`, or `by_item` split |
| `POST /api/tabs/{id}/bill/status` | Table token | Poll frozen bill payment progress |
| `POST /api/tabs/{id}/shares/{number}/checkout` | Table token | Start Stripe Checkout for one check share |
| `GET /api/dine-checkout/{reference}` | Visitor / User | Check dine-in share payment status |
| `POST /api/dine/billing/webhook` | Stripe Sig | Signed Stripe webhook settling dine-in shares |

## Farm Shares (CSA)

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/csa/{slug}/plans` | Public | List active CSA plans for a farm |
| `GET /api/csa/mine` | Visitor / User | List buyer's farm-share memberships |
| `POST /api/csa/join` | Visitor / User | Join a farm share (direct in demo or Stripe Checkout when billed) |
| `GET /api/csa/checkout/{checkoutId}` | Visitor / User | Poll Stripe Checkout status for a farm share |
| `POST /api/csa/mine/{id}/address` | Visitor / User | Update verified delivery address on a share |
| `POST /api/csa/{id}/{action}` | Visitor / User | `pause`, `resume`, or `cancel` a share |
| `POST /api/csa/billing/webhook` | Stripe Sig | Signed Stripe webhook for CSA subscription billing |

## Addresses and Accounts

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /api/addresses` | Visitor / User | List saved delivery addresses |
| `POST /api/addresses/confirm` | Visitor / User | Verify address against regional rooftop registry and sign 30-min token (20/min throttle) |
| `POST /api/addresses` | Visitor / User | Save a confirmed delivery address |
| `POST /api/addresses/{id}/remove` | Visitor / User | Delete a saved address |
| `GET /api/account` | Optional Bearer | Account summary and visitor state |
| `GET /api/me` | Bearer | Signed-in user, roles, permissions, operated businesses, courier profile, and allowed `surfaces` |
| `POST /api/account/link` | Bearer + Visitor | Merge current browser visitor history onto the signed-in account |

## Merchant Management

All merchant endpoints require a bearer token, the matching role permission, and team membership on `{slug}`:

| Method and path | Permission | Purpose |
| --- | --- | --- |
| `GET /api/merchant/{slug}/board` | `business.board` | Kitchen orders board and pending reviews |
| `POST /api/merchant/orders/{id}/status` | `business.board` | Advance or cancel an order on the board |
| `GET /api/manage/{slug}` | `business.manage` | Full management payload for a business |
| `GET /api/manage/{slug}/item-editor` | `business.manage` | Load item editor payload |
| `POST /api/manage/{slug}/items` | `business.manage` | Create a menu item (supports `requestId`) |
| `POST /api/manage/{slug}/items/{id}` | `business.manage` | Quick-update price, description, or availability |
| `POST /api/manage/{slug}/items/{id}/details` | `business.manage` | Save full item details |
| `POST /api/manage/{slug}/items/{id}/archive` | `business.manage` | Archive or restore a menu item |
| `GET/POST /api/manage/{slug}/items/{id}/options` | `business.manage` | Read or save modifier groups (revision-checked) |
| `GET/POST /api/manage/{slug}/menu-availability` | `business.manage` | Read or save scheduled item/category windows |
| `POST /api/manage/{slug}/hours` | `business.manage` | Save split opening hours per weekday |
| `POST /api/manage/{slug}/fulfilment` | `business.manage` | Toggle delivery, pickup, dine-in, and self-delivery |
| `GET/POST /api/manage/{slug}/promos`, `POST .../promos/{id}` | `business.manage` | List, create, or update merchant promo codes |
| `GET/POST /api/manage/{slug}/tables`, `POST .../tables/{id}` | `business.manage` | List, add, edit, or rotate dining tables |
| `GET /api/manage/{slug}/codes` | `business.codes` | Printable SVG QR codes for every active table |
| `GET /api/manage/{slug}/review-code` | `business.manage` | Printable SVG review QR code for the counter |
| `GET /api/manage/{slug}/dine-tabs`, `POST .../dine-tabs/{id}/close` | `business.manage` | Inspect dining tabs and close empty open tabs |
| `GET /api/manage/{slug}/dine-payments`, `POST .../dine-payments/{id}/refund` | `business.manage` | View paid dine-in shares and initiate share refunds |
| `GET /api/manage/{slug}/shares` | `shares.manage` | View farm CSA season, members, and packing holds |
| `GET /api/manage/{slug}/stripe-connect`, `POST .../onboarding` | Team owner | Inspect Stripe Connect readiness and start/resume onboarding (5/min rate limit) |

## Courier Console and Earnings

| Method and path | Auth / Scope | Purpose |
| --- | --- | --- |
| `GET /api/courier/{id}/console` | Matching courier | Shift state, vehicle type, active offer, open stops, daily stats |
| `POST /api/courier/{id}/shift` | Matching courier | Toggle online/offline shift |
| `POST /api/courier/{id}/vehicle` | Matching courier | Set `bicycle` or `motor_vehicle` |
| `POST /api/delivery-offers/{id}/respond` | Signed-in courier | Accept or decline a pending delivery offer |
| `POST /api/courier/stops/{id}/{action}` | Matching courier | Advance active stop (`start`, `complete`, `fail`) |
| `POST /api/courier/{id}/stops/{stopId}/photo` | Matching courier | Upload a proof-of-delivery photo for a stop |
| `GET/POST /api/courier/{id}/orders/{orderId}/messages` | Matching courier | Read or send messages with the buyer on an active delivery |
| `POST /api/courier/{id}/ping` | Matching courier | Submit a single live GPS ping |
| `POST /api/courier/{id}/pings` | Matching courier | Submit an offline batch of GPS pings |
| `POST /api/courier-invitation/preview`, `POST .../accept` | Bearer | Preview and accept a courier market invitation |
| `GET /api/money/{partyType}/{id}` | Own party or `earnings.read.all` | Paginated ledger statement (`business`, `courier`, `platform`, `tax`) |

## Operations and Administration

| Method and path | Permission | Purpose |
| --- | --- | --- |
| `GET /api/admin/guards` | `guards.read` | Run and return the six automated safety guards. Optional `locale` (`en`, `de`, `nl`) selects the language of the report. |
| `GET /api/admin/listings` | `listings.curate` | Search listings for curation with `q`. The response returns up to 60 rows in `data` and a `nextCursor`. Pass that cursor as `after` with the same search to get the next page. A null cursor marks the final page. |
| `GET/POST /api/admin/listings/{slug}/details` | `listings.curate` | Read or edit listing details with revision check |
| `POST /api/admin/listings/{slug}/{action}` | `listings.curate` | `hide` or `restore` a listing |
| `GET /api/admin/listings/{slug}/merge` | `listings.curate` | Preview duplicate merge candidates |
| `POST /api/admin/listings/{slug}/merge` | `listings.merge` | Permanently merge a duplicate listing into a target |
| `GET /api/claims`, `POST /api/claims/{id}/{decision}` | `claims.read` / `claims.decide` | Review and approve or reject claims |
| `GET /api/admin/markets`, `POST /api/admin/markets/{id}/orders` | `markets.read` / `markets.manage` | Inspect markets and pause/resume new orders |
| `GET /api/couriers-list` | `earnings.read.all` | List all couriers for operations |
| `GET /api/admin/courier-coverage`, `POST .../courier-coverage/{courier}/{market}` | `couriers.manage` | View courier capacity and assign/remove market coverage |
| `GET/POST /api/admin/courier-invitations`, `GET .../{id}/link`, `POST .../{id}/revoke` | `couriers.invite` | Manage courier onboarding invitations |
| `GET /api/admin/delivery-issues` | `deliveries.read.issues` | List failed or interrupted delivery stops |
| `POST /api/admin/delivery-assignments/{id}/release` | `deliveries.retry` | Release an unstarted courier assignment |
| `POST /api/admin/delivery-issues/{stop}/retry` | `deliveries.retry` | Authorize a replacement pickup |
| `POST /api/admin/delivery-issues/{stop}/cancel`, `POST .../retry-refund` | `deliveries.cancel` | Cancel an undeliverable order and reconcile refunds |
| `GET /api/admin/farm-box-holds` | `shares.review_holds` | List grouped CSA packing holds |
| `GET /api/admin/cancellation-payments`, `POST .../{id}/retry` | `payments.review` | Review and retry cancelled-order payment reconciliations |
| `GET /api/admin/dine-refunds`, `POST .../{id}/recheck` | `payments.review` | Review and recheck dine-in share refunds |
| `GET /api/money/balances` | `earnings.read.all` | Outstanding ledger balances for every party |
| `POST /api/money/{partyType}/{id}/payout` | `payouts.record` | Record an idempotent payout for a business or courier |
