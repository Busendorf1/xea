import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MODERATION_BOOST_FREEZE_THRESHOLD,
  ACTIVE_MODERATION_REPORT_STATUSES,
  ESCALATED_REPORT_STATUSES,
  aggregateModerationReportsByAd,
  evaluateBoostModerationHold,
  isBoostFrozenByReports,
  getModerationFreezeMessage,
} from "../ads/moderationConstants";
import {
  MODERATION_BOOST_FREEZE_THRESHOLD as EDGE_THRESHOLD,
  ACTIVE_MODERATION_REPORT_STATUSES as EDGE_ACTIVE_STATUSES,
  ESCALATED_REPORT_STATUSES as EDGE_ESCALATED_STATUSES,
  aggregateModerationReportsByAdEdge,
  evaluateBoostModerationHoldEdge,
} from "../../supabase/functions/_shared/moderation";
import { getBoostUnavailableReason } from "../../components/MyAds/adUtils";

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {}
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
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/moderation.ts" || specifier === "./moderation.ts") {
      return loadEdgeModule("supabase/functions/_shared/moderation.ts");
    }
    if (specifier === "../_shared/userIdResolver.ts" || specifier === "./userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/bufferShards.ts" || specifier === "./bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts");
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    ...(mocks.env || {}),
  };

  const denoStub = { env: { get: (k: string) => envMap[k] } };
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

function makeChain(result: { data?: any; error?: any; count?: number | null } = { data: null, error: null }) {
  const chain: any = {
    select: () => chain,
    eq: () => chain,
    in: () => chain,
    is: () => chain,
    gte: () => chain,
    order: () => chain,
    limit: async () => result,
    maybeSingle: async () => result,
    update: () => chain,
    insert: async () => result,
    upsert: async () => result,
    delete: () => chain,
    then: (onFulfilled: any, onRejected: any) => Promise.resolve(result).then(onFulfilled, onRejected),
  };
  return chain;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("Rec #11 (P1 #3): Unified moderation freeze thresholds & 8h protection copy", () => {
  it("keeps Web and Edge moderation constants in exact parity (threshold = 3)", () => {
    expect(MODERATION_BOOST_FREEZE_THRESHOLD).toBe(3);
    expect(EDGE_THRESHOLD).toBe(3);
    expect([...EDGE_ESCALATED_STATUSES]).toEqual([...ESCALATED_REPORT_STATUSES]);
    expect([...EDGE_ACTIVE_STATUSES]).toEqual([...ACTIVE_MODERATION_REPORT_STATUSES]);
  });

  it("allows boosts below 3 distinct pending reporters and treats duplicate reports from 1 reporter as 1", () => {
    const oneReporter = [{ id: "r1", status: "pending", reporter_email: "a@paayh.com" }];
    const twoReporters = [
      { id: "r1", status: "pending", reporter_email: "a@paayh.com" },
      { id: "r2", status: "pending", reporter_email: "b@paayh.com" },
    ];
    const sameReporterThreeTimes = [
      { id: "r1", status: "pending", reporter_email: "Troll@Paayh.com" },
      { id: "r2", status: "pending", reporter_email: "troll@paayh.com " },
      { id: "r3", status: "pending", reporter_email: "  troll@paayh.com" },
    ];
    const dismissedAndTwoPending = [
      { id: "d1", status: "dismissed", reporter_email: "x@paayh.com" },
      { id: "d2", status: "dismissed", reporter_email: "y@paayh.com" },
      { id: "p1", status: "pending", reporter_email: "a@paayh.com" },
      { id: "p2", status: "pending", reporter_email: "b@paayh.com" },
    ];

    for (const rows of [oneReporter, twoReporters, sameReporterThreeTimes, dismissedAndTwoPending]) {
      expect(evaluateBoostModerationHold(rows).hasActiveReports).toBe(false);
      expect(evaluateBoostModerationHoldEdge(rows).hasActiveReports).toBe(false);
    }

    expect(evaluateBoostModerationHold(sameReporterThreeTimes).distinctPendingReporters).toBe(1);
    expect(evaluateBoostModerationHoldEdge(sameReporterThreeTimes).distinctPendingReporters).toBe(1);
    expect(evaluateBoostModerationHold(dismissedAndTwoPending).distinctPendingReporters).toBe(2);
    expect(evaluateBoostModerationHoldEdge(dismissedAndTwoPending).distinctPendingReporters).toBe(2);
  });

  it("blocks boosts at >= 3 distinct pending reporters or any escalated moderation status", () => {
    const threeDistinct = [
      { id: "r1", status: "pending", reporter_email: "u1@paayh.com" },
      { id: "r2", status: "pending", reporter_email: "u2@paayh.com" },
      { id: "r3", status: "pending", reporter_email: "u3@paayh.com" },
    ];
    expect(evaluateBoostModerationHold(threeDistinct)).toMatchObject({
      hasActiveReports: true,
      hasEscalatedReport: false,
      distinctPendingReporters: 3,
      threshold: 3,
    });
    expect(evaluateBoostModerationHoldEdge(threeDistinct)).toMatchObject({
      hasActiveReports: true,
      hasEscalatedReport: false,
      distinctPendingReporters: 3,
      threshold: 3,
    });

    for (const status of ESCALATED_REPORT_STATUSES) {
      const escalated = [{ id: "e1", status, reporter_email: "mod@paayh.com" }];
      expect(evaluateBoostModerationHold(escalated)).toMatchObject({
        hasActiveReports: true,
        hasEscalatedReport: true,
      });
      expect(evaluateBoostModerationHoldEdge(escalated)).toMatchObject({
        hasActiveReports: true,
        hasEscalatedReport: true,
      });
    }
  });

  it("aggregates reportsMap as distinct pending reporters with zero PII and separate escalatedReportsMap", () => {
    const rows = [
      { id: "1", ad_id: "ad-1", status: "pending", reporter_email: "dup@paayh.com" },
      { id: "2", ad_id: "ad-1", status: "pending", reporter_email: "DUP@paayh.com " },
      { id: "3", ad_id: "ad-1", status: "pending", reporter_email: "second@paayh.com" },
      { id: "4", ad_id: "ad-1", status: "dismissed", reporter_email: "dismissed@paayh.com" },
      { id: "5", ad_id: "ad-2", status: "action_taken", reporter_email: "mod@paayh.com" },
      { id: "6", ad_id: "ad-3", status: "dismissed", reporter_email: "only-dismissed@paayh.com" },
    ];

    const webAgg = aggregateModerationReportsByAd(rows);
    const edgeAgg = aggregateModerationReportsByAdEdge(rows);

    expect(webAgg).toEqual({
      reportsMap: { "ad-1": 2 },
      escalatedReportsMap: { "ad-2": true },
    });
    expect(edgeAgg).toEqual(webAgg);

    const serialized = JSON.stringify(webAgg);
    expect(serialized).not.toContain("@paayh.com");
    expect(serialized).not.toContain("reporter");
  });

  it("Web resolveBoostTargetAndContext allows 1, 2, or duplicate-1 pending reporters and blocks at >= 3", async () => {
    let reportRows: Array<{ id: string; status: string; reporter_email: string }> = [];
    vi.doMock("@/lib/redis", () => ({ default: {}, isRedisReady: () => false }));
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === "addsactive") {
          return makeChain({
            data: { id: "ad-w1", user_email: "owner@paayh.com", is_paused: false, impressions: 100 },
            error: null,
          });
        }
        if (table === "ad_reports") {
          return makeChain({ data: reportRows, error: null });
        }
        if (table === "users") {
          return makeChain({ data: { country: "Nigeria", wallet_pin_hash: "h" }, error: null });
        }
        return makeChain({ data: null, error: null });
      }),
    };
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));

    const { resolveBoostTargetAndContext } = await import("../ads/boostHelpers");

    reportRows = [{ id: "r1", status: "pending", reporter_email: "a@paayh.com" }];
    expect((await resolveBoostTargetAndContext("ad-w1", "owner@paayh.com")).hasActiveReports).toBe(false);

    reportRows = [
      { id: "r1", status: "pending", reporter_email: "a@paayh.com" },
      { id: "r2", status: "pending", reporter_email: "b@paayh.com" },
    ];
    expect((await resolveBoostTargetAndContext("ad-w1", "owner@paayh.com")).hasActiveReports).toBe(false);

    reportRows = [
      { id: "r1", status: "pending", reporter_email: "dup@paayh.com" },
      { id: "r2", status: "pending", reporter_email: "DUP@paayh.com" },
      { id: "r3", status: "pending", reporter_email: "dup@paayh.com" },
    ];
    const dupRes = await resolveBoostTargetAndContext("ad-w1", "owner@paayh.com");
    expect(dupRes.hasActiveReports).toBe(false);
    expect(dupRes.distinctPendingReporters).toBe(1);

    reportRows = [
      { id: "r1", status: "pending", reporter_email: "a@paayh.com" },
      { id: "r2", status: "pending", reporter_email: "b@paayh.com" },
      { id: "r3", status: "pending", reporter_email: "c@paayh.com" },
    ];
    const threeRes = await resolveBoostTargetAndContext("ad-w1", "owner@paayh.com");
    expect(threeRes.hasActiveReports).toBe(true);
    expect(threeRes.distinctPendingReporters).toBe(3);
  });

  it("Edge handleBoostCampaignOrHighlight allows 1, 2, or 3 duplicate reports from 1 reporter, and blocks >= 3 distinct or escalated with 403", async () => {
    let reportRows: Array<{ id: string; status: string; reporter_email: string }> = [];

    const makeError = (message: string, status: number, extra: Record<string, unknown> = {}) =>
      new Response(JSON.stringify({ error: message, ...extra }), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    const makeJson = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    const buildBoostPlan = vi.fn(async () => ({
      ok: true,
      totalCost: 1500,
      effectiveCostPerUnit: 15,
      addImpNum: 100,
      addDays: 0,
      updateFields: { impressions: 200 },
    }));

    const boostMod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
      moduleExports: {
        "../_shared/cors.ts": {
          errorResponse: makeError,
          isAdminEmail: () => false,
          jsonResponse: makeJson,
        },
        "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: vi.fn() },
        "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: vi.fn() },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
          invalidateAdBudgetCacheEdge: vi.fn(async () => {}),
          invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
          invalidateUserCampaignsCacheEdge: vi.fn(async () => {}),
          syncBiddedAdActivationEdge: vi.fn(async () => ({ synced: false, industry: "individual", bidPrice: 0 })),
        },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
        "../_shared/paymentActivation.ts": {
          deductWalletAtomic: vi.fn(async () => ({ success: true, newBalance: 5000 })),
          refundWalletAtomic: vi.fn(async () => ({ success: true })),
        },
        "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
        "../_shared/rateLimit.ts": {
          upstashPipeline: vi.fn(async () => [{ result: "OK" }]),
        },
        "../_shared/securityControls.ts": {
          checkEdgeFinancialSecurityGuards: vi.fn(async () => ({ allowed: true, statusCode: 200 })),
          checkEdgeRedisSecurityHold: vi.fn(async () => ({ held: false })),
        },
        "../_shared/urlValidation.ts": { validateSafeUrl: vi.fn() },
        "../_shared/walletPin.ts": {
          verifyTransactionPinEdge: vi.fn(async () => ({ valid: true, statusCode: 200 })),
        },
        "./analytics.ts": {
          buildEdgeCampaignAnalyticsPayload: vi.fn(),
          computeAdSpendMetricsEdge: vi.fn(),
        },
        "./engagementPollVote.ts": {
          normalizePollCountsEdge: () => [],
          normalizePollOptionsEdge: () => [],
        },
        "./manageBoostPlan.ts": { buildBoostPlan },
      },
    });

    const supabase = {
      from: (table: string) => {
        if (table === "addsactive") {
          return makeChain({
            data: { id: "ad-edge-1", user_email: "owner@paayh.com", is_paused: false, admin_statement: "" },
            error: null,
          });
        }
        if (table === "ad_reports") {
          return makeChain({ data: reportRows, error: null });
        }
        if (table === "deactivated_users") {
          return makeChain({ data: null, error: null });
        }
        if (table === "users") {
          return makeChain({ data: { id: "u-1", security_hold_until: null }, error: null });
        }
        return makeChain({ data: null, error: null });
      },
    };

    const runBoost = () =>
      (
        boostMod.handleBoostCampaignOrHighlight as (
          sb: unknown,
          email: string,
          action: string,
          body: Record<string, unknown>
        ) => Promise<Response>
      )(supabase, "owner@paayh.com", "boost_ad", {
        adId: "ad-edge-1",
        paymentMethod: "wallet",
        pin: "1234",
      });

    // 1 pending reporter -> ALLOWED
    reportRows = [{ id: "r1", status: "pending", reporter_email: "one@paayh.com" }];
    expect((await runBoost()).status).toBe(200);

    // 2 distinct pending reporters -> ALLOWED
    reportRows = [
      { id: "r1", status: "pending", reporter_email: "one@paayh.com" },
      { id: "r2", status: "pending", reporter_email: "two@paayh.com" },
    ];
    expect((await runBoost()).status).toBe(200);

    // 1 single reporter submitting 3 duplicate pending reports -> ALLOWED (distinct = 1 < 3)
    reportRows = [
      { id: "r1", status: "pending", reporter_email: "spammer@paayh.com" },
      { id: "r2", status: "pending", reporter_email: "SPAMMER@paayh.com" },
      { id: "r3", status: "pending", reporter_email: "spammer@paayh.com " },
    ];
    expect((await runBoost()).status).toBe(200);

    // 3 distinct pending reporters -> BLOCKED with 403
    reportRows = [
      { id: "r1", status: "pending", reporter_email: "one@paayh.com" },
      { id: "r2", status: "pending", reporter_email: "two@paayh.com" },
      { id: "r3", status: "pending", reporter_email: "three@paayh.com" },
    ];
    const blocked3 = await runBoost();
    expect(blocked3.status).toBe(403);
    expect((await blocked3.json()).error).toContain("3 distinct viewer reports");

    // 1 escalated report -> BLOCKED with 403
    reportRows = [{ id: "e1", status: "action_taken", reporter_email: "mod@paayh.com" }];
    const blockedEsc = await runBoost();
    expect(blockedEsc.status).toBe(403);
    expect((await blockedEsc.json()).error).toContain("escalated moderation hold");
  });

  it("Edge handleListCampaigns fallback returns distinct pending reportsMap & escalatedReportsMap without PII", async () => {
    const makeError = (message: string, status: number) =>
      new Response(JSON.stringify({ error: message }), { status });
    const makeJson = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status });

    const boostMod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
      moduleExports: {
        "../_shared/cors.ts": {
          errorResponse: makeError,
          isAdminEmail: () => false,
          jsonResponse: makeJson,
        },
        "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: vi.fn(async () => null) },
        "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: vi.fn(async () => null) },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(),
          invalidateHighlightsPoolCacheEdge: vi.fn(),
          invalidateUserCampaignsCacheEdge: vi.fn(),
          syncBiddedAdActivationEdge: vi.fn(),
        },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
        "../_shared/paymentActivation.ts": { deductWalletAtomic: vi.fn(), refundWalletAtomic: vi.fn() },
        "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
        "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
        "../_shared/securityControls.ts": {
          checkEdgeFinancialSecurityGuards: vi.fn(),
          checkEdgeRedisSecurityHold: vi.fn(async () => ({ held: false })),
        },
        "../_shared/urlValidation.ts": { validateSafeUrl: vi.fn() },
        "../_shared/walletPin.ts": { verifyTransactionPinEdge: vi.fn() },
        "./analytics.ts": {
          buildEdgeCampaignAnalyticsPayload: vi.fn(async () => ({
            analyticsSeries: [],
            analyticsSummary: {},
            adAnalyticsMap: {},
          })),
          computeAdSpendMetricsEdge: () => ({ total_spend: 0, effective_cpc: null, total_clicks: 0, ctr: 0 }),
        },
        "./engagementPollVote.ts": {
          normalizePollCountsEdge: () => [],
          normalizePollOptionsEdge: () => [],
        },
        "./manageBoostPlan.ts": { buildBoostPlan: vi.fn() },
      },
    });

    const supabase = {
      rpc: vi.fn(async () => ({ data: null, error: { message: "rpc_unavailable" } })),
      from: (table: string) => {
        if (table === "addsactive") {
          return makeChain({
            data: [
              { id: "ad-a", user_email: "owner@paayh.com", impressions: 100, impression_count: 10 },
              { id: "ad-b", user_email: "owner@paayh.com", impressions: 100, impression_count: 10 },
            ],
            error: null,
          });
        }
        if (table === "ad_reports") {
          return makeChain({
            data: [
              { id: "1", ad_id: "ad-a", status: "pending", reporter_email: "secret1@paayh.com" },
              { id: "2", ad_id: "ad-a", status: "pending", reporter_email: "SECRET1@paayh.com" },
              { id: "3", ad_id: "ad-a", status: "pending", reporter_email: "secret2@paayh.com" },
              { id: "4", ad_id: "ad-b", status: "suspended", reporter_email: "mod@paayh.com" },
            ],
            error: null,
          });
        }
        return makeChain({ data: [], error: null, count: 0 });
      },
    };

    const res = await (
      boostMod.handleListCampaigns as (sb: unknown, email: string) => Promise<Response>
    )(supabase, "owner@paayh.com");
    const json = await res.json();
    expect(json.reportsMap).toEqual({ "ad-a": 2 });
    expect(json.escalatedReportsMap).toEqual({ "ad-b": true });
    expect(JSON.stringify(json.reportsMap)).not.toContain("secret");
  });

  it("Edge paymentValidation card boost check matches >= 3 distinct pending reporter rule", async () => {
    let reportRows: Array<{ id: string; status: string; reporter_email: string }> = [];
    const valMod = loadEdgeModule("supabase/functions/_shared/paymentValidation.ts", {
      moduleExports: {
        "./adCapacity.ts": {
          assessAdDeliveryCapacityEdge: async () => ({ canPublish: true, allowed: true, availability: "available" }),
          isConcreteTargetingValue: () => false,
        },
        "./adPricing.ts": {
          computeHighlightTierDailyNgnEdge: () => 1000,
          convertUsdToNgnEdge: (x: number) => x * 1500,
          getCanonicalHighlightFloorRateNgnEdge: () => 1000,
          getLocalizedAdFloorRateEdge: () => 15,
          getLocalizedHighlightFloorRateEdge: () => 1000,
          getUserCurrencyEdge: () => "NGN",
          resolveUserPricingCountryEdge: async () => "Nigeria",
          validateAndComputeAdPricingEdge: () => ({ valid: true, canonicalTotalCostNgn: 1500 }),
          MIN_AD_ATTENTIONS_EDGE: 100,
        },
        "./cors.ts": {
          isAdminEmail: () => false,
        },
      },
    });

    const supabase = {
      from: (table: string) => {
        if (table === "addsactive") {
          return makeChain({
            data: {
              id: "ad-card-1",
              user_email: "owner@paayh.com",
              is_paused: false,
              ad_type: "individual",
              impressions: 100,
              impression_count: 10,
              cost_per_impression: 15,
              campaign_days: 5,
            },
            error: null,
          });
        }
        if (table === "ad_reports") {
          return makeChain({ data: reportRows, error: null });
        }
        if (table === "users") {
          return makeChain({ data: { country: "Nigeria" }, error: null });
        }
        return makeChain({ data: null, error: null });
      },
    };

    const validatePayableResource = valMod.validatePayableResource as (
      sb: unknown,
      params: { payType: string; userEmail: string; metadata?: Record<string, unknown>; requestedAmount?: number },
    ) => Promise<{ valid: boolean; statusCode: number; error?: string }>;

    const runValidate = () =>
      validatePayableResource(supabase, {
        payType: "boost_campaign",
        userEmail: "owner@paayh.com",
        metadata: {
          ad_id: "ad-card-1",
          additional_impressions: 100,
        },
      });

    // 1 and 2 distinct pending reports -> NOT blocked by moderation
    reportRows = [{ id: "1", status: "pending", reporter_email: "a@paayh.com" }];
    expect((await runValidate()).valid).toBe(true);

    reportRows = [
      { id: "1", status: "pending", reporter_email: "a@paayh.com" },
      { id: "2", status: "pending", reporter_email: "b@paayh.com" },
    ];
    expect((await runValidate()).valid).toBe(true);

    // 3 duplicate pending reports from 1 reporter -> NOT blocked (distinct = 1 < 3)
    reportRows = [
      { id: "1", status: "pending", reporter_email: "dup@paayh.com" },
      { id: "2", status: "pending", reporter_email: "DUP@paayh.com" },
      { id: "3", status: "pending", reporter_email: "dup@paayh.com " },
    ];
    expect((await runValidate()).valid).toBe(true);

    // 3 distinct pending reporters -> BLOCKED with 400
    reportRows = [
      { id: "1", status: "pending", reporter_email: "a@paayh.com" },
      { id: "2", status: "pending", reporter_email: "b@paayh.com" },
      { id: "3", status: "pending", reporter_email: "c@paayh.com" },
    ];
    const blocked3 = await runValidate();
    expect(blocked3.valid).toBe(false);
    expect(blocked3.statusCode).toBe(400);
    expect(String(blocked3.error || "")).toContain("3 distinct viewer reports");

    // 1 escalated report -> BLOCKED with 400
    reportRows = [{ id: "e1", status: "action_taken", reporter_email: "mod@paayh.com" }];
    const blockedEsc = await runValidate();
    expect(blockedEsc.valid).toBe(false);
    expect(blockedEsc.statusCode).toBe(400);
    expect(String(blockedEsc.error || "")).toContain("escalated moderation hold");
  });

  it("Web UI getBoostUnavailableReason returns null below 3 reports and freezes at >= 3 or escalated", () => {
    const liveAd: any = {
      id: "ad-ui-1",
      ad_content: "Test",
      impressions: 100,
      campaign_days: 5,
      completed_at: null,
      is_paused: false,
      payment_status: "paid",
      status: "active",
    };

    expect(isBoostFrozenByReports(0, false)).toBe(false);
    expect(isBoostFrozenByReports(1, false)).toBe(false);
    expect(isBoostFrozenByReports(2, false)).toBe(false);
    expect(isBoostFrozenByReports(3, false)).toBe(true);
    expect(isBoostFrozenByReports(1, true)).toBe(true);

    expect(getBoostUnavailableReason(liveAd, 0)).toBeNull();
    expect(getBoostUnavailableReason(liveAd, 1)).toBeNull();
    expect(getBoostUnavailableReason(liveAd, 2)).toBeNull();
    expect(getBoostUnavailableReason(liveAd, 3)).toBe(getModerationFreezeMessage(3, false));
    expect(getBoostUnavailableReason(liveAd, 5)).toBe(getModerationFreezeMessage(5, false));
    expect(getBoostUnavailableReason(liveAd, 0, true)).toBe(getModerationFreezeMessage(0, true));
  });

  it("SQL migration 20261225080000 updates get_campaign_moderation_counts with distinct pending reporters & escalatedReportsMap", () => {
    const sqlPath = path.join(
      process.cwd(),
      "supabase/migrations/20261225080000_unify_moderation_boost_freeze_rec11.sql"
    );
    const sql = fs.readFileSync(sqlPath, "utf8");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.get_campaign_moderation_counts");
    expect(sql).toContain("COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(reporter_email)), ''), id::TEXT))");
    expect(sql).toContain("LOWER(TRIM(COALESCE(status, ''))) = 'pending'");
    expect(sql).toContain("'escalatedReportsMap'");
    expect(sql).toContain("SET statement_timeout = '5s'");
    expect(sql).toContain("SET lock_timeout = '2s'");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.get_campaign_moderation_counts(UUID[])");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.get_campaign_moderation_counts(UUID[]) TO service_role");
  });

  it("contains zero contradictory 'without the 8h' UI copy in Web components/ or app/", () => {
    const scanDirs = ["components", "app"];
    const offending: string[] = [];

    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(tsx?|jsx?)$/.test(entry.name)) {
          const content = fs.readFileSync(full, "utf8");
          const lines = content.split(/\r?\n/);
          const hasNonCommentMatch = lines.some((line) => {
            const trimmed = line.trim();
            if (trimmed.startsWith("//") || trimmed.startsWith("*")) return false;
            return /without the 8h/i.test(line);
          });
          if (hasNonCommentMatch) {
            offending.push(path.relative(process.cwd(), full));
          }
        }
      }
    };

    for (const rel of scanDirs) {
      walk(path.join(process.cwd(), rel));
    }
    expect(offending).toEqual([]);

    for (const file of [
      "components/MyAds/page.tsx",
      "components/MyAds/CampaignSpecsDrawer.tsx",
      "components/AdminDashboardClient/AdminLayoutAndCampaignTabs.tsx",
    ]) {
      const src = fs.readFileSync(path.join(process.cwd(), file), "utf8");
      expect(src).toContain("standard 8h protection cap");
    }
  });

  it("raises ad_reports query limit to 500 across Web, Edge boost, and Edge paymentValidation and fixes escalated UI label precedence", async () => {
    const rowsPast20 = Array.from({ length: 22 }, (_, i) => ({
      id: `dup-${i}`,
      status: "pending",
      reporter_email: "spammer@paayh.com",
    }));
    rowsPast20.push({
      id: "esc-22",
      status: "action_taken",
      reporter_email: "mod-trigger@paayh.com",
    });

    const threeReportersPast20 = Array.from({ length: 20 }, (_, i) => ({
      id: `dup2-${i}`,
      status: "pending",
      reporter_email: i % 2 === 0 ? "r1@paayh.com" : "r2@paayh.com",
    }));
    threeReportersPast20.push({
      id: "r3-20",
      status: "pending",
      reporter_email: "r3@paayh.com",
    });

    const makeLimitAwareChain = (rows: any[], seenLimits: number[]) => {
      const chain: any = {
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        is: () => chain,
        gte: () => chain,
        order: () => chain,
        limit: async (n: number) => {
          seenLimits.push(n);
          return { data: rows.slice(0, n), error: null };
        },
        maybeSingle: async () => ({
          data: { id: "ad-limit-1", user_email: "owner@paayh.com", status: "active", is_paused: false, admin_statement: "" },
          error: null,
        }),
        then: (onFulfilled: any, onRejected: any) => Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected),
      };
      return chain;
    };

    // 1. Web resolveBoostTargetAndContext sees escalated row at index 22
    const webLimits: number[] = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) =>
          table === "ad_reports"
            ? makeLimitAwareChain(rowsPast20, webLimits)
            : makeChain(
                table === "addsactive"
                  ? { data: { id: "ad-limit-1", user_email: "owner@paayh.com", status: "active", is_paused: false, admin_statement: "" }, error: null }
                  : { data: null, error: null }
              ),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null) },
      isRedisReady: () => false,
    }));
    const { resolveBoostTargetAndContext } = await import("../ads/boostHelpers");
    const webCtx = await resolveBoostTargetAndContext("ad-limit-1", "owner@paayh.com");
    expect(webLimits).toEqual([500]);
    expect(webCtx.hasActiveReports).toBe(true);
    expect(webCtx.hasEscalatedReport).toBe(true);

    // 2. Edge handleBoostCampaignOrHighlight sees escalated row at index 22
    const edgeLimits: number[] = [];
    const manageMod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
      moduleExports: {
        "../_shared/cors.ts": {
          errorResponse: (error: string, status: number) => new Response(JSON.stringify({ error }), { status }),
          isAdminEmail: () => false,
          jsonResponse: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status }),
        },
        "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: vi.fn() },
        "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: vi.fn() },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
          invalidateAdBudgetCacheEdge: vi.fn(async () => {}),
          invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
          invalidateUserCampaignsCacheEdge: vi.fn(async () => {}),
          syncBiddedAdActivationEdge: vi.fn(async () => ({ synced: false, industry: "individual", bidPrice: 0 })),
        },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
        "../_shared/paymentActivation.ts": {
          deductWalletAtomic: vi.fn(async () => ({ success: true, newBalance: 5000 })),
          refundWalletAtomic: vi.fn(async () => ({ success: true })),
        },
        "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
        "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => [{ result: "OK" }]) },
        "../_shared/securityControls.ts": {
          checkEdgeFinancialSecurityGuards: vi.fn(async () => ({ allowed: true, statusCode: 200 })),
          checkEdgeRedisSecurityHold: vi.fn(async () => ({ held: false })),
        },
        "../_shared/urlValidation.ts": { validateSafeUrl: vi.fn() },
        "../_shared/walletPin.ts": {
          verifyTransactionPinEdge: vi.fn(async () => ({ valid: true, statusCode: 200 })),
        },
        "./analytics.ts": {
          buildEdgeCampaignAnalyticsPayload: vi.fn(),
          computeAdSpendMetricsEdge: vi.fn(),
        },
        "./engagementPollVote.ts": {
          normalizePollCountsEdge: () => [],
          normalizePollOptionsEdge: () => [],
        },
        "./manageBoostPlan.ts": { buildBoostPlan: async () => ({ ok: true, plan: {} }) },
      },
    });
    const edgeSb = {
      from: (table: string) =>
        table === "ad_reports"
          ? makeLimitAwareChain(rowsPast20, edgeLimits)
          : makeChain(
              table === "addsactive"
                ? {
                    data: {
                      id: "ad-limit-1",
                      user_email: "owner@paayh.com",
                      status: "active",
                      is_paused: false,
                      admin_statement: "",
                      ad_type: "individual",
                      impressions: 1000,
                      impression_count: 100,
                      campaign_days: 7,
                    },
                    error: null,
                  }
                : { data: null, error: null }
            ),
    };
    const edgeRes = await (
      manageMod.handleBoostCampaignOrHighlight as (
        sb: unknown,
        email: string,
        action: string,
        body: Record<string, unknown>
      ) => Promise<Response>
    )(edgeSb, "owner@paayh.com", "boost_ad", {
      adId: "ad-limit-1",
      additionalImpressions: 100,
      paymentMethod: "wallet",
    });
    expect(edgeLimits).toEqual([500]);
    expect(edgeRes.status).toBe(403);
    expect((await edgeRes.json()).error).toMatch(/escalated moderation hold/i);

    // 3. Edge paymentValidation.validatePayableResource sees 3rd distinct pending reporter at index 20
    const payLimits: number[] = [];
    const payMod = loadEdgeModule("supabase/functions/_shared/paymentValidation.ts", {
      moduleExports: {
        "./adCapacity.ts": {
          assessAdDeliveryCapacityEdge: async () => ({ telemetryAvailable: false, allowed: true }),
          isConcreteTargetingValue: () => false,
        },
        "./cors.ts": { isAdminEmail: () => false },
        "./adPricing.ts": {
          computeHighlightTierDailyNgnEdge: () => 0,
          convertUsdToNgnEdge: (v: number) => v,
          getCanonicalHighlightFloorRateNgnEdge: () => 0,
          getLocalizedAdFloorRateEdge: () => 10,
          getUserCurrencyEdge: () => "NGN",
          resolveUserPricingCountryEdge: async () => "Nigeria",
          validateAndComputeAdPricingEdge: async () => ({ ok: true }),
        },
      },
    });
    const paySb = {
      from: (table: string) =>
        table === "ad_reports"
          ? makeLimitAwareChain(threeReportersPast20, payLimits)
          : makeChain(
              table === "addsactive"
                ? {
                    data: {
                      id: "ad-limit-1",
                      user_email: "owner@paayh.com",
                      status: "active",
                      is_paused: false,
                      admin_statement: "",
                      ad_type: "individual",
                      impressions: 1000,
                      impression_count: 100,
                      campaign_days: 7,
                    },
                    error: null,
                  }
                : { data: null, error: null }
            ),
    };
    const payRes = await (
      payMod.validatePayableResource as (
        sb: unknown,
        params: { payType: string; userEmail: string; metadata?: Record<string, unknown> }
      ) => Promise<{ valid: boolean; statusCode: number; error?: string }>
    )(paySb, {
      payType: "boost_campaign",
      userEmail: "owner@paayh.com",
      metadata: { adId: "ad-limit-1", additionalImpressions: 100 },
    });
    expect(payLimits).toEqual([500]);
    expect(payRes.valid).toBe(false);
    expect(payRes.statusCode).toBe(400);
    expect(payRes.error).toMatch(/3 distinct viewer reports/i);

    // 4. Web UI checks hasEscalatedReport unconditionally before showing `${reportsCount}` frozen copy
    const myAdCardSrc = fs.readFileSync(path.join(process.cwd(), "components/MyAds/MyAdCard.tsx"), "utf8");
    const specsDrawerSrc = fs.readFileSync(path.join(process.cwd(), "components/MyAds/CampaignSpecsDrawer.tsx"), "utf8");
    expect(myAdCardSrc).not.toContain("hasEscalatedReport && reportsCount === 0");
    expect(specsDrawerSrc).not.toContain("hasEscalatedReport && reportsCount === 0");
    expect(myAdCardSrc).toMatch(/hasEscalatedReport\s*\?\s*"Hold Active"/);
    expect(specsDrawerSrc).toContain("Escalated Hold — Boost Frozen");
  });
});
