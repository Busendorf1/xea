import type { NextFetchEvent, NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { auth0 } from "./lib/auth0";
import { isSessionRevokedEdge } from "./lib/edgeRejoinHelper";
import { extractSharedAdIdFromSearchParams } from "./lib/utils/adShare";
import { recordEdgeTrafficNonBlocking } from "./lib/analytics/trafficTelemetry";
import { getTrustedClientIpFromHeaders } from "./lib/security/clientIp";
import { buildContentSecurityPolicy, generateCspNonce } from "./lib/security/csp";
import { getEdgeBlocklistDecision } from "./lib/security/edgeBlocklistSnapshot";
import { getSessionLoginTimestampMs } from "./lib/security/sessionLoginTime";

function clearSessionCookies(response: NextResponse, request?: NextRequest) {
  const cookiesToClear = new Set([
    "appSession",
    "__session",
    "__Host-appSession",
    "auth0.is.authenticated",
    "paayh_statement_cache",
    "paayh_active_tab",
    "paayh_edit_ad_id",
    "paayh_device_id",
    "xea_session",
  ]);
  for (let i = 0; i <= 4; i++) {
    cookiesToClear.add(`appSession.${i}`);
    cookiesToClear.add(`appSession__${i}`);
    cookiesToClear.add(`__session.${i}`);
    cookiesToClear.add(`__session__${i}`);
    cookiesToClear.add(`__Host-appSession.${i}`);
  }
  if (request) {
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

const AUTHENTICATED_HTML_PREFIXES = [
  "/logged-in",
  "/admin",
  "/user",
  "/profile",
  "/statement",
  "/myads",
  "/monetize",
  "/monetization",
  "/monetized",
  "/adPage",
  "/news",
  "/agent",
  "/deactivate",
  "/business-update",
  "/help",
];

function isAuthenticatedHtmlPath(pathname: string): boolean {
  return AUTHENTICATED_HTML_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

function applyNoStoreHtmlHeaders(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Expires", "0");
  return response;
}

function hideServerFingerprintHeaders(response: NextResponse): NextResponse {
  response.headers.delete("x-powered-by");
  response.headers.delete("server");
  response.headers.delete("x-nextjs-cache");
  response.headers.delete("x-nextjs-prerender");
  return response;
}

function hasAuthSessionCookie(request: NextRequest): boolean {
  return request.cookies.getAll().some(
    (c) =>
      Boolean(c.value) &&
      (c.name === "__session" ||
        c.name.startsWith("__session.") ||
        c.name.startsWith("__session__") ||
        c.name === "appSession" ||
        c.name.startsWith("appSession.") ||
        c.name.startsWith("appSession__") ||
        c.name === "__Host-appSession" ||
        c.name.startsWith("__Host-appSession.") ||
        c.name.startsWith("__Host-appSession__"))
  );
}

function attachRequestId(request: NextRequest, response: NextResponse): NextResponse {
  const incoming = request.headers.get("x-request-id")?.trim();
  const requestId =
    incoming && /^[a-zA-Z0-9._-]{8,64}$/.test(incoming) ? incoming : crypto.randomUUID();
  response.headers.set("x-request-id", requestId);
  return response;
}

function attachCspHeader(response: NextResponse, cspHeader?: string): NextResponse {
  if (cspHeader && !response.headers.has("Content-Security-Policy")) {
    response.headers.set("Content-Security-Policy", cspHeader);
  }
  return response;
}

function finalizeResponse(
  request: NextRequest,
  response: NextResponse,
  cspHeader?: string
): NextResponse {
  return attachRequestId(
    request,
    attachCspHeader(hideServerFingerprintHeaders(response), cspHeader)
  );
}

function mergePassThroughWithNonce(
  authRes: NextResponse,
  baseRequestHeaders: Headers
): NextResponse {
  if (authRes.headers.get("x-middleware-next") !== "1") {
    return authRes;
  }

  const mergedReqHeaders = new Headers(baseRequestHeaders);
  const existingOverrides = authRes.headers.get("x-middleware-override-headers");
  if (existingOverrides) {
    for (const rawKey of existingOverrides.split(",")) {
      const key = rawKey.trim().toLowerCase();
      if (!key || key === "x-nonce" || key === "content-security-policy") continue;
      const val = authRes.headers.get(`x-middleware-request-${key}`);
      if (val !== null) {
        mergedReqHeaders.set(key, val);
      }
    }
  }

  const out = NextResponse.next({ request: { headers: mergedReqHeaders } });
  const getSetCookie = (authRes.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const hasGetSetCookie = typeof getSetCookie === "function";
  const setCookies = hasGetSetCookie ? getSetCookie.call(authRes.headers) : [];

  authRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === "x-middleware-override-headers" ||
      lower.startsWith("x-middleware-request-") ||
      lower === "x-middleware-next" ||
      (hasGetSetCookie && lower === "set-cookie")
    ) {
      return;
    }
    if (lower === "set-cookie") {
      out.headers.append("set-cookie", value);
      return;
    }
    out.headers.set(key, value);
  });

  if (hasGetSetCookie) {
    for (const cookie of setCookies) {
      out.headers.append("set-cookie", cookie);
    }
  }

  return out;
}

const EDGE_STATIC_RE = /\.(?:js|css|map|png|jpg|jpeg|gif|webp|avif|svg|ico|woff2?|ttf|otf)$/i;

async function checkEdgeSecurityGate(request: NextRequest): Promise<{
  ipBlocked: boolean;
  userBlocked: boolean;
  readonlyLockdown: boolean;
}> {
  const { pathname } = request.nextUrl;
  if (EDGE_STATIC_RE.test(pathname)) {
    return { ipBlocked: false, userBlocked: false, readonlyLockdown: false };
  }

  const ip = getTrustedClientIpFromHeaders(request.headers);
  const decision = await getEdgeBlocklistDecision(ip);
  return {
    ipBlocked: decision.ipBlocked,
    userBlocked: decision.userBlocked,
    readonlyLockdown: decision.readonlyLockdown,
  };
}

export async function middleware(request: NextRequest, event?: NextFetchEvent) {
  const { pathname, search, hostname } = request.nextUrl;
  const nonce = generateCspNonce();
  const cspHeader = buildContentSecurityPolicy(nonce, {
    isProd: process.env.NODE_ENV === "production",
  });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", cspHeader);
  const nextWithNonce = () =>
    NextResponse.next({
      request: {
        headers: requestHeaders,
      },
    });

  // Canonicalize www.paayh.com -> paayh.com so Auth0 __txn_ state cookies are never split across subdomains
  if (hostname === "www.paayh.com") {
    const canonicalUrl = new URL(`https://paayh.com${pathname}${search}`);
    return finalizeResponse(request, NextResponse.redirect(canonicalUrl, 308), cspHeader);
  }

  // Enforce Admin IP / /24 subnet blocks, revoked user tokens, and Global Read-Only Lockdown
  // via the O(1) warm in-isolate snapshot cache (0 Upstash REST calls on the hot path).
  const edgeGate = await checkEdgeSecurityGate(request);
  if (edgeGate.ipBlocked || edgeGate.userBlocked) {
    const apiMsg = edgeGate.ipBlocked
      ? "Access denied. This IP address is temporarily blocked for security reasons."
      : "Access denied. This session is temporarily blocked for security reasons.";
    const textMsg = edgeGate.ipBlocked
      ? "Access denied. This IP address is temporarily blocked."
      : "Access denied. This session is temporarily blocked.";
    const denied = pathname.startsWith("/api/")
      ? NextResponse.json({ error: apiMsg }, { status: 403 })
      : new NextResponse(textMsg, {
          status: 403,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
    return finalizeResponse(request, denied, cspHeader);
  }
  const isMutationMethod = !["GET", "HEAD", "OPTIONS"].includes(request.method);
  if (
    edgeGate.readonlyLockdown &&
    isMutationMethod &&
    pathname.startsWith("/api/") &&
    !pathname.startsWith("/api/admin") &&
    !pathname.startsWith("/api/auth") &&
    !pathname.startsWith("/api/cron")
  ) {
    return finalizeResponse(
      request,
      NextResponse.json(
        { error: "Paayh is temporarily in read-only security lockdown. Please try again shortly." },
        { status: 503 }
      ),
      cspHeader
    );
  }

  // Zero-DB-cost, non-blocking traffic telemetry helper (called only on final page/open responses,
  // never on / or /login 307 redirects so 1 visit = 1 page view).
  const scheduleTrafficTelemetry = () => {
    const telemetryPromise = recordEdgeTrafficNonBlocking(request);
    if (event && typeof event.waitUntil === "function") {
      event.waitUntil(telemetryPromise);
    }
  };

  if (pathname === "/" || pathname === "/login") {
    // Never auto-redirect error states on /login back into /logged-in (prevents redirect loops)
    if (pathname === "/login" && request.nextUrl.searchParams.has("error")) {
      scheduleTrafficTelemetry();
      return finalizeResponse(request, nextWithNonce(), cspHeader);
    }

    const hasSessionCookie = hasAuthSessionCookie(request);

    if (hasSessionCookie && typeof (auth0 as any).getSession === "function") {
      try {
        const session = await auth0.getSession(request);
        if (session?.user?.email) {
          const userObj = session.user as Record<string, unknown>;
          const sub = String(userObj?.sub || "").trim();
          const emailLower = String(session.user.email).toLowerCase().trim();
          const isAppleRelay = sub.startsWith("apple|") && emailLower.endsWith("@privaterelay.appleid.com");
          // Strictly match app/logged-in/page.tsx (email_verified === true or genuine Apple Relay)
          // so undefined/false email_verified sessions never ping-pong between / and /logged-in.
          if (userObj?.email_verified !== true && !isAppleRelay) {
            scheduleTrafficTelemetry();
            return finalizeResponse(request, nextWithNonce(), cspHeader);
          }
          // Check global revocation BEFORE redirecting to /logged-in (eliminates / <-> /logged-in <-> /login ping-pong)
          const loginAtMs = getSessionLoginTimestampMs(session);
          const revoked = await isSessionRevokedEdge(emailLower, loginAtMs);
          if (revoked) {
            scheduleTrafficTelemetry();
            return finalizeResponse(request, clearSessionCookies(nextWithNonce(), request), cspHeader);
          }
          const forward = new URLSearchParams({ view: "feed" });
          const sharedAdId = extractSharedAdIdFromSearchParams(request.nextUrl.searchParams);
          if (sharedAdId) forward.set("sharedAdId", sharedAdId);
          if (request.nextUrl.searchParams.get("adStatus") === "unavailable") {
            forward.set("adStatus", "unavailable");
          }
          const targetUrl = new URL(`/logged-in?${forward.toString()}`, request.url);
          const response = NextResponse.redirect(targetUrl, 307);
          response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
          response.headers.set("Pragma", "no-cache");
          // Do NOT record telemetry here — the redirected /logged-in request records the single page view.
          return finalizeResponse(request, response, cspHeader);
        }
      } catch {
        // Fall through to normal public page rendering
      }
    }

    scheduleTrafficTelemetry();
    return finalizeResponse(request, nextWithNonce(), cspHeader);
  }

  scheduleTrafficTelemetry();

  // Global CSRF Same-Origin protection for ALL cookie-authenticated mutating API requests
  // Runs BEFORE `isPublicPage` so mutating endpoints under `/api/highlights/*`, `/api/bookmarks`,
  // `/api/campaigns/bookmark-message`, and `/api/feed/*` are also protected!
  // Exempts cryptographic webhook endpoints, mobile payment callbacks, and valid Bearer-token callers.
  const isCsrfExemptPath =
    pathname.startsWith("/api/payments/kora-webhook") ||
    pathname.startsWith("/api/payments/mobile-callback") ||
    pathname.startsWith("/api/webhooks");
  const authHeaderRaw = request.headers.get("authorization") || "";
  const isValidBearerHeader =
    authHeaderRaw.startsWith("Bearer ") && authHeaderRaw.slice(7).trim().length > 0;
  const methodUpper = request.method.toUpperCase();
  const isStateChanging =
    methodUpper === "POST" ||
    methodUpper === "PUT" ||
    methodUpper === "PATCH" ||
    methodUpper === "DELETE";
  if (
    isStateChanging &&
    pathname.startsWith("/api/") &&
    !isCsrfExemptPath &&
    !isValidBearerHeader
  ) {
    if (hasAuthSessionCookie(request)) {
      const secFetchSite = (request.headers.get("sec-fetch-site") || "").toLowerCase().trim();
      const originHdr = request.headers.get("origin");
      const refererHdr = request.headers.get("referer");
      const expectedOrigins = new Set<string>([request.nextUrl.origin]);
      for (const envUrl of [process.env.APP_BASE_URL, process.env.AUTH0_BASE_URL, process.env.NEXT_PUBLIC_BASE_URL]) {
        if (envUrl) {
          try {
            expectedOrigins.add(new URL(envUrl).origin);
          } catch {}
        }
      }
      const isAllowedUrl = (val: string | null) => {
        if (!val) return false;
        try {
          return expectedOrigins.has(new URL(val).origin);
        } catch {
          return false;
        }
      };
      const hasValidOrigin = originHdr ? isAllowedUrl(originHdr) : false;
      const hasValidReferer = !originHdr && refererHdr ? isAllowedUrl(refererHdr) : false;
      const isSameOriginFetch = secFetchSite === "same-origin";

      if (secFetchSite === "cross-site") {
        return finalizeResponse(
          request,
          NextResponse.json({ error: "Cross-site request blocked (CSRF protection)." }, { status: 403 }),
          cspHeader
        );
      }
      if (originHdr && !hasValidOrigin) {
        return finalizeResponse(
          request,
          NextResponse.json({ error: "Cross-origin request blocked (CSRF protection)." }, { status: 403 }),
          cspHeader
        );
      }
      if (!originHdr && refererHdr && !hasValidReferer) {
        return finalizeResponse(
          request,
          NextResponse.json({ error: "Cross-origin referer blocked (CSRF protection)." }, { status: 403 }),
          cspHeader
        );
      }
      if (!hasValidOrigin && !hasValidReferer && !isSameOriginFetch) {
        return finalizeResponse(
          request,
          NextResponse.json(
            { error: "Missing same-origin verification headers (CSRF protection)." },
            { status: 403 }
          ),
          cspHeader
        );
      }
    }
  }

  // For public static or informative pages, bypass Auth0 middleware to eliminate discovery timeouts
  const isPublicPage =
    pathname === "/modal" ||
    pathname.startsWith("/modal/") ||
    pathname === "/ubiai" ||
    pathname.startsWith("/ubiai/") ||
    pathname === "/about" ||
    pathname.startsWith("/.well-known/") ||
    pathname === "/apple-app-site-association" ||
    pathname.startsWith("/ad/") ||
    pathname.startsWith("/share/") ||
    pathname === "/help" ||
    pathname === "/advert" ||
    pathname === "/advertiser-guidelines" ||
    pathname === "/terms" ||
    pathname === "/privacy" ||
    pathname === "/faq" ||
    pathname === "/cookies" ||
    pathname === "/careers" ||
    pathname === "/join" ||
    pathname.startsWith("/api/feed") ||
    pathname.startsWith("/api/bookmarks") ||
    pathname.startsWith("/api/campaigns/bookmark-message") ||
    pathname.startsWith("/api/media") ||
    pathname.startsWith("/images/") ||
    pathname.startsWith("/cdn/storage") ||
    pathname === "/api/health" ||
    pathname === "/api/livez" ||
    pathname === "/api/readyz" ||
    pathname.startsWith("/api/public/") ||
    pathname.startsWith("/api/locations/") ||
    pathname.startsWith("/api/highlights") ||
    pathname.startsWith("/api/payments/kora-webhook") ||
    pathname.startsWith("/api/payments/mobile-callback") ||
    pathname.startsWith("/api/webhooks") ||
    pathname.startsWith("/api/cron");

  if (isPublicPage) {
    return finalizeResponse(request, nextWithNonce(), cspHeader);
  }

  // Bypass auth0.middleware on /auth/logout so app/auth/logout/route.ts runs directly.
  // Security: Validate Origin/Referer/Sec-Fetch-Site BEFORE clearing any session cookies so
  // cross-site logout CSRF (including <a rel="noreferrer"> with Sec-Fetch-Site: cross-site)
  // receives 403 with zero cookies cleared!
  if (pathname === "/auth/logout") {
    const authHdr = request.headers.get("authorization") || "";
    const isBearerLogout = authHdr.startsWith("Bearer ") && authHdr.length > 10;
    if (!isBearerLogout) {
      const secFetchSite = (request.headers.get("sec-fetch-site") || "").toLowerCase().trim();
      const originHdr = request.headers.get("origin");
      const refererHdr = request.headers.get("referer");
      const allowedOrigins = new Set<string>([request.nextUrl.origin]);
      for (const envUrl of [process.env.APP_BASE_URL, process.env.AUTH0_BASE_URL, process.env.NEXT_PUBLIC_BASE_URL]) {
        if (envUrl) {
          try {
            allowedOrigins.add(new URL(envUrl).origin);
          } catch {}
        }
      }
      const isAllowedOriginUrl = (val: string | null) => {
        if (!val) return false;
        try {
          return allowedOrigins.has(new URL(val).origin);
        } catch {
          return false;
        }
      };
      if (
        secFetchSite === "cross-site" ||
        (originHdr && !isAllowedOriginUrl(originHdr)) ||
        (!originHdr && refererHdr && !isAllowedOriginUrl(refererHdr))
      ) {
        return attachCspHeader(
          hideServerFingerprintHeaders(
            NextResponse.json({ error: "Cross-origin logout request rejected" }, { status: 403 })
          ),
          cspHeader
        );
      }
    }
    return attachCspHeader(
      hideServerFingerprintHeaders(clearSessionCookies(nextWithNonce(), request)),
      cspHeader
    );
  }

  // Bypass auth0.middleware on /auth/clear-revoked so the Node route handler can verify revocation
  // server-side via Redis before clearing stale cookies (never clears active sessions, no discovery hang).
  if (pathname === "/auth/clear-revoked") {
    return attachCspHeader(hideServerFingerprintHeaders(nextWithNonce()), cspHeader);
  }

  try {
    const res = await auth0.middleware(request);
    if (res instanceof NextResponse) {
      const merged = mergePassThroughWithNonce(res, requestHeaders);
      if (pathname.includes("/logout")) {
        merged.cookies.delete("paayh_statement_cache");
        merged.cookies.delete("xea_session");
        merged.cookies.delete("auth0.is.authenticated");
        applyNoStoreHtmlHeaders(merged);
      } else if (isAuthenticatedHtmlPath(pathname)) {
        applyNoStoreHtmlHeaders(merged);
      }
      return attachCspHeader(hideServerFingerprintHeaders(merged), cspHeader);
    }
    return res;
  } catch (error: any) {
    console.warn("Auth0 middleware discovery timeout bypassed:", error?.message || error);

    // For logout requests during Auth0 discovery outages, cleanly clear cookies and redirect home
    if (pathname.includes("/logout")) {
      const response = NextResponse.redirect(new URL("/", request.url));
      return attachCspHeader(
        hideServerFingerprintHeaders(clearSessionCookies(response, request)),
        cspHeader
      );
    }

    if (pathname.startsWith("/auth/callback")) {
      return attachCspHeader(
        hideServerFingerprintHeaders(
          new NextResponse(
            "Authentication callback error. Please start a fresh login from /auth/login.",
            { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } }
          )
        ),
        cspHeader
      );
    }

    const protectedPrefixes = [
      "/logged-in",
      "/admin",
      "/user",
      "/profile",
      "/statement",
      "/myads",
      "/monetize",
      "/adPage",
      "/news",
    ];
    const isProtectedUiRoute = protectedPrefixes.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
    );

    if (isProtectedUiRoute) {
      // Pass ?error=auth_unavailable so /login does not bounce back to /logged-in in a 307 loop
      return attachCspHeader(
        hideServerFingerprintHeaders(
          NextResponse.redirect(new URL("/login?error=auth_unavailable", request.url))
        ),
        cspHeader
      );
    }

    return attachCspHeader(hideServerFingerprintHeaders(nextWithNonce()), cspHeader);
  }
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     */
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
