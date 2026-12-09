import { describe, expect, test } from "bun:test";
import {
  countStatuses,
  EMAIL_JOB_LIST_SELECT,
  EMAIL_JOB_LIST_SELECT_LEGACY,
  normalizeEmailListRow,
  withRecipientCount,
} from "../lib/admin/job-query";

describe("list select", () => {
  test("never loads html or the whole recipients list", () => {
    expect(EMAIL_JOB_LIST_SELECT).not.toMatch(/\bhtml\b/);
    expect(EMAIL_JOB_LIST_SELECT).not.toMatch(/(^|, )recipients\b/);
    expect(EMAIL_JOB_LIST_SELECT).toContain("recipient_count");
    expect(EMAIL_JOB_LIST_SELECT_LEGACY).not.toMatch(/\bhtml\b/);
  });
});

describe("normalizeEmailListRow", () => {
  test("new shape: count and path-selected preview", () => {
    const row = normalizeEmailListRow<Record<string, unknown>>({
      id: "a",
      recipient_count: 5000,
      r0: "a@x.bg",
      r1: "b@x.bg",
    });
    expect(row).toEqual({
      id: "a",
      recipient_count: 5000,
      recipient_preview: ["a@x.bg", "b@x.bg"],
    });
  });

  test("new shape with an empty job", () => {
    const row = normalizeEmailListRow<{ recipient_count: number; recipient_preview: string[] }>({
      recipient_count: 0,
      r0: null,
      r1: null,
    });
    expect(row.recipient_count).toBe(0);
    expect(row.recipient_preview).toEqual([]);
  });

  test("old shape: count and preview come from the recipients array", () => {
    const row = normalizeEmailListRow<Record<string, unknown>>({
      id: "a",
      recipients: ["a@x.bg", "b@x.bg", "c@x.bg"],
    });
    expect(row.recipient_count).toBe(3);
    expect(row.recipient_preview).toEqual(["a@x.bg", "b@x.bg"]);
    expect("recipients" in row).toBe(false);
  });
});

describe("withRecipientCount", () => {
  test("retries once with the old columns when recipient_count is missing", async () => {
    const seen: string[] = [];
    const result = await withRecipientCount(async (select) => {
      seen.push(select);
      return select === EMAIL_JOB_LIST_SELECT
        ? { error: { message: "Could not find a relationship between 'email_jobs' and 'recipient_count'" } }
        : { error: null, data: [1] };
    });
    expect(seen).toEqual([EMAIL_JOB_LIST_SELECT, EMAIL_JOB_LIST_SELECT_LEGACY]);
    expect(result.error).toBeNull();
  });

  test("does not retry other errors", async () => {
    let calls = 0;
    const result = await withRecipientCount(async () => {
      calls += 1;
      return { error: { message: "statement timeout" } };
    });
    expect(calls).toBe(1);
    expect(result.error?.message).toBe("statement timeout");
  });
});

describe("countStatuses", () => {
  test("counts every known status, zero when absent, ignores unknown", () => {
    const counts = countStatuses([
      { status: "sent" },
      { status: "sent" },
      { status: "failed" },
      { status: "weird" },
    ]);
    expect(counts.map((row) => row.status)).toEqual([
      "pending",
      "processing",
      "sent",
      "partial",
      "failed",
      "canceled",
    ]);
    expect(counts.find((row) => row.status === "sent")?.count).toBe(2);
    expect(counts.find((row) => row.status === "failed")?.count).toBe(1);
    expect(counts.find((row) => row.status === "pending")?.count).toBe(0);
  });
});
