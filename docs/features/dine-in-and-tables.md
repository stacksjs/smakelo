# Dine-In Tables and Split Check

Tipami includes table-QR dine-in ordering for partner restaurants, cafes, and bars: diners scan a printed code on the table, order round by round onto one shared tab, and split the check when they are ready to pay.

![QR-opened dine-in table tab](/screens/t-code/guest-desktop.png)

## Table QR Codes

Every dine-in table has an opaque `qr_token` stored in the `tables` table (`app/Actions/Dine/tables.ts`):

- QR codes encode `${origin}/t/${qr_token}` rather than a numeric table ID, so nobody can open a tab on table 7 from outside the restaurant by guessing an integer.
- `GET /api/manage/{slug}/codes` (protected by `business.codes` and team membership) generates crisp inline vector SVGs via `ts-qr-codes` ready for table tents on `/codes/[slug]`.
- Merchants can add tables, rename labels, update seat counts, deactivate tables, or rotate tokens from Manage (`POST /api/manage/{slug}/tables` and `POST /api/manage/{slug}/tables/{id}`). Rotating a token immediately invalidates photographs of the old code.

## Scanning and Round-by-Round Ordering

When a diner opens `/t/[code]`, the client calls `GET /api/table-sessions/{token}`:

1. If the table has no active tab, scanning automatically opens a new `tabs` row (`status = 'open'`). There is no extra "start a tab" button.
2. If another diner at the same table scans the code, Tipami attaches them to the existing open tab so everyone orders onto one shared check.
3. Each submitted round creates a `DINE_IN` order linked to `table_id` and `tab_id`. Rounds appear immediately on the restaurant's kitchen orders board (`/kitchen`) and accumulate on the table session screen.

## Freezing the Check and Splitting the Bill

Once every non-cancelled round on the tab has reached `DELIVERED` (served by the kitchen), any diner at the table can initiate payment (`POST /api/tabs/{id}/bill`), which runs `freezeDineBill()` in `app/Actions/Dine/bill.ts`:

- The tab transitions from `open` to `awaiting_payment` and creates immutable rows in `dine_tab_shares`.
- Subsequent calls read back the same frozen bill rather than double-billing.
- Every share must be at least 50 cents (`amountCents >= 50`), and up to 40 diners are supported.

Three split modes are supported:

| Split mode | Payload shape | How cents are allocated |
| --- | --- | --- |
| `single_payer` | `{ mode: 'single_payer' }` | One share equal to `totalCents` |
| `even` | `{ mode: 'even', diners: N }` | Uses `splitEvenly()`: integer floor plus 1 cent distributed to the first `remainder` diners so shares sum exactly to `totalCents` |
| `by_item` | `{ mode: 'by_item', diners: N, assignments: [{ itemId, diner }] }` | Allocates every round's subtotal, fees, and tax proportionally to each diner's assigned items using deterministic rounding |

## Per-Share Checkout, Webhooks, and Settlement

Each share in `dine_tab_shares` is paid independently via Stripe Checkout:

1. A diner starts checkout for share `number` via `POST /api/tabs/{id}/shares/{number}/checkout`, which creates a Stripe Checkout session and returns `checkoutUrl`.
2. After Stripe redirects back, `GET /api/dine-checkout/{reference}` and `POST /api/tabs/{id}/bill/status` poll payment state.
3. The signed webhook at `POST /api/dine/billing/webhook` (verified with `STRIPE_DINE_WEBHOOK_SECRET`) records `paid_at` and the Stripe `pi_...` PaymentIntent ID on each share.
4. When every share is paid (`paid_cents === total_cents`), the tab transitions to `closed`. Only then does `ledgerSettlement` (`app/Actions/Money/settlement.ts`) release the `DINE_IN` order's ledger rows from `pending` to `available`.

## Merchant Tab Controls and Dine-In Refunds

From Manage (`/manage?business=<slug>`), merchants can:

- Inspect all active and recent dining tabs (`GET /api/manage/{slug}/dine-tabs`).
- Close an empty open tab (`POST /api/manage/{slug}/dine-tabs/{id}/close`) when guests scanned a code and left without ordering.
- View paid dine-in shares (`GET /api/manage/{slug}/dine-payments`) and request a refund (`POST /api/manage/{slug}/dine-payments/{id}/refund`).

Dine-in refunds run asynchronously on the `dine-refunds` queue via `ReconcileDineShareRefund` (`app/Jobs/ReconcileDineShareRefund.ts`), allocating proportional ledger reversals across rounds (`app/Actions/Dine/refund-allocation.ts`). Operations can review pending or failed dine-in refunds in the Marketplace Dashboard (`GET /api/admin/dine-refunds`) and recheck Stripe status (`POST /api/admin/dine-refunds/{id}/recheck`).
