# Ordering and Checkout

Tipami supports delivery, pickup, and scheduled ordering from partner merchants, with every price, fee, tax line, and schedule slot validated on the server.

## Server-Authoritative Pricing

Clients submit only product IDs, quantities, and selected modifier IDs to `POST /api/orders/quote` and `POST /api/orders`. Every unit price and modifier delta is read from the database in `app/Actions/Order/place.ts` and priced through a single shared function (`priceOrder` in `app/Actions/Order/pricing.ts`).

### Fee and Tax Arithmetic

All money values are integer cents:

- **Line total:** `(unitPriceCents + sum(modifier.priceDeltaCents * modifier.quantity)) * quantity`
- **Delivery fee (delivery orders only):** Flat base of `299` cents (`$2.99`) plus `85` cents per kilometer (`Math.round(km * 85)`), capped at `1200` cents (`$12.00`). Pickup and dine-in orders carry `0` delivery fee.
- **Service fee:** `Math.floor((subtotalCents * platformFeePercent) / 100)`, always rounded down.
- **Tax:** Calculated on `subtotalCents + deliveryFeeCents + serviceFeeCents`, never on tips.
  - **Exclusive markets** (Los Angeles, 9.5%): tax is added on top of the taxable amount.
  - **Inclusive markets** (Nordrhein-Westfalen, 19%): tax is extracted from the menu price so inclusive prices are never taxed twice.
- **Minimum order check:** Delivery orders below a business's minimum subtotal are flagged with `belowMinimum: true` and rejected at submission.

### Revenue Split Conservation

Every order immediately records its settlement split in `ledger_entries`:

| Party | Share |
| --- | --- |
| Business | Food subtotal and kitchen tip, plus the delivery fee and courier tip when its own team delivers. Inclusive VAT is withheld. |
| Marketplace courier | The delivery fee and courier tip for orders the marketplace dispatches. |
| Platform | Service fee only |
| Tax | Collected tax amount |

Because pricing and ledger attribution share one implementation, the customer total and the sum of party credits always reconcile to the cent.

The order stores who delivers at checkout. A merchant can change the delivery team for future orders while deliveries with a saved team are in progress. Complete any older open deliveries without a saved team before changing the setting.

## Menu Modifiers and Time-Windowed Availability

Menus (`GET /api/businesses/{slug}/menu`) return categories, items, modifier groups (required/optional, single or multi-select, min/max bounds, price deltas), and live availability.

Merchants can schedule availability windows (`menu_availabilities`) on individual items or entire menu categories in market local time (for example, breakfast items from `07:00` to `11:00`, or weekend specials):

- Passing `?scheduledFor=<ISO-UTC>` to `GET /api/businesses/{slug}/menu` evaluates availability at that chosen handoff time rather than the current clock.
- Submitting an item outside its active window returns `422` with code `menu_item_time_unavailable`.

## Scheduled Ordering

`GET /api/businesses/{slug}/order-times` returns available 15-minute handoff slots up to 7 days in advance in the business's market timezone (`app/Actions/Order/order-times.ts`):

- The earliest slot accounts for the merchant's configured `prep_time_minutes`.
- Slots are stepped as real UTC instants and evaluated in the market's IANA timezone, so spring-forward nonexistent clock times are never offered and fall-back repeated hours keep distinct UTC instants.
- If a market's orders are paused by operations (`markets.orders_paused = 1`), scheduling and checkout reject new orders cleanly with code `market_orders_paused`.

## Rooftop Delivery Address Confirmation

Before a delivery order can be quoted or placed, Tipami confirms the destination address against authoritative regional address registries (`POST /api/addresses/confirm`, rate-limited to 20 requests/minute):

| Market | Authoritative address source |
| --- | --- |
| Los Angeles (LA County) | Los Angeles County Countywide Address Management System (CAMS) |
| Los Angeles (Ventura County) | Local rooftop SQLite index (`app/Data/ventura-addresses.sqlite3`) built from the USDOT National Address Database |
| Nordrhein-Westfalen | Geobasis NRW Gebäudereferenzen OGC API (`ogc-api.nrw.de/gebref/v1/`) |

A verified lookup returns a normalized address, coordinates, and an HMAC-SHA256 signed `confirmationToken` valid for 30 minutes and bound to the buyer (`userId` or `visitorToken`) and market. Buyers can either pass the token directly at checkout or save it into their address book (`POST /api/addresses`).

## Placement Idempotency and Lost-Response Recovery

Network drops or mobile navigation during checkout can leave a buyer unsure whether their order went through. Tipami solves this with `order_idempotency` (`app/Actions/Order/placement-attempt.ts`):

1. The checkout client generates a `placementKey` and sends it with `POST /api/orders`.
2. Submitting the same `placementKey` with the same order fingerprint replays the original `200` receipt instead of creating a duplicate order.
3. Submitting the same `placementKey` with a different basket returns `409 Conflict` (`order_attempt_conflict`).
4. If the browser lost the response, `GET /api/orders/attempts/{key}` recovers the placed receipt for that buyer without charging or creating a second order.

## Stripe Sandbox and Stripe Connect Payments

Tipami supports two sandbox payment flows (never live keys):

- **Direct sandbox card checkout:** When `STRIPE_SECRET_KEY` (`sk_test_...`) and `STRIPE_PUBLISHABLE_KEY` (`pk_test_...`) are configured, `POST /api/payment/{orderId}/intent` creates a PaymentIntent and `POST /api/payment/confirm` verifies it.
  - Each new pickup or delivery records whether card checkout was enabled when it was placed. If it has an amount due, the kitchen can cancel while payment is pending and can start cooking after Stripe confirms it. Orders placed in the cardless demo can proceed immediately.
  - The signed order-payment webhook also verifies direct payments with Stripe. This releases a paid ticket even if checkout closes before the browser reports success.
  - Before opening an unpaid Stripe form, Tipami limits that PaymentIntent to supported checkout methods. Card and Link remain available where Stripe supports them, with iDEAL available for eligible EUR checkout. Tipami keeps the same payment intent if the buyer returns and waits for confirmation before releasing the kitchen ticket.
  - Craft checkout uses the same quote and placement endpoints. Placement checks the reviewed total inside its transaction, and the app saves the submitted request in the buyer's private device storage before sending it. Reopening checkout checks the original placement key before retrying.
  - Craft opens Stripe in the system browser. The browser link grants access to payment for one owned order for 30 minutes. The app checks the order with Tipami after the buyer returns, so closing the browser does not mark an unpaid order as paid.
- **Stripe Connect destination charges:** When `TIPAMI_STRIPE_CONNECT_ENABLED=true` and `STRIPE_ORDER_WEBHOOK_SECRET` are configured, Stripe must confirm that a linked merchant can receive funds before Tipami saves a pickup or delivery order that requires payment. If the account is still onboarding or Stripe cannot verify it, the buyer keeps their basket and can retry. Tipami checks the account again before creating the PaymentIntent.
  - Tipami saves the verified destination allocation in `order_connect_payments` inside the same write transaction as the order.
  - Stripe receives the merchant destination account and an `application_fee_amount` equal to `platform_cents + courier_cents + tax_cents`.
  - Set `TIPAMI_STRIPE_EUR_CHECKOUT_CONFIGURATION` to the dedicated Stripe sandbox payment method configuration ID (`pmc_…`) with card and iDEAL enabled. Tipami requests it for new one-time EUR destination charges. USD destination charges and mixed wallet and Stripe payments use cards. Eligible buyers choose iDEAL in Stripe's form and authorize the payment at Stripe's test bank. If the bank refuses, the buyer returns to the same payable order and can retry or choose another method. The kitchen stays on hold until Stripe confirms settlement.
  - The webhook at `POST /api/payment/order-webhook` listens for `payment_intent.succeeded`, `payment_intent.canceled`, and `charge.updated`, verifying that the Stripe charge, transfer, and application fee match the saved allocation before marking the merchant's ledger balance `available`.
  - A `refund.failed` event for a previously confirmed support refund moves it back to Marketplace Order Support. Tipami matches the saved refund, original payment, currency, and card portion before placing related refunds in review. The original ledger entries and any restored wallet credit remain available for reconciliation.
  - When Stripe settles a transfer in another currency, Tipami verifies its amount against the original charge's Stripe balance transaction. The order, tax, ledger, and buyer refund use the checkout currency.
  - Cancelling a paid order verifies both the transfer reversal and application fee refund before settling.

## Order support refunds

For an approved support refund on a direct or Connect Stripe card payment, Tipami queues a refund against the verified original sandbox payment. Tracking shows the refund as processing until Stripe confirms it. A failed refund leaves the ledger untouched. Operations can recheck an uncertain result without sending another refund request. Older reports with internal ledger entries and no Stripe confirmation remain separate from these requests.

Marketplace operators can open **Order support** to see the affected items and requested amount. They can approve a card refund, issue wallet credit, decline a claim, or recheck an uncertain Stripe result. Earlier refunds recorded only in the ledger appear in a read-only audit list.

The restaurant covers the food portion for merchant faults. Tipami covers the amount outside tax for platform and delivery faults. The sales tax ledger carries the refunded tax. A later full cancellation refunds only the remaining card balance and includes any confirmed support debit in its full ledger reversal. For destination charges, Tipami verifies the linked transfer reversal in its settlement currency and the proportional application fee refund in the charge currency. The corresponding merchant payout reversal is recorded in the order currency. The same party covers the card refund as for a direct payment. If Stripe's conversion leaves a rounding balance on the transfer after full cancellation, Tipami verifies the linked refunds and reversals before reversing that balance in the transfer currency.

If Stripe later reports a failed cancellation refund, Tipami checks the original card charge and the refunds that still count toward it. An outstanding balance returns the order to Marketplace Payment review. The buyer’s web receipt checks for status changes while it is visible and refreshes when the buyer returns to the tab.

## Wallet credit in order quotes

An eligible pickup or delivery quote includes the buyer’s available wallet credit in the restaurant’s currency as `walletCreditAvailableCents`. It includes platform grants and grants from that restaurant. Signed-in buyers can see credits from guest sessions they linked to their account. The quote keeps the full order price and expires wallet grants according to their original dates.

Wallet reservations reference the individual grants. A reservation reduces availability across checkout attempts, and cancellation releases those same grants. Checkout tender and Stripe settlement verification are tracked in [issue #107](https://github.com/stacksjs/tipami/issues/107).

## Group Orders

One order that several people fill. Somebody starts it on a restaurant's page (`Group order` beside the basket button, or the person icon in the basket), shares the link `/places/{slug}?group={code}`, and everybody who opens it adds what they want under their own name. The person who started it checks out once for all of it.

- **Whose lines are whose:** a member's basket on that page is their rows in `group_order_lines`, written with `POST /api/groups/{code}/lines` as the whole basket each time. A member changes their own rows only. The host can remove any line, stop additions (`locked`) and call the group off.
- **The server builds the order:** checking out is the ordinary `POST /api/orders/quote` and `POST /api/orders` with `groupCode`. The order's lines are read from the group's rows by `groupOrderLines` in `app/Actions/Order/group.ts`, never from the lines the request carries, and only for the host, at the restaurant the group was started at. Pricing, availability and option rules are the same code path as any order, so a group costs exactly what the same lines cost one person.
- **After placement:** the order carries `group_order_id`, the group becomes `ordered` and takes no more changes, and the kitchen board labels each dish with the name of the person it is for. The link then says the order was placed, with the tracking link shown to the host only.
- **Limits:** 20 people and 60 lines per group, names up to 40 characters, one day to order before the group closes, and each member's changes are paced on their own (a whole office shares one address, so the limit is per member and not per IP). Group orders are not offered for table orders.
- **Idempotency:** `placementKey` works as for any order. Its fingerprint includes the group code only when one is present, so attempts begun before group orders existed still match.
