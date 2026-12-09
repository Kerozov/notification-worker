import { NextRequest, NextResponse } from "next/server";
import {
  adminSessionToken,
  getAdminCookieName,
  isAdminSecret,
} from "@/lib/auth/admin";

function loginRedirect(request: NextRequest, secret: string | null) {
  const response = NextResponse.redirect(new URL("/admin", request.url));
  const adminSecret = process.env.ADMIN_SECRET;

  if (adminSecret && isAdminSecret(secret, adminSecret)) {
    response.cookies.set(getAdminCookieName(), adminSessionToken(adminSecret), {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
    });
  }

  return response;
}

export async function GET(request: NextRequest) {
  return NextResponse.redirect(new URL("/admin", request.url));
}

export async function POST(request: NextRequest) {
  const form = await request.formData();
  return loginRedirect(request, String(form.get("secret") ?? ""));
}
