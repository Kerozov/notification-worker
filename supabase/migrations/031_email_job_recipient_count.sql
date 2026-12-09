-- Computed field for PostgREST: select("recipient_count") on email_jobs gives
-- the number of recipients without downloading the recipients array (every
-- address of a campaign) for each row of the admin list.
-- email_jobs.recipients is jsonb (001_init.sql); null or non-array gives 0.
create or replace function public.recipient_count(job public.email_jobs)
returns integer
language sql
stable
set search_path = ''
as $$
  select case
    when jsonb_typeof(job.recipients) = 'array'
      then jsonb_array_length(job.recipients)
    else 0
  end
$$;

revoke all on function public.recipient_count(public.email_jobs) from public, anon, authenticated;
grant execute on function public.recipient_count(public.email_jobs) to service_role;
