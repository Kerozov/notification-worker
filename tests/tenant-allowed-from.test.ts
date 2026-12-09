import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { POST as sendPost } from "@/app/api/v1/send/route";
import { clearTenantCache } from "@/lib/tenants/cache";
import { fromDomainError, parseAllowedFromDomains, tenantFromError } from "@/lib/tenants/from-domains";

const realFetch = globalThis.fetch;
const KEYS = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "ZEPTOMAIL_API_KEY", "TRIGGER_SECRET_KEY"] as const;
const env = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

/** What the tenants GET returns; a function lets a test fail the first read. */
let tenantRow: Record<string, unknown>;
let tenantReads = 0;
let jobPosts = 0;

beforeEach(() => {
  clearTenantCache();
  tenantReads = 0;
  jobPosts = 0;
  process.env.SUPABASE_URL = "https://test.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
  process.env.ZEPTOMAIL_API_KEY = "test-key";
  delete process.env.TRIGGER_SECRET_KEY;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    if (u.pathname.endsWith("/tenants")) {
      tenantReads += 1;
      return Response.json(tenantRow);
    }
    if (u.pathname.endsWith("/email_jobs") && method === "POST") {
      jobPosts += 1;
      return Response.json([], { status: 500 });
    }
    return Response.json([]);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  clearTenantCache();
});

function tenant(id: string, extra: Record<string, unknown> = {}) {
  return { id, slug: id, name: id, api_key_hash: "", default_from: "D <d@default.bg>", ...extra };
}

async function send(id: string, from?: string) {
  const key = `key-${id}`;
  const { hashApiKey } = await import("@/lib/auth/tenant");
  tenantRow = { ...tenantRow, api_key_hash: hashApiKey(key) };
  const res = await sendPost(
    new NextRequest("http://localhost/api/v1/send", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ subject: "s", html: "<p>x</p>", recipients: ["a@b.bg"], ...(from ? { from } : {}) }),
    }),
  );
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

describe("allowed From domains: matching", () => {
  test("exact, subdomain, name form, case-insensitive", () => {
    const list = ["example.com"];
    expect(fromDomainError("a@example.com", list)).toBeNull();
    expect(fromDomainError("A <a@News.Example.com>", list)).toBeNull();
    expect(fromDomainError("a@EXAMPLE.COM", list)).toBeNull();
  });

  test("other domain and look-alike suffix are rejected", () => {
    expect(fromDomainError("a@other.com", ["example.com"])).toBe(
      "From domain other.com is not allowed for this tenant",
    );
    expect(fromDomainError("a@notexample.com", ["example.com"])).not.toBeNull();
  });

  test("null, undefined and empty allow all", () => {
    expect(fromDomainError("a@x.com", null)).toBeNull();
    expect(fromDomainError("a@x.com", undefined)).toBeNull();
    expect(fromDomainError("a@x.com", [])).toBeNull();
  });
});

describe("tenantFromError", () => {
  const t = { allowed_from_domains: ["example.com"], default_from: "News <news@other.bg>" };

  test("empty from is null", () => {
    expect(tenantFromError(undefined, t)).toBeNull();
    expect(tenantFromError(null, t)).toBeNull();
    expect(tenantFromError("", t)).toBeNull();
  });

  test("same address, different case and display name is null", () => {
    expect(tenantFromError("Other <NEWS@Other.bg>", t)).toBeNull();
  });

  test("no allowlist is null", () => {
    expect(tenantFromError("x@other.bg", { ...t, allowed_from_domains: null })).toBeNull();
  });

  test("other address outside the list is rejected", () => {
    expect(tenantFromError("x@other.bg", t)).toBe("From domain other.bg is not allowed for this tenant");
  });
});

describe("allowed From domains: admin parsing", () => {
  test("lines and commas, trimmed, lowercased, deduped", () => {
    expect(parseAllowedFromDomains(" Example.com,\nnews.test.bg\r\n example.com ")).toEqual([
      "example.com",
      "news.test.bg",
    ]);
  });

  test("empty is null", () => {
    expect(parseAllowedFromDomains("  \n ")).toBeNull();
  });

  test("non-hostnames throw", () => {
    expect(() => parseAllowedFromDomains("a@b.com")).toThrow();
    expect(() => parseAllowedFromDomains("localhost")).toThrow();
    expect(() => parseAllowedFromDomains("-bad.com")).toThrow();
    expect(() => parseAllowedFromDomains("http://x.com")).toThrow();
  });
});

describe("allowed From domains: POST /api/v1/send", () => {
  test("a rejected domain gets 400 and no job", async () => {
    tenantRow = tenant("t-from-reject", { allowed_from_domains: ["example.com"] });
    const r = await send("t-from-reject", "X <x@other.com>");
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("From domain other.com is not allowed for this tenant");
    expect(jobPosts).toBe(0);
  });

  test("exact and subdomain pass the check", async () => {
    tenantRow = tenant("t-from-ok", { allowed_from_domains: ["example.com"] });
    expect(((await send("t-from-ok", "a@example.com")).body.error ?? "")).not.toContain("not allowed");
    clearTenantCache();
    expect(((await send("t-from-ok", "a@news.example.com")).body.error ?? "")).not.toContain("not allowed");
    expect(jobPosts).toBeGreaterThan(0);
  });

  test("NULL and empty list allow any domain", async () => {
    tenantRow = tenant("t-from-null", { allowed_from_domains: null });
    expect(((await send("t-from-null", "a@anything.org")).body.error ?? "")).not.toContain("not allowed");
    clearTenantCache();
    tenantRow = tenant("t-from-empty", { allowed_from_domains: [] });
    expect(((await send("t-from-empty", "a@anything.org")).body.error ?? "")).not.toContain("not allowed");
  });

  test("a tenant default From outside the list is not blocked", async () => {
    tenantRow = tenant("t-from-default", { allowed_from_domains: ["example.com"] });
    expect(((await send("t-from-default")).body.error ?? "")).not.toContain("not allowed");
  });

  test("default From passed explicitly is not blocked, another address on its domain is", async () => {
    tenantRow = tenant("t-from-default-explicit", {
      allowed_from_domains: ["example.com"],
      default_from: "News <news@other.bg>",
    });
    const ok = await send("t-from-default-explicit", "Other Name <NEWS@other.bg>");
    expect(ok.body.error ?? "").not.toContain("not allowed");
    clearTenantCache();
    const bad = await send("t-from-default-explicit", "x@other.bg");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("From domain other.bg is not allowed for this tenant");
  });

  test("missing column: row without it still authenticates", async () => {
    tenantRow = tenant("t-from-nocol");
    const r = await send("t-from-nocol", "a@anything.org");
    expect(r.status).not.toBe(401);
    expect(r.body.error ?? "").not.toContain("not allowed");
    expect(tenantReads).toBeGreaterThan(0);
  });
});
