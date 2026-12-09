"use server";

import { redirect, unstable_rethrow } from "next/navigation";
import { revalidatePath } from "next/cache";
import { hasAdminSession } from "@/lib/auth/admin";
import { findPendingEmailJobIds, parseJobListFilters } from "@/lib/admin/job-query";
import { parseAdminReturnTo } from "@/lib/admin/return-to";
import { getSupabaseAdmin } from "@/lib/db/supabase";
import { cancelPendingJobById } from "@/lib/jobs/process";
import { cancelPendingSmsJobById } from "@/lib/jobs/process-sms";
import { resendJobAsNew } from "@/lib/jobs/resend";
import {
  parseRecipientsFromFile,
  parseRecipientsFromText,
  splitRecipients,
} from "@/lib/validation/recipient-import";

async function requireAdmin(): Promise<void> {
  if (!(await hasAdminSession())) {
    redirect("/admin?error=unauthorized");
  }
}

function redirectResendResult(
  jobId: string,
  result: {
    job: { id: string };
    invalid: string[];
    processed: { sent: number; failed: number; status: string } | null;
  },
) {
  const params = new URLSearchParams({
    ok: "1",
    newJobId: result.job.id,
    invalid: String(result.invalid.length),
  });

  if (result.processed) {
    params.set("sent", String(result.processed.sent));
    params.set("failed", String(result.processed.failed));
    params.set("status", result.processed.status);
  }

  redirect(`/admin/resend/${jobId}?${params.toString()}`);
}

function adminRedirect(channel: string, params: Record<string, string>): void {
  const search = new URLSearchParams(params);

  if (channel !== "all") {
    search.set("channel", channel);
  }

  redirect(`/admin?${search.toString()}`);
}

function adminRedirectFromForm(formData: FormData, params: Record<string, string>): void {
  const returnTo = String(formData.get("returnTo") ?? "").trim();
  const url = parseAdminReturnTo(returnTo);
  if (url) {
    const search = url.searchParams;
    for (const [key, value] of Object.entries(params)) {
      search.set(key, value);
    }
    const query = search.toString();
    redirect(`${url.pathname}${query ? `?${query}` : ""}`);
    return;
  }

  const channel = String(formData.get("channel") ?? "all");
  const returnQuery = String(formData.get("returnQuery") ?? "").trim();

  if (returnQuery) {
    const search = new URLSearchParams(returnQuery);

    for (const [key, value] of Object.entries(params)) {
      search.set(key, value);
    }

    redirect(`/admin?${search.toString()}`);
    return;
  }

  adminRedirect(channel, params);
}

export async function sendScheduledEmailJob(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");
  const channel = String(formData.get("channel") ?? "all");

  if (!jobId) {
    adminRedirectFromForm(formData, { error: "missing-job" });
  }

  let errorMessage: string | null = null;
  let sent = false;

  try {
    const { getJobById } = await import("@/lib/jobs/query");
    const { listChildJobs, isCampaignJob } = await import("@/lib/jobs/campaign");
    const { dispatchCreatedEmailJobs } = await import("@/lib/trigger/schedule");
    const { processJobById } = await import("@/lib/jobs/process");
    const job = await getJobById(jobId);

    if (job && isCampaignJob(job)) {
      const children = await listChildJobs(job.id);
      const pending = children.filter((child) => child.status === "pending");
      if (pending.length === 0) {
        errorMessage = "No pending send jobs left on this campaign";
      } else {
        await dispatchCreatedEmailJobs(job, pending);
        sent = true;
      }
    } else {
      const result = await processJobById(jobId);

      if (!result) {
        errorMessage =
          "Job not found or not pending — only scheduled jobs can be sent now";
      } else if (result.status === "failed") {
        errorMessage = result.errors?.join("; ") ?? "Send failed";
      } else {
        sent = true;
      }
    }
  } catch (error) {
    errorMessage =
      error instanceof Error ? error.message : "Failed to send email job";
  }

  if (errorMessage) {
    adminRedirectFromForm(formData, { error: errorMessage });
  }

  if (sent) {
    revalidatePath("/admin");
    adminRedirectFromForm(formData, { sent: "email" });
  }
}

export async function sendScheduledSmsJob(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");
  const channel = String(formData.get("channel") ?? "all");

  if (!jobId) {
    adminRedirectFromForm(formData, { error: "missing-job" });
  }

  let errorMessage: string | null = null;
  let sent = false;

  try {
    const { processSmsJobById } = await import("@/lib/jobs/process-sms");
    const result = await processSmsJobById(jobId);

    if (!result) {
      errorMessage =
        "Job not found or not pending — only scheduled jobs can be sent now";
    } else if (result.status === "failed") {
      errorMessage = result.errors?.join("; ") ?? "Send failed";
    } else {
      sent = true;
    }
  } catch (error) {
    errorMessage =
      error instanceof Error ? error.message : "Failed to send SMS job";
  }

  if (errorMessage) {
    adminRedirectFromForm(formData, { error: errorMessage });
  }

  if (sent) {
    revalidatePath("/admin");
    adminRedirectFromForm(formData, { sent: "sms" });
  }
}

export async function cancelScheduledEmailJob(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");
  const channel = String(formData.get("channel") ?? "all");

  if (!jobId) {
    adminRedirectFromForm(formData, { error: "missing-job" });
  }

  let errorMessage: string | null = null;
  let canceled = false;

  try {
    const job = await cancelPendingJobById(jobId);

    if (!job) {
      errorMessage =
        "Job not found or already sent — only pending jobs can be canceled";
    } else {
      canceled = true;
    }
  } catch (error) {
    errorMessage =
      error instanceof Error ? error.message : "Failed to cancel email job";
  }

  if (errorMessage) {
    adminRedirectFromForm(formData, { error: errorMessage });
  }

  if (canceled) {
    revalidatePath("/admin");
    adminRedirectFromForm(formData, { canceled: "email" });
  }
}

/**
 * „Cancel all pending in this search“ — every pending email job the search
 * finds, on every page. Paste an automation key (`auto-<id>`) and its waiting
 * emails go in one click instead of one Cancel per row.
 */
export async function cancelPendingEmailSearch(formData: FormData): Promise<void> {
  await requireAdmin();

  const filters = parseJobListFilters({
    q: String(formData.get("q") ?? ""),
    tenant: String(formData.get("tenant") ?? ""),
    period: String(formData.get("period") ?? ""),
  });
  if (!filters.q) {
    adminRedirectFromForm(formData, { error: "Search first — this cancels what a search finds" });
  }

  let tenantId: string | null = null;
  if (filters.tenant !== "all") {
    const { data } = await getSupabaseAdmin()
      .from("tenants")
      .select("id")
      .eq("slug", filters.tenant)
      .maybeSingle();
    if (!data) adminRedirectFromForm(formData, { error: `Unknown client ${filters.tenant}` });
    tenantId = (data as { id: string }).id;
  }

  const found = await findPendingEmailJobIds(filters, tenantId);
  if (found.error) adminRedirectFromForm(formData, { error: found.error });

  let canceled = 0;
  let failed = 0;
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(6, found.ids.length) }, async () => {
      while (cursor < found.ids.length) {
        const jobId = found.ids[cursor++];
        try {
          if (await cancelPendingJobById(jobId)) canceled += 1;
        } catch (error) {
          failed += 1;
          console.error(`cancelPendingEmailSearch ${jobId}:`, error);
        }
      }
    }),
  );

  revalidatePath("/admin", "layout");
  adminRedirectFromForm(formData, {
    bulkCanceled: String(canceled),
    ...(failed > 0 ? { error: `${failed} could not be canceled — try again` } : {}),
    ...(found.truncated ? { bulkMore: "1" } : {}),
  });
}

export async function cancelScheduledSmsJob(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");
  const channel = String(formData.get("channel") ?? "all");

  if (!jobId) {
    adminRedirectFromForm(formData, { error: "missing-job" });
  }

  let errorMessage: string | null = null;
  let canceled = false;

  try {
    const job = await cancelPendingSmsJobById(jobId);

    if (!job) {
      errorMessage =
        "Job not found or already sent — only pending jobs can be canceled";
    } else {
      canceled = true;
    }
  } catch (error) {
    errorMessage =
      error instanceof Error ? error.message : "Failed to cancel SMS job";
  }

  if (errorMessage) {
    adminRedirectFromForm(formData, { error: errorMessage });
  }

  if (canceled) {
    revalidatePath("/admin");
    adminRedirectFromForm(formData, { canceled: "sms" });
  }
}

/** Overdue screen: takes a failed / stuck job off the list without touching it. */
export async function dismissOverdueJob(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");
  const channel = String(formData.get("channel") ?? "");

  if (!jobId || (channel !== "email" && channel !== "sms")) {
    adminRedirectFromForm(formData, { error: "missing-job" });
  }

  let errorMessage: string | null = null;

  try {
    const { dismissJob } = await import("@/lib/admin/overdue");
    const done = await dismissJob(
      channel === "sms" ? "sms_jobs" : "email_jobs",
      jobId,
    );
    if (!done) {
      errorMessage = "Job already dismissed, not found or no longer problematic";
    }
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : "Dismiss failed";
  }

  revalidatePath("/admin/overdue");
  adminRedirectFromForm(
    formData,
    errorMessage ? { error: errorMessage } : { dismissed: channel },
  );
}

export async function dismissOldFailedEmails(): Promise<void> {
  await requireAdmin();

  let count: number;
  try {
    const { dismissOldFailedEmailJobs } = await import("@/lib/admin/overdue");
    count = await dismissOldFailedEmailJobs();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not dismiss old failed emails";
    redirect(`/admin/overdue?${new URLSearchParams({ error: message })}`);
  }

  revalidatePath("/admin", "layout");
  redirect(`/admin/overdue?bulkDismissed=${count}`);
}

export async function resendSameRecipients(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");

  if (!jobId) {
    redirect("/admin?error=missing-job");
  }

  try {
    const source = await import("@/lib/jobs/query").then((m) =>
      m.getJobById(jobId),
    );

    if (!source) {
      redirect("/admin?error=job-not-found");
    }

    const result = await resendJobAsNew(jobId, source.recipients, {
      sendNow: true,
    });

    revalidatePath("/admin");
    redirectResendResult(jobId, result);
  } catch (error) {
    unstable_rethrow(error);
    const message = error instanceof Error ? error.message : "Resend failed";
    redirect(`/admin/resend/${jobId}?error=${encodeURIComponent(message)}`);
  }
}

export async function resendFromUpload(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");
  const file = formData.get("file");

  if (!jobId) {
    redirect("/admin?error=missing-job");
  }

  if (!(file instanceof File) || file.size === 0) {
    redirect(`/admin/resend/${jobId}?error=${encodeURIComponent("Choose a file")}`);
  }

  try {
    const buffer = Buffer.from(await file.arrayBuffer());
    const raw = parseRecipientsFromFile(buffer, file.name);
    const { valid, invalid } = splitRecipients(raw);

    if (valid.length === 0) {
      redirect(
        `/admin/resend/${jobId}?error=${encodeURIComponent("No valid emails in file")}`,
      );
    }

    const result = await resendJobAsNew(jobId, valid, { sendNow: true });

    revalidatePath("/admin");
    redirectResendResult(jobId, {
      ...result,
      invalid: [...invalid, ...result.invalid],
    });
  } catch (error) {
    unstable_rethrow(error);
    const message = error instanceof Error ? error.message : "Upload failed";
    redirect(`/admin/resend/${jobId}?error=${encodeURIComponent(message)}`);
  }
}

export async function resendFromPaste(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");
  const text = String(formData.get("recipients") ?? "");

  if (!jobId) {
    redirect("/admin?error=missing-job");
  }

  try {
    const raw = parseRecipientsFromText(text);
    const { valid, invalid } = splitRecipients(raw);

    if (valid.length === 0) {
      redirect(
        `/admin/resend/${jobId}?error=${encodeURIComponent("No valid emails pasted")}`,
      );
    }

    const result = await resendJobAsNew(jobId, valid, { sendNow: true });

    revalidatePath("/admin");
    redirectResendResult(jobId, {
      ...result,
      invalid: [...invalid, ...result.invalid],
    });
  } catch (error) {
    unstable_rethrow(error);
    const message = error instanceof Error ? error.message : "Resend failed";
    redirect(`/admin/resend/${jobId}?error=${encodeURIComponent(message)}`);
  }
}

export async function removeJobRecipient(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");
  const emails = String(formData.get("emails") ?? "");

  if (!jobId) {
    adminRedirectFromForm(formData, { error: "missing-job" });
  }

  try {
    const { getJobById } = await import("@/lib/jobs/query");
    const { removeRecipientsFromPendingJob } = await import("@/lib/jobs/process");
    const job = await getJobById(jobId);
    if (!job) {
      adminRedirectFromForm(formData, { error: "job-not-found" });
      return;
    }

    const list = emails
      .split(/[\s,;]+/)
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);

    const updated = await removeRecipientsFromPendingJob(job.tenant_id, jobId, list);
    if (!updated) {
      adminRedirectFromForm(formData, {
        error: "Could not remove — address already sending or job is not pending",
      });
      return;
    }

    revalidatePath("/admin");
    revalidatePath(`/admin/jobs/${jobId}`);
    adminRedirectFromForm(formData, { removed: String(list.length) });
  } catch (error) {
    unstable_rethrow(error);
    const message =
      error instanceof Error ? error.message : "Failed to remove recipient";
    adminRedirectFromForm(formData, { error: message });
  }
}

/**
 * Puts the temporary bounces of this job (abv.bg "Host not reachable" and the
 * like) back in the same job's queue; they go out paced per domain.
 */
export async function retryTemporaryBounces(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");
  if (!jobId) {
    redirect("/admin?error=missing-job");
  }

  let queued = 0;
  let errorMessage: string | null = null;

  try {
    const { retryTemporaryFailures } = await import("@/lib/jobs/retry");
    const result = await retryTemporaryFailures(jobId);
    queued = result.queued;
    if (queued === 0) {
      errorMessage = "No temporary bounces to retry";
    }
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : "Retry failed";
  }

  revalidatePath(`/admin/jobs/${jobId}`);
  adminRedirectFromForm(
    formData,
    errorMessage ? { error: errorMessage } : { retried: String(queued) },
  );
}

export async function resendFailedFromJob(formData: FormData): Promise<void> {
  await requireAdmin();

  const jobId = String(formData.get("jobId") ?? "");
  if (!jobId) {
    redirect("/admin?error=missing-job");
  }

  try {
    const { getJobById } = await import("@/lib/jobs/query");
    const { getDeliveriesForEmailJob } = await import("@/lib/jobs/campaign");
    const job = await getJobById(jobId);
    if (!job) {
      redirect("/admin?error=job-not-found");
    }

    const deliveries = await getDeliveriesForEmailJob(job);
    const failed = [
      ...new Set(
        deliveries
          .filter(
            (row) =>
              (row.status === "failed" || row.status === "bounced") &&
              !row.complained_at,
          )
          .map((row) => row.recipient),
      ),
    ];

    if (failed.length === 0) {
      redirect(
        `/admin/jobs/${jobId}?error=${encodeURIComponent("No failed deliveries to resend")}`,
      );
    }

    const result = await resendJobAsNew(jobId, failed, { sendNow: true });
    revalidatePath("/admin");
    redirectResendResult(jobId, result);
  } catch (error) {
    unstable_rethrow(error);
    const message = error instanceof Error ? error.message : "Resend failed";
    redirect(`/admin/jobs/${jobId}?error=${encodeURIComponent(message)}`);
  }
}

/** Html and full recipient list of one job, loaded only when the admin opens the preview. */
export async function loadEmailPreview(
  jobId: string,
  htmlJobId?: string,
): Promise<{ html: string; recipients: string[] } | null> {
  await requireAdmin();

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("email_jobs")
    .select("html, recipients")
    .eq("id", jobId)
    .maybeSingle();
  if (error || !data) return null;

  let html = (data as { html: string }).html;
  if (htmlJobId && htmlJobId !== jobId) {
    const parent = await supabase
      .from("email_jobs")
      .select("html")
      .eq("id", htmlJobId)
      .maybeSingle();
    if (parent.data) html = (parent.data as { html: string }).html;
  }

  const recipients = (data as { recipients: unknown }).recipients;
  return { html, recipients: Array.isArray(recipients) ? (recipients as string[]) : [] };
}
