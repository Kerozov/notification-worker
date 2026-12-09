import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as realStore from "@/lib/deliveries/store";
import * as realRetry from "@/lib/jobs/retry";
import * as realHook from "@/lib/events/hook";
import * as realNext from "next/server";

// Namespaces are live: copy them before mock.module replaces the originals.
const origStore = { ...realStore };
const origRetry = { ...realRetry };
const origHook = { ...realHook };
const origNext = { ...realNext };

const JOB = "11111111-1111-4111-8111-111111111111";

let markCalls: string[] = [];
let failFor = new Set<string>();
let scheduled: string[] = [];
let afterTasks: Array<() => unknown> = [];
let notified: unknown[][] = [];
let bounceOutcome: unknown = { outcome: "bounced" };
let deliveredResult: "changed" | "unchanged" = "changed";

let POST: typeof import("../app/api/webhooks/zeptomail/route").POST;

beforeAll(async () => {
  mock.module("@/lib/deliveries/store", () => ({
    ...origStore,
    markDeliveryBounced: async (jobId: string, recipient: string) => {
      markCalls.push(`bounced:${jobId}:${recipient}`);
      if (failFor.has(recipient)) throw new Error("db down");
      return bounceOutcome;
    },
    markDeliveryDelivered: async (jobId: string, recipient: string) => {
      markCalls.push(`delivered:${jobId}:${recipient}`);
      return deliveredResult;
    },
  }));
  mock.module("@/lib/jobs/retry", () => ({
    ...origRetry,
    scheduleRetry: async (jobId: string) => {
      scheduled.push(jobId);
    },
  }));
  mock.module("@/lib/events/hook", () => ({
    ...origHook,
    notifyDeliveryEvents: async (events: unknown[]) => {
      notified.push(events);
    },
  }));
  mock.module("next/server", () => ({
    ...origNext,
    after: (task: () => unknown) => {
      afterTasks.push(task);
    },
  }));
  ({ POST } = await import("../app/api/webhooks/zeptomail/route"));
});

afterAll(() => {
  mock.module("@/lib/deliveries/store", () => origStore);
  mock.module("@/lib/jobs/retry", () => origRetry);
  mock.module("@/lib/events/hook", () => origHook);
  mock.module("next/server", () => origNext);
});

const message = (ref: string | undefined, to: string) => ({
  email_info: { client_reference: ref, to: [{ email_address: { address: to } }] },
  event_data: [
    { object: "hardbounce", details: [{ reason: "x", diagnostic_message: "Host not reachable" }] },
  ],
});

const call = (
  eventName: string,
  messages: unknown[],
  key?: string,
) =>
  POST({
    nextUrl: { searchParams: new URLSearchParams(key ? { key } : {}) },
    text: async () => JSON.stringify({ event_name: [eventName], event_message: messages }),
  } as unknown as Parameters<typeof POST>[0]);

beforeEach(() => {
  markCalls = [];
  failFor = new Set();
  scheduled = [];
  afterTasks = [];
  notified = [];
  bounceOutcome = { outcome: "bounced" };
  deliveredResult = "changed";
  delete process.env.ZEPTOMAIL_WEBHOOK_SECRET;
});

describe("webhook auth", () => {
  test("a wrong or missing key is refused when the secret is set", async () => {
    process.env.ZEPTOMAIL_WEBHOOK_SECRET = "s3cret-value";
    expect((await call("hardbounce", [], "wrong")).status).toBe(401);
    expect((await call("hardbounce", [])).status).toBe(401);
    expect((await call("hardbounce", [], "s3cret-valuX")).status).toBe(401);
    expect((await call("hardbounce", [], "s3cret-value")).status).toBe(200);
  });

  test("without a secret the webhook still accepts (and warns once)", async () => {
    const warn = mock(() => {});
    const original = console.warn;
    console.warn = warn;
    try {
      expect((await call("hardbounce", [])).status).toBe(200);
      expect((await call("hardbounce", [])).status).toBe(200);
    } finally {
      console.warn = original;
    }
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

describe("one bad message does not stop the batch", () => {
  test("a non-uuid client_reference is skipped before any database call", async () => {
    const response = await call("hardbounce", [message("not-a-uuid", "a@b.bg")]);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.skippedNoJobId).toBe(1);
    expect(markCalls).toEqual([]);
  });

  test("a failing message is answered 500 only after the others ran, retries still scheduled", async () => {
    failFor.add("bad@b.bg");
    bounceOutcome = { outcome: "requeued", retryAt: new Date() };
    const spy = console.error;
    console.error = () => {};
    let response: Response;
    try {
      response = await call("hardbounce", [
        message(JOB, "ok1@b.bg"),
        message(JOB, "bad@b.bg"),
        message(JOB, "ok2@b.bg"),
      ]);
    } finally {
      console.error = spy;
    }
    expect(response.status).toBe(500);
    expect(markCalls.length).toBe(3);
    expect(scheduled).toEqual([JOB]);
  });
});

describe("tenant pushes", () => {
  test("go out after the response, and only for real changes", async () => {
    const changed = await call("delivered", [message(JOB, "a@b.bg")]);
    expect(changed.status).toBe(200);
    expect(notified.length).toBe(0);
    expect(afterTasks.length).toBe(1);
    await afterTasks[0]();
    expect((notified[0] as Array<{ type: string }>).map((e) => e.type)).toEqual([
      "delivered",
    ]);

    afterTasks = [];
    notified = [];
    deliveredResult = "unchanged";
    await call("delivered", [message(JOB, "a@b.bg")]);
    await afterTasks[0]();
    expect(notified[0]).toEqual([]);
  });
});
