/**
 * DNS lookups over HTTPS (Cloudflare, then Google). Serverless functions have
 * no dependable UDP resolver, and a public resolver also shows what the rest
 * of the internet sees — not a cached answer from inside Vercel.
 */

const TYPE_CODES = { TXT: 16, CNAME: 5, NS: 2 } as const;
export type DnsType = keyof typeof TYPE_CODES;

const RESOLVERS = [
  "https://cloudflare-dns.com/dns-query",
  "https://dns.google/resolve",
];

type DohResponse = {
  Status: number;
  Answer?: Array<{ name: string; type: number; data: string }>;
};

/** `"v=DKIM1; k=rsa; " "p=MIIB…"` → one string, as mail servers read it. */
function joinTxt(data: string): string {
  const parts = data.match(/"((?:[^"\\]|\\.)*)"/g);
  if (!parts) return data.trim();
  return parts.map((part) => part.slice(1, -1).replace(/\\"/g, '"')).join("");
}

function cleanName(data: string): string {
  return data.trim().replace(/\.$/, "").toLowerCase();
}

/**
 * Records of `type` at `name`. `[]` when the name has none; `null` when no
 * resolver answered (shown as "could not check", never as "missing").
 */
export async function resolveDns(name: string, type: DnsType): Promise<string[] | null> {
  const code = TYPE_CODES[type];
  for (const base of RESOLVERS) {
    try {
      const url = `${base}?name=${encodeURIComponent(name)}&type=${type}`;
      const res = await fetch(url, {
        headers: { accept: "application/dns-json" },
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) continue;
      const body = (await res.json()) as DohResponse;
      // 0 = found, 3 = name does not exist. Anything else (SERVFAIL…) is not an answer.
      if (body.Status === 3) return [];
      if (body.Status !== 0) continue;
      return (body.Answer ?? [])
        .filter((answer) => answer.type === code)
        .map((answer) => (type === "TXT" ? joinTxt(answer.data) : cleanName(answer.data)));
    } catch {
      // Try the next resolver.
    }
  }
  return null;
}
