-- Dec 12, 2026: profit ledger, margin watch, and alerts. Safe to run more than once.

-- Chargebacks and inquiries on Collective orders (worst status on the order).
alter table curatist_order_lines add column if not exists dispute_status text;

-- Lowest margin you accept before margin watch warns you; per-partner override.
alter table curatist_settings add column if not exists min_margin numeric default 20;
alter table curatist_partners add column if not exists min_margin numeric;

-- Last copy of the catalog Collective keeps in your store, to spot price, cost, and removal changes.
create table if not exists curatist_catalog (
  shop text references curatist_shops(shop) on delete cascade,
  variant_id text,
  product_id text,
  partner text,
  title text,
  price numeric,
  cost numeric,
  status text,                                 -- ACTIVE | DRAFT | ARCHIVED
  updated_at timestamptz default now(),
  primary key (shop, variant_id)
);
create index if not exists curatist_catalog_shop_partner on curatist_catalog (shop, partner);

-- Alerts. key is stable per problem so it is raised once. live alerts resolve themselves when fixed.
create table if not exists curatist_alerts (
  id uuid primary key default gen_random_uuid(),
  shop text references curatist_shops(shop) on delete cascade,
  key text not null,
  kind text not null,                          -- late | dispute | losing_order | refunds | cost_up | price_down | below_floor | ship_loss | removed
  live boolean default false,
  partner text,
  title text,
  detail text,
  amount numeric,
  order_id text,
  order_name text,
  variant_id text,
  created_at timestamptz default now(),
  resolved_at timestamptz,
  dismissed_at timestamptz,
  unique (shop, key)
);
create index if not exists curatist_alerts_open on curatist_alerts (shop, created_at desc) where resolved_at is null and dismissed_at is null;

alter table curatist_catalog enable row level security;
alter table curatist_alerts enable row level security;
-- No policies on purpose: only the edge function (service role) reads or writes these.

-- Daily refresh (run once, after adding the CURATIST_CRON_SECRET function secret; replace <secret>):
-- select cron.schedule('collectivist-daily', '0 11 * * *', $$
--   select net.http_post(
--     url := 'https://bkrhwgffmqufqlpgsssj.supabase.co/functions/v1/curatist',
--     headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', '<secret>'),
--     body := '{"action":"cron"}'::jsonb, timeout_milliseconds := 120000);
-- $$);

-- Partner price returned for items returned or cancelled (from refund restock type).
alter table curatist_order_lines add column if not exists cost_recovered numeric default 0;

-- What Collective took from the retailer's Shopify Payments balance per order (debits less reversals).
-- Filled only when the store granted read_shopify_payments_payouts.
create table if not exists curatist_payouts (
  shop text references curatist_shops(shop) on delete cascade,
  order_id text,
  charged numeric,
  updated_at timestamptz default now(),
  primary key (shop, order_id)
);
alter table curatist_payouts enable row level security;
alter table curatist_shops add column if not exists payouts_access boolean;
