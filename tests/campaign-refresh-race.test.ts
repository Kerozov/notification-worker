import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { refreshCampaignParent } from "../lib/jobs/campaign";

const originalFetch = globalThis.fetch;
const env = { SUPABASE_URL: process.env.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY };
const parentId = "11111111-1111-4111-8111-111111111111";
const tenant = "22222222-2222-4222-8222-222222222222";

beforeAll(() => {
  process.env.SUPABASE_URL = "https://test.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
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

const row = (over: Record<string, unknown>) => ({
  id: parentId, tenant_id: tenant, status: "processing", recipients: ["a@x.bg", "b@x.bg"],
  sent_count: 0, failed_count: 0, sent_at: null, created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z", kind: "campaign", parent_id: null, ...over,
});
const child = (over: Record<string, unknown>) => row({
  id: "33333333-3333-4333-8333-333333333333", kind: "send", parent_id: parentId, recipients: ["a@x.bg", "b@x.bg"], ...over,
});

/** Fake email_jobs: `current` is the parent row; `onPatch` can change it before the write. */
function fake(opts: { children: unknown[]; onPatch?: (attempt: number, state: { status: string }) => void }) {
  const state = { status: "processing" };
  const patches: { body: Record<string, unknown>; url: URL }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("email_deliveries")) return Response.json([]);
    if (init?.method === "PATCH") {
      patches.push({ body: JSON.parse(String(init.body)), url });
      opts.onPatch?.(patches.length, state);
      const wanted = url.searchParams.get("status")?.replace("eq.", "");
      if (wanted && wanted !== state.status) {
        return Response.json([]);
      }
      state.status = String(patches.at(-1)!.body.status);
      return Response.json([{ id: parentId }]);
    }
    if (url.searchParams.get("parent_id")) return Response.json(opts.children);
    return Response.json(row({ status: state.status }));
  }) as typeof fetch;
  return { state, patches };
}

test("a cancel landing between read and write is not overwritten", async () => {
  const { state, patches } = fake({
    children: [child({ status: "pending" })],
    onPatch: (attempt, s) => { if (attempt === 1) s.status = "canceled"; },
  });
  const result = await refreshCampaignParent(parentId);
  expect(patches.length).toBe(2);
  expect(patches[0].url.searchParams.get("status")).toBe("eq.processing");
  expect(patches[1].url.searchParams.get("status")).toBe("eq.canceled");
  expect(patches[1].body.status).toBe("canceled");
  expect(state.status).toBe("canceled");
  expect(result?.status).toBe("canceled");
});

test("gives up after 3 attempts and returns null when keepRow is false", async () => {
  const errors: unknown[][] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  try {
    const { patches } = fake({
      children: [child({ status: "pending" })],
      onPatch: (_attempt, s) => { s.status = s.status === "canceled" ? "processing" : "canceled"; },
    });
    expect(await refreshCampaignParent(parentId, false)).toBeNull();
    expect(patches.length).toBe(3);
    expect(errors.some((args) => String(args[0]).includes("refreshCampaignParent"))).toBe(true);
  } finally {
    console.error = origError;
  }
});
