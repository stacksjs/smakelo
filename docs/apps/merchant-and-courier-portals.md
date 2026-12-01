# Merchant and Courier Portals

Every operator screen in Tipami is discovered dynamically from `GET /api/me` (`app/Actions/Account/surfaces.ts`). When someone signs in on `/account`, Tipami inspects their roles, permissions, team-owned businesses, and courier profile, then renders links only for the screens they are actually entitled to open.

## Account Hub and Multi-Business Support

- A customer sees their profile, saved delivery addresses, orders, saved places, and farm shares.
- A merchant with one restaurant sees direct links for that restaurant's orders board, menu and hours, table codes (if the place offers dine-in), and earnings.
- A merchant who runs multiple places (such as Dora Ellis running Marisol Cocina and The Salted Anchor) sees links grouped by business, and opening `/manage` without `?business=<slug>` presents a business picker instead of guessing.
- A farm has no dining tables, so Tipami omits the table codes link and instead unlocks the seasonal shares section inside Manage.

## Merchant Screens

### Kitchen Orders Board and Busy Mode (`/kitchen`)

![Kitchen orders board with busy mode controls](/screens/kitchen/merchant-desktop.png)

Backed by `GET /api/merchant/{slug}/board`, `GET /api/merchant/{slug}/kitchen-status`, `POST /api/merchant/{slug}/busy-mode`, and `POST /api/merchant/orders/{id}/status` (permission `business.board`):

- **Kitchen busy mode (`KitchenBusyBar.stx`):** One-click prep time bumps (`Normal`, `+10m rush`, `+20m rush`) and temporary incoming-order pauses (`Pause 30m`, `Pause today`, `Resume orders`) that immediately update quoted pickup/delivery ETAs.
- **Unaccepted order escalation (`EscalateUnacceptedOrders` job):** Automatically flags overdue tickets and sends merchant alerts before a diner waits too long.
- Lists incoming and active orders oldest-first across delivery, pickup, scheduled handoffs, dine-in rounds, and farm boxes.
- Advances orders through the kitchen lifecycle; marking a platform delivery order ready (`SHIPPED`) triggers courier dispatch offers immediately and pushes real-time tracking updates to buyers.
- Shows the confirmed destination, current handoff instructions, call action, and customer photos on active deliveries fulfilled by the business. The board refreshes as the buyer edits the handoff. Finished orders omit these details.
- Surfaces customer reviews awaiting a merchant response (`POST /api/reviews/{id}/respond`).

### Menu, Hours, Growth Tools, and Tabs (`/manage`)

![Merchant management dashboard with analytics, menu importer, photos, and waitlist](/screens/manage/merchant-desktop.png)

Backed by `GET /api/manage/{slug}` and its sub-endpoints (permission `business.manage`):

- **30-day merchant analytics (`GET /api/merchant/{slug}/analytics`):** Tracks order count, gross menu sales, repeat diner rate, top dishes with thumbs-up approval percentages, and estimated commissions saved compared to 25% delivery apps.
- **Quick paste-text menu import (`POST /api/merchant/{slug}/menu/import-preview`, `POST /api/merchant/{slug}/menu/import-apply`):** Parses pasted plain text into menu sections, prices, dietary tags, and allergens with a live preview before applying.
- **Real restaurant and dish photos (`POST /api/merchant/{slug}/photos`):** Uploads real kitchen photography with automatic EXIF metadata stripping and hero photo selection.
- **Loyalty punch card and ESC/POS thermal printer (`POST /api/merchant/{slug}/loyalty`, `POST /api/merchant/{slug}/printer`):** Configures neighborhood punch card rewards and local-network Epson/Star thermal receipt printers (port 9100).
- **Live dine-in waitlist host stand (`GET /api/merchant/{slug}/waitlist`, `POST /api/merchant/{slug}/waitlist/toggle`, `POST /api/merchant/{slug}/waitlist/{uuid}/status`):** Enables remote waitlist sign-ups and notifies, seats, or removes waiting parties.
- **Menu items (`/menu-item`):** Create new dishes (`POST /api/manage/{slug}/items`), edit details (`POST /api/manage/{slug}/items/{id}/details`), quick-toggle price/availability (`POST /api/manage/{slug}/items/{id}`), and archive or restore items (`POST /api/manage/{slug}/items/{id}/archive`).
- **Modifier groups (`/menu-options`):** Manage required/optional option groups, selection limits, and price deltas with optimistic revision checks (`GET/POST /api/manage/{slug}/items/{id}/options`).
- **Menu availability windows (`/menu-availability`):** Schedule per-item or per-category serving hours in market time (`GET/POST /api/manage/{slug}/menu-availability`).
- **Split opening hours:** Publish single or multiple non-overlapping shifts per weekday, including overnight closing times (`POST /api/manage/{slug}/hours`).
- **Fulfilment settings:** Toggle delivery, pickup, dine-in, and self-delivery (`POST /api/manage/{slug}/fulfilment`).
- **Dining tables and tabs:** Add/edit/rotate tables, close empty tabs, inspect paid dine-in shares, and issue share refunds.
- **Review QR code (`/review-code`):** Download or print a counter review QR code (`GET /api/manage/{slug}/review-code`).
- **Farm season (farmers only, `shares.manage`):** Inspect active CSA plans, enrolled members, upcoming boxes, and packing holds (`GET /api/manage/{slug}/shares`).
- **Stripe Connect onboarding:** When `TIPAMI_STRIPE_CONNECT_ENABLED=true`, business team owners can start or resume Stripe Connect onboarding (`GET /api/manage/{slug}/stripe-connect`, `POST /api/manage/{slug}/stripe-connect/onboarding`, rate-limited to 5 requests/minute).

### Printable Table Codes (`/codes/[slug]`)

Backed by `GET /api/manage/{slug}/codes` (permission `business.codes`):

- Renders one printable SVG QR card per active dining table, pointing to the storefront origin (`/t/{qr_token}`).
- Always requires authentication and team membership so strangers cannot read table tokens.

## Courier Portal

### Courier Onboarding via Invitations

Administrators invite new couriers to a market from Operations (`POST /api/admin/courier-invitations`). The invited user signs into their matching account, previews the invitation (`POST /api/courier-invitation/preview`), selects their vehicle type (`bicycle` or `motor_vehicle`), and accepts (`POST /api/courier-invitation/accept`).

### Courier Console (`/courier`)

![Courier mobile dispatch console](/screens/courier/courier-mobile.png)

Designed for phones (and packaged into the native Craft iOS/Android app), backed by `GET /api/courier/{id}/console`:

- **Upfront pay transparency:** Every incoming offer breaks down base delivery fee, full customer tip, distance, and estimated total payout before the courier accepts.

- **Shift toggle:** Go online or offline (`POST /api/courier/{id}/shift`). Going offline automatically withdraws any pending delivery offer so the order moves on to the next courier.
- **Vehicle profile:** Switch between `bicycle` and `motor_vehicle` (`POST /api/courier/{id}/vehicle`), which determines the OSRM routing profile on future assignments.
- **Incoming offers:** Displays pending 60-second delivery offers with accept/decline controls (`POST /api/delivery-offers/{id}/respond`).
- **Active stops:** Shows the pickup stop followed by the dropoff stop with `start`, `complete`, and `fail` actions (`POST /api/courier/stops/{id}/{action}`).
- **GPS location streaming:** The web console posts live fixes to `POST /api/courier/{id}/ping` and flushes offline fixes to `POST /api/courier/{id}/pings`. In the native app, Share position starts the Craft recorder after permission is granted. The app uploads batches in the foreground with the original timestamps. Stop sharing ends the recording, and the same courier can sync unsent fixes after reconnecting.

## Earnings and Statements (`/earnings`)

Both merchants and couriers open `/earnings` (permission `earnings.read.own`) to view their ledger balance (`GET /api/money/{partyType}/{id}`), broken down by currency and settlement status (`available`, `pending`, `unearned`) with cursor pagination (`?currency=&before=`).
