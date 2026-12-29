import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

function loadRealSharedCompletedAdSnapshot(): Record<string, unknown> {
  const absPath = path.join(process.cwd(), "supabase/functions/_shared/completedAdSnapshot.ts");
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
      throw new Error(`Unexpected import in completedAdSnapshot.ts: ${s}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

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
  moduleExports: Record<string, Record<string, unknown>>,
): Record<string, unknown> {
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
    if (specifier in moduleExports) {
      return moduleExports[specifier];
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return {
        resolveUserIdByEmailEdge: async () => null,
        primeUserIdCacheEdge: () => {},
        evictUserIdCacheEdge: async () => {},
      };
    }
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadRealSharedCompletedAdSnapshot();
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadRealSharedBufferShards();
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const denoStub = {
    env: {
      get: () => "",
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

function createEdgeHarness(options: {
  rpcClaimResult: Record<string, unknown>;
  rpcCommResult?: { data: unknown; error?: unknown };
  rpcCommThrow?: Error;
}) {
  const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
  const enrichedCalls: Array<Record<string, unknown>> = [];

  const supabase = {
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => {
          if (table === "addsactive") {
            return {
              data: {
                id: "ad-comm-1",
                user_email: "advertiser@paayh.com",
                cost_per_impression: 50,
                impressions: 100,
                impression_count: 10,
                is_admin_post: false,
                ad_type: "business",
              },
              error: null,
            };
          }
          if (table === "users") {
            return {
              data: {
                id: "user-1",
                email: "earner@paayh.com",
                balance: 100,
                monetization_clicks: 505,
                monetized: "true",
                has_cancelled_monetization: false,
                attention_worth_score: 0.2,
                atw_tier: "ATW1",
                is_affiliate: false,
                is_career: false,
                mutuals: [],
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
        insert: async () => ({ error: null }),
        update: () => q,
      };
      return q;
    },
    rpc: async (fn: string, params: Record<string, unknown>) => {
      rpcCalls.push({ fn, params });
      if (fn === "claim_ad_earning_atomic") {
        return { data: options.rpcClaimResult, error: null };
      }
      if (fn === "apply_agent_commission_atomic") {
        if (options.rpcCommThrow) throw options.rpcCommThrow;
        return options.rpcCommResult ?? { data: { applied: false, deducted: 0 }, error: null };
      }
      return { data: { success: true }, error: null };
    },
  };

  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  const edgeMod = loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
    "../_shared/botDetection.ts": {
      evaluateEarningVelocity: () => ({ isBotSuspect: false }),
    },
    "../_shared/cors.ts": {
      AFFILIATE_EMAILS: new Set<string>(),
      isAdminEmail: () => false,
      jsonResponse,
    },
    "../_shared/kinematics.ts": {
      evaluateKinematics: () => ({ isHuman: true, botScore: 0, reasons: [] }),
    },
    "../_shared/ledgerSeal.ts": {
      recordLedgerSealEdge: async () => null,
    },
    "../_shared/milestoneNotifications.ts": {
      checkAndInsertEdgeMilestoneNotifications: async () => ({
        monetizationNotified: false,
        atwNotified: false,
      }),
    },
    "../_shared/rateLimit.ts": {
      upstashPipeline: async () => null,
    },
    "../_shared/targetingRank.ts": {
      computeCampaignBroadeningPlanEdge: () => ({
        effectiveUserCap: 1,
        dailyUserCap: 1,
        minSpacingMs: 86_400_000,
      }),
    },
    "./tokenAndArchive.ts": {
      acquireEdgeEarnClaimLockAndPace: async () => ({
        ok: true,
        lockedInRedis: false,
        lockOwner: "owner-1",
      }),
      archiveExhaustedAd: async () => {},
      buildEdgeTelemetryReplayKey: async () => "used:telemetry:earner@paayh.com:000000000000000000000000",
      buildEdgeTelemetryReplayKeys: async () => ({
        primary: "used:telemetry:earner@paayh.com:000000000000000000000000",
        coarse: "",
        extraKeys: [],
      }),
      checkEdgeEarnTokenReplay: async () => ({ ok: true, tokenHash: "hash-1" }),
      commitEdgeEarnTokens: async () => {},
      extractFeedTokenParams: () => ({ token: "tok-1" }),
      releaseEdgeEarnClaimLockAndPace: async () => {},
      verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 20_000 }),
    },
    "./claimGuards.ts": {
      checkPollVoteSatisfiedEdge: async () => true,
      clearEdgePerAdPohRetry: async () => {},
      enrichRpcEarningPaymentMetadata: async (params: Record<string, unknown>) => {
        enrichedCalls.push(params);
      },
      incrementEdgePerAdPohRetry: async () => 1,
      MAX_POH_RETRIES: 2,
      POH_CHALLENGE_TYPES: ["tap", "swipe", "hold"],
      releaseEdgeAdBudgetSlot: async () => {},
      reserveEdgeAdBudgetSlot: async () => ({
        reserved: false,
        exhausted: false,
        skipAdCounter: false,
      }),
    },
    "./claimFallback.ts": {
      executeDirectDbEarnFallback: async () => jsonResponse({ success: false }, 503),
    },
  });

  const handleEarnClaim = edgeMod.handleEarnClaim as (
    sb: typeof supabase,
    adId: string,
    cleanEmail: string,
    requestedEmail: string,
    body: Record<string, unknown>,
  ) => Promise<Response>;

  return { supabase, handleEarnClaim, rpcCalls, enrichedCalls };
}

describe("Recommendation #2: Prevent double agent commission deduction on Edge earn-payout", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Edge skips apply_agent_commission_atomic when rpcResult.agent_commission_applied is true", async () => {
    const { supabase, handleEarnClaim, rpcCalls, enrichedCalls } = createEdgeHarness({
      rpcClaimResult: {
        success: true,
        code: "CLAIMED",
        net_credited: 24.35,
        new_balance: 124.35,
        clicks: 506,
        is_monetized: true,
        monetized: true,
        affiliate_credited: true,
        agent_commission_applied: true,
        transaction_reference: "earn_ref_already_applied",
        earning_metadata: {
          brand_name: "Acme Studio",
          ad_category_label: "Business",
          earning_source_label: "Ad View",
        },
      },
      rpcCommResult: {
        data: {
          applied: true,
          deducted: 0.24,
          net_earner_amount: 24.11,
          earner_new_balance: 124.11,
        },
      },
    });

    const res = await handleEarnClaim(supabase, "ad-comm-1", "earner@paayh.com", "earner@paayh.com", {});
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.amount).toBe(24.35);
    expect(data.net_credited).toBe(24.35);
    expect(data.balance).toBe(124.35);
    expect(rpcCalls.filter((c) => c.fn === "apply_agent_commission_atomic")).toHaveLength(0);
    expect(enrichedCalls).toHaveLength(0);
  });

  it("Edge calls apply_agent_commission_atomic once when agent_commission_applied is omitted (current SQL behavior)", async () => {
    const { supabase, handleEarnClaim, rpcCalls, enrichedCalls } = createEdgeHarness({
      rpcClaimResult: {
        success: true,
        code: "CLAIMED",
        net_credited: 24.6,
        new_balance: 124.6,
        clicks: 506,
        is_monetized: true,
        monetized: true,
        affiliate_credited: true,
        transaction_reference: "earn_ref_needs_comm",
        earning_metadata: {
          brand_name: "Acme Studio",
          ad_category_label: "Business",
          earning_source_label: "Ad View",
        },
      },
      rpcCommResult: {
        data: {
          applied: true,
          deducted: 0.25,
          net_earner_amount: 24.35,
          earner_new_balance: 124.35,
        },
      },
    });

    const res = await handleEarnClaim(supabase, "ad-comm-1", "earner@paayh.com", "earner@paayh.com", {});
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.amount).toBe(24.35);
    expect(data.net_credited).toBe(24.35);
    expect(data.balance).toBe(124.35);
    const commCalls = rpcCalls.filter((c) => c.fn === "apply_agent_commission_atomic");
    expect(commCalls).toHaveLength(1);
    expect(commCalls[0].params).toEqual({
      p_earner_email: "earner@paayh.com",
      p_gross_amount: 24.6,
      p_ad_id: "ad-comm-1",
    });
    expect(enrichedCalls).toHaveLength(1);
    expect(enrichedCalls[0].agentCommissionDeducted).toBe(0.25);
    expect(enrichedCalls[0].netCredited).toBe(24.35);
  });

  it("Edge calls apply_agent_commission_atomic when agent_commission_applied is explicitly false", async () => {
    const { supabase, handleEarnClaim, rpcCalls } = createEdgeHarness({
      rpcClaimResult: {
        success: true,
        net_credited: 30,
        balance: 200,
        clicks: 510,
        is_monetized: true,
        affiliate_credited: true,
        agent_commission_applied: false,
      },
      rpcCommResult: {
        data: {
          applied: true,
          deducted: 0.6,
          net_earner_amount: 29.4,
          earner_new_balance: 199.4,
        },
      },
    });

    const res = await handleEarnClaim(supabase, "ad-comm-1", "earner@paayh.com", "earner@paayh.com", {});
    const data = await res.json();

    expect(data.amount).toBe(29.4);
    expect(data.balance).toBe(199.4);
    expect(rpcCalls.filter((c) => c.fn === "apply_agent_commission_atomic")).toHaveLength(1);
  });

  it("Edge skips apply_agent_commission_atomic for unmonetized or cancelled-monetization results", async () => {
    for (const claimPatch of [
      { is_monetized: false, monetized: false, clicks: 120 },
      { is_monetized: "false", monetized: "false", clicks: 600 },
      { is_monetized: true, monetized: true, has_cancelled_monetization: true, clicks: 600 },
      { is_monetized: true, monetized: true, has_cancelled_monetization: "true", clicks: 600 },
      { is_monetized: false, monetized: true, clicks: 600 },
    ]) {
      const { supabase, handleEarnClaim, rpcCalls } = createEdgeHarness({
        rpcClaimResult: {
          success: true,
          net_credited: 25,
          new_balance: 125,
          affiliate_credited: true,
          ...claimPatch,
        },
      });

      const res = await handleEarnClaim(supabase, "ad-comm-1", "earner@paayh.com", "earner@paayh.com", {});
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(rpcCalls.filter((c) => c.fn === "apply_agent_commission_atomic")).toHaveLength(0);
    }
  });

  it("Edge skips apply_agent_commission_atomic when net_credited is 0 or balance is missing/invalid", async () => {
    for (const claimPatch of [
      { net_credited: 0, new_balance: 30000, is_capped: true },
      { net_credited: 24.6, new_balance: null, balance: null },
      { net_credited: 24.6, new_balance: undefined, balance: undefined },
      { net_credited: 24.6, new_balance: "", balance: "" },
      { net_credited: 24.6, new_balance: "   ", balance: "   " },
      { net_credited: 24.6, new_balance: false, balance: false },
      { net_credited: 24.6, new_balance: true, balance: true },
      { net_credited: 24.6, new_balance: [], balance: [] },
      { net_credited: 24.6, new_balance: Number.POSITIVE_INFINITY, balance: Number.POSITIVE_INFINITY },
      { net_credited: 24.6, new_balance: "not-a-number", balance: "not-a-number" },
    ]) {
      const { supabase, handleEarnClaim, rpcCalls } = createEdgeHarness({
        rpcClaimResult: {
          success: true,
          clicks: 505,
          is_monetized: true,
          monetized: true,
          affiliate_credited: true,
          ...claimPatch,
        },
      });

      const res = await handleEarnClaim(supabase, "ad-comm-1", "earner@paayh.com", "earner@paayh.com", {});
      const data = await res.json();
      expect(data.success).toBe(true);
      expect(rpcCalls.filter((c) => c.fn === "apply_agent_commission_atomic")).toHaveLength(0);
    }
  });

  it("Edge accepts numeric string balance and preserves valid values if commRes returns malformed numbers", async () => {
    const { supabase, handleEarnClaim, rpcCalls, enrichedCalls } = createEdgeHarness({
      rpcClaimResult: {
        success: true,
        net_credited: 24.6,
        new_balance: "124.60",
        clicks: 506,
        is_monetized: "true",
        affiliate_credited: true,
        transaction_reference: "earn_ref_bad_comm_nums",
      },
      rpcCommResult: {
        data: {
          applied: true,
          deducted: "bad",
          net_earner_amount: "",
          earner_new_balance: "   ",
        },
      },
    });

    const res = await handleEarnClaim(supabase, "ad-comm-1", "earner@paayh.com", "earner@paayh.com", {});
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.amount).toBe(24.6);
    expect(data.balance).toBe(124.6);
    expect(rpcCalls.filter((c) => c.fn === "apply_agent_commission_atomic")).toHaveLength(1);
    expect(enrichedCalls).toHaveLength(0);
  });

  it("Edge ignores commRes and logs warning when apply_agent_commission_atomic returns an error", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { supabase, handleEarnClaim, enrichedCalls } = createEdgeHarness({
      rpcClaimResult: {
        success: true,
        net_credited: 24.6,
        new_balance: 124.6,
        clicks: 506,
        is_monetized: true,
        monetized: true,
        affiliate_credited: true,
        transaction_reference: "earn_ref_err",
      },
      rpcCommResult: {
        data: {
          applied: true,
          deducted: 99,
          net_earner_amount: 1,
          earner_new_balance: 1,
        },
        error: { message: "LOCK_TIMEOUT" },
      },
    });

    const res = await handleEarnClaim(supabase, "ad-comm-1", "earner@paayh.com", "earner@paayh.com", {});
    const data = await res.json();

    expect(data.success).toBe(true);
    expect(data.amount).toBe(24.6);
    expect(data.balance).toBe(124.6);
    expect(enrichedCalls).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledWith(
      "apply_agent_commission_atomic RPC error:",
      expect.objectContaining({ message: "LOCK_TIMEOUT" }),
    );
  });

  it("Edge remains non-blocking when apply_agent_commission_atomic throws", async () => {
    const { supabase, handleEarnClaim } = createEdgeHarness({
      rpcClaimResult: {
        success: true,
        net_credited: 24.6,
        new_balance: 124.6,
        clicks: 506,
        is_monetized: true,
        monetized: true,
        affiliate_credited: true,
      },
      rpcCommThrow: new Error("transient network failure"),
    });

    const res = await handleEarnClaim(supabase, "ad-comm-1", "earner@paayh.com", "earner@paayh.com", {});
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.amount).toBe(24.6);
    expect(data.balance).toBe(124.6);
  });

  it("Web claimProcessor also skips applyAgentCommissionOnEarning when agent_commission_applied is true", async () => {
    const applyAgentCommissionOnEarning = vi.fn(async () => ({
      netEarnerAmount: 29.4,
      deductedAmount: 0.6,
      adjustedEarnerBalance: 129.4,
      uplineAgentEmail: "agent@paayh.com",
    }));

    vi.doMock("@/lib/redis", () => ({
      default: { status: "end" },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
      getCachedProfile: vi.fn(async () => null),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/agentSystem", () => ({ applyAgentCommissionOnEarning }));
    vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdImpression: vi.fn(async () => {}),
      recordL1UserAdImpression: vi.fn(),
    }));
    vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/earn/redisSync", () => ({
      syncPostEarnCaches: vi.fn(async () => {}),
      publishEarnSideEffects: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => {
      const client = {
        rpc: vi.fn(async () => ({
          data: {
            success: true,
            new_balance: 130,
            net_credited: 30,
            clicks: 510,
            is_monetized: true,
            affiliate_credited: true,
            agent_commission_applied: true,
            transaction_reference: "earn_rpc_ref_web_1",
          },
          error: null,
        })),
        from: vi.fn(() => {
          const q: Record<string, unknown> = {
            update: () => q,
            eq: () => q,
          };
          return q;
        }),
      };
      return { default: client, supabaseAdmin: client };
    });

    const { processEarnClaim } = await import("../earn/claimProcessor");
    const req = new NextRequest("http://localhost:3000/api/earn", { method: "POST" });
    const out = await processEarnClaim({
      request: req,
      adId: "ad-web-1",
      emailKey: "earner@paayh.com",
      rawCpi: 50,
      bonusSeconds: 0,
      attentionSharePercent: 0.6,
      now: Date.now(),
      logToTerminal: () => {},
    });

    expect(out.earnedRateNumber).toBe(30);
    expect(out.updatedBalance).toBe(130);
    expect(applyAgentCommissionOnEarning).not.toHaveBeenCalled();
  });

  it("Web claimProcessor matches Edge guards for cancelled monetization, string 'false', and invalid balances", async () => {
    const cases: Array<Record<string, unknown>> = [
      { is_monetized: true, has_cancelled_monetization: true, clicks: 600, new_balance: 130 },
      { is_monetized: "false", clicks: 600, new_balance: 130 },
      { is_monetized: true, clicks: 600, new_balance: null, balance: null },
      { is_monetized: true, clicks: 600, new_balance: "", balance: "" },
      { is_monetized: true, clicks: 600, new_balance: "   ", balance: "   " },
      { is_monetized: true, clicks: 600, new_balance: false, balance: false },
    ];

    for (const patch of cases) {
      vi.resetModules();
      const applyAgentCommissionOnEarning = vi.fn(async () => ({
        netEarnerAmount: 29.4,
        deductedAmount: 0.6,
        adjustedEarnerBalance: 129.4,
        uplineAgentEmail: "agent@paayh.com",
      }));

      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
        getCachedProfile: vi.fn(async () => null),
        evictAdFromL1FeedCaches: vi.fn(),
      }));
      vi.doMock("@/lib/agentSystem", () => ({ applyAgentCommissionOnEarning }));
      vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn(async () => {}) }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        bufferAdImpression: vi.fn(async () => {}),
        recordL1UserAdImpression: vi.fn(),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/earn/redisSync", () => ({
        syncPostEarnCaches: vi.fn(async () => {}),
        publishEarnSideEffects: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => {
        const client = {
          rpc: vi.fn(async () => ({
            data: {
              success: true,
              net_credited: 30,
              affiliate_credited: true,
              transaction_reference: "earn_rpc_ref_web_guard",
              ...patch,
            },
            error: null,
          })),
          from: vi.fn(() => {
            const q: Record<string, unknown> = {
              update: () => q,
              eq: () => q,
            };
            return q;
          }),
        };
        return { default: client, supabaseAdmin: client };
      });

      const { processEarnClaim } = await import("../earn/claimProcessor");
      const req = new NextRequest("http://localhost:3000/api/earn", { method: "POST" });
      await processEarnClaim({
        request: req,
        adId: "ad-web-guard",
        emailKey: "earner@paayh.com",
        rawCpi: 50,
        bonusSeconds: 0,
        attentionSharePercent: 0.6,
        now: Date.now(),
        logToTerminal: () => {},
      });

      expect(applyAgentCommissionOnEarning).not.toHaveBeenCalled();
    }
  });
});
