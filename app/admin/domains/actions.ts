"use server";

import { hasAdminSession } from "@/lib/auth/admin";
import { isValidDomain, recheckDomain } from "@/lib/domains/health";
import type { DomainClient, DomainHealth } from "@/lib/domains/shared";
import { connectZeptoMail } from "@/lib/domains/zeptomail";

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

/** "Свържи ZeptoMail": Self Client code → saved refresh token, so DKIM can be read. */
export async function connectZeptoMailAction(input: {
  clientId: string;
  clientSecret: string;
  code: string;
}): Promise<{ ok: true; domains: number } | { ok: false; message: string }> {
  if (!(await hasAdminSession())) {
    return { ok: false, message: "Сесията изтече — влез отново." };
  }
  const clientId = input.clientId.trim();
  const clientSecret = input.clientSecret.trim();
  const code = input.code.trim();
  if (!clientId || !clientSecret || !code) {
    return { ok: false, message: "Попълни и трите полета." };
  }
  if (clientId.length > 200 || clientSecret.length > 200 || code.length > 500) {
    return { ok: false, message: "Някоя от стойностите е твърде дълга — провери какво е поставено." };
  }
  try {
    return await connectZeptoMail({ clientId, clientSecret, code, dataCenter: "EU" });
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Свързването не мина.",
    };
  }
}
