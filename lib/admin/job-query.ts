import { getSupabaseAdmin } from "@/lib/db/supabase";
import { isAdminJobLookupTerm } from "@/lib/admin/lookup";

const EMAIL_JOB_LIST_COLUMNS =
  "id, tenant_id, status, subject, from_email, sent_count, failed_count, error, send_at, created_at, sent_at, updated_at, idempotency_key, kind, parent_id";

/**
 * List views: no html, no full recipients. `recipient_count` is the computed
 * field from migration 031; r0/r1 are the first two addresses (JSON path).
 */
export const EMAIL_JOB_LIST_SELECT = `${EMAIL_JOB_LIST_COLUMNS}, recipient_count, r0:recipients->0, r1:recipients->1`;

/** Same list before migration 031 runs: the whole recipients column, still no html. */
export const EMAIL_JOB_LIST_SELECT_LEGACY = `${EMAIL_JOB_LIST_COLUMNS}, recipients`;

/** Runs a list query with the light select; retries once with the old columns if recipient_count is missing. */
export async function withRecipientCount<T extends { error: { message: string } | null }>(
  run: (select: string) => PromiseLike<T>,
): Promise<T> {
  const result = await run(EMAIL_JOB_LIST_SELECT);
  if (result.error && /recipient_count/i.test(result.error.message)) {
    return run(EMAIL_JOB_LIST_SELECT_LEGACY);
  }
  return result;
}

/**
 * Turns either list shape (new: recipient_count + r0/r1, old: recipients) into
 * `recipient_count` + `recipient_preview` (first two addresses) and drops the rest.
 */
export function normalizeEmailListRow<T>(raw: unknown): T {
  const { r0, r1, recipients, recipient_count, ...rest } = raw as Record<string, unknown>;
  const list = Array.isArray(recipients) ? (recipients as string[]) : null;
  const preview = list
    ? list.slice(0, 2)
    : [r0, r1].filter((value): value is string => typeof value === "string");
  return {
    ...rest,
    recipient_count:
      typeof recipient_count === "number" ? recipient_count : (list?.length ?? 0),
    recipient_preview: preview,
  } as T;
}

export const SMS_JOB_SELECT =
  "id, tenant_id, status, body, sender, recipients, sent_count, failed_count, error, send_at, updated_at, created_at, sent_at";

export const JOB_STATUSES = [
  "pending",
  "processing",
  "sent",
  "partial",
  "failed",
  "canceled",
] as const;

export type JobPeriod = "24h" | "7d" | "30d" | "all";
export type JobSort = "created_at" | "send_at" | "updated_at";
export type JobSortDir = "asc" | "desc";

export type JobListFilters = {
  status: string;
  tenant: string;
  period: JobPeriod;
  q: string;
  page: number;
  sort: JobSort;
  sortDir: JobSortDir;
};

export const JOBS_PAGE_SIZE = 50;

export function parseJobListFilters(
  params: Record<string, string | undefined>,
): JobListFilters {
  const period = params.period;
  const sort = params.sort;

  return {
    status: params.status?.trim() || "all",
    tenant: params.tenant?.trim() || "all",
    period:
      period === "24h" || period === "7d" || period === "30d" || period === "all"
        ? period
        : (params.q?.trim() ? "all" : "7d"),
    q: params.q?.trim() ?? "",
    page: Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1),
    sort:
      sort === "created_at" || sort === "send_at" || sort === "updated_at"
        ? sort
        : "created_at",
    sortDir: params.sortDir === "asc" ? "asc" : "desc",
  };
}

export function periodToSince(period: JobPeriod): string | null {
  if (period === "all") {
    return null;
  }

  const hours =
    period === "24h" ? 24 : period === "7d" ? 24 * 7 : period === "30d" ? 24 * 30 : 0;

  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

function escapeIlike(value: string): string {
  return value.replace(/[%_\\]/g, "\\$&");
}

function quoteOrValue(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function ilikeClause(column: string, term: string): string {
  return `${column}.ilike.${quoteOrValue(`%${escapeIlike(term)}%`)}`;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_ID_RE = /^[0-9a-f]{8}$/i;

export function isJobIdSearch(term: string): boolean {
  return UUID_RE.test(term) || SHORT_ID_RE.test(term);
}

export function buildEmailSearchOr(term: string): string {
  const trimmed = term.trim();
  const clauses = [
    ilikeClause("subject", trimmed),
    ilikeClause("error", trimmed),
    ilikeClause("from_email", trimmed),
    ilikeClause("idempotency_key", trimmed),
    // Part of an address ("ivan", "abv.bg"): a one-person job - an automation
    // step, a transactional email - is found by its only recipient. The exact
    // match below still covers a full address anywhere in a longer list.
    ilikeClause("recipients->>0", trimmed),
  ];

  if (UUID_RE.test(trimmed)) {
    clauses.push(`id.eq.${trimmed}`, `parent_id.eq.${trimmed}`);
  } else if (SHORT_ID_RE.test(trimmed)) {
    clauses.push(`id.ilike.${quoteOrValue(`${trimmed.toLowerCase()}%`)}`);
  }

  if (trimmed.includes("@")) {
    const email = trimmed.toLowerCase();
    clauses.push(`recipients.cs.${JSON.stringify([email])}`);
  }

  return clauses.join(",");
}

export function buildSmsSearchOr(term: string): string {
  const trimmed = term.trim();
  const clauses = [
    ilikeClause("body", trimmed),
    ilikeClause("error", trimmed),
    ilikeClause("sender", trimmed),
  ];

  if (UUID_RE.test(trimmed)) {
    clauses.push(`id.eq.${trimmed}`);
  } else if (SHORT_ID_RE.test(trimmed)) {
    clauses.push(`id.ilike.${quoteOrValue(`${trimmed.toLowerCase()}%`)}`);
  }

  if (trimmed.includes("@")) {
    clauses.push(`recipients.cs.${JSON.stringify([trimmed.toLowerCase()])}`);
  }

  const digits = trimmed.replace(/\D/g, "");
  if (digits.length >= 6) {
    clauses.push(`recipients.cs.${JSON.stringify([trimmed])}`);
    if (digits !== trimmed) {
      clauses.push(`recipients.cs.${JSON.stringify([digits])}`);
    }
  }

  return clauses.join(",");
}

type FilterableQuery<T> = {
  eq: (column: string, value: string) => T;
  gte: (column: string, value: string) => T;
  or: (filters: string) => T;
  is: (column: string, value: null) => T;
};

function applyBaseFilters<T>(
  query: FilterableQuery<T>,
  filters: JobListFilters,
  tenantId: string | null,
): FilterableQuery<T> {
  let q = query;

  if (filters.status !== "all") {
    q = q.eq("status", filters.status) as FilterableQuery<T>;
  }

  if (tenantId) {
    q = q.eq("tenant_id", tenantId) as FilterableQuery<T>;
  }

  const since = periodToSince(filters.period);
  if (since) {
    q = q.gte("created_at", since) as FilterableQuery<T>;
  }

  return q;
}

function applyEmailSearch<T>(query: FilterableQuery<T>, q: string): T {
  const term = q.trim();
  if (!term) {
    return query as unknown as T;
  }

  return query.or(buildEmailSearchOr(term)) as unknown as T;
}

function applySmsSearch<T>(query: FilterableQuery<T>, q: string): T {
  const term = q.trim();
  if (!term) {
    return query as unknown as T;
  }

  return query.or(buildSmsSearchOr(term)) as unknown as T;
}

function applyTopLevelEmailFilter<T>(
  query: FilterableQuery<T>,
  filters: JobListFilters,
): FilterableQuery<T> {
  const term = filters.q.trim();
  if (isJobIdSearch(term) || isAdminJobLookupTerm(term)) {
    return query;
  }
  return query.is("parent_id", null) as FilterableQuery<T>;
}

function applyEmailFilters<T>(
  query: FilterableQuery<T>,
  filters: JobListFilters,
  tenantId: string | null,
): T {
  const q = applyTopLevelEmailFilter(
    applyBaseFilters(query, filters, tenantId),
    filters,
  );
  return applyEmailSearch(q, filters.q);
}

function applySmsFilters<T>(
  query: FilterableQuery<T>,
  filters: JobListFilters,
  tenantId: string | null,
): T {
  const q = applyBaseFilters(query, filters, tenantId);
  return applySmsSearch(q, filters.q);
}

export type StatusCount = {
  status: string;
  count: number;
};

export type JobListResult<TRow> = {
  jobs: TRow[];
  total: number;
  statusCounts: StatusCount[];
  error: string | null;
};

/** Counts per known status, in JOB_STATUSES order. */
export function countStatuses(rows: { status: string }[]): StatusCount[] {
  const counts = new Map<string, number>(JOB_STATUSES.map((status) => [status, 0]));
  for (const row of rows) {
    if (counts.has(row.status)) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
  }
  return JOB_STATUSES.map((status) => ({ status, count: counts.get(status) ?? 0 }));
}

/** A search is bounded: at most this many matching rows are read to count statuses. */
export const SEARCH_STATUS_SCAN_MAX = 10000;
const STATUS_SCAN_PAGE = 1000;

type EmailListScan = {
  order: (
    column: string,
    options: { ascending: boolean },
  ) => {
    range: (
      from: number,
      to: number,
    ) => PromiseLike<{
      data: unknown[] | null;
      count: number | null;
      error: { message: string } | null;
    }>;
  };
};

type StatusScan = {
  order: (column: string) => {
    range: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>;
  };
};

/** One scan of the matching rows (status only) instead of one ILIKE count per status. */
async function fetchStatusCountsOneScan(
  table: "email_jobs" | "sms_jobs",
  baseFilters: JobListFilters,
  tenantId: string | null,
): Promise<StatusCount[]> {
  const supabase = getSupabaseAdmin();
  const applyFilters =
    table === "email_jobs" ? applyEmailFilters : applySmsFilters;
  const rows: { status: string }[] = [];

  for (let from = 0; from < SEARCH_STATUS_SCAN_MAX; from += STATUS_SCAN_PAGE) {
    const query = applyFilters(
      supabase.from(table).select("status") as unknown as FilterableQuery<StatusScan>,
      baseFilters,
      tenantId,
    );
    const { data, error } = await query
      .order("id")
      .range(from, from + STATUS_SCAN_PAGE - 1);
    if (error) break;
    const page = (data ?? []) as { status: string }[];
    rows.push(...page);
    if (page.length < STATUS_SCAN_PAGE) break;
  }

  return countStatuses(rows);
}

async function fetchStatusCounts(
  table: "email_jobs" | "sms_jobs",
  filters: JobListFilters,
  tenantId: string | null,
): Promise<StatusCount[]> {
  const supabase = getSupabaseAdmin();
  const baseFilters = { ...filters, status: "all" };
  if (baseFilters.q.trim()) {
    return fetchStatusCountsOneScan(table, baseFilters, tenantId);
  }
  const applyFilters =
    table === "email_jobs" ? applyEmailFilters : applySmsFilters;

  const counts = await Promise.all(
    JOB_STATUSES.map(async (status) => {
      let query = supabase
        .from(table)
        .select("*", { count: "exact", head: true })
        .eq("status", status);

      query = applyFilters(query, baseFilters, tenantId);

      const { count, error } = await query;

      return {
        status,
        count: error ? 0 : (count ?? 0),
      };
    }),
  );

  return counts;
}

export async function fetchFilteredEmailJobs<TRow>(
  filters: JobListFilters,
  tenantId: string | null,
): Promise<JobListResult<TRow>> {
  const supabase = getSupabaseAdmin();
  const offset = (filters.page - 1) * JOBS_PAGE_SIZE;

  const list = withRecipientCount((select) => {
    const query = applyEmailFilters(
      supabase
        .from("email_jobs")
        .select(select, { count: "exact" }) as unknown as FilterableQuery<EmailListScan>,
      filters,
      tenantId,
    );
    return query
      .order(filters.sort, { ascending: filters.sortDir === "asc" })
      .range(offset, offset + JOBS_PAGE_SIZE - 1);
  });

  const [{ data, count, error }, statusCounts] = await Promise.all([
    list,
    fetchStatusCounts("email_jobs", filters, tenantId),
  ]);

  return {
    jobs: ((data ?? []) as unknown[]).map((row) => normalizeEmailListRow<TRow>(row)),
    total: count ?? 0,
    statusCounts,
    error: error?.message ?? null,
  };
}

/** The bulk cancel reads at most this many — a search, not a purge. */
export const SEARCH_CANCEL_MAX = 5000;

/**
 * Ids of the pending email jobs a search shows, on every page of it — what
 * „Cancel all pending in this search“ cancels. Same filters as the list, so the
 * button never reaches a job the owner did not see counted next to it.
 * Refuses an empty search: that would be every pending job of every client.
 */
export async function findPendingEmailJobIds(
  filters: JobListFilters,
  tenantId: string | null,
): Promise<{ ids: string[]; truncated: boolean; error: string | null }> {
  if (!filters.q.trim()) return { ids: [], truncated: false, error: "Search first" };
  const supabase = getSupabaseAdmin();
  const pendingOnly = { ...filters, status: "pending" };
  const ids: string[] = [];
  const PAGE = 1000;

  for (let from = 0; from < SEARCH_CANCEL_MAX; from += PAGE) {
    let query = supabase.from("email_jobs").select("id");
    query = applyEmailFilters(query, pendingOnly, tenantId);
    const { data, error } = await query
      .order("created_at", { ascending: true })
      .range(from, Math.min(from + PAGE, SEARCH_CANCEL_MAX) - 1);
    if (error) return { ids, truncated: false, error: error.message };
    const rows = (data ?? []) as { id: string }[];
    ids.push(...rows.map((row) => row.id));
    if (rows.length < PAGE) return { ids, truncated: false, error: null };
  }

  return { ids, truncated: true, error: null };
}

export async function fetchFilteredSmsJobs<TRow>(
  filters: JobListFilters,
  tenantId: string | null,
): Promise<JobListResult<TRow>> {
  const supabase = getSupabaseAdmin();
  const offset = (filters.page - 1) * JOBS_PAGE_SIZE;

  let query = supabase
    .from("sms_jobs")
    .select(SMS_JOB_SELECT, { count: "exact" });

  query = applySmsFilters(query, filters, tenantId);
  query = query
    .order(filters.sort, { ascending: filters.sortDir === "asc" })
    .range(offset, offset + JOBS_PAGE_SIZE - 1);

  const [{ data, count, error }, statusCounts] = await Promise.all([
    query,
    fetchStatusCounts("sms_jobs", filters, tenantId),
  ]);

  return {
    jobs: (data ?? []) as TRow[],
    total: count ?? 0,
    statusCounts,
    error: error?.message ?? null,
  };
}

export function buildAdminJobsHref(
  channel: "email" | "sms",
  filters: JobListFilters,
  overrides: Partial<JobListFilters> = {},
): string {
  const merged = { ...filters, ...overrides };
  const params = new URLSearchParams();

  params.set("channel", channel);

  if (merged.status !== "all") {
    params.set("status", merged.status);
  }

  if (merged.tenant !== "all") {
    params.set("tenant", merged.tenant);
  }

  if (merged.period !== "7d") {
    params.set("period", merged.period);
  }

  if (merged.q) {
    params.set("q", merged.q);
  }

  if (merged.page > 1) {
    params.set("page", String(merged.page));
  }

  if (merged.sort !== "created_at") {
    params.set("sort", merged.sort);
  }

  if (merged.sortDir !== "desc") {
    params.set("sortDir", merged.sortDir);
  }

  const query = params.toString();
  return query ? `/admin?${query}` : "/admin";
}
