import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { POST } from "../app/api/internal/drain/email/route";
import { closeStaleSmsForDrain } from "../lib/jobs/process-sms";

const originalFetch = globalThis.fetch;
const keys = ["CRON_SECRET", "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"] as const;
const env = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

beforeAll(() => {
  process.env.CRON_SECRET = "test-cron-secret-with-enough-length";
  process.env.SUPABASE_URL = "https://test.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const k of keys) {
    if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
  }
});

const request = (authorized = true) =>
  new NextRequest("https://worker.test/api/internal/drain/email", {
    method: "POST",
    headers: authorized ? { Authorization: `Bearer ${process.env.CRON_SECRET}` } : {},
  });

test("drain requires auth before touching the database", async () => {
  let called = false;
  globalThis.fetch = (async () => { called = true; return Response.json([]); }) as typeof fetch;
  expect((await POST(request(false))).status).toBe(401);
  expect(called).toBe(false);
});

test("drain response includes smsStaleClosed and keeps existing fields", async () => {
  globalThis.fetch = (async () => Response.json([])) as typeof fetch;
  const response = await POST(request());
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.smsStaleClosed).toBe(0);
  expect(body.channel).toBe("email");
  expect(body).toHaveProperty("healedCampaigns");
  expect(body).toHaveProperty("createdSendJobs");
});

test("stale SMS cleanup reports the closed count and never throws", async () => {
  expect(await closeStaleSmsForDrain(async () => ({ failed: 3, jobIds: ["a", "b", "c"] }))).toBe(3);
  const origError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    expect(await closeStaleSmsForDrain(async () => { throw new Error("db down"); })).toBe(0);
  } finally {
    console.error = origError;
  }
  expect(logged.length).toBe(1);
});
