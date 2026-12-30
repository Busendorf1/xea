import { Auth0Client } from "@auth0/nextjs-auth0/server";
import { NextResponse } from "next/server";
const rawDomain =
  process.env.AUTH0_DOMAIN ||
  process.env.AUTH0_ISSUER_BASE_URL ||
  "auth.paayh.com";

const cleanDomain = rawDomain.replace(/^https?:\/\//, "").replace(/\/$/, "");

const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build";
const isProdRuntime = process.env.NODE_ENV === "production" && !isBuildPhase;

const resolvedAuth0Secret = (process.env.AUTH0_SECRET || "").trim();
if (
  isProdRuntime &&
  (!resolvedAuth0Secret ||
    resolvedAuth0Secret.length < 32 ||
    resolvedAuth0Secret === "placeholder-secret-must-be-32-characters-long")
) {
  throw new Error(
    "CRITICAL SECURITY MISCONFIGURATION: AUTH0_SECRET must be configured with at least 32 characters in production."
  );
}

const DEFAULT_POST_LOGIN_PATH = "/logged-in?view=feed";

function resolveSafeCallbackRedirect(rawReturnTo: string | undefined | null, baseUrl: string): string {
  const defaultTarget = new URL(DEFAULT_POST_LOGIN_PATH, baseUrl).toString();
  if (!rawReturnTo || typeof rawReturnTo !== "string") return defaultTarget;
  const trimmed = rawReturnTo.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return defaultTarget;
  }
  try {
    const baseParsed = new URL(baseUrl);
    const resolved = new URL(trimmed, baseParsed);
    if (resolved.origin !== baseParsed.origin) return defaultTarget;
    if ((resolved.pathname === "/" || resolved.pathname === "/login") && !resolved.search && !resolved.hash) {
      return defaultTarget;
    }
    return resolved.toString();
  } catch {
    return defaultTarget;
  }
}

function extractVerifiedAuthTimeMs(
  session: { user?: Record<string, unknown> } | null | undefined,
  idToken?: string | null
): number | null {
  const userAuthTime = session?.user?.auth_time;
  if (typeof userAuthTime === "number" && Number.isFinite(userAuthTime) && userAuthTime > 0) {
    return userAuthTime * 1000;
  }
  if (typeof idToken === "string" && idToken.trim()) {
    const parts = idToken.trim().split(".");
    if (parts.length === 3 && /^[A-Za-z0-9_-]+$/.test(parts[1])) {
      try {
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        const tokenAuthTime = payload?.auth_time;
        if (typeof tokenAuthTime === "number" && Number.isFinite(tokenAuthTime) && tokenAuthTime > 0) {
          return tokenAuthTime * 1000;
        }
      } catch {
        // Malformed id_token payload — do not fabricate auth_time
      }
    }
  }
  return null;
}

export async function beforeSessionSaved<T extends { user?: Record<string, unknown> }>(
  session: T,
  idToken?: string | null
): Promise<T> {
  const rawSub = typeof session?.user?.sub === "string" ? session.user.sub.trim() : "";
  const isAppleSub = rawSub.startsWith("apple|");

  // Ensure Sign in with Apple repeat logins or Private Relay accounts always have a normalized email
  // Security: ONLY synthesize @privaterelay.appleid.com for genuine `apple|` subjects!
  if (session?.user && !session.user.email && isAppleSub) {
    const sanitizedSub = rawSub.replace(/^apple\|/, "").replace(/[^a-zA-Z0-9._-]/g, "_");
    session.user.email = `${sanitizedSub}@privaterelay.appleid.com`.toLowerCase();
  }

  // Record authTime/loginAt strictly from verified idTokenClaims.auth_time (seconds -> ms).
  // Never fabricate Date.now() on stale SSO sessions when auth_time is old or absent.
  if (session?.user) {
    const userRecord = session.user as Record<string, unknown>;
    const verifiedAuthTimeMs = extractVerifiedAuthTimeMs(session, idToken);
    if (verifiedAuthTimeMs !== null) {
      userRecord.authTime = verifiedAuthTimeMs;
      userRecord.loginAt = verifiedAuthTimeMs;
    } else {
      delete userRecord.authTime;
      delete userRecord.loginAt;
    }
  }

  // Fresh OAuth sign-in clears non-ban self/dormancy deactivation tombstones ONLY when email is verified (or genuine Apple Relay)
  if (session?.user?.email) {
    const cleanEmail = String(session.user.email).toLowerCase().trim();
    const isVerifiedSession =
      session.user.email_verified === true ||
      (isAppleSub && cleanEmail.endsWith("@privaterelay.appleid.com"));
    if (isVerifiedSession) {
      try {
        const { clearSelfDeactivationForRejoinEdge } = await import("./edgeRejoinHelper");
        await clearSelfDeactivationForRejoinEdge(cleanEmail);
      } catch {}
    }
  }

  return session;
}

export const auth0 = new Auth0Client({
  domain: cleanDomain,
  clientId: process.env.AUTH0_CLIENT_ID || "placeholder-client-id",
  clientSecret: process.env.AUTH0_CLIENT_SECRET || "placeholder-client-secret",
  secret: resolvedAuth0Secret || "dev-only-local-secret-do-not-use-in-prod-32ch",
  appBaseUrl: process.env.APP_BASE_URL || process.env.AUTH0_BASE_URL || "http://localhost:3000",
  httpTimeout: 15000,
  session: {
    rolling: true,
    inactivityDuration: 60 * 60 * 24, // Keep session alive for full 24h without mid-use idle logout
    absoluteDuration: 60 * 60 * 24, // 24 hours hard maximum session lifetime
  },
  beforeSessionSaved,
  async onCallback(error, ctx, session) {
    const baseUrl = process.env.APP_BASE_URL || process.env.AUTH0_BASE_URL || "http://localhost:3000";
    if (error) {
      const errCode = String((error as any).code || "");
      const errMsg = String(error.message || "");
      console.error("❌ [Auth0 Callback Error]:", {
        name: error.name,
        code: errCode,
        message: errMsg,
        cause: (error as any).cause,
      });

      // Recover seamlessly if state cookie was consumed by a double-click, back-navigation, or www/non-www redirect
      if (
        errCode === "invalid_state" ||
        errCode === "missing_state" ||
        errMsg.toLowerCase().includes("state parameter is invalid") ||
        errMsg.toLowerCase().includes("state parameter")
      ) {
        if (session?.user) {
          return NextResponse.redirect(`${baseUrl}/logged-in?view=feed`, 307);
        }
        return NextResponse.redirect(`${baseUrl}/auth/login`, 307);
      }

      return new NextResponse(
        "Authentication failed. Please try signing in again or contact support if the issue persists.",
        { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } }
      );
    }
    const target = resolveSafeCallbackRedirect(ctx.returnTo, baseUrl);
    const response = NextResponse.redirect(target, 307);
    if (session?.user?.email) {
      const isProd = process.env.NODE_ENV === "production";
      // Rotate device ID on every verified interactive login callback so a prior
      // expired_24h/inactive_1h revocation flag on the old cookie never locks out
      // the brand-new session (old pre-logout cookies remain revoked).
      response.cookies.set("paayh_device_id", crypto.randomUUID(), {
        httpOnly: true,
        sameSite: "lax",
        secure: isProd,
        path: "/",
        maxAge: 60 * 60 * 24 * 365,
      });
      // Short-lived marker consumed by useSessionHeartbeat to clear any stale
      // pre-login localStorage idle timestamp and register the new server session.
      response.cookies.set("paayh_fresh_login", String(Date.now()), {
        httpOnly: false,
        sameSite: "lax",
        secure: isProd,
        path: "/",
        maxAge: 120,
      });
    }
    return response;
  },
});

