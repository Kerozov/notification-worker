import { describe, expect, test } from "bun:test";
import { parseAdminReturnTo } from "../lib/admin/return-to";

describe("parseAdminReturnTo", () => {
  test("accepts admin paths and keeps the query", () => {
    expect(parseAdminReturnTo("/admin")?.pathname).toBe("/admin");
    const url = parseAdminReturnTo("/admin/jobs/abc?tab=recipients");
    expect(url?.pathname).toBe("/admin/jobs/abc");
    expect(url?.searchParams.get("tab")).toBe("recipients");
  });

  test.each([
    "/admin/..//evil.com",
    "/admin/../x",
    "/admin/%2e%2e//evil.com",
    "/admin//evil.com",
    "//evil.com",
    "/admin\\evil",
    "/admin/\\evil.com",
    "/administrator",
    "https://evil.com/admin/x",
    "/other",
    "",
  ])("rejects %s", (value: string) => {
    expect(parseAdminReturnTo(value)).toBeNull();
  });
});
