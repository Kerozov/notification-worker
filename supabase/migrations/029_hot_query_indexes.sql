-- Indexes for queries that run all the time and had none. Existing ones
-- (001-028) are not repeated: email_jobs/sms_jobs pending send_at,
-- email_jobs parent_id, open-failed updated_at (018), deliveries job_id.

-- lib/ops/health.ts readBouncedGroups (~233) and ops_bounced_error_counts
-- (028): status in ('bounced','failed') and updated_at >= since, every 5 min.
create index if not exists email_deliveries_bounced_failed_updated_idx
  on public.email_deliveries (updated_at)
  where status in ('bounced', 'failed');

-- lib/rate-limit/tenant.ts checkTenantJobRateLimit (~20-30): count of a
-- tenant's jobs created in the last minute, on every job-creating API call.
create index if not exists email_jobs_tenant_created_idx
  on public.email_jobs (tenant_id, created_at desc);
create index if not exists sms_jobs_tenant_created_idx
  on public.sms_jobs (tenant_id, created_at desc);

-- Stuck "processing" jobs: lib/jobs/drain.ts staleQuery (~244),
-- lib/ops/health.ts stuckEmail/stuckSms (~258-260), and
-- admin_overdue_email_jobs (019).
create index if not exists email_jobs_processing_updated_idx
  on public.email_jobs (updated_at)
  where status = 'processing';
create index if not exists sms_jobs_processing_updated_idx
  on public.sms_jobs (updated_at)
  where status = 'processing';

-- Admin default list, top-level jobs newest first:
-- lib/admin/job-query.ts fetchFilteredEmailJobs (~270-281) with
-- applyTopLevelEmailFilter, and the overview in app/admin/page.tsx (~186-192).
create index if not exists email_jobs_top_created_idx
  on public.email_jobs (created_at desc)
  where parent_id is null;

-- Per-status counts (and status-filtered lists) within a created_at period:
-- lib/admin/job-query.ts fetchStatusCounts (~236-262), one count per status.
create index if not exists email_jobs_top_status_created_idx
  on public.email_jobs (status, created_at desc)
  where parent_id is null;
-- Same counts for sms_jobs (no parent_id there): fetchStatusCounts("sms_jobs").
-- Its default list is small enough to sort, so no created_at-only index.
create index if not exists sms_jobs_status_created_idx
  on public.sms_jobs (status, created_at desc);
