import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const TEST_SECRET = "test-earn-secret-rec16-strong-key-32ch";

function signSha256(payload: string, secret = TEST_SECRET): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function signSha384(payload: string, secret = TEST_SECRET): string {
  return crypto.createHmac("sha384", secret).update(payload).digest("hex");
}

const VALID_CLICK_TELEMETRY = [
  { x: 100, y: 200, t: 0, mode: "tap" },
  { x: 101, y: 201, t: 38, mode: "tap" },
  { x: 100, y: 200, t: 84, mode: "tap" },
];

function loadRealSharedBufferShards(): Record<string, unknown> {
  const absPath = path.join(process.cwd(), "supabase/functions/_shared/bufferShards.ts");
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", transpiled);
  fn(
    (s: string) => {
      throw new Error(`Unexpected import in bufferShards.ts: ${s}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

function loadEdgeModule(
  relPath: string,
  moduleExports: Record<string, Record<string, unknown>> = {},
) {
  const absPath = path.join(process.cwd(), relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const customRequire = (specifier: string) => {
    if (specifier in moduleExports) return moduleExports[specifier];
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadRealSharedBufferShards();
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts", {});
    }
    if (specifier === "../_shared/geoDistribution.ts") {
      return loadEdgeModule("supabase/functions/_shared/geoDistribution.ts", {
        "./bufferShards.ts": loadRealSharedBufferShards(),
        "./rateLimit.ts": moduleExports["../_shared/rateLimit.ts"] || { upstashPipeline: async () => [] },
      });
    }
    if (specifier === "../_shared/replayGuardDb.ts") {
      return {
        dbCheckReplayGuardKeys: async () => ({ ok: false }),
        dbAcquireReplayGuard: async () => ({ ok: false, unavailable: true }),
        dbReleaseReplayGuard: async () => true,
        dbSetReplayGuardKey: async () => false,
        dbAcquireNamedLock: async () => ({ ok: false, unavailable: true }),
        dbReleaseNamedLock: async () => false,
      };
    }
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const origDeno = (globalThis as Record<string, unknown>).Deno;
  const denoStub = {
    env: {
      get: (key: string) => {
        if (key === "SUPABASE_URL") return "https://example.supabase.co";
        if (key === "SUPABASE_SERVICE_ROLE_KEY") return "test-service-key";
        if (key === "UPSTASH_REDIS_REST_URL") return "https://fake-upstash.example.com";
        if (key === "UPSTASH_REDIS_REST_TOKEN") return "fake-upstash-token";
        if (key === "EARN_TOKEN_SECRET") return TEST_SECRET;
        if (key === "DENO_ENV") return "test";
        return undefined;
      },
    },
  };
  (globalThis as Record<string, unknown>).Deno = denoStub;

  try {
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "require", "module", "Deno", transpiled);
    fn(mod.exports, customRequire, mod, denoStub);
    return mod.exports;
  } finally {
    if (origDeno === undefined) {
      delete (globalThis as Record<string, unknown>).Deno;
    } else {
      (globalThis as Record<string, unknown>).Deno = origDeno;
    }
  }
}

const makeJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeError = (msg: string, status = 400, extra: Record<string, unknown> = {}) =>
  makeJson({ success: false, error: msg, ...extra }, status);

describe("Recommendation #16: /api/campaigns/click mutual, cap, bookmark, share & poll token/buffer fixes (Web & Edge)", () => {
  const prevSecret = process.env.EARN_TOKEN_SECRET;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.EARN_TOKEN_SECRET = TEST_SECRET;
  });

  afterEach(() => {
    if (prevSecret === undefined) delete process.env.EARN_TOKEN_SECRET;
    else process.env.EARN_TOKEN_SECRET = prevSecret;
    vi.useRealTimers();
  });

  describe("1. Web /api/campaigns/click — mutual, broadening cap, budget reservation, share & allow_bookmark", () => {
    function setupWebClickMocks(options: {
      ad: Record<string, unknown>;
      email?: string;
      redisReady?: boolean;
      cachedViews?: number;
      budgetRes?: { reserved: boolean; exhausted: boolean; fallbackToDbCounter: boolean };
      seenReturns?: number | "throw";
      burnOk?: boolean;
      existingProgressBurned?: number;
      dbViewCount?: number;
    }) {
      const email = options.email || "viewer@paayh.com";
      const adId = String(options.ad.id);
      const recordCoalescedAdClick = vi.fn(async () => {});
      const recordCoalescedAdSeen = vi.fn(async () => {
        if (options.seenReturns === "throw") throw new Error("seen write failed");
        return options.seenReturns ?? 7;
      });
      const reserveAdBudgetSlot = vi.fn(
        async () => options.budgetRes ?? { reserved: true, exhausted: false, fallbackToDbCounter: false },
      );
      const releaseAdBudgetSlot = vi.fn(async () => {});
      const recordUserClickProgress = vi.fn(async () => ({
        clicksCount: 15,
        isMonetized: false,
        atwTier: "ATW1",
        attentionWorthScore: 0.1,
        isExempt: false,
        monetizationUnlocked: false,
        atwUpgraded: false,
        milestoneNotified: false,
      }));
      const recordFraudIntercepted = vi.fn(async () => {});
      const bufferAdCtaClick = vi.fn(async () => {});
      const redisDel = vi.fn(async () => 1);
      const redisSet = vi.fn(async (k: string) => {
        if (k.startsWith("used:feed_progress:")) return options.burnOk === false ? null : "OK";
        return "OK";
      });
      const redisExists = vi.fn(async () => options.existingProgressBurned ?? 0);
      const redisHget = vi.fn(async () =>
        options.cachedViews !== undefined ? String(options.cachedViews) : null,
      );

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => (k === `ad:detail:${adId}` ? JSON.stringify(options.ad) : null)),
          set: redisSet,
          del: redisDel,
          exists: redisExists,
          hget: redisHget,
          eval: vi.fn(async () => [1, 1, 28800]),
        },
        isRedisReady: () => options.redisReady ?? true,
      }));
      vi.doMock("@/lib/feed/feedCaches", () => ({
        l1AdDetailsCache: new Map([[adId, { ad: options.ad, expiresAt: Date.now() + 60_000 }]]),
        AD_SELECT_FIELDS: "id",
        AD_SELECT_FIELDS_FALLBACK: "id",
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick,
        recordCoalescedAdSeen,
        reserveAdBudgetSlot,
        releaseAdBudgetSlot,
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress,
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted,
      }));
      vi.doMock("@/lib/security/kinematicsEvaluator", () => ({
        evaluateKinematics: () => ({ isHuman: true, score: 1 }),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        bufferAdCtaClick,
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchImpressionWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            delete: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => {
              if (table === "ad_impressions") {
                return { data: { view_count: options.dbViewCount ?? 0 }, error: null };
              }
              return { data: null, error: null };
            }),
          })),
          rpc: vi.fn(async () => ({ data: { allowed: true, count: 1, limit: 2, reset_in_seconds: 28800 }, error: null })),
        },
      }));

      return {
        recordCoalescedAdClick,
        recordCoalescedAdSeen,
        reserveAdBudgetSlot,
        releaseAdBudgetSlot,
        recordUserClickProgress,
        recordFraudIntercepted,
        bufferAdCtaClick,
        redisDel,
        redisSet,
      };
    }

    it("mutual CTA click never decrements ad:budget_rem, passes mutual metadata & effective cap=1, and preserves paid impressionCount", async () => {
      const adId = "11111111-1111-4111-8111-111111111111";
      const email = "mutual@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);

      const mocks = setupWebClickMocks({
        email,
        ad: {
          id: adId,
          ad_type: "business",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          is_admin_post: false,
          cost_per_impression: 25,
          impressions: 1000,
          impression_count: 42,
          mutual_targets: ["mutual@paayh.com", "friend@paayh.com"],
          mutual_impression_count: 3,
          user_frequency_cap: 5,
          campaign_days: 5,
        },
        seenReturns: 4, // optimistic mutual_impression_count
      });

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "website", token, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(res.status).toBe(200);
      const json = await res.json();

      expect(mocks.reserveAdBudgetSlot).not.toHaveBeenCalled();
      expect(mocks.recordCoalescedAdSeen).toHaveBeenCalledTimes(1);
      expect(mocks.recordCoalescedAdSeen).toHaveBeenCalledWith(
        adId,
        email,
        expect.objectContaining({
          userCap: 1,
          isPlatformPost: false,
          isMutualView: true,
          adOwnerEmail: "owner@paayh.com",
          dbImpressionsTarget: 1000,
          dbImpressionCount: 42,
          dbMutualImpressionCount: 3,
          dbMutualTargetCount: 2,
          markSeenAds: true,
        }),
      );
      expect(json.isMutualView).toBe(true);
      expect(json.impressionCount).toBe(42);
      expect(json.seen).toBe(42);
      expect(json.mutualImpressionCount).toBe(4);
    });

    it("computes broadened effectiveUserCap, skips seen/budget when user is capped, and releases budget slot if recordCoalescedAdSeen throws", async () => {
      const adId = "22222222-2222-4222-8222-222222222222";
      const email = "viewer@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);
      const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();

      // Stage 2 rollover: 1-day campaign elapsed 2 days with 10/100 impressions (<50%) -> capExpansion=+2 -> effectiveUserCap=3
      const mocksRollover = setupWebClickMocks({
        email,
        cachedViews: 2,
        ad: {
          id: adId,
          ad_type: "business",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          is_admin_post: false,
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 10,
          user_frequency_cap: 1,
          campaign_days: 1,
          created_at: twoDaysAgo,
          approved_at: twoDaysAgo,
        },
        seenReturns: "throw",
      });

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "website", token, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(res.status).toBe(200);
      expect(mocksRollover.reserveAdBudgetSlot).toHaveBeenCalledWith(adId);
      expect(mocksRollover.recordCoalescedAdSeen).toHaveBeenCalledWith(
        adId,
        email,
        expect.objectContaining({
          userCap: 3,
          isMutualView: false,
          markSeenAds: true, // 2 + 1 >= maxPossibleCap (3)
        }),
      );
      // Rollback on throw
      expect(mocksRollover.releaseAdBudgetSlot).toHaveBeenCalledWith(adId);
      expect(mocksRollover.redisDel).toHaveBeenCalled();

      // Now verify user already at cap skips budget reservation & seen credit
      vi.resetModules();
      const adId2 = "22222222-2222-4222-8222-222222222223";
      const token2 = signSha256(`${adId2}:${email}:${servedAt}`);
      const mocksCapped = setupWebClickMocks({
        email,
        cachedViews: 3,
        ad: {
          id: adId2,
          ad_type: "business",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          is_admin_post: false,
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 10,
          user_frequency_cap: 1,
          campaign_days: 1,
          created_at: twoDaysAgo,
          approved_at: twoDaysAgo,
        },
      });
      const { POST: POST2 } = await import("@/app/api/campaigns/click/route");
      const res2 = await POST2(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: adId2, clickType: "website", token: token2, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(res2.status).toBe(200);
      expect(mocksCapped.reserveAdBudgetSlot).not.toHaveBeenCalled();
      expect(mocksCapped.recordCoalescedAdSeen).not.toHaveBeenCalled();
      expect(mocksCapped.recordUserClickProgress).not.toHaveBeenCalled();
    });

    it("prevents rawClickType='share' from forging website clicks on restricted categories while keeping share UX working, and still blocks website", async () => {
      const adId = "33333333-3333-4333-8333-333333333333";
      const email = "viewer@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);

      const mocks = setupWebClickMocks({
        email,
        ad: {
          id: adId,
          ad_type: "individual",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          cost_per_impression: 25,
          impressions: 1000,
          impression_count: 5,
          user_frequency_cap: 1,
        },
      });

      const { POST } = await import("@/app/api/campaigns/click/route");

      // Legitimate share succeeds as distinct "share" type without incrementing clicks_website/clicks_product_cta
      const shareRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "share", token, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(shareRes.status).toBe(200);
      const shareJson = await shareRes.json();
      expect(shareJson.success).toBe(true);
      expect(shareJson.clickType).toBe("share");
      // Rec #6: share clicks persist via dedicated `share` bucket (never forging `website`).
      expect(mocks.recordCoalescedAdClick).toHaveBeenCalledWith(adId, "share", "owner@paayh.com", {
        country: "XX",
        region: null,
      });
      expect(mocks.recordCoalescedAdClick).not.toHaveBeenCalledWith(adId, "website", expect.anything());
      expect(mocks.bufferAdCtaClick).toHaveBeenCalledWith(adId, email, "share");

      // Forged website click on individual ad is STILL blocked with 403 FRAUD_INTERCEPTED
      const webRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "website", token, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(webRes.status).toBe(403);
      const webJson = await webRes.json();
      expect(webJson.code).toBe("FRAUD_INTERCEPTED");
      expect(mocks.recordFraudIntercepted).toHaveBeenCalledWith(adId);
    });

    it("enforces allow_bookmark === false on clickType='bookmark' and bookmark-scoped requests, and rejects clickType='bookmark' when allowed", async () => {
      const adId = "44444444-4444-4444-8444-444444444444";
      const email = "viewer@paayh.com";
      const servedAt = Date.now();
      const feedToken = signSha256(`${adId}:${email}:${servedAt}`);
      const bmToken = `bm:${signSha256(`bm:${adId}:${email}:${servedAt}`)}`;

      const mocks = setupWebClickMocks({
        email,
        ad: {
          id: adId,
          ad_type: "business",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          allow_bookmark: false,
          cost_per_impression: 25,
          impressions: 1000,
          impression_count: 5,
          user_frequency_cap: 1,
        },
      });
      const { POST } = await import("@/app/api/campaigns/click/route");

      const r1 = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "bookmark", token: feedToken, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(r1.status).toBe(403);
      expect((await r1.json()).code).toBe("BOOKMARK_DISABLED");

      const r2 = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "website", token: bmToken, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(r2.status).toBe(403);
      expect((await r2.json()).code).toBe("BOOKMARK_DISABLED");
      expect(mocks.recordCoalescedAdClick).not.toHaveBeenCalled();

      // When allow_bookmark is true, raw clickType='bookmark' still cannot fall through to product_cta
      vi.resetModules();
      const adId2 = "44444444-4444-4444-8444-444444444445";
      const token2 = signSha256(`${adId2}:${email}:${servedAt}`);
      const mocks2 = setupWebClickMocks({
        email,
        ad: {
          id: adId2,
          ad_type: "business",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          allow_bookmark: true,
          cost_per_impression: 25,
          impressions: 1000,
          impression_count: 5,
          user_frequency_cap: 1,
        },
      });
      const { POST: POST2 } = await import("@/app/api/campaigns/click/route");
      const r3 = await POST2(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: adId2, clickType: "bookmark", token: token2, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(r3.status).toBe(400);
      expect((await r3.json()).code).toBe("INVALID_CLICK_TYPE");
      expect(mocks2.recordCoalescedAdClick).not.toHaveBeenCalled();
    });
  });

  describe("2. Edge handleRecordClick — mutual, cap, budget reservation, share & allow_bookmark parity", () => {
    function loadEdgeSeenClick(stubs: {
      upstashPipeline?: ReturnType<typeof vi.fn>;
      reserveCampaignBudgetSlotEdge?: ReturnType<typeof vi.fn>;
      releaseCampaignBudgetSlotEdge?: ReturnType<typeof vi.fn>;
      evictExhaustedAdCachesEdge?: ReturnType<typeof vi.fn>;
      tryBurnSeenFeedProgressWithStatus?: ReturnType<typeof vi.fn>;
      applySeenFallbackWrites?: ReturnType<typeof vi.fn>;
      finalizeSeenUserProgress?: ReturnType<typeof vi.fn>;
      tokenScope?: "feed" | "bookmark" | "shared";
      computeCampaignBroadeningPlanEdge?: ReturnType<typeof vi.fn>;
      circuitOpen?: boolean;
    }) {
      return loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        "../_shared/adPricing.ts": {
          isCtaButtonAllowedForCategoryEdge: (adType: string, btn: string) => {
            if (adType === "individual") return ["phone", "whatsapp", "poll"].includes(btn);
            if (adType === "creators_and_artist") return ["phone", "whatsapp", "email", "poll"].includes(btn);
            return true;
          },
        },
        "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 29, retryAfter: 0 })),
          isUpstashQuotaCircuitOpen: () => Boolean(stubs.circuitOpen),
          upstashPipeline: stubs.upstashPipeline ?? vi.fn(async (cmds: Array<Array<string | number>>) =>
            cmds.map((c) => (c[0] === "HGET" ? { result: null } : c[0] === "SET" ? { result: "OK" } : { result: 1 })),
          ),
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge:
            stubs.computeCampaignBroadeningPlanEdge ??
            vi.fn(() => ({ effectiveUserCap: 1, maxPossibleUserCap: 1 })),
        },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: vi.fn(async () => ({ allowed: true })),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: stubs.applySeenFallbackWrites ?? vi.fn(async () => 42),
          evictExhaustedAdCachesEdge: stubs.evictExhaustedAdCachesEdge ?? vi.fn(async () => {}),
          finalizeSeenUserProgress: stubs.finalizeSeenUserProgress ?? vi.fn(async () => makeJson({ success: true })),
          handleRecordHighlightImpression: vi.fn(),
          releaseCampaignBudgetSlotEdge: stubs.releaseCampaignBudgetSlotEdge ?? vi.fn(async () => {}),
          reserveCampaignBudgetSlotEdge:
            stubs.reserveCampaignBudgetSlotEdge ??
            vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false })),
          tryBurnSeenFeedProgressWithStatus: stubs.tryBurnSeenFeedProgressWithStatus ?? vi.fn(async () => "ok"),
          verifySignedFeedTokenEdge: vi.fn(async () => ({
            ok: true,
            token: "tok-edge",
            nowMs: Date.now(),
            tokenScope: stubs.tokenScope ?? "feed",
          })),
        },
      }) as {
        handleRecordClick: (sb: unknown, email: string, body: Record<string, unknown>) => Promise<Response>;
      };
    }

    it("mutual click skips reserveCampaignBudgetSlotEdge, skips legacy record_ad_seen on pre-migration DB, and passes isMutualView=true + cap=1", async () => {
      const reserve = vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }));
      const applyFallback = vi.fn(async () => 42);
      const finalize = vi.fn(async () => makeJson({ success: true, isMutualView: true }));
      const { handleRecordClick } = loadEdgeSeenClick({
        reserveCampaignBudgetSlotEdge: reserve,
        applySeenFallbackWrites: applyFallback,
        finalizeSeenUserProgress: finalize,
        circuitOpen: true,
      });

      let firstSelect = true;
      const rpc = vi.fn(async (..._args: unknown[]) => ({ data: { success: true }, error: null }));
      const makeChain = (table: string) => {
        const chain: Record<string, unknown> = {
          eq: () => chain,
          maybeSingle: async () => {
            if (table === "addsactive") {
              if (firstSelect) {
                firstSelect = false;
                return { data: null, error: { code: "42703", message: 'column "mutual_impression_count" does not exist' } };
              }
              return {
                data: {
                  id: "ad-m1",
                  ad_type: "business",
                  user_email: "owner@paayh.com",
                  is_paused: false,
                  completed_at: null,
                  is_admin_post: false,
                  cost_per_impression: 25,
                  impressions: 500,
                  impression_count: 42,
                  mutual_targets: ["m@paayh.com"],
                  user_frequency_cap: 5,
                },
                error: null,
              };
            }
            if (table === "users") {
              return { data: { id: "u1", monetization_clicks: 5 }, error: null };
            }
            return { data: null, error: null };
          },
        };
        return chain;
      };
      const sb = {
        rpc,
        from: (table: string) => ({
          select: () => makeChain(table),
        }),
      };

      const res = await handleRecordClick(sb, "m@paayh.com", { adId: "ad-m1", clickType: "website", telemetry: VALID_CLICK_TELEMETRY });
      expect(res.status).toBe(200);
      expect(reserve).not.toHaveBeenCalled();
      expect(rpc.mock.calls.some((c) => c[0] === "record_ad_seen")).toBe(false);
      expect(applyFallback).toHaveBeenCalledWith(
        expect.objectContaining({
          adId: "ad-m1",
          cleanEmail: "m@paayh.com",
          capBefore: 1,
          isMutualView: true,
          hasMutualImpressionColumn: false,
        }),
      );
      expect(finalize).toHaveBeenCalledWith(
        expect.objectContaining({
          isMutualView: true,
          maxPossibleCap: 1,
          budgetAlreadyReserved: false,
        }),
      );
    });

    it("releases ad:budget_rem when tryBurnSeenFeedProgressWithStatus returns duplicate, and skips burn when exhausted", async () => {
      const reserve = vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }));
      const release = vi.fn(async () => {});
      const burn = vi.fn(async () => "duplicate");
      const finalize = vi.fn(async () => makeJson({ success: true }));

      const { handleRecordClick } = loadEdgeSeenClick({
        reserveCampaignBudgetSlotEdge: reserve,
        releaseCampaignBudgetSlotEdge: release,
        tryBurnSeenFeedProgressWithStatus: burn,
        finalizeSeenUserProgress: finalize,
      });
      const makeSbBudget = () => {
        const chain: Record<string, unknown> = {
          eq: () => chain,
          maybeSingle: async () => ({
            data: {
              id: "ad-b1",
              ad_type: "business",
              user_email: "owner@paayh.com",
              is_paused: false,
              completed_at: null,
              cost_per_impression: 25,
              impressions: 100,
              impression_count: 10,
              user_frequency_cap: 2,
            },
            error: null,
          }),
        };
        return {
          rpc: vi.fn(async () => ({ data: null, error: null })),
          from: () => ({ select: () => chain }),
        };
      };
      const sb = makeSbBudget();

      const res = await handleRecordClick(sb, "u@paayh.com", { adId: "ad-b1", clickType: "website", telemetry: VALID_CLICK_TELEMETRY });
      expect(res.status).toBe(200);
      expect(reserve).toHaveBeenCalledWith(expect.anything(), "ad-b1");
      expect(release).toHaveBeenCalledWith("ad-b1");
      expect(finalize).not.toHaveBeenCalled();

      // Exhausted ad skips burn and evicts caches
      const evict = vi.fn(async () => {});
      const burn2 = vi.fn(async () => "ok");
      const { handleRecordClick: handleExhausted } = loadEdgeSeenClick({
        reserveCampaignBudgetSlotEdge: vi.fn(async () => ({
          reserved: false,
          exhausted: true,
          fallbackToDbCounter: false,
        })),
        evictExhaustedAdCachesEdge: evict,
        tryBurnSeenFeedProgressWithStatus: burn2,
      });
      await handleExhausted(sb, "u@paayh.com", { adId: "ad-b1", clickType: "website", telemetry: VALID_CLICK_TELEMETRY });
      expect(evict).toHaveBeenCalledWith("ad-b1", expect.anything());
      expect(burn2).not.toHaveBeenCalled();
    });

    it("blocks allow_bookmark=false and prevents share from writing buffer:clicks_website or bypassing website restriction", async () => {
      const pipeCalls: Array<Array<Array<string | number>>> = [];
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        pipeCalls.push(cmds);
        return cmds.map((c) => (c[0] === "HGET" ? { result: null } : c[0] === "SET" ? { result: "OK" } : { result: 1 }));
      });
      const { handleRecordClick } = loadEdgeSeenClick({ upstashPipeline: pipe });
      const rpc = vi.fn(async () => ({ data: { success: true }, error: null }));

      const makeSb = (ad: Record<string, unknown>) => ({
        rpc,
        from: (t: string) => {
          const chain: Record<string, unknown> = {
            eq: () => chain,
            maybeSingle: async () => ({ data: t === "addsactive" ? ad : null, error: null }),
          };
          return { select: () => chain };
        },
      });

      const indAd = {
        id: "ad-ind-1",
        ad_type: "individual",
        user_email: "owner@paayh.com",
        is_paused: false,
        completed_at: null,
        allow_bookmark: false,
        cost_per_impression: 25,
        impressions: 100,
        impression_count: 5,
      };

      const shareRes = await handleRecordClick(makeSb(indAd), "u@paayh.com", {
        adId: "ad-ind-1",
        clickType: "share",
        telemetry: VALID_CLICK_TELEMETRY,
      });
      expect(shareRes.status).toBe(200);
      expect((await shareRes.json()).clickType).toBe("share");
      const allCmds = pipeCalls.flat();
      // Rec #6: share clicks write dedicated buffer:{clicks_share} and never clicks_website.
      expect(allCmds.some((c) => String(c[1]).startsWith("buffer:{clicks_website"))).toBe(false);
      expect(allCmds.some((c) => String(c[1]).startsWith("buffer:{clicks_share}"))).toBe(true);
      expect(allCmds.some((c) => c[1] === "buffer:{admin_ad_cta_clicks}" && String(c[2]).endsWith("|share"))).toBe(true);

      const webRes = await handleRecordClick(makeSb(indAd), "u@paayh.com", {
        adId: "ad-ind-1",
        clickType: "website",
        telemetry: VALID_CLICK_TELEMETRY,
      });
      expect(webRes.status).toBe(403);
      expect((await webRes.json()).code).toBe("FRAUD_INTERCEPTED");

      const bmRes = await handleRecordClick(makeSb(indAd), "u@paayh.com", {
        adId: "ad-ind-1",
        clickType: "bookmark",
        telemetry: VALID_CLICK_TELEMETRY,
      });
      expect(bmRes.status).toBe(403);
      expect((await bmRes.json()).code).toBe("BOOKMARK_DISABLED");

      const bmSourceRes = await handleRecordClick(makeSb(indAd), "u@paayh.com", {
        adId: "ad-ind-1",
        clickType: "phone",
        source: "bookmark",
        telemetry: VALID_CLICK_TELEMETRY,
      });
      expect(bmSourceRes.status).toBe(403);
      expect((await bmSourceRes.json()).code).toBe("BOOKMARK_DISABLED");
    });
  });

  describe("3. Mandatory signed feed token on Web /api/campaigns/poll/vote AND Edge handleVotePoll", () => {
    it("Web POST /api/campaigns/poll/vote rejects missing, invalid, and expired tokens with 403 and accepts bm: token without monetization credit", async () => {
      const adId = "55555555-5555-4555-8555-555555555555";
      const email = "voter@paayh.com";
      const fraudSpy = vi.fn(async () => {});
      const recordSeen = vi.fn(async () => 1);
      const recordProgress = vi.fn(async () => ({
        clicksCount: 1,
        isMonetized: false,
        atwTier: "ATW1",
        attentionWorthScore: 0.1,
        isExempt: false,
        monetizationUnlocked: false,
        atwUpgraded: false,
        milestoneNotified: false,
      }));

      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => email) }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: fraudSpy }));
      vi.doMock("@/lib/security/kinematicsEvaluator", () => ({ evaluateKinematics: () => ({ isHuman: true }) }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdSeen: recordSeen,
        bufferAdPollVote: vi.fn(async () => true),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({ recordUserClickProgress: recordProgress }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/feed/feedCaches", () => ({
        l1AdDetailsCache: new Map(),
        l1SharedCampaignsPool: new Map(),
        AD_SELECT_FIELDS: "id",
        AD_SELECT_FIELDS_FALLBACK: "id",
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string) =>
            fn === "vote_ad_poll_atomic"
              ? {
                  data: {
                    success: true,
                    already_voted: false,
                    option_index: 0,
                    counts: [1, 0],
                    total_votes: 1,
                    percentages: [100, 0],
                  },
                  error: null,
                }
              : { data: null, error: null },
          ),
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: adId,
                user_email: "owner@paayh.com",
                is_paused: false,
                completed_at: null,
                impressions: 500,
                impression_count: 10,
                poll_options: ["Yes", "No"],
                poll_vote_counts: [0, 0],
                poll_total_votes: 0,
                clicks_poll: 0,
              },
              error: null,
            })),
          })),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/poll/vote/route");
      const req = (body: Record<string, unknown>) =>
        new NextRequest("http://localhost:3000/api/campaigns/poll/vote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });

      const missing = await POST(req({ adId, optionIndex: 0, telemetry: VALID_CLICK_TELEMETRY }));
      expect(missing.status).toBe(403);
      expect((await missing.json()).code).toBe("FRAUD_INTERCEPTED");
      expect(fraudSpy).toHaveBeenCalledTimes(1);

      const badSig = await POST(req({ adId, optionIndex: 0, token: "f".repeat(64), servedAt: Date.now(), telemetry: VALID_CLICK_TELEMETRY }));
      expect(badSig.status).toBe(403);
      expect((await badSig.json()).code).toBe("FRAUD_INTERCEPTED");
      expect(fraudSpy).toHaveBeenCalledTimes(2);

      const oldServedAt = Date.now() - 1_900_000;
      const expired = await POST(
        req({ adId, optionIndex: 0, token: signSha256(`${adId}:${email}:${oldServedAt}`), servedAt: oldServedAt, telemetry: VALID_CLICK_TELEMETRY }),
      );
      expect(expired.status).toBe(403);

      const bmServedAt = Date.now();
      const bmToken = `bm:${signSha256(`bm:${adId}:${email}:${bmServedAt}`)}`;
      const bmOk = await POST(req({ adId, optionIndex: 0, token: bmToken, servedAt: bmServedAt, telemetry: VALID_CLICK_TELEMETRY }));
      expect(bmOk.status).toBe(200);
      expect(recordSeen).not.toHaveBeenCalled();
      expect(recordProgress).not.toHaveBeenCalled();
    });

    it("Edge handleVotePoll rejects missing, invalid, and expired tokens with 403 FRAUD_INTERCEPTED", async () => {
      const { handleVotePoll } = loadEdgeModule("supabase/functions/campaigns-action/engagementPollVote.ts", {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000, isUnlimited: false }) },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: async () => ({}) },
        "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }), upstashPipeline: async () => null },
        "./engagementHelpers.ts": {
          getFeedSigningCandidateSecrets: () => [TEST_SECRET],
          tryBurnSeenFeedProgressWithStatus: async () => "ok",
        },
      }) as {
        handleVotePoll: (sb: unknown, email: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const rpc = vi.fn(async () => ({ data: null, error: null }));
      const sb = { rpc, from: vi.fn() };

      const missing = await handleVotePoll(sb, "u@paayh.com", { adId: "ad-p9", optionIndex: 0, telemetry: VALID_CLICK_TELEMETRY });
      expect(missing.status).toBe(403);
      expect((await missing.json()).code).toBe("FRAUD_INTERCEPTED");
      expect(rpc).toHaveBeenCalledWith("increment_ad_fraud_intercepted_atomic", { p_ad_id: "ad-p9", p_delta: 1 });

      const bad = await handleVotePoll(sb, "u@paayh.com", {
        adId: "ad-p9",
        optionIndex: 0,
        token: "a".repeat(96),
        servedAt: Date.now(),
        telemetry: VALID_CLICK_TELEMETRY,
      });
      expect(bad.status).toBe(403);
      expect((await bad.json()).code).toBe("FRAUD_INTERCEPTED");

      const oldTs = Date.now() - 1_900_000;
      const expired = await handleVotePoll(sb, "u@paayh.com", {
        adId: "ad-p9",
        optionIndex: 0,
        token: signSha384(`ad-p9:u@paayh.com:${oldTs}`),
        servedAt: oldTs,
        telemetry: VALID_CLICK_TELEMETRY,
      });
      expect(expired.status).toBe(403);
      expect(sb.from).not.toHaveBeenCalled();
    });
  });

  describe("4. Zero lost poll vote counts when Redis bufferAdPollVote fails after vote_ad_poll_atomic commits", () => {
    it("Web executePollVotePersistence falls back to increment_ad_poll_votes_batch (and direct table update if RPC fails) when bufferAdPollVote returns false or throws", async () => {
      const adId = "66666666-6666-4666-8666-666666666666";
      const updatedTables: Array<{ table: string; payload: Record<string, unknown> }> = [];
      const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
      let batchShouldFail = false;

      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        bufferAdPollVote: vi.fn(async () => false),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
            rpcCalls.push({ fn, args });
            if (fn === "vote_ad_poll_atomic") {
              return {
                data: {
                  success: true,
                  already_voted: false,
                  option_index: 1,
                  counts: [2, 3],
                  total_votes: 5,
                  percentages: [40, 60],
                },
                error: null,
              };
            }
            if (fn === "increment_ad_poll_votes_batch") {
              return batchShouldFail
                ? { data: null, error: { message: "function missing" } }
                : { data: { success: true, updated_count: 1 }, error: null };
            }
            return { data: null, error: null };
          }),
          from: vi.fn((table: string) => ({
            update: vi.fn((payload: Record<string, unknown>) => {
              updatedTables.push({ table, payload });
              return { eq: vi.fn(async () => ({ error: null })) };
            }),
          })),
        },
      }));

      const { executePollVotePersistence } = await import("@/app/api/campaigns/poll/vote/pollVoteHelpers");
      const res1 = await executePollVotePersistence({
        adId,
        emailLower: "u@paayh.com",
        optionIndex: 1,
        pollOptionsLength: 2,
        initialCounts: [2, 2],
        initialTotalVotes: 4,
        initialClicksPoll: 4,
        isRecentlyCompleted: false,
      });

      expect(res1.totalVotes).toBe(5);
      expect(res1.nextClicksPoll).toBe(5);
      expect(rpcCalls.some((c) => c.fn === "vote_ad_poll_atomic" && c.args.p_skip_ad_counter === true)).toBe(true);
      expect(rpcCalls.some((c) => c.fn === "increment_ad_poll_votes_batch")).toBe(true);
      expect(updatedTables).toHaveLength(0);

      // Now simulate batch RPC failure -> direct table update on addsactive & adds
      batchShouldFail = true;
      await executePollVotePersistence({
        adId,
        emailLower: "u2@paayh.com",
        optionIndex: 1,
        pollOptionsLength: 2,
        initialCounts: [2, 2],
        initialTotalVotes: 4,
        initialClicksPoll: 4,
        isRecentlyCompleted: false,
      });
      expect(updatedTables.map((u) => u.table).sort()).toEqual(["adds", "addsactive"]);
      expect(updatedTables[0].payload).toEqual({
        poll_vote_counts: [2, 3],
        poll_total_votes: 5,
        clicks_poll: 5,
      });
    });

    it("Web JS fallback path uses increment_ad_poll_votes_batch when vote_ad_poll_atomic is missing and bufferAdPollVote fails", async () => {
      const adId = "77777777-7777-4777-8777-777777777777";
      const rpcCalls: string[] = [];

      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        bufferAdPollVote: vi.fn(async () => {
          throw new Error("Redis ECONNRESET");
        }),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string) => {
            rpcCalls.push(fn);
            if (fn === "vote_ad_poll_atomic") return { data: null, error: { code: "42883", message: "missing" } };
            if (fn === "increment_ad_poll_votes_batch") return { data: { success: true }, error: null };
            return { data: null, error: null };
          }),
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            insert: vi.fn(async () => ({ error: null })),
          })),
        },
      }));

      const { executePollVotePersistence } = await import("@/app/api/campaigns/poll/vote/pollVoteHelpers");
      const out = await executePollVotePersistence({
        adId,
        emailLower: "u@paayh.com",
        optionIndex: 0,
        pollOptionsLength: 2,
        initialCounts: [1, 1],
        initialTotalVotes: 2,
        initialClicksPoll: 2,
        isRecentlyCompleted: false,
      });
      expect(out.counts).toEqual([2, 1]);
      expect(out.totalVotes).toBe(3);
      expect(rpcCalls).toContain("increment_ad_poll_votes_batch");
    });

    it("Edge handleVotePoll falls back to increment_ad_poll_votes_batch (and direct table updates) when HINCRBY buffer:ad_poll_votes returns Redis error array", async () => {
      const updatedTables: string[] = [];
      let batchFails = false;
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((c) =>
          c[0] === "HINCRBY" && c[1] === "buffer:{ad_poll_votes}"
            ? { error: "ERR max requests limit exceeded" }
            : { result: "OK" },
        ),
      );
      const { handleVotePoll } = loadEdgeModule("supabase/functions/campaigns-action/engagementPollVote.ts", {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000, isUnlimited: false }) },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: async () => ({}) },
        "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }), upstashPipeline: pipe },
        "./engagementHelpers.ts": {
          getFeedSigningCandidateSecrets: () => [TEST_SECRET],
          tryBurnSeenFeedProgressWithStatus: async () => "duplicate",
        },
      }) as {
        handleVotePoll: (sb: unknown, email: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const rpc = vi.fn(async (fn: string) => {
        if (fn === "vote_ad_poll_atomic") {
          return {
            data: {
              success: true,
              already_voted: false,
              option_index: 1,
              counts: [1, 2],
              total_votes: 3,
              percentages: [33, 67],
            },
            error: null,
          };
        }
        if (fn === "increment_ad_poll_votes_batch") {
          return batchFails
            ? { data: null, error: { message: "rpc unavailable" } }
            : { data: { success: true }, error: null };
        }
        return { data: { success: true }, error: null };
      });
      const sb = {
        rpc,
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () =>
                table === "addsactive"
                  ? {
                      data: {
                        id: "ad-edge-poll",
                        user_email: "owner@paayh.com",
                        is_paused: false,
                        completed_at: null,
                        poll_options: ["A", "B"],
                        poll_vote_counts: [1, 1],
                        poll_total_votes: 2,
                        clicks_poll: 2,
                      },
                      error: null,
                    }
                  : { data: null, error: null },
            }),
          }),
          update: () => ({
            eq: async () => {
              updatedTables.push(table);
              return { error: null };
            },
          }),
        }),
      };

      const servedAt = String(Date.now() - 1000);
      const token = signSha384(`ad-edge-poll:u@paayh.com:${servedAt}`);
      const res1 = await handleVotePoll(sb, "u@paayh.com", {
        adId: "ad-edge-poll",
        optionIndex: 1,
        token,
        servedAt,
        telemetry: VALID_CLICK_TELEMETRY,
      });
      expect(res1.status).toBe(200);
      expect(rpc).toHaveBeenCalledWith("vote_ad_poll_atomic", expect.objectContaining({ p_skip_ad_counter: true }));
      expect(rpc).toHaveBeenCalledWith("increment_ad_poll_votes_batch", {
        p_ad_ids: ["ad-edge-poll"],
        p_option_indices: [1],
        p_deltas: [1],
      });
      expect(updatedTables).toHaveLength(0);

      batchFails = true;
      const res2 = await handleVotePoll(sb, "u@paayh.com", {
        adId: "ad-edge-poll",
        optionIndex: 1,
        token,
        servedAt,
        telemetry: VALID_CLICK_TELEMETRY,
      });
      expect(res2.status).toBe(200);
      expect(updatedTables.sort()).toEqual(["adds", "addsactive"]);
    });
  });

  describe("5. Adversarial review regressions (Rec #16 hardening)", () => {
    it("Web /api/campaigns/click falls back to Postgres ad_impressions when Redis user:freq_lifetime is cold and unseeded, preventing transient paid budget burn", async () => {
      const adId = "88888888-8888-4888-8888-888888888888";
      const email = "coldcap@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);
      const reserveAdBudgetSlot = vi.fn(async () => ({
        reserved: true,
        exhausted: false,
        fallbackToDbCounter: false,
      }));
      const recordCoalescedAdSeen = vi.fn(async () => 11);
      const recordUserClickProgress = vi.fn(async () => ({
        clicksCount: 1,
        isMonetized: false,
        atwTier: "ATW1",
        attentionWorthScore: 0.1,
        isExempt: false,
        monetizationUnlocked: false,
        atwUpgraded: false,
        milestoneNotified: false,
      }));

      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => email) }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) =>
            k === `ad:detail:${adId}`
              ? JSON.stringify({
                  id: adId,
                  ad_type: "business",
                  user_email: "owner@paayh.com",
                  is_paused: false,
                  completed_at: null,
                  cost_per_impression: 25,
                  impressions: 500,
                  impression_count: 10,
                  user_frequency_cap: 1,
                  campaign_days: 5,
                })
              : null,
          ),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
          exists: vi.fn(async () => 0),
          hget: vi.fn(async () => null),
          eval: vi.fn(async () => [1, 1, 28800]),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/feed/feedCaches", () => ({
        l1AdDetailsCache: new Map(),
        AD_SELECT_FIELDS: "id",
        AD_SELECT_FIELDS_FALLBACK: "id",
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: vi.fn(async () => {}),
        recordCoalescedAdSeen,
        reserveAdBudgetSlot,
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({ recordUserClickProgress }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      vi.doMock("@/lib/security/kinematicsEvaluator", () => ({ evaluateKinematics: () => ({ isHuman: true }) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () =>
              table === "ad_impressions" ? { data: { view_count: 1 }, error: null } : { data: null, error: null },
            ),
          })),
          rpc: vi.fn(async () => ({ data: { allowed: true, count: 1, limit: 2, reset_in_seconds: 28800 }, error: null })),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "website", token, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(res.status).toBe(200);
      expect(reserveAdBudgetSlot).not.toHaveBeenCalled();
      expect(recordCoalescedAdSeen).not.toHaveBeenCalled();
      expect(recordUserClickProgress).not.toHaveBeenCalled();
    });

    it("Web /api/campaigns/click checks dbExhausted on fallbackToDbCounter, evicts exhausted caches, and enforces allow_bookmark=false on pre-migration fallback + releases dedup lock", async () => {
      const adId = "99999999-9999-4999-8999-999999999999";
      const email = "fallback@paayh.com";
      const servedAt = Date.now();
      const bmToken = `bm:${signSha256(`bm:${adId}:${email}:${servedAt}`)}`;
      const feedToken = signSha256(`${adId}:${email}:${servedAt}`);
      const evictL1 = vi.fn();
      const redisDel = vi.fn(async () => 1);
      const recordSeen = vi.fn(async () => 101);
      const selectArgs: string[] = [];

      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => email) }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: evictL1,
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/feed/categoryPoolKeys", () => ({
        evictAdFromRedisCategoryPools: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          del: redisDel,
          exists: vi.fn(async () => 0),
          hget: vi.fn(async () => "0"),
          eval: vi.fn(async () => [1, 1, 28800]),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/feed/feedCaches", () => ({
        l1AdDetailsCache: new Map(),
        AD_SELECT_FIELDS: "id, mutual_impression_count",
        AD_SELECT_FIELDS_FALLBACK: "id",
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: vi.fn(async () => {}),
        recordCoalescedAdSeen: recordSeen,
        reserveAdBudgetSlot: vi.fn(async () => ({
          reserved: false,
          exhausted: false,
          fallbackToDbCounter: true,
        })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({
          clicksCount: 1,
          isMonetized: false,
          atwTier: "ATW1",
          attentionWorthScore: 0.1,
          isExempt: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
          milestoneNotified: false,
        })),
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      vi.doMock("@/lib/security/kinematicsEvaluator", () => ({ evaluateKinematics: () => ({ isHuman: true }) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: vi.fn((cols: string) => {
              selectArgs.push(cols);
              return {
                eq: vi.fn().mockReturnThis(),
                maybeSingle: vi.fn(async () => {
                  if (table === "addsactive") {
                    if (cols.includes("mutual_impression_count")) {
                      return { data: null, error: { code: "42703", message: "missing mutual_impression_count" } };
                    }
                    return {
                      data: {
                        id: adId,
                        ad_type: "business",
                        user_email: "owner@paayh.com",
                        is_paused: false,
                        completed_at: null,
                        allow_bookmark: false,
                        cost_per_impression: 25,
                        impressions: 100,
                        impression_count: 100,
                        user_frequency_cap: 1,
                      },
                      error: null,
                    };
                  }
                  return { data: null, error: null };
                }),
              };
            }),
          })),
          rpc: vi.fn(async () => ({ data: { allowed: true, count: 1, limit: 2, reset_in_seconds: 28800 }, error: null })),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/click/route");

      // Repeated bookmark-disabled click returns 403 BOTH times (lock released on 403)
      const r1 = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "website", token: bmToken, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(r1.status).toBe(403);
      expect((await r1.json()).code).toBe("BOOKMARK_DISABLED");
      expect(selectArgs.some((c) => c.includes("allow_bookmark"))).toBe(true);

      const r2 = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "website", token: bmToken, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(r2.status).toBe(403);
      expect((await r2.json()).code).toBe("BOOKMARK_DISABLED");

      // Exhausted fallbackToDbCounter skips seen credit and evicts caches
      const r3 = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "website", token: feedToken, servedAt, telemetry: VALID_CLICK_TELEMETRY }),
        }),
      );
      expect(r3.status).toBe(200);
      expect(recordSeen).not.toHaveBeenCalled();
      expect(evictL1).toHaveBeenCalledWith(adId);
      expect(redisDel).toHaveBeenCalledWith(`ad:detail:${adId}`);
      expect(redisDel).toHaveBeenCalledWith(`ad:public:status:${adId}`);
      expect(redisDel).toHaveBeenCalledWith("campaigns:shared_pool:v1");
    });

    it("Edge handleRecordClick enforces allow_bookmark=false even on pre-migration fallback missing mutual_impression_count", async () => {
      const seenSelects: string[] = [];
      const { handleRecordClick } = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
        "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 29, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => [{ result: 1 }]),
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1 }),
        },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: vi.fn(async () => ({ allowed: true })),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: vi.fn(async () => 5),
          evictExhaustedAdCachesEdge: vi.fn(async () => {}),
          finalizeSeenUserProgress: vi.fn(async () => makeJson({ success: true })),
          handleRecordHighlightImpression: vi.fn(),
          releaseCampaignBudgetSlotEdge: vi.fn(async () => {}),
          reserveCampaignBudgetSlotEdge: vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false })),
          tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "ok"),
          verifySignedFeedTokenEdge: vi.fn(async () => ({
            ok: true,
            token: "bm:tok",
            nowMs: Date.now(),
            tokenScope: "bookmark",
          })),
        },
      }) as {
        handleRecordClick: (sb: unknown, email: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const sb = {
        rpc: vi.fn(async () => ({ data: null, error: null })),
        from: (table: string) => ({
          select: (cols: string) => {
            seenSelects.push(`${table}:${cols}`);
            const chain: Record<string, unknown> = {
              eq: () => chain,
              maybeSingle: async () => {
                if (table === "addsactive" && cols.includes("mutual_impression_count")) {
                  return { data: null, error: { code: "42703", message: "missing mutual_impression_count" } };
                }
                if (table === "addsactive") {
                  return {
                    data: {
                      id: "ad-bm-legacy",
                      ad_type: "business",
                      user_email: "owner@paayh.com",
                      is_paused: false,
                      completed_at: null,
                      allow_bookmark: false,
                      cost_per_impression: 25,
                      impressions: 100,
                      impression_count: 5,
                    },
                    error: null,
                  };
                }
                return { data: null, error: null };
              },
            };
            return chain;
          },
        }),
      };

      const res = await handleRecordClick(sb, "u@paayh.com", { adId: "ad-bm-legacy", clickType: "website", telemetry: VALID_CLICK_TELEMETRY });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("BOOKMARK_DISABLED");
      expect(seenSelects.length).toBeGreaterThanOrEqual(2);
      expect(seenSelects[1]).toContain("allow_bookmark");
    });

    it("Web executePollVotePersistence does not double-increment authoritative SQL counts when initialCounts from L1 cache was stale", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        bufferAdPollVote: vi.fn(async () => true),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string) =>
            fn === "vote_ad_poll_atomic"
              ? {
                  data: {
                    success: true,
                    already_voted: false,
                    option_index: 1,
                    counts: [2, 2],
                    total_votes: 4,
                    percentages: [50, 50],
                  },
                  error: null,
                }
              : { data: null, error: null },
          ),
        },
      }));

      const { executePollVotePersistence } = await import("@/app/api/campaigns/poll/vote/pollVoteHelpers");
      const out = await executePollVotePersistence({
        adId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        emailLower: "u@paayh.com",
        optionIndex: 1,
        pollOptionsLength: 2,
        initialCounts: [2, 2], // stale L1 cache showing 4 while DB had 3 -> SQL incremented to 4
        initialTotalVotes: 4,
        initialClicksPoll: 4,
        isRecentlyCompleted: false,
      });

      expect(out.counts).toEqual([2, 2]);
      expect(out.totalVotes).toBe(4);
    });

    it("Edge handleVotePoll handles mutual poll vote on pre-migration DB without calling legacy record_ad_seen or reserving paid budget", async () => {
      const reserve = vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }));
      const applyFallback = vi.fn(async () => 42);
      const { handleVotePoll } = loadEdgeModule("supabase/functions/campaigns-action/engagementPollVote.ts", {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000, isUnlimited: false }) },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: async () => ({}) },
        "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }), upstashPipeline: async () => [{ result: 1 }] },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: applyFallback,
          evictExhaustedAdCachesEdge: vi.fn(async () => {}),
          getFeedSigningCandidateSecrets: () => [TEST_SECRET],
          releaseCampaignBudgetSlotEdge: vi.fn(async () => {}),
          reserveCampaignBudgetSlotEdge: reserve,
          tryBurnSeenFeedProgressWithStatus: async () => "ok",
        },
      }) as {
        handleVotePoll: (sb: unknown, email: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const rpc = vi.fn(async (fn: string) => {
        if (fn === "vote_ad_poll_atomic") {
          return {
            data: {
              success: true,
              already_voted: false,
              option_index: 0,
              counts: [1, 0],
              total_votes: 1,
              percentages: [100, 0],
            },
            error: null,
          };
        }
        if (fn === "increment_user_click_progress") {
          return { data: [{ new_click_count: 10, is_now_monetized: false }], error: null };
        }
        return { data: { success: true }, error: null };
      });
      const sb = {
        rpc,
        from: (table: string) => ({
          select: (cols: string) => {
            const chain: Record<string, unknown> = {
              eq: () => chain,
              maybeSingle: async () => {
                if (table === "addsactive" && cols.includes("mutual_impression_count")) {
                  return { data: null, error: { code: "42703", message: "missing mutual_impression_count" } };
                }
                if (table === "addsactive") {
                  return {
                    data: {
                      id: "ad-edge-mutual-poll",
                      user_email: "owner@paayh.com",
                      is_paused: false,
                      completed_at: null,
                      cost_per_impression: 25,
                      impressions: 500,
                      impression_count: 42,
                      mutual_targets: ["m@paayh.com"],
                      poll_options: ["Yes", "No"],
                      poll_vote_counts: [0, 0],
                      poll_total_votes: 0,
                      clicks_poll: 0,
                    },
                    error: null,
                  };
                }
                if (table === "users") {
                  return { data: { id: "u1", monetization_clicks: 9, atw_tier: "ATW1" }, error: null };
                }
                return { data: null, error: null };
              },
            };
            return chain;
          },
          update: () => ({ eq: async () => ({ error: null }) }),
        }),
      };

      const servedAt = String(Date.now() - 1000);
      const token = signSha384(`ad-edge-mutual-poll:m@paayh.com:${servedAt}`);
      const res = await handleVotePoll(sb, "m@paayh.com", {
        adId: "ad-edge-mutual-poll",
        optionIndex: 0,
        token,
        servedAt,
        telemetry: VALID_CLICK_TELEMETRY,
      });
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(reserve).not.toHaveBeenCalled();
      expect(rpc.mock.calls.some((c) => c[0] === "record_ad_seen")).toBe(false);
      expect(applyFallback).toHaveBeenCalledWith(
        expect.objectContaining({
          adId: "ad-edge-mutual-poll",
          cleanEmail: "m@paayh.com",
          capBefore: 1,
          isMutualView: true,
          hasMutualImpressionColumn: false,
        }),
      );
      expect(json.isMutualView).toBe(true);
      expect(json.impressionCount).toBe(42);
    });
  });
});
