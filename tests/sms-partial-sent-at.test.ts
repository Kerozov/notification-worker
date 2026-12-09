import { afterAll, afterEach, expect, test } from "bun:test";

type Op = { table: string; action: string; payload?: Record<string, unknown> };
const ops: Op[] = [];
const DB_URL = "https://test.invalid";
const env = {
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
};
process.env.SUPABASE_URL = DB_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";

const { processClaimedSmsJob } = await import("../lib/jobs/process-sms");

const realFetch = globalThis.fetch;
const realConsoleError = console.error;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

afterAll(() => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realConsoleError;
  ops.length = 0;
});

test("sendSmsBatch throwing after accepted chunks still stamps sent_at", async () => {
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin !== DB_URL) return json({ id: "m1" });
    const table = url.pathname.replace("/rest/v1/", "");
    const method = init.method ?? "GET";
    ops.push({
      table,
      action: method === "PATCH" ? "update" : method === "POST" ? "insert" : "select",
      payload: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (table === "sms_deliveries") return json({ message: "db down" }, 400);
    const row =
      table === "tenants"
        ? { id: "t1", notifier_api_key: "k", default_sms_sender: null }
        : null;
    const accept = new Headers(init.headers).get("Accept") ?? "";
    return json(accept.includes("object+json") ? row : row ? [row] : []);
  }) as unknown as typeof fetch;
  // Recording the chunk fails, and the logger throwing makes sendSmsBatch throw.
  console.error = () => {
    throw new Error("log sink down");
  };

  const result = await processClaimedSmsJob({
    id: "job-1",
    tenant_id: "t1",
    status: "processing",
    body: "hi",
    recipients: ["+359888111111", "+359888222222"],
    sender: null,
    send_at: "2026-01-01T00:00:00Z",
    sent_count: 0,
    failed_count: 0,
    error: null,
    shorten_links: false,
  } as never);

  expect(result.status).toBe("partial");
  const final = ops.filter((o) => o.table === "sms_jobs" && o.action === "update").at(-1)!;
  expect(final.payload).toMatchObject({ status: "sent", sent_count: 2 });
  expect(typeof final.payload?.sent_at).toBe("string");
});
