import { NextRequest } from "next/server";
import {
  resolveTenantFromRequest,
  unauthorizedResponse,
} from "@/lib/auth/tenant";
import {
  deleteTenantHook,
  getTenantHook,
  saveTenantHook,
  validateHookToken,
  validateHookUrl,
} from "@/lib/events/hook";
import { BlockedHostError, HostLookupError } from "@/lib/net/ssrf";

/**
 * Where this client wants opens, clicks and bounces sent as they happen.
 * `POST { url, token }` registers (or replaces) the address; every push carries
 * `Authorization: Bearer <token>`. `GET` shows the address and the last result.
 */
export async function POST(request: NextRequest) {
  const tenant = await resolveTenantFromRequest(request);
  if (!tenant) return unauthorizedResponse();

  let body: { url?: unknown; token?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const url = validateHookUrl(body.url);
  const token = validateHookToken(body.token);
  if (!url) {
    return Response.json({ error: "url must be a public https address" }, { status: 400 });
  }
  if (!token) {
    return Response.json({ error: "token must be 24–300 URL-safe characters" }, { status: 400 });
  }

  try {
    await saveTenantHook(tenant.id, url, token);
    return Response.json({ ok: true, url });
  } catch (error) {
    if (error instanceof BlockedHostError) {
      return Response.json({ error: "Hook URL must point to a public internet host" }, { status: 400 });
    }
    if (error instanceof HostLookupError) {
      return Response.json({ error: "Hook URL host could not be resolved" }, { status: 400 });
    }
    console.error("hook save failed", error);
    return Response.json({ error: "Failed to save hook" }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  const tenant = await resolveTenantFromRequest(request);
  if (!tenant) return unauthorizedResponse();
  try {
    return Response.json({ hook: await getTenantHook(tenant.id) });
  } catch (error) {
    console.error("hook read failed", error);
    return Response.json({ error: "Failed to read hook" }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  const tenant = await resolveTenantFromRequest(request);
  if (!tenant) return unauthorizedResponse();
  try {
    await deleteTenantHook(tenant.id);
    return Response.json({ ok: true });
  } catch (error) {
    console.error("hook delete failed", error);
    return Response.json({ error: "Failed to delete hook" }, { status: 500 });
  }
}
