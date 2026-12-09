import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { processClaimedJob, refreshParentAfterStop } from "../lib/jobs/process";
import type { EmailJob } from "../lib/db/supabase";

const originalFetch = globalThis.fetch;
const env = { SUPABASE_URL: process.env.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY };
process.env.SUPABASE_URL = "https://test.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";

const jobId = "11111111-1111-4111-8111-111111111111";
const parentId = "22222222-2222-4222-8222-222222222222";
const tenantId = "33333333-3333-4333-8333-333333333333";

type Call = { method: string; url: URL; body: string };
let calls: Call[] = [];
let jobRow: Record<string, unknown> | null = null;

beforeEach(() => {
  calls = [];
  jobRow = null;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", url: new URL(String(url)), body: String(init?.body ?? "") };
    calls.push(call);
    const table = call.url.pathname.split("/").pop();
    const single = String(new Headers(init?.headers).get("accept")).includes("vnd.pgrst.object");
    if (table === "email_jobs" && call.url.searchParams.get("id") === `eq.${jobId}` && call.method === "GET") {
      return Response.json(jobRow);
    }
    return Response.json(single ? null : []);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

const parentTouched = () => calls.some((c) => c.url.pathname.endsWith("email_jobs") && c.url.searchParams.get("id") === `eq.${parentId}`);

test("a stopped pocket step refreshes the parent and starts nothing", async () => {
  await refreshParentAfterStop(parentId);
  expect(parentTouched()).toBe(true);
  expect(calls.every((c) => c.method === "GET")).toBe(true);
  calls = [];
  await refreshParentAfterStop(null);
  expect(calls.length).toBe(0);
});

test("failClaimed does not overwrite a job that is no longer processing", async () => {
  jobRow = { id: jobId, tenant_id: tenantId, status: "canceled", recipients: ["a@b.bg"], parent_id: parentId };
  const job = { id: jobId, tenant_id: tenantId, status: "processing", html: "<p>x</p>", subject: "s", recipients: ["a@b.bg"], parent_id: parentId } as unknown as EmailJob;
  const result = await processClaimedJob(job);
  const patches = calls.filter((c) => c.method === "PATCH" && c.url.pathname.endsWith("email_jobs"));
  expect(patches.length).toBe(1);
  expect(patches[0].url.searchParams.get("status")).toBe("eq.processing");
  expect(result.status).toBe("canceled");
  expect(result.failed).toBe(0);
  expect(parentTouched()).toBe(true);
});
