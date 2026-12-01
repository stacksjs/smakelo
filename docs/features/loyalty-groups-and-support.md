---
title: Loyalty, Group Orders, and Self-Service Support
description: Tipami punch cards, store credit wallet, Tipami Pass, referrals, split-pay group orders, 1-tap reorder, kitchen chat, and self-service issue resolution.
---

# Loyalty, Group Orders, and Self-Service Support

Tipami pairs zero-commission neighborhood ordering with retention and support tools that help independent kitchens build lasting regular relationships.

![Your orders, 1-tap reorder, and Tipami wallet](/screens/orders/customer-desktop.png)

## Loyalty Punch Cards and Store Credit Wallet

Every partner merchant can configure a direct loyalty punch card from `/manage` (`POST /api/merchant/{slug}/loyalty`) without platform markups:

- **Configurable milestones:** Merchants set the order count target (`target_stamps`), reward value in cents (`reward_cents`), and minimum qualifying order subtotal (`min_order_cents`).
- **Automatic stamping:** Delivered orders increment the buyer's punch card progress (`GET /api/loyalty`).
- **One-click redemption:** Once a card reaches its target, the buyer clicks **Redeem** on `/orders` (`POST /api/loyalty/{slug}/redeem`) to mint a store credit grant in the Tipami wallet.
- **Native checkout integration:** Available wallet credit appears automatically in order quotes (`walletCreditAvailableCents`) and can be applied on both web and native iOS/Android checkouts.

## Tipami Pass Membership and Referrals

- **Tipami Pass (`GET /api/membership`, `POST /api/membership/subscribe`, `POST /api/membership/cancel`):** A flat monthly membership that eliminates delivery fees on qualifying partner orders and lowers service fees, while still paying couriers 100% of their delivery compensation and tips.
- **Give $10, Get $10 Referrals (`GET /api/referrals`, `POST /api/referrals/apply`):** Every signed-in buyer receives a personal referral code displayed on `/orders` and in the loyalty strip (`BuyerLoyaltyStrip.stx`). When an invited neighbor completes their first qualifying order, both accounts receive store credit grants.

## One-Tap Reorder Shortcuts

Returning buyers see their recent favorite orders in a dedicated **Order again in one tap** strip at the top of `/orders` (`GET /api/orders/reorder-shortcuts`):

- Clicking **Reorder** calls `POST /api/orders/{id}/reorder`, which checks live menu item availability and current server prices before rebuilding the basket lines.
- Any discontinued or out-of-stock item is clearly flagged instead of failing silently at checkout.

## Split-Pay Group Delivery Orders

Group ordering (`app/Actions/Order/group.ts`, `routes/platform-extensions.ts`) lets offices, families, and friend groups build a single delivery together:

- **Host-managed or split-pay:** The host starts a group on `/places/{slug}` and shares `/places/{slug}?group={code}`. Each participant adds dishes under their own name.
- **Per-member settlement (`POST /api/groups/{code}/split-summary`, `POST /api/groups/{code}/member-pay`):** Groups can either check out as one host payment or calculate exact per-participant shares (including proportional delivery fee, service fee, tax, and tip) so each diner settles their own portion.
- **Kitchen ticket labeling:** Once placed, every item on the kitchen board and printed thermal ticket displays the participant's name so bags can be labeled accurately.

## Substitutions, Kitchen Chat, and Order Support

![Live order tracking and self-service support](/screens/track/guest-desktop.png)

When something goes wrong during prep or after drop-off, buyers and kitchens resolve it directly inside `/track`:

- **Item substitutions (`POST /api/orders/{id}/substitutions`, `POST /api/orders/substitutions/{id}/respond`):** If an ingredient sells out mid-shift, the kitchen proposes a replacement dish or partial item cancellation; the buyer approves or declines live from tracking.
- **Direct kitchen and courier messaging (`GET/POST /api/orders/{id}/messages`):** Time-boxed message thread tied to the order, with masked phone relay (`POST /api/orders/{id}/phone-relay`) so personal phone numbers stay private.
- **Self-service issue reporting (`TrackOrderSupport.stx`, `POST /api/orders/{id}/issues`):** Buyers select affected items (missing item, wrong dish, quality issue, or never delivered), attach optional photo proof, and request either instant Tipami wallet credit or a partial/full Stripe card refund reconciled automatically against the merchant/platform/tax ledger.
