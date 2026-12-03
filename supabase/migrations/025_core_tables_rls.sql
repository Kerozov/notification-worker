-- Lock the core tables to the service role.
--
-- 001, 003 and 006 (and supabase/scripts/SETUP_DATABASE.sql, which applied
-- them by hand before CI) never turned on row level security. Supabase's
-- default privileges give anon and authenticated full table rights in public,
-- so without RLS anyone holding the project's anon key could read or change
-- these rows through the REST API: tenants holds notifier_api_key, email_jobs
-- holds every recipient and email body.
--
-- The worker only talks to the database with the service-role key
-- (lib/db/supabase.ts), which bypasses RLS, so no policies are added: anon and
-- authenticated get no rows and no write access.
--
-- Safe to run more than once. None of these tables has a sequence (all ids are
-- uuid), so there are no sequence grants to add.

alter table public.tenants          enable row level security;
alter table public.email_jobs       enable row level security;
alter table public.email_deliveries enable row level security;
alter table public.sms_jobs         enable row level security;
alter table public.sms_deliveries   enable row level security;
alter table public.worker_meta      enable row level security;

revoke all on public.tenants          from public, anon, authenticated;
revoke all on public.email_jobs       from public, anon, authenticated;
revoke all on public.email_deliveries from public, anon, authenticated;
revoke all on public.sms_jobs         from public, anon, authenticated;
revoke all on public.sms_deliveries   from public, anon, authenticated;
revoke all on public.worker_meta      from public, anon, authenticated;

grant select, insert, update, delete on public.tenants          to service_role;
grant select, insert, update, delete on public.email_jobs       to service_role;
grant select, insert, update, delete on public.email_deliveries to service_role;
grant select, insert, update, delete on public.sms_jobs         to service_role;
grant select, insert, update, delete on public.sms_deliveries   to service_role;
grant select, insert, update, delete on public.worker_meta      to service_role;

notify pgrst, 'reload schema';
