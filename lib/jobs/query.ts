import { asEmailJob, EmailJob, getSupabaseAdmin } from "@/lib/db/supabase";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Job ids are uuids; anything else is "no such job", not a Postgres error. */
export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export async function getJobForTenant(
  tenantId: string,
  jobId: string,
): Promise<EmailJob | null> {
  if (!isUuid(jobId)) return null;
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("email_jobs")
    .select("*")
    .eq("id", jobId)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return data ? asEmailJob(data) : null;
}

export async function getJobById(
  jobId: string,
  columns = "*",
): Promise<EmailJob | null> {
  if (!isUuid(jobId)) return null;
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("email_jobs")
    .select(columns)
    .eq("id", jobId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return data ? asEmailJob(data as unknown as Record<string, unknown>) : null;
}
