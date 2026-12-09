import { describe, expect, test } from "bun:test";
import {
  adminSessionToken,
  isAdminSecret,
  isAdminSessionToken,
} from "../lib/auth/admin";

describe("admin session token", () => {
  test("is a stable 64-char hex HMAC, not the secret", () => {
    const token = adminSessionToken("s3cret");
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(token).toBe(adminSessionToken("s3cret"));
    expect(token).not.toContain("s3cret");
    expect(adminSessionToken("other")).not.toBe(token);
  });

  test("cookie value is accepted only for the same secret", () => {
    const token = adminSessionToken("s3cret");
    expect(isAdminSessionToken(token, "s3cret")).toBe(true);
    expect(isAdminSessionToken(token, "other")).toBe(false);
    expect(isAdminSessionToken("s3cret", "s3cret")).toBe(false);
    expect(isAdminSessionToken(token.slice(1), "s3cret")).toBe(false);
  });

  test("an unset or empty ADMIN_SECRET denies everything", () => {
    expect(isAdminSecret("", "")).toBe(false);
    expect(isAdminSecret("x", "")).toBe(false);
    expect(isAdminSecret("x", undefined)).toBe(false);
    expect(isAdminSessionToken(adminSessionToken(""), "")).toBe(false);
    expect(isAdminSessionToken("", "s3cret")).toBe(false);
    expect(isAdminSessionToken(null, "s3cret")).toBe(false);
  });

  test("submitted secret compares exactly", () => {
    expect(isAdminSecret("s3cret", "s3cret")).toBe(true);
    expect(isAdminSecret("s3cre", "s3cret")).toBe(false);
    expect(isAdminSecret("s3cret!", "s3cret")).toBe(false);
    expect(isAdminSecret(null, "s3cret")).toBe(false);
  });
});
