# Overview

Tipami combines local food discovery and reviews with delivery, pickup, dine-in table ordering, and seasonal farm shares in a single full-stack TypeScript application. Think of it as local restaurant discovery, on-demand delivery with live courier tracking, and table-QR dining built together on one shared data model.

The application runs on [Stacks](https://github.com/stacksjs/stacks) with [STX](https://github.com/stacksjs/stx) for server-rendered templates and client signals, [Craft](https://github.com/stacksjs/craft) for native iOS, Android, and desktop shells, [ts-maps](https://github.com/stacksjs/ts-maps) for self-hosted vector maps, and [ts-qr-codes](https://github.com/stacksjs/ts-qr-codes) for printable vector QR sheets.

The public demonstration storefront runs at [tipami.org](https://tipami.org).

![Tipami editorial storefront homepage](/screens/index/guest-desktop.png)

> [!IMPORTANT]
> **Public demonstration boundaries.** The directory combines curated listings and OpenStreetMap imports for real places in Los Angeles, Wuppertal, and Gescher. Partner merchants, menus, reviews, orders, couriers, and farm shares are invented so every marketplace flow can be exercised without placing real orders at real businesses. Card payments run strictly in Stripe test mode when configured, and nothing on the demo site can be purchased.

## Core Marketplace Pillars

| Pillar | What it covers | Where to read more |
| --- | --- | --- |
| Discovery, Waitlist, and Reviews | Real local directory, dish and dietary filters, Bayesian ranking, open-now market clock, self-hosted vector map, live dine-in waitlist, social lists, verified reviews | [Discovery, Waitlist, and Reviews](/features/discovery-and-reviews) |
| Ordering, Wallet, and Checkout | Modifier groups, menu availability windows, 15-minute scheduled slots, rooftop address confirmation, Tipami wallet tender, server-side pricing, Stripe Connect | [Ordering, Wallet, and Checkout](/features/ordering-and-checkout) |
| Loyalty, Groups, and Support | Merchant punch cards, Tipami Pass, referrals, 1-tap reorder, split-pay group orders, substitutions, kitchen chat, self-service refunds | [Loyalty, Group Orders, and Support](/features/loyalty-groups-and-support) |
| Delivery and Tracking | Predictive dispatch, upfront courier pay transparency, 60-second offers, loopback OSRM car/bike routing, offline GPS ping batches, live SSE tracking | [Delivery and Live Tracking](/features/delivery-and-tracking) |
| Dine-In Tables | Vector QR codes per table, shared multi-round tabs, single/even/by-item bill splitting, per-share Stripe billing and refunds | [Dine-In Tables and Split Check](/features/dine-in-and-tables) |
| Farm Shares and Home Kitchens | Weekly CSA plans with pause/resume and automated box packing; home kitchens with hidden street addresses and rounded map grids | [Farm Shares and Home Kitchens](/features/farm-shares-and-home-kitchens) |
| Cross-Platform Apps | One STX + Craft codebase powering web, iOS, Android, and desktop with native geolocation, secure storage, push, Live Activities, and haptics | [Web, Mobile, and Desktop Apps](/apps/web-mobile-desktop) |
| Portals and Operations | Multi-business kitchen busy mode, ESC/POS printing, quick menu import, photo uploads, courier console, safety guards, ledger payouts, hosted dashboard | [Merchant and Courier Portals](/apps/merchant-and-courier-portals) and [Operations and Dashboard](/apps/operations-and-dashboard) |
| Visual Walkthroughs | Auto-captured desktop/mobile gallery, walkthrough films, and end-to-end recorded user story videos | [Every Screen](/screens) and [User Stories](/stories/) |

## Real Listings vs. Partner Merchants

Tipami enforces a strict separation between two kinds of businesses stored in the `businesses` table:

- **Directory listings (`is_partner = 0`)** are real restaurants, cafes, bakeries, groceries, and farms imported from OpenStreetMap and curated open data. Visitors can browse, map, and save them, or submit a correction or takedown claim. They never accept orders and never accept reviews.
- **Partner merchants (`is_partner = 1`)** are fictional kitchens, cafes, bars, farms, and home kitchens created by the demo seeder. They carry full menus, modifier groups, opening hours, dine-in tables, CSA plans, reviews, orders, couriers, and ledger payouts.

This split is enforced at the database and action layer, and verified continuously by the automated safety guards in [Operations and Dashboard](/apps/operations-and-dashboard). The storefront’s [data sources page](https://tipami.org/data-sources) credits OpenStreetMap and explains the directory and demo data.

## Markets, Regions, and Languages

Tipami operates across multiple markets and languages from the same deployment.

### Active Markets and Regions

Regions are declared in `app/Actions/Business/regions.ts` and linked to rows in the `markets` table:

| Region slug | Display name | Market | Currency | Tax mode | Tax rate | Timezone | Address format | Search radius |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `los-angeles` | Los Angeles | `los-angeles` | USD (`$`) | Exclusive (added at checkout) | 9.5% | `America/Los_Angeles` | Number first (`123 Main St`) | 200 km |
| `wuppertal` | Wuppertal | `nordrhein-westfalen` | EUR (`€`) | Inclusive (extracted from price) | 19.0% | `Europe/Berlin` | Street first (`Hauptstraße 12`) | 20 km |
| `gescher` | Gescher | `nordrhein-westfalen` | EUR (`€`) | Inclusive (extracted from price) | 19.0% | `Europe/Berlin` | Street first (`Hauptstraße 12`) | 18 km |

Los Angeles uses a 200 km radius so farms in Ojai, Moorpark, and Tehachapi remain discoverable alongside Santa Monica and Westside listings. Each card shows exact distance.

Region selection follows a deterministic priority order:

1. An explicit `?region=<slug>` query parameter always wins.
2. Otherwise, the active locale picks a matching region (German defaults to `wuppertal`).
3. If no region matches the locale (for example, Dutch), Tipami falls back to `los-angeles` rather than showing an empty directory.

### Supported Locales

`config/site.ts` configures STX server-side internationalization across three locales backed by `locales/en.yml`, `locales/de.yml`, and `locales/nl.yml`:

- **English (`en`)**: default locale, served on bare paths (`/`, `/discover`, `/places/nonna-pia`).
- **German (`de`)**: served under `/de/...` (`/de/discover`, `/de/manage`).
- **Dutch (`nl`)**: served under `/nl/...` (`/nl/discover`, `/nl/account`).

STX automatically rewrites internal links to preserve the active locale prefix and binds the `#lang-switch` footer switcher. Run `./buddy lang:check --strict` (enforced in CI) to guarantee every translation key stays in sync across all three YAML files.

## Where to Go Next

- Ready to run Tipami on your machine? Continue to [Local Setup](/getting-started/local-setup).
- Need demo credentials to sign in as a customer, merchant, farmer, courier, or operator? See [Dummy Test Accounts](/getting-started/test-accounts).
- Want to see every role and screen recorded live in a real browser? Open [User Stories](/stories/).
- Looking for endpoints or environment variables? Jump to the [HTTP API Reference](/reference/api) or [Deployment and Environment](/reference/deployment-and-env).
