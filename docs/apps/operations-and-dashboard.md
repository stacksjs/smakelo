# Operations and Dashboard

Tipami provides two complementary views for marketplace operators:

1. **Storefront operator screens (`/admin`, `/claims`, `/earnings`)** accessible to both `admin` and `demo-operator` accounts directly on the main site.
2. **The Stacks Admin Dashboard (`https://smakelo-ops.stacksjs.com/marketplace` in production, or `./buddy dev --dashboard` locally)** hosts Marketplace operations for `admin` and `demo-operator` accounts. Framework administration requires the `admin` role.

![Marketplace operations guards and listing controls](/screens/admin/ops-desktop.png)

## The Six Automated Safety Guards

Tipami makes explicit promises about its public demonstration data. Rather than hoping code changes never break them, `app/Actions/Admin/guards.ts` (`GET /api/admin/guards`) verifies every promise directly against the live database and repository files:

| Guard key | What it verifies |
| --- | --- |
| `payments` | Stripe uses a complete sandbox key pair or is intentionally unconfigured. Live keys, including restricted live keys, and incomplete or invalid test keys fail the check. |
| `reviews` | Zero rows in `business_reviews` belong to a non-partner (`is_partner = 0`) business. |
| `orders` | Zero rows in `orders` belong to a non-partner (`is_partner = 0`) business. |
| `contact` | Zero rows in `customers` carry a reachable real email address (all demo/visitor emails end in `@demo.tipami.invalid` or `.test`). |
| `noindex` | `resources/partials/head.stx` includes `noindex` meta instructions. |
| `robots` | `public/robots.txt` includes `Disallow: /`. |

Operators can inspect the live pass/fail status of all six guards on `/admin` and under the **Demo checks** tab of the Marketplace Dashboard.

## Marketplace Operations Tabs

The native Stacks Dashboard view (`resources/views/dashboard/marketplace.stx`) groups eleven operational work queues under **Marketplace → Operations** (`/marketplace`):

1. **Claims (`claims.read`, `claims.decide`):** Review pending ownership, correction, and removal requests from businesses and approve or reject them (`GET /api/claims`, `POST /api/claims/{id}/{decision}`).
2. **Listings (`listings.curate`, `listings.merge`):** Search all listings, edit listing metadata with revision checks (`GET/POST /api/admin/listings/{slug}/details`), hide or restore listings (`POST /api/admin/listings/{slug}/hide|restore`), inspect Stripe Connect readiness when enabled, and compare or permanently merge duplicate directory listings (`GET/POST /api/admin/listings/{slug}/merge`). Merged slugs automatically redirect with HTTP `308`.
3. **Markets (`markets.read`, `markets.manage`):** Inspect active markets and pause or resume new orders and farm-share sign-ups per market (`GET /api/admin/markets`, `POST /api/admin/markets/{id}/orders`).
4. **Courier Coverage (`couriers.manage`, `couriers.invite`):** View real-time courier availability (`available`, `offered`, `on_delivery`, `on_break`, `offline`), assign or remove couriers across markets (`POST /api/admin/courier-coverage/{courier}/{market}`), release stalled unstarted assignments (`POST /api/admin/delivery-assignments/{id}/release`), and issue or revoke courier invitations (`GET/POST /api/admin/courier-invitations`).
5. **Delivery Issues (`deliveries.read.issues`, `deliveries.retry`, `deliveries.cancel`):** Inspect failed pickup or dropoff stops with courier reasons, authorize replacement pickups (`retry`), cancel undeliverable orders (`cancel`), and retry failed payment refunds (`retry-refund`).
6. **Farm Box Holds (`shares.review_holds`):** Review grouped CSA packing holds across farms and markets (`GET /api/admin/farm-box-holds`).
7. **Payment Review (`payments.review`)** covers cancelled-order payments (`GET /api/admin/cancellation-payments`, `POST .../retry`) and dine-in share refunds (`GET /api/admin/dine-refunds`, `POST .../recheck`). The merchant transfers queue shows wallet-funded payouts waiting for Stripe funds, waiting for confirmation, or needing review (`GET /api/admin/wallet-transfers`). Choose **Recheck transfer** to look up the original Stripe attempt and retry it when eligible (`POST /api/admin/wallet-transfers/{id}/recheck`). When Connect is enabled, the available and pending sandbox card balances appear separately in USD and EUR (`GET /api/admin/connect-transfer-balance`). Only the available balance can fund a platform transfer.
8. **Balances (`earnings.read.all`, `payouts.record`):** View outstanding ledger balances for every business, courier, platform, and tax party grouped by currency (`GET /api/money/balances`) and record idempotent payouts (`POST /api/money/{partyType}/{id}/payout`).
9. **Demo Checks (`guards.read`):** Live output of the six automated safety guards.
10. **Review Reports (`listings.curate`):** Read reports submitted from published reviews and dismiss them or hide the review (`GET /api/admin/review-flags`, `POST /api/admin/review-flags/{id}/decide`). Hiding a review removes it from the public page and recomputes the business rating from its published reviews.
11. **Order Support (`payments.review`):** Review buyer reports, approve a refund or new wallet credit, decline a report, and recheck uncertain refunds. **Recent resolutions** shows the latest 20 confirmed refunds, credit grants, and declined reports. For a refund funded by the buyer’s original wallet credit, the row shows the amount returned to that wallet. The historical audit lists earlier ledger-only refunds for review. Enter the buyer’s order number and choose **Find order** to see its open reports, refund audit entries, and resolutions, including those outside the recent 20. **Clear search** restores the full queue. The order lookup uses the same private queue endpoint with an additional `orderId` parameter.

In **Payment review**, choose **View Stripe refund** for a cancelled order to see verified card charges, confirmed refunds, and the amount still outstanding (`GET /api/admin/cancellation-payments/{id}/refund-evidence`). The details include separately charged changes and any amount still pending at Stripe. If the card is unavailable, arrange another way to reimburse the buyer. If the customer disputed the charge, review the dispute in Stripe. The payment recheck still reconciles verified refunds and retries eligible charges.

In **Order Support**, choose **Check Stripe balance** for a failed refund under settlement review. Marketplace verifies the original charge, refund, and Stripe balance transactions and shows whether the returned funds are pending or available. A disputed charge directs the operator to review the dispute in Stripe before reimbursing the buyer. Verified return amounts remain visible for reconciliation. The failed card amount is in the order currency. The net balance credit is in Stripe’s settlement currency, which can differ. Any wallet credit already restored stays visible on the report. The check uses the private `GET /api/admin/issues/{id}/settlement` endpoint and leaves the report in review for reimbursement.

Order links carry the selected order between **Delivery Issues**, **Order Support**, and **Payment Review**. Payment Review stores a submitted cancellation lookup in the URL, so an operator can bookmark the result or return to it with the browser’s Back button. **Clear search** removes the order lookup and leaves the payment queues available.

## Dashboard Sidebar Configuration

`config/dashboard.ts` wires Tipami's custom Marketplace navigation directly into the Stacks dashboard alongside built-in model browsers (`/models/order`, `/models/courier`, `/models/delivery-route`), commerce, marketing, analytics, and data views, while disabling unused Library and Content sections.

The Marketplace navigation gives operators direct access to **Delivery issues**, **Order support**, **Payment review**, and **Courier coverage**. Each link opens its queue in Marketplace Operations.
