-- Every address a client has sent email from, for the admin "Домейни" page.
-- PostgREST cannot return DISTINCT rows, and paging through every job to
-- dedupe in the app would read tens of thousands of rows.
create or replace function public.admin_sender_addresses(p_since timestamptz)
returns table (tenant_id uuid, from_email text)
language sql
stable
security invoker
set search_path = ''
as $$
  select distinct job.tenant_id, lower(trim(job.from_email))
  from public.email_jobs job
  where job.from_email is not null
    and trim(job.from_email) <> ''
    and job.created_at >= p_since
$$;

revoke all on function public.admin_sender_addresses(timestamptz)
  from public, anon, authenticated;
grant execute on function public.admin_sender_addresses(timestamptz)
  to service_role;
