import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";

const root = process.cwd();
const readRepoFile = (relPath: string) => fs.readFileSync(path.join(root, relPath), "utf8");

describe("Web Wallet Modal Scroll, PIN Removal (walletUnlockToken), and Post-Login Redirect", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("1. DashboardModals.module.css enables vertical scrolling with min-height: 0 on both .modalBody and .modalBodyColumn", () => {
    const css = readRepoFile("components/DashboardClient/DashboardModals.module.css");

    const modalBodyColumnMatch = css.match(/\.modalBodyColumn\s*\{[^}]*\}/);
    const modalBodyMatch = css.match(/\.modalBody\s*\{[^}]*\}/);
    const modalContentMatch = css.match(/\.modalContent\s*\{[^}]*\}/);

    expect(modalBodyColumnMatch).toBeTruthy();
    expect(modalBodyColumnMatch![0]).toContain("overflow-y: auto");
    expect(modalBodyColumnMatch![0]).toContain("min-height: 0");
    expect(modalBodyColumnMatch![0]).toContain("flex: 1 1 auto");
    expect(modalBodyColumnMatch![0]).not.toContain("overflow: hidden");

    expect(modalBodyMatch).toBeTruthy();
    expect(modalBodyMatch![0]).toContain("overflow-y: auto");
    expect(modalBodyMatch![0]).toContain("min-height: 0");
    expect(modalBodyMatch![0]).toContain("flex: 1 1 auto");

    expect(modalContentMatch).toBeTruthy();
    expect(modalContentMatch![0]).toContain("min-height: 0");
    expect(css).toContain(".modalOverlayKeyboardOpen");
    expect(css).not.toContain(".modalContainer");
  });

  it("2. SendMoneyModal and WithdrawalModal remove redundant 4-digit PIN inputs, use walletUnlockToken, handle PIN_UNLOCK_EXPIRED, and track visualViewport", () => {
    const sendSrc = readRepoFile("components/DashboardClient/SendMoneyModal.tsx");
    const withdrawSrc = readRepoFile("components/DashboardClient/WithdrawalModal.tsx");

    for (const [label, src] of [
      ["SendMoneyModal", sendSrc],
      ["WithdrawalModal", withdrawSrc],
    ] as const) {
      expect(src, `${label} should not render 4-Digit Wallet PIN label`).not.toContain("4-Digit Wallet PIN");
      expect(src, `${label} should not keep raw walletPin state`).not.toContain("walletPin");
      expect(src, `${label} should not accept defaultPin`).not.toContain("defaultPin");
      expect(src, `${label} should send walletUnlockToken`).toContain("walletUnlockToken");
      expect(src, `${label} should handle PIN_UNLOCK_EXPIRED`).toContain("PIN_UNLOCK_EXPIRED");
      expect(src, `${label} should invoke onUnlockExpired`).toContain("onUnlockExpired");
      expect(src, `${label} should track window.visualViewport`).toContain("window.visualViewport");
      expect(src, `${label} should scroll focused inputs into view`).toContain("scrollIntoView");
    }

    expect(sendSrc).toContain("/api/payments/transfer");
    expect(withdrawSrc).toContain("/api/withdrawals/initiate");
  });

  it("3. DashboardWalletCard, DashboardModalsPortal, and DashboardClient wire walletUnlockToken and re-auth flow", () => {
    const walletCardSrc = readRepoFile("components/DashboardClient/DashboardWalletCard.tsx");
    const portalSrc = readRepoFile("components/DashboardClient/DashboardModalsPortal.tsx");
    const dashboardSrc = readRepoFile("components/DashboardClient/page.tsx");

    expect(walletCardSrc).toContain("walletUnlockToken");
    expect(walletCardSrc).toContain("pinReauthRequest");
    expect(walletCardSrc).toContain("if (!showBalance || !walletUnlockToken)");
    expect(walletCardSrc).toContain("String(data.walletUnlockToken || \"\")");

    expect(portalSrc).toContain("walletUnlockToken");
    expect(portalSrc).toContain("onWithdrawUnlockExpired");
    expect(portalSrc).toContain("onSendUnlockExpired");
    expect(portalSrc).not.toContain("defaultPin");
    expect(portalSrc).not.toContain("unlockedWalletPin");

    expect(dashboardSrc).toContain("walletUnlockToken");
    expect(dashboardSrc).toContain("pinReauthRequest");
    expect(dashboardSrc).not.toContain("unlockedWalletPin");
  });

  it("4. GET /auth/login defaults returnTo to /logged-in?view=feed while preserving valid deep links and rejecting open redirects", async () => {
    const startLoginSpy = vi.fn(async (opts: any) => new Response(JSON.stringify(opts), { status: 200 }));
    vi.doMock("@/lib/auth0", () => ({
      auth0: { startInteractiveLogin: startLoginSpy },
    }));

    const { GET } = await import("../../app/auth/login/route");

    await GET(new NextRequest("https://paayh.com/auth/login?connection=google-oauth2"));
    expect(startLoginSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ returnTo: "/logged-in?view=feed" })
    );

    await GET(new NextRequest("https://paayh.com/auth/login?returnTo=/"));
    expect(startLoginSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ returnTo: "/logged-in?view=feed" })
    );

    await GET(new NextRequest("https://paayh.com/auth/login?returnTo=/login"));
    expect(startLoginSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ returnTo: "/logged-in?view=feed" })
    );

    await GET(new NextRequest("https://paayh.com/auth/login?returnTo=//evil.com/phish"));
    expect(startLoginSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ returnTo: "/logged-in?view=feed" })
    );

    await GET(
      new NextRequest(
        "https://paayh.com/auth/login?returnTo=%2Flogged-in%3Fview%3Dfeed%26sharedAdId%3Dabc123"
      )
    );
    expect(startLoginSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ returnTo: "/logged-in?view=feed&sharedAdId=abc123" })
    );
  });

  it("5. lib/auth0.ts defaults callback redirect to /logged-in?view=feed", () => {
    const auth0Src = readRepoFile("lib/auth0.ts");
    expect(auth0Src).toContain('const DEFAULT_POST_LOGIN_PATH = "/logged-in?view=feed"');
    expect(auth0Src).toContain("new URL(DEFAULT_POST_LOGIN_PATH, baseUrl).toString()");
  });

  it("6. middleware redirects authenticated / and /login requests to /logged-in?view=feed without touching unauthenticated visitors", async () => {
    const getSessionSpy = vi.fn(async () => ({
      user: { email: "user@paayh.com", email_verified: true },
    }));
    const auth0MiddlewareSpy = vi.fn(async () => new Response(null, { status: 200 }));

    vi.doMock("../../lib/auth0", () => ({
      auth0: {
        getSession: getSessionSpy,
        middleware: auth0MiddlewareSpy,
      },
    }));

    const { middleware } = await import("../../middleware");

    // Unauthenticated visitor on / (no session cookie): zero Auth0 calls, normal render
    const guestReq = new NextRequest("https://paayh.com/");
    const guestRes = await middleware(guestReq);
    expect(guestRes.status).toBe(200);
    expect(getSessionSpy).not.toHaveBeenCalled();
    expect(auth0MiddlewareSpy).not.toHaveBeenCalled();

    // Authenticated user on / with session cookie: immediate 307 redirect to /logged-in?view=feed
    const authedRootReq = new NextRequest("https://paayh.com/", {
      headers: { cookie: "__session=valid_cookie_payload" },
    });
    const authedRootRes = await middleware(authedRootReq);
    expect(authedRootRes.status).toBe(307);
    expect(authedRootRes.headers.get("location")).toBe("https://paayh.com/logged-in?view=feed");
    expect(getSessionSpy).toHaveBeenCalledTimes(1);

    // Authenticated user on /login with sharedAdId: preserves sharedAdId in /logged-in redirect
    const authedLoginReq = new NextRequest("https://paayh.com/login?sharedAdId=ad_999", {
      headers: { cookie: "appSession=valid_cookie_payload" },
    });
    const authedLoginRes = await middleware(authedLoginReq);
    expect(authedLoginRes.status).toBe(307);
    expect(authedLoginRes.headers.get("location")).toBe(
      "https://paayh.com/logged-in?view=feed&sharedAdId=ad_999"
    );
  });
});
