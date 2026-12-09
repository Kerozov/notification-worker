import { afterAll, expect, test } from "bun:test";
import { getDeliveriesForJobsNarrow } from "../lib/deliveries/store";
import { readOrFallback } from "../lib/deliveries/safe-read";

const originalFetch = globalThis.fetch;
const env = { SUPABASE_URL: process.env.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY };
process.env.SUPABASE_URL = "https://test.invalid";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

const job = "11111111-1111-4111-8111-111111111111";

test("narrow read retries once with * when a column is missing", async () => {
  const selects: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    const select = new URL(String(url)).searchParams.get("select") ?? "";
    selects.push(select);
    if (select !== "*") {
      return Response.json({ code: "42703", message: "column email_deliveries.bounce_type does not exist" }, { status: 400 });
    }
    return Response.json([{ id: "1", recipient: "a@x.bg" }]);
  }) as typeof fetch;
  const rows = await getDeliveriesForJobsNarrow([job], "t1", "id, recipient, bounce_type");
  expect(rows.map((r) => r.recipient)).toEqual(["a@x.bg"]);
  expect(selects.length).toBe(2);
  expect(selects[1]).toBe("*");
});

test("narrow read does not retry on other errors", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return Response.json({ message: "boom" }, { status: 500 });
  }) as typeof fetch;
  await expect(getDeliveriesForJobsNarrow([job], "t1", "id, recipient")).rejects.toThrow("boom");
  expect(calls).toBe(1);
});

test("readOrFallback returns the fallback on error and the value otherwise", async () => {
  const log = console.error;
  console.error = () => {};
  try {
    expect(await readOrFallback(async () => 1, 0, "x")).toEqual({ value: 1, failed: false });
    expect(await readOrFallback(async () => { throw new Error("db"); }, 0, "x")).toEqual({ value: 0, failed: true });
  } finally {
    console.error = log;
  }
});
