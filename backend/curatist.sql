-- The Curatist (working name) v1 schema. Runs in the shared "Connie Apps" Supabase project.
-- All tables are server-only: row-level security is ON with no policies, so only the
-- edge function (service role) can read or write them. The browser never talks to these tables directly.

create table if not exists curatist_shops (
  shop text primary key,                       -- example: elise-galleria.myshopify.com
  name text,
  email text,
  access_token text,                           -- offline token from token exchange
  scope text,
  plan text,                                   -- free | starter | growth | pro (from Shopify App Pricing)
  plan_status text,
  installed_at timestamptz default now(),
  uninstalled_at timestamptz,
  last_sync_at timestamptz
);

create table if not exists curatist_settings (
  shop text primary key references curatist_shops(shop) on delete cascade,
  slug text unique,                            -- public partner page: apply.html?s=<slug>
  return_fee numeric default 5,                -- flat fee kept on refunds to original payment
  return_window_days int default 14,
  standard_margin numeric default 30,          -- % margin asked of partner brands
  valued_margin numeric default 25,
  free_ship_note text,
  page_title text,
  page_intro text,
  requirements jsonb default '[]'::jsonb,      -- list of strings shown on the partner page
  fast_ship_days numeric default 3,            -- "on time" threshold for scorecards
  updated_at timestamptz default now()
);

create table if not exists curatist_partners (
  shop text references curatist_shops(shop) on delete cascade,
  name text,                                   -- supplier store name exactly as Collective tags it
  vendors text[] default '{}',                 -- product vendor names that belong to this partner
  tier text default 'standard',                -- standard | valued | custom
  margin_pct numeric,                          -- agreed margin; null = tier default
  contact_name text,
  contact_email text,
  return_address text,
  ships_to text,                               -- e.g. "US only"
  status text default 'active',                -- active | paused | ended
  notes text,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  primary key (shop, name)
);

-- One row per (order, partner). Built from Collective-tagged orders.
create table if not exists curatist_order_lines (
  shop text references curatist_shops(shop) on delete cascade,
  order_id text,
  order_name text,
  partner text,
  supplier_order text,                         -- partner's order number from Collective attributes
  created_at timestamptz,
  fulfilled_at timestamptz,
  cancelled_at timestamptz,
  units int default 0,
  revenue numeric default 0,                   -- what the customer paid for these items, after discounts
  cost numeric default 0,                      -- what you pay the partner for these items (unit cost)
  partner_shipping numeric default 0,          -- shipping charged by the partner for this order
  refunded numeric default 0,
  fulfillment_status text,
  updated_at timestamptz default now(),
  primary key (shop, order_id, partner)
);
create index if not exists curatist_order_lines_shop_partner on curatist_order_lines (shop, partner, created_at desc);

create table if not exists curatist_returns (
  id uuid primary key default gen_random_uuid(),
  shop text references curatist_shops(shop) on delete cascade,
  order_name text,
  order_id text,
  partner text,
  customer text,
  items text,
  kind text default 'return',                  -- return | exchange
  reason text,
  status text default 'requested',             -- requested | waiting_on_partner | label_sent | in_transit | received | refunded | closed
  refund_to text default 'original',           -- original | store_credit
  fee numeric default 0,
  label_cost numeric default 0,
  tracking text,
  notes text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index if not exists curatist_returns_shop on curatist_returns (shop, status, created_at desc);

create table if not exists curatist_applications (
  id uuid primary key default gen_random_uuid(),
  shop text references curatist_shops(shop) on delete cascade,
  brand text not null,
  website text,
  instagram text,
  contact_name text,
  email text not null,
  category text,
  ships_from text,
  message text,
  agreed_terms boolean default false,
  status text default 'new',                   -- new | reviewing | approved | declined
  created_at timestamptz default now()
);
create index if not exists curatist_applications_shop on curatist_applications (shop, status, created_at desc);

alter table curatist_shops enable row level security;
alter table curatist_settings enable row level security;
alter table curatist_partners enable row level security;
alter table curatist_order_lines enable row level security;
alter table curatist_returns enable row level security;
alter table curatist_applications enable row level security;
-- No policies on purpose: only the service role (the edge function) can touch these tables.
-- Dec 6 2026: Shopify requires expiring offline tokens. Store the refresh pair and which app (public or private copy) owns the install.
alter table curatist_shops add column if not exists refresh_token text;
alter table curatist_shops add column if not exists token_expires_at timestamptz;
alter table curatist_shops add column if not exists refresh_expires_at timestamptz;
alter table curatist_shops add column if not exists app_client_id text;
-- Dec 6 2026: full retail price per partner line, so agreed margins are checked before discounts.
alter table curatist_order_lines add column if not exists list_price numeric;
-- Dec 6 2026: margin each partner set in Collective (your retail price vs. their supplier price), read from products on sync.
alter table curatist_partners add column if not exists collective_margin numeric;
