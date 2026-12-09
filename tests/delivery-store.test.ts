import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as realSupabase from "@/lib/db/supabase";

const origSupabase = { ...realSupabase };

type Reply = { data?: unknown; error?: { code?: string; message: string } | null };

/** Every query returns the next queued reply; each call is recorded. */
let replies: Reply[] = [];
let calls: Array<{ table: string; steps: Array<[string, unknown[]]> }> = [];

function builder(table: string) {
  const entry = { table, steps: [] as Array<[string, unknown[]]> };
  calls.push(entry);
  const take = () => {
    const reply = replies.shift() ?? { data: null };
    return { data: reply.data ?? null, error: reply.error ?? null };
  };
  const proxy: Record<string, unknown> = {};
  for (const name of [
    "select",
    "update",
    "eq",
    "neq",
    "is",
    "in",
    "order",
    "range",
  ]) {
    proxy[name] = (...args: unknown[]) => {
      entry.steps.push([name, args]);
      return proxy;
    };
  }
  proxy.maybeSingle = async () => take();
  proxy.then = (resolve: (value: unknown) => unknown) => resolve(take());
  return proxy;
}

let store: typeof import("@/lib/deliveries/store");

beforeAll(async () => {
  mock.module("@/lib/db/supabase", () => ({
    ...origSupabase,
    getSupabaseAdmin: () => ({ from: builder }),
  }));
  store = await import("@/lib/deliveries/store");
});

afterAll(() => {
  mock.module("@/lib/db/supabase", () => origSupabase);
});

const row = (extra: Record<string, unknown> = {}) => ({
  id: "d1",
  status: "sent",
  sent_at: "2026-12-01T10:00:00Z",
  delivered_at: null,
  opened_at: null,
  clicked_at: null,
  complained_at: null,
  bounce_type: null,
  retry_count: 0,
  next_attempt_at: null,
  ...extra,
});

beforeEach(() => {
  replies = [];
  calls = [];
});


describe("markDeliveryOpened / Clicked", () => {
  test("a replayed open is no change and writes nothing", async () => {
    replies = [{ data: row({ status: "opened", opened_at: "x" }) }];
    expect(await store.markDeliveryOpened("j", "a@b.bg", "t")).toBe("unchanged");
    expect(calls.length).toBe(1);
  });

  test("an open on a complained row is no change", async () => {
    replies = [{ data: row({ status: "complained", complained_at: "x" }) }];
    expect(await store.markDeliveryOpened("j", "a@b.bg", "t")).toBe("unchanged");
  });

  test("a first open is a change; an unknown address is missing", async () => {
    replies = [{ data: row() }, { data: { id: "d1" } }];
    expect(await store.markDeliveryOpened("j", "a@b.bg", "t")).toBe("changed");
    replies = [{ data: null }];
    expect(await store.markDeliveryOpened("j", "a@b.bg", "t")).toBe("missing");
  });

  test("a repeated click is no change", async () => {
    replies = [{ data: row({ status: "clicked", clicked_at: "x" }) }];
    expect(await store.markDeliveryClicked("j", "a@b.bg", "t")).toBe("unchanged");
  });
});

describe("markDeliveryBounced", () => {
  test("a repeated hard bounce on a bounced row is ignored", async () => {
    replies = [{ data: row({ status: "bounced", bounce_type: "hard" }) }];
    const result = await store.markDeliveryBounced("j", "a@b.bg", "550 5.1.1 gone");
    expect(result).toEqual({ outcome: "ignored" });
    expect(calls.length).toBe(1);
  });

  test("the final write is guarded against a concurrent open or click", async () => {
    replies = [{ data: row() }, { data: { id: "d1" } }];
    const result = await store.markDeliveryBounced("j", "a@b.bg", "550 5.1.1 gone");
    expect(result).toEqual({ outcome: "bounced" });
    const guards = calls[1].steps
      .filter(([name]) => name === "is")
      .map(([, args]) => args[0]);
    expect(guards).toEqual(["opened_at", "clicked_at", "complained_at"]);
  });

  test("a soft bounce on a delivered row is ignored", async () => {
    replies = [{ data: row({ status: "delivered", delivered_at: "x" }) }];
    const result = await store.markDeliveryBounced("j", "a@b.bg", "mailbox full", "soft");
    expect(result).toEqual({ outcome: "ignored" });
    expect(calls.length).toBe(1);
    replies = [{ data: row({ status: "sent", delivered_at: "x" }) }];
    expect(await store.markDeliveryBounced("j", "a@b.bg", "full", "soft")).toEqual({
      outcome: "ignored",
    });
  });

  test("a replayed soft bounce is ignored", async () => {
    replies = [{ data: row({ status: "bounced", bounce_type: "soft" }) }];
    const result = await store.markDeliveryBounced("j", "a@b.bg", "mailbox full", "soft");
    expect(result).toEqual({ outcome: "ignored" });
    expect(calls.length).toBe(1);
  });

  test("a soft bounce write is guarded against a delivered event, a hard one is not", async () => {
    replies = [{ data: row() }, { data: { id: "d1" } }];
    await store.markDeliveryBounced("j", "a@b.bg", "mailbox full", "soft");
    expect(calls[0].steps.some(([n]) => n === "neq")).toBe(false);
    expect(calls[1].steps).toContainEqual(["neq", ["status", "delivered"]]);
    replies = [{ data: row() }, { data: { id: "d1" } }];
    calls = [];
    await store.markDeliveryBounced("j", "a@b.bg", "550 gone");
    expect(calls[1].steps.some(([n]) => n === "neq")).toBe(false);
  });

  test("a row already requeued reports the retry again, without a write", async () => {
    replies = [
      {
        data: row({
          status: "pending",
          retry_count: 1,
          next_attempt_at: "2026-12-09T10:00:00Z",
        }),
      },
    ];
    const result = await store.markDeliveryBounced("j", "a@b.bg", "Host not reachable");
    expect(result).toEqual({
      outcome: "requeued",
      retryAt: new Date("2026-12-09T10:00:00Z"),
    });
    expect(calls.length).toBe(1);
  });

  test("a pending row that was never retried is ignored", async () => {
    replies = [{ data: row({ status: "pending" }) }];
    expect(await store.markDeliveryBounced("j", "a@b.bg", "x")).toEqual({
      outcome: "ignored",
    });
    expect(calls.length).toBe(1);
  });

  test("zero rows written means no change", async () => {
    replies = [{ data: row() }, { data: null }];
    const result = await store.markDeliveryBounced("j", "a@b.bg", "550 5.1.1 gone");
    expect(result).toEqual({ outcome: "ignored" });
  });
});

describe("markDeliveryDelivered", () => {
  test("after an open it sets delivered_at and keeps the status", async () => {
    replies = [
      { data: row({ status: "opened", opened_at: "x" }) },
      { data: { id: "d1" } },
    ];
    expect(await store.markDeliveryDelivered("j", "a@b.bg", "T")).toBe("changed");
    const update = calls[1].steps.find(([name]) => name === "update")?.[1][0] as
      Record<string, unknown>;
    expect(update.delivered_at).toBe("T");
    expect("status" in update).toBe(false);
  });

  test("a replay is no change", async () => {
    replies = [{ data: row({ status: "delivered", delivered_at: "T" }) }];
    expect(await store.markDeliveryDelivered("j", "a@b.bg", "T")).toBe("unchanged");
    replies = [
      { data: row({ status: "opened", opened_at: "x", delivered_at: "T" }) },
    ];
    expect(await store.markDeliveryDelivered("j", "a@b.bg", "T")).toBe("unchanged");
    expect(calls.length).toBe(2);
  });

  test("a sent row becomes delivered", async () => {
    replies = [{ data: row() }, { data: { id: "d1" } }];
    expect(await store.markDeliveryDelivered("j", "a@b.bg", "T")).toBe("changed");
  });

  test("database errors throw", async () => {
    replies = [{ error: { message: "boom" } }];
    await expect(store.markDeliveryDelivered("j", "a@b.bg", "T")).rejects.toThrow("boom");
    replies = [{ data: row() }, { error: { message: "write failed" } }];
    await expect(store.markDeliveryDelivered("j", "a@b.bg", "T")).rejects.toThrow(
      "write failed",
    );
  });
});

describe("egress", () => {
  test("the webhook row read selects named columns, not *", async () => {
    replies = [{ data: row({ status: "opened", opened_at: "x" }) }];
    await store.markDeliveryOpened("j", "a@b.bg", "t");
    const select = calls[0].steps.find(([name]) => name === "select")?.[1][0];
    expect(select).not.toBe("*");
    expect(String(select)).toContain("opened_at");
  });

  test("the read falls back to * when a column is missing", async () => {
    replies = [
      { error: { code: "42703", message: "column next_attempt_at does not exist" } },
      { data: row({ status: "opened", opened_at: "x" }) },
    ];
    expect(await store.markDeliveryOpened("j", "a@b.bg", "t")).toBe("unchanged");
    expect(calls[1].steps.find(([name]) => name === "select")?.[1][0]).toBe("*");
  });

  test("getSendQueue selects only the queue columns", async () => {
    replies = [{ data: [{ id: "1", recipient: "a@b.bg", status: "pending", next_attempt_at: null }] }];
    const queue = await store.getSendQueue("j", "t", []);
    expect(queue.due).toEqual(["a@b.bg"]);
    const select = String(calls[0].steps.find(([name]) => name === "select")?.[1][0]);
    expect(select).toBe("id, recipient, status, next_attempt_at");
  });

  test("getDeliveriesForJob(s) read * unless columns are given", async () => {
    replies = [{ data: [] }, { data: [] }];
    await store.getDeliveriesForJob("j", "t");
    await store.getDeliveriesForJobs(["j"], "t", "recipient, status");
    expect(calls[0].steps.find(([name]) => name === "select")?.[1][0]).toBe("*");
    expect(calls[1].steps.find(([name]) => name === "select")?.[1][0]).toBe(
      "recipient, status",
    );
  });
});

describe("delivery stats RPC fallback", () => {
  test("only a missing function falls back to paging rows", async () => {
    const rpcReplies: Array<{ code?: string; message: string }> = [
      { code: "PGRST202", message: "Could not find the function" },
      { message: "canceling statement due to statement timeout" },
    ];
    mock.module("@/lib/db/supabase", () => ({
      ...origSupabase,
      getSupabaseAdmin: () => ({
        rpc: async () => ({ data: null, error: rpcReplies.shift() }),
        from: builder,
      }),
    }));
    const stats = await import("@/lib/deliveries/stats");
    replies = [{ data: [] }];
    expect((await stats.getDeliveryStatsByJobIds(["j"])).size).toBe(0);
    expect(calls.length).toBe(1);
    await expect(stats.getDeliveryStatsByJobIds(["j"])).rejects.toThrow("timeout");
    expect(calls.length).toBe(1);
  });
});
