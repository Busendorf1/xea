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

export const auth0 = new Auth0Client({
  domain: cleanDomain,
  clientId: process.env.AUTH0_CLIENT_ID || "placeholder-client-id",
  clientSecret: process.env.AUTH0_CLIENT_SECRET || "placeholder-client-secret",
  secret: resolvedAuth0Secret || "dev-only-local-secret-do-not-use-in-prod-32ch",
  appBaseUrl: process.env.APP_BASE_URL || process.env.AUTH0_BASE_URL || "http://localhost:3000",
  httpTimeout: 15000,
  session: {
    rolling: true,
    inactivityDuration: 60 * 60, // 1 hour web inactivity requires re-sign-in
    absoluteDuration: 60 * 60 * 24, // 24 hours hard maximum session lifetime
  },
  async beforeSessionSaved(session) {
    const rawSub = typeof session?.user?.sub === "string" ? session.user.sub.trim() : "";
    const isAppleSub = rawSub.startsWith("apple|");

    // Ensure Sign in with Apple repeat logins or Private Relay accounts always have a normalized email
    // Security: ONLY synthesize @privaterelay.appleid.com for genuine `apple|` subjects!
    if (session?.user && !session.user.email && isAppleSub) {
      const sanitizedSub = rawSub.replace(/^apple\|/, "").replace(/[^a-zA-Z0-9._-]/g, "_");
      session.user.email = `${sanitizedSub}@privaterelay.appleid.com`.toLowerCase();
    }

    // Fresh OAuth sign-in clears non-ban self/dormancy deactivation tombstones ONLY when email is verified (or genuine Apple Relay)
    if (session?.user?.email) {
      const cleanEmail = String(session.user.email).toLowerCase().trim();
      (session.user as Record<string, unknown>).loginAt = Date.now();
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
  },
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
    return NextResponse.redirect(target, 307);
  },
});

