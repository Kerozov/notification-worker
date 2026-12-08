-- Delivery counts per job, counted in Postgres. The admin dashboard used to
-- download every email_deliveries row (thousands per campaign, 1000 per
-- request) and count them in JS. Same rules as addDeliveryRow in
-- lib/deliveries/stats.ts: invalid wins over bounced, bounced over failed;
-- pending and canceled rows were never handed to the provider.
create or replace function public.delivery_stats_by_jobs(p_job_ids uuid[])
returns table (
  job_id uuid,
  total integer,
  sent integer,
  invalid integer,
  failed integer,
  bounced integer,
  pending integer,
  canceled integer,
  delivered integer,
  opened integer,
  clicked integer,
  complained integer,
  not_opened integer
)
language sql
stable
security invoker
set search_path = ''
as $$
  with rows as (
    select
      d.job_id,
      coalesce(d.status, '') as status,
      coalesce(strpos(d.error, 'Invalid email address (not sent)') > 0, false) as invalid,
      d.sent_at,
      d.delivered_at,
      d.opened_at,
      d.clicked_at,
      d.complained_at
    from public.email_deliveries d
    where d.job_id = any (p_job_ids)
  )
  select
    rows.job_id,
    count(*)::integer,
    count(*) filter (
      where not rows.invalid
        and rows.status not in ('bounced', 'failed', 'pending', 'canceled')
    )::integer,
    count(*) filter (where rows.invalid)::integer,
    count(*) filter (where not rows.invalid and rows.status = 'failed')::integer,
    count(*) filter (where not rows.invalid and rows.status = 'bounced')::integer,
    count(*) filter (where not rows.invalid and rows.status = 'pending')::integer,
    count(*) filter (where not rows.invalid and rows.status = 'canceled')::integer,
    count(rows.delivered_at)::integer,
    count(rows.opened_at)::integer,
    count(rows.clicked_at)::integer,
    count(rows.complained_at)::integer,
    count(*) filter (
      where rows.sent_at is not null
        and rows.opened_at is null
        and not rows.invalid
        and rows.status not in ('failed', 'bounced', 'complained', 'pending', 'canceled')
    )::integer
  from rows
  group by rows.job_id
$$;

revoke all on function public.delivery_stats_by_jobs(uuid[])
  from public, anon, authenticated;
grant execute on function public.delivery_stats_by_jobs(uuid[])
  to service_role;
