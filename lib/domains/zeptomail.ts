/**
 * Sending domains as ZeptoMail knows them: the DKIM key and bounce CNAME each
 * one must publish. Optional — these endpoints need a Zoho OAuth token
 * (Domains API), not the send-mail key. Without one the admin still checks
 * DMARC and the bounce record, and says DKIM is unknown.
 *
 * Same env names and API as FunnelBrand (`lib/zeptomail/domains.ts` there,
 * which goes through the official `zeptomail` SDK): ZEPTOMAIL_OAUTH_CLIENT_ID,
 * ZEPTOMAIL_OAUTH_CLIENT_SECRET, ZEPTOMAIL_OAUTH_REFRESH_TOKEN and
 * ZEPTOMAIL_DATA_CENTER (EU, US, IN…; EU when unset, like FunnelBrand).
 */

export type ZeptoDomain = {
  name: string;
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

function dataCenterSuffix(): string {
  const raw = (process.env.ZEPTOMAIL_DATA_CENTER || process.env.ZEPTOMAIL_OAUTH_DC || "")
    .trim()
    .replace(/^\./, "");
  if (raw) return DC_SUFFIX[raw.toUpperCase()] ?? raw.toLowerCase();
  return "eu";
}

function config() {
  const clientId = process.env.ZEPTOMAIL_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.ZEPTOMAIL_OAUTH_CLIENT_SECRET?.trim();
  const refreshToken = process.env.ZEPTOMAIL_OAUTH_REFRESH_TOKEN?.trim();
  if (!clientId || !clientSecret || !refreshToken) return null;
  const dc = dataCenterSuffix();
  return {
    clientId,
    clientSecret,
    refreshToken,
    accounts: `https://accounts.zoho.${dc}`,
    // The SDK's host; the other is a fallback seen in ZeptoMail's docs.
    apis: [`https://zeptomail.zoho.${dc}/v1.1`, `https://api.zeptomail.${dc}/v1.1`],
  };
}

export function zeptoDomainsConfigured(): boolean {
  return config() !== null;
}

let token: { value: string; expiresAt: number } | null = null;
let cache: { at: number; result: ZeptoDomainsResult } | null = null;
const CACHE_MS = 5 * 60 * 1000;

async function accessToken(cfg: NonNullable<ReturnType<typeof config>>): Promise<string> {
  if (token && token.expiresAt > Date.now() + 60_000) return token.value;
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
function parseDetail(payload: unknown, name: string): Omit<ZeptoDomain, "verified"> & { status: string } {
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

async function load(cfg: NonNullable<ReturnType<typeof config>>): Promise<ZeptoDomainsResult> {
  const auth = await accessToken(cfg);

  let api = cfg.apis[0];
  let list = await getJson(`${api}/domains`, auth);
  for (const other of cfg.apis.slice(1)) {
    if (list.ok) break;
    api = other;
    list = await getJson(`${api}/domains`, auth);
  }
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
  const cfg = config();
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
