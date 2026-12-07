/**
 * Types and text helpers for the "Домейни" admin, safe to import in client
 * components (no database or env access here).
 */

export type RecordId = "dkim" | "bounce" | "dmarc";
export type RecordStatus = "ok" | "missing" | "wrong" | "unknown" | "error";

export type RecordCheck = {
  id: RecordId;
  label: string;
  type: "TXT" | "CNAME";
  /** Full name, e.g. `_dmarc.example.com`. Null when unknown (DKIM without the API). */
  host: string | null;
  /** The part to type into a DNS panel, e.g. `_dmarc`. */
  hostShort: string | null;
  /** The value to publish. Null when it can only be read in ZeptoMail. */
  expected: string | null;
  found: string[];
  status: RecordStatus;
  note?: string;
};

export type DomainClient = { slug: string; name: string };

export type DomainHealth = {
  domain: string;
  clients: DomainClient[];
  /** First nameserver, so it is clear where the records go (Squarespace, Cloudflare…). */
  nameserver: string | null;
  inZepto: boolean;
  /** ZeptoMail has checked DKIM and the bounce CNAME; only then it sends from the domain. */
  zeptoVerified: boolean;
  records: RecordCheck[];
  checkedAt: string;
};

/** Where the DNS is hosted, in words a client recognises. */
export function dnsProviderName(nameserver: string | null): string | null {
  if (!nameserver) return null;
  const ns = nameserver.toLowerCase();
  const known: Array<[RegExp, string]> = [
    [/squarespacedns|googledomains/, "Squarespace"],
    [/cloudflare/, "Cloudflare"],
    [/openprovider/, "Openprovider"],
    [/bgdns\.net/, "bgdns.net (регистратор .bg)"],
    [/superhosting/, "SuperHosting"],
    [/zettahost/, "Zettahost"],
    [/icn\.bg|register\.bg/, "ICN.bg"],
    [/domaincontrol/, "GoDaddy"],
    [/awsdns/, "Amazon Route 53"],
    [/vercel-dns/, "Vercel"],
    [/hostinger|dns-parking/, "Hostinger"],
    [/namecheap|registrar-servers/, "Namecheap"],
    [/wix/, "Wix"],
    [/sureserver/, "SiteGround"],
  ];
  return known.find(([re]) => re.test(ns))?.[1] ?? ns;
}

/** A message to paste to the client: only the records still missing or wrong. */
export function clientInstructions(item: DomainHealth): string {
  const todo = item.records.filter(
    (r) => (r.status === "missing" || r.status === "wrong") && r.hostShort && r.expected,
  );
  if (todo.length === 0) return "";
  const where = dnsProviderName(item.nameserver);
  const lines = [
    "Здравей!",
    "",
    `За да стигат имейлите от ${item.domain} до входящата поща, а не в спам, моля добави ${todo.length === 1 ? "този запис" : "тези записи"} в DNS настройките на домейна${where ? ` (при ${where})` : ""}:`,
    "",
  ];
  todo.forEach((record, index) => {
    lines.push(`${index + 1}) Тип: ${record.type}`);
    lines.push(`   Име / Host: ${record.hostShort}`);
    lines.push(`   ${record.type === "CNAME" ? "Сочи към" : "Стойност"}: ${record.expected}`);
    if (record.status === "wrong") {
      lines.push("   (вече има запис с това име, но е различен — замени го, не добавяй втори)");
    }
    lines.push("");
  });
  lines.push("Ако панелът добавя домейна сам към името, пиши само частта от „Име / Host“.");
  lines.push("Пиши ми, като ги добавиш, и ще проверя. Благодаря!");
  return lines.join("\n");
}
