import { getSupabaseAdmin } from "@/lib/db/supabase";

export const INVALID_EMAIL_ERROR = "Invalid email address (not sent)";

export type JobDeliveryStats = {
  sent: number;
  invalid: number;
  failed: number;
  bounced: number;
  delivered: number;
  opened: number;
  clicked: number;
  complained: number;
  notOpened: number;
  pending: number;
  canceled: number;
  total: number;
};

export function emptyStats(): JobDeliveryStats {
  return {
    sent: 0,
    invalid: 0,
    failed: 0,
    bounced: 0,
    delivered: 0,
    opened: 0,
    clicked: 0,
    complained: 0,
    notOpened: 0,
    pending: 0,
    canceled: 0,
    total: 0,
  };
}

export function isInvalidDeliveryError(error: string | null | undefined): boolean {
  return Boolean(error?.includes(INVALID_EMAIL_ERROR));
}

export function isEngagementEligible(
  row: {
    sent_at: string | null;
    status: string;
    error: string | null;
  },
): boolean {
  // A pending row can carry sent_at from a send that bounced and is queued
  // again; until it goes out again it is "waiting", not "not opened".
  return Boolean(
    row.sent_at &&
      row.status !== "failed" &&
      row.status !== "bounced" &&
      row.status !== "complained" &&
      row.status !== "pending" &&
      row.status !== "canceled" &&
      !isInvalidDeliveryError(row.error),
  );
}

export type DeliveryStatsRow = {
  status: string;
  error: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  opened_at: string | null;
  clicked_at: string | null;
  complained_at: string | null;
};

/**
 * Adds one email_deliveries row to a running tally. Invalid wins over bounced,
 * bounced over failed; pending and canceled rows were never handed to the
 * provider, so they do not count as sent.
 */
export function addDeliveryRow(
  current: JobDeliveryStats,
  row: DeliveryStatsRow,
): JobDeliveryStats {
  current.total += 1;

  if (isInvalidDeliveryError(row.error)) {
    current.invalid += 1;
  } else if (row.status === "bounced") {
    current.bounced += 1;
  } else if (row.status === "failed") {
    current.failed += 1;
  } else if (row.status === "pending") {
    current.pending += 1;
  } else if (row.status === "canceled") {
    current.canceled += 1;
  } else {
    current.sent += 1;
  }

  if (row.complained_at) {
    current.complained += 1;
  }
  if (row.clicked_at) {
    current.clicked += 1;
  }
  if (row.opened_at) {
    current.opened += 1;
  }
  if (row.delivered_at) {
    current.delivered += 1;
  }

  if (isEngagementEligible(row) && !row.opened_at) {
    current.notOpened += 1;
  }

  return current;
}

export function statsFromDeliveryRows(
  rows: DeliveryStatsRow[],
): JobDeliveryStats {
  const out = emptyStats();
  for (const row of rows) {
    addDeliveryRow(out, row);
  }
  return out;
}

/** Row of public.delivery_stats_by_jobs (migration 027). */
type DeliveryStatsRpcRow = {
  job_id: string;
  total: number;
  sent: number;
  invalid: number;
  failed: number;
  bounced: number;
  pending: number;
  canceled: number;
  delivered: number;
  opened: number;
  clicked: number;
  complained: number;
  not_opened: number;
};

export function statsFromRpcRow(row: DeliveryStatsRpcRow): JobDeliveryStats {
  return {
    sent: Number(row.sent) || 0,
    invalid: Number(row.invalid) || 0,
    failed: Number(row.failed) || 0,
    bounced: Number(row.bounced) || 0,
    delivered: Number(row.delivered) || 0,
    opened: Number(row.opened) || 0,
    clicked: Number(row.clicked) || 0,
    complained: Number(row.complained) || 0,
    notOpened: Number(row.not_opened) || 0,
    pending: Number(row.pending) || 0,
    canceled: Number(row.canceled) || 0,
    total: Number(row.total) || 0,
  };
}

/** The function is not installed (migration 027 not run), not "it failed". */
function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return (
    error.code === "PGRST202" ||
    error.code === "42883" ||
    (error.message ?? "").includes("Could not find the function")
  );
}

/**
 * Counts in Postgres: one small request instead of downloading every delivery
 * row. Returns null only when the function is missing, so the caller counts
 * the rows itself; any other failure (a timeout) throws instead of paging
 * every row.
 */
async function countDeliveriesInDatabase(
  jobIds: string[],
): Promise<Map<string, JobDeliveryStats> | null> {
  const supabase = getSupabaseAdmin();
  const ID_CHUNK = 200;
  const chunks: string[][] = [];
  for (let i = 0; i < jobIds.length; i += ID_CHUNK) {
    chunks.push(jobIds.slice(i, i + ID_CHUNK));
  }

  const results = await Promise.all(
    chunks.map((slice) =>
      supabase.rpc("delivery_stats_by_jobs", { p_job_ids: slice }),
    ),
  );
  const stats = new Map<string, JobDeliveryStats>();
  for (const { data, error } of results) {
    if (error) {
      if (isMissingFunction(error)) {
        console.error("delivery_stats_by_jobs:", error.message);
        return null;
      }
      throw new Error(error.message);
    }
    for (const row of (data ?? []) as DeliveryStatsRpcRow[]) {
      stats.set(String(row.job_id), statsFromRpcRow(row));
    }
  }
  return stats;
}

export async function getDeliveryStatsByJobIds(
  jobIds: string[],
): Promise<Map<string, JobDeliveryStats>> {
  const stats = new Map<string, JobDeliveryStats>();

  if (jobIds.length === 0) {
    return stats;
  }

  const supabase = getSupabaseAdmin();
  const uniqueIds = [...new Set(jobIds.filter(Boolean))];

  const counted = await countDeliveriesInDatabase(uniqueIds);
  if (counted) return counted;

  const PAGE = 1000;
  const ID_CHUNK = 80;
  const rows: Array<Record<string, unknown>> = [];

  for (let i = 0; i < uniqueIds.length; i += ID_CHUNK) {
    const slice = uniqueIds.slice(i, i + ID_CHUNK);
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from("email_deliveries")
        .select(
          "id, job_id, opened_at, clicked_at, complained_at, delivered_at, sent_at, status, error",
        )
        .in("job_id", slice)
        .order("id", { ascending: true })
        .range(from, from + PAGE - 1);

      if (error) {
        throw new Error(error.message);
      }

      rows.push(...(data ?? []));
      if ((data ?? []).length < PAGE) {
        break;
      }
    }
  }

  for (const row of rows) {
    const jobId = row.job_id as string;
    const current = stats.get(jobId) ?? emptyStats();
    addDeliveryRow(current, {
      status: String(row.status ?? ""),
      error: (row.error as string | null) ?? null,
      sent_at: (row.sent_at as string | null) ?? null,
      delivered_at: (row.delivered_at as string | null) ?? null,
      opened_at: (row.opened_at as string | null) ?? null,
      clicked_at: (row.clicked_at as string | null) ?? null,
      complained_at: (row.complained_at as string | null) ?? null,
    });
    stats.set(jobId, current);
  }

  return stats;
}

export function mergeJobDeliveryStats(
  parts: Array<JobDeliveryStats | undefined>,
): JobDeliveryStats {
  const out = emptyStats();
  for (const part of parts) {
    if (!part) continue;
    out.sent += part.sent;
    out.invalid += part.invalid;
    out.failed += part.failed;
    out.bounced += part.bounced;
    out.delivered += part.delivered;
    out.opened += part.opened;
    out.clicked += part.clicked;
    out.complained += part.complained;
    out.notOpened += part.notOpened;
    out.pending += part.pending;
    out.canceled += part.canceled;
    out.total += part.total;
  }
  return out;
}

/**
 * A job's status for API callers: a paced job that is pending again between
 * steps (or for a retry) with mail already out is "processing", not
 * "pending" — callers read "pending" as "nobody got it yet".
 */
export function apiJobStatus(job: { status: string; sent_count: number }): string {
  return job.status === "pending" && job.sent_count > 0 ? "processing" : job.status;
}

export function resolveDisplayStatus(
  job: {
    status: string;
    sent_count: number;
    failed_count: number;
    error?: string | null;
  },
  stats?: JobDeliveryStats,
): string {
  if (job.status === "pending" || job.status === "processing") {
    return apiJobStatus(job);
  }

  if (job.status === "canceled") {
    return "canceled";
  }

  const sent = stats?.sent ?? job.sent_count;
  const invalid =
    stats?.invalid ??
    (job.error?.includes("Invalid addresses") ? job.failed_count : 0);
  const failed = stats?.failed ?? Math.max(0, job.failed_count - invalid);
  const bounced = stats?.bounced ?? 0;
  const complained = stats?.complained ?? 0;

  if (sent === 0) {
    return "failed";
  }

  if (invalid > 0 || failed > 0 || bounced > 0 || complained > 0) {
    return "partial";
  }

  return "sent";
}

export function getJobDisplayCounts(
  job: {
    recipients: string[];
    sent_count: number;
    failed_count: number;
    error?: string | null;
  },
  stats?: JobDeliveryStats,
): {
  requested: number;
  sent: number;
  invalid: number;
  failed: number;
  bounced: number;
  opened: number;
  clicked: number;
  complained: number;
} {
  if (stats && stats.total > 0) {
    return {
      // Addresses removed from a pending job are no longer asked for.
      requested: Math.max(0, stats.total - stats.canceled),
      sent: stats.sent,
      invalid: stats.invalid,
      failed: stats.failed,
      bounced: stats.bounced,
      opened: stats.opened,
      clicked: stats.clicked,
      complained: stats.complained,
    };
  }

  const hasInvalidNote = job.error?.includes("Invalid addresses");
  const requested = job.recipients.length;

  if (hasInvalidNote && job.sent_count === 0) {
    return {
      requested: Math.max(requested, job.failed_count),
      sent: 0,
      invalid: job.failed_count,
      failed: 0,
      bounced: 0,
      opened: 0,
      clicked: 0,
      complained: 0,
    };
  }

  return {
    requested,
    sent: job.sent_count,
    invalid: 0,
    failed: job.failed_count,
    bounced: 0,
    opened: 0,
    clicked: 0,
    complained: 0,
  };
}
