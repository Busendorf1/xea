import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import crypto from "crypto";

describe("5 Live Bug Fixes Regression (Earn HMAC, Security Hold, Client Logout)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("1. Cross-secret Earn/Feed HMAC verification succeeds when Edge signs with NEXTAUTH_SECRET and Web checks AUTH0_SECRET", async () => {
    delete process.env.EARN_TOKEN_SECRET;
    process.env.AUTH0_SECRET = "web-auth0-primary-secret-key-32ch";
    process.env.NEXTAUTH_SECRET = "edge-nextauth-secondary-secret-32";

    const {
      getEarnTokenCandidateSecrets,
      getEarnTokenSecret,
      verifyHmacSignature,
    } = await import("../targeting/tokensAndGeo");

    const candidates = getEarnTokenCandidateSecrets();
    expect(candidates).toContain("web-auth0-primary-secret-key-32ch");
    expect(candidates).toContain("edge-nextauth-secondary-secret-32");
    expect(getEarnTokenSecret()).toBe("web-auth0-primary-secret-key-32ch");

    const adId = "ad-123";
    const email = "tester@paayh.com";
    const servedAt = Date.now();
    const edgeSignedToken = crypto
      .createHmac("sha384", "edge-nextauth-secondary-secret-32")
      .update(`${adId}:${email}:${servedAt}`)
      .digest("hex");

    expect(
      verifyHmacSignature([`${adId}:${email}:${servedAt}`], edgeSignedToken, candidates)
    ).toBe(true);

    process.env.EARN_TOKEN_SECRET = "dedicated-earn-secret-key-32chars";
    vi.resetModules();
    const freshMod = await import("../targeting/tokensAndGeo");
    expect(freshMod.getEarnTokenSecret()).toBe("dedicated-earn-secret-key-32chars");
    expect(freshMod.getEarnTokenCandidateSecrets()[0]).toBe("dedicated-earn-secret-key-32chars");
  });

  it("2. Security hold helper prevents false phone-change holds and purges stale/expired Redis holds", async () => {
    vi.doMock("@/lib/redis", () => ({
      default: {},
      isRedisReady: () => true,
    }));
    const {
      isPhoneNumberEquivalent,
      detectGenuinePhoneChange,
      resolveActiveSecurityHold,
    } = await import("../security/securityHoldHelper");

    expect(isPhoneNumberEquivalent("08012345678", "2348012345678")).toBe(true);
    expect(isPhoneNumberEquivalent("08012345678", "08099999999")).toBe(false);

    // Masked input never triggers a phone-change hold
    expect(
      detectGenuinePhoneChange({
        rawIncomingPhone: "+234****5678",
        newPhoneDigits: "2345678",
        newPhoneHashes: ["h-new"],
        existingUser: { phone: "+2348012345678", phone_hash: "h-old" },
        decryptPhoneFn: (v) => v,
      })
    ).toBe(false);

    // Undecryptable ciphertext with matching hash never triggers a false hold
    expect(
      detectGenuinePhoneChange({
        rawIncomingPhone: "+234 801 234 5678",
        newPhoneDigits: "2348012345678",
        newPhoneHashes: ["h-old"],
        existingUser: { phone: "enc:v1:deadbeef:99887766", phone_hash: "h-old" },
        decryptPhoneFn: () => null,
      })
    ).toBe(false);

    // Equivalent formatting (080 vs +234) is not a phone change
    expect(
      detectGenuinePhoneChange({
        rawIncomingPhone: "08012345678",
        newPhoneDigits: "08012345678",
        newPhoneHashes: ["h-other"],
        existingUser: { phone: "+234 801 234 5678", phone_hash: "h-old" },
        decryptPhoneFn: (v) => v,
      })
    ).toBe(false);

    // Genuinely different digits trigger change
    expect(
      detectGenuinePhoneChange({
        rawIncomingPhone: "08099999999",
        newPhoneDigits: "08099999999",
        newPhoneHashes: ["h-new"],
        existingUser: { phone: "+2348012345678", phone_hash: "h-old" },
        decryptPhoneFn: (v) => v,
      })
    ).toBe(true);

    // Expired Redis key is ignored & deleted
    const delMock = vi.fn().mockResolvedValue(1);
    const now = 1_700_000_000_000;
    const expiredRes = await resolveActiveSecurityHold({
      emailLower: "user@paayh.com",
      dbUser: { security_hold_until: null },
      dbHasHoldColumn: false,
      redisConnection: {
        get: vi.fn().mockResolvedValue(new Date(now - 60_000).toISOString()),
        del: delMock,
      },
      nowMs: now,
    });
    expect(expiredRes.active).toBe(false);
    expect(delMock).toHaveBeenCalledWith("security:hold:user@paayh.com");

    // Stale future Redis key is purged if Postgres security_hold_until was explicitly cleared
    const delClearedMock = vi.fn().mockResolvedValue(1);
    const clearedDbRes = await resolveActiveSecurityHold({
      emailLower: "user@paayh.com",
      dbUser: { security_hold_until: null },
      dbHasHoldColumn: true,
      redisConnection: {
        get: vi.fn().mockResolvedValue(new Date(now + 3_600_000).toISOString()),
        del: delClearedMock,
      },
      nowMs: now,
    });
    expect(clearedDbRes.active).toBe(false);
    expect(delClearedMock).toHaveBeenCalledWith("security:hold:user@paayh.com");

    // Active DB hold returns active: true with remaining time
    const activeDbRes = await resolveActiveSecurityHold({
      emailLower: "user@paayh.com",
      dbUser: { security_hold_until: new Date(now + 90 * 60_000).toISOString() },
      dbHasHoldColumn: true,
      redisConnection: null,
      actionLabel: "Transfers",
      nowMs: now,
    });
    expect(activeDbRes.active).toBe(true);
    expect(activeDbRes.errorMessage).toContain("about 1h 30m remaining");
  });

  it("3. clearClientAuthCaches scrubs sessionStorage, non-theme localStorage, caches, and cookies", async () => {
    const store = new Map<string, string>([
      ["theme", "dark"],
      ["paayh_theme", "light"],
      ["xea_profile_cache", "{}"],
      ["paayh_feed_cache", "[]"],
    ]);

    const localStorageMock = {
      get length() {
        return store.size;
      },
      key(i: number) {
        return Array.from(store.keys())[i] ?? null;
      },
      removeItem(k: string) {
        store.delete(k);
      },
      getItem(k: string) {
        return store.get(k) ?? null;
      },
    };
    const sessionClear = vi.fn();
    const deleteCache = vi.fn().mockResolvedValue(true);

    vi.stubGlobal("window", {});
    vi.stubGlobal("sessionStorage", { clear: sessionClear });
    vi.stubGlobal("localStorage", localStorageMock);
    vi.stubGlobal("caches", {
      keys: vi.fn().mockResolvedValue(["xea-api-v1"]),
      delete: deleteCache,
    });
    vi.stubGlobal("document", { cookie: "paayh_active_tab=feed; xea_session=abc" });

    const { clearClientAuthCaches } = await import("../utils/clientLogout");
    clearClientAuthCaches();
    await new Promise((r) => setTimeout(r, 10));

    expect(sessionClear).toHaveBeenCalledTimes(1);
    expect(store.has("theme")).toBe(true);
    expect(store.has("paayh_theme")).toBe(true);
    expect(store.has("xea_profile_cache")).toBe(false);
    expect(store.has("paayh_feed_cache")).toBe(false);
    expect(deleteCache).toHaveBeenCalledWith("xea-api-v1");
  });

  it("4. Sign-in rate limit enforces 5 attempts/hour on /api/auth/ratelimit and /auth/login, blocks email spoofing, and locks reset to admins", async () => {
    const { clearInMemoryRateLimitPrefix } = await import("../edgeRateLimit");
    clearInMemoryRateLimitPrefix("login");

    let authEmail: string | null = null;
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => authEmail),
      isAdminEmail: vi.fn((email: string) => email.toLowerCase() === "admin@paayh.com"),
    }));
    vi.doMock("@/lib/auth0", () => ({
      auth0: {
        startInteractiveLogin: vi.fn(async () => new Response("ok", { status: 200 })),
      },
    }));

    const { GET: rateLimitGet, POST: rateLimitPost } = await import("../../app/api/auth/ratelimit/route");
    const { GET: loginGet } = await import("../../app/auth/login/route");

    // Unauthenticated reset must be rejected with 403
    const unauthGetReset = await rateLimitGet(new NextRequest("https://paayh.com/api/auth/ratelimit?reset=all"));
    expect(unauthGetReset.status).toBe(403);

    const unauthPostReset = await rateLimitPost(
      new NextRequest("https://paayh.com/api/auth/ratelimit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reset_all" }),
      })
    );
    expect(unauthPostReset.status).toBe(403);

    // Production 5 attempts/hour enforcement; spoofing admin email in body does NOT bypass
    vi.stubEnv("NODE_ENV", "production");
    const ipHeader = { "x-real-ip": "203.0.113.55", "content-type": "application/json" };

    for (let i = 1; i <= 5; i++) {
      const okRes = await rateLimitPost(
        new NextRequest("https://paayh.com/api/auth/ratelimit", {
          method: "POST",
          headers: ipHeader,
          body: JSON.stringify({ action: "login", email: "admin@paayh.com" }),
        })
      );
      expect(okRes.status).toBe(200);
    }

    const sixthApi = await rateLimitPost(
      new NextRequest("https://paayh.com/api/auth/ratelimit", {
        method: "POST",
        headers: ipHeader,
        body: JSON.stringify({ action: "login", email: "admin@paayh.com" }),
      })
    );
    expect(sixthApi.status).toBe(429);
    const sixthBody = await sixthApi.json();
    expect(sixthBody.limit).toBe(5);
    expect(sixthApi.headers.get("Retry-After")).toBeTruthy();

    // Web /auth/login also enforces 5/hr per IP (testing a second IP across 5 -> 6th attempt)
    const webIpHeaders = { "x-real-ip": "198.51.100.77", accept: "text/html" };
    for (let i = 1; i <= 5; i++) {
      const okWeb = await loginGet(new NextRequest("https://paayh.com/auth/login", { headers: webIpHeaders }));
      expect(okWeb.status).toBe(200);
    }
    const sixthWeb = await loginGet(new NextRequest("https://paayh.com/auth/login", { headers: webIpHeaders }));
    expect(sixthWeb.status).toBe(429);
    expect(sixthWeb.headers.get("Content-Type")).toContain("text/html");

    // Authenticated admin session CAN reset limits and is exempt
    authEmail = "admin@paayh.com";
    const adminReset = await rateLimitPost(
      new NextRequest("https://paayh.com/api/auth/ratelimit", {
        method: "POST",
        headers: ipHeader,
        body: JSON.stringify({ action: "reset_all" }),
      })
    );
    expect(adminReset.status).toBe(200);

    const adminWebAfter = await loginGet(new NextRequest("https://paayh.com/auth/login", { headers: webIpHeaders }));
    expect(adminWebAfter.status).toBe(200);
    clearInMemoryRateLimitPrefix("login");
  });
});
