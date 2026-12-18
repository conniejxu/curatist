-- Dec 18, 2026: partner margin requirement (Margins tab "Requirement" card). Safe to run more than once.

-- The margin every partner must give you, and from when. null required_margin = no requirement.
alter table curatist_settings add column if not exists required_margin numeric;
alter table curatist_settings add column if not exists required_from date;
-- tap = you approve each fix; auto = the daily refresh raises prices (up to 25%) or hides products by itself.
alter table curatist_settings add column if not exists enforce_mode text default 'tap';

-- A partner you've let off the requirement (their own warning margin still applies).
alter table curatist_partners add column if not exists requirement_exempt boolean default false;

-- Every price raise or hide the app made, so each one can be undone.
create table if not exists curatist_fixes (
  id uuid primary key default gen_random_uuid(),
  shop text references curatist_shops(shop) on delete cascade,
  product_id text,
  partner text,
  title text,
  action text,                                 -- raise | draft
  prices jsonb,                                -- [{variant_id, old_price, new_price}] for raise
  by_auto boolean default false,
  created_at timestamptz default now(),
  undone_at timestamptz
);
create index if not exists curatist_fixes_shop on curatist_fixes (shop, created_at desc);
alter table curatist_fixes enable row level security;
-- No policies on purpose: only the edge function (service role) reads or writes it.
