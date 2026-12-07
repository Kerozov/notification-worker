/**
 * Sending domains as ZeptoMail knows them: the DKIM key and bounce CNAME each
 * one must publish. Optional — these endpoints need a Zoho OAuth token
 * (Domains API), not the send-mail key. Without one the admin still checks
 * DMARC and the bounce record, and says DKIM is unknown.
 *
 * With scope Zeptomail.Domains.ALL and a Mail Agent key the admin can also add
 * a domain to ZeptoMail and ask it to verify the DNS records.
 *
 * Same env names and API as FunnelBrand (`lib/zeptomail/domains.ts` there,
 * which goes through the official `zeptomail` SDK): ZEPTOMAIL_OAUTH_CLIENT_ID,
 * ZEPTOMAIL_OAUTH_CLIENT_SECRET, ZEPTOMAIL_OAUTH_REFRESH_TOKEN,
 * ZEPTOMAIL_MAIL_AGENT_KEY and ZEPTOMAIL_DATA_CENTER (EU, US, IN…; EU when
 * unset, like FunnelBrand).
 */

import { getSupabaseAdmin } from "@/lib/db/supabase";

export type ZeptoDomain = {
  name: string;
  /** ZeptoMail's id for the domain; verify and refresh go by it. */
  key: string;
  verified: boolean;
  dkim: { host: string; value: string; status: string } | null;
  bounce: { host: string; target: string; status: string } | null;
};

export type ZeptoDomainsResult =
  | { state: "off" }
  | { state: "error"; message: string }
  | { state: "ok"; domains: Map<string, ZeptoDomain> };

/** Zoho data centre → domain suffix, as in the SDK's DATA_CENTERS. */
const DC_SUFFIX: Record<string, string> = {
  US: "com",
  EU: "eu",
  IN: "in",
  AU: "com.au",
  JP: "jp",
  CN: "com.cn",
};

function suffixFor(raw: string): string {
  const value = raw.trim().replace(/^\./, "");
  if (!value) return "eu";
  return DC_SUFFIX[value.toUpperCase()] ?? value.toLowerCase();
}

function endpoints(dc: string) {
  return {
    accounts: `https://accounts.zoho.${dc}`,
    // The SDK's host; the other is a fallback seen in ZeptoMail's docs.
    apis: [`https://zeptomail.zoho.${dc}/v1.1`, `https://api.zeptomail.${dc}/v1.1`],
  };
}

type Config = {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** The Mail Agent new domains are linked to, so its send-mail key may use them. */
  agentKey: string | null;
  accounts: string;
  apis: string[];
};

const TABLE = "admin_zeptomail_oauth";
/** ZeptoMail's own default, and what the health check assumes before the API answers. */
const BOUNCE_PREFIX = "bounce-zem";
let stored: { at: number; value: Config | null } | null = null;

/** Env vars first; otherwise what the "Свържи ZeptoMail" form saved. */
async function config(): Promise<Config | null> {
  const clientId = process.env.ZEPTOMAIL_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.ZEPTOMAIL_OAUTH_CLIENT_SECRET?.trim();
  const refreshToken = process.env.ZEPTOMAIL_OAUTH_REFRESH_TOKEN?.trim();
  const envAgentKey = process.env.ZEPTOMAIL_MAIL_AGENT_KEY?.trim() || null;
  if (clientId && clientSecret && refreshToken) {
    const dc = suffixFor(process.env.ZEPTOMAIL_DATA_CENTER || process.env.ZEPTOMAIL_OAUTH_DC || "");
    return { clientId, clientSecret, refreshToken, agentKey: envAgentKey, ...endpoints(dc) };
  }
  if (stored && Date.now() - stored.at < 60_000) return stored.value;
  // Before migration 024 the table is missing: treated as not connected.
  // `*` so a row read before migration 026 (mail_agent_key) still works.
  const { data, error } = await getSupabaseAdmin()
    .from(TABLE)
    .select("*")
    .eq("id", 1)
    .maybeSingle();
  const row = error
    ? null
    : (data as {
        client_id: string;
        client_secret: string;
        refresh_token: string;
        data_center: string;
        mail_agent_key?: string | null;
      } | null);
  const value = row
    ? {
        clientId: row.client_id,
        clientSecret: row.client_secret,
        refreshToken: row.refresh_token,
        agentKey: envAgentKey ?? (row.mail_agent_key?.trim() || null),
        ...endpoints(suffixFor(row.data_center)),
      }
    : null;
  stored = { at: Date.now(), value };
  return value;
}

let token: { value: string; expiresAt: number; refreshToken: string } | null = null;
let cache: { at: number; result: ZeptoDomainsResult } | null = null;
const CACHE_MS = 5 * 60 * 1000;

async function accessToken(cfg: Config): Promise<string> {
  if (token && token.refreshToken === cfg.refreshToken && token.expiresAt > Date.now() + 60_000) {
    return token.value;
  }
  const body = new URLSearchParams({
    refresh_token: cfg.refreshToken,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: "refresh_token",
  });
  const res = await fetch(`${cfg.accounts}/oauth/v2/token`, {
    method: "POST",
    body,
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
  };
  if (!res.ok || !json.access_token) {
    throw new Error(`Zoho OAuth: ${json.error ?? `HTTP ${res.status}`}`);
  }
  token = {
    value: json.access_token,
    expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
    refreshToken: cfg.refreshToken,
  };
  return token.value;
}

async function getJson(url: string, auth: string): Promise<{ ok: boolean; status: number; json: unknown }> {
  const res = await fetch(url, {
    headers: { Authorization: `Zoho-oauthtoken ${auth}`, Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
}

async function sendJson(
  method: "POST" | "PUT",
  url: string,
  auth: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; json: unknown }> {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Zoho-oauthtoken ${auth}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
}

/** The first API host that lists the domains, with that list. */
async function reachApi(cfg: Config, auth: string): Promise<{ api: string; list: Awaited<ReturnType<typeof getJson>> }> {
  let api = cfg.apis[0];
  let list = await getJson(`${api}/domains`, auth);
  for (const other of cfg.apis.slice(1)) {
    if (list.ok) break;
    api = other;
    list = await getJson(`${api}/domains`, auth);
  }
  return { api, list };
}

type Obj = Record<string, unknown>;

function str(obj: Obj, ...keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** Every object in a payload, depth first — the API nests rows differently by endpoint. */
function nodes(payload: unknown): Obj[] {
  const out: Obj[] = [];
  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || depth > 10) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    out.push(node as Obj);
    for (const value of Object.values(node as Obj)) visit(value, depth + 1);
  };
  visit(payload, 0);
  return out;
}

function cleanHost(value: string): string {
  return value.trim().replace(/\.$/, "").toLowerCase();
}

/** `abc._domainkey` → `abc._domainkey.example.com`, so it can be looked up. */
function fullHost(value: string, domain: string): string {
  const host = cleanHost(value);
  return host === domain || host.endsWith(`.${domain}`) ? host : `${host}.${domain}`;
}

/** `{ dkim: { host, public_key }, cname: { host, cname_record } }`, wherever it sits. */
function parseDetail(payload: unknown, name: string): Omit<ZeptoDomain, "verified" | "key"> & { status: string } {
  let dkim: ZeptoDomain["dkim"] = null;
  let bounce: ZeptoDomain["bounce"] = null;
  let status = "";
  for (const node of nodes(payload)) {
    for (const key of ["dkim", "dkim_record"]) {
      const rec = node[key];
      if (!dkim && rec && typeof rec === "object" && !Array.isArray(rec)) {
        const host = str(rec as Obj, "host_name", "host", "name", "hostname");
        const value = str(rec as Obj, "public_key", "value", "record_value", "txt_value");
        if (host && value) dkim = { host: fullHost(host, name), value, status: str(rec as Obj, "status") };
      }
    }
    for (const key of ["cname", "bounce_cname"]) {
      const rec = node[key];
      if (!bounce && rec && typeof rec === "object" && !Array.isArray(rec)) {
        const host = str(rec as Obj, "host_name", "host", "name", "hostname");
        const target = str(rec as Obj, "cname_record", "value", "target", "points_to", "record_value");
        if (host && target) bounce = { host: fullHost(host, name), target: cleanHost(target), status: str(rec as Obj, "status") };
      }
    }
    // The domain row's own status — not the nested DKIM/CNAME ones.
    if (!status && !("public_key" in node) && !("cname_record" in node) && ("domain_key" in node || "domain_name" in node)) {
      status = str(node, "status", "verification_status", "domain_status").toLowerCase();
    }
  }
  return { name, dkim, bounce, status };
}

/** `[{ domain_name, domain_key, status }]` from the list endpoint. */
function parseList(payload: unknown): Array<{ name: string; key: string; status: string }> {
  const out = new Map<string, { name: string; key: string; status: string }>();
  for (const node of nodes(payload)) {
    const name = cleanHost(str(node, "domain_name", "domainName", "mail_domain_name"));
    const key = str(node, "domain_key", "domainKey", "mail_domain_key");
    if (name && key && !out.has(name)) {
      out.set(name, { name, key, status: str(node, "status", "verification_status").toLowerCase() });
    }
  }
  return [...out.values()];
}

async function load(cfg: Config): Promise<ZeptoDomainsResult> {
  const auth = await accessToken(cfg);

  const { api, list } = await reachApi(cfg, auth);
  if (!list.ok) {
    return { state: "error", message: `ZeptoMail domains: HTTP ${list.status}` };
  }

  const domains = new Map<string, ZeptoDomain>();
  await Promise.all(
    parseList(list.json).map(async (row) => {
      const detail = await getJson(`${api}/domains/${encodeURIComponent(row.key)}`, auth).catch(() => null);
      const d = detail?.ok ? parseDetail(detail.json, row.name) : null;
      domains.set(row.name, {
        name: row.name,
        key: row.key,
        verified: row.status === "verified" || d?.status === "verified",
        dkim: d?.dkim ?? null,
        bounce: d?.bounce ?? null,
      });
    }),
  );
  return { state: "ok", domains };
}

/** Every domain in the ZeptoMail account, cached for five minutes. */
export async function getZeptoDomains(fresh = false): Promise<ZeptoDomainsResult> {
  const cfg = await config();
  if (!cfg) return { state: "off" };
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.result;
  let result: ZeptoDomainsResult;
  try {
    result = await load(cfg);
  } catch (error) {
    result = {
      state: "error",
      message: error instanceof Error ? error.message : "ZeptoMail domains failed",
    };
  }
  cache = { at: Date.now(), result };
  return result;
}

export type ZeptoWriteResult = { ok: true; message?: string } | { ok: false; message: string };

/** ZeptoMail's own words for a failed call: `error.message` and each detail. */
function apiErrorText(json: unknown): string {
  const parts: string[] = [];
  for (const node of nodes(json)) {
    const message = str(node, "message");
    if (!message) continue;
    const code = str(node, "code");
    const text = code ? `${message} (${code})` : message;
    if (!parts.includes(text)) parts.push(text);
  }
  return parts.join(" · ");
}

function explainWriteError(res: { status: number; json: unknown }): string {
  const text = apiErrorText(res.json);
  if (res.status === 401 || res.status === 403 || /scope/i.test(text)) {
    return "Връзката със ZeptoMail е само за четене. Свържи я отново със scope Zeptomail.Domains.ALL.";
  }
  // Same codes FunnelBrand treats as the antispam refusal.
  if (/D[EF]_150|antispam/i.test(text)) {
    return "ZeptoMail отказа домейна при антиспам проверката си. Добави го ръчно в ZeptoMail → Domains или пиши на поддръжката им.";
  }
  return `ZeptoMail: ${text || `HTTP ${res.status}`}`;
}

function domainKeyFrom(json: unknown): string {
  for (const node of nodes(json)) {
    const key = str(node, "domain_key", "domainKey", "mail_domain_key");
    if (key) return key;
  }
  return "";
}

const NOT_CONNECTED = "Първо свържи ZeptoMail (бутонът над таблицата).";

/**
 * "Добави в ZeptoMail": register the domain (bounce prefix `bounce-zem`) and
 * link it to the Mail Agent. A domain already in the account is only linked,
 * never added twice. The DKIM and bounce records then show in the table.
 */
export async function addZeptoDomain(domain: string): Promise<ZeptoWriteResult> {
  const cfg = await config();
  if (!cfg) return { ok: false, message: NOT_CONNECTED };
  if (!cfg.agentKey) {
    return {
      ok: false,
      message:
        "Липсва Mail Agent alias. Свържи ZeptoMail отново и го попълни (ZeptoMail → Mail Agents → агентът → SMTP/API).",
    };
  }
  const auth = await accessToken(cfg);
  const { api, list } = await reachApi(cfg, auth);
  if (!list.ok) return { ok: false, message: `ZeptoMail не даде домейните (HTTP ${list.status}).` };

  const existing = parseList(list.json).find((row) => row.name === domain);
  let key = existing?.key ?? "";
  if (!key) {
    const res = await sendJson("POST", `${api}/domains`, auth, {
      domain_name: domain,
      sub_domain_prefix: BOUNCE_PREFIX,
      mailagent_keys: [cfg.agentKey],
    });
    key = res.ok ? domainKeyFrom(res.json) : "";
    if (!key) {
      // No key in the answer, or a refusal because someone added it meanwhile: look again.
      const again = await getJson(`${api}/domains`, auth);
      key = again.ok ? (parseList(again.json).find((row) => row.name === domain)?.key ?? "") : "";
      if (!key) return { ok: false, message: res.ok ? "ZeptoMail не върна ключ за домейна." : explainWriteError(res) };
    }
  }
  cache = null;

  // Adding does not always link the agent, and an existing domain may belong to another one.
  const link = await sendJson("PUT", `${api}/domains/${encodeURIComponent(key)}`, auth, {
    associate_mailagents: [cfg.agentKey],
  }).catch(() => null);
  const linkText = link && !link.ok ? apiErrorText(link.json) : "";
  if (link && !link.ok && !/already|exist|associat/i.test(linkText)) {
    return {
      ok: true,
      message: `Домейнът е в ZeptoMail, но не се свърза с агента: ${explainWriteError(link)} Провери Mail Agent alias.`,
    };
  }
  return {
    ok: true,
    message: existing
      ? "Домейнът вече беше в ZeptoMail. Свързах го с агента."
      : "Добавен в ZeptoMail. Сложи записите от „Какво да попълня“ в DNS и натисни „Потвърди“.",
  };
}

/** "Потвърди": ZeptoMail looks up DKIM and the bounce CNAME again; the row shows the outcome. */
export async function verifyZeptoDomain(domain: string): Promise<ZeptoWriteResult> {
  const cfg = await config();
  if (!cfg) return { ok: false, message: NOT_CONNECTED };
  const auth = await accessToken(cfg);
  const { api, list } = await reachApi(cfg, auth);
  if (!list.ok) return { ok: false, message: `ZeptoMail не даде домейните (HTTP ${list.status}).` };
  const row = parseList(list.json).find((r) => r.name === domain);
  if (!row) return { ok: false, message: "Домейнът не е в ZeptoMail. Първо „Добави в ZeptoMail“." };

  const res = await sendJson("PUT", `${api}/domains/${encodeURIComponent(row.key)}/verify`, auth, {});
  cache = null;
  if (!res.ok) return { ok: false, message: explainWriteError(res) };
  return { ok: true };
}

function explainOAuthError(error: string): string {
  if (error === "invalid_code") return "Кодът е изтекъл или вече е ползван. Генерирай нов (важи 10 минути).";
  if (error === "invalid_client" || error === "invalid_client_secret") {
    return "Грешен Client ID или Client Secret, или клиентът е направен в zoho.com, а не в zoho.eu.";
  }
  return `Zoho: ${error}`;
}

/**
 * "Свържи ZeptoMail": trade a Self Client code for a refresh token, check it
 * can read the domains, and keep it with the Mail Agent alias. Values are
 * never sent back to the page.
 */
export async function connectZeptoMail(input: {
  clientId: string;
  clientSecret: string;
  code: string;
  agentKey: string;
  dataCenter?: string;
}): Promise<{ ok: true; domains: number } | { ok: false; message: string }> {
  const dc = suffixFor(input.dataCenter ?? "");
  const { accounts, apis } = endpoints(dc);
  const res = await fetch(`${accounts}/oauth/v2/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: input.clientId,
      client_secret: input.clientSecret,
      code: input.code,
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (!res) return { ok: false, message: "Zoho не отговори. Опитай пак." };
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    error?: string;
  };
  if (json.error || !res.ok) {
    return { ok: false, message: explainOAuthError(json.error ?? `HTTP ${res.status}`) };
  }
  if (!json.refresh_token || !json.access_token) {
    return { ok: false, message: "Zoho не върна refresh token. Генерирай нов код и опитай пак." };
  }

  let list: Awaited<ReturnType<typeof getJson>> | null = null;
  for (const api of apis) {
    list = await getJson(`${api}/domains`, json.access_token).catch(() => null);
    if (list?.ok) break;
  }
  if (!list?.ok) {
    return {
      ok: false,
      message: `Токенът е взет, но ZeptoMail не даде домейните (HTTP ${list?.status ?? "?"}). Scope трябва да е Zeptomail.Domains.ALL.`,
    };
  }

  const { error } = await getSupabaseAdmin().from(TABLE).upsert({
    id: 1,
    client_id: input.clientId,
    client_secret: input.clientSecret,
    refresh_token: json.refresh_token,
    mail_agent_key: input.agentKey || null,
    data_center: dc,
    updated_at: new Date().toISOString(),
  });
  if (error) return { ok: false, message: `Не можах да запиша връзката: ${error.message}` };

  stored = null;
  token = null;
  cache = null;
  return { ok: true, domains: parseList(list.json).length };
}
