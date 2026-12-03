/**
 * Sending domains as ZeptoMail knows them: the DKIM key and bounce CNAME each
 * one must publish. Optional — these endpoints need a Zoho OAuth token
 * (scope `Zeptomail.Domains.READ`), not the send-mail key. Without one the
 * admin still checks DMARC and the bounce record, and says DKIM is unknown.
 *
 * Env: ZEPTOMAIL_OAUTH_CLIENT_ID, ZEPTOMAIL_OAUTH_CLIENT_SECRET,
 * ZEPTOMAIL_OAUTH_REFRESH_TOKEN, and ZEPTOMAIL_OAUTH_DC ("eu" for an EU
 * account; read from ZEPTOMAIL_API_URL when it names .eu, else "com").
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

function config() {
  const clientId = process.env.ZEPTOMAIL_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.ZEPTOMAIL_OAUTH_CLIENT_SECRET?.trim();
  const refreshToken = process.env.ZEPTOMAIL_OAUTH_REFRESH_TOKEN?.trim();
  if (!clientId || !clientSecret || !refreshToken) return null;
  const dc =
    process.env.ZEPTOMAIL_OAUTH_DC?.trim().replace(/^\./, "") ||
    (process.env.ZEPTOMAIL_API_URL?.includes(".eu") ? "eu" : "com");
  return {
    clientId,
    clientSecret,
    refreshToken,
    accounts: `https://accounts.zoho.${dc}`,
    api: `https://api.zeptomail.${dc}`,
    cpaas: `https://cpaas.zoho.${dc}`,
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

type ListRow = { domain_name?: string; domain_key?: string; is_verified?: boolean };
type DetailRow = {
  domain_name?: string;
  status?: string;
  dkim?: { host?: string; public_key?: string; status?: string };
  cname?: { host?: string; cname_record?: string; status?: string };
};

function rows<T>(json: unknown): T[] {
  const data = (json as { data?: unknown } | null)?.data;
  if (Array.isArray(data)) return data as T[];
  return data && typeof data === "object" ? [data as T] : [];
}

async function load(cfg: NonNullable<ReturnType<typeof config>>): Promise<ZeptoDomainsResult> {
  const auth = await accessToken(cfg);

  // The docs show the list on cpaas.zoho.*, the details on api.zeptomail.*.
  let list = await getJson(`${cfg.api}/v1.1/domains`, auth);
  if (!list.ok) list = await getJson(`${cfg.cpaas}/v1.1/domains`, auth);
  if (!list.ok) {
    return { state: "error", message: `ZeptoMail domains: HTTP ${list.status}` };
  }

  const domains = new Map<string, ZeptoDomain>();
  await Promise.all(
    rows<ListRow>(list.json).map(async (row) => {
      const name = row.domain_name?.trim().toLowerCase();
      if (!name || !row.domain_key) return;
      const detail = await getJson(`${cfg.api}/v1.1/domains/${encodeURIComponent(row.domain_key)}`, auth)
        .catch(() => null);
      const d = detail?.ok ? rows<DetailRow>(detail.json)[0] : undefined;
      domains.set(name, {
        name,
        verified: row.is_verified === true || d?.status === "verified",
        dkim:
          d?.dkim?.host && d.dkim.public_key
            ? {
                host: d.dkim.host.trim().toLowerCase(),
                value: d.dkim.public_key.trim(),
                status: d.dkim.status ?? "",
              }
            : null,
        bounce:
          d?.cname?.host && d.cname.cname_record
            ? {
                host: d.cname.host.trim().toLowerCase(),
                target: d.cname.cname_record.trim().replace(/\.$/, "").toLowerCase(),
                status: d.cname.status ?? "",
              }
            : null,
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
