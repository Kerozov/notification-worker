import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { EmailJob } from "@/lib/db/supabase";
import { getSendQueue } from "@/lib/deliveries/store";
import { processClaimedJob } from "@/lib/jobs/process";

const realFetch = globalThis.fetch;
const KEYS = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "ZEPTOMAIL_API_KEY",
  "TRIGGER_SECRET_KEY",
] as const;
const env = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const TENANT = "tenant-send-queue-uncovered";

type Call = { method: string; url: URL; body: unknown };
let calls: Call[] = [];
let rows: Record<string, unknown>[] = [];

beforeEach(() => {
  calls = [];
  rows = [];
  process.env.SUPABASE_URL = "https://test.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
  delete process.env.TRIGGER_SECRET_KEY;
  process.env.ZEPTOMAIL_API_KEY = "test-key";
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, url: u, body });
    if (u.hostname.includes("zeptomail")) return Response.json({ request_id: "r1" });
    if (u.pathname.endsWith("/tenants")) {
      return Response.json({ id: TENANT, slug: "t", name: "T", default_from: "A <a@x.bg>" });
    }
    if (u.pathname.endsWith("/email_deliveries")) {
      return Response.json(method === "GET" ? rows : []);
    }
    if (u.pathname.endsWith("/email_jobs") && method === "PATCH") return Response.json([{ id: "job-uncovered" }]);
    return Response.json([]);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  for (const key of KEYS) {
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const row = (recipient: string, status: string) => ({
  id: recipient,
  recipient,
  status,
  next_attempt_at: null,
});

describe("getSendQueue uncovered", () => {
  test("addresses without any row are reported, not due", async () => {
    rows = [row("a@x.com", "sent"), row("b@x.com", "pending")];
    const q = await getSendQueue("j", TENANT, ["a@x.com", "b@x.com", "c@x.com"]);
    expect(q.due).toEqual(["b@x.com"]);
    expect(q.uncovered).toEqual(["c@x.com"]);
    expect(q.hasRows).toBe(true);
  });

  test("no rows: due is the fallback, uncovered empty", async () => {
    const q = await getSendQueue("j", TENANT, ["a@x.com", "b@x.com"]);
    expect(q.hasRows).toBe(false);
    expect(q.uncovered).toEqual([]);
    expect(q.due).toEqual(["a@x.com", "b@x.com"]);
  });

  test("case and space differences count as covered", async () => {
    rows = [row(" A@x.com", "sent")];
    const q = await getSendQueue("j", TENANT, ["a@x.com"]);
    expect(q.uncovered).toEqual([]);
  });
});

describe("processClaimedJob uncovered", () => {
  test("an address without a row gets a pending row and is sent", async () => {
    rows = [row("a@x.com", "sent")];
    const job: EmailJob = {
      id: "job-uncovered",
      tenant_id: TENANT,
      idempotency_key: null,
      status: "processing",
      send_at: new Date().toISOString(),
      subject: "Hi",
      html: "<p>Hi</p>",
      recipients: ["a@x.com", "b@x.com"],
      from_email: null,
      reply_to: null,
      sent_count: 0,
      failed_count: 0,
      error: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      sent_at: null,
      attachments: [],
      merge: {},
      kind: "send",
      parent_id: null,
    };
    await processClaimedJob(job);
    const pending = calls
      .filter((c) => c.method === "POST" && c.url.pathname.endsWith("/email_deliveries"))
      .flatMap((c) => c.body as { recipient: string; status: string }[])
      .filter((r) => r.status === "pending")
      .map((r) => r.recipient);
    expect(pending).toEqual(["b@x.com"]);
    const mail = calls.find((c) => c.url.hostname.includes("zeptomail"));
    const sentBody = JSON.stringify(mail?.body);
    expect(sentBody).toContain("b@x.com");
    expect(sentBody).not.toContain("a@x.com");
  });
});
