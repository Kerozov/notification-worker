import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { normalizePhoneToE164 } from "../lib/validation/sms-job";
import {
  prepareNotifierMessageContent,
  sendNotifierMessages,
  shortenUrlsInContent,
} from "../lib/sms/notifier";
import { sendSmsBatch } from "../lib/sms/send";

type Op = {
  table: string;
  action: string;
  payload?: unknown;
  /** PostgREST query params, e.g. ["status", "eq.processing"]. */
  filters: Array<[string, string]>;
};

const ops: Op[] = [];
let handler: (op: Op) => { data?: unknown; error?: unknown; count?: number } =
  () => ({ data: null, error: null });

const DB_URL = "https://test.invalid";
const env = {
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
};
process.env.SUPABASE_URL = DB_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";

const { processClaimedSmsJob, failStaleSmsJobs, createSmsJob } = await import(
  "../lib/jobs/process-sms"
);

const realFetch = globalThis.fetch;

/** Supabase calls go to `handler`; everything else is Notifier. */
function install(notifier: () => Response) {
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin !== DB_URL) return notifier();

    const headers = new Headers(init.headers);
    const method = init.method ?? "GET";
    const op: Op = {
      table: url.pathname.replace("/rest/v1/", ""),
      action:
        method === "PATCH"
          ? "update"
          : method === "POST"
            ? (headers.get("Prefer") ?? "").includes("merge-duplicates")
              ? "upsert"
              : "insert"
            : "select",
      payload: init.body ? JSON.parse(String(init.body)) : undefined,
      filters: [...url.searchParams.entries()].filter(
        ([key]) => !["select", "order", "limit"].includes(key),
      ),
    };
    ops.push(op);

    const r = handler(op);
    if (r.error) {
      return json(r.error, 400);
    }
    const rows = r.data == null ? [] : Array.isArray(r.data) ? r.data : [r.data];
    const body = (headers.get("Accept") ?? "").includes("object+json")
      ? (rows[0] ?? null)
      : rows;
    return new Response(method === "HEAD" ? null : JSON.stringify(body), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        ...(r.count !== undefined ? { "Content-Range": `*/${r.count}` } : {}),
      },
    });
  }) as unknown as typeof fetch;
}

afterAll(() => {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
afterEach(() => {
  globalThis.fetch = realFetch;
  ops.length = 0;
  handler = () => ({ data: null, error: null });
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

describe("phone normalisation", () => {
  test("handles 00 prefix, (0) and trunk zero after +359", () => {
    expect(normalizePhoneToE164("00359888123456")).toBe("+359888123456");
    expect(normalizePhoneToE164("0035988 812 3456")).toBe("+359888123456");
    expect(normalizePhoneToE164("+359 (0)888123456")).toBe("+359888123456");
    expect(normalizePhoneToE164("+3590888123456")).toBe("+359888123456");
    expect(normalizePhoneToE164("3590888123456")).toBe("+359888123456");
  });

  test("existing formats still work", () => {
    expect(normalizePhoneToE164("0888-123-456")).toBe("+359888123456");
    expect(normalizePhoneToE164("+359 888 123 456")).toBe("+359888123456");
    expect(normalizePhoneToE164("359888123456")).toBe("+359888123456");
    expect(normalizePhoneToE164("888123456")).toBe("+359888123456");
    expect(normalizePhoneToE164("bad")).toBeNull();
  });
});

describe("Notifier calls", () => {
  test("POST /messages is not retried on 500", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return json({ error: "boom" }, 500);
    }) as unknown as typeof fetch;

    const [outcome] = await sendNotifierMessages("k", ["+359888111111"], "hi");
    expect(calls).toBe(1);
    expect(outcome.error).toBe("boom");
  });

  test("link shortening still retries on 500", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls < 2
        ? json({ error: "boom" }, 500)
        : json({ id: "l1", shortUrl: "https://s.bg/1" });
    }) as unknown as typeof fetch;

    const out = await shortenUrlsInContent("k", "see https://a.bg/x");
    expect(calls).toBe(2);
    expect(out).toBe("see https://s.bg/1");
  });

  test("every request carries a timeout signal", async () => {
    let signal: AbortSignal | null | undefined;
    globalThis.fetch = (async (_u: unknown, init: RequestInit) => {
      signal = init.signal;
      return json({ id: "m1" });
    }) as unknown as typeof fetch;

    await sendNotifierMessages("k", ["+359888111111"], "hi");
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  test("a dropped connection means delivery unknown, no retry", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new DOMException("timed out", "TimeoutError");
    }) as unknown as typeof fetch;

    const [outcome] = await sendNotifierMessages("k", ["+359888111111"], "hi");
    expect(calls).toBe(1);
    expect(outcome.error).toContain("delivery unknown");
  });

  test("2xx with empty or id-less body counts as sent with null id", async () => {
    globalThis.fetch = (async () =>
      new Response("", { status: 200 })) as unknown as typeof fetch;
    const [a] = await sendNotifierMessages("k", ["+359888111111"], "hi");
    expect(a.error).toBeUndefined();
    expect(a.message?.id).toBeNull();

    globalThis.fetch = (async () =>
      json({ ok: true })) as unknown as typeof fetch;
    const [b] = await sendNotifierMessages("k", ["+359888111111"], "hi");
    expect(b.message?.id).toBeNull();

    const result = await sendSmsBatch({
      apiKey: "k",
      body: "hi",
      recipients: ["+359888111111"],
      jobId: "j",
      shortenLinks: false,
    });
    expect(result.sent).toBe(1);
    expect(result.deliveries[0].providerMessageId).toBeUndefined();
  });

  test("sends exactly the trimmed text", async () => {
    expect(await prepareNotifierMessageContent("k", "  hello \n", false)).toBe(
      "hello",
    );
  });

  test("short links replace by position, not by substring", async () => {
    const cache = new Map([
      ["https://a.bg/x", "https://s.bg/1"],
      ["https://a.bg/x?y=1", "https://s.bg/2"],
    ]);
    const out = await shortenUrlsInContent(
      "k",
      "https://a.bg/x and https://a.bg/x?y=1",
      cache,
    );
    expect(out).toBe("https://s.bg/1 and https://s.bg/2");
  });
});

const baseJob = {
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
} as never;

const tenantRow = { id: "t1", notifier_api_key: "k", default_sms_sender: null };

describe("processClaimedSmsJob bookkeeping", () => {
  test("a failing deliveries write does not mark the job failed", async () => {
    install(() => json({ id: "m1" }));
    handler = (op) => {
      if (op.table === "tenants") return { data: tenantRow };
      if (op.table === "sms_deliveries")
        return { error: { message: "db down" } };
      return { data: null };
    };

    const result = await processClaimedSmsJob(baseJob);

    expect(result.status).toBe("sent");
    expect(result.sent).toBe(2);
    expect(result.errors?.[0]).toContain("not fully recorded");
    const final = ops.filter((o) => o.table === "sms_jobs").at(-1)!;
    expect(final.payload).toMatchObject({ status: "sent", sent_count: 2 });
    // 3 attempts for the chunk, then 3 more at the end.
    expect(ops.filter((o) => o.table === "sms_deliveries")).toHaveLength(6);
  });

  test("a failing final update is not ignored", async () => {
    install(() => json({ id: "m1" }));
    handler = (op) => {
      if (op.table === "tenants") return { data: tenantRow };
      if (op.table === "sms_jobs") return { error: { message: "db down" } };
      return { data: null };
    };

    await expect(processClaimedSmsJob(baseJob)).rejects.toThrow("db down");
  });
});

describe("failStaleSmsJobs", () => {
  test("closes stale processing jobs from recorded deliveries, never re-sends", async () => {
    let fetched = 0;
    install(() => {
      fetched++;
      return json({ id: "m" });
    });
    handler = (op) => {
      if (op.table === "sms_jobs" && op.action === "select")
        return { data: [{ id: "job-1" }] };
      if (op.table === "sms_deliveries") {
        const failed = op.filters.some(
          (f) => f[0] === "status" && f[1] === "eq.failed",
        );
        return { count: failed ? 1 : 3 };
      }
      return { data: { id: "job-1" } };
    };

    const result = await failStaleSmsJobs();

    expect(result.jobIds).toEqual(["job-1"]);
    const update = ops.find((o) => o.action === "update")!;
    expect(update.payload).toMatchObject({
      status: "failed",
      sent_count: 3,
      failed_count: 1,
    });
    expect(update.filters).toContainEqual(["status", "eq.processing"]);
    expect(fetched).toBe(0);
  });
});

describe("createSmsJob idempotency", () => {
  test("only invalid phones + duplicate key returns the existing job", async () => {
    const existing = { ...(baseJob as object), status: "failed" };
    install(() => json({}));
    handler = (op) => {
      if (op.action === "insert" && op.table === "sms_jobs")
        return { error: { code: "23505", message: "duplicate key" } };
      return { data: existing };
    };

    const { job, invalid } = await createSmsJob({
      tenantId: "t1",
      body: "hi",
      recipients: ["bad"],
      sendAt: new Date(),
      idempotencyKey: "k1",
    });

    expect(job.id).toBe("job-1");
    expect(invalid).toEqual(["bad"]);
  });

  test("updating an existing pending job also updates shorten_links", async () => {
    install(() => json({}));
    handler = (op) => {
      if (op.action === "insert" && op.table === "sms_jobs")
        return { error: { code: "23505", message: "duplicate key" } };
      return { data: { ...(baseJob as object), status: "pending" } };
    };

    await createSmsJob({
      tenantId: "t1",
      body: "hi",
      recipients: ["0888111111"],
      shortenLinks: false,
      sendAt: new Date(),
      idempotencyKey: "k1",
    });

    const update = ops.find(
      (o) => o.action === "update" && o.table === "sms_jobs",
    )!;
    expect(update.payload).toMatchObject({ shorten_links: false });
  });
});
