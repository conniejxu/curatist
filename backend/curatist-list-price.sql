-- Dec 6 2026: full retail price per partner line, so agreed margins are checked before discounts.
alter table curatist_order_lines add column if not exists list_price numeric;
