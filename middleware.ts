import type { NextFetchEvent, NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { auth0 } from "./lib/auth0";
import { isSessionRevokedEdge } from "./lib/edgeRejoinHelper";
import { extractSharedAdIdFromSearchParams } from "./lib/utils/adShare";
import { recordEdgeTrafficNonBlocking } from "./lib/analytics/trafficTelemetry";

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

function finalizeResponse(request: NextRequest, response: NextResponse): NextResponse {
  return attachRequestId(request, hideServerFingerprintHeaders(response));
}

function canonicalizeEdgeIp(request: NextRequest): string {
  const raw =
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-real-ip") ||
    (request.headers.get("x-vercel-forwarded-for") || "").split(",").pop()?.trim() ||
    (request.headers.get("x-forwarded-for") || "").split(",").pop()?.trim() ||
    "";
  let clean = raw.trim().toLowerCase();
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(mapped)) clean = mapped;
  }
  return clean;
}

const EDGE_BLOCK_L1_MAX = 5000;
const EDGE_BLOCK_L1_TTL_MS = 10_000;
const edgeBlockL1 = new Map<string, { blocked: boolean; expiresAt: number }>();
let edgeLockdownL1: { active: boolean; expiresAt: number } | null = null;
const EDGE_STATIC_RE = /\.(?:js|css|map|png|jpg|jpeg|gif|webp|avif|svg|ico|woff2?|ttf|otf)$/i;

function edgeIpv4Subnet24(ip: string): string | null {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return null;
  const parts = ip.split(".");
  if (!parts.every((o) => Number(o) <= 255)) return null;
  return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
}

async function checkEdgeSecurityGate(request: NextRequest): Promise<{ ipBlocked: boolean; readonlyLockdown: boolean }> {
  const { pathname } = request.nextUrl;
  if (EDGE_STATIC_RE.test(pathname)) return { ipBlocked: false, readonlyLockdown: false };

  const ip = canonicalizeEdgeIp(request);
  const checkIp = Boolean(
    ip && ip !== "127.0.0.1" && ip !== "::1" && ip !== "localhost" && ip !== "0.0.0.0"
  );
  const now = Date.now();
  const cachedIp = checkIp ? edgeBlockL1.get(ip) : null;
  const needIpFetch = checkIp && (!cachedIp || cachedIp.expiresAt <= now);
  const needLockdownFetch = !edgeLockdownL1 || edgeLockdownL1.expiresAt <= now;

  if (!needIpFetch && !needLockdownFetch) {
    return {
      ipBlocked: Boolean(cachedIp?.blocked),
      readonlyLockdown: Boolean(edgeLockdownL1?.active),
    };
  }

  const url = (process.env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  if (!url || !token) {
    return {
      ipBlocked: Boolean(cachedIp?.blocked),
      readonlyLockdown: Boolean(edgeLockdownL1?.active),
    };
  }

  const subnet24 = needIpFetch ? edgeIpv4Subnet24(ip) : null;
  const cmds: Array<Array<string>> = [];
  let exactIdx = -1;
  let subnetIdx = -1;
  let lockdownIdx = -1;
  if (needIpFetch) {
    exactIdx = cmds.length;
    cmds.push(["GET", `secsig:v1:blocked_ip:${ip}`]);
    if (subnet24) {
      subnetIdx = cmds.length;
      cmds.push(["GET", `secsig:v1:blocked_ip:${subnet24}`]);
    }
  }
  if (needLockdownFetch) {
    lockdownIdx = cmds.length;
    cmds.push(["GET", "system:readonly_lockdown"]);
  }

  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmds),
      signal: AbortSignal.timeout(800),
    });
    if (!res.ok) {
      return {
        ipBlocked: Boolean(cachedIp?.blocked),
        readonlyLockdown: Boolean(edgeLockdownL1?.active),
      };
    }
    const json = (await res.json()) as Array<{ result?: string | null }>;
    let ipBlocked = Boolean(cachedIp?.blocked);
    if (needIpFetch) {
      ipBlocked =
        Boolean(json?.[exactIdx]?.result) ||
        Boolean(subnetIdx >= 0 && json?.[subnetIdx]?.result);
      if (edgeBlockL1.size >= EDGE_BLOCK_L1_MAX) edgeBlockL1.clear();
      edgeBlockL1.set(ip, { blocked: ipBlocked, expiresAt: now + EDGE_BLOCK_L1_TTL_MS });
    }
    let readonlyLockdown = Boolean(edgeLockdownL1?.active);
    if (needLockdownFetch) {
      const val = String(json?.[lockdownIdx]?.result || "");
      readonlyLockdown = val === "1" || val === "true";
      edgeLockdownL1 = { active: readonlyLockdown, expiresAt: now + EDGE_BLOCK_L1_TTL_MS };
    }
    return { ipBlocked, readonlyLockdown };
  } catch {
    return {
      ipBlocked: Boolean(cachedIp?.blocked),
      readonlyLockdown: Boolean(edgeLockdownL1?.active),
    };
  }
}

export async function middleware(request: NextRequest, event?: NextFetchEvent) {
  const { pathname, search, hostname } = request.nextUrl;

  // Canonicalize www.paayh.com -> paayh.com so Auth0 __txn_ state cookies are never split across subdomains
  if (hostname === "www.paayh.com") {
    const canonicalUrl = new URL(`https://paayh.com${pathname}${search}`);
    return finalizeResponse(request, NextResponse.redirect(canonicalUrl, 308));
  }

  // Enforce Admin IP / /24 subnet blocks and Global Read-Only Lockdown in one batched Edge call
  const edgeGate = await checkEdgeSecurityGate(request);
  if (edgeGate.ipBlocked) {
    const denied = pathname.startsWith("/api/")
      ? NextResponse.json(
          { error: "Access denied. This IP address is temporarily blocked for security reasons." },
          { status: 403 }
        )
      : new NextResponse("Access denied. This IP address is temporarily blocked.", {
          status: 403,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
    return finalizeResponse(request, denied);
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
      )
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
      return finalizeResponse(request, NextResponse.next());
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
            return finalizeResponse(request, NextResponse.next());
          }
          // Check global revocation BEFORE redirecting to /logged-in (eliminates / <-> /logged-in <-> /login ping-pong)
          const loginAtRaw = userObj?.loginAt;
          const loginAtMs =
            typeof loginAtRaw === "number" && Number.isFinite(loginAtRaw) ? loginAtRaw : undefined;
          const revoked = await isSessionRevokedEdge(emailLower, loginAtMs);
          if (revoked) {
            scheduleTrafficTelemetry();
            return finalizeResponse(request, clearSessionCookies(NextResponse.next(), request));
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
          return finalizeResponse(request, response);
        }
      } catch {
        // Fall through to normal public page rendering
      }
    }

    scheduleTrafficTelemetry();
    return finalizeResponse(request, NextResponse.next());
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
          NextResponse.json({ error: "Cross-site request blocked (CSRF protection)." }, { status: 403 })
        );
      }
      if (originHdr && !hasValidOrigin) {
        return finalizeResponse(
          request,
          NextResponse.json({ error: "Cross-origin request blocked (CSRF protection)." }, { status: 403 })
        );
      }
      if (!originHdr && refererHdr && !hasValidReferer) {
        return finalizeResponse(
          request,
          NextResponse.json({ error: "Cross-origin referer blocked (CSRF protection)." }, { status: 403 })
        );
      }
      if (!hasValidOrigin && !hasValidReferer && !isSameOriginFetch) {
        return finalizeResponse(
          request,
          NextResponse.json(
            { error: "Missing same-origin verification headers (CSRF protection)." },
            { status: 403 }
          )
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
    pathname.startsWith("/api/highlights") ||
    pathname.startsWith("/api/payments/kora-webhook") ||
    pathname.startsWith("/api/payments/mobile-callback") ||
    pathname.startsWith("/api/webhooks") ||
    pathname.startsWith("/api/cron");

  if (isPublicPage) {
    return finalizeResponse(request, NextResponse.next());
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
        return hideServerFingerprintHeaders(
          NextResponse.json({ error: "Cross-origin logout request rejected" }, { status: 403 })
        );
      }
    }
    return hideServerFingerprintHeaders(clearSessionCookies(NextResponse.next(), request));
  }

  // Bypass auth0.middleware on /auth/clear-revoked so the Node route handler can verify revocation
  // server-side via Redis before clearing stale cookies (never clears active sessions, no discovery hang).
  if (pathname === "/auth/clear-revoked") {
    return hideServerFingerprintHeaders(NextResponse.next());
  }

  try {
    const res = await auth0.middleware(request);
    if (res instanceof NextResponse) {
      if (pathname.includes("/logout")) {
        res.cookies.delete("paayh_statement_cache");
        res.cookies.delete("xea_session");
        res.cookies.delete("auth0.is.authenticated");
        applyNoStoreHtmlHeaders(res);
      } else if (isAuthenticatedHtmlPath(pathname)) {
        applyNoStoreHtmlHeaders(res);
      }
      return hideServerFingerprintHeaders(res);
    }
    return res;
  } catch (error: any) {
    console.warn("Auth0 middleware discovery timeout bypassed:", error?.message || error);

    // For logout requests during Auth0 discovery outages, cleanly clear cookies and redirect home
    if (pathname.includes("/logout")) {
      const response = NextResponse.redirect(new URL("/", request.url));
      return hideServerFingerprintHeaders(clearSessionCookies(response, request));
    }

    if (pathname.startsWith("/auth/callback")) {
      return hideServerFingerprintHeaders(
        new NextResponse(
          "Authentication callback error. Please start a fresh login from /auth/login.",
          { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } }
        )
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
      return hideServerFingerprintHeaders(
        NextResponse.redirect(new URL("/login?error=auth_unavailable", request.url))
      );
    }

    return hideServerFingerprintHeaders(NextResponse.next());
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
