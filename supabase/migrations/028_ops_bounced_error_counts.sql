-- Bounced and failed deliveries for /api/ops/health, one row per job, status
-- and error text. Jarvis calls the health check every 5 minutes. After a
-- campaign with many bounces it downloaded up to 2000 delivery rows each time,
-- and most of them carry the same error ("Host not reachable"). Which errors
-- are temporary is still decided in JS (canRetryDelivery in
-- lib/deliveries/retry.ts). Opened, clicked or complained rows are never
-- retried, so they are left out here.
create or replace function public.ops_bounced_error_counts(p_since timestamptz)
returns table (
  job_id uuid,
  tenant_id uuid,
  status text,
  error text,
  n integer
)
language sql
stable
security invoker
set search_path = ''
as $$
  select d.job_id, d.tenant_id, d.status, d.error, count(*)::integer as n
  from public.email_deliveries d
  join public.email_jobs j on j.id = d.job_id
  where d.status in ('bounced', 'failed')
    and d.updated_at >= p_since
    and d.opened_at is null
    and d.clicked_at is null
    and d.complained_at is null
    and j.dismissed_at is null
  group by d.job_id, d.tenant_id, d.status, d.error
  limit 2000;
$$;

revoke all on function public.ops_bounced_error_counts(timestamptz) from public, anon, authenticated;
grant execute on function public.ops_bounced_error_counts(timestamptz) to service_role;
