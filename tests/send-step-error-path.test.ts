import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { EmailJob } from "@/lib/db/supabase";
import { processClaimedJob } from "@/lib/jobs/process";

const realFetch = globalThis.fetch;
const KEYS = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "ZEPTOMAIL_API_KEY",
  "TRIGGER_SECRET_KEY",
] as const;
const env = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

type Call = { method: string; url: URL; body: unknown };
let calls: Call[] = [];
/** Rows the email_deliveries GETs return; GETs after `readsOk` fail. */
let rows: Record<string, unknown>[] = [];
let readsOk = Infinity;
let reads = 0;
/** The first N email_deliveries upserts fail. */
let upsertFailures = 0;

beforeEach(() => {
  calls = [];
  rows = [];
  readsOk = Infinity;
  reads = 0;
  upsertFailures = 0;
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
      return Response.json({ id: "tenant-error-path", slug: "t", name: "T", default_from: "A <a@x.bg>" });
    }
    if (u.pathname.endsWith("/email_deliveries")) {
      if (method === "GET") {
        reads += 1;
        if (reads > readsOk) return Response.json({ message: "db down" }, { status: 500 });
        return Response.json(rows);
      }
      if (method === "POST" && upsertFailures > 0) {
        upsertFailures -= 1;
        return Response.json({ message: "db down" }, { status: 500 });
      }
      return Response.json([]);
    }
    if (u.pathname.endsWith("/email_jobs") && method === "PATCH") return Response.json([{ id: "job-1" }]);
    return Response.json([]);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const key of KEYS) {
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const job: EmailJob = {
  id: "job-1",
  tenant_id: "tenant-error-path",
  idempotency_key: null,
  status: "processing",
  send_at: new Date().toISOString(),
  subject: "Hi",
  html: "<p>Hi</p>",
  recipients: ["p@x.bg", "s@x.bg", "u1@x.bg", "u2@x.bg"],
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

const deliveryRows = [
  { id: "1", recipient: "p@x.bg", status: "pending", next_attempt_at: null },
  { id: "2", recipient: "s@x.bg", status: "sent", next_attempt_at: null },
];

const jobStatusPatches = () =>
  calls.filter(
    (c) =>
      c.method === "PATCH" &&
      c.url.pathname.endsWith("/email_jobs") &&
      (c.body as Record<string, unknown>)?.status !== undefined,
  );
const upserts = () =>
  calls.filter((c) => c.method === "POST" && c.url.pathname.endsWith("/email_deliveries"));

describe("send error path", () => {
  test("a read failure after a send error rejects and writes no status", async () => {
    rows = deliveryRows;
    readsOk = 1; // the send queue read; the catch block's read fails
    delete process.env.ZEPTOMAIL_API_KEY; // sendEmailBatch throws
    await expect(processClaimedJob(job)).rejects.toThrow("ZEPTOMAIL_API_KEY");
    expect(jobStatusPatches()).toEqual([]);
  });

  test("recipients without a row get pending rows and the job goes back to pending", async () => {
    rows = deliveryRows;
    delete process.env.ZEPTOMAIL_API_KEY;
    await processClaimedJob(job);
    const written = upserts().flatMap((c) =>
      (c.body as { recipient: string }[]).map((r) => r.recipient),
    );
    expect([...new Set(written)].sort()).toEqual(["u1@x.bg", "u2@x.bg"]);
    const patches = jobStatusPatches();
    expect(patches.length).toBe(1);
    expect((patches[0].body as Record<string, unknown>).status).toBe("pending");
  }, 15_000);

  test("chunk results that could not be recorded are recorded again in the catch block", async () => {
    rows = [{ id: "1", recipient: "p@x.bg", status: "pending", next_attempt_at: null }];
    upsertFailures = 4; // the onChunk write and its three retries
    const small: EmailJob = { ...job, recipients: ["p@x.bg"] };
    await processClaimedJob(small);
    const recordings = upserts().map((c) => c.body as { recipient: string; status: string }[]);
    expect(recordings.length).toBe(5);
    expect(recordings[4].map((r) => r.recipient)).toEqual(["p@x.bg"]);
    expect(recordings[4][0].status).toBe("sent");
  }, 20_000);
});
