import Link from "next/link";
import { redirect } from "next/navigation";
import { getSupabaseAdmin } from "@/lib/db/supabase";
import { hasAdminSession, isAdminSecret } from "@/lib/auth/admin";
import { getAdminChrome } from "@/lib/admin/chrome";
import {
  fetchFilteredEmailJobs,
  fetchFilteredSmsJobs,
  normalizeEmailListRow,
  parseJobListFilters,
  withRecipientCount,
} from "@/lib/admin/job-query";
import { resolveAdminEmailJobId } from "@/lib/admin/lookup";
import {
  getDeliveryStatsByJobIds,
  mergeJobDeliveryStats,
  type JobDeliveryStats,
} from "@/lib/deliveries/stats";
import { readOrFallback, STATS_NOTICE } from "@/lib/deliveries/safe-read";
import { listChildrenForParents } from "@/lib/jobs/campaign";
import { listTenantsForAdmin } from "@/lib/tenants/store";
import styles from "./admin.module.css";
import {
  JobFiltersBar,
  JobsPagination,
  StatusFilterChips,
} from "./job-filters-bar";
import {
  EmailJobsTable,
  SectionBlock,
  SmsJobsTable,
  StatsStrip,
  type ChannelView,
  type EmailJobRow,
  type SmsJobRow,
  type TenantRow,
} from "./dashboard-ui";
import { AdminLogin, AdminShell } from "./shell";
import { CancelSearchButton } from "./job-actions";

type SearchParams = Promise<{
  secret?: string;
  error?: string;
  canceled?: string;
  bulkCanceled?: string;
  bulkMore?: string;
  sent?: string;
  channel?: string;
  status?: string;
  tenant?: string;
  period?: string;
  q?: string;
  page?: string;
  sort?: string;
  sortDir?: string;
}>;

const SMS_SELECT =
  "id, tenant_id, status, body, sender, recipients, sent_count, failed_count, error, send_at, updated_at, created_at";

function parseChannel(value: string | undefined): ChannelView {
  if (value === "email" || value === "sms") {
    return value;
  }

  return "all";
}

function buildReturnQuery(
  params: Record<string, string | undefined>,
): string {
  const search = new URLSearchParams();

  for (const key of [
    "channel",
    "status",
    "tenant",
    "period",
    "q",
    "page",
    "sort",
    "sortDir",
  ] as const) {
    const value = params[key];

    if (value) {
      search.set(key, value);
    }
  }

  return search.toString();
}

async function authorizeAdmin(searchParams: SearchParams): Promise<boolean> {
  const adminSecret = process.env.ADMIN_SECRET;

  if (!adminSecret) {
    return false;
  }

  const params = await searchParams;

  if (params.secret && isAdminSecret(params.secret, adminSecret)) {
    redirect(
      `/api/admin/login?secret=${encodeURIComponent(params.secret)}`,
    );
  }

  return hasAdminSession();
}

function navTab(channel: ChannelView): "overview" | "email" | "sms" {
  if (channel === "email" || channel === "sms") {
    return channel;
  }

  return "overview";
}

export default async function AdminPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const authorized = await authorizeAdmin(searchParams);
  const params = await searchParams;
  const channel = parseChannel(params.channel);
  const jobFilters = parseJobListFilters(params);
  const flashError = params.error || null;
  const canceled = params.canceled;
  const bulkCanceled = params.bulkCanceled;
  const sent = params.sent;
  const returnQuery = buildReturnQuery(params);
  const isSearch = Boolean(jobFilters.q);
  const showOverview = channel === "all" && !isSearch;
  const loadEmailList = channel === "email" || (channel === "all" && isSearch);
  const loadSmsList = channel === "sms" || (channel === "all" && isSearch);

  if (!authorized) {
    return <AdminLogin />;
  }

  const supabase = getSupabaseAdmin();
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const chrome = await getAdminChrome();

  let tenants: TenantRow[] = [];
  let tenantsSchemaWarning: string | null = null;

  try {
    const rows = await listTenantsForAdmin();
    tenants = rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      default_from: row.default_from,
      default_sms_sender: row.default_sms_sender,
      notifier_configured: row.notifier_configured,
    }));
  } catch (error) {
    tenantsSchemaWarning =
      error instanceof Error
        ? error.message
        : "Failed to load clients from database";
  }

  const tenantIdToSlug = new Map(tenants.map((tenant) => [tenant.id, tenant.slug]));
  const slugToTenantId = new Map(tenants.map((tenant) => [tenant.slug, tenant.id]));
  const filterTenantId =
    jobFilters.tenant === "all"
      ? null
      : (slugToTenantId.get(jobFilters.tenant) ?? "__invalid__");

  if (isSearch && channel !== "sms" && filterTenantId !== "__invalid__") {
    const resolved = await resolveAdminEmailJobId(
      jobFilters.q,
      filterTenantId,
    );
    if (resolved) {
      redirect(`/admin/jobs/${resolved}`);
    }
  }

  // Head counts: PostgREST cuts a row list at 1000, so counting rows in JS is wrong on busy days.
  const count24h = (table: "email_jobs" | "sms_jobs", status: string, topLevelOnly: boolean) => {
    let query = supabase
      .from(table)
      .select("id", { count: "exact", head: true })
      .eq("status", status)
      .gte("created_at", since);
    if (topLevelOnly) query = query.is("parent_id", null);
    return query;
  };

  const overviewQueries = showOverview
    ? Promise.all([
        count24h("email_jobs", "sent", true),
        count24h("email_jobs", "failed", true),
        withRecipientCount((select) =>
          supabase
            .from("email_jobs")
            .select(select)
            .is("parent_id", null)
            .eq("status", "pending")
            .order("send_at", { ascending: true })
            .limit(8),
        ),
        withRecipientCount((select) =>
          supabase
            .from("email_jobs")
            .select(select)
            .is("parent_id", null)
            .eq("status", "failed")
            .order("updated_at", { ascending: false })
            .limit(5),
        ),
        count24h("sms_jobs", "sent", false),
        count24h("sms_jobs", "failed", false),
        supabase
          .from("sms_jobs")
          .select(SMS_SELECT)
          .eq("status", "pending")
          .order("send_at", { ascending: true })
          .limit(8),
        supabase
          .from("sms_jobs")
          .select(SMS_SELECT)
          .eq("status", "failed")
          .order("updated_at", { ascending: false })
          .limit(5),
      ])
    : null;

  const [overviewResults, emailList, smsList] = await Promise.all([
    overviewQueries,
    loadEmailList
      ? fetchFilteredEmailJobs<EmailJobRow>(jobFilters, filterTenantId)
      : null,
    loadSmsList
      ? fetchFilteredSmsJobs<SmsJobRow>(jobFilters, filterTenantId)
      : null,
  ]);

  let emailSent24h = 0;
  let emailFailed24h = 0;
  let smsSent24h = 0;
  let smsFailed24h = 0;
  let pendingEmail: EmailJobRow[] = [];
  let failedEmail: EmailJobRow[] = [];
  let pendingSms: SmsJobRow[] = [];
  let failedSms: SmsJobRow[] = [];
  let sms24hError = false;

  if (overviewResults) {
    const [
      emailSentResult,
      emailFailedResult,
      pendingEmailResult,
      failedEmailResult,
      smsSentResult,
      smsFailedResult,
      pendingSmsResult,
      failedSmsResult,
    ] = overviewResults;

    emailSent24h = emailSentResult.count ?? 0;
    emailFailed24h = emailFailedResult.count ?? 0;
    smsSent24h = smsSentResult.error ? 0 : (smsSentResult.count ?? 0);
    smsFailed24h = smsFailedResult.error ? 0 : (smsFailedResult.count ?? 0);
    pendingEmail = ((pendingEmailResult.data ?? []) as unknown[]).map((row) =>
      normalizeEmailListRow<EmailJobRow>(row),
    );
    failedEmail = ((failedEmailResult.data ?? []) as unknown[]).map((row) =>
      normalizeEmailListRow<EmailJobRow>(row),
    );
    pendingSms = pendingSmsResult.error
      ? []
      : ((pendingSmsResult.data ?? []) as SmsJobRow[]);
    failedSms = failedSmsResult.error
      ? []
      : ((failedSmsResult.data ?? []) as SmsJobRow[]);
    sms24hError = Boolean(smsSentResult.error);
  }

  const emailJobs = emailList?.jobs ?? pendingEmail;
  const smsJobs = smsList?.jobs ?? pendingSms;

  const campaignIds = [
    ...new Set(
      [...emailJobs, ...failedEmail]
        .filter((job) => job.kind === "campaign")
        .map((job) => job.id),
    ),
  ];
  const childrenByParent = await listChildrenForParents(campaignIds);
  const childIds = [...childrenByParent.values()].flat().map((job) => job.id);

  const { value: deliveryStats, failed: statsFailed } = await readOrFallback(
    () =>
      getDeliveryStatsByJobIds([
        ...new Set([
          ...emailJobs.map((job) => job.id),
          ...smsJobs.map((job) => job.id),
          ...failedEmail.map((job) => job.id),
          ...childIds,
        ]),
      ]),
    new Map<string, JobDeliveryStats>(),
    "admin delivery stats",
  );

  for (const job of [...emailJobs, ...failedEmail]) {
    if (job.kind !== "campaign") continue;
    const children = childrenByParent.get(job.id) ?? [];
    deliveryStats.set(
      job.id,
      mergeJobDeliveryStats([
        deliveryStats.get(job.id),
        ...children.map((child) => deliveryStats.get(child.id)),
      ]),
    );
  }

  const childRows = new Map(
    [...childrenByParent].map(([parentId, children]) => [
      parentId,
      children.map((child) => normalizeEmailListRow<EmailJobRow>(child)),
    ]),
  );
  const tenantOptions = tenants.map((tenant) => ({
    slug: tenant.slug,
    name: tenant.name,
  }));

  return (
    <AdminShell
      active={navTab(channel)}
      q={jobFilters.q}
      channel={channel}
      tenant={jobFilters.tenant}
      emailPending={chrome.emailPending}
      smsPending={chrome.smsPending}
      overdue={chrome.overdue}
      lastProcessed={chrome.lastCronRun}
    >
      {flashError ? (
        <section className={styles.errorBanner}>{flashError}</section>
      ) : null}

      {statsFailed ? <div className={styles.empty}>{STATS_NOTICE}</div> : null}

      {tenantsSchemaWarning ? (
        <section className={styles.errorBanner}>{tenantsSchemaWarning}</section>
      ) : null}

      {canceled === "email" || canceled === "sms" ? (
        <section className={styles.successBanner}>
          Scheduled {canceled === "email" ? "email" : "SMS"} canceled.
        </section>
      ) : null}

      {bulkCanceled !== undefined ? (
        <section className={styles.successBanner}>
          {Number(bulkCanceled).toLocaleString("bg-BG")} pending email job
          {bulkCanceled === "1" ? "" : "s"} canceled.
          {params.bulkMore ? " More match this search — press the button again." : ""}
        </section>
      ) : null}

      {sent === "email" || sent === "sms" ? (
        <section className={styles.successBanner}>
          {sent === "email" ? "Email" : "SMS"} sent immediately.
        </section>
      ) : null}

      {showOverview ? (
        <StatsStrip
          emailPending={chrome.emailPending}
          emailSent24h={emailSent24h}
          emailFailed24h={emailFailed24h}
          smsPending={chrome.smsPending}
          smsSent24h={smsSent24h}
          smsFailed24h={smsFailed24h}
          tenants={tenants.length}
        />
      ) : null}

      {channel === "all" && isSearch ? (
        <>
          <SectionBlock
            title="Email"
            hint={`Search · ${jobFilters.q}`}
            variant="email"
          >
            <CancelSearchButton
              count={(emailList?.statusCounts.find((row) => row.status === "pending")?.count ?? 0)}
              q={jobFilters.q}
              tenant={jobFilters.tenant}
              period={jobFilters.period}
              returnQuery={returnQuery}
            />
            {emailList?.error ? (
              <div className={styles.empty}>{emailList.error}</div>
            ) : (
              <>
                <EmailJobsTable
                  jobs={emailList?.jobs ?? []}
                  tenantIdToSlug={tenantIdToSlug}
                  deliveryStats={deliveryStats}
                  emptyMessage="No email jobs match this search."
                  showActions
                  channel="email"
                  returnQuery={returnQuery}
                  childrenByParent={childRows}
                />
                {(emailList?.total ?? 0) > (emailList?.jobs.length ?? 0) ? (
                  <p className={styles.sectionFooterLink}>
                    <Link
                      className={styles.actionLink}
                      href={`/admin?channel=email&q=${encodeURIComponent(jobFilters.q)}&period=all`}
                    >
                      All {emailList?.total} email matches →
                    </Link>
                  </p>
                ) : null}
              </>
            )}
          </SectionBlock>
          <SectionBlock
            title="SMS"
            hint={`Search · ${jobFilters.q}`}
            variant="sms"
          >
            {smsList?.error ? (
              <div className={styles.empty}>{smsList.error}</div>
            ) : (
              <>
                <SmsJobsTable
                  jobs={smsList?.jobs ?? []}
                  tenantIdToSlug={tenantIdToSlug}
                  emptyMessage={
                    sms24hError
                      ? "SMS tables missing — run migration 006_sms.sql"
                      : "No SMS jobs match this search."
                  }
                  showActions
                  channel="sms"
                  returnQuery={returnQuery}
                />
                {(smsList?.total ?? 0) > (smsList?.jobs.length ?? 0) ? (
                  <p className={styles.sectionFooterLink}>
                    <Link
                      className={styles.actionLink}
                      href={`/admin?channel=sms&q=${encodeURIComponent(jobFilters.q)}&period=all`}
                    >
                      All {smsList?.total} SMS matches →
                    </Link>
                  </p>
                ) : null}
              </>
            )}
          </SectionBlock>
        </>
      ) : null}

      {channel === "email" && emailList ? (
        <SectionBlock
          title="Email jobs"
          hint="Search is in the header. Paste a campaign id, camp-… key, or worker job id to open the parent campaign."
          variant="email"
        >
          <JobFiltersBar
            channel="email"
            filters={jobFilters}
            tenants={tenantOptions}
          />
          <StatusFilterChips
            channel="email"
            filters={jobFilters}
            statusCounts={emailList.statusCounts}
            total={emailList.total}
          />
          <CancelSearchButton
            count={(emailList?.statusCounts.find((row) => row.status === "pending")?.count ?? 0)}
            q={jobFilters.q}
            tenant={jobFilters.tenant}
            period={jobFilters.period}
            returnQuery={returnQuery}
          />
          {emailList.error ? (
            <div className={styles.empty}>{emailList.error}</div>
          ) : (
            <>
              <EmailJobsTable
                jobs={emailList.jobs}
                tenantIdToSlug={tenantIdToSlug}
                deliveryStats={deliveryStats}
                emptyMessage="No email jobs match your filters."
                showActions
                showJobId
                channel="email"
                returnQuery={returnQuery}
                childrenByParent={childRows}
              />
              <JobsPagination
                channel="email"
                filters={jobFilters}
                total={emailList.total}
              />
            </>
          )}
        </SectionBlock>
      ) : null}

      {channel === "sms" && smsList ? (
        <SectionBlock
          title="SMS jobs"
          hint="Filter by status, client, or period. Search is in the header."
          variant="sms"
        >
          <JobFiltersBar
            channel="sms"
            filters={jobFilters}
            tenants={tenantOptions}
          />
          <StatusFilterChips
            channel="sms"
            filters={jobFilters}
            statusCounts={smsList.statusCounts}
            total={smsList.total}
          />
          {smsList.error ? (
            <div className={styles.empty}>{smsList.error}</div>
          ) : (
            <>
              <SmsJobsTable
                jobs={smsList.jobs}
                tenantIdToSlug={tenantIdToSlug}
                emptyMessage={
                  sms24hError
                    ? "SMS tables missing — run migration 006_sms.sql"
                    : "No SMS jobs match your filters."
                }
                showActions
                showJobId
                channel="sms"
                returnQuery={returnQuery}
              />
              <JobsPagination
                channel="sms"
                filters={jobFilters}
                total={smsList.total}
              />
            </>
          )}
        </SectionBlock>
      ) : null}

      {showOverview ? (
        <div className={styles.splitGrid}>
          <SectionBlock
            title="Email queue"
            hint="Next scheduled sends"
            badge={`${chrome.emailPending}`}
            variant="email"
          >
            <EmailJobsTable
              jobs={pendingEmail}
              tenantIdToSlug={tenantIdToSlug}
              deliveryStats={deliveryStats}
              emptyMessage="No pending email jobs."
              compact
              showActions
              channel={channel}
              returnQuery={returnQuery}
              childrenByParent={childRows}
            />
            {chrome.emailPending > pendingEmail.length ? (
              <p className={styles.sectionFooterLink}>
                <Link
                  className={styles.actionLink}
                  href="/admin?channel=email&status=pending&period=all"
                >
                  View all {chrome.emailPending} pending →
                </Link>
              </p>
            ) : null}
          </SectionBlock>
          <SectionBlock
            title="SMS queue"
            hint="Next scheduled sends"
            badge={`${chrome.smsPending}`}
            variant="sms"
          >
            <SmsJobsTable
              jobs={pendingSms}
              tenantIdToSlug={tenantIdToSlug}
              emptyMessage={
                sms24hError
                  ? "SMS tables missing — run migration 006_sms.sql"
                  : "No pending SMS jobs."
              }
              compact
              showActions
              channel={channel}
              returnQuery={returnQuery}
            />
            {chrome.smsPending > pendingSms.length ? (
              <p className={styles.sectionFooterLink}>
                <Link
                  className={styles.actionLink}
                  href="/admin?channel=sms&status=pending&period=all"
                >
                  View all {chrome.smsPending} pending →
                </Link>
              </p>
            ) : null}
          </SectionBlock>
        </div>
      ) : null}

      {showOverview && (failedEmail.length > 0 || failedSms.length > 0) ? (
        <div className={styles.splitGrid}>
          {failedEmail.length > 0 ? (
            <SectionBlock
              title="Recent email failures"
              hint="Last 5"
              variant="email"
            >
              <EmailJobsTable
                jobs={failedEmail}
                tenantIdToSlug={tenantIdToSlug}
                deliveryStats={deliveryStats}
                emptyMessage="No failed email jobs."
                compact
                returnQuery={returnQuery}
                childrenByParent={childRows}
              />
              <p className={styles.sectionFooterLink}>
                <Link
                  className={styles.actionLink}
                  href="/admin?channel=email&status=failed&period=7d"
                >
                  View all failed email →
                </Link>
              </p>
            </SectionBlock>
          ) : null}
          {failedSms.length > 0 ? (
            <SectionBlock
              title="Recent SMS failures"
              hint="Last 5"
              variant="sms"
            >
              <SmsJobsTable
                jobs={failedSms}
                tenantIdToSlug={tenantIdToSlug}
                emptyMessage="No failed SMS jobs."
                compact
                returnQuery={returnQuery}
              />
              <p className={styles.sectionFooterLink}>
                <Link
                  className={styles.actionLink}
                  href="/admin?channel=sms&status=failed&period=7d"
                >
                  View all failed SMS →
                </Link>
              </p>
            </SectionBlock>
          ) : null}
        </div>
      ) : null}
    </AdminShell>
  );
}
