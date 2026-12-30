import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {},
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

  const envMap: Record<string, string | undefined> = {
    UPSTASH_REDIS_REST_URL: "https://mock.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "mock-token",
    SUPABASE_URL: "https://prod.supabase.co",
    EARN_TOKEN_SECRET: "test-earn-secret-key",
    ...(mocks.env || {}),
  };

  const denoShim = {
    env: {
      get: (k: string) => envMap[k],
    },
  };

  const customRequire = (specifier: string) => {
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/urlValidation.ts") {
      return loadEdgeModule("supabase/functions/_shared/urlValidation.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/adPricing.ts") {
      return loadEdgeModule("supabase/functions/_shared/adPricing.ts", { env: mocks.env });
    }
    if (specifier === "./phoneFormat.ts" || specifier === "../_shared/phoneFormat.ts") {
      return loadEdgeModule("supabase/functions/_shared/phoneFormat.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/adCredits.ts") {
      return loadEdgeModule("supabase/functions/_shared/adCredits.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/replayGuardDb.ts") {
      return loadEdgeModule("supabase/functions/_shared/replayGuardDb.ts", { env: mocks.env });
    }
    const fallback = resolveNewEdgeSharedFallback(relPath, specifier, mocks.moduleExports);
    if (fallback) return fallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const mod = { exports: {} as Record<string, any> };
  const fn = new Function("require", "module", "exports", "Deno", "crypto", transpiled);
  fn(customRequire, mod, mod.exports, denoShim, globalThis.crypto);
  return mod.exports;
}

function makeAdCreditQueryBuilder(adRow: Record<string, any> | null, userRow: Record<string, any> | null) {
  return (table: string) => {
    if (table === "addsactive") {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: adRow, error: null }),
          }),
        }),
      };
    }
    if (table === "users") {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: userRow, error: null }),
          }),
        }),
      };
    }
    if (table === "deactivated_users") {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    }
    const chainable: any = {
      eq: () => chainable,
      maybeSingle: async () => ({ data: null, error: null }),
      limit: async () => ({ data: [], error: null }),
    };
    return {
      select: () => chainable,
    };
  };
}

describe("Ad credits, replay guards & parity audit fixes", () => {
  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("Edge handleSeenAction burns used:feed_progress before ad-credit RPC, blocks replays, and rolls back on RPC error/throw", async () => {
    const burned = new Set<string>();
    let rpcCalls = 0;
    let mode: "ok" | "err" | "throw" | "unavail" = "ok";

    const mockToken = "tok-credit-edge-1";
    const tokHash = crypto.createHash("sha256").update(mockToken).digest("hex");
    const progKey = `used:feed_progress:${tokHash}`;
    const evictMock = vi.fn(async () => {});

    const engMod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tierCode: "ATW1", level: 1 }) },
        "../_shared/bufferShards.ts": { resolveBufferShardKeyEdge: (k: string) => k },
        "../_shared/geoDistribution.ts": {
          buildGeoPipelineCommandsEdge: () => [],
          compensateGeoPipelineEdge: () => {},
          extractViewerGeoFromHeadersEdge: () => ({}),
          reconcileGeoTailEdge: () => {},
          scheduleGeoDeltaEdge: () => {},
        },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set(),
          errorResponse: (error: string, status = 400, extra: Record<string, unknown> = {}) =>
            new Response(JSON.stringify({ error, ...extra }), { status }),
          jsonResponse: (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), { status }),
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({}),
        },
        "../_shared/rateLimit.ts": {
          isUpstashQuotaCircuitOpen: () => false,
          upstashPipeline: async (cmds: Array<Array<string | number>>) =>
            cmds.map((c) => {
              if (c[0] === "DEL" && typeof c[1] === "string") {
                burned.delete(c[1]);
                return { result: 1 };
              }
              if (c[0] === "EXISTS") {
                return { result: burned.has(String(c[1])) ? 1 : 0 };
              }
              if (c[0] === "SET" && String(c[1]).startsWith("lock:")) {
                return { result: "OK" };
              }
              return { result: null };
            }),
        },
        "../_shared/userIdResolver.ts": {
          primeUserIdCacheEdge: () => {},
          resolveUserIdByEmailEdge: async () => "u-1",
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 3, maxPossibleUserCap: 3 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeMutualLockAndPace: async () => ({}),
          archiveExhaustedAd: async () => {},
          extractFeedTokenParams: (b: any) => ({ token: b.token, servedAtRaw: b.servedAt }),
          getEarnSigningCandidateSecrets: () => ["secret"],
          getEarnSigningSecret: () => "secret",
          hashEdgeToken: async (t: string) =>
            crypto.createHash("sha256").update(t).digest("hex"),
          releaseEdgeMutualLock: async () => {},
          signHmacToken: async () => "",
          tryBurnEdgeFeedProgressWithStatus: async (t: string) => {
            if (mode === "unavail") return "unavailable";
            const k = `used:feed_progress:${crypto.createHash("sha256").update(t).digest("hex")}`;
            if (burned.has(k)) return "duplicate";
            burned.add(k);
            return "ok";
          },
          verifyFeedTokenMandatory: async () => null,
          verifyHmacToken: async () => true,
        },
        "./claimGuards.ts": {
          releaseEdgeAdBudgetSlot: async () => {},
          reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false }),
        },
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: evictMock },
      },
    });

    const supabase = {
      from: makeAdCreditQueryBuilder(
        {
          id: "ad-credit-1",
          user_email: "owner@test.com",
          is_paused: false,
          completed_at: null,
          is_ad_credit_campaign: true,
          unmonetized_only: true,
          user_frequency_cap: 5,
        },
        {
          id: "u-1",
          monetized: "false",
          monetization_clicks: 10,
          ad_account_status: "active",
          is_blocked: false,
        },
      ),
      rpc: async (name: string) => {
        if (name !== "record_unmonetized_credit_ad_view_atomic") return { data: null, error: null };
        rpcCalls += 1;
        if (mode === "throw") throw new Error("db timeout");
        if (mode === "err") return { data: null, error: { code: "XX000", message: "boom" } };
        return {
          data: {
            success: true,
            liveClicks: 11,
            monetizationUnlocked: false,
            impressionCount: 1,
            campaignCompleted: false,
          },
          error: null,
        };
      },
    };

    const body = { token: mockToken, servedAt: String(Date.now()) };

    // 1. Unavailable guard -> 503, RPC not called
    mode = "unavail";
    const resUnavail = await engMod.handleSeenAction(supabase, "ad-credit-1", "viewer@test.com", "viewer@test.com", body);
    expect(resUnavail.status).toBe(503);
    expect(rpcCalls).toBe(0);

    // 2. RPC error -> 500 and burned progress key is rolled back
    mode = "err";
    const resErr = await engMod.handleSeenAction(supabase, "ad-credit-1", "viewer@test.com", "viewer@test.com", body);
    expect(resErr.status).toBe(500);
    expect(burned.has(progKey)).toBe(false);

    // 3. RPC throw -> rolls back burned progress key before rethrowing
    mode = "throw";
    await expect(
      engMod.handleSeenAction(supabase, "ad-credit-1", "viewer@test.com", "viewer@test.com", body),
    ).rejects.toThrow("db timeout");
    expect(burned.has(progKey)).toBe(false);

    // 4. First ok call burns key & invokes RPC; replay returns duplicate without calling RPC again
    mode = "ok";
    const beforeCalls = rpcCalls;
    const res1 = await engMod.handleSeenAction(supabase, "ad-credit-1", "viewer@test.com", "viewer@test.com", body);
    expect(res1.status).toBe(200);
    expect(burned.has(progKey)).toBe(true);
    expect(rpcCalls).toBe(beforeCalls + 1);

    const res2 = await engMod.handleSeenAction(supabase, "ad-credit-1", "viewer@test.com", "viewer@test.com", body);
    expect(res2.status).toBe(200);
    const json2 = await res2.json();
    expect(json2.duplicate).toBe(true);
    expect(rpcCalls).toBe(beforeCalls + 1);
  });

  it("Web checkVelocityAndAdCache hydrates ad-credit detail from DB on Redis outage or ad:detail miss", async () => {
    let redisReady = false;
    const adRow = {
      id: "ad-credit-db",
      user_email: "owner@test.com",
      is_admin_post: false,
      cost_per_impression: 0,
      impressions: 500,
      impression_count: 10,
      user_frequency_cap: 2,
      mutual_targets: [],
      poll_options: [],
      is_ad_credit_campaign: true,
      unmonetized_only: true,
    };

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: async () => null,
        lrange: async () => [],
      },
      isRedisReady: () => redisReady,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: makeAdCreditQueryBuilder(adRow, null),
      },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedProfile: async () => ({ monetized: "false", monetization_clicks: 5 }),
      setCachedProfile: async () => {},
      publishLiveBalanceUpdate: async () => {},
    }));

    const { checkVelocityAndAdCache } = await import("../earn/redisSync");

    // Redis outage
    const resDown = await checkVelocityAndAdCache("viewer@test.com", "ad-credit-db", "earn", Date.now());
    expect(resDown.adDetail?.is_ad_credit_campaign).toBe(true);
    expect(resDown.adDetail?.unmonetized_only).toBe(true);

    // Redis healthy, ad:detail miss + partial pohPollGate preFetchedAdDetail
    redisReady = true;
    const resMiss = await checkVelocityAndAdCache("viewer@test.com", "ad-credit-db", "earn", Date.now(), {
      preFetchedAdDetail: { id: "ad-credit-db", poll_options: [] },
    });
    expect(resMiss.adDetail?.is_ad_credit_campaign).toBe(true);
    expect(resMiss.adDetail?.user_email).toBe("owner@test.com");
  });

  it("Web runEarnClaimFallback allows unmonetized viewers on ad-credit campaigns and still blocks paid ads", async () => {
    const rpcSpy = vi.fn(async () => ({
      data: {
        success: true,
        liveClicks: 100,
        monetizationUnlocked: false,
        atomicViews: 1,
        atomicCap: 2,
        campaignCompleted: true,
      },
      error: null,
    }));
    const evictSpy = vi.fn(async () => {});

    let currentAdRow: Record<string, any> = {
      id: "ad-credit-fb",
      user_email: "owner@test.com",
      cost_per_impression: 0,
      impressions: 200,
      impression_count: 199,
      user_frequency_cap: 2,
      is_ad_credit_campaign: true,
      unmonetized_only: true,
    };

    vi.doMock("@/lib/redis", () => ({
      default: {},
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (t: string) =>
          makeAdCreditQueryBuilder(currentAdRow, {
            id: "00000000-0000-0000-0000-000000000010",
            balance: 0,
            monetization_clicks: 99,
            monetized: "false",
            has_cancelled_monetization: false,
            suspended_until: null,
          })(t),
        rpc: rpcSpy,
      },
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      primeUserIdCache: () => {},
      resolveUserIdByEmail: async () => "00000000-0000-0000-0000-000000000010",
    }));

    const { runEarnClaimFallback } = await import("../earn/claimFallback");

    const okRes = await runEarnClaimFallback({
      adId: "ad-credit-fb",
      emailKey: "viewer@test.com",
      adIdToUnlock: null,
      rawCpi: 0,
      bonusSeconds: 0,
      now: Date.now(),
      evictExhaustedAdCaches: evictSpy,
    });
    expect(okRes.errorResponse).toBeUndefined();
    expect(okRes.earnedRateNumber).toBe(0);
    expect(okRes.updatedBalance).toBeNull();
    expect(okRes.liveClicks).toBe(100);
    expect(rpcSpy).toHaveBeenCalledWith("record_unmonetized_credit_ad_view_atomic", {
      p_ad_id: "ad-credit-fb",
      p_viewer_email: "viewer@test.com",
      p_use_shards: true,
    });
    expect(evictSpy).toHaveBeenCalledWith("ad-credit-fb");

    // Non-credit paid ad still returns 403 MONETIZATION_REQUIRED
    currentAdRow = {
      id: "ad-paid-1",
      user_email: "owner@test.com",
      cost_per_impression: 25,
      impressions: 500,
      impression_count: 10,
      user_frequency_cap: 1,
      is_ad_credit_campaign: false,
      unmonetized_only: false,
    };
    const blockedRes = await runEarnClaimFallback({
      adId: "ad-paid-1",
      emailKey: "viewer@test.com",
      adIdToUnlock: null,
      rawCpi: 25,
      bonusSeconds: 0,
      now: Date.now(),
      evictExhaustedAdCaches: evictSpy,
    });
    expect(blockedRes.errorResponse?.status).toBe(403);
    expect((await blockedRes.errorResponse!.json()).code).toBe("MONETIZATION_REQUIRED");
  });

  it("Web POST /api/seen uses replayGuardDb fallback when Redis is unavailable and rolls back on RPC failure", async () => {
    const dbLocks = new Map<string, string>();
    let rpcCalls = 0;
    let shouldFailRpc = false;

    const secret = "test-seen-secret-32-chars-minimum";
    const servedAt = String(Date.now());
    const adId = "ad-credit-seen-web";
    const email = "viewer@test.com";
    const token = crypto.createHmac("sha256", secret).update(`${adId}:${email}:${servedAt}`).digest("hex");

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: async () => email,
      isAdminEmail: () => false,
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: async () => ({ allowed: true }),
    }));
    vi.doMock("@/lib/targetingEngine", () => ({
      computeCampaignBroadeningPlan: () => ({ effectiveUserCap: 3, maxPossibleUserCap: 3 }),
      getEarnTokenCandidateSecrets: () => [secret],
      verifyHmacSignature: () => true,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: async () => "ERROR", del: async () => 1 },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/security/replayGuardDb", () => ({
      dbAcquireReplayGuard: async ({ setNx }: any) => {
        for (const e of setNx) {
          if (dbLocks.has(e.key)) {
            return { ok: false, unavailable: false, reason: "nx_conflict", conflictKey: e.key };
          }
        }
        for (const e of setNx) dbLocks.set(e.key, e.value);
        return { ok: true, newKeys: setNx.map((e: any) => e.key) };
      },
      dbReleaseReplayGuard: async (keys: string[], owner: string) => {
        for (const k of keys) {
          if (dbLocks.get(k) === owner) dbLocks.delete(k);
        }
      },
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: makeAdCreditQueryBuilder(
          {
            id: adId,
            user_email: "owner@test.com",
            is_ad_credit_campaign: true,
            unmonetized_only: true,
            impressions: 200,
            impression_count: 5,
            user_frequency_cap: 5,
          },
          null,
        ),
        rpc: async (name: string) => {
          if (name !== "record_unmonetized_credit_ad_view_atomic") return { data: null, error: null };
          rpcCalls += 1;
          if (shouldFailRpc) return { data: null, error: { code: "XX000", message: "fail" } };
          return {
            data: { success: true, liveClicks: 1, monetizationUnlocked: false, impressionCount: 6 },
            error: null,
          };
        },
      },
    }));

    const { POST } = await import("../../app/api/seen/route");

    // Failed RPC releases DB replay guard
    shouldFailRpc = true;
    const failRes = await POST(
      new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        body: JSON.stringify({ adId, token, servedAt }),
      }),
    );
    expect(failRes.status).toBe(500);
    expect(dbLocks.size).toBe(0);

    // Succeeding RPC keeps DB lock; replay is rejected as duplicate
    shouldFailRpc = false;
    const okRes = await POST(
      new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        body: JSON.stringify({ adId, token, servedAt }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(rpcCalls).toBe(2);

    const replayRes = await POST(
      new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        body: JSON.stringify({ adId, token, servedAt }),
      }),
    );
    expect(replayRes.status).toBe(200);
    expect((await replayRes.json()).duplicate).toBe(true);
    expect(rpcCalls).toBe(2);
  });

  it("Edge handleSubmitAdCreditAdEdge enforces trusted media allowlist, HTTPS CTA URLs, category CTAs, politics category, and expanded account blocks", async () => {
    const adCreditsEdge = loadEdgeModule("supabase/functions/campaigns-action/adCredits.ts", {
      moduleExports: {
        "../_shared/cors.ts": {
          errorResponse: (error: string, status = 400, extra: Record<string, unknown> = {}) =>
            new Response(JSON.stringify({ error, ...extra }), { status }),
          jsonResponse: (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), { status }),
        },
        "../_shared/adCreditCache.ts": {
          getOrLoadCachedUserAdCreditEdge: async () => ({ fromCache: true, payload: { credit: null, reachSummary: null } }),
          invalidateUserAdCreditEdge: async () => {},
        },
      },
      env: { SUPABASE_URL: "https://proj.supabase.co" },
    });

    const creditId = "11111111-1111-4111-8111-111111111111";
    const mkSupa = (ad_account_status = "active", ad_ban_until: string | null = null) => ({
      from: makeAdCreditQueryBuilder(null, { id: "u-1", ad_account_status, ad_ban_until, mutuals: ["m@test.com", "owner@test.com"] }),
      rpc: async () => ({
        data: { success: true, adId: "ad-1", creditId, totalAttentions: 100, frequencyCap: 1, campaignDays: 3 },
        error: null,
      }),
    });

    // Expanded restriction statuses
    for (const st of ["temp_blocked", "admin_perm_banned", "suspended", "banned"]) {
      const r = await adCreditsEdge.handleSubmitAdCreditAdEdge(mkSupa(st), "owner@test.com", {
        creditId,
        adData: { adType: "business", adContent: "Hello" },
      });
      expect(r.status).toBe(403);
    }
    const rTempNoDate = await adCreditsEdge.handleSubmitAdCreditAdEdge(mkSupa("temp_banned", null), "owner@test.com", {
      creditId,
      adData: { adType: "business", adContent: "Hello" },
    });
    expect(rTempNoDate.status).toBe(403);

    // Rejects untrusted media host, http://, javascript:, and private IP CTA
    const badMedia = await adCreditsEdge.handleSubmitAdCreditAdEdge(mkSupa(), "owner@test.com", {
      creditId,
      adData: { adType: "business", adContent: "Hi", adMedia: "https://evil.example/x.jpg" },
    });
    expect(badMedia.status).toBe(400);

    const badHttpMedia = await adCreditsEdge.handleSubmitAdCreditAdEdge(mkSupa(), "owner@test.com", {
      creditId,
      adData: { adType: "business", adContent: "Hi", adMedia: "http://cdn.paayh.com/x.jpg" },
    });
    expect(badHttpMedia.status).toBe(400);

    const badCta = await adCreditsEdge.handleSubmitAdCreditAdEdge(mkSupa(), "owner@test.com", {
      creditId,
      adData: { adType: "business", adContent: "Hi", actionWebsite: "https://127.0.0.1/admin" },
    });
    expect(badCta.status).toBe(400);

    const badSchemeCta = await adCreditsEdge.handleSubmitAdCreditAdEdge(mkSupa(), "owner@test.com", {
      creditId,
      adData: { adType: "business", adContent: "Hi", actionWebsite: "javascript:alert(1)" },
    });
    expect(badSchemeCta.status).toBe(400);

    // Rejects disallowed website CTA on individual category
    const badIndividualCta = await adCreditsEdge.handleSubmitAdCreditAdEdge(mkSupa(), "owner@test.com", {
      creditId,
      adData: { adType: "individual", adContent: "Hi", actionWebsite: "https://example.com" },
    });
    expect(badIndividualCta.status).toBe(400);

    // Category parity: "political" rejected, "politics" accepted
    const badPolitical = await adCreditsEdge.handleSubmitAdCreditAdEdge(mkSupa(), "owner@test.com", {
      creditId,
      adData: { adType: "political", adContent: "Hi" },
    });
    expect(badPolitical.status).toBe(400);

    const okPolitics = await adCreditsEdge.handleSubmitAdCreditAdEdge(mkSupa(), "owner@test.com", {
      creditId,
      adData: {
        adType: "politics",
        adContent: "Vote",
        adMedia: "https://cdn.paayh.com/ads/a.jpg",
        actionWebsite: "https://example.com",
      },
    });
    expect(okPolitics.status).toBe(200);
  });

  it("Web POST /api/ad-credits blocks expanded statuses and ignores client mutualTargets while stripping owner email", async () => {
    let capturedAdRow: Record<string, any> | null = null;
    let currentStatus = "temp_blocked";

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: async () => "owner@test.com",
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: async () => ({ allowed: true }),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: async () => {},
    }));
    vi.doMock("@/lib/ads/adCreditCache", () => ({
      getOrLoadCachedUserAdCredit: async () => ({ fromCache: true, payload: { credit: null, reachSummary: null } }),
      invalidateCachedUserAdCredit: async () => {},
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: "u-1",
                  ad_account_status: currentStatus,
                  ad_ban_until: null,
                  mutuals: ["friend@test.com", "owner@test.com"],
                },
                error: null,
              }),
            }),
          }),
        }),
        rpc: async (name: string, args: any) => {
          if (name === "redeem_ad_credit_for_ad_atomic") {
            capturedAdRow = args.p_ad_row;
            return { data: { success: true, adId: "ad-1", creditId: args.p_credit_id }, error: null };
          }
          return { data: null, error: null };
        },
      },
    }));

    const { POST } = await import("../../app/api/ad-credits/route");
    const creditId = "22222222-2222-4222-8222-222222222222";

    for (const st of ["temp_blocked", "admin_perm_banned", "suspended", "banned", "temp_banned"]) {
      currentStatus = st;
      const r = await POST(
        new NextRequest("http://localhost:3000/api/ad-credits", {
          method: "POST",
          body: JSON.stringify({ creditId, adData: { adType: "business", adContent: "Hi" } }),
        }),
      );
      expect(r.status).toBe(403);
    }

    currentStatus = "active";
    const ok = await POST(
      new NextRequest("http://localhost:3000/api/ad-credits", {
        method: "POST",
        body: JSON.stringify({
          creditId,
          adData: {
            adType: "business",
            adContent: "Hi",
            displayMutualButton: true,
            mutualTargets: ["spoofed@evil.com"],
          },
        }),
      }),
    );
    expect(ok.status).toBe(200);
    expect((capturedAdRow as Record<string, any> | null)?.mutual_targets).toEqual(["friend@test.com"]);
  });

  it("Web claimProcessor releases burned tokens on CREDIT_VIEW_ERROR (500) while preserving prior /api/seen progress", async () => {
    const evalCalls: Array<string[]> = [];
    const delCalls: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: {
        eval: async (_script: string, _num: number, key: string, owner: string) => {
          evalCalls.push([key, owner]);
          return 1;
        },
        del: async (key: string) => {
          delCalls.push(key);
          return 1;
        },
        get: async () => null,
        hget: async () => null,
        sadd: async () => 1,
        set: async () => "OK",
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: async () => ({ data: null, error: { code: "XX000", message: "transient" } }),
      },
    }));

    const { processEarnClaim } = await import("../earn/claimProcessor");
    const makeBurnContext = (progWasNew: boolean) => ({
      type: "earn" as const,
      adId: "ad-c",
      emailKey: "viewer@test.com",
      tokenHash: "hash123",
      telemetryReplayKey: "used:telemetry:viewer@test.com:abc",
      verifiedViewDurationMs: 20000,
      lockOwner: "owner-uuid",
      lockedInDb: false,
      legacyWasNew: true,
      progWasNew,
      ownedKeys: [
        "lock:attention_pace:viewer@test.com",
        "used:feed_token:hash123",
        "used:telemetry:viewer@test.com:abc",
      ],
    });

    // When progress was NOT newly burned by this request (progWasNew: false), keep used:feed_progress intact
    const res1 = await processEarnClaim({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId: "ad-c",
      emailKey: "viewer@test.com",
      rawCpi: 0,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
      now: Date.now(),
      logToTerminal: () => {},
      adDetail: { is_ad_credit_campaign: true, unmonetized_only: true },
      progressAlreadyCounted: false,
      burnContext: makeBurnContext(false),
    });
    expect(res1.errorResponse?.status).toBe(500);
    expect(evalCalls).toEqual([
      ["lock:attention_pace:viewer@test.com", "owner-uuid"],
      ["used:feed_token:hash123", "owner-uuid"],
      ["used:telemetry:viewer@test.com:abc", "owner-uuid"],
    ]);
    // Pre-existing /api/seen progress MUST be preserved
    expect(delCalls).toEqual(["used:earn_token:hash123"]);

    // When progress WAS newly burned by this request (progWasNew: true), used:feed_progress is also released
    delCalls.length = 0;
    evalCalls.length = 0;
    const res2 = await processEarnClaim({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId: "ad-c",
      emailKey: "viewer@test.com",
      rawCpi: 0,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
      now: Date.now(),
      logToTerminal: () => {},
      adDetail: { is_ad_credit_campaign: true, unmonetized_only: true },
      progressAlreadyCounted: false,
      burnContext: makeBurnContext(true),
    });
    expect(res2.errorResponse?.status).toBe(500);
    expect(delCalls).toEqual(["used:earn_token:hash123", "used:feed_progress:hash123"]);

    // When progressAlreadyCounted is true, claimProcessor returns idempotently without hitting RPC
    const resIdem = await processEarnClaim({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId: "ad-c",
      emailKey: "viewer@test.com",
      rawCpi: 0,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
      now: Date.now(),
      logToTerminal: () => {},
      adDetail: { is_ad_credit_campaign: true, unmonetized_only: true },
      progressAlreadyCounted: true,
      burnContext: makeBurnContext(false),
    });
    expect(resIdem.errorResponse).toBeUndefined();
    expect(resIdem.earnedRateNumber).toBe(0);
  });

  it("Edge helpCenter sets Retry-After header on 429 FOLLOWUP_COOLDOWN and profileRead invalidates notification cache on signup grant", async () => {
    const hcMod = loadEdgeModule("supabase/functions/user-action/helpCenter.ts", {
      moduleExports: {
        "../_shared/cors.ts": {
          errorResponse: (error: string, status = 400, extra: Record<string, unknown> = {}) =>
            new Response(JSON.stringify({ error, ...extra }), { status }),
          jsonResponse: (body: unknown, status = 200, headers: Record<string, string> = {}) =>
            new Response(JSON.stringify(body), { status, headers }),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
          upstashPipeline: async () => [],
        },
        "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => "u-1" },
        "../_shared/urlValidation.ts": { sanitizePostgrestValue: (s: string) => s },
      },
    });
    const replyRes = await hcMod.handleReplyHelpTicketEdge(
      {
        rpc: async () => ({
          data: {
            success: false,
            code: "FOLLOWUP_COOLDOWN",
            error: "Wait 24h",
            retryAfterSeconds: 3600,
          },
          error: null,
        }),
      },
      "u@test.com",
      { ticketId: "11111111-1111-4111-8111-111111111111", message: "Follow up" },
    );
    expect(replyRes.status).toBe(429);
    expect(replyRes.headers.get("Retry-After")).toBe("3600");
    expect((await replyRes.json()).retryAfter).toBe(3600);

    const profileSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/profileRead.ts"),
      "utf8",
    );
    expect(profileSrc).toContain("notifications:user:${cleanEmail}");
    expect(profileSrc).toContain("notifications:priv:${cleanEmail}");
    expect(profileSrc).toContain("notifications:ver:${cleanEmail}");
  });

  it("Admin ad-credits filters active_programs_count by epoch/expiry and preserves mixed-case @handles; migrations & heartbeat & click/poll guards match invariants", () => {
    const adminSrc = fs.readFileSync(path.join(process.cwd(), "app/api/admin/ad-credits/route.ts"), "utf8");
    expect(adminSrc).toContain("countActiveAdCreditPrograms");
    expect(adminSrc).toContain('.eq("reset_epoch",');
    expect(adminSrc).toContain("expires_at.is.null,expires_at.gt.");
    expect(adminSrc).toContain("handleVariants");
    expect(adminSrc).not.toContain(".ilike(");

    const idxMig = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261229170100_ad_credits_admin_indexes.sql"),
      "utf8",
    );
    expect(idxMig).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(idxMig).not.toMatch(/^\s*COMMIT\s*;/im);
    expect(idxMig).toContain("idx_completed_ads_ad_credit_completed_at");
    expect(idxMig).toContain("idx_addscompleted_ad_credit_completed_at");
    expect(idxMig).toContain("idx_user_ad_credits_status");
    const migFiles20261221 = fs
      .readdirSync(path.join(process.cwd(), "supabase/migrations"))
      .filter((f) => f.endsWith(".sql") && f >= "20261221")
      .sort();
    const seenPrefixes = new Set<string>();
    for (const f of migFiles20261221) {
      const prefix = f.split("_")[0];
      expect(seenPrefixes.has(prefix), `Duplicate forward migration prefix: ${f}`).toBe(false);
      seenPrefixes.add(prefix);
    }

    const scaleMig = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261229150000_ad_credits_scale_and_guards.sql"),
      "utf8",
    );
    expect(scaleMig).toContain("AND COALESCE(credit_shards_initialized, FALSE) = FALSE");
    expect(scaleMig).toContain("CREDIT_VIEW_RETRY");
    expect((scaleMig.match(/NOTIFY pgrst, 'reload schema';/g) || []).length).toBe(1);
    expect((scaleMig.match(/^COMMIT;$/gm) || []).length).toBe(1);

    const hbSrc = fs.readFileSync(path.join(process.cwd(), "lib/hooks/useSessionHeartbeat.ts"), "utf8");
    expect(hbSrc).toContain('else if (code === "SESSION_REVOKED") forceSignOutForIdle("revoked");');
    expect(hbSrc).not.toContain('else forceSignOutForIdle("revoked");');

    const clickSrc = fs.readFileSync(path.join(process.cwd(), "app/api/campaigns/click/route.ts"), "utf8");
    expect(clickSrc).toContain("rollbackCreditBurn");
    expect(clickSrc).toContain("if (cRes.campaignCompleted)");
    expect(clickSrc).toContain("evictExhaustedAdCaches(adId)");

    const edgeClickSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/engagementSeenClick.ts"),
      "utf8",
    );
    expect(edgeClickSrc).toContain("rollbackCreditClickProgressBurn");
    expect(edgeClickSrc).toContain("cRes.campaignCompleted && typeof evictExhaustedAdCachesEdge === \"function\"");

    const pollSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/campaigns/poll/vote/pollVoteHelpers.ts"),
      "utf8",
    );
    expect(pollSrc).toContain("rollbackPollCreditBurn");
    expect(pollSrc).toContain("if (cRes.campaignCompleted)");
    expect(pollSrc).toContain("evictExhaustedAdCaches(adId)");
    expect(clickSrc).toContain("!isCreditAdClick && !isClickPlatformPost && !isClickMutualView");
    expect(pollSrc).toContain("!isPollCreditAdForNonView && !isPollPlatformPost && !isPollMutualView");
  });

  it("claimProcessor & claimFallback map CREDIT_VIEW_RETRY->503 and CREDIT_VIEW_ERROR->500, release burned tokens, and invalidate profile cache on credit fallback success", async () => {
    const evalCalls: Array<string[]> = [];
    const delCalls: string[] = [];
    const invalidateProfile = vi.fn(async () => {});
    let rpcPayload: any = { data: { success: false, code: "CREDIT_VIEW_RETRY", error: "retry" }, error: null };

    vi.doMock("@/lib/redis", () => ({
      default: {
        eval: async (_s: string, _n: number, key: string, owner: string) => {
          evalCalls.push([key, owner]);
          return 1;
        },
        del: async (key: string) => {
          delCalls.push(key);
          return 1;
        },
        get: async () => null,
        hget: async () => null,
        sadd: async () => 1,
        set: async () => "OK",
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: invalidateProfile,
      getCachedProfile: async () => null,
      setCachedProfile: async () => {},
      atomicCheckAndAcquireEarnLock: async () => ({ allowed: true }),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: makeAdCreditQueryBuilder(
          {
            id: "ad-c-retry",
            user_email: "owner@test.com",
            cost_per_impression: 0,
            impressions: 200,
            impression_count: 1,
            user_frequency_cap: 2,
            is_ad_credit_campaign: true,
            unmonetized_only: true,
          },
          {
            id: "00000000-0000-0000-0000-000000000010",
            balance: 0,
            monetization_clicks: 10,
            monetized: "false",
            has_cancelled_monetization: false,
            suspended_until: null,
          },
        ),
        rpc: async () => rpcPayload,
      },
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      primeUserIdCache: () => {},
      resolveUserIdByEmail: async () => "00000000-0000-0000-0000-000000000010",
    }));

    const { processEarnClaim } = await import("../earn/claimProcessor");
    const { runEarnClaimFallback } = await import("../earn/claimFallback");
    const mkCtx = () => ({
      type: "earn" as const,
      adId: "ad-c-retry",
      emailKey: "viewer@test.com",
      tokenHash: "h-retry",
      telemetryReplayKey: "used:telemetry:viewer@test.com:r",
      verifiedViewDurationMs: 20000,
      lockOwner: "owner-r",
      lockedInDb: false,
      legacyWasNew: true,
      progWasNew: true,
      ownedKeys: [
        "lock:attention_pace:viewer@test.com",
        "used:feed_token:h-retry",
        "used:telemetry:viewer@test.com:r",
      ],
    });

    // claimProcessor: CREDIT_VIEW_RETRY payload -> 503 + releases burned tokens
    const retryRes = await processEarnClaim({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId: "ad-c-retry",
      emailKey: "viewer@test.com",
      rawCpi: 0,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
      now: Date.now(),
      logToTerminal: () => {},
      adDetail: { is_ad_credit_campaign: true, unmonetized_only: true },
      burnContext: mkCtx(),
    });
    expect(retryRes.errorResponse?.status).toBe(503);
    expect(evalCalls.length).toBe(3);
    expect(delCalls).toEqual(["used:earn_token:h-retry", "used:feed_progress:h-retry"]);

    // claimProcessor: CREDIT_VIEW_ERROR payload -> 500 + releases burned tokens
    evalCalls.length = 0;
    delCalls.length = 0;
    rpcPayload = { data: { success: false, code: "CREDIT_VIEW_ERROR", error: "boom" }, error: null };
    const errRes = await processEarnClaim({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId: "ad-c-retry",
      emailKey: "viewer@test.com",
      rawCpi: 0,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
      now: Date.now(),
      logToTerminal: () => {},
      adDetail: { is_ad_credit_campaign: true, unmonetized_only: true },
      burnContext: mkCtx(),
    });
    expect(errRes.errorResponse?.status).toBe(500);
    expect(evalCalls.length).toBe(3);
    expect(delCalls).toEqual(["used:earn_token:h-retry", "used:feed_progress:h-retry"]);

    // claimFallback: CREDIT_VIEW_RETRY -> 503, CREDIT_VIEW_ERROR -> 500, success -> invalidates cached profile
    rpcPayload = { data: { success: false, code: "CREDIT_VIEW_RETRY", error: "retry" }, error: null };
    const fbRetry = await runEarnClaimFallback({
      adId: "ad-c-retry",
      emailKey: "viewer@test.com",
      adIdToUnlock: null,
      rawCpi: 0,
      bonusSeconds: 0,
      now: Date.now(),
      evictExhaustedAdCaches: async () => {},
    });
    expect(fbRetry.errorResponse?.status).toBe(503);

    rpcPayload = { data: { success: true, liveClicks: 11, atomicViews: 1, atomicCap: 2 }, error: null };
    const fbOk = await runEarnClaimFallback({
      adId: "ad-c-retry",
      emailKey: "viewer@test.com",
      adIdToUnlock: null,
      rawCpi: 0,
      bonusSeconds: 0,
      now: Date.now(),
      evictExhaustedAdCaches: async () => {},
    });
    expect(fbOk.errorResponse).toBeUndefined();
    expect(invalidateProfile).toHaveBeenCalledWith("viewer@test.com");

    // claimProcessor fallback branch: when claim_ad_earning_atomic fails with missing fn & fallback returns 500, tokens are released
    evalCalls.length = 0;
    delCalls.length = 0;
    rpcPayload = { data: null, error: { code: "PGRST202", message: "could not find the function claim_ad_earning_atomic" } };
    const fbErrClaim = await processEarnClaim({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId: "ad-c-retry",
      emailKey: "viewer@test.com",
      rawCpi: 0,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: { monetized: true, monetization_clicks: 600 },
      adDetail: { is_ad_credit_campaign: false, unmonetized_only: false, user_email: "owner@test.com" },
      burnContext: mkCtx(),
    });
    expect(fbErrClaim.errorResponse?.status).toBe(500);
    expect(evalCalls).toContainEqual(["lock:attention_pace:viewer@test.com", "owner-r"]);
    expect(evalCalls).toContainEqual(["used:feed_token:h-retry", "owner-r"]);
    expect(evalCalls).toContainEqual(["used:telemetry:viewer@test.com:r", "owner-r"]);
    expect(delCalls).toEqual(["used:earn_token:h-retry", "used:feed_progress:h-retry"]);
  });

  it("Web POST /api/ad-credits validates adMedia arrays/JSON arrays, enforces productCtaType on individual, and rejects http:// / private IP CTA links", async () => {
    let capturedAdRow: Record<string, any> | null = null;
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: async () => "owner@test.com",
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: async () => ({ allowed: true }),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: async () => {},
    }));
    vi.doMock("@/lib/ads/adCreditCache", () => ({
      getOrLoadCachedUserAdCredit: async () => ({ fromCache: true, payload: { credit: null, reachSummary: null } }),
      invalidateCachedUserAdCredit: async () => {},
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: "u-1", ad_account_status: "active", ad_ban_until: null, mutuals: [] },
                error: null,
              }),
            }),
          }),
        }),
        rpc: async (name: string, args: any) => {
          if (name === "redeem_ad_credit_for_ad_atomic") {
            capturedAdRow = args.p_ad_row;
            return { data: { success: true, adId: "ad-1", creditId: args.p_credit_id }, error: null };
          }
          return { data: null, error: null };
        },
      },
    }));

    const { POST } = await import("../../app/api/ad-credits/route");
    const creditId = "33333333-3333-4333-8333-333333333333";

    // Rejects productCtaType on individual even with empty productCtaLink
    const badProdType = await POST(
      new NextRequest("http://localhost:3000/api/ad-credits", {
        method: "POST",
        body: JSON.stringify({
          creditId,
          adData: { adType: "individual", adContent: "Hi", productCtaType: "Buy Now" },
        }),
      }),
    );
    expect(badProdType.status).toBe(400);

    // Rejects http:// and private IP CTA URLs
    const badHttpCta = await POST(
      new NextRequest("http://localhost:3000/api/ad-credits", {
        method: "POST",
        body: JSON.stringify({
          creditId,
          adData: { adType: "business", adContent: "Hi", actionWebsite: "http://example.com" },
        }),
      }),
    );
    expect(badHttpCta.status).toBe(400);

    const badLocalCta = await POST(
      new NextRequest("http://localhost:3000/api/ad-credits", {
        method: "POST",
        body: JSON.stringify({
          creditId,
          adData: { adType: "business", adContent: "Hi", actionWebsite: "https://127.0.0.1/secret" },
        }),
      }),
    );
    expect(badLocalCta.status).toBe(400);

    // Rejects untrusted media host inside array
    const badArr = await POST(
      new NextRequest("http://localhost:3000/api/ad-credits", {
        method: "POST",
        body: JSON.stringify({
          creditId,
          adData: {
            adType: "business",
            adContent: "Hi",
            adMedia: ["https://cdn.paayh.com/ok.jpg", "https://evil.example/no.jpg"],
          },
        }),
      }),
    );
    expect(badArr.status).toBe(400);

    // Accepts allowlisted adMedia array
    const okArr = await POST(
      new NextRequest("http://localhost:3000/api/ad-credits", {
        method: "POST",
        body: JSON.stringify({
          creditId,
          adData: {
            adType: "business",
            adContent: "Hi",
            adMedia: ["https://cdn.paayh.com/a.jpg", "https://cdn.paayh.com/b.jpg"],
          },
        }),
      }),
    );
    expect(okArr.status).toBe(200);
    expect((capturedAdRow as Record<string, any> | null)?.ad_media).toBe(
      JSON.stringify(["https://cdn.paayh.com/a.jpg", "https://cdn.paayh.com/b.jpg"]),
    );

    // Accepts allowlisted JSON-encoded adMedia array string
    const okJsonArr = await POST(
      new NextRequest("http://localhost:3000/api/ad-credits", {
        method: "POST",
        body: JSON.stringify({
          creditId,
          adData: {
            adType: "business",
            adContent: "Hi",
            adMedia: JSON.stringify(["https://cdn.paayh.com/only.jpg"]),
          },
        }),
      }),
    );
    expect(okJsonArr.status).toBe(200);
    expect((capturedAdRow as Record<string, any> | null)?.ad_media).toBe("https://cdn.paayh.com/only.jpg");
  });

  it("Edge campaigns-action handleRecordSeen rolls back DB replay guard on RPC throw and returns 503 on CREDIT_VIEW_RETRY", async () => {
    const dbLocks = new Map<string, string>();
    const released: Array<{ keys: string[]; owner: string }> = [];
    let rpcMode: "throw" | "retry" = "throw";

    const engMod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
      moduleExports: {
        "../_shared/cors.ts": {
          errorResponse: (error: string, status = 400, extra: Record<string, unknown> = {}) =>
            new Response(JSON.stringify({ error, ...extra }), { status }),
          jsonResponse: (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), { status }),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
          isUpstashQuotaCircuitOpen: () => false,
          releaseEdgeLocalRateLimit: () => {},
          upstashPipeline: async () => null,
        },
        "../_shared/replayGuardDb.ts": {
          dbAcquireReplayGuard: async () => ({ ok: true, newKeys: [] }),
          dbCheckReplayGuardKeys: async () => ({ ok: true, present: {} }),
          dbIncrReplayGuard: async () => ({ ok: true, count: 1 }),
          dbReleaseReplayGuard: async (_supa: any, keys: string[], owner: string) => {
            released.push({ keys, owner });
            for (const k of keys) {
              if (dbLocks.get(k) === owner) dbLocks.delete(k);
            }
          },
        },
        "../_shared/bufferShards.ts": { resolveBufferShardKeyEdge: (k: string) => k },
        "../_shared/geoDistribution.ts": {
          buildGeoPipelineCommandsEdge: () => [],
          compensateGeoPipelineEdge: () => {},
          extractViewerGeoFromHeadersEdge: () => ({}),
          reconcileGeoTailEdge: () => {},
          scheduleGeoDeltaEdge: () => {},
        },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ ok: true }) },
        "../_shared/telemetryReplay.ts": { buildEdgeTelemetryReplayKeys: () => ({ keys: [] }) },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 3, maxPossibleUserCap: 3 }),
        },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: async () => ({ allowed: true }),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "../_shared/userIdResolver.ts": {
          primeUserIdCacheEdge: () => {},
          resolveUserIdByEmailEdge: async () => "u-1",
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: async () => {},
          evictExhaustedAdCachesEdge: async () => {},
          finalizeSeenUserProgress: async () => ({}),
          handleRecordHighlightImpression: async () => new Response("{}"),
          releaseCampaignBudgetSlotEdge: async () => {},
          reserveCampaignBudgetSlotEdge: async () => ({ reserved: false, exhausted: false }),
          tryBufferEdgeUserClickProgress: async () => ({ ok: false }),
          tryBurnSeenFeedProgressWithStatus: async (t: string, _supa: any, outMeta?: { usedDb?: boolean; owner?: string }) => {
            const k = `used:feed_progress:${crypto.createHash("sha256").update(t).digest("hex")}`;
            dbLocks.set(k, "db-owner-1");
            if (outMeta) {
              outMeta.usedDb = true;
              outMeta.owner = "db-owner-1";
            }
            return "ok";
          },
          verifySignedFeedTokenEdge: async () => ({ ok: true, token: "tok-edge-seen-credit", nowMs: Date.now(), tokenScope: "feed" }),
        },
      },
    });

    const supa = {
      from: makeAdCreditQueryBuilder(
        {
          id: "ad-ec-1",
          user_email: "owner@test.com",
          is_paused: false,
          completed_at: null,
          is_ad_credit_campaign: true,
          unmonetized_only: true,
          user_frequency_cap: 3,
        },
        { id: "u-1", ad_account_status: "active", is_blocked: false },
      ),
      rpc: async () => {
        if (rpcMode === "throw") throw new Error("edge db timeout");
        return { data: { success: false, code: "CREDIT_VIEW_RETRY", error: "retry" }, error: null };
      },
    };

    const tokHash = crypto.createHash("sha256").update("tok-edge-seen-credit").digest("hex");
    await expect(
      engMod.handleRecordSeen(supa, "viewer@test.com", { adId: "ad-ec-1", token: "tok-edge-seen-credit", servedAt: String(Date.now()) }),
    ).rejects.toThrow("edge db timeout");
    expect(dbLocks.has(`used:feed_progress:${tokHash}`)).toBe(false);
    expect(released.some((r) => r.owner === "db-owner-1" && r.keys.includes(`used:feed_progress:${tokHash}`))).toBe(true);

    rpcMode = "retry";
    const retryRes = await engMod.handleRecordSeen(
      supa,
      "viewer@test.com",
      { adId: "ad-ec-1", token: "tok-edge-seen-credit", servedAt: String(Date.now()) },
    );
    expect(retryRes.status).toBe(503);
    expect(dbLocks.has(`used:feed_progress:${tokHash}`)).toBe(false);
  });

  it("AD_CREDIT_AD_CATEGORIES uses politics (not political) and POST /api/admin/ad-credits accepts politics while rejecting political", async () => {
    const { AD_CREDIT_AD_CATEGORIES } = await import("../ads/adCredits");
    const values = AD_CREDIT_AD_CATEGORIES.map((c) => c.value);
    expect(values).toContain("politics");
    expect(values).not.toContain("political");
    expect(AD_CREDIT_AD_CATEGORIES.find((c) => c.value === "politics")?.label).toBe("Politics");

    const rpcSpy = vi.fn(async () => ({
      data: { success: true, program: { id: "prog-politics" }, announcementId: null },
      error: null,
    }));

    vi.resetModules();
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: async () => ({ allowed: true }),
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: async () => ({ admin: { email: "admin@test.com" }, response: null }),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: async () => {},
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateGlobalAnnouncementsCaches: async () => {},
      invalidateUserNotificationCaches: async () => {},
    }));
    vi.doMock("@/lib/ads/adCreditCache", () => ({
      bumpAdCreditEpoch: async () => {},
      bumpAdCreditProgramEpoch: async () => {},
      invalidateCachedUserAdCredit: async () => {},
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { global_reset_epoch: 0 }, error: null }),
              eq: () => ({
                or: async () => ({ count: 1, error: null }),
              }),
            }),
          }),
        }),
        rpc: rpcSpy,
      },
    }));

    const { POST } = await import("../../app/api/admin/ad-credits/route");

    const badRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/ad-credits", {
        method: "POST",
        body: JSON.stringify({
          action: "issue_program",
          targetType: "ad_category",
          adCategory: "political",
          totalAttentions: 500,
          frequencyCap: 2,
          campaignDays: 3,
        }),
      }),
    );
    expect(badRes.status).toBe(400);
    expect(rpcSpy).not.toHaveBeenCalled();

    const okRes = await POST(
      new NextRequest("http://localhost:3000/api/admin/ad-credits", {
        method: "POST",
        body: JSON.stringify({
          action: "issue_program",
          targetType: "ad_category",
          adCategory: "politics",
          totalAttentions: 500,
          frequencyCap: 2,
          campaignDays: 3,
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(rpcSpy).toHaveBeenCalledWith(
      "create_ad_credit_program_atomic",
      expect.objectContaining({
        p_target_type: "ad_category",
        p_filter_params: { adCategory: "politics" },
      }),
    );
  });

  it("pollVoteHelpers tryDbPollBurn skips progressNonViewKey for ad-credit campaigns on Redis outage and keeps rollback keys consistent", async () => {
    const prevVitest = process.env.VITEST;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH0_SECRET", "test-auth0-secret-32-chars-minimum-123456");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-anon-key");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
    vi.stubEnv("EARN_TOKEN_SECRET", "test-web-earn-secret-key");
    delete process.env.VITEST;

    try {
      const acquireCalls: Array<Array<{ key: string }>> = [];
      const releaseCalls: string[][] = [];
      const reserveSlotSpy = vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }));
      const releaseSlotSpy = vi.fn(async () => {});
      let creditRpcShouldFail = false;
      let redisReadyFlag = false;
      let redisSetImpl: (...args: unknown[]) => Promise<string | null> = async () => "OK";

      const loadPollHelpers = async (seenImpl: () => Promise<number>) => {
        vi.resetModules();
        vi.doUnmock("@/lib/targetingEngine");
        vi.doMock("@/lib/utils/cache", () => ({
          registerL1FeedEvictionHandler: vi.fn(),
          invalidateCachedUserCampaigns: vi.fn(async () => {}),
        }));
        vi.doMock("@/lib/redis", () => ({
          default: {
            set: (...args: unknown[]) => redisSetImpl(...args),
            get: vi.fn(async () => null),
            exists: vi.fn(async () => 0),
            hget: vi.fn(async () => "0"),
            del: vi.fn(async () => 1),
            eval: vi.fn(async () => 1),
          },
          isRedisReady: () => redisReadyFlag,
        }));
        vi.doMock("@/lib/security/replayGuardDb", () => ({
          dbCheckReplayGuardKeys: vi.fn(async () => ({ ok: true, present: {} })),
          dbAcquireReplayGuard: vi.fn(async ({ setNx }: { setNx: Array<{ key: string }> }) => {
            acquireCalls.push(setNx);
            return { ok: true, newKeys: setNx.map((e) => e.key) };
          }),
          dbReleaseReplayGuard: vi.fn(async (keys: string[]) => {
            releaseCalls.push(keys);
          }),
        }));
        vi.doMock("@/lib/utils/dbAdmin", () => ({
          default: {
            from: () => ({
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              }),
            }),
            rpc: vi.fn(async (name: string) => {
              if (name === "record_unmonetized_credit_ad_view_atomic") {
                if (creditRpcShouldFail) {
                  return { data: null, error: { code: "XX000", message: "boom" } };
                }
                return {
                  data: { success: true, liveClicks: 1, monetizationUnlocked: false, impressionCount: 1 },
                  error: null,
                };
              }
              return { data: null, error: null };
            }),
          },
        }));
        vi.doMock("@/lib/auth/userIdResolver", () => ({
          resolveUserIdByEmail: async () => "u-poll-1",
        }));
        vi.doMock("@/lib/impressionBuffer", () => ({
          reserveAdBudgetSlot: reserveSlotSpy,
          releaseAdBudgetSlot: releaseSlotSpy,
          recordCoalescedAdSeen: vi.fn(seenImpl),
        }));
        vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
          recordUserClickProgress: vi.fn(async () => ({
            clicksCount: 11,
            isMonetized: false,
            isExempt: false,
            milestoneNotified: false,
            monetizationUnlocked: false,
            atwUpgraded: false,
          })),
        }));
        vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
        vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
        vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
        vi.doMock("@/lib/ads/adGeoBuffer", () => ({ scheduleAdGeoDelta: vi.fn() }));
        return (await import("../../app/api/campaigns/poll/vote/pollVoteHelpers")).processNewPollVoteSideEffects;
      };

      const makeInput = (tok: string, flags: Record<string, boolean>) => ({
        request: new NextRequest("http://localhost:3000/api/campaigns/poll/vote", { method: "POST" }),
        body: {},
        adId: "ad-poll-credit-1",
        emailLower: "voter@test.com",
        adOwnerEmail: "owner@test.com",
        // Non-zero CPI & impressions ensure !isPollPlatformPost so only isPollCreditAd suppresses progressNonViewKey.
        targetAd: {
          id: "ad-poll-credit-1",
          cost_per_impression: 15,
          impressions: 100,
          impression_count: 1,
          user_frequency_cap: 2,
          campaign_days: 7,
          ...flags,
        },
        token: tok,
        validSignedToken: true,
        isRecentlyCompleted: false,
        now: Date.now(),
      });

      const fn = await loadPollHelpers(async () => 2);

      // 1. is_ad_credit_campaign: true -> only progressBurnKey is acquired and RPC succeeds without rollback
      const tok1 = "poll-credit-flag-1";
      const hash1 = crypto.createHash("sha256").update(tok1).digest("hex");
      const res1 = await fn(makeInput(tok1, { is_ad_credit_campaign: true, unmonetized_only: false }));
      expect(res1.progressUnavailable).not.toBe(true);
      expect(res1.clicksCount).toBe(1);
      expect(acquireCalls[0].map((e) => e.key)).toEqual([`used:feed_progress:${hash1}`]);
      expect(releaseCalls).toHaveLength(0);

      // 2. unmonetized_only: true -> only progressBurnKey acquired; RPC failure rolls back only progressBurnKey
      creditRpcShouldFail = true;
      const tok2 = "poll-credit-flag-2";
      const hash2 = crypto.createHash("sha256").update(tok2).digest("hex");
      await fn(makeInput(tok2, { is_ad_credit_campaign: false, unmonetized_only: true }));
      expect(acquireCalls[1].map((e) => e.key)).toEqual([`used:feed_progress:${hash2}`]);
      expect(releaseCalls[0]).toEqual([`used:feed_progress:${hash2}`]);

      // 2b. is_ad_credit_campaign: true on mid-request Redis SET failure -> skips reserveAdBudgetSlot,
      //     tryDbPollBurn acquires only progressBurnKey, and RPC failure rolls back only progressBurnKey
      redisReadyFlag = true;
      redisSetImpl = async () => {
        throw new Error("ECONNRESET");
      };
      const tok2b = "poll-credit-mid-disconnect";
      const hash2b = crypto.createHash("sha256").update(tok2b).digest("hex");
      await fn(makeInput(tok2b, { is_ad_credit_campaign: true, unmonetized_only: false }));
      expect(reserveSlotSpy).not.toHaveBeenCalled();
      expect(releaseSlotSpy).not.toHaveBeenCalled();
      expect(acquireCalls[2].map((e) => e.key)).toEqual([`used:feed_progress:${hash2b}`]);
      expect(releaseCalls[1]).toEqual([`used:feed_progress:${hash2b}`]);
      redisReadyFlag = false;

      // 3. Regular paid ad -> acquires both progressBurnKey and progressNonViewKey; seen failure rolls back both
      const fnRb = await loadPollHelpers(async () => {
        throw new Error("seen write failed");
      });
      const tok3 = "poll-paid-flag-3";
      const hash3 = crypto.createHash("sha256").update(tok3).digest("hex");
      await fnRb(makeInput(tok3, { is_ad_credit_campaign: false, unmonetized_only: false }));
      expect(acquireCalls[3].map((e) => e.key)).toEqual([
        `used:feed_progress:${hash3}`,
        `used:feed_progress_nonview:${hash3}`,
      ]);
      expect(releaseCalls[2]).toEqual([
        `used:feed_progress:${hash3}`,
        `used:feed_progress_nonview:${hash3}`,
      ]);
    } finally {
      if (prevVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = prevVitest;
      vi.unstubAllEnvs();
    }
  });

  it("Admin GET ?lookup and POST revoke_user_credit revoke only unused credits, invalidate caches, notify, and reject consumed credits with 409", async () => {
    vi.resetModules();
    const creditIdAvail = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const creditIdUsed = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const creditIdExpired = "99999999-9999-4999-8999-999999999999";
    const callOrder: string[] = [];
    const availRow = {
      id: creditIdAvail,
      user_email: "target@test.com",
      source: "admin_direct",
      total_attentions: 500,
      remaining_attentions: 500,
      frequency_cap: 2,
      campaign_days: 3,
      status: "available",
      consumed_ad_id: null,
      expires_at: null,
      reset_epoch: 2,
      created_at: new Date().toISOString(),
    };
    const oldEpochRow = {
      ...availRow,
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      reset_epoch: 1,
    };
    const expiredRow = {
      ...availRow,
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      expires_at: new Date(Date.now() - 86_400_000).toISOString(),
    };

    const invalidateCredit = vi.fn(async () => {});
    const invalidateNotif = vi.fn(async () => {
      callOrder.push("invalidate_notif");
    });
    const insertedNotifs: Array<Record<string, any>> = [];
    const auditLogs: Array<Record<string, any>> = [];
    let revokeUpdates = 0;
    let lastOrClause = "";

    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@test.com" }, response: null })),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async (entry: any) => {
        auditLogs.push(entry);
      }),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateGlobalAnnouncementsCaches: vi.fn(async () => {}),
      invalidateUserNotificationCaches: invalidateNotif,
    }));
    vi.doMock("@/lib/ads/adCreditCache", () => ({
      bumpAdCreditEpoch: vi.fn(async () => {}),
      bumpAdCreditProgramEpoch: vi.fn(async () => {}),
      invalidateCachedUserAdCredit: invalidateCredit,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({ data: null, error: { code: "PGRST202" } })),
        from: (table: string) => {
          if (table === "ad_credit_settings") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: { global_reset_epoch: 2 }, error: null }),
                }),
              }),
            };
          }
          if (table === "notifications") {
            return {
              insert: async (payload: any) => {
                callOrder.push("insert_notif");
                insertedNotifs.push(payload);
                return { error: null };
              },
            };
          }
          if (table === "user_ad_credits") {
            return {
              select: () => {
                let targetId = "";
                const chain: any = {
                  eq: (col: string, val: any) => {
                    if (col === "id") targetId = String(val);
                    return chain;
                  },
                  is: () => chain,
                  order: () => chain,
                  limit: async () => ({
                    data: [availRow, oldEpochRow, expiredRow],
                    error: null,
                  }),
                  maybeSingle: async () => {
                    if (targetId === creditIdUsed) {
                      return {
                        data: { status: "consumed", consumed_ad_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", expires_at: null, reset_epoch: 2 },
                        error: null,
                      };
                    }
                    if (targetId === creditIdExpired) {
                      return {
                        data: { status: "available", consumed_ad_id: null, expires_at: new Date(Date.now() - 86_400_000).toISOString(), reset_epoch: 2 },
                        error: null,
                      };
                    }
                    return { data: null, error: null };
                  },
                };
                return chain;
              },
              update: (patch: any) => {
                let targetId = "";
                const chain: any = {
                  eq: (col: string, val: any) => {
                    if (col === "id") targetId = String(val);
                    return chain;
                  },
                  is: () => chain,
                  gte: () => chain,
                  or: (clause: string) => {
                    lastOrClause = clause;
                    return chain;
                  },
                  select: async () => {
                    if (targetId === creditIdAvail) {
                      revokeUpdates += 1;
                      return {
                        data: [{ ...availRow, status: patch.status }],
                        error: null,
                      };
                    }
                    return { data: [], error: null };
                  },
                };
                return chain;
              },
            };
          }
          return {
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          };
        },
      },
    }));

    const { GET, POST } = await import("@/app/api/admin/ad-credits/route");

    // 1. Lookup filters out old-epoch and expired credits
    const getRes = await GET(new NextRequest("http://localhost/api/admin/ad-credits?lookup=target@test.com"));
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.lookupEmail).toBe("target@test.com");
    expect(getJson.unusedCredits).toHaveLength(1);
    expect(getJson.unusedCredits[0].id).toBe(creditIdAvail);

    // 2. Revoking an unused credit updates status to 'reset', invalidates caches, notifies, and audits
    const revRes = await POST(
      new NextRequest("http://localhost/api/admin/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "revoke_user_credit",
          targetUser: "target@test.com",
          creditId: creditIdAvail,
          reason: "Duplicate grant",
        }),
      })
    );
    expect(revRes.status).toBe(200);
    const revJson = await revRes.json();
    expect(revJson.success).toBe(true);
    expect(revJson.revokedCount).toBe(1);
    expect(revokeUpdates).toBe(1);
    expect(invalidateCredit).toHaveBeenCalledWith("target@test.com");
    expect(invalidateNotif).toHaveBeenCalledWith("target@test.com");
    expect(insertedNotifs).toHaveLength(1);
    expect(insertedNotifs[0].title).toBe("Ad Credit Revoked");
    expect(insertedNotifs[0].message).toContain("Duplicate grant");
    expect(lastOrClause).toMatch(/^expires_at\.is\.null,expires_at\.gt\."/);
    expect(callOrder).toEqual(["insert_notif", "invalidate_notif"]);
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0].action).toBe("revoke_user_ad_credit");

    // 3. Attempting to revoke an already-consumed credit returns 409
    const usedRes = await POST(
      new NextRequest("http://localhost/api/admin/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "revoke_user_credit",
          targetUser: "target@test.com",
          creditId: creditIdUsed,
        }),
      })
    );
    expect(usedRes.status).toBe(409);

    // 3b. Attempting to revoke an already-expired credit returns 409
    const expRes = await POST(
      new NextRequest("http://localhost/api/admin/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "revoke_user_credit",
          targetUser: "target@test.com",
          creditId: creditIdExpired,
        }),
      })
    );
    expect(expRes.status).toBe(409);

    // 4. Non-existent unused credit returns 404
    const missRes = await POST(
      new NextRequest("http://localhost/api/admin/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "revoke_user_credit",
          targetUser: "target@test.com",
          creditId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        }),
      })
    );
    expect(missRes.status).toBe(404);
  });
});
