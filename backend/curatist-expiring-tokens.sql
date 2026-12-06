-- Dec 6 2026: Shopify requires expiring offline tokens. Store the refresh pair and which app (public or private copy) owns the install.
alter table curatist_shops add column if not exists refresh_token text;
alter table curatist_shops add column if not exists token_expires_at timestamptz;
alter table curatist_shops add column if not exists refresh_expires_at timestamptz;
alter table curatist_shops add column if not exists app_client_id text;
