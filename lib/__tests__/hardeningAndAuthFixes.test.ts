import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import crypto from "crypto";

function makeJsonReq(url: string, method = "POST", body?: Record<string, unknown>, headers?: Record<string, string>) {
  return new NextRequest(url, {
    method,
    headers: { "content-type": "application/json", ...(headers || {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe("Auth Account Picker, Scalable Logout, Report/Boost Hardening & Highlight Fixes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("GET /auth/login forces account selection prompt across Google, Apple, and default login", async () => {
    const startLoginSpy = vi.fn(async (opts: any) => new Response(JSON.stringify(opts), { status: 200 }));
    vi.doMock("@/lib/auth0", () => ({
      auth0: { startInteractiveLogin: startLoginSpy },
    }));

    const { GET } = await import("../../app/auth/login/route");
    await GET(new NextRequest("https://paayh.com/auth/login?connection=google-oauth2"));
    expect(startLoginSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        authorizationParameters: expect.objectContaining({
          connection: "google-oauth2",
          prompt: "login",
          max_age: "0",
        }),
      })
    );

    await GET(new NextRequest("https://paayh.com/auth/login?connection=apple"));
    expect(startLoginSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        authorizationParameters: expect.objectContaining({
          connection: "apple",
          prompt: "login",
        }),
      })
    );

    await GET(new NextRequest("https://paayh.com/auth/login"));
    expect(startLoginSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        authorizationParameters: expect.objectContaining({
          prompt: "login",
        }),
      })
    );
  });

  it("POST /auth/logout sets 30-day revocation TTL, persists sessions_revoked_at, and GET /auth/logout emits Clear-Site-Data header", async () => {
    const setSpy = vi.fn(async () => "OK");
    const delSpy = vi.fn(async () => 1);
    const dbUpdateEqSpy = vi.fn(async () => ({ error: null }));
    const dbUpdateSpy = vi.fn(() => ({ eq: dbUpdateEqSpy }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
      revokeUserTokensLocally: vi.fn(),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: setSpy, del: delSpy },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({ update: dbUpdateSpy })),
      },
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      revokeAuth0SessionsByEmail: vi.fn(async () => false),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));

    const { POST, GET } = await import("../../app/auth/logout/route");
    const token = "test-bearer-token";
    const expectedDigest = crypto.createHash("sha256").update(token).digest("hex");
    const postRes = await POST(
      new NextRequest("https://paayh.com/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      })
    );
    expect(postRes.status).toBe(200);
    expect(setSpy).toHaveBeenCalledWith(
      `auth:revoked_token:${expectedDigest}`,
      "1",
      "EX",
      2592000
    );
    expect(setSpy).toHaveBeenCalledWith(
      "revoked_before:user@paayh.com",
      expect.any(String),
      "EX",
      2592000
    );
    expect(setSpy).toHaveBeenCalledWith(
      "wallet_unlock_revoked_before:user@paayh.com",
      expect.any(String),
      "EX",
      600
    );
    expect(dbUpdateSpy).toHaveBeenCalledWith({
      sessions_revoked_at: expect.any(String),
    });
    expect(dbUpdateEqSpy).toHaveBeenCalledWith("email", "user@paayh.com");

    const getRes = await GET(new NextRequest("https://paayh.com/auth/logout?returnTo=/"));
    expect(getRes.status).toBe(307);
    expect(getRes.headers.get("Clear-Site-Data")).toBe('"cache", "cookies", "storage"');
  });

  it("POST /api/campaigns/report falls back to 24h DB rate-limit when Redis is down & rejects missing advertiser target", async () => {
    let recentReportsCount = 4;
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "reporter@paayh.com"),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "end" },
      isRedisReady: () => false,
    }));
    const mockReportDb = {
      from: vi.fn((table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          gte: vi.fn(() => chain),
          limit: vi.fn(async () => ({
            data: Array.from({ length: recentReportsCount }, (_, i) => ({ id: `r-${i}` })),
            error: null,
          })),
          maybeSingle: vi.fn(async () => {
            if (table === "addsactive") {
              return { data: { user_email: "owner@paayh.com" }, error: null };
            }
            return { data: null, error: null };
          }),
          insert: vi.fn(async () => ({ error: null })),
          upsert: vi.fn(async () => ({ error: null })),
        };
        return chain;
      }),
    };
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockReportDb,
      supabaseReadOnly: mockReportDb,
    }));

    const { POST } = await import("../../app/api/campaigns/report/route");
    const invalidIdRes = await POST(
      makeJsonReq("https://paayh.com/api/campaigns/report", "POST", {
        adId: "ad-123",
        reportType: "ad",
      })
    );
    expect(invalidIdRes.status).toBe(400);

    const validAdId = "00000000-0000-4000-8000-000000000123";
    const blockedRes = await POST(
      makeJsonReq("https://paayh.com/api/campaigns/report", "POST", {
        adId: validAdId,
        reportType: "ad",
      })
    );
    expect(blockedRes.status).toBe(429);

    recentReportsCount = 1;
    const okRes = await POST(
      makeJsonReq("https://paayh.com/api/campaigns/report", "POST", {
        adId: validAdId,
        reportType: "ad",
      })
    );
    expect(okRes.status).toBe(200);
  });

  it("Boost moderation requires >=3 distinct pending reporters or 1 escalated status, and highlight boost writes is_boosted/boosted_amount/boosted_at", async () => {
    let reportRows: Array<{ id: string; status: string; reporter_email: string }> = [
      { id: "r1", status: "pending", reporter_email: "troll@paayh.com" },
    ];
    vi.doMock("@/lib/redis", () => ({
      default: {},
      isRedisReady: () => false,
    }));
    const mockBoostDb = {
      from: vi.fn((table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          in: vi.fn(() => chain),
          limit: vi.fn(async () => ({ data: table === "ad_reports" ? reportRows : [], error: null })),
          maybeSingle: vi.fn(async () => {
            if (table === "newsactive") {
              return {
                data: { id: "hl-1", user_email: "owner@paayh.com", campaign_days: 3, bid_price: 1000 },
                error: null,
              };
            }
            if (table === "users") {
              return { data: { country: "Nigeria", wallet_pin_hash: "h" }, error: null };
            }
            return { data: null, error: null };
          }),
        };
        return chain;
      }),
    };
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockBoostDb,
      supabaseReadOnly: mockBoostDb,
    }));

    const { resolveBoostTargetAndContext, computeBoostPricingAndPayload } = await import(
      "../../lib/ads/boostHelpers"
    );

    const singleFakeReport = await resolveBoostTargetAndContext("hl-1", "owner@paayh.com");
    expect(singleFakeReport.hasActiveReports).toBe(false);

    reportRows = [
      { id: "r1", status: "pending", reporter_email: "u1@paayh.com" },
      { id: "r2", status: "pending", reporter_email: "u2@paayh.com" },
      { id: "r3", status: "pending", reporter_email: "u3@paayh.com" },
    ];
    const threeDistinctReports = await resolveBoostTargetAndContext("hl-1", "owner@paayh.com");
    expect(threeDistinctReports.hasActiveReports).toBe(true);

    reportRows = [{ id: "r4", status: "action_taken", reporter_email: "mod@paayh.com" }];
    const escalatedReport = await resolveBoostTargetAndContext("hl-1", "owner@paayh.com");
    expect(escalatedReport.hasActiveReports).toBe(true);

    const pricing = await computeBoostPricingAndPayload({
      ad: { id: "hl-1", campaign_days: 3, bid_price: 1000, created_at: new Date().toISOString() },
      isHighlight: true,
      userCountry: "Nigeria",
      addImpressionsNum: 0,
      addDaysNum: 2,
    });
    expect(pricing.updatePayload?.is_boosted).toBe(true);
    expect(pricing.updatePayload?.boosted_amount).toBe(2000);
    expect(typeof pricing.updatePayload?.boosted_at).toBe("string");
    expect(typeof pricing.updatePayload?.scheduled_end_at).toBe("string");
  });

  it("POST /api/payments/kora-webhook verifies real sk_test_* signatures even in production NODE_ENV", async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevTestKey = process.env.KORA_TEST_SECRET_KEY;
    const prevSecretKey = process.env.KORA_SECRET_KEY;
    try {
      (process.env as any).NODE_ENV = "production";
      delete process.env.KORA_SECRET_KEY;
      process.env.KORA_TEST_SECRET_KEY = "sk_test_real_kora_integration_key_123";

      const eventBody = JSON.stringify({
        event: "charge.success",
        data: { reference: "ref-test-1", amount: 1000, currency: "NGN" },
      });
      const sig = crypto
        .createHmac("sha256", process.env.KORA_TEST_SECRET_KEY)
        .update(JSON.stringify({ reference: "ref-test-1", amount: 1000, currency: "NGN" }))
        .digest("hex");

      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
        isRedisReady: () => false,
        isRedisQuotaExceeded: () => false,
      }));
      vi.doMock("@/lib/payment/processPayment", () => ({
        processSuccessfulPayment: vi.fn(async () => ({ success: true })),
      }));
      vi.doMock("@/lib/payment/paymentLookup", () => ({
        findPaymentByAnyReference: vi.fn(async () => ({ reference: "ref-test-1", status: "success" })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            insert: vi.fn(async () => ({ error: null })),
            delete: vi.fn().mockReturnThis(),
          })),
        },
      }));

      const { POST } = await import("../../app/api/payments/kora-webhook/route");
      const res = await POST(
        new NextRequest("https://paayh.com/api/payments/kora-webhook", {
          method: "POST",
          headers: { "x-korapay-signature": sig, "content-type": "application/json" },
          body: eventBody,
        })
      );
      expect(res.status).toBe(200);
    } finally {
      (process.env as any).NODE_ENV = prevEnv;
      if (prevTestKey === undefined) delete process.env.KORA_TEST_SECRET_KEY;
      else process.env.KORA_TEST_SECRET_KEY = prevTestKey;
      if (prevSecretKey === undefined) delete process.env.KORA_SECRET_KEY;
      else process.env.KORA_SECRET_KEY = prevSecretKey;
    }
  }, 30000);

  it("POST /api/highlights/impression excludes owner self-views without recording views", async () => {
    const bufferSpy = vi.fn(async () => {});
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "owner@paayh.com"),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "end" },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferHighlightImpression: bufferSpy,
      getPendingHighlightImpressionDeltas: vi.fn(async () => ({})),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      supabaseReadOnly: {
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({
            data: { id: "hl-owner-1", user_email: "owner@paayh.com", impression_count: 14 },
            error: null,
          })),
        })),
      },
    }));

    const prevSecret = process.env.EARN_TOKEN_SECRET;
    process.env.EARN_TOKEN_SECRET = prevSecret || "test-hl-imp-secret-32-chars-minimum!";
    try {
      const { signHighlightImpressionToken } = await import(
        "@/lib/highlights/highlightImpressionToken"
      );
      const impressionToken = signHighlightImpressionToken("hl-owner-1", "owner@paayh.com");
      const { POST } = await import("../../app/api/highlights/impression/route");
      const res = await POST(
        makeJsonReq("https://paayh.com/api/highlights/impression", "POST", {
          highlightId: "hl-owner-1",
          impressionToken,
        })
      );
      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.isOwner).toBe(true);
      expect(json.views).toBe(14);
      expect(bufferSpy).not.toHaveBeenCalled();
    } finally {
      if (prevSecret === undefined) delete process.env.EARN_TOKEN_SECRET;
      else process.env.EARN_TOKEN_SECRET = prevSecret;
    }
  });

  it("POST /auth/logout blacklists exact bearer digest for 30 days & persists exact revoked_before boundary", async () => {
    const setSpy = vi.fn(async (..._args: unknown[]) => "OK");
    const delSpy = vi.fn(async () => 1);
    const dbUpdateEqSpy = vi.fn(async () => ({ error: null }));
    const dbUpdateSpy = vi.fn((_payload: { sessions_revoked_at: string }) => ({ eq: dbUpdateEqSpy }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "relogin@paayh.com"),
      revokeUserTokensLocally: vi.fn(),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: setSpy, del: delSpy },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({ update: dbUpdateSpy })),
      },
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      revokeAuth0SessionsByEmail: vi.fn(async () => false),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));

    const beforeMs = Date.now();
    const { POST } = await import("../../app/auth/logout/route");
    const token = "same-second-logout-token";
    const expectedDigest = crypto.createHash("sha256").update(token).digest("hex");
    const res = await POST(
      new NextRequest("https://paayh.com/auth/logout", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      })
    );
    const afterMs = Date.now();
    expect(res.status).toBe(200);
    expect(setSpy).toHaveBeenCalledWith(`auth:revoked_token:${expectedDigest}`, "1", "EX", 2592000);
    const revokedCall = setSpy.mock.calls.find((c: any[]) => c[0] === "revoked_before:relogin@paayh.com");
    expect(revokedCall).toBeTruthy();
    expect(revokedCall![2]).toBe("EX");
    expect(revokedCall![3]).toBe(2592000);
    const cutoff = Number(revokedCall![1]);
    expect(cutoff).toBeGreaterThanOrEqual(beforeMs);
    expect(cutoff).toBeLessThanOrEqual(afterMs);
    expect(dbUpdateSpy).toHaveBeenCalledWith({
      sessions_revoked_at: new Date(cutoff).toISOString(),
    });
    expect(dbUpdateEqSpy).toHaveBeenCalledWith("email", "relogin@paayh.com");
  });

  it("POST /api/highlights/delete deletes owned highlight without 405 Method Not Allowed", async () => {
    const deleteEqSpy = vi.fn(async () => ({ error: null }));
    const purgeSpy = vi.fn(async () => {});
    const invCampSpy = vi.fn(async () => {});
    const invHlSpy = vi.fn(async () => {});
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "creator@paayh.com"),
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({ purgeStorageMedia: purgeSpy }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: invCampSpy,
      invalidateAllHighlights: invHlSpy,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          delete: vi.fn(() => ({ eq: deleteEqSpy })),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () =>
            table === "news"
              ? { data: { id: "hl-del-1", user_email: "creator@paayh.com", image_url: "https://cdn.test/hl.jpg" } }
              : { data: null }
          ),
        })),
      },
    }));

    const { POST } = await import("../../app/api/highlights/delete/route");
    const res = await POST(
      makeJsonReq("https://paayh.com/api/highlights/delete?id=hl-del-1", "POST", { id: "hl-del-1" })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(purgeSpy).toHaveBeenCalledWith("https://cdn.test/hl.jpg", "news", "creator@paayh.com");
    expect(deleteEqSpy).toHaveBeenCalledWith("id", "hl-del-1");
    expect(invCampSpy).toHaveBeenCalledWith("creator@paayh.com");
  });
});
