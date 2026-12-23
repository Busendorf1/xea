import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import {
  getAuthenticatedEmail,
  invalidateAuthStatusCache,
  revokeUserTokensLocally,
} from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { revokeAuth0SessionsByEmail } from "@/lib/security/auth0Management";

export const dynamic = "force-dynamic";

function isExplicitSameOriginHeader(headerValue: string | null, allowedOrigins: Set<string>): boolean {
  if (!headerValue) return false;
  try {
    return allowedOrigins.has(new URL(headerValue).origin);
  } catch {
    return false;
  }
}

function isAuthorizedLogoutOrigin(req: NextRequest, baseUrl: string): boolean {
  // Native mobile clients with explicit Bearer Authorization header are exempt from browser CSRF origin checks
  const authHeader = req.headers.get("authorization") || "";
  if (authHeader.startsWith("Bearer ") && authHeader.length > 10) {
    return true;
  }

  const allowedOrigins = new Set<string>();
  for (const candidate of [baseUrl, req.nextUrl?.origin, process.env.APP_BASE_URL, process.env.AUTH0_BASE_URL, process.env.NEXT_PUBLIC_BASE_URL]) {
    if (candidate) {
      try {
        allowedOrigins.add(new URL(candidate).origin);
      } catch {}
    }
  }

  const secFetchSite = (req.headers.get("sec-fetch-site") || "").toLowerCase().trim();
  const originHeader = req.headers.get("origin");
  const refererHeader = req.headers.get("referer");

  // Explicitly reject cross-site browser requests (including <a rel="noreferrer"> which strips Referer but sets Sec-Fetch-Site: cross-site)
  if (secFetchSite === "cross-site") {
    return false;
  }

  if (originHeader) {
    return isExplicitSameOriginHeader(originHeader, allowedOrigins);
  }
  if (refererHeader) {
    return isExplicitSameOriginHeader(refererHeader, allowedOrigins);
  }
  if (secFetchSite === "same-origin" || secFetchSite === "none") {
    return true;
  }

  // For state-changing POST without Bearer and with session cookies (including chunked Auth0 v4 cookies),
  // require an explicit same-origin header
  const hasSessionCookie = req.cookies.getAll().some(
    (c) =>
      Boolean(c.value) &&
      (c.name === "appSession" ||
        c.name.startsWith("appSession.") ||
        c.name.startsWith("appSession__") ||
        c.name === "__session" ||
        c.name.startsWith("__session.") ||
        c.name.startsWith("__session__") ||
        c.name === "__Host-appSession" ||
        c.name.startsWith("__Host-appSession.") ||
        c.name.startsWith("__Host-appSession__"))
  );
  if (req.method.toUpperCase() === "POST" && hasSessionCookie) {
    return false;
  }

  // Direct address-bar navigation / test requests without browser Sec-Fetch-Site/Origin/Referer
  return true;
}

async function revokeSessionAndCaches(req: NextRequest): Promise<void> {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: false }).catch(() => null);
    const authHeader = req.headers.get("Authorization") || "";
    const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.substring(7).trim() : "";

    const revokedCutoffMs = Date.now();
    const revokedIso = new Date(revokedCutoffMs).toISOString();

    const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
    const tasks: Promise<unknown>[] = [];

    if (bearerToken && isRedisReady()) {
      const digest = crypto.createHash("sha256").update(bearerToken).digest("hex");
      tasks.push(
        redisConnection.del(`auth:bearer:${digest}`),
        // Blacklist exact logged-out token for 30 days (covers opaque tokens & same-second re-login)
        redisConnection.set(`auth:revoked_token:${digest}`, "1", "EX", 2592000)
      );
    }

    if (email) {
      const emailLower = email.toLowerCase().trim();
      revokeUserTokensLocally(emailLower);

      // 0. Close the active device session row with end_reason = 'signout' so next login creates a new session
      tasks.push(
        import("@/lib/security/deviceSessions")
          .then(({ endCurrentDeviceSession, getRawDeviceIdFromRequest }) =>
            endCurrentDeviceSession(emailLower, getRawDeviceIdFromRequest(req), "signout")
          )
          .catch(() => {})
      );

      // 1. Durable global revocation epoch in Postgres (`public.users.sessions_revoked_at`)
      tasks.push(
        (async () => {
          try {
            const { error } = await supabaseAdmin
              .from("users")
              .update({ sessions_revoked_at: revokedIso })
              .eq("email", emailLower);
            if (error && error.code !== "42703" && !String(error.message || "").includes("sessions_revoked_at")) {
              console.warn("⚠️ Failed to persist sessions_revoked_at on logout:", error.message);
            }
          } catch {}
        })()
      );

      // 2. Redis multi-device revocation cutoff (30-day window) + wallet unlock revocation
      if (isRedisReady()) {
        tasks.push(
          redisConnection.set(`revoked_before:${emailLower}`, String(revokedCutoffMs), "EX", 2592000),
          redisConnection.set(`wallet_unlock_revoked_before:${emailLower}`, String(revokedCutoffMs), "EX", 600),
          redisConnection.del(`auth:status:${emailLower}`)
        );
      }

      // 3. Revoke Auth0 refresh tokens & sessions if Management API credentials are configured
      tasks.push(revokeAuth0SessionsByEmail(emailLower).catch(() => false));

      // 4. Purge L1/L2 auth status and profile caches
      tasks.push(invalidateAuthStatusCache(emailLower).catch(() => {}));
      tasks.push(
        import("@/lib/utils/cache")
          .then(({ invalidateCachedProfile }) => invalidateCachedProfile(emailLower))
          .catch(() => {})
      );
    }

    await Promise.allSettled(tasks);
  } catch {
    // Best-effort revocation; never block logout flow
  }
}

function isValidHttpUrl(value: string | undefined | null): value is string {
  if (!value || typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function resolveSafeAbsoluteBaseUrl(req: NextRequest): string {
  const candidates = [process.env.APP_BASE_URL, process.env.AUTH0_BASE_URL];
  for (const candidate of candidates) {
    if (isValidHttpUrl(candidate)) {
      return new URL(candidate.trim()).origin;
    }
  }
  const reqOrigin = req.nextUrl?.origin;
  if (isValidHttpUrl(reqOrigin)) {
    return new URL(reqOrigin).origin;
  }
  return "http://localhost:3000";
}

function resolveSafeReturnTo(req: NextRequest, baseUrl: string): string {
  const rawReturnTo = req.nextUrl?.searchParams?.get("returnTo")?.trim();
  if (!rawReturnTo || rawReturnTo === "/") {
    return baseUrl;
  }
  try {
    const baseParsed = new URL(baseUrl);
    const resolved = new URL(rawReturnTo, baseParsed);
    if (
      (resolved.protocol === "http:" || resolved.protocol === "https:") &&
      resolved.origin === baseParsed.origin
    ) {
      if (resolved.pathname === "/" && !resolved.search && !resolved.hash) {
        return baseParsed.origin;
      }
      return resolved.toString();
    }
  } catch {
    // Fall back to baseUrl below
  }
  return baseUrl;
}

function applyClearedSessionCookies(response: NextResponse, req: NextRequest): NextResponse {
  const cookiesToClear = new Set<string>([
    "appSession",
    "__session",
    "__Host-appSession",
    "auth0.is.authenticated",
    "xea_session",
    "paayh_statement_cache",
    "paayh_active_tab",
    "paayh_edit_ad_id",
  ]);

  for (let i = 0; i <= 4; i++) {
    cookiesToClear.add(`appSession.${i}`);
    cookiesToClear.add(`appSession__${i}`);
    cookiesToClear.add(`__session.${i}`);
    cookiesToClear.add(`__session__${i}`);
    cookiesToClear.add(`__Host-appSession.${i}`);
  }

  for (const c of req.cookies.getAll()) {
    cookiesToClear.add(c.name);
  }

  cookiesToClear.forEach((name) => {
    response.cookies.set(name, "", {
      path: "/",
      maxAge: 0,
      expires: new Date(0),
      ...(name.startsWith("__Host-") ? { secure: true } : {}),
    });
  });

  response.headers.set(
    "Cache-Control",
    "private, no-cache, no-store, must-revalidate, max-age=0"
  );
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Expires", "0");
  response.headers.set("Clear-Site-Data", '"cache", "cookies", "storage"');
  return response;
}

export async function GET(req: NextRequest) {
  const rawDomain =
    process.env.AUTH0_DOMAIN ||
    process.env.AUTH0_ISSUER_BASE_URL ||
    "auth.paayh.com";
  const cleanDomain = rawDomain.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const clientId = process.env.AUTH0_CLIENT_ID || "";
  const baseUrl = resolveSafeAbsoluteBaseUrl(req);
  const returnToUrl = resolveSafeReturnTo(req, baseUrl);

  // Mitigate cross-site logout CSRF (C-09): reject cross-site & cross-origin Origin/Referer/Sec-Fetch-Site requests
  if (!isAuthorizedLogoutOrigin(req, baseUrl)) {
    return NextResponse.json({ error: "Cross-origin logout request rejected" }, { status: 403 });
  }

  await revokeSessionAndCaches(req);

  // Build direct Auth0 v2 logout URL with a guaranteed absolute http(s) returnTo URL
  const auth0LogoutUrl =
    clientId && clientId !== "placeholder-client-id"
      ? `https://${cleanDomain}/v2/logout?client_id=${encodeURIComponent(clientId)}&returnTo=${encodeURIComponent(returnToUrl)}`
      : returnToUrl;

  const response = NextResponse.redirect(auth0LogoutUrl);
  return applyClearedSessionCookies(response, req);
}

/**
 * POST /auth/logout — Server-side session & Bearer token revocation endpoint for Mobile & Web clients.
 */
export async function POST(req: NextRequest) {
  const baseUrl = resolveSafeAbsoluteBaseUrl(req);
  if (!isAuthorizedLogoutOrigin(req, baseUrl)) {
    return NextResponse.json({ error: "Cross-origin logout request rejected" }, { status: 403 });
  }
  await revokeSessionAndCaches(req);
  const response = NextResponse.json({ success: true });
  return applyClearedSessionCookies(response, req);
}
