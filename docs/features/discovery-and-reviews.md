# Discovery, Waitlist, and Reviews

Discovery is the public entry point of Tipami: finding real places and specific dishes nearby, filtering by dietary preferences and open-now market time, joining live dine-in waitlists, exploring on a self-hosted vector map, saving collections, and reading or writing verified reviews on partner kitchens.

![Tipami Discover directory with filters and vector map](/screens/discover/guest-desktop.png)

## Searching and Filtering Places

Both the server-rendered pages (`/`, `/discover`, `/places/[slug]`) and the JSON API (`GET /api/businesses`, `GET /api/businesses/{slug}`, `GET /api/dishes`) call the shared discovery actions (`app/Actions/Business/search.ts` and `app/Actions/Business/dishes.ts`). Web views, native Craft shells, and API consumers stay completely consistent.

### Query Parameters

`GET /api/businesses` supports the following filters:

| Parameter | Description |
| --- | --- |
| `lat`, `lng` | Center coordinates for radius search and distance calculation |
| `radius` | Search radius in meters (defaults to `5000` when coordinates are given) |
| `q` | Free-text search across business name, cuisine, description, and matching dishes |
| `type` | One of `restaurant`, `cafe`, `farm`, `bakery`, `bar`, `grocery`, `home_kitchen` |
| `dietary` | Dietary tag filter (such as `vegan`, `vegetarian`, `gluten-free`, `halal`) |
| `open_now` | `1` or `true` to keep only businesses currently open in their market timezone |
| `partners_only` | `1` or `true` to return only orderable partner merchants |
| `sort` | `distance`, `rating` (Bayesian confidence-weighted), `popular`, or `name` |
| `limit` | Result cap (defaults to `60`, maximum `400`) |

### Dish Search, Dietary Tags, and Bayesian Ranking

- **Dish-level search (`GET /api/dishes`):** Diners can search directly for dishes ("Cacio e Pepe", "tacos", "sourdough") and filter by dietary tags (`vegan`, `vegetarian`, `gluten-free`, `spicy`) with live pricing and restaurant open status.
- **Bayesian ranking:** Rating sorts weight both average score and review volume (so a kitchen with 45 four-point-eight-star verified reviews outranks a single 5-star outlier).

### Live Dine-In Waitlist and Social Lists

![Partner restaurant storefront with menu, highlights, and live waitlist](/screens/places-slug/guest-desktop.png)

- **Remote waitlist (`PlaceWaitlistWidget.stx`, `GET/POST /api/businesses/{slug}/waitlist`):** Diners see live wait estimates and join the host stand queue remotely by party size before leaving home. Merchants notify, seat, or remove parties from `/manage`.
- **Curated social lists (`GET/POST /api/lists`):** Diners can organize saved spots into shareable neighborhood collections ("Date Night", "Best Tacos", "Weekend Bakeries") and follow lists from friends.

### Geographic Filtering

Radius search uses a two-stage query in `app/Actions/Business/search.ts` and `app/Actions/Business/geo.ts`:

1. A SQL bounding-box filter (`latitude` and `longitude` range) quickly narrows rows using database indexes.
2. Exact haversine distance filtering trims the corners of the box into a true circle and attaches `distanceMeters` to every result.

Soft-deleted listings (`deleted_at IS NOT NULL`) are excluded from every read path, including search, maps, and place detail pages. If a listing was merged into another listing, `GET /places/{slug}` and `GET /api/businesses/{slug}` return a `308 Permanent Redirect` to the surviving slug.

## Opening Hours and Market Clocks

Opening status is calculated in `app/Actions/Business/hours.ts` using `Intl.DateTimeFormat` with the business's IANA market timezone (`America/Los_Angeles` or `Europe/Berlin`). It handles three edge cases cleanly:

- **Market timezone, not visitor timezone:** A visitor in Berlin browsing Los Angeles sees what is open in Los Angeles.
- **Overnight and split shifts:** A bar open Thursday `22:00` to Friday `02:00` is stored with `closesAt = 1560` (minutes past Thursday midnight). Friday at `01:00` evaluates yesterday's shifted intervals and reports the bar as open. Merchants can also publish multiple non-overlapping shifts per day (such as lunch and dinner).
- **Unknown vs. closed:** Listings imported without hours report `openState: 'unknown'` instead of being misclassified as closed. When closed, Tipami looks up to 7 days ahead so weekly farm stands still report their next opening time.

## Self-Hosted Maps and Image Pipeline

Tipami avoids runtime third-party CDN dependencies for maps and photography:

- **Self-hosted vector tiles:** `./buddy build:tiles` downloads OpenFreeMap PMTiles vector tiles up to zoom level 13 for every configured region and listing into `public/tiles/*.pbf` plus `public/tiles/meta.json`. The browser renders them with `ts-maps` and overzooms smoothly for street detail, attributed to OpenStreetMap contributors (ODbL).
- **Local responsive photography and SplatHash:** `./buddy build:images` fetches and encodes listing and dish photos via `ts-images` at three widths (`400px`, `800px`, `1600px`) in AVIF and WebP, writing a manifest alongside 16-byte SplatHash placeholders. `./buddy build:splathash` bundles the browser decoder to `public/js/splathash.js` so cards show an immediate blurred preview with zero layout shift.

## Saved Places

Visitors can bookmark any listing or partner business from its place page (`POST /api/businesses/{slug}/save`) and view their collection on `/saved` (`GET /api/saved`).

- Guests save places using their browser's `x-visitor` token with no sign-up required.
- When a guest signs in or creates an account, `POST /api/account/link` carries their browser's saved places onto the user account so they appear across web, mobile, and desktop devices.

## Reviews and Review QR Codes

Review rules live in `app/Actions/Review/write.ts`:

- **Partners only:** Reviews can only be submitted on partner businesses (`is_partner = 1`). Real businesses imported from open data never accept reviews.
- **Validation:** Rating must be 1 to 5 stars, review text must be at least 20 characters (up to 4,000), and each buyer can submit one review per business.
- **Verified badge:** If the buyer has a matching order at that business, the review links to that `order_id` and displays as verified.
- **Helpful votes:** `POST /api/reviews/{id}/helpful` toggles a buyer's helpful vote on or off.
- **Owner responses:** Partner merchants can reply directly from their kitchen board (`POST /api/reviews/{id}/respond`).
- **Printable review QR codes:** Merchants can print a counter QR sheet from `/review-code` (`GET /api/manage/{slug}/review-code`), and order tracking pages expose a receipt review QR (`GET /api/orders/track/{token}/review-code`) that opens the public review form without exposing the private order tracking token.

## Listing Claims and Corrections

Real businesses listed from OpenStreetMap can request corrections, claim ownership, or ask to be removed from the directory using the form on their place page (`POST /api/businesses/{slug}/claim`). Claims enter the operations review queue on `/claims` and the Marketplace Dashboard.
