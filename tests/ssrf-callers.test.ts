import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

const updates: Array<Record<string, unknown>> = [];
const origSupabase = { ...(await import("@/lib/db/supabase")) };
const origTenant = { ...(await import("@/lib/auth/tenant")) };
mock.module("@/lib/db/supabase", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => ({
      select: () => ({
        in: async () => ({
          data:
            table === "email_jobs"
              ? [{ id: "j1", tenant_id: "t1", parent_id: null }]
              : [{ tenant_id: "t1", url: "https://rebind.example/x", token: "a".repeat(32) }],
          error: null,
        }),
      }),
      update: (row: Record<string, unknown>) => {
        updates.push(row);
        return { eq: async () => ({ error: null }) };
      },
      upsert: async () => ({ error: null }),
    }),
  }),
}));

mock.module("@/lib/auth/tenant", () => ({
  resolveTenantFromRequest: async () => ({ id: "t1" }),
  unauthorizedResponse: () => new Response("no", { status: 401 }),
}));

const { setHostLookup } = await import("@/lib/net/ssrf");
const { notifyDeliveryEvents, saveTenantHook, validateHookUrl } = await import("@/lib/events/hook");
const { loadZeptoAttachments, PermanentAttachmentError } = await import("@/lib/email/attachments");

const realFetch = globalThis.fetch;
afterAll(() => {
  mock.module("@/lib/db/supabase", () => origSupabase);
  mock.module("@/lib/auth/tenant", () => origTenant);
});
afterEach(() => {
  globalThis.fetch = realFetch;
  setHostLookup(null);
  updates.length = 0;
});

describe("hook address: trailing dot", () => {
  test("localhost. and metadata.google.internal. are refused", () => {
    expect(validateHookUrl("https://localhost./x")).toBeNull();
    expect(validateHookUrl("https://metadata.google.internal./x")).toBeNull();
    expect(validateHookUrl("https://sub.localhost./x")).toBeNull();
    expect(validateHookUrl("https://example.com./x")).not.toBeNull();
  });
});

describe("hook registration resolves the host", () => {
  test("a public name that resolves to a private address is refused", async () => {
    setHostLookup(async () => [{ address: "10.0.0.5" }]);
    await expect(saveTenantHook("t1", "https://rebind.example/x", "a".repeat(32))).rejects.toThrow();
  });

  test("a name that resolves to a public address is saved", async () => {
    setHostLookup(async () => [{ address: "93.184.216.34" }]);
    await expect(saveTenantHook("t1", "https://ok.example/x", "a".repeat(32))).resolves.toBeUndefined();
  });
});

describe("hook push", () => {
  test("a blocked host is recorded as last_error, never fetched, never thrown", async () => {
    setHostLookup(async () => [{ address: "10.0.0.5" }]);
    let fetched = 0;
    globalThis.fetch = (async () => { fetched += 1; return new Response("ok"); }) as typeof fetch;
    await notifyDeliveryEvents([
      { type: "opened", jobId: "j1", email: "a@b.bg", at: "2026-12-09T10:00:00Z" },
    ]);
    expect(fetched).toBe(0);
    expect(updates.length).toBe(1);
    expect(String(updates[0].last_error)).toContain("blocked");
  });

  test("a public host is pushed", async () => {
    setHostLookup(async () => [{ address: "93.184.216.34" }]);
    let fetched = 0;
    globalThis.fetch = (async () => { fetched += 1; return new Response("ok"); }) as typeof fetch;
    await notifyDeliveryEvents([
      { type: "opened", jobId: "j1", email: "a@b.bg", at: "2026-12-09T10:00:00Z" },
    ]);
    expect(fetched).toBe(1);
    expect(updates[0]).toHaveProperty("last_ok_at");
  });
});

describe("attachments resolve the host before every fetch", () => {
  const att = { filename: "a.pdf", url: "https://files.example/a.pdf", contentType: "application/pdf" };

  test("a name resolving to a private range is permanent and never fetched", async () => {
    setHostLookup(async () => [{ address: "169.254.169.254" }]);
    let fetched = 0;
    globalThis.fetch = (async () => { fetched += 1; return new Response("x"); }) as typeof fetch;
    await expect(loadZeptoAttachments([att])).rejects.toBeInstanceOf(PermanentAttachmentError);
    expect(fetched).toBe(0);
  });

  test("IPv4-mapped IPv6 literal is permanent", async () => {
    globalThis.fetch = (async () => new Response("x")) as typeof fetch;
    await expect(
      loadZeptoAttachments([{ ...att, url: "https://[::ffff:7f00:1]/a.pdf" }]),
    ).rejects.toBeInstanceOf(PermanentAttachmentError);
  });

  test("a redirect to a private-resolving host is permanent", async () => {
    setHostLookup(async (h) => [{ address: h === "files.example" ? "93.184.216.34" : "10.0.0.9" }]);
    globalThis.fetch = (async () =>
      new Response(null, { status: 302, headers: { location: "https://internal.example/a" } })) as typeof fetch;
    await expect(loadZeptoAttachments([att])).rejects.toBeInstanceOf(PermanentAttachmentError);
  });

  test("a public host is fetched; a failed lookup is retryable, not permanent", async () => {
    setHostLookup(async () => [{ address: "93.184.216.34" }]);
    globalThis.fetch = (async () => new Response("data")) as typeof fetch;
    expect((await loadZeptoAttachments([att]))[0].name).toBe("a.pdf");
    setHostLookup(async () => { throw new Error("EAI_AGAIN"); });
    const err = await loadZeptoAttachments([att]).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PermanentAttachmentError);
  });
});

describe("POST /api/v1/events/hook maps host errors", () => {
  const call = async (hostLookup: Parameters<typeof setHostLookup>[0]) => {
    setHostLookup(hostLookup);
    const { POST } = await import("../app/api/v1/events/hook/route");
    const req = new Request("https://x.test/api/v1/events/hook", {
      method: "POST",
      body: JSON.stringify({ url: "https://client.example/x", token: "a".repeat(32) }),
    });
    return POST(req as unknown as import("next/server").NextRequest);
  };

  test("private resolution is 400 with the public-host message", async () => {
    const res = await call(async () => [{ address: "10.0.0.5" }]);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Hook URL must point to a public internet host" });
  });

  test("::/96 resolution is 400 too", async () => {
    const res = await call(async () => [{ address: "::7f00:1" }]);
    expect(res.status).toBe(400);
  });

  test("lookup failure is 400 with the unresolved message", async () => {
    const res = await call(async () => { throw new Error("ENOTFOUND"); });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Hook URL host could not be resolved" });
  });

  test("a public host is saved", async () => {
    const res = await call(async () => [{ address: "93.184.216.34" }]);
    expect(res.status).toBe(200);
  });
});
