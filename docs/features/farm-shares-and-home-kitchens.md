# Farm Shares and Home Kitchens

Beyond restaurants and cafes, Tipami supports two local food models that do not fit an ordinary restaurant template: seasonal farm shares (CSA) and neighborhood home kitchens.

![Local farm storefront and seasonal CSA plans](/screens/farm-storefront/guest-desktop.png)

## Farm Shares (CSA)

Farms such as Cardoon Farm (Los Angeles) and Hofladen Berkelaue (Gescher) sell single items alongside recurring seasonal shares (`app/Actions/Csa/membership.ts`, `boxes.ts`, `billing.ts`).

### Plans and Enrollment

- Each active plan in `csa_plans` specifies a price, cadence, household size (`feeds`), weekly packing day (`dayOfWeek` as 0 to 6, rendered in the viewer's locale), and whether delivery is offered alongside farm pickup.
- Buyers browse plans on a farm's place page (`GET /api/csa/{slug}/plans`) and join through `POST /api/csa/join`.
- Delivery enrollments require a verified delivery address (`deliveryAddressId` or signed `deliveryAddressToken`) inside the farm's delivery coverage.
- When `STRIPE_CSA_WEBHOOK_SECRET` and Stripe sandbox keys are configured, joining redirects through Stripe Checkout (`POST /api/csa/join`, status polled at `GET /api/csa/checkout/{checkoutId}`) and confirms enrollment on the signed webhook (`POST /api/csa/billing/webhook`). Without Stripe configured, demo enrollment activates immediately.

### Pausing, Resuming, and Managing Shares

Members manage their subscriptions on `/shares` (`GET /api/csa/mine`):

- **Pause until a date:** `POST /api/csa/{id}/pause` records `paused_until` without cancelling membership, preventing the farm from packing a box while a member is away.
- **Resume:** `POST /api/csa/{id}/resume` reactivates the share and recalculates `nextBoxAt`.
- **Cancel:** `POST /api/csa/{id}/cancel` ends the share cleanly (reconciling Stripe billing when billed via Stripe).
- **Update delivery address:** `POST /api/csa/mine/{id}/address` updates the verified address for future boxes.

### Automated Hourly Packing (`RollCsaBoxes`)

`app/Scheduler.ts` schedules `RollCsaBoxes` (`app/Jobs/RollCsaBoxes.ts`) every hour in UTC:

1. Reconciles pending Stripe billing state changes (`reconcileShareBillingChanges()`).
2. Evaluates each farm in its own market timezone and opens packing at `05:00` local time on each plan's packing day (`packCsaBoxes()`).
3. Resumes shares whose `paused_until` date has elapsed and creates due rows in `csa_boxes`.
4. If a box cannot be packed (for example, an unpaid invoice or missing verified delivery address), it records a packing hold surfaced to both the farm and Marketplace Operations (`GET /api/admin/farm-box-holds`).

Farmers view their full season, active members, upcoming boxes, and packing holds inside Manage (`GET /api/manage/{slug}/shares`, gated by `shares.manage`) and prepare boxes from `/kitchen`.

## Home Kitchens

Home kitchens (`/home-kitchens`, `type = 'home_kitchen'`) represent neighborhood cooks preparing limited-day menus from a private residence (such as Amma's Table, Dona Elvia Tamales, Kusina ni Baby, and Ayse's Kueche).

### Address Privacy by Design

A restaurant's street number is public by nature; a home cook's residence is not. `app/Actions/Business/privacy.ts` enforces one shared rule across both server-rendered pages and the JSON API:

- **Withheld street line:** `publicAddress()` returns `''` for `home_kitchen` rows so search results, maps, and place pages display only the neighborhood or city (never a street number).
- **Deterministic grid rounding:** `publicCoordinates()` rounds public latitude and longitude to two decimal places (roughly a 1 km grid square shared by thousands of homes) and flags `approximate: true`. Coordinates are rounded deterministically rather than randomly jittered so reloading a page cannot average back to the true doorstep.
- **Full precision where needed:** The exact address and coordinates remain on the database row for accurate search distance calculations, courier pickup dispatch, and confirmed pickup instructions shown to buyers who actually place an order.
