import { getSupabaseAdmin } from "@/lib/db/supabase";
import { listTenantsForAdmin } from "@/lib/tenants/store";
import { resolveDns } from "@/lib/domains/doh";
import { getZeptoDomains, type ZeptoDomain } from "@/lib/domains/zeptomail";
import type { DomainClient, DomainHealth, RecordCheck } from "@/lib/domains/shared";

export type { DomainClient, DomainHealth, RecordCheck } from "@/lib/domains/shared";

/**
 * What each sending domain must publish so mail from it is trusted:
 * DKIM (ZeptoMail's signing key), the bounce CNAME (gives SPF for ZeptoMail's
 * return path) and DMARC (ties both to the From domain). The root SPF record
 * is not checked — ZeptoMail mail passes SPF on the bounce subdomain.
 */

export type DomainsReport = {
  items: DomainHealth[];
  /** Most common ZeptoMail bounce target in this account; used when the API is off. */
  bounceHint: string | null;
  zepto: "off" | "ok" | { error: string };
};

const SENDER_LOOKBACK_DAYS = 90;
const DOMAIN_RE = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ZEPTO_TARGET_RE = /(^|\.)zeptomail\.(eu|com|in|net|com\.au|jp|ca|sa)$/;

export function isValidDomain(domain: string): boolean {
  return DOMAIN_RE.test(domain);
}

/** `Brand <hello@example.com>` → `example.com`. */
export function domainOfAddress(address: string | null | undefined): string | null {
  if (!address) return null;
  const match = address.match(/@([^\s>]+)/);
  const domain = match?.[1]?.trim().replace(/\.$/, "").toLowerCase() ?? "";
  return isValidDomain(domain) ? domain : null;
}

function dmarcValue(): string {
  const rua = process.env.DMARC_REPORT_EMAIL?.trim();
  return rua ? `v=DMARC1; p=none; rua=mailto:${rua};` : "v=DMARC1; p=none;";
}

function shortHost(host: string, domain: string): string {
  if (host === domain) return "@";
  return host.endsWith(`.${domain}`) ? host.slice(0, -(domain.length + 1)) : host;
}

/** The `p=` key of a DKIM record, spaces removed — the part that must match. */
function dkimKey(value: string): string {
  return (value.match(/p=([^;]+)/i)?.[1] ?? value).replace(/[\s"]/g, "");
}

type Raw = {
  domain: string;
  nameserver: string | null;
  dmarc: string[] | null;
  bounceHost: string;
  bounce: string[] | null;
  dkimHost: string | null;
  dkim: string[] | null;
};

async function fetchRaw(domain: string, zepto: ZeptoDomain | undefined): Promise<Raw> {
  const bounceHost = zepto?.bounce?.host ?? `bounce-zem.${domain}`;
  const dkimHost = zepto?.dkim?.host ?? null;
  const [ns, dmarc, bounce, dkim] = await Promise.all([
    resolveDns(domain, "NS"),
    resolveDns(`_dmarc.${domain}`, "TXT"),
    resolveDns(bounceHost, "CNAME"),
    dkimHost ? resolveDns(dkimHost, "TXT") : Promise.resolve(null),
  ]);
  return {
    domain,
    nameserver: ns?.[0] ?? null,
    dmarc,
    bounceHost,
    bounce,
    dkimHost,
    dkim,
  };
}

function evaluate(
  raw: Raw,
  zepto: ZeptoDomain | undefined,
  bounceHint: string | null,
  connected: boolean,
): RecordCheck[] {
  const { domain } = raw;

  // DMARC — exactly one record; two make every receiver ignore both.
  const dmarcFound = (raw.dmarc ?? []).filter((v) => /^v=dmarc1/i.test(v.trim()));
  const dmarc: RecordCheck = {
    id: "dmarc",
    label: "DMARC",
    type: "TXT",
    host: `_dmarc.${domain}`,
    hostShort: "_dmarc",
    expected: dmarcValue(),
    found: dmarcFound,
    status:
      raw.dmarc === null
        ? "error"
        : dmarcFound.length === 1
          ? "ok"
          : dmarcFound.length > 1
            ? "wrong"
            : "missing",
    note: dmarcFound.length > 1 ? "Има два DMARC записа — остави само един." : undefined,
  };

  // Bounce CNAME — ZeptoMail's return path, which is what passes SPF.
  const target = zepto?.bounce?.target ?? bounceHint;
  const bounceFound = raw.bounce ?? [];
  const bounceOk = target
    ? bounceFound.includes(target)
    : bounceFound.some((t) => ZEPTO_TARGET_RE.test(t));
  const bounce: RecordCheck = {
    id: "bounce",
    label: "Bounce / SPF (ZeptoMail)",
    type: "CNAME",
    host: raw.bounceHost,
    hostShort: shortHost(raw.bounceHost, domain),
    expected: target,
    found: bounceFound,
    status:
      raw.bounce === null
        ? "error"
        : bounceOk
          ? "ok"
          : bounceFound.length
            ? "wrong"
            : "missing",
    note: target ? undefined : "Целта на CNAME е в ZeptoMail → Domains.",
  };

  // DKIM — the selector is different for every domain, so only the API knows it.
  let dkim: RecordCheck;
  if (zepto?.dkim && raw.dkimHost) {
    const want = dkimKey(zepto.dkim.value);
    const found = raw.dkim ?? [];
    dkim = {
      id: "dkim",
      label: "DKIM (подпис)",
      type: "TXT",
      host: raw.dkimHost,
      hostShort: shortHost(raw.dkimHost, domain),
      expected: zepto.dkim.value,
      found,
      status:
        raw.dkim === null
          ? "error"
          : found.some((v) => dkimKey(v) === want)
            ? "ok"
            : found.length
              ? "wrong"
              : "missing",
    };
  } else {
    dkim = {
      id: "dkim",
      label: "DKIM (подпис)",
      type: "TXT",
      host: null,
      hostShort: null,
      expected: null,
      found: [],
      status: "unknown",
      note: zepto
        ? "ZeptoMail не върна DKIM за този домейн."
        : connected
          ? "Домейнът не е в ZeptoMail. „Добави в ZeptoMail“ дава ключа."
          : "Ключът е само в ZeptoMail → Domains. Показва се тук, щом ZeptoMail е свързан.",
    };
  }

  return [dkim, bounce, dmarc];
}

/** Sending domains with the clients that use them: From defaults, recent jobs, ZeptoMail. */
async function collectDomains(zeptoNames: string[]): Promise<Map<string, DomainClient[]>> {
  const tenants = await listTenantsForAdmin();
  const byId = new Map(tenants.map((t) => [t.id, { slug: t.slug, name: t.name }]));
  const out = new Map<string, DomainClient[]>();
  const add = (domain: string | null, client: DomainClient | undefined) => {
    if (!domain) return;
    const list = out.get(domain) ?? [];
    if (client && !list.some((c) => c.slug === client.slug)) list.push(client);
    out.set(domain, list);
  };

  for (const tenant of tenants) {
    add(domainOfAddress(tenant.default_from), byId.get(tenant.id));
  }

  // Before migration 023 runs this RPC is missing — the From defaults still show.
  const since = new Date(Date.now() - SENDER_LOOKBACK_DAYS * 86_400_000).toISOString();
  const { data } = await getSupabaseAdmin().rpc("admin_sender_addresses", { p_since: since });
  for (const row of (data as Array<{ tenant_id: string; from_email: string }> | null) ?? []) {
    add(domainOfAddress(row.from_email), byId.get(row.tenant_id));
  }

  for (const name of zeptoNames) add(name, undefined);
  return out;
}

function mostCommonZeptoTarget(answers: Array<string[] | null>): string | null {
  const counts = new Map<string, number>();
  for (const answer of answers) {
    for (const target of answer ?? []) {
      if (ZEPTO_TARGET_RE.test(target)) counts.set(target, (counts.get(target) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await fn(items[index]);
      }
    }),
  );
  return out;
}

/** Check every sending domain. `onlyClient` limits it to one client's domains. */
export async function checkSenderDomains(onlyClient?: string): Promise<DomainsReport> {
  const zeptoResult = await getZeptoDomains();
  const zeptoMap = zeptoResult.state === "ok" ? zeptoResult.domains : new Map<string, ZeptoDomain>();

  const all = await collectDomains(onlyClient ? [] : [...zeptoMap.keys()]);
  const domains = [...all.entries()]
    .filter(([, clients]) => !onlyClient || clients.some((c) => c.slug === onlyClient))
    .map(([domain]) => domain)
    .sort();

  const raws = await mapLimit(domains, 6, (domain) => fetchRaw(domain, zeptoMap.get(domain)));
  let bounceHint =
    mostCommonZeptoTarget(raws.map((raw) => raw.bounce)) ||
    process.env.ZEPTOMAIL_BOUNCE_CNAME?.trim() ||
    null;
  if (!bounceHint && onlyClient) {
    // This client has no working bounce record yet: learn the target from the others.
    const others = [...all.keys()].filter((domain) => !domains.includes(domain));
    const answers = await mapLimit(others, 6, (domain) => resolveDns(`bounce-zem.${domain}`, "CNAME"));
    bounceHint = mostCommonZeptoTarget(answers);
  }
  const checkedAt = new Date().toISOString();

  return {
    items: raws.map((raw) => ({
      domain: raw.domain,
      clients: all.get(raw.domain) ?? [],
      nameserver: raw.nameserver,
      inZepto: zeptoMap.has(raw.domain),
      zeptoVerified: zeptoMap.get(raw.domain)?.verified ?? false,
      records: evaluate(raw, zeptoMap.get(raw.domain), bounceHint, zeptoResult.state === "ok"),
      checkedAt,
    })),
    bounceHint,
    zepto:
      zeptoResult.state === "ok"
        ? "ok"
        : zeptoResult.state === "off"
          ? "off"
          : { error: zeptoResult.message },
  };
}

/** One domain again, for the "Провери" button. */
export async function recheckDomain(
  domain: string,
  clients: DomainClient[],
  bounceHint: string | null,
): Promise<DomainHealth> {
  const zeptoResult = await getZeptoDomains(true);
  const zepto = zeptoResult.state === "ok" ? zeptoResult.domains.get(domain) : undefined;
  const raw = await fetchRaw(domain, zepto);
  return {
    domain,
    clients,
    nameserver: raw.nameserver,
    inZepto: Boolean(zepto),
    zeptoVerified: zepto?.verified ?? false,
    records: evaluate(raw, zepto, bounceHint, zeptoResult.state === "ok"),
    checkedAt: new Date().toISOString(),
  };
}
