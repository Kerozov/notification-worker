import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getSupabaseAdmin, type EmailJob } from "@/lib/db/supabase";
import { createHeartbeat, processClaimedJob, processPendingJobs } from "@/lib/jobs/process";

const realFetch = globalThis.fetch;
const env = {
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  ZEPTOMAIL_API_KEY: process.env.ZEPTOMAIL_API_KEY,
};
type Call = { method: string; url: URL; body: Record<string, unknown> | null };
let calls: Call[] = [];
/** Rows the email_jobs "still processing?" read returns. */
let processingRows: unknown[] = [];
let jobsReadFails = false;

beforeEach(() => {
  calls = [];
  processingRows = [];
  jobsReadFails = false;
  process.env.SUPABASE_URL = "https://test.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
  process.env.ZEPTOMAIL_API_KEY = "test-key";
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, url: u, body });
    if (u.hostname.includes("zeptomail")) return Response.json({ request_id: "r1" });
    if (u.pathname.endsWith("/tenants")) {
      return Response.json({ id: "tenant-cancel-counts", slug: "t", name: "T", default_from: "A <a@x.bg>" });
    }
    if (u.pathname.endsWith("/email_jobs") && method === "GET") {
      if (jobsReadFails) return Response.json({ message: "db down" }, { status: 500 });
      if (u.searchParams.get("status") === "eq.pending" && u.searchParams.get("parent_id") === "is.null") {
        return Response.json([{ id: "j1", status: "pending", parent_id: null, sent_count: 0, failed_count: 0, send_at: new Date(0).toISOString(), updated_at: new Date(0).toISOString() }]);
      }
      return Response.json(processingRows);
    }
    return Response.json([]);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("heartbeat read-check inside the interval", () => {
  test("false for a canceled job, without a write", async () => {
    const beat = createHeartbeat(getSupabaseAdmin(), "j", 15_000, () => 5_000);
    expect(await beat()).toBe(false);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(calls[0].url.searchParams.get("status")).toBe("eq.processing");
  });

  test("true while the job is still processing", async () => {
    processingRows = [{ id: "j" }];
    const beat = createHeartbeat(getSupabaseAdmin(), "j", 15_000, () => 5_000);
    expect(await beat()).toBe(true);
  });

  test("a read error does not stop the send", async () => {
    jobsReadFails = true;
    const beat = createHeartbeat(getSupabaseAdmin(), "j", 15_000, () => 5_000);
    expect(await beat()).toBe(true);
  });
});

const job: EmailJob = {
  id: "job-1",
  tenant_id: "tenant-cancel-counts",
  idempotency_key: null,
  status: "processing",
  send_at: new Date().toISOString(),
  subject: "Hi",
  html: "<p>Hi</p>",
  recipients: ["a@x.bg", "b@x.bg"],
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

describe("stopped step", () => {
  test("writes counts only, never the status", async () => {
    // Heartbeat check sees a canceled job after the first chunk.
    const result = await processClaimedJob(job);
    expect(result.status).toBe("canceled");
    const patches = calls.filter(
      (c) => c.method === "PATCH" && c.url.pathname.endsWith("/email_jobs"),
    );
    expect(patches.length).toBe(1);
    expect(patches[0].body).toBeTruthy();
    expect(Object.keys(patches[0].body!).sort()).toEqual([
      "failed_count",
      "sent_count",
      "updated_at",
    ]);
    expect(patches[0].url.searchParams.get("status")).toBeNull();
  });
});

describe("processPendingJobs startedAt", () => {
  test("the budget is measured from the passed start", async () => {
    // Started an hour ago (e.g. after a slow campaign heal): the job found is left for the next drain.
    const late = await processPendingJobs(5, { startedAt: Date.now() - 3_600_000 });
    expect(late.skipped).toBe(1);
    expect(late.processed).toBe(0);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    // Default start (now): the job is attempted (claim PATCH goes out).
    await processPendingJobs(5, {});
    expect(calls.some((c) => c.method === "PATCH")).toBe(true);
  });
});
