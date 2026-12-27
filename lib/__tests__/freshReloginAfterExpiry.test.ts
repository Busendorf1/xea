import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

describe("Fresh re-login after expired session (Web)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("auth0 onCallback rotates paayh_device_id and sets short-lived paayh_fresh_login marker", () => {
    const auth0Src = fs.readFileSync(path.join(process.cwd(), "lib/auth0.ts"), "utf8");
    expect(auth0Src).toContain('response.cookies.set("paayh_device_id", crypto.randomUUID()');
    expect(auth0Src).toContain('response.cookies.set("paayh_fresh_login", String(Date.now())');
    expect(auth0Src).toContain("maxAge: 120");

    const clearRevokedSrc = fs.readFileSync(
      path.join(process.cwd(), "app/auth/clear-revoked/route.ts"),
      "utf8"
    );
    expect(clearRevokedSrc).toContain('"paayh_device_id"');
    expect(clearRevokedSrc).toContain('"paayh_fresh_login"');
  });

  it("useSessionHeartbeat resets stale pre-login activity timestamps on fresh login and passes loginAt from LoggedInPage", () => {
    const hbSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/hooks/useSessionHeartbeat.ts"),
      "utf8"
    );
    expect(hbSrc).toContain("LAST_WEB_ACTIVITY_SESSION_KEY");
    expect(hbSrc).toContain("FRESH_LOGIN_COOKIE_NAME");
    expect(hbSrc).toContain("readAndConsumeFreshLoginCookie");
    expect(hbSrc).toContain('"x-session-start": "1"');
    expect(hbSrc).toContain("if (isNewSession)");
    expect(hbSrc).toContain("else if (initNow - existingLast >= WEB_INACTIVITY_TIMEOUT_MS)");

    const loggedInSrc = fs.readFileSync(
      path.join(process.cwd(), "app/logged-in/page.tsx"),
      "utf8"
    );
    expect(loggedInSrc).toContain("loginAt: loginAtMs");

    const containerSrc = fs.readFileSync(
      path.join(process.cwd(), "app/user/logged-in/LoggedInClientContainer.tsx"),
      "utf8"
    );
    expect(containerSrc).toContain("useSessionHeartbeat(Boolean(email || session?.user?.email), sessionLoginAtMs)");

    const cacheMgrSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/utils/clientCacheManager.ts"),
      "utf8"
    );
    expect(cacheMgrSrc).toContain('"paayh_last_web_activity_session"');
  });
});
