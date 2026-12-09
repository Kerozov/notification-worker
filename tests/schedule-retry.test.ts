import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { reopenSendJob, scheduleRetry } from "../lib/jobs/retry";

const originalFetch = globalThis.fetch;
const keys = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "TRIGGER_SECRET_KEY"] as const;
const env = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
const jobId = "11111111-1111-4111-8111-111111111111";

beforeAll(() => {
  process.env.SUPABASE_URL = "https://test.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
  delete process.env.TRIGGER_SECRET_KEY;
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

/** Every request answers `response`; the Supabase client sees the fake. */
function patchReturns(response: () => Response) {
  globalThis.fetch = (async () => response()) as unknown as typeof fetch;
}
const dbError = () => Response.json({ message: "boom" }, { status: 500 });

test("scheduleRetry throws when reopening hits a DB error", async () => {
  patchReturns(dbError);
  const log = spyOn(console, "error").mockImplementation(() => {});
  await expect(scheduleRetry(jobId, new Date())).rejects.toThrow(`reopenSendJob ${jobId}`);
  log.mockRestore();
});

test("scheduleRetry resolves when no row matched", async () => {
  patchReturns(() => Response.json([]));
  await expect(scheduleRetry(jobId, new Date())).resolves.toBeUndefined();
});

test("reopenSendJob without options still swallows a DB error", async () => {
  patchReturns(dbError);
  const log = spyOn(console, "error").mockImplementation(() => {});
  await expect(reopenSendJob(jobId)).resolves.toBe(false);
  log.mockRestore();
});
