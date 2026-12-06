-- Dec 6 2026: margin each partner set in Collective (your retail price vs. their supplier price), read from products on sync.
alter table curatist_partners add column if not exists collective_margin numeric;
