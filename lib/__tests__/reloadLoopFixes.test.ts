import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

// Next.js uses the automatic JSX runtime; Vitest uses classic JSX here.
(globalThis as unknown as { React: typeof React }).React = React;

describe("Reload and Redirect Loop Fixes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("1. middleware never redirects unverified (false/undefined) non-Apple sessions, /login?error=*, or loops on auth0.middleware failures", async () => {
    const getSessionSpy = vi.fn();
    const auth0MiddlewareSpy = vi.fn(async () => new Response(null, { status: 200 }));

    vi.doMock("../../lib/auth0", () => ({
      auth0: {
        getSession: getSessionSpy,
        middleware: auth0MiddlewareSpy,
      },
    }));

    const { middleware } = await import("../../middleware");

    // email_verified: undefined (non-Apple) must NOT redirect to /logged-in
    getSessionSpy.mockResolvedValueOnce({ user: { email: "u@paayh.com", sub: "auth0|1" } });
    const undefinedVerifiedRes = await middleware(
      new NextRequest("https://paayh.com/", { headers: { cookie: "__session=abc" } })
    );
    expect(undefinedVerifiedRes.status).toBe(200);
    expect(undefinedVerifiedRes.headers.get("location")).toBeNull();

    // email_verified: false must NOT redirect to /logged-in
    getSessionSpy.mockResolvedValueOnce({
      user: { email: "u@paayh.com", sub: "auth0|1", email_verified: false },
    });
    const falseVerifiedRes = await middleware(
      new NextRequest("https://paayh.com/", { headers: { cookie: "__session=abc" } })
    );
    expect(falseVerifiedRes.status).toBe(200);
    expect(falseVerifiedRes.headers.get("location")).toBeNull();

    // Genuine Apple Private Relay with undefined email_verified still redirects
    getSessionSpy.mockResolvedValueOnce({
      user: { email: "abc@privaterelay.appleid.com", sub: "apple|123" },
    });
    const appleRes = await middleware(
      new NextRequest("https://paayh.com/", { headers: { cookie: "__session=abc" } })
    );
    expect(appleRes.status).toBe(307);
    expect(appleRes.headers.get("location")).toBe("https://paayh.com/logged-in?view=feed");

    // /login?error=... must NOT auto-redirect back into /logged-in even with a valid session cookie
    getSessionSpy.mockClear();
    const loginErrRes = await middleware(
      new NextRequest("https://paayh.com/login?error=email_not_verified", {
        headers: { cookie: "__session=abc" },
      })
    );
    expect(loginErrRes.status).toBe(200);
    expect(loginErrRes.headers.get("location")).toBeNull();
    expect(getSessionSpy).not.toHaveBeenCalled();

    // /auth/clear-revoked bypasses auth0.middleware (Node handler verifies revocation server-side)
    auth0MiddlewareSpy.mockClear();
    const clearRevokedRes = await middleware(
      new NextRequest("https://paayh.com/auth/clear-revoked", {
        headers: { cookie: "__session=abc" },
      })
    );
    expect(clearRevokedRes.status).toBe(200);
    expect(auth0MiddlewareSpy).not.toHaveBeenCalled();

    // auth0.middleware throw on /logged-in redirects to /login?error=auth_unavailable (not bare /login)
    auth0MiddlewareSpy.mockRejectedValueOnce(new Error("discovery timeout"));
    const outageRes = await middleware(new NextRequest("https://paayh.com/logged-in"));
    expect(outageRes.status).toBe(307);
    expect(outageRes.headers.get("location")).toBe(
      "https://paayh.com/login?error=auth_unavailable"
    );
  });

  it("2. GET /auth/clear-revoked clears cookies ONLY for server-confirmed revoked sessions (CSRF-safe)", async () => {
    const getSessionSpy = vi.fn();
    const isRevokedSpy = vi.fn();

    vi.doMock("@/lib/auth0", () => ({
      auth0: { getSession: getSessionSpy },
    }));
    vi.doMock("@/lib/authHelper", () => ({
      isSessionRevokedByLogout: isRevokedSpy,
    }));

    const { GET } = await import("../../app/auth/clear-revoked/route");

    // Active (non-revoked) session: do NOT clear cookies, redirect to /login?error=session_expired
    getSessionSpy.mockResolvedValueOnce({ user: { email: "ok@paayh.com", loginAt: 1000 } });
    isRevokedSpy.mockResolvedValueOnce(false);
    const activeRes = await GET(
      new NextRequest("https://paayh.com/auth/clear-revoked", {
        headers: { cookie: "__session=valid" },
      })
    );
    expect(activeRes.status).toBe(307);
    expect(activeRes.headers.get("location")).toBe("https://paayh.com/login?error=session_expired");
    expect(activeRes.cookies.get("__session")).toBeUndefined();

    // Revoked session: clear cookies and redirect to /
    getSessionSpy.mockResolvedValueOnce({ user: { email: "old@paayh.com", loginAt: 100 } });
    isRevokedSpy.mockResolvedValueOnce(true);
    const revokedRes = await GET(
      new NextRequest("https://paayh.com/auth/clear-revoked", {
        headers: { cookie: "__session=stale; appSession.0=chunk" },
      })
    );
    expect(revokedRes.status).toBe(307);
    expect(revokedRes.headers.get("location")).toBe("https://paayh.com/");
    expect(revokedRes.cookies.get("__session")?.value).toBe("");
    expect(revokedRes.cookies.get("__session")?.maxAge).toBe(0);
    expect(revokedRes.cookies.get("appSession.0")?.maxAge).toBe(0);

    // No session: redirect cleanly to /
    getSessionSpy.mockResolvedValueOnce(null);
    const noSessRes = await GET(new NextRequest("https://paayh.com/auth/clear-revoked"));
    expect(noSessRes.status).toBe(307);
    expect(noSessRes.headers.get("location")).toBe("https://paayh.com/");

    // getSession failure: redirect to /login?error=auth_unavailable
    getSessionSpy.mockRejectedValueOnce(new Error("cookie decrypt failed"));
    const errRes = await GET(new NextRequest("https://paayh.com/auth/clear-revoked"));
    expect(errRes.status).toBe(307);
    expect(errRes.headers.get("location")).toBe("https://paayh.com/login?error=auth_unavailable");
  });

  it("3. app/page.tsx renders landing instead of redirecting unverified or revoked sessions into /logged-in", async () => {
    const getSessionSpy = vi.fn();
    const isRevokedSpy = vi.fn();
    const redirectSpy = vi.fn((url: string) => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    });

    vi.doMock("@/lib/auth0", () => ({ auth0: { getSession: getSessionSpy } }));
    vi.doMock("@/lib/authHelper", () => ({ isSessionRevokedByLogout: isRevokedSpy }));
    vi.doMock("next/navigation", () => ({ redirect: redirectSpy }));
    vi.doMock("next/headers", () => ({
      headers: vi.fn(async () => new Headers({ "x-nonce": "test-nonce" })),
    }));
    vi.doMock("@/components/ModalLanding/page", () => ({
      default: () => React.createElement("div", { "data-testid": "landing" }, "Landing"),
    }));
    vi.doMock("@/app/ad/[id]/PublicSharedAdView", () => ({
      default: () => React.createElement("div", null, "Unavailable"),
    }));

    const { default: Home } = await import("../../app/page");

    // Unverified session stays on landing (no redirect to /logged-in)
    getSessionSpy.mockResolvedValueOnce({
      user: { email: "unverified@paayh.com", email_verified: false },
    });
    const unverifiedHtml = renderToStaticMarkup(await Home({}));
    expect(unverifiedHtml).toContain("Landing");
    expect(redirectSpy).not.toHaveBeenCalled();

    // Revoked session stays on landing (no redirect to /logged-in)
    getSessionSpy.mockResolvedValueOnce({
      user: { email: "revoked@paayh.com", email_verified: true, loginAt: 1 },
    });
    isRevokedSpy.mockResolvedValueOnce(true);
    const revokedHtml = renderToStaticMarkup(await Home({}));
    expect(revokedHtml).toContain("Landing");
    expect(redirectSpy).not.toHaveBeenCalled();

    // Verified non-revoked session redirects to /logged-in?view=feed
    getSessionSpy.mockResolvedValueOnce({
      user: { email: "good@paayh.com", email_verified: true, loginAt: 999999 },
    });
    isRevokedSpy.mockResolvedValueOnce(false);
    await expect(Home({})).rejects.toThrow("NEXT_REDIRECT:/logged-in?view=feed");
  });

  it("4. app/login/page.tsx renders static error UI on ?error=* (never reflects raw query text or redirects to /)", async () => {
    const redirectSpy = vi.fn((url: string) => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    });
    vi.doMock("next/navigation", () => ({ redirect: redirectSpy }));

    const { default: LoginPage } = await import("../../app/login/page");

    const unverifiedHtml = renderToStaticMarkup(
      await LoginPage({ searchParams: Promise.resolve({ error: "email_not_verified" }) })
    );
    expect(unverifiedHtml).toContain("Verify your email to continue");
    expect(redirectSpy).not.toHaveBeenCalled();

    const expiredHtml = renderToStaticMarkup(
      await LoginPage({ searchParams: Promise.resolve({ error: "session_expired" }) })
    );
    expect(expiredHtml).toContain("Your session has expired");
    expect(redirectSpy).not.toHaveBeenCalled();

    const unknownHtml = renderToStaticMarkup(
      await LoginPage({ searchParams: Promise.resolve({ error: "<script>alert(1)</script>" }) })
    );
    expect(unknownHtml).toContain("Unable to sign you in");
    expect(unknownHtml).not.toContain("<script>");
    expect(redirectSpy).not.toHaveBeenCalled();

    await expect(LoginPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      "NEXT_REDIRECT:/"
    );
  });

  it("5. app/logged-in/page.tsx routes revoked sessions to /auth/clear-revoked and renders a static card on persistent profile fetch failure", async () => {
    const getSessionSpy = vi.fn();
    const isRevokedSpy = vi.fn();
    const getProfileSpy = vi.fn();
    const redirectSpy = vi.fn((url: string) => {
      throw new Error(`NEXT_REDIRECT:${url}`);
    });

    vi.doMock("@/lib/auth0", () => ({ auth0: { getSession: getSessionSpy } }));
    vi.doMock("@/lib/authHelper", () => ({
      isAdminEmail: () => false,
      isSessionRevokedByLogout: isRevokedSpy,
    }));
    vi.doMock("@/lib/getUserProfileForDashboard", () => ({
      getUserProfileForDashboard: getProfileSpy,
    }));
    vi.doMock("next/navigation", () => ({ redirect: redirectSpy }));
    vi.doMock("next/headers", () => ({
      cookies: async () => ({ get: () => undefined }),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: {} }));
    vi.doMock("@/lib/feed/sharedAdResolver", () => ({ resolveSharedAdForFeed: vi.fn() }));
    vi.doMock("@/lib/feed/publisherProfiles", () => ({ sanitizePublicFeedItems: vi.fn() }));
    vi.doMock("@/lib/feed/pollVoteCache", () => ({ hydrateFeedPollAndStyleMetadata: vi.fn() }));
    vi.doMock("@/lib/targetingEngine", () => ({ signAdImpressionToken: vi.fn() }));
    vi.doMock("@/app/user/logged-in/LoggedInClientContainer", () => ({
      default: () => React.createElement("div", null, "Dashboard"),
    }));
    vi.doMock("@/components/ui/AccountBlockedNotice", () => ({
      default: () => React.createElement("div", null, "Blocked"),
    }));

    const { default: LoggedInPage } = await import("../../app/logged-in/page");

    // Revoked session -> /auth/clear-revoked (NOT /)
    getSessionSpy.mockResolvedValueOnce({
      user: { email: "revoked@paayh.com", email_verified: true, loginAt: 1 },
    });
    isRevokedSpy.mockResolvedValueOnce(true);
    await expect(LoggedInPage({})).rejects.toThrow("NEXT_REDIRECT:/auth/clear-revoked");

    // Persistent DB/profile error -> static recoverable UI (NO retry redirect, NO profile-setup redirect)
    redirectSpy.mockClear();
    getSessionSpy.mockResolvedValueOnce({
      user: { email: "user@paayh.com", email_verified: true, loginAt: 99999 },
    });
    isRevokedSpy.mockResolvedValueOnce(false);
    getProfileSpy.mockRejectedValue(new Error("DB timeout"));
    const errHtml = renderToStaticMarkup(await LoggedInPage({}));
    expect(errHtml).toContain("Unable to load your dashboard");
    expect(errHtml).toContain("/logged-in?view=feed");
    expect(redirectSpy).not.toHaveBeenCalled();

    // Un-onboarded user -> /user/profile-setup?from=logged-in
    getSessionSpy.mockResolvedValueOnce({
      user: { email: "new@paayh.com", email_verified: true, loginAt: 99999 },
    });
    isRevokedSpy.mockResolvedValueOnce(false);
    getProfileSpy.mockResolvedValueOnce({ redirectUrl: "/user/profile-setup" });
    await expect(LoggedInPage({})).rejects.toThrow(
      "NEXT_REDIRECT:/user/profile-setup?from=logged-in"
    );
  });

  it("6. app/admin/page.tsx routes revoked sessions to /auth/clear-revoked and profile-setup guards against ping-pong redirects", () => {
    const adminSrc = readRepoFile("app/admin/page.tsx");
    expect(adminSrc).toContain('redirect("/auth/clear-revoked")');
    expect(adminSrc).not.toMatch(/isSessionRevokedByLogout[\s\S]{0,80}redirect\("\/"\)/);

    const setupSrc = readRepoFile("app/user/profile-setup/page.tsx");
    expect(setupSrc).toContain('get("from") === "logged-in"');
    expect(setupSrc).toContain("paayh_setup_redirect_ts");
  });
});
