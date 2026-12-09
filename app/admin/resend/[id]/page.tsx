import { redirect } from "next/navigation";
import { getSupabaseAdmin } from "@/lib/db/supabase";
import { hasAdminSession } from "@/lib/auth/admin";
import { getDeliveriesForEmailJob, isCampaignJob, listChildJobs } from "@/lib/jobs/campaign";
import {
  getDeliveryStatsByJobIds,
  getJobDisplayCounts,
  isInvalidDeliveryError,
  type JobDeliveryStats,
  mergeJobDeliveryStats,
  resolveDisplayStatus,
} from "@/lib/deliveries/stats";
import { readOrFallback, STATS_NOTICE } from "@/lib/deliveries/safe-read";
import { getJobById } from "@/lib/jobs/query";
import { getAdminChrome } from "@/lib/admin/chrome";
import {
  isRecipientSegment,
  resendRecipientsForSegment,
  segmentLabel,
} from "@/lib/admin/campaign-report";
import {
  resendFromPaste,
  resendFromUpload,
  resendSameRecipients,
} from "../../actions";
import styles from "../../admin.module.css";
import { formatDateTime, shortId, StatusBadge } from "../../components";
import { AdminShell } from "../../shell";

type SearchParams = Promise<{
  error?: string;
  ok?: string;
  newJobId?: string;
  sent?: string;
  failed?: string;
  invalid?: string;
  status?: string;
  segment?: string;
}>;

export default async function ResendPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: SearchParams;
}) {
  if (!(await hasAdminSession())) {
    redirect("/admin?error=unauthorized");
  }

  const { id } = await params;
  const query = await searchParams;
  const job = await getJobById(id);

  if (!job) {
    const chrome = await getAdminChrome();
    return (
      <AdminShell
        active="email"
        channel="email"
        emailPending={chrome.emailPending}
        smsPending={chrome.smsPending}
        overdue={chrome.overdue}
      >
        <p className={styles.empty}>Job not found.</p>
      </AdminShell>
    );
  }

  const supabase = getSupabaseAdmin();
  const { data: tenant } = await supabase
    .from("tenants")
    .select("slug, name")
    .eq("id", job.tenant_id)
    .maybeSingle();

  const deliveries = await getDeliveriesForEmailJob(job);
  const children = isCampaignJob(job) ? await listChildJobs(job.id) : [];
  const { value: deliveryStatsMap, failed: statsFailed } = await readOrFallback(
    () => getDeliveryStatsByJobIds([job.id, ...children.map((child) => child.id)]),
    new Map<string, JobDeliveryStats>(),
    "resend delivery stats",
  );
  const stats = isCampaignJob(job)
    ? mergeJobDeliveryStats([
        deliveryStatsMap.get(job.id),
        ...children.map((child) => deliveryStatsMap.get(child.id)),
      ])
    : deliveryStatsMap.get(job.id);
  const counts = getJobDisplayCounts(job, stats);
  const displayStatus = resolveDisplayStatus(job, stats);
  const invalidDeliveries = deliveries.filter((d) =>
    isInvalidDeliveryError(d.error),
  );
  const complainedDeliveries = deliveries.filter((d) => d.complained_at);

  const flashError = query.error || null;
  const success = query.ok === "1";
  const segment = isRecipientSegment(query.segment) ? query.segment : null;
  const segmentRecipients = segment
    ? resendRecipientsForSegment(deliveries, segment)
    : [];
  const chrome = await getAdminChrome();

  return (
    <AdminShell
      active="email"
      channel="email"
      emailPending={chrome.emailPending}
      smsPending={chrome.smsPending}
      overdue={chrome.overdue}
    >
      <a className={styles.backLink} href={`/admin/jobs/${job.id}`}>
        ← Back to the campaign report
      </a>
      <header className={styles.pageHeader}>
        <div>
          <h1 className={styles.pageTitle}>Resend campaign</h1>
          <p className={styles.pageSubtitle}>
            Clone subject and HTML into a new send job
          </p>
        </div>
      </header>

        {flashError ? (
          <section className={styles.errorBanner}>{flashError}</section>
        ) : null}
        {statsFailed ? <div className={styles.empty}>{STATS_NOTICE}</div> : null}

        {success ? (
          <section className={styles.successBanner}>
            New job {query.newJobId ? shortId(query.newJobId) : "created"}.
            {query.sent ? ` Sent: ${query.sent}.` : ""}
            {query.failed ? ` Failed/invalid: ${query.failed}.` : ""}
            {query.invalid && Number(query.invalid) > 0
              ? ` Invalid (not sent): ${query.invalid}.`
              : ""}
          </section>
        ) : null}

        <section className={styles.resendCard}>
          <div className={styles.resendMeta}>
            <div>
              <strong>Tenant</strong>
              <span>{tenant?.slug ?? shortId(job.tenant_id)}</span>
            </div>
            <div>
              <strong>Status</strong>
              <StatusBadge status={displayStatus} />
            </div>
            <div>
              <strong>Subject</strong>
              <span>{job.subject}</span>
            </div>
            <div>
              <strong>From</strong>
              <span>{job.from_email ?? "—"}</span>
            </div>
            <div>
              <strong>Requested</strong>
              <span>{counts.requested}</span>
            </div>
            <div>
              <strong>Delivery</strong>
              <span>
                {counts.sent} sent · {counts.invalid} invalid · {counts.failed}{" "}
                failed · {counts.bounced} bounced
              </span>
            </div>
            <div>
              <strong>Engagement</strong>
              <span>
                {counts.opened} opens · {counts.clicked} clicks ·{" "}
                {counts.complained} reported
              </span>
            </div>
            <div>
              <strong>Original send</strong>
              <span>{formatDateTime(job.send_at)}</span>
            </div>
          </div>

          {invalidDeliveries.length > 0 ? (
            <div className={styles.invalidBox}>
              <strong>Invalid addresses from last run (not sent):</strong>
              <ul>
                {invalidDeliveries.map((d) => (
                  <li key={d.id}>{d.recipient}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {complainedDeliveries.length > 0 ? (
            <div className={styles.invalidBox}>
              <strong>Reported as spam (do not resend):</strong>
              <ul>
                {complainedDeliveries.map((d) => (
                  <li key={d.id}>{d.recipient}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>

        {segment ? (
          <section className={styles.infoBanner}>
            Prefilled “Paste emails” below with the{" "}
            <strong>{segmentRecipients.length.toLocaleString("bg-BG")}</strong>{" "}
            {segmentLabel(segment).toLowerCase()} recipient(s) from this send. Spam reports,
            invalid and removed addresses are left out. Check the list, then press{" "}
            <strong>Paste and send</strong>.{" "}
            <a href={`/admin/jobs/${job.id}?tab=recipients&seg=${segment}`}>Back to the list</a>
          </section>
        ) : null}

        <section className={styles.resendCard}>
          <h2 className={styles.sectionTitle}>1. Same recipient list</h2>
          <p className={styles.sectionHint}>
            Resend immediately to the same {job.recipients.length} addresses.
          </p>
          <form action={resendSameRecipients}>
            <input type="hidden" name="jobId" value={job.id} />
            <button className={styles.primaryButton} type="submit">
              Resend to same list
            </button>
          </form>
        </section>

        <section className={styles.resendCard}>
          <h2 className={styles.sectionTitle}>2. Upload Excel / CSV</h2>
          <p className={styles.sectionHint}>
            First column with emails. Supports .xlsx, .xls, .csv, .txt
          </p>
          <form action={resendFromUpload} encType="multipart/form-data">
            <input type="hidden" name="jobId" value={job.id} />
            <input
              className={styles.fileInput}
              type="file"
              name="file"
              accept=".xlsx,.xls,.csv,.txt"
              required
            />
            <button className={styles.primaryButton} type="submit">
              Upload and send
            </button>
          </form>
        </section>

        <section className={styles.resendCard}>
          <h2 className={styles.sectionTitle}>3. Paste emails</h2>
          <p className={styles.sectionHint}>
            One email per line, or comma-separated. Invalid addresses are
            marked failed and not sent.
          </p>
          <form action={resendFromPaste}>
            <input type="hidden" name="jobId" value={job.id} />
            <textarea
              className={styles.textarea}
              name="recipients"
              rows={segment ? Math.min(16, Math.max(8, segmentRecipients.length)) : 8}
              placeholder={"user1@example.com\nuser2@example.com"}
              defaultValue={segmentRecipients.join("\n")}
              autoFocus={Boolean(segment)}
              required
            />
            <button className={styles.primaryButton} type="submit">
              Paste and send
            </button>
          </form>
        </section>
    </AdminShell>
  );
}
