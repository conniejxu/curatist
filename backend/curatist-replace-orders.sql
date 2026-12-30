-- Dec 30, 2026: log of orders The Collectivist replaced (cancelled + placed an exact copy) after an edit left the partner unable to accept.
create table if not exists curatist_replacements (
  id uuid primary key default gen_random_uuid(),
  shop text not null references curatist_shops(shop) on delete cascade,
  old_order_id text not null,
  old_order_name text,
  new_order_id text not null,
  new_order_name text,
  lines jsonb,
  cancel_error text,
  created_at timestamptz not null default now()
);
create index if not exists curatist_replacements_shop on curatist_replacements (shop, created_at desc);
alter table curatist_replacements enable row level security;
