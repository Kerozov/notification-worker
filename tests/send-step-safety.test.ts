import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { describeFetchError, sendEmailBatch } from "@/lib/email/send";
import {
  createHeartbeat,
  retryWithBackoff,
  updateJobIfProcessing,
} from "@/lib/jobs/process";
import { verifyInternalBearer } from "@/lib/internal-auth";

const realFetch = globalThis.fetch;
const realKey = process.env.ZEPTOMAIL_API_KEY;
const realSecret = process.env.CRON_SECRET;
let calls = 0;

beforeEach(() => {
  calls = 0;
  process.env.ZEPTOMAIL_API_KEY = "test-key";
  globalThis.fetch = (async () => {
    calls += 1;
    return Response.json({ request_id: `req-${calls}` });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.ZEPTOMAIL_API_KEY;
  else process.env.ZEPTOMAIL_API_KEY = realKey;
  if (realSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = realSecret;
});

const unsub = (n: number) => ({
  unsubscribe_url: `https://example.com/u?t=${n}`,
});
const input = {
  from: "News <news@example.com>",
  subject: "Hi",
  html: "<p>Hi</p>",
  clientReference: "job-1",
  recipients: ["a@x.bg", "b@x.bg", "c@x.bg"],
  // One request per recipient.
  merge: { "a@x.bg": unsub(1), "b@x.bg": unsub(2), "c@x.bg": unsub(3) },
};

describe("step deadline", () => {
  test("a passed deadline starts no request and leaves everyone unsent", async () => {
    const result = await sendEmailBatch({ ...input, deadlineAt: Date.now() - 1 });
    expect(calls).toBe(0);
    expect(result.deadlineHit).toBe(true);
    expect(result.unsent).toEqual(["a@x.bg", "b@x.bg", "c@x.bg"]);
    expect(result.deliveries).toEqual([]);
    expect(result.failed).toBe(0);
  });

  test("deadline reached after the first request leaves the rest unsent, not failed", async () => {
    let now = 0;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const result = await sendEmailBatch({
        ...input,
        deadlineAt: 1000,
        onChunk: async () => {
          now = 1000;
        },
      });
      expect(calls).toBe(1);
      expect(result.sent).toBe(1);
      expect(result.unsent).toEqual(["b@x.bg", "c@x.bg"]);
      expect(result.deadlineHit).toBe(true);
      expect(result.failed).toBe(0);
    } finally {
      Date.now = realNow;
    }
  });

  test("onChunk returning false stops further requests", async () => {
    const result = await sendEmailBatch({ ...input, onChunk: async () => false });
    expect(calls).toBe(1);
    expect(result.stopped).toBe(true);
    expect(result.unsent).toEqual(["b@x.bg", "c@x.bg"]);
  });
});

describe("describeFetchError", () => {
  const withCode = (code: string, message = "fetch failed") =>
    Object.assign(new Error(message), { cause: { code } });

  test("failures before the request was sent are 'not sent'", () => {
    for (const code of [
      "ECONNREFUSED",
      "ENOTFOUND",
      "EAI_AGAIN",
      "ENETUNREACH",
      "EHOSTUNREACH",
      "UND_ERR_CONNECT_TIMEOUT",
    ]) {
      expect(describeFetchError(withCode(code))).toStartWith(
        "ZeptoMail unreachable (not sent)",
      );
    }
  });

  test("resets, socket and body timeouts are 'delivery unknown'", () => {
    for (const code of [
      "ECONNRESET",
      "UND_ERR_SOCKET",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
    ]) {
      expect(describeFetchError(withCode(code))).toContain("delivery unknown");
    }
  });

  test("our own abort timeout is 'delivery unknown'", () => {
    const abort = new DOMException("The operation timed out.", "TimeoutError");
    const text = describeFetchError(abort);
    expect(text).toContain("delivery unknown");
    expect(text).toContain("TimeoutError");
  });

  test("a thrown fetch is recorded with that text", async () => {
    globalThis.fetch = (async () => {
      throw withCode("ECONNRESET", "socket hang up");
    }) as typeof fetch;
    const result = await sendEmailBatch({ ...input, recipients: ["a@x.bg"] });
    expect(result.failed).toBe(1);
    expect(result.deliveries[0].error).toBe(
      "ZeptoMail connection lost, delivery unknown (ECONNRESET): socket hang up",
    );
  });
});

type Chain = {
  update: (p: unknown) => Chain;
  eq: () => Chain;
  select: () => Promise<unknown>;
};
const fakeSupabase = (rows: { id: string }[], updates: unknown[] = []) => {
  const chain: Chain = {
    update: (p) => {
      updates.push(p);
      return chain;
    },
    eq: () => chain,
    select: async () => ({ data: rows, error: null }),
  };
  return { from: () => chain } as never;
};

describe("job touches", () => {
  test("updateJobIfProcessing is false when no row matched", async () => {
    expect(await updateJobIfProcessing(fakeSupabase([]), "j", {})).toBe(false);
    expect(await updateJobIfProcessing(fakeSupabase([{ id: "j" }]), "j", {})).toBe(true);
  });

  test("heartbeat touches at most every interval and reports a lost job", async () => {
    let now = 0;
    const updates: unknown[] = [];
    const beat = createHeartbeat(fakeSupabase([], updates), "j", 15_000, () => now);
    now = 5_000;
    expect(await beat()).toBe(true);
    expect(updates.length).toBe(0);
    now = 15_000;
    expect(await beat()).toBe(false);
    expect(updates.length).toBe(1);
  });

  test("a heartbeat that matches no row stops sendEmailBatch", async () => {
    const beat = createHeartbeat(fakeSupabase([]), "j", 0);
    const result = await sendEmailBatch({ ...input, onChunk: () => beat() });
    expect(calls).toBe(1);
    expect(result.stopped).toBe(true);
  });
});

describe("retryWithBackoff", () => {
  test("retries 3 times, then throws", async () => {
    let tries = 0;
    await expect(
      retryWithBackoff(async () => {
        tries += 1;
        throw new Error("db down");
      }, [1, 1, 1]),
    ).rejects.toThrow("db down");
    expect(tries).toBe(4);
  });

  test("returns once an attempt works", async () => {
    let tries = 0;
    const value = await retryWithBackoff(async () => {
      tries += 1;
      if (tries < 3) throw new Error("x");
      return "ok";
    }, [1, 1, 1]);
    expect(value).toBe("ok");
    expect(tries).toBe(3);
  });
});

describe("verifyInternalBearer", () => {
  const req = (auth?: string) =>
    new NextRequest("http://localhost/x", {
      method: "POST",
      headers: auth ? { authorization: auth } : {},
    });

  test("accepts the secret, also with surrounding whitespace", () => {
    process.env.CRON_SECRET = "s3cret";
    expect(verifyInternalBearer(req("Bearer s3cret"))).toBe(true);
    process.env.CRON_SECRET = "s3cret \n";
    expect(verifyInternalBearer(req("Bearer s3cret"))).toBe(true);
    expect(verifyInternalBearer(req("Bearer  s3cret "))).toBe(true);
  });

  test("rejects others, missing header and an unset or empty secret", () => {
    process.env.CRON_SECRET = "s3cret";
    expect(verifyInternalBearer(req("Bearer nope"))).toBe(false);
    expect(verifyInternalBearer(req("Bearer s3cre"))).toBe(false);
    expect(verifyInternalBearer(req())).toBe(false);
    process.env.CRON_SECRET = "  ";
    expect(verifyInternalBearer(req("Bearer "))).toBe(false);
    delete process.env.CRON_SECRET;
    expect(verifyInternalBearer(req("Bearer undefined"))).toBe(false);
  });
});
