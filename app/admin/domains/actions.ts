"use server";

import { hasAdminSession } from "@/lib/auth/admin";
import { isValidDomain, recheckDomain } from "@/lib/domains/health";
import type { DomainClient, DomainHealth } from "@/lib/domains/shared";

/** "Провери": look the domain up again, straight from public DNS. */
export async function recheckDomainAction(input: {
  domain: string;
  clients: DomainClient[];
  bounceHint: string | null;
}): Promise<{ ok: true; item: DomainHealth } | { ok: false; message: string }> {
  if (!(await hasAdminSession())) {
    return { ok: false, message: "Сесията изтече — влез отново." };
  }
  const domain = input.domain.trim().toLowerCase();
  if (!isValidDomain(domain)) {
    return { ok: false, message: "Невалиден домейн." };
  }
  const hint =
    input.bounceHint && isValidDomain(input.bounceHint) ? input.bounceHint : null;
  try {
    const item = await recheckDomain(domain, input.clients.slice(0, 20), hint);
    return { ok: true, item };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Проверката не мина.",
    };
  }
}
