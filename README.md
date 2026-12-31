# The Collectivist (v1, formerly The Curatist)

A Shopify app for stores that sell other brands through Shopify Collective. It turns Collective orders into a scorecard for every partner brand, tracks returns and exchanges, keeps partner terms in one place, and gives the store a public page where brands can apply.

Renamed from "The Stockist" on Dec 5, 2026 (Stockist Store Locator already uses that name).

## What's here

| Path | What it is |
|---|---|
| `backend/curatist.sql` | Tables (all server-only, row-level security on with no policies) |
| `backend/functions/curatist/index.ts` | Supabase Edge Function `curatist`: App Bridge sign-in, token exchange, order sync, webhooks, every action the pages call |
| `backend/functions/curatist/logic.ts` | Order parsing and scorecards (pure, tested) |
| `backend/functions/curatist/test/` | Tests (the real-order fixture stays in private project files, not this public repo) |
| `web/app.html` | The embedded admin app (Scorecards, Partners, Returns, Applications, Settings) |
| `web/apply.html` | Public partner page: `apply.html?s=<store slug>` |

## How it reads Collective

Collective marks every retailer order with the tag `Shopify Collective` and two attributes per supplier: `<Supplier> orders` (their order number) and `<Supplier> shipping cost to this zone`. Line items are matched to a supplier by the fulfillment order's location, then the vendor names saved on the partner, then by a single supplier on the order. Cost comes from each variant's unit cost (Collective sets it to the supplier's price).

Scorecard grade: on-time shipping 50%, cancellations 20%, refunds 15%, orders still waiting to ship 15%. Needs 3 orders. Profit = sales, less refunds, partner cost, partner shipping, and return label costs net of return fees.

## Checked so far

- Logic tests pass on 7 real Fur Elise orders and synthetic multi-brand orders.
- `deno check` passes; lint is clean apart from `any` types.
- Locally: bad session tokens and wrong-app tokens are refused, bad webhook signatures get 401, good ones are accepted.
- Not yet run against a live store (the app doesn't exist in the Dev Dashboard yet).

## Going live (steps)

1. **Dev Dashboard (The Developist org):** create app "The Curatist", handle `the-curatist`, embedded.
   - Scopes: `read_orders`, `read_products`, `read_inventory`, `read_merchant_managed_fulfillment_orders`, `read_third_party_fulfillment_orders`.
   - App URL: `https://conniejxu.github.io/curatist/` (index = `app.html`).
   - Webhooks to `https://bkrhwgffmqufqlpgsssj.supabase.co/functions/v1/curatist`: `orders/create`, `orders/updated`, `orders/cancelled`, `app/uninstalled`, plus the three compliance topics.
   - Protected customer data: Level 1 only (no names, emails, or addresses are requested from Shopify).
2. **Supabase (Connie Apps):** run `backend/curatist.sql`; deploy function `curatist` (index.ts + logic.ts) with Verify JWT off; add secrets `CURATIST_CLIENT_ID` and `CURATIST_CLIENT_SECRET`.
3. **Hosting:** GitHub repo `conniejxu/curatist` with Pages; `web/app.html` as `index.html`, plus `apply.html`. Put the client ID in the `shopify-api-key` meta tag.
4. **Shopify App Pricing:** plans `free` $0 (3 partners), `starter` $29 (15), `growth` $79 (50), `pro` $149 (unlimited); brand plan later. The server reads the active plan name to set the partner limit.
5. Install on Elise Galleria (main retailer test) and Fur Elise, press "Get my scorecards", and compare a few orders by hand.

## Which secret is which (Supabase function secrets)

Each app is a client ID plus its client secret, stored under matching names. Copy both from the same app's Dev Dashboard Settings page.

| App | Client ID | ID secret name | Secret name |
|---|---|---|---|
| The Collectivist (public, app 456436285441) | de34af74cc38a0e35db1fd0a5a67a81a | CURATIST_CLIENT_ID | CURATIST_CLIENT_SECRET |
| Collectivist: Fur Elise (app 456438153217) | 1f600d1083f3f6d38c3a44ca9e28f909 | CURATIST_PRIVATE_CLIENT_ID | CURATIST_PRIVATE_CLIENT_SECRET |
| Collectivist: Elise Galleria (app 456438513665) | 0f52efc7d28682c0d510b768a37b6ca7 | CURATIST_PRIVATE_CLIENT_ID_2 | CURATIST_PRIVATE_CLIENT_SECRET_2 |

Note the order: the plain private pair is Fur Elise and `_2` is Elise Galleria.

To check before pasting: the Secrets page shows a SHA-256 digest per secret. The digest of each client ID above is: public `4e9b3e3c4d9c…`, Fur Elise `c52d3eec1620…`, Elise Galleria `a8861232c163…`. No two secrets should share a digest.

Guard (Dec 12, 2026): the server logs `CONFIG:` lines at boot for a missing half of a pair, two slots with the same secret, or a client ID pasted as a secret. If an app's sign-in check only passes with a secret from another slot, it logs `CONFIG MISMATCH:` naming both slots and what to move, and keeps the app working (same for token refresh). Search the function logs for `CONFIG` after any secret change.

## Dec 12, 2026: profit and partner alerts

The app now leads with money and problems, not grades.

- **Alerts tab:** orders not shipped in time, open chargebacks, orders that lost money, high refund rates, partner price increases, your price dropping, products under your margin, items that lose money once partner shipping is added, and partner products going off sale (a likely disconnect). Each partner group has a ready-to-send email. Alerts about live problems clear themselves once fixed.
- **Profit tab:** one row per order and partner: sales, refunds, what you paid the partner, return costs, lost chargebacks, profit. Matched to the Shopify Payments balance (`SHOPIFY_COLLECTIVE_DEBIT` and reversals) when the store grants `read_shopify_payments_payouts`; otherwise estimated from partner price plus shipping, less returned or cancelled items. CSV export.
- **Margins tab:** every partner product, lowest margin first, plus recent price changes. The catalog is compared with the last copy on every refresh.
- **Returns desk removed** from the app (Collective handles returns natively). Old return rows still count in profit.
- **Plans by monthly Collective orders:** `free` (25, scorecards, profit, late alerts), `plus` $19 (300, everything), `pro` $49 (unlimited). Old `starter`/`growth` names still map to Plus limits. Private copies get Pro.
- **Refresh:** on every order webhook (alerts only), when the app opens and the last read is over 12 hours old, and daily through pg_cron (`action: "cron"` with `x-cron-secret`).

Deploy order (nothing here is live until these run):
1. Run `backend/curatist-profit-alerts.sql` in Supabase.
2. Add function secret `CURATIST_CRON_SECRET`, deploy `bundle.ts` as function `curatist`, then schedule the cron job at the bottom of the SQL file.
3. Add `read_shopify_payments_payouts` to each app version (public app via `shopify-cli`, private copies in the Dev Dashboard). Stores approve the new scope the next time they open the app.
4. Merge the pages (index.html, eg.html, fe.html) last, since they call the new actions.
5. Shopify App Pricing plans: `free` $0, `plus` $19, `pro` $49, 14-day trial on paid.

Tests: `node --experimental-strip-types backend/functions/curatist/test/profit.test.ts`.

## Dec 18, 2026: supplier side (Retailers tab)

For stores whose products sell in other stores through Collective. It shows how each retailer sees you, so you can fix things before a retailer cuts you.

- **Your own orders:** Collective creates an order in the supplier's store for each retailer sale (tagged `Shopify Collective` plus the retailer's name, created by the Collective channel, with the retailer's order number in the custom attributes). These are saved to `curatist_supplier_orders` and never counted as partner orders. Each retailer gets a grade with the same formula as the retailer-side scorecard (`gradeOf`), plus late orders by number, on-time trend, cancellations, and refunds.
- **What a retailer sees:** when the retailer also uses The Collectivist, the two stores are linked only after order numbers point at each other both ways (`linkMatches`), so a store can't pose as a partner by copying a name. If that retailer turned on sharing (Settings, or the one-time card on Alerts; off until they say yes), the supplier sees its exact scorecard: grade, margin against the retailer's target, shipping window, status, and open alerts about its orders and prices. Never shared: profit, sales totals, other partners, tiers, notes, contacts, or customers.
- **Standing and tips:** Strong, Watch, or At risk per retailer, and the few changes that would lift it most ("Ship #3121 now", "4 orders took longer than 3 days").
- **Benchmark:** a typical partner across sharing stores, shown only with 5 or more graded partners.
- Free on every plan for now.

Deploy order (nothing here is live until these run):
1. Run `backend/curatist-supplier-view.sql` in Supabase.
2. Deploy `bundle.ts` as function `curatist`.
3. Merge the pages (index.html, eg.html, fe.html).
4. Open the app on Elise Galleria (a supplier to Fur Elise) and press Refresh orders. Check that the Retailers tab shows Fur Elise Pets with the right order count, and that Elise Galleria's Scorecards don't list Fur Elise as a partner.

Not confirmed until the first real run: the exact attribute name Collective uses for the retailer's order number on supplier orders. The parser accepts "<Retailer> order", "<Retailer> orders", and "Retailer order number" forms.

Tests: `node --experimental-strip-types backend/functions/curatist/test/supplier-view.test.ts`.

## Dec 18, 2026: margin requirement (Margins tab)

A retailer sets one required margin (for example 30% from January 1, 2027). Shopify Collective doesn't let a retailer change the cost price, so the app enforces it on the retailer's own side:

- **Before the start date:** partners under it are listed with an "Email" button (a prepared note asking them to add you to a Collective price list with that margin). Suppliers see it on their Retailers tab as "Their margin requirement" and as their top tip.
- **From the start date:** each product still under it gets a new price (whole dollars, the lowest that meets the margin) and two buttons: Raise or Hide (sets the product to Draft). Bulk "Raise N prices" covers products needing 25% or less. Every change is logged with Undo.
- **Automatic mode (setting):** the daily run does the same without taps, raising up to 25% and hiding the rest. Undone products are left alone after that.
- **Let them off:** per-partner exemption. Their own minimum still warns as before.
- Floors: once the requirement is in effect, non-exempt partners are warned at the required margin instead of the general minimum.
- Needs the optional `write_products` scope, asked in the app ("Allow"). Read-only stores still see everything except the buttons.

Deploy order (nothing below is live yet):
1. Run `backend/curatist-margin-requirement.sql` in the SQL editor.
2. Deploy `backend/functions/curatist/bundle.ts` to the curatist function (back up the live code first in ops_function_backups).
3. Merge this PR (pages).
4. Add `write_products` as an optional scope on each app version: public via `shopify app deploy` (toml has `optional_scopes`), the two private copies in the Dev Dashboard.
5. In the app, Margins tab: set 30% starting 2027-01-01.

## Next round ideas

Automatic return labels, partner email reminders for late orders, Brand plan pricing for the supplier side, Collective product-page mapping, and an "AI shopping ready" check of partner catalogs.

## Dec 30, 2026: replace an edited order

When a retailer edits a Shopify Collective order, the partner can't accept the new fulfillment request and the order gets stuck. The Alerts tab now lists those orders (edited, or declined by the partner, with a partner fulfillment order still open and unsent) and offers **Replace order**: an exact copy for the same customer, address, item prices after discounts, and shipping, with quantities you can change and products you can add. The app places the copy first (draft order completed as paid, since the customer already paid), then cancels the old order without a refund and without emailing the customer. Collective sends the copy to the partner on its own. Each replacement is logged in `curatist_replacements`.

- Optional scopes `write_orders` + `write_draft_orders`, asked for in the app the first time (public app: `shopify-cli/shopify.app.toml`; private copies: add them in the Dev Dashboard version).
- Copying the address and customer needs protected customer data access (name, address, email, phone) on each app. Nothing is stored; the server passes them straight from the old order to the new one.
- Tests: `node --experimental-strip-types backend/functions/curatist/test/replace.test.ts`.

Deploy order: run `backend/curatist-replace-orders.sql`, deploy `bundle.ts`, add the scopes and customer data access to each app version, then merge the pages.
