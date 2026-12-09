-- Tables added after 001-010 that 025 did not cover. They have RLS on and no
-- policies, but Supabase default privileges still give anon and authenticated
-- table rights; take them away so only service_role (granted in 014, 017, 021,
-- 022) can touch them. admin_zeptomail_oauth (024, 026) already did this.
-- Safe to run more than once.
alter table public.tenant_api_keys           enable row level security;
alter table public.webinar_registrations     enable row level security;
alter table public.tenant_event_hooks        enable row level security;
alter table public.email_domain_send_windows enable row level security;

revoke all on table public.tenant_api_keys           from public, anon, authenticated;
revoke all on table public.webinar_registrations     from public, anon, authenticated;
revoke all on table public.tenant_event_hooks        from public, anon, authenticated;
revoke all on table public.email_domain_send_windows from public, anon, authenticated;
