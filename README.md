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

## Next round ideas

Automatic return labels, partner email reminders for late orders, brand-side view (stockist performance, $39 Brand plan), Collective product-page mapping, and an "AI shopping ready" check of partner catalogs.
