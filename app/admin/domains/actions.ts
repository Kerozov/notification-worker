"use server";

import { hasAdminSession } from "@/lib/auth/admin";
import { isValidDomain, recheckDomain } from "@/lib/domains/health";
import type { DomainClient, DomainHealth } from "@/lib/domains/shared";
import { addZeptoDomain, connectZeptoMail, verifyZeptoDomain } from "@/lib/domains/zeptomail";

/** "Провери": look the domain up again, straight from public DNS. */
export async function recheckDomainAction(input: {
  domain: string;
  clients: DomainClient[];
  bounceHint: string | null;
}): Promise<DomainActionResult> {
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

type DomainActionResult =
  | { ok: true; item: DomainHealth; message?: string }
  | { ok: false; message: string };

async function zeptoDomainAction(
  input: { domain: string; clients: DomainClient[]; bounceHint: string | null },
  run: (domain: string) => Promise<{ ok: true; message?: string } | { ok: false; message: string }>,
): Promise<DomainActionResult> {
  if (!(await hasAdminSession())) {
    return { ok: false, message: "Сесията изтече — влез отново." };
  }
  const domain = input.domain.trim().toLowerCase().replace(/\.$/, "");
  if (!isValidDomain(domain)) {
    return { ok: false, message: "Невалиден домейн." };
  }
  const hint =
    input.bounceHint && isValidDomain(input.bounceHint) ? input.bounceHint : null;
  try {
    const res = await run(domain);
    if (!res.ok) return res;
    const item = await recheckDomain(domain, input.clients.slice(0, 20), hint);
    return { ok: true, item, message: res.message };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "ZeptoMail не отговори.",
    };
  }
}

/** "Добави в ZeptoMail": register the domain on the sending Mail Agent; DNS records come back. */
export async function addZeptoDomainAction(input: {
  domain: string;
  clients: DomainClient[];
  bounceHint: string | null;
}): Promise<DomainActionResult> {
  return zeptoDomainAction(input, addZeptoDomain);
}

/** "Потвърди в ZeptoMail": ask ZeptoMail to look at DKIM and the bounce CNAME now. */
export async function verifyZeptoDomainAction(input: {
  domain: string;
  clients: DomainClient[];
  bounceHint: string | null;
}): Promise<DomainActionResult> {
  return zeptoDomainAction(input, verifyZeptoDomain);
}

/** "Свържи ZeptoMail": Self Client code → saved refresh token, so DKIM can be read and domains added. */
export async function connectZeptoMailAction(input: {
  clientId: string;
  clientSecret: string;
  code: string;
  agentKey: string;
}): Promise<{ ok: true; domains: number } | { ok: false; message: string }> {
  if (!(await hasAdminSession())) {
    return { ok: false, message: "Сесията изтече — влез отново." };
  }
  const clientId = input.clientId.trim();
  const clientSecret = input.clientSecret.trim();
  const code = input.code.trim();
  const agentKey = input.agentKey.trim();
  if (!clientId || !clientSecret || !code || !agentKey) {
    return { ok: false, message: "Попълни и четирите полета." };
  }
  if (clientId.length > 200 || clientSecret.length > 200 || code.length > 500 || agentKey.length > 200) {
    return { ok: false, message: "Някоя от стойностите е твърде дълга — провери какво е поставено." };
  }
  try {
    return await connectZeptoMail({ clientId, clientSecret, code, agentKey, dataCenter: "EU" });
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Свързването не мина.",
    };
  }
}
