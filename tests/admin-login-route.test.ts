import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { GET, POST } from "../app/api/admin/login/route";

const env = process.env as Record<string, string | undefined>;
let savedSecret: string | undefined;
let savedNodeEnv: string | undefined;

beforeEach(() => {
  savedSecret = env.ADMIN_SECRET;
  savedNodeEnv = env.NODE_ENV;
  env.ADMIN_SECRET = "s3cret";
  env.NODE_ENV = "production";
});

afterEach(() => {
  if (savedSecret === undefined) delete env.ADMIN_SECRET;
  else env.ADMIN_SECRET = savedSecret;
  env.NODE_ENV = savedNodeEnv;
});

function post(secret: string) {
  const body = new URLSearchParams({ secret });
  return POST(
    new NextRequest("http://localhost/api/admin/login", {
      method: "POST",
      body,
    }),
  );
}

describe("admin login route", () => {
  test("GET with the correct secret redirects and sets no cookie", async () => {
    const res = await GET(
      new NextRequest("http://localhost/api/admin/login?secret=s3cret"),
    );
    expect(res.headers.get("location")).toBe("http://localhost/admin");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("POST with the correct secret sets a 30-day admin cookie", async () => {
    const res = await post("s3cret");
    expect(res.headers.get("location")).toBe("http://localhost/admin");
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("admin_secret=");
    expect(cookie).toContain("Max-Age=2592000");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=lax");
  });

  test("POST with a wrong secret sets no cookie", async () => {
    const res = await post("nope");
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});
