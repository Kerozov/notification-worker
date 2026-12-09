import { promises as dns } from "node:dns";

/** The host is (or resolves to) a private, loopback, reserved or metadata address. */
export class BlockedHostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedHostError";
  }
}

/** The name could not be resolved (DNS failure): retryable, unlike BlockedHostError. */
export class HostLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostLookupError";
  }
}

export type HostLookup = (
  host: string,
) => Promise<Array<{ address: string; family?: number }>>;

const defaultLookup: HostLookup = (host) =>
  dns.lookup(host, { all: true, verbatim: true });

let lookupImpl: HostLookup = defaultLookup;

/** Tests only: replace the DNS lookup (null restores the real one). */
export function setHostLookup(fn: HostLookup | null): void {
  lookupImpl = fn ?? defaultLookup;
}

function parseIPv4(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** Eight 16-bit groups, or null when the text is not an IPv6 address. */
function parseIPv6(raw: string): number[] | null {
  let text = raw.split("%")[0];
  if (!text.includes(":")) return null;
  const tailStart = text.lastIndexOf(":") + 1;
  const tail = text.slice(tailStart);
  if (tail.includes(".")) {
    const v4 = parseIPv4(tail);
    if (!v4) return null;
    text =
      text.slice(0, tailStart) +
      ((v4[0] << 8) | v4[1]).toString(16) +
      ":" +
      ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === "") return [];
    const groups: number[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };
  const head = toGroups(halves[0]);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const rest = toGroups(halves[1]);
  if (!rest || head.length + rest.length > 7) return null;
  return [...head, ...Array(8 - head.length - rest.length).fill(0), ...rest];
}

function blockedIPv4([a, b, c, d]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224 ||
    (a === 255 && b === 255 && c === 255 && d === 255)
  );
}

function blockedIPv6(g: number[]): boolean {
  const embedded = [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255];
  const firstFiveZero = g.slice(0, 5).every((x) => x === 0);
  // ::/96 (:: and ::1 included): deprecated IPv4-compatible range, RFC 4291 2.5.5.1
  if (firstFiveZero && g[5] === 0) return true;
  // IPv4-mapped ::ffff:a.b.c.d
  if (firstFiveZero && g[5] === 0xffff) return blockedIPv4(embedded);
  // NAT64 64:ff9b::/96
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return blockedIPv4(embedded);
  }
  // 6to4 2002::/16: the IPv4 address sits in bits 16-47
  if (g[0] === 0x2002) {
    return blockedIPv4([g[1] >> 8, g[1] & 255, g[2] >> 8, g[2] & 255]);
  }
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo 2001:0::/32
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32
  return false;
}

/** True for an IP literal in a private/reserved range. Not an IP at all: false. */
export function isBlockedAddress(ip: string): boolean {
  const text = ip.trim().replace(/^\[|\]$/g, "");
  const v4 = parseIPv4(text);
  if (v4) return blockedIPv4(v4);
  const v6 = parseIPv6(text);
  return v6 ? blockedIPv6(v6) : false;
}

/**
 * Throws unless the host is public: a literal blocked IP is refused, a name is
 * resolved and refused when the lookup fails or ANY address is blocked.
 * BlockedHostError = refused on purpose; HostLookupError = the lookup failed.
 */
export async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[|\]$/g, "");
  if (!host) throw new BlockedHostError("Empty host");
  if (isBlockedAddress(host)) throw new BlockedHostError(`Blocked address ${host}`);
  if (parseIPv4(host) || parseIPv6(host)) return;

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookupImpl(host);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "lookup failed";
    throw new HostLookupError(`Could not resolve ${host}: ${reason}`);
  }
  if (addresses.length === 0) throw new HostLookupError(`Could not resolve ${host}: no addresses`);
  for (const { address } of addresses) {
    if (isBlockedAddress(address)) {
      throw new BlockedHostError(`Host ${host} resolves to a blocked address`);
    }
  }
}
