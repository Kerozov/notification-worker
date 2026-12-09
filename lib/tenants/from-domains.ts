import type { Tenant } from "@/lib/db/supabase";
import { parseAddress } from "@/lib/email/send";

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** One domain per line or comma separated; trimmed, lowercased. Throws on a non-hostname. Empty = null (all allowed). */
export function parseAllowedFromDomains(input: string): string[] | null {
  const list = [
    ...new Set(
      input
        .split(/[\s,;]+/)
        .map((item) => item.trim().toLowerCase().replace(/\.$/, ""))
        .filter(Boolean),
    ),
  ];

  for (const item of list) {
    if (!HOSTNAME.test(item)) {
      throw new Error(`Allowed From domains: "${item}" is not a valid domain`);
    }
  }

  return list.length > 0 ? list : null;
}

/** Error text when `from` is outside the tenant's list, else null. NULL or empty list allows all. */
export function fromDomainError(
  from: string,
  allowed: string[] | null | undefined,
): string | null {
  if (!allowed || allowed.length === 0) return null;

  const address = parseAddress(from).address;
  const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  const ok = allowed.some((item) => {
    const d = item.toLowerCase();
    return domain === d || domain.endsWith(`.${d}`);
  });

  return ok ? null : `From domain ${domain} is not allowed for this tenant`;
}

/** Like fromDomainError, but the tenant's own default_from address always passes. */
export function tenantFromError(
  from: string | null | undefined,
  tenant: Pick<Tenant, "allowed_from_domains" | "default_from">,
): string | null {
  if (!from) return null;
  const norm = (value: string) => parseAddress(value).address.trim().toLowerCase();
  if (tenant.default_from && norm(from) === norm(tenant.default_from)) return null;

  return fromDomainError(from, tenant.allowed_from_domains);
}
