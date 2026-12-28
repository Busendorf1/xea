import crypto from "crypto";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const REPO_ROOT = process.cwd();
const TEST_SECRET = "test-p0-clickhouse-dedup-secret-key-2026";

function signToken(adId: string, email: string, servedAt: number): string {
  return crypto
    .createHmac("sha256", TEST_SECRET)
    .update(`${adId}:${email.toLowerCase().trim()}:${servedAt}`)
    .digest("hex");
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function setupSeenRoute(opts: {
  adId: string;
  email: string;
  tokenAlreadyBurned?: boolean;
}) {
  const chEvents: any[] = [];
  const telemetryCalls: any[][] = [];
  const recordCoalescedAdSeen = vi.fn(async () => 42);
  const recordUserClickProgress = vi.fn(async () => ({
    clicksCount: 510,
    isMonetized: true,
    atwTier: "ATW2",
    isExempt: false,
    attentionWorthScore: 0.4,
    milestoneNotified: false,
    monetizationUnlocked: false,
    atwUpgraded: false,
  }));

  const adRow = {
    id: opts.adId,
    user_email: "owner@test.com",
    cost_per_impression: 25,
    impressions: 1000,
    impression_count: 41,
    user_frequency_cap: 3,
    campaign_days: 1,
    is_admin_post: false,
    mutual_targets: [],
  };

  vi.doMock("@/lib/authHelper", () => ({
    getAuthenticatedEmail: vi.fn(async () => opts.email),
    isAdminEmail: vi.fn(() => false),
  }));
  vi.doUnmock("@/lib/admin/marketTelemetryBuffer");
  vi.doUnmock("@/lib/earn/claimPostProcess");
  vi.doMock("@/lib/redis", () => ({
    default: {
      get: vi.fn(async (k: string) => (k.startsWith("ad:detail:") ? JSON.stringify(adRow) : null)),
      exists: vi.fn(async (k: string) =>
        opts.tokenAlreadyBurned && k.startsWith("used:feed_progress:") ? 1 : 0
      ),
      hget: vi.fn(async () => "0"),
      set: vi.fn(async (k: string) =>
        opts.tokenAlreadyBurned && k.startsWith("used:feed_progress:") ? null : "OK"
      ),
      del: vi.fn(async () => 1),
      hset: vi.fn(async () => 1),
      sadd: vi.fn(async () => 1),
      expire: vi.fn(async () => 1),
      eval: vi.fn(async () => [1, 50]),
    },
    isRedisReady: () => true,
  }));
  vi.doMock("@/lib/edgeRateLimit", () => ({
    checkRateLimit: vi.fn(async () => ({ allowed: true })),
  }));
  vi.doMock("@/lib/ads/eightHourWindowCap", async () => {
    const actual = await vi.importActual<typeof import("@/lib/ads/eightHourWindowCap")>(
      "@/lib/ads/eightHourWindowCap"
    );
    return {
      ...actual,
      consumeEightHourWindowQuota: vi.fn(async () => ({
        allowed: true,
        limit: 6,
        count: 1,
        resetInSeconds: 3600,
      })),
      resolveDailyRetargetMultiplier: vi.fn(() => 3),
    };
  });
  vi.doMock("@/lib/impressionBuffer", () => ({
    reserveAdBudgetSlot: vi.fn(async () => ({
      reserved: true,
      exhausted: false,
      fallbackToDbCounter: false,
    })),
    releaseAdBudgetSlot: vi.fn(async () => {}),
    recordCoalescedAdSeen,
  }));
  vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({ recordUserClickProgress }));
  vi.doMock("@/lib/earn/claimPostProcess", () => ({ evictExhaustedAdCaches: vi.fn(async () => {}) }));
  vi.doMock("@/lib/clickhouse", () => ({
    streamImpressionsToClickHouse: vi.fn(async (events: any[]) => {
      chEvents.push(...events);
      return true;
    }),
  }));
  vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
    bufferAdImpressionTelemetry: vi.fn(async (...args: any[]) => {
      telemetryCalls.push(args);
    }),
  }));
  vi.doMock("@/lib/admin/timeseriesBuffer", () => ({
    recordLiveTimeseriesTick: vi.fn(async () => {}),
  }));
  vi.doMock("@/lib/webhookDispatcher", () => ({
    dispatchImpressionWebhook: vi.fn(async () => {}),
  }));
  vi.doMock("@/lib/security/fraudTelemetry", () => ({
    recordFraudIntercepted: vi.fn(async () => {}),
  }));
  vi.doMock("@/lib/targetingEngine", async () => {
    const actual = await vi.importActual<typeof import("@/lib/targetingEngine")>(
      "@/lib/targetingEngine"
    );
    return {
      ...actual,
      getEarnTokenCandidateSecrets: () => [TEST_SECRET],
    };
  });
  vi.doMock("@/lib/utils/dbAdmin", () => ({
    default: {
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            maybeSingle: async () => ({ data: adRow, error: null }),
            limit: async () => ({ data: [], error: null }),
          }),
        }),
      })),
    },
  }));

  return { chEvents, telemetryCalls, recordCoalescedAdSeen, recordUserClickProgress };
}

function setupClaimProcessorMocks() {
  const chEvents: any[] = [];
  const telemetryCalls: any[][] = [];
  const reserveAdBudgetSlot = vi.fn(async () => ({
    reserved: true,
    exhausted: false,
    fallbackToDbCounter: false,
  }));
  const releaseAdBudgetSlot = vi.fn(async () => {});
  const bufferAdImpression = vi.fn(async () => {});

  const makePipe = () => {
    const pipe: any = {
      set: () => pipe,
      del: () => pipe,
      hincrby: () => pipe,
      hset: () => pipe,
      sadd: () => pipe,
      expire: () => pipe,
      exec: async () => [],
    };
    return pipe;
  };

  vi.doUnmock("@/lib/admin/marketTelemetryBuffer");
  vi.doUnmock("@/lib/earn/claimPostProcess");
  vi.doMock("@/lib/earn/claimPostProcess", async () => {
    const actual = await vi.importActual<typeof import("@/lib/earn/claimPostProcess")>(
      "@/lib/earn/claimPostProcess"
    );
    return {
      ...actual,
      checkPreEarnMonetizationGate: vi.fn(async () => ({
        cachedProfPre: { monetized: "true", monetization_clicks: 510, mutuals: [] },
        errorOutput: undefined,
      })),
      checkRetargetCooldownGate: vi.fn(async () => null),
      evictExhaustedAdCaches: vi.fn(async () => {}),
      notifyAtomicEarnMilestones: vi.fn(async () => null),
      recordEarningLedgerSealWeb: vi.fn(async () => {}),
      syncClaimLedgerRow: vi.fn(async () => {}),
    };
  });
  vi.doMock("@/lib/redis", () => ({
    default: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => "OK"),
      del: vi.fn(async () => 1),
      sadd: vi.fn(async () => 1),
      hget: vi.fn(async () => null),
      hset: vi.fn(async () => 1),
      hincrby: vi.fn(async () => 1),
      expire: vi.fn(async () => 1),
      pipeline: vi.fn(() => makePipe()),
    },
    isRedisReady: () => true,
  }));
  vi.doMock("@/lib/utils/dbAdmin", () => ({
    default: {
      rpc: vi.fn(async (fn: string) => {
        if (fn === "claim_ad_earning_atomic") {
          return {
            data: {
              success: true,
              balance: 112.3,
              clicks: 510,
              net_credited: 12.3,
              gross_credited: 12.3,
              raw_cpi: 25,
              views_used: 1,
              max_views: 3,
              daily_user_cap: 3,
              broadening_stage: 0,
              is_monetized: true,
              affiliate_credited: true,
              agent_commission_applied: false,
              bonus_seconds: 5,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
      from: vi.fn(() => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { mutuals: [] }, error: null }),
          }),
        }),
        update: () => ({
          eq: () => ({
            eq: async () => ({ error: null }),
          }),
        }),
      })),
    },
  }));
  vi.doMock("@/lib/utils/cache", () => ({
    atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
    getCachedProfile: vi.fn(async () => ({ monetized: "true", monetization_clicks: 510, mutuals: [] })),
    setCachedProfile: vi.fn(async () => {}),
    invalidateCachedProfile: vi.fn(async () => {}),
    publishLiveBalanceUpdate: vi.fn(async () => {}),
    evictAdFromL1FeedCaches: vi.fn(),
  }));
  vi.doMock("@/lib/impressionBuffer", () => ({
    reserveAdBudgetSlot,
    releaseAdBudgetSlot,
    bufferAdImpression,
    recordL1UserAdImpression: vi.fn(),
  }));
  vi.doMock("@/lib/clickhouse", () => ({
    streamImpressionsToClickHouse: vi.fn(async (events: any[]) => {
      chEvents.push(...events);
      return true;
    }),
  }));
  vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
    bufferAdImpressionTelemetry: vi.fn(async (...args: any[]) => {
      telemetryCalls.push(args);
    }),
  }));
  vi.doMock("@/lib/webhookDispatcher", () => ({
    dispatchEarningWebhook: vi.fn(async () => {}),
  }));
  vi.doMock("@/lib/affiliateEngine", () => ({
    creditAffiliatePlatformShare: vi.fn(async () => {}),
  }));

  return { chEvents, telemetryCalls, reserveAdBudgetSlot, releaseAdBudgetSlot, bufferAdImpression };
}

describe("P0 #2: ClickHouse & bufferAdImpressionTelemetry dedup on seen + earn", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/ads/eightHourWindowCap");
    vi.doUnmock("@/lib/admin/marketTelemetryBuffer");
    vi.doUnmock("@/lib/earn/claimPostProcess");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/clickhouse");
    vi.doUnmock("@/lib/impressionBuffer");
  });

  it("/api/seen emits deterministic view event_id and buffers telemetry once; duplicate seen emits neither", async () => {
    const adId = "11111111-1111-4111-8111-111111111101";
    const email = "viewer@test.com";
    const servedAt = Date.now() - 5_000;
    const token = signToken(adId, email, servedAt);
    const expectedEventId = `view_${adId}_${sha256(token).slice(0, 32)}`;

    const fresh = setupSeenRoute({ adId, email, tokenAlreadyBurned: false });
    const { POST } = await import("@/app/api/seen/route");
    const res1 = await POST(
      new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 Android" },
        body: JSON.stringify({ adId, token, servedAt }),
      })
    );
    expect(res1.status).toBe(200);
    expect(fresh.chEvents).toHaveLength(1);
    expect(fresh.chEvents[0]).toMatchObject({
      event_id: expectedEventId,
      ad_id: adId,
      user_email: email,
      interaction_type: "view",
      cost_per_impression: 25,
    });
    expect(fresh.telemetryCalls).toHaveLength(1);
    expect(fresh.telemetryCalls[0]).toEqual([adId, email, 20, 0, 1, 0]);

    vi.resetModules();
    const dup = setupSeenRoute({ adId, email, tokenAlreadyBurned: true });
    const { POST: PostDup } = await import("@/app/api/seen/route");
    const res2 = await PostDup(
      new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adId, token, servedAt }),
      })
    );
    const json2 = await res2.json();
    expect(json2.duplicate).toBe(true);
    expect(dup.chEvents).toHaveLength(0);
    expect(dup.telemetryCalls).toHaveLength(0);
  });

  it("seen followed by earn (progressAlreadyCounted=true) emits earn_claim instead of duplicate view and avoids double-counting views/focus while preserving earnedDelta", async () => {
    const adId = "11111111-1111-4111-8111-111111111102";
    const email = "viewer@test.com";
    const servedAt = Date.now() - 25_000;
    const token = signToken(adId, email, servedAt);
    const tokenHash = sha256(token);

    // Step 1: /api/seen
    const seen = setupSeenRoute({ adId, email });
    const { POST: SeenPost } = await import("@/app/api/seen/route");
    const seenRes = await SeenPost(
      new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adId, token, servedAt }),
      })
    );
    expect(seenRes.status).toBe(200);

    // Step 2: /api/earn with progressAlreadyCounted=true
    vi.resetModules();
    const earn = setupClaimProcessorMocks();
    const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
    const out = await processEarnClaim({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId,
      emailKey: email,
      rawCpi: 25,
      bonusSeconds: 5,
      attentionSharePercent: 0.574,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: { monetized: "true", monetization_clicks: 510, mutuals: [] },
      adDetail: { id: adId, user_email: "owner@test.com", user_frequency_cap: 3, campaign_days: 1 },
      progressAlreadyCounted: true,
      tokenHash,
    });

    expect(out.errorResponse).toBeUndefined();
    expect(out.earnedRateNumber).toBe(12.3);

    const allChEvents = [...seen.chEvents, ...earn.chEvents];
    const viewEvents = allChEvents.filter((e) => e.interaction_type === "view");
    const earnClaimEvents = allChEvents.filter((e) => e.interaction_type === "earn_claim");
    expect(viewEvents).toHaveLength(1);
    expect(viewEvents[0].event_id).toBe(`view_${adId}_${tokenHash.slice(0, 32)}`);
    expect(earnClaimEvents).toHaveLength(1);
    expect(earnClaimEvents[0].event_id).toBe(`earn_${adId}_${tokenHash.slice(0, 32)}`);
    expect(earnClaimEvents[0].cost_per_impression).toBe(0);

    const allTelemetry = [...seen.telemetryCalls, ...earn.telemetryCalls];
    const totalFocus = allTelemetry.reduce((sum, args) => sum + Number(args[2] || 0), 0);
    const totalEarned = allTelemetry.reduce((sum, args) => sum + Number(args[3] || 0), 0);
    const totalViews = allTelemetry.reduce((sum, args) => sum + Number(args[4] || 0), 0);
    expect(totalViews).toBe(1);
    expect(totalFocus).toBe(25); // 20s from /api/seen + (25 - 20 = 5s) from /api/earn
    expect(totalEarned).toBe(12.3);
    expect(earn.telemetryCalls[0]).toEqual([adId, email, 5, 12.3, 0]);
  });

  it("progressAlreadyCounted=true without tokenHash still avoids emitting view or incrementing viewDelta", async () => {
    const adId = "11111111-1111-4111-8111-111111111103";
    const earn = setupClaimProcessorMocks();
    const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
    const out = await processEarnClaim({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId,
      emailKey: "viewer@test.com",
      rawCpi: 25,
      bonusSeconds: 5,
      attentionSharePercent: 0.574,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: { monetized: "true", monetization_clicks: 510, mutuals: [] },
      adDetail: { id: adId, user_email: "owner@test.com", user_frequency_cap: 3, campaign_days: 1 },
      progressAlreadyCounted: true,
    });

    expect(out.errorResponse).toBeUndefined();
    expect(earn.chEvents).toHaveLength(1);
    expect(earn.chEvents[0].interaction_type).toBe("earn_claim");
    expect(earn.chEvents[0].event_id).toBeUndefined();
    expect(earn.chEvents[0].cost_per_impression).toBe(0);
    expect(earn.telemetryCalls).toHaveLength(1);
    expect(earn.telemetryCalls[0]).toEqual([adId, "viewer@test.com", 5, 12.3, 0]);
  });

  it("click/poll followed by earn (progressAlreadyCounted=true, progressBurnedWithoutViewTelemetry=true) emits ClickHouse view once with full telemetry while still skipping budget reservation", async () => {
    const adId = "11111111-1111-4111-8111-111111111106";
    const email = "viewer@test.com";
    const servedAt = Date.now() - 25_000;
    const token = signToken(adId, email, servedAt);
    const tokenHash = sha256(token);

    const earn = setupClaimProcessorMocks();
    const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
    const out = await processEarnClaim({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId,
      emailKey: email,
      rawCpi: 25,
      bonusSeconds: 5,
      attentionSharePercent: 0.574,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: { monetized: "true", monetization_clicks: 510, mutuals: [] },
      adDetail: { id: adId, user_email: "owner@test.com", user_frequency_cap: 3, campaign_days: 1 },
      progressAlreadyCounted: true,
      progressBurnedWithoutViewTelemetry: true,
      tokenHash,
    });

    expect(out.errorResponse).toBeUndefined();
    expect(earn.reserveAdBudgetSlot).not.toHaveBeenCalled();
    expect(earn.bufferAdImpression).not.toHaveBeenCalled();
    expect(earn.chEvents).toHaveLength(1);
    expect(earn.chEvents[0]).toMatchObject({
      event_id: `view_${adId}_${tokenHash.slice(0, 32)}`,
      ad_id: adId,
      user_email: email,
      interaction_type: "view",
      cost_per_impression: 25,
    });
    expect(earn.telemetryCalls).toHaveLength(1);
    expect(earn.telemetryCalls[0]).toEqual([adId, email, 25, 12.3, 1]);
  });

  it("verifyEarnHmacAndDwell detects used:feed_progress_nonview in pipeline and stays safe on legacy 4-entry stubs", async () => {
    const adId = "11111111-1111-4111-8111-111111111107";
    const email = "viewer@test.com";
    const now = Date.now();
    const servedAt = now - 30_000;
    const viewStartedAt = now - 25_000;
    const token = signToken(adId, email, servedAt);
    const viewToken = crypto
      .createHmac("sha256", TEST_SECRET)
      .update(`view:${adId}:${email}:${viewStartedAt}:${servedAt}`)
      .digest("hex");

    const runCheck = async (pipeResults: Array<[Error | null, unknown]>) => {
      vi.resetModules();
      const existsKeys: string[] = [];
      vi.doMock("@/lib/targetingEngine", async () => {
        const actual = await vi.importActual<typeof import("@/lib/targetingEngine")>(
          "@/lib/targetingEngine"
        );
        return {
          ...actual,
          getEarnTokenCandidateSecrets: () => [TEST_SECRET],
          getEarnTokenSecret: () => TEST_SECRET,
        };
      });
      vi.doMock("@/lib/redis", () => ({
        default: {
          pipeline: () => {
            const p: any = {
              get: () => p,
              exists: (k: string) => {
                existsKeys.push(k);
                return p;
              },
              exec: async () => pipeResults,
            };
            return p;
          },
        },
        isRedisReady: () => true,
      }));
      const { verifyEarnHmacAndDwell } = await import("@/lib/earn/pohHmacChecks");
      const out = await verifyEarnHmacAndDwell(
        {
          adId,
          type: "earn",
          emailKey: email,
          rawEmail: email,
          token,
          servedAt,
          viewToken,
          viewStartedAt,
        },
        null
      );
      return { out, existsKeys };
    };

    // Click/Poll burned used:feed_progress + used:feed_progress_nonview
    const nonView = await runCheck([
      [null, null],
      [null, 0],
      [null, 0],
      [null, 1],
      [null, 1],
    ]);
    expect(nonView.existsKeys).toContain(`used:feed_progress_nonview:${sha256(token)}`);
    expect(nonView.out.earlyReturn).toBeUndefined();
    expect(nonView.out.progressAlreadyCounted).toBe(true);
    expect(nonView.out.progressBurnedWithoutViewTelemetry).toBe(true);

    // /api/seen burned used:feed_progress only
    const seenOnly = await runCheck([
      [null, null],
      [null, 0],
      [null, 0],
      [null, 1],
      [null, 0],
    ]);
    expect(seenOnly.out.progressAlreadyCounted).toBe(true);
    expect(seenOnly.out.progressBurnedWithoutViewTelemetry).toBe(false);

    // Legacy 4-entry pipeline mock stays false (rolling-deploy & test-stub safe)
    const legacy = await runCheck([
      [null, null],
      [null, 0],
      [null, 0],
      [null, 1],
    ]);
    expect(legacy.out.progressAlreadyCounted).toBe(true);
    expect(legacy.out.progressBurnedWithoutViewTelemetry).toBe(false);

    // Absent used:feed_progress always keeps progressBurnedWithoutViewTelemetry false
    const fresh = await runCheck([
      [null, null],
      [null, 0],
      [null, 0],
      [null, 0],
      [null, 1],
    ]);
    expect(fresh.out.progressAlreadyCounted).toBe(false);
    expect(fresh.out.progressBurnedWithoutViewTelemetry).toBe(false);
  });

  it("direct earn (progressAlreadyCounted=false) emits ClickHouse view once with the same deterministic event_id as /api/seen and logs full telemetry", async () => {
    const adId = "11111111-1111-4111-8111-111111111104";
    const email = "viewer@test.com";
    const servedAt1 = Date.now() - 25_000;
    const token1 = signToken(adId, email, servedAt1);
    const tokenHash1 = sha256(token1);
    const token2 = signToken(adId, email, servedAt1 + 60_000);
    const tokenHash2 = sha256(token2);

    const earn = setupClaimProcessorMocks();
    const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
    const out = await processEarnClaim({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId,
      emailKey: email,
      rawCpi: 25,
      bonusSeconds: 5,
      attentionSharePercent: 0.574,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: { monetized: "true", monetization_clicks: 510, mutuals: [] },
      adDetail: { id: adId, user_email: "owner@test.com", user_frequency_cap: 3, campaign_days: 1 },
      progressAlreadyCounted: false,
      tokenHash: tokenHash1,
    });

    expect(out.errorResponse).toBeUndefined();
    expect(earn.chEvents).toHaveLength(1);
    expect(earn.chEvents[0]).toMatchObject({
      event_id: `view_${adId}_${tokenHash1.slice(0, 32)}`,
      ad_id: adId,
      user_email: email,
      interaction_type: "view",
      cost_per_impression: 25,
    });
    expect(earn.telemetryCalls).toHaveLength(1);
    expect(earn.telemetryCalls[0]).toEqual([adId, email, 25, 12.3, 1]);

    // Different feed token (legitimate retargeted view) produces a distinct event_id
    vi.resetModules();
    const earn2 = setupClaimProcessorMocks();
    const { processEarnClaim: processEarnClaim2 } = await import("@/lib/earn/claimProcessor");
    await processEarnClaim2({
      request: new NextRequest("http://localhost:3000/api/earn", { method: "POST" }),
      adId,
      emailKey: email,
      rawCpi: 25,
      bonusSeconds: 5,
      attentionSharePercent: 0.574,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: { monetized: "true", monetization_clicks: 510, mutuals: [] },
      adDetail: { id: adId, user_email: "owner@test.com", user_frequency_cap: 3, campaign_days: 1 },
      progressAlreadyCounted: false,
      tokenHash: tokenHash2,
    });
    expect(earn2.chEvents[0].event_id).not.toBe(earn.chEvents[0].event_id);
  });

  it("bufferAdImpressionTelemetry with viewDelta=0 records focus & earned without touching admin_imp_views", async () => {
    vi.doUnmock("@/lib/admin/marketTelemetryBuffer");
    const adId = "11111111-1111-4111-8111-111111111105";
    const hincrbyCalls: Array<[string, string, number]> = [];
    const hincrbyfloatCalls: Array<[string, string, number]> = [];
    const mockPipe = {
      hincrby: (k: string, f: string, v: number) => {
        hincrbyCalls.push([k, f, v]);
        return mockPipe;
      },
      hincrbyfloat: (k: string, f: string, v: number) => {
        hincrbyfloatCalls.push([k, f, v]);
        return mockPipe;
      },
      exec: async () => [],
    };
    vi.doMock("@/lib/redis", () => ({
      default: { pipeline: () => mockPipe },
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));

    const { bufferAdImpressionTelemetry } = await import("@/lib/admin/marketTelemetryBuffer");
    await bufferAdImpressionTelemetry(adId, "viewer@test.com", 9, 12.3, 0);

    expect(hincrbyCalls.some(([k]) => k.includes("admin_imp_views"))).toBe(false);
    expect(hincrbyCalls.some(([k, , v]) => k.includes("admin_imp_focus") && v === 9)).toBe(true);
    expect(hincrbyfloatCalls.some(([k, , v]) => k.includes("admin_imp_earned") && v === 12.3)).toBe(
      true
    );
  });

  it("app/api/earn/route.ts forwards tokenHash & progressBurnedWithoutViewTelemetry, click/poll mark non-view burn, and Edge functions stay parity-clean", () => {
    const earnRouteSrc = readRepoFile("app/api/earn/route.ts");
    expect(earnRouteSrc).toContain("tokenHash: securityResult.burnContext?.tokenHash");
    expect(earnRouteSrc).toContain(
      "progressBurnedWithoutViewTelemetry: Boolean(securityResult.progressBurnedWithoutViewTelemetry)"
    );

    const clickRouteSrc = readRepoFile("app/api/campaigns/click/route.ts");
    expect(clickRouteSrc).toContain("used:feed_progress_nonview:");
    expect(clickRouteSrc).toContain("redisConnection.del(progressNonViewKey)");

    const pollHelpersSrc = readRepoFile("app/api/campaigns/poll/vote/pollVoteHelpers.ts");
    expect(pollHelpersSrc).toContain("used:feed_progress_nonview:");
    expect(pollHelpersSrc).toContain("redisConnection.del(progressNonViewKey)");

    const edgeClaimSrc = readRepoFile("supabase/functions/earn-payout/claimProcessor.ts");
    expect(edgeClaimSrc).not.toMatch(/streamImpressionsToClickHouse|bufferAdImpressionTelemetry|admin_imp_views/);
    expect(edgeClaimSrc).toMatch(/if\s*\(\s*budgetSlot\.skipAdCounter\s*&&\s*!paidImpressionAlreadyCounted\s*\)/);

    const edgeSeenClickSrc = readRepoFile("supabase/functions/campaigns-action/engagementSeenClick.ts");
    expect(edgeSeenClickSrc).not.toMatch(/streamImpressionsToClickHouse|bufferAdImpressionTelemetry|admin_imp_views/);

    const edgePollSrc = readRepoFile("supabase/functions/campaigns-action/engagementPollVote.ts");
    expect(edgePollSrc).not.toMatch(/streamImpressionsToClickHouse|bufferAdImpressionTelemetry|admin_imp_views/);
  });

  it("ClickHouse SQL schemas (004 & 005) and lib/clickhouse.ts exclude earn_claim from views and define retry-proof uniqExactStateIf dedup MV", () => {
    const chLibSrc = readRepoFile("lib/clickhouse.ts");
    expect(chLibSrc).toMatch(/ROLLUP_VIEW_INTERACTION_TYPES_SQL\s*=\s*\n?\s*"lower\(interaction_type\) IN \('view', 'seen', 'impression', 'earn_view', 'mutual_view', 'mutual_impression'\)"/);

    const sql004Raw = readRepoFile("scripts/clickhouse/004_ad_daily_stats_mv.sql");
    expect(sql004Raw).toContain("005_dedup_ad_daily_stats_views.sql");
    expect(sql004Raw).toContain("earn_claim");
    const sql004 = stripSqlComments(sql004Raw);
    expect(sql004).toMatch(/ENGINE\s*=\s*SummingMergeTree/i);
    expect(sql004).not.toMatch(/'earn_claim'/i);

    const sql005Raw = readRepoFile("scripts/clickhouse/005_dedup_ad_daily_stats_views.sql");
    expect(sql005Raw).toContain("ifNull(d.dedup_views, 0)");
    const sql005 = stripSqlComments(sql005Raw);
    expect(sql005).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+default\.ad_daily_stats_dedup/i);
    expect(sql005).toMatch(/ENGINE\s*=\s*AggregatingMergeTree\s*\(\s*\)/i);
    expect(sql005).toMatch(/ORDER\s+BY\s*\(\s*ad_id,\s*event_date\s*\)/i);
    expect(sql005).toMatch(/CREATE\s+MATERIALIZED\s+VIEW\s+IF\s+NOT\s+EXISTS\s+default\.ad_daily_stats_dedup_impressions_mv/i);
    expect(sql005).toMatch(/uniqExactStateIf\s*\(\s*event_id,\s*lower\(interaction_type\)\s+IN\s*\(\s*'view'/i);
    expect(sql005).toMatch(/uniqExactStateIf\s*\(\s*event_id,\s*lower\(interaction_type\)\s+IN\s*\(\s*'earn_claim'/i);
    expect(sql005).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+default\.schema_migrations/i);
    expect(sql005.indexOf("CREATE TABLE IF NOT EXISTS default.schema_migrations")).toBeLessThan(
      sql005.indexOf("INSERT INTO default.schema_migrations")
    );
    expect(sql005).toContain("005_dedup_ad_daily_stats_views");
  });
});
