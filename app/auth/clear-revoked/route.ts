import { NextRequest, NextResponse } from "next/server";
import { auth0 } from "@/lib/auth0";
import { isSessionRevokedByLogout } from "@/lib/authHelper";

export const dynamic = "force-dynamic";

function clearRevokedSessionCookies(response: NextResponse, request: NextRequest): NextResponse {
  const cookiesToClear = new Set<string>([
    "appSession",
    "__session",
    "__Host-appSession",
    "auth0.is.authenticated",
    "paayh_statement_cache",
    "paayh_active_tab",
    "paayh_edit_ad_id",
    "paayh_device_id",
    "paayh_fresh_login",
    "xea_session",
  ]);
  for (let i = 0; i <= 4; i++) {
    cookiesToClear.add(`appSession.${i}`);
    cookiesToClear.add(`appSession__${i}`);
    cookiesToClear.add(`__session.${i}`);
    cookiesToClear.add(`__session__${i}`);
    cookiesToClear.add(`__Host-appSession.${i}`);
  }
  for (const c of request.cookies.getAll()) {
    if (
      c.name.startsWith("appSession") ||
      c.name.startsWith("__session") ||
      c.name.startsWith("__Host-appSession") ||
      c.name.startsWith("__txn_")
    ) {
      cookiesToClear.add(c.name);
    }
  }
  for (const name of cookiesToClear) {
    response.cookies.set(name, "", {
      path: "/",
      maxAge: 0,
      expires: new Date(0),
      ...(name.startsWith("__Host-") ? { secure: true } : {}),
    });
  }
  response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  response.headers.set("Pragma", "no-cache");
  return response;
}

/**
 * Clears session cookies ONLY when the server confirms the current Auth0 cookie
 * has been revoked by logout (CSRF-safe: valid active sessions are never cleared).
 */
export async function GET(request: NextRequest) {
  let session: Awaited<ReturnType<typeof auth0.getSession>> = null;
  try {
    session = await auth0.getSession();
  } catch {
    return NextResponse.redirect(new URL("/login?error=auth_unavailable", request.url), 307);
  }

  const email = session?.user?.email?.toLowerCase().trim();
  if (!email) {
    return NextResponse.redirect(new URL("/", request.url), 307);
  }

  const loginAtRaw = (session?.user as Record<string, unknown> | undefined)?.loginAt;
  const loginAtMs =
    typeof loginAtRaw === "number" && Number.isFinite(loginAtRaw) ? loginAtRaw : undefined;
  const isRevoked = await isSessionRevokedByLogout(email, loginAtMs);

  if (!isRevoked) {
    // Do NOT clear an active session (protects against cross-site GET CSRF), and send to
    // /login?error=session_expired instead of / so transient Redis flips cannot loop.
    return NextResponse.redirect(new URL("/login?error=session_expired", request.url), 307);
  }

  const response = NextResponse.redirect(new URL("/", request.url), 307);
  return clearRevokedSessionCookies(response, request);
}
