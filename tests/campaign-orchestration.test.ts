import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

/**
 * Campaign orchestration against a tiny in-memory Supabase: cancel with a
 * live pocket, keyless pockets that cannot be created twice, heal, recipient
 * removal, reschedule order, drain paging, malformed ids.
 */

type Row = Record<string, unknown>;
type Call = {
  table: string;
  op: "select" | "insert" | "update" | "delete";
  filters: Array<[string, unknown[]]>;
  payload?: unknown;
  single: boolean;
};

const db: Record<string, Row[]> = { email_jobs: [], email_deliveries: [] };
const log: Call[] = [];
let nextId = 1;
let onSelect: ((call: Call) => void) | null = null;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function matches(row: Row, filters: Call["filters"]): boolean {
  return filters.every(([name, args]) => {
    const [col, value] = args as [string, unknown, unknown];
    if (name === "eq") return row[col] === value;
    if (name === "in") return (value as unknown[]).includes(row[col]);
    if (name === "lt") return String(row[col]) < String(value);
    if (name === "lte") return String(row[col]) <= String(value);
    if (name === "gte") return String(row[col]) >= String(value);
    if (name === "is") return (row[col] ?? null) === value;
    if (name === "not") return (row[col] ?? null) !== null;
    return true;
  });
}

function run(call: Call) {
  const rows = (db[call.table] ??= []);
  let out: Row[];
  if (call.op === "insert") {
    const list = (Array.isArray(call.payload) ? call.payload : [call.payload]) as Row[];
    const keys = new Set(
      rows.filter((r) => r.idempotency_key).map((r) => `${r.tenant_id}|${r.idempotency_key}`),
    );
    for (const item of list) {
      const key = item.idempotency_key ? `${item.tenant_id}|${item.idempotency_key}` : null;
      if (key && keys.has(key)) {
        return { data: null, error: { code: "23505", message: "duplicate key value" } };
      }
      if (key) keys.add(key);
    }
    const now = new Date().toISOString();
    out = list.map((item) => {
      const row: Row = {
        id: uuid(nextId++),
        sent_count: 0,
        failed_count: 0,
        created_at: now,
        updated_at: now,
        ...item,
      };
      rows.push(row);
      return row;
    });
  } else {
    out = rows.filter((row) => matches(row, call.filters));
    if (call.op === "update") {
      for (const row of out) Object.assign(row, call.payload);
    } else if (call.op === "delete") {
      db[call.table] = rows.filter((row) => !out.includes(row));
    } else {
      const orders = call.filters.filter(([n]) => n === "order");
      out = [...out].sort((a, b) => {
        for (const [, args] of orders) {
          const [col, opts] = args as [string, { ascending: boolean }];
          const x = String(a[col]);
          const y = String(b[col]);
          if (x !== y) return (x < y ? -1 : 1) * (opts.ascending ? 1 : -1);
        }
        return 0;
      });
      const range = call.filters.find(([n]) => n === "range");
      if (range) out = out.slice(range[1][0] as number, (range[1][1] as number) + 1);
      const limit = call.filters.find(([n]) => n === "limit");
      if (limit) out = out.slice(0, limit[1][0] as number);
      onSelect?.(call);
    }
  }
  return {
    data: call.single ? (out[0] ?? null) : out.map((row) => ({ ...row })),
    error: null,
  };
}

function builder(table: string) {
  const call: Call = { table, op: "select", filters: [], single: false };
  const proxy: unknown = new Proxy(
    {},
    {
      get(_, prop: string) {
        if (prop === "then") {
          return (resolve: (v: unknown) => void) => resolve(run(call));
        }
        return (...args: unknown[]) => {
          if (prop === "insert" || prop === "update" || prop === "delete") {
            call.op = prop;
            call.payload = args[0];
            log.push(call);
          } else if (prop === "maybeSingle" || prop === "single") {
            call.single = true;
          } else if (prop !== "select") {
            call.filters.push([prop, args]);
          }
          return proxy;
        };
      },
    },
  );
  return proxy;
}

const real = await import("@/lib/db/supabase");
// Module mocks outlive the file: outside these tests the real client is used.
const origSupabase = { ...real };
const realClient = real.getSupabaseAdmin;
let fake = false;
mock.module("@/lib/db/supabase", () => ({
  ...real,
  getSupabaseAdmin: () =>
    fake ? { from: (table: string) => builder(table) } : realClient(),
}));
afterEach(() => {
  fake = false;
});
afterAll(() => {
  mock.module("@/lib/db/supabase", () => origSupabase);
});

const campaign = await import("@/lib/jobs/campaign");
const { findDrainJobs } = await import("@/lib/jobs/drain");
const { reschedulePendingJob } = await import("@/lib/jobs/reschedule");

const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const TENANT = "tenant-1";

function addJob(extra: Row): Row {
  const row: Row = {
    id: uuid(nextId++),
    tenant_id: TENANT,
    idempotency_key: null,
    status: "pending",
    send_at: ago(60 * MIN),
    subject: "s",
    html: "",
    recipients: [],
    from_email: null,
    reply_to: null,
    sent_count: 0,
    failed_count: 0,
    error: null,
    created_at: ago(60 * MIN),
    updated_at: ago(60 * MIN),
    sent_at: null,
    attachments: [],
    merge: {},
    kind: "send",
    parent_id: null,
    ...extra,
  };
  db.email_jobs.push(row);
  return row;
}

const addDelivery = (job: Row, recipient: string, status = "pending") => {
  const row: Row = {
    id: uuid(nextId++),
    job_id: job.id,
    tenant_id: TENANT,
    recipient,
    status,
  };
  db.email_deliveries.push(row);
  return row;
};

const byId = (id: unknown) => db.email_jobs.find((row) => row.id === id)!;

beforeEach(() => {
  fake = true;
  db.email_jobs = [];
  db.email_deliveries = [];
  log.length = 0;
  onSelect = null;
});

describe("pocket keys without a parent key", () => {
  test("derive from the parent id; keyed parents are unchanged", () => {
    expect(campaign.childIdempotencyKey(null, 2, "p1")).toBe("campaign:p1~2");
    expect(campaign.childIdempotencyKey("camp-a", 2, "p1")).toBe("camp-a~2");
    expect(campaign.childIdempotencyKey(null, 2)).toBeNull();
    expect(campaign.nextChildChunkIndex([{ idempotency_key: "campaign:p1~4" }])).toBe(5);
  });

  test("two creators of the same pockets never duplicate an address", async () => {
    const emails = Array.from({ length: 600 }, (_, i) => `u${i}@x.bg`);
    const parent = addJob({ kind: "campaign", recipients: emails });
    const input = {
      tenantId: TENANT,
      subject: "s",
      html: "<p>x</p>",
      valid: emails,
      merge: {},
      sendAt: new Date(),
    };
    const job = real.asEmailJob(parent);
    await Promise.all([
      campaign.createMissingChildren(job, input, async () => {}),
      campaign.createMissingChildren(job, input, async () => {}),
    ]);
    const pockets = db.email_jobs.filter((row) => row.parent_id === job.id);
    const all = pockets.flatMap((row) => row.recipients as string[]);
    expect(all.length).toBe(600);
    expect(new Set(all).size).toBe(600);
    expect(
      pockets.every((row) => String(row.idempotency_key).startsWith(`campaign:${job.id}~`)),
    ).toBe(true);
  });
});

describe("cancelling a campaign", () => {
  test("a pocket that is sending right now is cancelled too, with its pending rows", async () => {
    const parent = addJob({
      kind: "campaign",
      status: "processing",
      recipients: ["a@x.bg", "b@x.bg", "c@x.bg"],
    });
    const live = addJob({
      parent_id: parent.id,
      status: "processing",
      recipients: ["a@x.bg", "b@x.bg"],
      sent_count: 1,
      updated_at: ago(5_000),
    });
    const waiting = addJob({ parent_id: parent.id, recipients: ["c@x.bg"] });
    addDelivery(live, "a@x.bg", "sent");
    addDelivery(live, "b@x.bg");
    addDelivery(waiting, "c@x.bg");

    const result = await campaign.cancelEmailJob(String(parent.id), TENANT);

    expect(byId(live.id).status).toBe("canceled");
    expect(byId(waiting.id).status).toBe("canceled");
    expect(db.email_deliveries.map((row) => row.status)).toEqual(["sent", "canceled", "canceled"]);
    // The live pocket is cancelled only while it is still processing.
    const liveUpdate = log.find(
      (call) =>
        call.table === "email_jobs" &&
        (call.payload as Row).status === "canceled" &&
        call.filters.some(([n, a]) => n === "eq" && a[0] === "id" && a[1] === live.id),
    )!;
    expect(liveUpdate.filters).toContainEqual(["eq", ["status", "processing"]]);
    // The response shows the combined status, not the stale one.
    expect(result?.status).toBe("canceled");
    expect(byId(parent.id).status).toBe("canceled");
  });

  test("a standalone job that started sending stays non-cancelable", async () => {
    const job = addJob({ status: "pending", sent_count: 3, recipients: ["a@x.bg"] });
    expect(await campaign.cancelEmailJob(String(job.id), TENANT)).toBeNull();
    expect(byId(job.id).status).toBe("pending");
  });

  test("a malformed id is no job, not a database error", async () => {
    expect(await campaign.cancelEmailJob("not-a-uuid", TENANT)).toBeNull();
    expect(await campaign.removeRecipientsFromJob(TENANT, "nope", ["a@x.bg"])).toBeNull();
    expect(await campaign.replaceRecipientInJob(TENANT, "nope", "a@x.bg", "b@x.bg")).toBeNull();
  });
});

describe("healOpenCampaigns", () => {
  test("leaves a parent alone while its creator may still be adding pockets", async () => {
    addJob({
      kind: "campaign",
      status: "pending",
      recipients: ["a@x.bg"],
      created_at: ago(20_000),
      send_at: ago(20_000),
    });
    const healed = await campaign.healOpenCampaigns(10);
    expect(healed).toEqual({ campaigns: 0, created: 0 });
    expect(db.email_jobs.length).toBe(1);
  });

  test("closes a parent left open after all its pockets finished", async () => {
    const parent = addJob({
      kind: "campaign",
      status: "processing",
      recipients: ["a@x.bg", "b@x.bg"],
      created_at: ago(30 * MIN),
    });
    addJob({
      parent_id: parent.id,
      status: "sent",
      recipients: ["a@x.bg"],
      sent_count: 1,
      sent_at: ago(MIN),
    });
    addJob({
      parent_id: parent.id,
      status: "sent",
      recipients: ["b@x.bg"],
      sent_count: 1,
      sent_at: ago(MIN),
    });

    await campaign.healOpenCampaigns(10);
    expect(byId(parent.id).status).toBe("sent");
    expect(byId(parent.id).sent_count).toBe(2);
  });
});

describe("removing recipients from a campaign", () => {
  test("says which addresses it could not remove", async () => {
    const parent = addJob({
      kind: "campaign",
      status: "pending",
      recipients: ["a@x.bg", "b@x.bg", "c@x.bg"],
    });
    addJob({ parent_id: parent.id, status: "pending", recipients: ["a@x.bg"] });
    addJob({ parent_id: parent.id, status: "processing", recipients: ["b@x.bg"], sent_count: 1 });
    const report = { notRemoved: [] as string[] };

    const job = await campaign.removeRecipientsFromJob(
      TENANT,
      String(parent.id),
      ["A@x.bg", "b@x.bg", "c@x.bg", "gone@x.bg"],
      report,
    );

    expect(report.notRemoved.sort()).toEqual(["b@x.bg", "c@x.bg"]);
    expect(job?.recipients).toEqual(["b@x.bg", "c@x.bg"]);
  });
});

describe("reschedule", () => {
  test("a job that started in between leaves its addresses at their time", async () => {
    const job = addJob({ recipients: ["a@x.bg"], send_at: ago(-60 * MIN) });
    const delivery = addDelivery(job, "a@x.bg");
    delivery.next_attempt_at = "OLD";
    // Read as pending, then it starts before the write.
    onSelect = () => {
      job.status = "processing";
      job.sent_count = 1;
      onSelect = null;
    };

    const result = await reschedulePendingJob(
      TENANT,
      String(job.id),
      new Date(Date.now() + 3600_000),
    );

    expect(result.outcome).toBe("not_pending");
    expect(db.email_deliveries[0].next_attempt_at).toBe("OLD");
  });
});

describe("findDrainJobs", () => {
  test("a lost standalone email is not hidden by a big campaign's pockets", async () => {
    const big = addJob({ kind: "campaign", status: "processing" });
    for (let i = 0; i < 250; i++) {
      addJob({ parent_id: big.id, send_at: ago(3 * 60 * MIN), updated_at: ago(3 * 60 * MIN) });
    }
    const lost = addJob({ send_at: ago(30 * MIN), updated_at: ago(30 * MIN) });

    const ids = await findDrainJobs({ limit: 30, windowMs: null });
    expect(ids).toContain(lost.id as string);
  });

  test("pages past the first pockets to reach another campaign", async () => {
    const a = addJob({ kind: "campaign", status: "processing" });
    const b = addJob({ kind: "campaign", status: "processing" });
    for (let i = 0; i < 250; i++) {
      addJob({ parent_id: a.id, send_at: ago(3 * 60 * MIN), updated_at: ago(3 * 60 * MIN) });
    }
    const other = addJob({ parent_id: b.id, send_at: ago(60 * MIN), updated_at: ago(60 * MIN) });

    const ids = await findDrainJobs({ limit: 2, windowMs: null });
    expect(ids).toContain(other.id as string);
    expect(ids.length).toBe(2);
  });
});
