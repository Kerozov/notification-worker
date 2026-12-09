import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest } from "next/server";

export function verifyInternalBearer(request: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET?.trim();

  if (!cronSecret) {
    return false;
  }

  const authHeader = request.headers.get("authorization");
  const token = authHeader?.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : null;

  if (!token) return false;

  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(token), digest(cronSecret));
}

export function internalUnauthorizedResponse() {
  return Response.json({ error: "Unauthorized" }, { status: 401 });
}
