-- Dec 18, 2026: supplier side ("Retailers" tab). Safe to run more than once.

-- Retailer's choice to let its partner brands see their own scorecard from this store.
-- null = not asked yet, true = shares, false = doesn't. Nothing is shared until a retailer says yes.
alter table curatist_settings add column if not exists share_scorecards boolean;
alter table curatist_settings add column if not exists share_decided_at timestamptz;

-- Orders a retailer placed with THIS store through Collective (this store is the supplier). No customer data.
create table if not exists curatist_supplier_orders (
  shop text references curatist_shops(shop) on delete cascade,
  order_id text,
  order_name text,
  retailer text,                               -- retailer store name from the order's tags
  retailer_order text,                         -- the retailer's order number for the same sale
  created_at timestamptz,
  fulfilled_at timestamptz,
  cancelled_at timestamptz,
  units int default 0,
  sales numeric default 0,                     -- what the retailer pays you for these items
  refunded numeric default 0,
  fulfillment_status text,
  updated_at timestamptz default now(),
  primary key (shop, order_id)
);
create index if not exists curatist_supplier_orders_shop on curatist_supplier_orders (shop, created_at desc);
create index if not exists curatist_order_lines_supplier_order on curatist_order_lines (supplier_order);

-- Proven supplier-to-retailer links: both stores use The Collectivist and their order numbers point at each other.
create table if not exists curatist_links (
  supplier_shop text references curatist_shops(shop) on delete cascade,
  retailer_shop text references curatist_shops(shop) on delete cascade,
  partner text,                                -- the supplier's name on the retailer's side
  retailer_name text,                          -- the retailer's name on the supplier's side
  matches int default 0,
  verified_at timestamptz,
  updated_at timestamptz default now(),
  primary key (supplier_shop, retailer_shop)
);

alter table curatist_supplier_orders enable row level security;
alter table curatist_links enable row level security;
-- No policies on purpose: only the edge function (service role) reads or writes these.
