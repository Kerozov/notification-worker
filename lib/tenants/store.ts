import { randomBytes } from "crypto";
import { hashApiKey } from "@/lib/auth/tenant";
import { asTenant, getSupabaseAdmin, Tenant } from "@/lib/db/supabase";
import { clearTenantCache } from "@/lib/tenants/cache";
import { parseNotifierWebinarId } from "@/lib/sms/notifier-webinars";
import { parseAllowedFromDomains } from "@/lib/tenants/from-domains";

export type TenantAdminRow = {
  id: string;
  slug: string;
  name: string;
  default_from: string | null;
  default_reply_to: string | null;
  default_sms_sender: string | null;
  notifier_configured: boolean;
  can_act_for_tenants: boolean;
  created_at: string;
};

export type CreateTenantInput = {
  slug: string;
  name: string;
  defaultFrom?: string | null;
  defaultReplyTo?: string | null;
  defaultSmsSender?: string | null;
  notifierApiKey?: string | null;
};

export type UpdateTenantInput = {
  name: string;
  defaultFrom?: string | null;
  defaultReplyTo?: string | null;
  defaultSmsSender?: string | null;
  notifierApiKey?: string | null;
  clearNotifierKey?: boolean;
  /** Left out keeps what is stored. */
  canActForTenants?: boolean;
  /** Left out keeps what is stored. */
  notifierWebinars?: boolean;
  /** Left out keeps what is stored; "" clears. A join link is refused. */
  notifierWebinarId?: string;
  /** Left out keeps what is stored; "" clears (all domains allowed). */
  allowedFromDomains?: string;
};

const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

export function normalizeTenantSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function isValidTenantSlug(slug: string): boolean {
  return SLUG_REGEX.test(slug);
}

export function generateTenantApiKey(slug: string): string {
  const prefix = slug.replace(/-/g, "").slice(0, 12) || "tenant";
  const secret = randomBytes(24).toString("base64url");
  return `${prefix}_${secret}`;
}

function emptyToNull(value: string | undefined | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export async function listTenantsForAdmin(): Promise<TenantAdminRow[]> {
  const supabase = getSupabaseAdmin();

  const full = await supabase
    .from("tenants")
    .select(
      "id, slug, name, default_from, default_reply_to, default_sms_sender, notifier_api_key, can_act_for_tenants, created_at",
    )
    .order("name");

  const result =
    full.error &&
    (full.error.code === "42703" ||
      full.error.message.includes("notifier_api_key") ||
      full.error.message.includes("can_act_for_tenants") ||
      full.error.message.includes("default_sms_sender"))
      ? await supabase
          .from("tenants")
          .select("id, slug, name, default_from, default_reply_to, created_at")
          .order("name")
      : full;

  if (result.error) {
    throw new Error(result.error.message);
  }

  return (result.data ?? []).map((row) => ({
    id: row.id as string,
    slug: row.slug as string,
    name: row.name as string,
    default_from: row.default_from as string | null,
    default_reply_to: row.default_reply_to as string | null,
    default_sms_sender:
      "default_sms_sender" in row
        ? (row.default_sms_sender as string | null)
        : null,
    notifier_configured:
      "notifier_api_key" in row
        ? Boolean(row.notifier_api_key)
        : false,
    can_act_for_tenants:
      "can_act_for_tenants" in row ? row.can_act_for_tenants === true : false,
    created_at: row.created_at as string,
  }));
}

export async function getTenantBySlug(slug: string): Promise<Tenant | null> {
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("tenants")
    .select("*")
    .eq("slug", slug)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  return data ? asTenant(data) : null;
}

export async function createTenant(
  input: CreateTenantInput,
): Promise<{ tenant: Tenant; apiKey: string }> {
  const slug = normalizeTenantSlug(input.slug);
  const name = input.name.trim();

  if (!isValidTenantSlug(slug)) {
    throw new Error(
      "Slug must be 2–48 characters: lowercase letters, numbers, hyphens",
    );
  }

  if (!name) {
    throw new Error("Name is required");
  }

  const apiKey = generateTenantApiKey(slug);
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("tenants")
    .insert({
      slug,
      name,
      api_key_hash: hashApiKey(apiKey),
      default_from: emptyToNull(input.defaultFrom),
      default_reply_to: emptyToNull(input.defaultReplyTo),
      default_sms_sender: emptyToNull(input.defaultSmsSender),
      notifier_api_key: emptyToNull(input.notifierApiKey),
    })
    .select("*")
    .single();

  if (error) {
    if (error.code === "23505") {
      throw new Error(`Client slug "${slug}" already exists`);
    }

    throw new Error(error.message);
  }

  return { tenant: asTenant(data), apiKey };
}

export async function updateTenant(
  slug: string,
  input: UpdateTenantInput,
): Promise<Tenant> {
  const name = input.name.trim();

  if (!name) {
    throw new Error("Name is required");
  }

  const patch: Record<string, string | string[] | boolean | null> = {
    name,
    default_from: emptyToNull(input.defaultFrom),
    default_reply_to: emptyToNull(input.defaultReplyTo),
    default_sms_sender: emptyToNull(input.defaultSmsSender),
  };

  if (input.canActForTenants !== undefined) {
    patch.can_act_for_tenants = input.canActForTenants;
  }

  if (input.notifierWebinarId !== undefined) {
    const raw = input.notifierWebinarId.trim();
    const id = parseNotifierWebinarId(raw);
    if (raw && !id) {
      throw new Error(
        "Webinar id: paste the id or the registrants URL from Notifier → Add leads → API (the join link is not the id)",
      );
    }
    patch.notifier_webinar_id = id;
  }

  if (input.notifierWebinars !== undefined) {
    patch.notifier_webinars = input.notifierWebinars;
  }

  let allowedFromDomains: string[] | null | undefined;
  if (input.allowedFromDomains !== undefined) {
    allowedFromDomains = parseAllowedFromDomains(input.allowedFromDomains);
    patch.allowed_from_domains = allowedFromDomains;
  }

  if (input.clearNotifierKey) {
    patch.notifier_api_key = null;
  } else if (input.notifierApiKey?.trim()) {
    patch.notifier_api_key = input.notifierApiKey.trim();
  }

  const supabase = getSupabaseAdmin();

  const run = (p: typeof patch) =>
    supabase.from("tenants").update(p).eq("slug", slug).select("*").maybeSingle();

  let { data, error } = await run(patch);

  // Before migration 032 the column is missing: an empty list changes nothing, a real one cannot be saved.
  if (error && /allowed_from_domains/.test(error.message)) {
    if (allowedFromDomains) {
      throw new Error(
        "Allowed From domains need migration 032_tenant_allowed_from_domains — not applied yet",
      );
    }
    const { allowed_from_domains: _skip, ...rest } = patch;
    void _skip;
    ({ data, error } = await run(rest));
  }

  if (error) {
    if (error.code === "42703" && error.message.includes("notifier_webinar")) {
      throw new Error(
        "Webinar settings need migration 020_tenant_notifier_webinars — not applied yet",
      );
    }
    throw new Error(error.message);
  }

  if (!data) {
    throw new Error("Client not found");
  }

  clearTenantCache();
  return asTenant(data);
}

export async function rotateTenantApiKey(
  slug: string,
): Promise<{ tenant: Tenant; apiKey: string }> {
  const apiKey = generateTenantApiKey(slug);
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("tenants")
    .update({ api_key_hash: hashApiKey(apiKey) })
    .eq("slug", slug)
    .select("*")
    .maybeSingle();

  if (error) {
    if (error.code === "42703" && error.message.includes("notifier_webinar")) {
      throw new Error(
        "Webinar settings need migration 020_tenant_notifier_webinars — not applied yet",
      );
    }
    throw new Error(error.message);
  }

  if (!data) {
    throw new Error("Client not found");
  }

  clearTenantCache();
  return { tenant: asTenant(data), apiKey };
}

export async function deleteTenantBySlug(slug: string): Promise<void> {
  const supabase = getSupabaseAdmin();

  const { error } = await supabase.from("tenants").delete().eq("slug", slug);

  if (error) {
    throw new Error(error.message);
  }

  clearTenantCache();
}

export type TenantExtraKey = {
  id: string;
  label: string;
  keyHint: string | null;
  createdAt: string;
};

/**
 * Extra keys of a client (not revoked), newest first. Before migration 014 the
 * table is missing — that reads as "none", not as an error on the admin page.
 */
export async function listTenantExtraKeys(
  tenantId: string,
): Promise<TenantExtraKey[]> {
  const supabase = getSupabaseAdmin();

  const { data, error } = await supabase
    .from("tenant_api_keys")
    .select("id, label, key_hint, created_at")
    .eq("tenant_id", tenantId)
    .is("revoked_at", null)
    .order("created_at", { ascending: false });

  if (error) {
    return [];
  }

  return (data ?? []).map((row) => ({
    id: String(row.id),
    label: String(row.label),
    keyHint: row.key_hint ? String(row.key_hint) : null,
    createdAt: String(row.created_at),
  }));
}

/**
 * A new key for the client, next to its main one. The main key keeps working —
 * this is the key to paste into LaunchifyBG ("СМС → Връзка").
 */
export async function createTenantExtraKey(
  slug: string,
  label: string,
): Promise<{ tenant: Tenant; apiKey: string }> {
  const tenant = await getTenantBySlug(slug);

  if (!tenant) {
    throw new Error("Client not found");
  }

  const apiKey = generateTenantApiKey(slug);
  const supabase = getSupabaseAdmin();

  const { error } = await supabase.from("tenant_api_keys").insert({
    tenant_id: tenant.id,
    label: label.trim() || "LaunchifyBG",
    key_hash: hashApiKey(apiKey),
    key_hint: apiKey.slice(-4),
  });

  if (error) {
    if (error.code === "42P01" || error.code === "PGRST205") {
      throw new Error(
        "Extra keys need migration 014_tenant_extra_api_keys — it has not reached the database yet",
      );
    }

    throw new Error(error.message);
  }

  return { tenant, apiKey };
}

/** Revokes one extra key; the main key and the other extra keys keep working. */
export async function revokeTenantExtraKey(
  slug: string,
  keyId: string,
): Promise<void> {
  const tenant = await getTenantBySlug(slug);

  if (!tenant) {
    throw new Error("Client not found");
  }

  const supabase = getSupabaseAdmin();

  const { error } = await supabase
    .from("tenant_api_keys")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", keyId)
    .eq("tenant_id", tenant.id);

  if (error) {
    throw new Error(error.message);
  }

  clearTenantCache();
}
