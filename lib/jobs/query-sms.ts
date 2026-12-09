import { asSmsJob, SmsJob, getSupabaseAdmin } from "@/lib/db/supabase";

export async function getSmsJobForTenant(
  tenantId: string,
  jobId: string,
  options: { narrow?: boolean } = {},
): Promise<SmsJob | null> {
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("sms_jobs")
    // narrow: only what a status response reads (not the recipients array).
    .select(
      options.narrow
        ? "id,tenant_id,status,body,send_at,sent_at,error,sent_count,failed_count"
        : "*",
    )
    .eq("id", jobId)
    .eq("tenant_id", tenantId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return data ? asSmsJob(data as unknown as Record<string, unknown>) : null;
}

export async function getSmsJobById(jobId: string): Promise<SmsJob | null> {
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("sms_jobs")
    .select("*")
    .eq("id", jobId)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return data ? asSmsJob(data) : null;
}
