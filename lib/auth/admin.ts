import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";

const ADMIN_COOKIE = "admin_secret";
const SESSION_LABEL = "notification-worker-admin-v1";

export function getAdminCookieName(): string {
  return ADMIN_COOKIE;
}

/** What the cookie holds: HMAC-SHA256(secret, label) as hex - never the secret itself. */
export function adminSessionToken(secret: string): string {
  return createHmac("sha256", secret).update(SESSION_LABEL).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Constant-time check of a submitted secret; an unset or empty ADMIN_SECRET never matches. */
export function isAdminSecret(
  submitted: string | null | undefined,
  adminSecret: string | undefined = process.env.ADMIN_SECRET,
): boolean {
  if (!adminSecret || typeof submitted !== "string") {
    return false;
  }

  return safeEqual(adminSessionToken(submitted), adminSessionToken(adminSecret));
}

/** Constant-time check of the cookie value against the token of ADMIN_SECRET. */
export function isAdminSessionToken(
  value: string | null | undefined,
  adminSecret: string | undefined = process.env.ADMIN_SECRET,
): boolean {
  if (!adminSecret || !value) {
    return false;
  }

  return safeEqual(value, adminSessionToken(adminSecret));
}

export async function hasAdminSession(): Promise<boolean> {
  if (!process.env.ADMIN_SECRET) {
    return false;
  }

  const cookieStore = await cookies();
  return isAdminSessionToken(cookieStore.get(ADMIN_COOKIE)?.value);
}
