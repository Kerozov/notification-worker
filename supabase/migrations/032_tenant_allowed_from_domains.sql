-- Domains a tenant's API key may send From (subdomains included). NULL or an
-- empty array = every domain allowed. Existing grants and RLS on tenants cover
-- the new column.
alter table public.tenants add column if not exists allowed_from_domains text[];
