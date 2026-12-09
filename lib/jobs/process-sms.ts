import { getSupabaseAdmin, asSmsJob, SmsJob, Tenant } from "@/lib/db/supabase";
import { sendSmsBatch } from "@/lib/sms/send";
import type { SmsDeliverySendResult } from "@/lib/sms/deliveries/store";
import {
  recordInvalidSmsRecipients,
  recordSmsDeliveryResults,
} from "@/lib/sms/deliveries/store";
import { normalizePhoneNumbers } from "@/lib/validation/sms-job";
import { cacheTenant, getCachedTenantById } from "@/lib/tenants/cache";

/** Closer than this, the SMS goes now — no `sendAt` to Notifier. */
const NOTIFIER_SCHEDULE_MIN_LEAD_MS = 60_000;

const RECORD_ATTEMPTS = 3;
const RECORD_BACKOFF_MS = 200;
/** A job in "processing" this long without an update was killed mid-send. */
const STALE_PROCESSING_MS = 10 * 60_000;
const STALE_JOBS_LIMIT = 20;

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt < RECORD_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt < RECORD_ATTEMPTS - 1) {
        await new Promise((resolve) =>
          setTimeout(resolve, RECORD_BACKOFF_MS * 2 ** attempt),
        );
      }
    }
  }

  throw lastError;
}

export type ProcessSmsJobResult = {
  jobId: string;
  status: SmsJob["status"] | "partial";
  sent: number;
  failed: number;
  errors?: string[];
};

export type CreateSmsJobInput = {
  tenantId: string;
  body: string;
  recipients: string[];
  sender?: string | null;
  shortenLinks?: boolean;
  campaign?: string | null;
  sendAt: Date;
  idempotencyKey?: string | null;
};

export type CreateSmsJobResult = {
  job: SmsJob;
  invalid: string[];
};

/** `sms_jobs.shorten_links` arrived in migration 012. */
function isMissingShortenColumn(
  error: { code?: string; message?: string } | null,
): boolean {
  if (!error) {
    return false;
  }

  return (
    error.code === "42703" ||
    error.code === "PGRST204" ||
    Boolean(error.message?.includes("shorten_links"))
  );
}

function formatInvalidError(invalid: string[]): string {
  const preview = invalid.slice(0, 5).join(", ");
  const suffix =
    invalid.length > 5 ? ` (+${invalid.length - 5} more)` : "";

  return `Invalid phone numbers (not sent): ${preview}${suffix}`;
}

async function attachInvalidRecipients(
  job: SmsJob,
  invalid: string[],
): Promise<SmsJob> {
  if (invalid.length === 0) {
    return job;
  }

  await recordInvalidSmsRecipients(job.id, job.tenant_id, invalid);

  const supabase = getSupabaseAdmin();
  const error = formatInvalidError(invalid);

  const { data, error: updateError } = await supabase
    .from("sms_jobs")
    .update({
      failed_count: invalid.length,
      error,
      updated_at: new Date().toISOString(),
    })
    .eq("id", job.id)
    .select("*")
    .single();

  if (updateError) {
    throw new Error(updateError.message);
  }

  return asSmsJob(data);
}

export async function findExistingSmsJobByIdempotencyKey(
  tenantId: string,
  idempotencyKey: string,
): Promise<SmsJob | null> {
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("sms_jobs")
    .select("*")
    .eq("tenant_id", tenantId)
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return data ? asSmsJob(data) : null;
}

export async function createSmsJob(
  input: CreateSmsJobInput,
): Promise<CreateSmsJobResult> {
  const { valid, invalid } = normalizePhoneNumbers(input.recipients);
  const supabase = getSupabaseAdmin();

  if (valid.length === 0) {
    const error = formatInvalidError(invalid);

    const { data, error: insertError } = await supabase
      .from("sms_jobs")
      .insert({
        tenant_id: input.tenantId,
        idempotency_key: input.idempotencyKey ?? null,
        status: "failed",
        send_at: input.sendAt.toISOString(),
        body: input.body,
        recipients: invalid,
        sender: input.sender ?? null,
        sent_count: 0,
        failed_count: invalid.length,
        error,
        updated_at: new Date().toISOString(),
      })
      .select("*")
      .single();

    if (insertError) {
      if (insertError.code === "23505" && input.idempotencyKey) {
        const existing = await findExistingSmsJobByIdempotencyKey(
          input.tenantId,
          input.idempotencyKey,
        );

        if (existing) {
          return { job: existing, invalid };
        }
      }

      throw new Error(insertError.message);
    }

    const job = asSmsJob(data);

    try {
      await recordInvalidSmsRecipients(job.id, job.tenant_id, invalid);
    } catch {
      // sms_deliveries table may be missing
    }

    return { job, invalid };
  }

  const pendingRow = {
    tenant_id: input.tenantId,
    idempotency_key: input.idempotencyKey ?? null,
    status: "pending",
    send_at: input.sendAt.toISOString(),
    body: input.body,
    recipients: valid,
    sender: input.sender ?? null,
    shorten_links: input.shortenLinks !== false,
  };

  let { data, error } = await supabase
    .from("sms_jobs")
    .insert(pendingRow)
    .select("*")
    .single();

  if (isMissingShortenColumn(error)) {
    // Migration 012 not applied yet: send as before (links get shortened).
    const legacyRow: Record<string, unknown> = { ...pendingRow };
    delete legacyRow.shorten_links;
    ({ data, error } = await supabase
      .from("sms_jobs")
      .insert(legacyRow)
      .select("*")
      .single());
  }

  if (error) {
    if (error.code === "23505" && input.idempotencyKey) {
      const existing = await findExistingSmsJobByIdempotencyKey(
        input.tenantId,
        input.idempotencyKey,
      );

      if (existing) {
        if (existing.status !== "pending") {
          return { job: existing, invalid: [] };
        }

        const updateRow: Record<string, unknown> = {
          body: input.body,
          recipients: valid,
          sender: input.sender ?? null,
          send_at: input.sendAt.toISOString(),
          shorten_links: input.shortenLinks !== false,
          updated_at: new Date().toISOString(),
        };
        const updateExisting = (row: Record<string, unknown>) =>
          supabase
            .from("sms_jobs")
            .update(row)
            .eq("id", existing.id)
            .eq("status", "pending")
            .select("*")
            .maybeSingle();

        let { data: updated, error: updateError } =
          await updateExisting(updateRow);

        if (isMissingShortenColumn(updateError)) {
          delete updateRow.shorten_links;
          ({ data: updated, error: updateError } =
            await updateExisting(updateRow));
        }

        if (updateError) {
          throw new Error(updateError.message);
        }

        const job = updated ? asSmsJob(updated) : existing;
        return { job: await attachInvalidRecipients(job, invalid), invalid };
      }
    }

    throw new Error(error.message);
  }

  const job = await attachInvalidRecipients(asSmsJob(data), invalid);
  return { job, invalid };
}

async function getTenantById(tenantId: string): Promise<Tenant | null> {
  const cached = getCachedTenantById(tenantId);
  if (cached) {
    return cached;
  }

  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("tenants")
    .select("*")
    .eq("id", tenantId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  if (!data) {
    return null;
  }

  const tenant = data as Tenant;
  cacheTenant(tenant);
  return tenant;
}

/** ISO time for Notifier's `sendAt`, or null when the SMS should go now. */
export function notifierSendAt(
  sendAt: string | null | undefined,
  now = Date.now(),
): string | null {
  if (!sendAt) {
    return null;
  }

  const time = new Date(sendAt).getTime();
  if (Number.isNaN(time) || time <= now + NOTIFIER_SCHEDULE_MIN_LEAD_MS) {
    return null;
  }

  return new Date(time).toISOString();
}

export async function claimSmsJob(jobId: string): Promise<SmsJob | null> {
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("sms_jobs")
    .update({
      status: "processing",
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return data ? asSmsJob(data) : null;
}

export async function processClaimedSmsJob(
  job: SmsJob,
): Promise<ProcessSmsJobResult> {
  const supabase = getSupabaseAdmin();
  const tenant = await getTenantById(job.tenant_id);

  if (!tenant) {
    const errorMessage = "Tenant not found";

    await supabase
      .from("sms_jobs")
      .update({
        status: "failed",
        error: errorMessage,
        updated_at: new Date().toISOString(),
      })
      .eq("id", job.id);

    return {
      jobId: job.id,
      status: "failed",
      sent: 0,
      failed: job.recipients.length,
      errors: [errorMessage],
    };
  }

  const sender = resolveSmsSender(job.sender, tenant);
  const notifierApiKey = resolveNotifierApiKey(tenant);

  if (!notifierApiKey) {
    const errorMessage =
      "Notifier API key is not configured for this tenant. Set TENANT_*_NOTIFIER_KEY and run seed.";

    await supabase
      .from("sms_jobs")
      .update({
        status: "failed",
        error: errorMessage,
        updated_at: new Date().toISOString(),
      })
      .eq("id", job.id);

    return {
      jobId: job.id,
      status: "failed",
      sent: 0,
      failed: job.recipients.length,
      errors: [errorMessage],
    };
  }

  // What the provider accepted so far, counted per chunk as it is recorded.
  const progress = { sent: 0, failed: 0 };
  // Results that could not be written to sms_deliveries.
  let unrecorded: SmsDeliverySendResult[] = [];

  const record = async (deliveries: SmsDeliverySendResult[]) => {
    for (const delivery of deliveries) {
      if (delivery.error) {
        progress.failed += 1;
      } else {
        progress.sent += 1;
      }
    }

    try {
      await withRetry(() =>
        recordSmsDeliveryResults(job.id, job.tenant_id, deliveries),
      );
    } catch (error) {
      console.error(`SMS job ${job.id}: recording deliveries failed`, error);
      unrecorded.push(...deliveries);
    }
  };

  let result: Awaited<ReturnType<typeof sendSmsBatch>>;

  try {
    result = await sendSmsBatch({
      apiKey: notifierApiKey,
      body: job.body,
      recipients: job.recipients,
      sender,
      // The caller may have shortened its links already (and counted the text
      // with them). Shortening again would replace a counted link with another.
      shortenLinks: job.shorten_links !== false,
      campaign: job.id,
      jobId: job.id,
      // A future send time is Notifier's to keep: it holds and sends the SMS.
      sendAt: notifierSendAt(job.send_at),
      onDeliveries: record,
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown SMS send error";

    // Chunks the provider already accepted stay sent: never count them failed.
    const accepted = progress.sent > 0;
    const failedCount = accepted
      ? job.failed_count + progress.failed
      : job.failed_count + job.recipients.length;

    await finishJob(job.id, {
      status: accepted ? "sent" : "failed",
      ...(accepted
        ? { sent_count: progress.sent, sent_at: new Date().toISOString() }
        : {}),
      failed_count: failedCount,
      error: message,
    });

    return {
      jobId: job.id,
      status: accepted ? "partial" : "failed",
      sent: accepted ? progress.sent : 0,
      failed: failedCount,
      errors: [message],
    };
  }

  // One more go at what the per-chunk writes missed.
  let notFullyRecorded = false;
  if (unrecorded.length > 0) {
    try {
      await withRetry(() =>
        recordSmsDeliveryResults(job.id, job.tenant_id, unrecorded),
      );
      unrecorded = [];
    } catch (error) {
      console.error(`SMS job ${job.id}: recording deliveries failed`, error);
      notFullyRecorded = true;
    }
  }

  const priorInvalid =
    job.failed_count > 0 && job.error?.includes("Invalid phone")
      ? job.failed_count
      : 0;
  const sendFailed = result.failed;
  const totalFailed = priorInvalid + sendFailed;
  const dbStatus = result.sent === 0 ? "failed" : "sent";
  const status =
    result.sent === 0 ? "failed" : totalFailed > 0 ? "partial" : "sent";
  const sendErrors =
    result.errors.length > 0 ? result.errors.join("; ") : null;
  const invalidNote =
    priorInvalid > 0 && job.error?.includes("Invalid phone")
      ? job.error
      : null;
  const recordNote = notFullyRecorded
    ? `Results were not fully recorded in sms_deliveries (provider accepted ${result.sent}, failed ${result.failed}); do not re-send`
    : null;
  const errorMessage =
    [invalidNote, sendErrors, recordNote].filter(Boolean).join(" | ") || null;

  await finishJob(job.id, {
    status: dbStatus,
    sent_count: result.sent,
    failed_count: totalFailed,
    error: errorMessage,
    sent_at: new Date().toISOString(),
  });

  return {
    jobId: job.id,
    status,
    sent: result.sent,
    failed: totalFailed,
    ...(errorMessage ? { errors: [errorMessage] } : {}),
  };
}

/** The last write of a job. Retried; if it still fails the caller sees it. */
async function finishJob(
  jobId: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const supabase = getSupabaseAdmin();

  await withRetry(async () => {
    const { error } = await supabase
      .from("sms_jobs")
      .update({ ...fields, updated_at: new Date().toISOString() })
      .eq("id", jobId);

    if (error) {
      throw new Error(`Failed to finish SMS job ${jobId}: ${error.message}`);
    }
  });
}

/**
 * Jobs killed mid-send stay "processing". Mark them failed with the counts of
 * the deliveries that were recorded. Never re-sends: a recipient without a
 * recorded delivery may or may not have been sent, and an SMS costs money.
 */
export async function failStaleSmsJobs(
  options: { limit?: number; staleMs?: number; jobId?: string; now?: number } = {},
): Promise<{ failed: number; jobIds: string[] }> {
  const supabase = getSupabaseAdmin();
  const cutoff = new Date(
    (options.now ?? Date.now()) - (options.staleMs ?? STALE_PROCESSING_MS),
  ).toISOString();

  let query = supabase
    .from("sms_jobs")
    .select("id")
    .eq("status", "processing")
    .lt("updated_at", cutoff);

  if (options.jobId) {
    query = query.eq("id", options.jobId);
  }

  const { data, error } = await query
    .order("updated_at", { ascending: true })
    .limit(Math.min(options.limit ?? STALE_JOBS_LIMIT, STALE_JOBS_LIMIT));

  if (error) {
    throw new Error(error.message);
  }

  const jobIds: string[] = [];

  for (const row of data ?? []) {
    const id = (row as { id: string }).id;

    const countDeliveries = async (failed: boolean) => {
      let count = supabase
        .from("sms_deliveries")
        .select("id", { count: "exact", head: true })
        .eq("job_id", id);
      count = failed
        ? count.eq("status", "failed")
        : count.not("status", "in", "(failed,bounced,pending)");
      const { count: n, error: countError } = await count;
      if (countError) {
        throw new Error(countError.message);
      }
      return n ?? 0;
    };

    const sent = await countDeliveries(false);
    const failed = await countDeliveries(true);

    const { data: updated, error: updateError } = await supabase
      .from("sms_jobs")
      .update({
        status: "failed",
        sent_count: sent,
        failed_count: failed,
        error:
          "The send was interrupted (the worker stopped mid-batch). Only recipients with recorded deliveries were sent; the rest were not re-sent.",
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .eq("status", "processing")
      .lt("updated_at", cutoff)
      .select("id")
      .maybeSingle();

    if (updateError) {
      throw new Error(updateError.message);
    }

    if (updated) {
      jobIds.push(id);
    }
  }

  return { failed: jobIds.length, jobIds };
}

export async function processSmsJobById(
  jobId: string,
): Promise<ProcessSmsJobResult | null> {
  const claimed = await claimSmsJob(jobId);

  if (!claimed) {
    // A job that was killed mid-send is never retried, only closed.
    try {
      await failStaleSmsJobs({ jobId });
    } catch (error) {
      console.error(`SMS job ${jobId}: stale check failed`, error);
    }

    return null;
  }

  return processClaimedSmsJob(claimed);
}

/** Safety-net step of the email drain: closes stale SMS jobs, never throws. */
export async function closeStaleSmsForDrain(
  close: typeof failStaleSmsJobs = failStaleSmsJobs,
): Promise<number> {
  try {
    return (await close()).failed;
  } catch (error) {
    console.error("drain: stale SMS cleanup failed", error);
    return 0;
  }
}

export async function findPendingSmsJobs(limit = 20): Promise<SmsJob[]> {
  const supabase = getSupabaseAdmin();
  const now = new Date().toISOString();

  const { data, error } = await supabase
    .from("sms_jobs")
    .select("*")
    .eq("status", "pending")
    .lte("send_at", now)
    .order("send_at", { ascending: true })
    .limit(limit);

  if (error) {
    throw new Error(error.message);
  }

  return (data ?? []).map(asSmsJob);
}

export async function processPendingSmsJobs(
  limit = 20,
): Promise<{ processed: number; results: ProcessSmsJobResult[] }> {
  const pendingJobs = await findPendingSmsJobs(limit);
  const results: ProcessSmsJobResult[] = [];

  for (const job of pendingJobs) {
    const result = await processSmsJobById(job.id);

    if (result) {
      results.push(result);
    }
  }

  return {
    processed: results.length,
    results,
  };
}

export async function cancelPendingSmsJob(
  tenantId: string,
  jobId: string,
): Promise<SmsJob | null> {
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("sms_jobs")
    .update({
      status: "canceled",
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId)
    .eq("tenant_id", tenantId)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return data ? asSmsJob(data) : null;
}

/** Admin: cancel any tenant's pending SMS job by id. */
export async function cancelPendingSmsJobById(
  jobId: string,
): Promise<SmsJob | null> {
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("sms_jobs")
    .update({
      status: "canceled",
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return data ? asSmsJob(data) : null;
}

export function toSmsJobResponse(job: SmsJob, invalid: string[] = []) {
  const sent = job.sent_count;
  const failed = job.failed_count;
  let status: string = job.status;

  if (job.status === "sent" && (invalid.length > 0 || failed > 0)) {
    status = sent === 0 ? "failed" : "partial";
  }

  return {
    jobId: job.id,
    status,
    sent,
    failed,
    invalid: invalid.length,
    ...(invalid.length > 0 ? { invalidPhones: invalid } : {}),
    ...(job.error ? { errors: [job.error] } : {}),
  };
}

export function resolveNotifierApiKey(tenant: Tenant): string | null {
  const raw = tenant.notifier_api_key?.trim();

  if (!raw) {
    return null;
  }

  return raw.replace(/^Bearer\s+/i, "");
}

export function resolveSmsSender(
  sender: string | undefined | null,
  tenant: Tenant,
): string | null {
  return (
    sender ??
    tenant.default_sms_sender ??
    process.env.NOTIFIER_DEFAULT_SENDER ??
    null
  );
}
