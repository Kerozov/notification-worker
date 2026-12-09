import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { retryTemporaryFailures } from "../lib/jobs/retry";

const originalFetch = globalThis.fetch;
const keys = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "TRIGGER_SECRET_KEY"] as const;
const env = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
const jobId = "22222222-2222-4222-8222-222222222222";
const tenant = "manual-retry-stuck-tenant";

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

/** email_jobs reads give a send job, deliveries give one pending row, PATCH answers `patch`. */
function fake(status: string, patch: () => Response) {
  const patches: string[] = [];
  globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
    const url = String((input as { url?: string }).url ?? input);
    if (init?.method === "PATCH") {
      const u = decodeURIComponent(url);
      patches.push(u);
      // Only the reopen PATCH is answered; the claim PATCH finds nothing.
      return u.includes("status=in.(sent,failed)") ? patch() : Response.json([]);
    }
    if (url.includes("/email_deliveries")) {
      return Response.json([
        { id: 1, job_id: jobId, tenant_id: tenant, recipient: "a@example.com", status: "pending", error: null },
      ]);
    }
    return Response.json({ id: jobId, tenant_id: tenant, kind: "send", status, channel: "email" });
  }) as unknown as typeof fetch;
  return patches;
}

test("a sent job with a stuck pending row is reopened", async () => {
  const patches = fake("sent", () => Response.json({ id: jobId, parent_id: null }));
  await expect(retryTemporaryFailures(jobId)).resolves.toEqual({ queued: 1, jobs: 1 });
  const reopen = patches.find((u) => u.includes("/email_jobs"));
  expect(reopen).toContain("status=in.(sent,failed)");
});

test("a DB error on reopen reaches the caller", async () => {
  fake("sent", () => Response.json({ message: "boom" }, { status: 500 }));
  const log = spyOn(console, "error").mockImplementation(() => {});
  await expect(retryTemporaryFailures(jobId)).rejects.toThrow("reopenSendJob");
  log.mockRestore();
});

test("pending rows of a running job stay untouched", async () => {
  fake("pending", () => Response.json([]));
  await expect(retryTemporaryFailures(jobId)).resolves.toEqual({ queued: 0, jobs: 0 });
});
