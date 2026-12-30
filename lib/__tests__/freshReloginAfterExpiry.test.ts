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
    expect(hbSrc).toContain("initNow - sessionStartMs >= WEB_INACTIVITY_TIMEOUT_MS");
    expect(hbSrc).toContain("initNow - existingLast >= WEB_INACTIVITY_TIMEOUT_MS");
    expect(hbSrc).toContain("WEB_INACTIVITY_TIMEOUT_MS = 24 * 60 * 60 * 1000");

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

  it("uses internal.createdAt fallback strictly for logout revocation when auth_time is absent while keeping beforeSessionSaved strict", async () => {
    const { getSessionLoginTimestampMs } = await import("../security/sessionLoginTime");

    // 1. Verified user.loginAt (from auth_time) always wins over a newer internal.createdAt
    const staleAuthTimeMs = 1_700_000_000_000;
    const freshCreatedAtSec = 1_700_007_200;
    expect(
      getSessionLoginTimestampMs({
        user: { email: "sso@paayh.com", loginAt: staleAuthTimeMs },
        internal: { createdAt: freshCreatedAtSec },
      })
    ).toBe(staleAuthTimeMs);

    // 2. Email/password login without auth_time/loginAt falls back to server-written internal.createdAt * 1000
    expect(
      getSessionLoginTimestampMs({
        user: { email: "email@paayh.com", email_verified: true },
        internal: { createdAt: freshCreatedAtSec },
      })
    ).toBe(freshCreatedAtSec * 1000);

    // 3. Invalid or missing timestamps return undefined
    expect(getSessionLoginTimestampMs({ user: { email: "a@paayh.com" } })).toBeUndefined();
    expect(
      getSessionLoginTimestampMs({ user: { loginAt: 0 }, internal: { createdAt: Number.NaN } })
    ).toBeUndefined();
    expect(getSessionLoginTimestampMs(null)).toBeUndefined();

    // 4. P0-8: beforeSessionSaved must still leave loginAt/authTime undefined when auth_time is absent
    vi.doMock("@/lib/edgeRejoinHelper", () => ({
      clearSelfDeactivationForRejoinEdge: vi.fn().mockResolvedValue(undefined),
    }));
    const { beforeSessionSaved } = await import("../auth0");
    const saved = await beforeSessionSaved({
      user: { email: "email@paayh.com", email_verified: true } as Record<string, unknown>,
    });
    expect(saved.user?.loginAt).toBeUndefined();
    expect(saved.user?.authTime).toBeUndefined();

    // 5. Revocation check allows post-logout email login via internal.createdAt and rejects pre-logout sessions
    const revokedAtMs = (freshCreatedAtSec - 10) * 1000;
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => String(revokedAtMs)),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { sessions_revoked_at: new Date(revokedAtMs).toISOString() },
                error: null,
              }),
            }),
          }),
        })),
      },
    }));
    const { isSessionRevokedByLogout } = await import("../authHelper");
    const freshEmailLoginMs = getSessionLoginTimestampMs({
      user: { email: "email@paayh.com", email_verified: true },
      internal: { createdAt: freshCreatedAtSec },
    });
    const staleEmailLoginMs = getSessionLoginTimestampMs({
      user: { email: "email@paayh.com", email_verified: true },
      internal: { createdAt: freshCreatedAtSec - 60 },
    });
    expect(await isSessionRevokedByLogout("email@paayh.com", freshEmailLoginMs)).toBe(false);
    expect(await isSessionRevokedByLogout("email@paayh.com", staleEmailLoginMs)).toBe(true);

    // 6. All web revocation call sites wire getSessionLoginTimestampMs
    for (const rel of [
      "app/logged-in/page.tsx",
      "app/admin/page.tsx",
      "app/page.tsx",
      "app/auth/clear-revoked/route.ts",
      "middleware.ts",
      "lib/auth/bearerAndAdminVerifier.ts",
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src).toContain("getSessionLoginTimestampMs");
    }
  });
});
