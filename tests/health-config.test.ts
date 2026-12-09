import { afterEach, describe, expect, test } from "bun:test";
import { assessHealth, type HealthSnapshot } from "../lib/ops/health";

const empty: HealthSnapshot = {
  failed: [], stuck: [], overdue: [], retryable: [],
  lastCronRun: "2026-11-11T11:55:00.000Z", lastDrainRun: "2026-11-11T11:56:00.000Z",
};
const now = Date.parse("2026-11-11T12:00:00.000Z");
const saved = process.env.ZEPTOMAIL_WEBHOOK_SECRET;
afterEach(() => {
  if (saved === undefined) delete process.env.ZEPTOMAIL_WEBHOOK_SECRET;
  else process.env.ZEPTOMAIL_WEBHOOK_SECRET = saved;
});

describe("health config field", () => {
  test("reports whether webhook auth is set and never changes status or problems", () => {
    delete process.env.ZEPTOMAIL_WEBHOOK_SECRET;
    const off = assessHealth(empty, now);
    process.env.ZEPTOMAIL_WEBHOOK_SECRET = "secret";
    const on = assessHealth(empty, now);
    expect(off.config).toEqual({ zeptomailWebhookAuth: false });
    expect(on.config).toEqual({ zeptomailWebhookAuth: true });
    expect(off.status).toBe("ok");
    expect(on.status).toBe("ok");
    expect(off.problems).toEqual([]);
    expect(on.problems).toEqual([]);
  });
});
