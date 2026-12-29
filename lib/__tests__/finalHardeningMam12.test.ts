import crypto from "node:crypto";
import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type PipelineCmd = Array<string | number>;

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

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    ...(mocks.env || {}),
  };

  const customRequire = (specifier: string) => {
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/bufferShards.ts" || specifier === "./bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts", { env: envMap });
    }
    if (specifier === "../_shared/userIdResolver.ts" || specifier === "./userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/telemetryReplay.ts" || specifier === "./telemetryReplay.ts") {
      return {
        buildEdgeTelemetryReplayKey: async () => "used:telemetry:test:hash",
        buildEdgeTelemetryReplayKeys: async () => ({
          primary: "used:telemetry:test:hash",
          coarse: "",
          extraKeys: [],
        }),
      };
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, mocks.moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const denoStub = { env: { get: (k: string) => envMap[k] } };
  (globalThis as Record<string, unknown>).Deno = denoStub;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

function sha256Hex(val: string): string {
  return crypto.createHash("sha256").update(val).digest("hex");
}

function makeJsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeErrRes(error: string, status = 400, extra?: Record<string, unknown>): Response {
  return makeJsonRes({ error, ...(extra || {}) }, status);
}

describe("MAM #12 (P2 #3): Atomic bidded_ads sync, partitioning runbook, Edge write-behind, mutual cleanup & carry-overs", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).Deno;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // ---------------------------------------------------------------------------
  // 1. public.bidded_ads atomic sync (SQL + Web + Edge)
  // ---------------------------------------------------------------------------
  describe("1. Atomic public.bidded_ads sync", () => {
    it("migration 20261225220000 defines hardened upsert_bidded_ad_atomic RPC", () => {
      const sqlPath = path.join(
        process.cwd(),
        "supabase/migrations/20261225220000_atomic_bidded_ads_sync_mam12.sql"
      );
      const raw = fs.readFileSync(sqlPath, "utf8");
      const stripped = raw.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

      expect(stripped).toMatch(/CREATE OR REPLACE FUNCTION public\.upsert_bidded_ad_atomic/i);
      expect(stripped).toMatch(/SECURITY\s+DEFINER/i);
      expect(stripped).toMatch(/SET\s+search_path\s*=\s*pg_catalog,\s*public,\s*pg_temp/i);
      expect(stripped).toMatch(/SET\s+statement_timeout\s*=\s*'5s'/i);
      expect(stripped).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(stripped).toMatch(/pg_advisory_xact_lock\(/i);
      expect(stripped).toMatch(/public\.bidded_ads\.id%TYPE/i);
      expect(stripped).toMatch(/NaN/i);
      expect(stripped).toMatch(/Infinity/i);
      expect(stripped).toMatch(/IF v_bid_price <= 0 THEN/i);
      expect(stripped).toMatch(/9999999999\.99/);
      expect(stripped).toMatch(/CREATE OR REPLACE FUNCTION public\.ensure_monthly_partitions/i);
      expect(stripped).toMatch(/'agent_commission_logs',\s*'agent_commission_logs_p'/i);
      expect(stripped).toMatch(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.upsert_bidded_ad_atomic\(/i);
      expect(stripped).toMatch(
        /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.upsert_bidded_ad_atomic\([^)]+\)\s+TO\s+service_role/i
      );
      expect(stripped).not.toMatch(/\bILIKE\b/i);
      expect(stripped).not.toMatch(/^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/im);
      expect(stripped).toMatch(/NOTIFY\s+pgrst,\s*'reload schema'/i);
    });

    it("Web syncBiddedAdActivation uses upsert_bidded_ad_atomic RPC and syncs Redis", async () => {
      const { syncBiddedAdActivation } = await import("../ads/biddedAdsSync");
      const rpc = vi.fn(async () => ({ data: { success: true, action: "updated" }, error: null }));
      const from = vi.fn();
      const redis = { zadd: vi.fn(async () => 1), del: vi.fn(async () => 1) };

      const res = await syncBiddedAdActivation(
        { rpc, from },
        {
          adId: "ad-1",
          userEmail: "Adv@Paayh.com ",
          adType: "business",
          bidPrice: 50,
          isBidded: true,
        },
        { redis, isRedisReady: () => true }
      );

      expect(res).toEqual({ synced: true, industry: "business", bidPrice: 50 });
      expect(rpc).toHaveBeenCalledWith("upsert_bidded_ad_atomic", {
        p_ad_id: "ad-1",
        p_user_email: "adv@paayh.com",
        p_industry: "business",
        p_bid_price: 50,
        p_is_active: true,
      });
      expect(from).not.toHaveBeenCalled();
      expect(redis.zadd).toHaveBeenCalledWith("bids:zset:business", 50, "ad-1");
      expect(redis.del).toHaveBeenCalledWith("attention:market_rates");
    });

    it("Web syncBiddedAdActivation does NOT run destructive delete on non-missing RPC error", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { syncBiddedAdActivation } = await import("../ads/biddedAdsSync");
      const rpc = vi.fn(async () => ({ data: null, error: { code: "57014", message: "statement timeout" } }));
      const from = vi.fn();

      const res = await syncBiddedAdActivation(
        { rpc, from },
        { adId: "ad-timeout", userEmail: "a@paayh.com", adType: "business", bidPrice: 30, isBidded: true }
      );

      expect(res.synced).toBe(true);
      expect(from).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("atomic sync warning"),
        expect.objectContaining({ code: "57014" })
      );

      // Must NOT fall back when error message contains RPC name for a validation/runtime error
      const rpcValErr = vi.fn(async () => ({
        data: null,
        error: { code: "22003", message: "upsert_bidded_ad_atomic: p_bid_price rounds to 0.00" },
      }));
      const fromValErr = vi.fn();
      await syncBiddedAdActivation(
        { rpc: rpcValErr, from: fromValErr },
        { adId: "ad-val", userEmail: "a@paayh.com", adType: "business", bidPrice: 0.001, isBidded: true }
      );
      expect(fromValErr).not.toHaveBeenCalled();
    });

    it("Web syncBiddedAdActivation pre-migration fallback inserts FIRST and only deletes older rows on success", async () => {
      const { syncBiddedAdActivation } = await import("../ads/biddedAdsSync");
      const events: string[] = [];
      let failInsert = true;
      const sb = {
        rpc: vi.fn(async () => ({ data: null, error: { code: "42883", message: "function does not exist" } })),
        from: vi.fn(() => ({
          insert: vi.fn(() => ({
            select: vi.fn(() => ({
              maybeSingle: vi.fn(async () => {
                events.push("insert");
                return failInsert
                  ? { data: null, error: { message: "boom" } }
                  : { data: { id: "new-bid-id" }, error: null };
              }),
            })),
          })),
          delete: vi.fn(() => ({
            eq: vi.fn((col: string, val: string) => ({
              neq: vi.fn(async (nCol: string, nVal: string) => {
                events.push(`delete:${col}=${val}:neq:${nCol}=${nVal}`);
                return { error: null };
              }),
            })),
          })),
        })),
      };

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await syncBiddedAdActivation(sb, {
        adId: "ad-fb-1",
        userEmail: "a@paayh.com",
        adType: "product_sales",
        bidPrice: 40,
        isBidded: true,
      });
      // Insert failed -> existing row MUST NOT be deleted!
      expect(events).toEqual(["insert"]);
      expect(warnSpy).toHaveBeenCalled();

      events.length = 0;
      failInsert = false;
      await syncBiddedAdActivation(sb, {
        adId: "ad-fb-1",
        userEmail: "a@paayh.com",
        adType: "product_sales",
        bidPrice: 45,
        isBidded: true,
      });
      expect(events).toEqual(["insert", "delete:ad_id=ad-fb-1:neq:id=new-bid-id"]);
    });

    it("Edge syncBiddedAdActivationEdge uses upsert_bidded_ad_atomic RPC and falls back insert-first on 42883", async () => {
      const pipe = vi.fn(async () => [{ result: 1 }, { result: 1 }]);
      const cat = loadEdgeModule("supabase/functions/_shared/categoryPool.ts", {
        moduleExports: { "./rateLimit.ts": { upstashPipeline: pipe } },
        env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "tok" },
      });

      const rpc = vi.fn(async () => ({ data: { success: true, action: "inserted" }, error: null }));
      const from = vi.fn();
      const out = await (cat.syncBiddedAdActivationEdge as any)(
        { rpc, from },
        { adId: "ad-edge-1", userEmail: "Adv@Paayh.com", adType: "business", bidPrice: 60, isBidded: true }
      );
      expect(out).toEqual({ synced: true, industry: "business", bidPrice: 60 });
      expect(rpc).toHaveBeenCalledWith("upsert_bidded_ad_atomic", {
        p_ad_id: "ad-edge-1",
        p_user_email: "adv@paayh.com",
        p_industry: "business",
        p_bid_price: 60,
        p_is_active: true,
      });
      expect(from).not.toHaveBeenCalled();
      expect(pipe).toHaveBeenCalledWith([
        ["ZADD", "bids:zset:business", 60, "ad-edge-1"],
        ["DEL", "attention:market_rates"],
      ]);

      // Must NOT fall back on validation/runtime error whose message mentions RPC name
      const rpcNamedErr = vi.fn(async () => ({
        data: null,
        error: { code: "22003", message: "upsert_bidded_ad_atomic: p_bid_price must be a finite value" },
      }));
      const fromNamedErr = vi.fn();
      await (cat.syncBiddedAdActivationEdge as any)(
        { rpc: rpcNamedErr, from: fromNamedErr },
        { adId: "ad-edge-err", userEmail: "a@paayh.com", adType: "business", bidPrice: 0.001, isBidded: true }
      );
      expect(fromNamedErr).not.toHaveBeenCalled();

      // Real RPC error skips destructive delete
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      await (cat.syncBiddedAdActivationEdge as any)(
        { rpc: vi.fn(async () => ({ error: { code: "55P03", message: "lock timeout" } })), from },
        { adId: "ad-edge-lock", userEmail: "a@paayh.com", adType: "business", bidPrice: 60, isBidded: true }
      );
      expect(from).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();

      // Missing RPC (PGRST202) runs insert-first then dedup delete
      const events: string[] = [];
      const sbFb = {
        rpc: vi.fn(async () => ({ error: { code: "PGRST202", message: "not found" } })),
        from: vi.fn(() => ({
          insert: vi.fn(() => ({
            select: vi.fn(() => ({
              maybeSingle: vi.fn(async () => {
                events.push("insert");
                return { data: { id: "edge-row-1" }, error: null };
              }),
            })),
          })),
          delete: vi.fn(() => ({
            eq: vi.fn((_c: string, v: string) => ({
              neq: vi.fn(async (_nc: string, nv: string) => {
                events.push(`delete:${v}:neq:${nv}`);
                return { error: null };
              }),
            })),
          })),
        })),
      };
      await (cat.syncBiddedAdActivationEdge as any)(sbFb, {
        adId: "ad-edge-fb",
        userEmail: "a@paayh.com",
        adType: "product_sales",
        bidPrice: 55,
        isBidded: true,
      });
      expect(events).toEqual(["insert", "delete:ad-edge-fb:neq:edge-row-1"]);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. agent_commission_logs monthly partitioning cutover runbook
  // ---------------------------------------------------------------------------
  describe("2. agent_commission_logs partitioning runbook", () => {
    it("exists, is non-destructive (all statements commented out), and matches exact table schema", () => {
      const sqlPath = path.join(
        process.cwd(),
        "supabase/maintenance/agent_commission_logs_partition_cutover.sql"
      );
      const raw = fs.readFileSync(sqlPath, "utf8");
      const stripped = raw.replace(/--.*$/gm, "").trim();
      expect(stripped).toBe("");

      expect(raw).toContain("PARTITION BY RANGE (created_at)");
      expect(raw).toContain("PRIMARY KEY (id, created_at)");
      expect(raw).toContain("agent_email");
      expect(raw).toContain("referee_email");
      expect(raw).toContain("source_type");
      expect(raw).toContain("gross_earning");
      expect(raw).toContain("deducted_commission");
      expect(raw).toContain("net_referee_earning");
      expect(raw).toContain("commission_rate");
      expect(raw).toContain("ensure_monthly_partitions('agent_commission_logs_p'");
      expect(raw).toContain("idx_agent_comm_logs_p_agent");
      expect(raw).toContain("idx_agent_comm_logs_p_referee");
      expect(raw).toContain("idx_agent_comm_logs_p_created_window");
      expect(raw).toContain("DETACH PARTITION public.agent_commission_logs_m202501 CONCURRENTLY");
      expect(raw).toContain("NEVER auto-drop");
    });
  });

  // ---------------------------------------------------------------------------
  // 3. Edge /seen & /click Redis write-behind parity
  // ---------------------------------------------------------------------------
  describe("3. Edge /seen & /click Redis write-behind parity", () => {
    function loadCampaignsSeenClick(opts: {
      env: Record<string, string | undefined>;
      pipeline: ReturnType<typeof vi.fn>;
      releaseBudget?: ReturnType<typeof vi.fn>;
      evictCaches?: ReturnType<typeof vi.fn>;
      circuitOpen?: boolean;
    }) {
      const releaseBudget = opts.releaseBudget || vi.fn(async () => {});
      const evictCaches = opts.evictCaches || vi.fn(async () => {});
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        env: opts.env,
        moduleExports: {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": { errorResponse: makeErrRes, jsonResponse: makeJsonRes },
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: async () => ({ allowed: true }),
            isUpstashQuotaCircuitOpen: () => Boolean(opts.circuitOpen),
            releaseEdgeLocalRateLimit: vi.fn(),
            upstashPipeline: opts.pipeline,
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: 2,
              maxPossibleUserCap: 2,
              dailyUserCap: 1,
            }),
          },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: async () => ({
              allowed: true,
              count: 1,
              limit: 2,
              resetInSeconds: 28800,
            }),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(async () => 99),
            evictExhaustedAdCachesEdge: evictCaches,
            finalizeSeenUserProgress: vi.fn(async (p: Record<string, unknown>) =>
              makeJsonRes({
                success: true,
                impressionCount: p.impressionCount,
                mutualImpressionCount: p.mutualImpressionCount,
                isMutualView: p.isMutualView,
              })
            ),
            handleRecordHighlightImpression: vi.fn(async () => makeJsonRes({ success: true })),
            releaseCampaignBudgetSlotEdge: releaseBudget,
            reserveCampaignBudgetSlotEdge: vi.fn(async () => ({
              reserved: true,
              exhausted: false,
              fallbackToDbCounter: false,
            })),
            tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "ok"),
            verifySignedFeedTokenEdge: async (p: { body: Record<string, unknown> }) => ({
              ok: true,
              token: String(p.body.token || "tok-seen"),
              nowMs: Date.now(),
              tokenScope: "feed",
            }),
          },
        },
      });
      return {
        handleRecordSeen: mod.handleRecordSeen as (sb: unknown, e: string, b: Record<string, unknown>) => Promise<Response>,
        handleRecordClick: mod.handleRecordClick as (sb: unknown, e: string, b: Record<string, unknown>) => Promise<Response>,
        releaseBudget,
        evictCaches,
      };
    }

    function makeSeenSb(opts: { adOverrides?: Record<string, unknown> } = {}) {
      const rpcCalls: Array<{ fn: string; args: unknown }> = [];
      const sb = {
        rpc: vi.fn(async (fn: string, args: unknown) => {
          rpcCalls.push({ fn, args });
          if (fn === "record_ad_seen") return { data: { impression_count: 11 }, error: null };
          if (fn === "increment_user_click_progress") return { data: [{ new_click_count: 11 }], error: null };
          return { data: { success: true }, error: null };
        }),
        from: vi.fn((table: string) => ({
          update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          select: () => ({
            eq: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: { view_count: 0 }, error: null }) }),
              maybeSingle: async () =>
                table === "users"
                  ? {
                      data: {
                        id: "u1",
                        ad_account_status: "active",
                        monetization_clicks: 10,
                        monetized: "false",
                      },
                      error: null,
                    }
                  : table === "addsactive"
                  ? {
                      data: {
                        id: "ad-wb-1",
                        ad_type: "business",
                        user_email: "adv@paayh.com",
                        is_paused: false,
                        completed_at: null,
                        is_admin_post: false,
                        cost_per_impression: 25,
                        impressions: 100,
                        impression_count: 10,
                        mutual_targets: [],
                        mutual_impression_count: 0,
                        user_frequency_cap: 2,
                        ...(opts.adOverrides || {}),
                      },
                      error: null,
                    }
                  : { data: { view_count: 0 }, error: null },
            }),
          }),
        })),
      };
      return { sb, rpcCalls };
    }

    it("campaigns-action handleRecordSeen buffers sharded buffer:{user_ad_impressions} & skips record_ad_seen", async () => {
      const cmdLog: PipelineCmd[] = [];
      const pipeline = vi.fn(async (cmds: PipelineCmd[]) => {
        cmdLog.push(...cmds);
        return cmds.map((c) => {
          if (c[0] === "GET") return { result: null };
          if (c[0] === "SET") return { result: "OK" };
          if (c[0] === "HGET") return { result: "0" };
          if (c[0] === "EXISTS") return { result: 0 };
          return { result: 1 };
        });
      });

      const { handleRecordSeen } = loadCampaignsSeenClick({
        env: {
          UPSTASH_REDIS_REST_URL: "https://redis.test",
          UPSTASH_REDIS_REST_TOKEN: "tok",
          REDIS_BUFFER_SHARDS: "4",
        },
        pipeline,
      });
      const { sb, rpcCalls } = makeSeenSb();
      const res = await handleRecordSeen(sb, "viewer@paayh.com", {
        adId: "ad-wb-1",
        token: "tok-paid-1",
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.impressionCount).toBe(11);

      expect(
        cmdLog.some(
          (c) =>
            c[0] === "HINCRBY" &&
            /^buffer:\{ad_impressions:s[0-3]\}$/.test(String(c[1])) &&
            c[2] === "ad-wb-1" &&
            c[3] === 1
        )
      ).toBe(true);
      expect(
        cmdLog.some(
          (c) =>
            c[0] === "HINCRBY" &&
            /^buffer:\{user_ad_impressions:s[0-3]\}$/.test(String(c[1])) &&
            c[2] === "ad-wb-1|viewer@paayh.com" &&
            c[3] === 1
        )
      ).toBe(true);
      expect(rpcCalls.some((r) => r.fn === "record_ad_seen")).toBe(false);
      expect(rpcCalls.some((r) => r.fn === "increment_user_click_progress")).toBe(true);
    });

    it("campaigns-action handleRecordSeen fails closed (503) & rolls back budget/progress on Redis write failure", async () => {
      const cmdLog: PipelineCmd[] = [];
      let callCount = 0;
      const pipeline = vi.fn(async (cmds: PipelineCmd[]) => {
        callCount++;
        cmdLog.push(...cmds);
        if (callCount === 1) {
          // preSeenCmds succeeds
          return [{ result: null }, { result: "OK" }, { result: "OK" }, { result: "0" }, { result: 0 }];
        }
        if (cmds.some((c) => String(c[1]).startsWith("buffer:{user_ad_impressions"))) {
          return [{ result: 1 }, { error: "OOM command not allowed" }];
        }
        return cmds.map(() => ({ result: 1 }));
      });
      const releaseBudget = vi.fn(async () => {});

      const { handleRecordSeen } = loadCampaignsSeenClick({
        env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "tok" },
        pipeline,
        releaseBudget,
      });
      const { sb, rpcCalls } = makeSeenSb();
      const res = await handleRecordSeen(sb, "viewer@paayh.com", {
        adId: "ad-wb-1",
        token: "tok-fail-1",
      });
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("SEEN_RECORD_UNAVAILABLE");
      expect(releaseBudget).toHaveBeenCalledWith("ad-wb-1");
      expect(
        cmdLog.some((c) => c[0] === "DEL" && c[1] === `used:feed_progress:${sha256Hex("tok-fail-1")}`)
      ).toBe(true);
      expect(cmdLog.some((c) => c[0] === "DEL" && String(c[1]).includes("lock:seen_pace:"))).toBe(true);
      expect(rpcCalls.some((r) => r.fn === "record_ad_seen")).toBe(false);
      expect(rpcCalls.some((r) => r.fn === "increment_user_click_progress")).toBe(false);
    });

    it("campaigns-action handleRecordSeen buffers mutual view to buffer:{ad_mutual_impressions} & never inflates paid impression_count", async () => {
      const cmdLog: PipelineCmd[] = [];
      const pipeline = vi.fn(async (cmds: PipelineCmd[]) => {
        cmdLog.push(...cmds);
        return cmds.map((c) => {
          if (c[0] === "GET") return { result: null };
          if (c[0] === "SET") return { result: "OK" };
          if (c[0] === "HGET") return { result: "0" };
          if (c[0] === "EXISTS") return { result: 0 };
          return { result: 1 };
        });
      });

      const { handleRecordSeen } = loadCampaignsSeenClick({
        env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "tok" },
        pipeline,
      });
      const { sb, rpcCalls } = makeSeenSb({
        adOverrides: { mutual_targets: ["m@paayh.com"], mutual_impression_count: 0, impression_count: 10 },
      });
      const res = await handleRecordSeen(sb, "m@paayh.com", {
        adId: "ad-wb-1",
        token: "tok-mut-1",
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.isMutualView).toBe(true);
      expect(body.impressionCount).toBe(10);
      expect(body.mutualImpressionCount).toBe(1);
      expect(cmdLog.some((c) => c[1] === "buffer:{ad_mutual_impressions}")).toBe(true);
      expect(cmdLog.some((c) => c[1] === "buffer:{ad_impressions}")).toBe(false);
      expect(cmdLog.some((c) => c[1] === "buffer:{user_ad_impressions}")).toBe(true);
      expect(rpcCalls.some((r) => r.fn === "record_ad_seen")).toBe(false);
    });

    it("campaigns-action handleRecordSeen falls back to record_ad_seen when Upstash circuit is open", async () => {
      const pipeline = vi.fn(async () => [
        { result: null },
        { result: "OK" },
        { result: "OK" },
        { result: "0" },
        { result: 0 },
      ]);
      const { handleRecordSeen } = loadCampaignsSeenClick({
        env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "tok" },
        pipeline,
        circuitOpen: true,
      });
      const { sb, rpcCalls } = makeSeenSb();
      const res = await handleRecordSeen(sb, "viewer@paayh.com", {
        adId: "ad-wb-1",
        token: "tok-fb-1",
      });
      expect(res.status).toBe(200);
      expect(rpcCalls.some((r) => r.fn === "record_ad_seen")).toBe(true);
    });

    it("campaigns-action handleRecordClick buffers view delta and fails closed 503 on write-behind error", async () => {
      const cmdLog: PipelineCmd[] = [];
      let failViewBuffer = false;
      const pipeline = vi.fn(async (cmds: PipelineCmd[]) => {
        cmdLog.push(...cmds);
        if (failViewBuffer && cmds.some((c) => c[1] === "buffer:{user_ad_impressions}")) {
          return [{ result: 1 }, { error: "WRITE_FAILED" }];
        }
        return cmds.map((c) => {
          if (c[0] === "SET") return { result: "OK" };
          if (c[0] === "HGET") return { result: "0" };
          return { result: 1 };
        });
      });
      const releaseBudget = vi.fn(async () => {});
      const { handleRecordClick } = loadCampaignsSeenClick({
        env: { UPSTASH_REDIS_REST_URL: "https://redis.test", UPSTASH_REDIS_REST_TOKEN: "tok" },
        pipeline,
        releaseBudget,
      });

      const telemetry = [
        { x: 100, y: 200, t: 0, mode: "tap" },
        { x: 101, y: 201, t: 40, mode: "tap" },
        { x: 100, y: 200, t: 88, mode: "tap" },
      ];
      const { sb, rpcCalls } = makeSeenSb();
      const okRes = await handleRecordClick(sb, "clicker@paayh.com", {
        adId: "ad-wb-1",
        clickType: "website",
        token: "tok-click-ok",
        servedAt: Date.now() - 1000,
        telemetry,
      });
      expect(okRes.status).toBe(200);
      expect(
        cmdLog.some(
          (c) =>
            c[0] === "HINCRBY" &&
            c[1] === "buffer:{user_ad_impressions}" &&
            c[2] === "ad-wb-1|clicker@paayh.com"
        )
      ).toBe(true);
      expect(rpcCalls.some((r) => r.fn === "record_ad_seen")).toBe(false);

      // Now simulate write-behind error
      failViewBuffer = true;
      cmdLog.length = 0;
      const { sb: sbFail, rpcCalls: rpcFail } = makeSeenSb();
      const failRes = await handleRecordClick(sbFail, "clicker@paayh.com", {
        adId: "ad-wb-1",
        clickType: "website",
        token: "tok-click-fail",
        servedAt: Date.now() - 1000,
        telemetry,
      });
      expect(failRes.status).toBe(503);
      expect((await failRes.json()).code).toBe("SEEN_RECORD_UNAVAILABLE");
      expect(releaseBudget).toHaveBeenCalledWith("ad-wb-1");
      expect(
        cmdLog.some((c) => c[0] === "DEL" && c[1] === `used:feed_progress:${sha256Hex("tok-click-fail")}`)
      ).toBe(true);
      // Roll back the 3 CTA click buffers so retries never double-count CTA clicks
      expect(cmdLog).toContainEqual(["HINCRBY", "buffer:{clicks_website}", "ad-wb-1", "-1"]);
      expect(cmdLog).toContainEqual([
        "HINCRBY",
        "buffer:{admin_ad_cta_clicks}",
        "ad-wb-1|clicker@paayh.com|website",
        "-1",
      ]);
      expect(cmdLog).toContainEqual([
        "HINCRBY",
        "buffer:user_cta_clicks_pending",
        "clicker@paayh.com",
        "-1",
      ]);
      expect(rpcFail.some((r) => r.fn === "increment_user_click_progress")).toBe(false);
    });

    it("earn-payout handleSeenAction buffers sharded buffer:{user_ad_impressions}, skips record_ad_seen, and fails closed 503 on error", async () => {
      const cmdLog: PipelineCmd[] = [];
      let failWriteBehind = false;
      const releaseSlot = vi.fn(async () => {});
      const pipeline = vi.fn(async (cmds: PipelineCmd[]) => {
        cmdLog.push(...cmds);
        if (failWriteBehind && cmds.some((c) => String(c[1]).startsWith("buffer:{user_ad_impressions"))) {
          return null;
        }
        return cmds.map((c) => {
          if (c[0] === "GET") return { result: null };
          if (c[0] === "SET") return { result: "OK" };
          if (c[0] === "HGET") return { result: "0" };
          if (c[0] === "EXISTS") return { result: 0 };
          if (c[0] === "EVAL") return { result: [1, 1, 28800] };
          return { result: 1 };
        });
      });

      const mod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        env: {
          UPSTASH_REDIS_REST_URL: "https://redis.test",
          UPSTASH_REDIS_REST_TOKEN: "tok",
          REDIS_BUFFER_SHARDS: "2",
        },
        moduleExports: {
          "../_shared/atwEngine.ts": {
            computeAtwTierDetails: () => ({ tier: "ATW1", isUnlimited: false, holdingCap: 30000 }),
          },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: makeErrRes,
            jsonResponse: makeJsonRes,
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({
              monetizationNotified: false,
              atwNotified: false,
            }),
          },
          "../_shared/rateLimit.ts": {
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: pipeline,
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: 2,
              maxPossibleUserCap: 2,
              dailyUserCap: 1,
            }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeMutualLockAndPace: vi.fn(),
            archiveExhaustedAd: vi.fn(async () => {}),
            extractFeedTokenParams: (b: Record<string, unknown>) => ({
              token: String(b.token || ""),
              servedAtRaw: String(b.servedAt || ""),
            }),
            getEarnSigningCandidateSecrets: () => ["sec"],
            getEarnSigningSecret: () => "sec",
            hashEdgeToken: async (t: string) => sha256Hex(t),
            releaseEdgeMutualLock: vi.fn(),
            signHmacToken: async () => "sig",
            tryBurnEdgeFeedProgressWithStatus: async () => "ok",
            verifyFeedTokenMandatory: async () => null,
            verifyHmacToken: async () => true,
          },
          "./claimGuards.ts": {
            releaseEdgeAdBudgetSlot: releaseSlot,
            reserveEdgeAdBudgetSlot: async () => ({ reserved: true, exhausted: false }),
          },
        },
      });
      const handleSeenAction = mod.handleSeenAction as (
        sb: unknown,
        adId: string,
        cleanEmail: string,
        reqEmail: string,
        body: Record<string, unknown>
      ) => Promise<Response>;

      const { sb, rpcCalls } = makeSeenSb();
      const okRes = await handleSeenAction(sb, "ad-wb-1", "viewer@paayh.com", "viewer@paayh.com", {
        token: "ep-tok-1",
        servedAt: String(Date.now() - 5000),
      });
      expect(okRes.status).toBe(200);
      expect((await okRes.json()).impressionCount).toBe(11);
      expect(
        cmdLog.some(
          (c) =>
            c[0] === "HINCRBY" &&
            /^buffer:\{user_ad_impressions:s[01]\}$/.test(String(c[1])) &&
            c[2] === "ad-wb-1|viewer@paayh.com"
        )
      ).toBe(true);
      expect(rpcCalls.some((r) => r.fn === "record_ad_seen")).toBe(false);

      failWriteBehind = true;
      cmdLog.length = 0;
      const { sb: sbFail, rpcCalls: rpcFail } = makeSeenSb();
      const failRes = await handleSeenAction(sbFail, "ad-wb-1", "viewer@paayh.com", "viewer@paayh.com", {
        token: "ep-tok-2",
        servedAt: String(Date.now() - 5000),
      });
      expect(failRes.status).toBe(503);
      expect((await failRes.json()).code).toBe("SEEN_RECORD_UNAVAILABLE");
      expect(releaseSlot).toHaveBeenCalledWith("ad-wb-1");
      expect(
        cmdLog.some((c) => c[0] === "DEL" && c[1] === `used:feed_progress:${sha256Hex("ep-tok-2")}`)
      ).toBe(true);
      expect(rpcFail.some((r) => r.fn === "increment_user_click_progress")).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Dead Mobile MUTUAL_LIMIT_50 cleanup & legacy handle_mutual_click guard
  // ---------------------------------------------------------------------------
  describe("4. Mobile MUTUAL_LIMIT_50 cleanup & legacy handle_mutual_click guard", () => {
    it("Mobile feedSeenAndMutualHelpers removes dead MUTUAL_LIMIT_50 branch and keeps MUTUAL_LIMIT_REACHED", () => {
      const mobilePath = "C:\\Users\\USER\\Desktop\\xea-mobile\\lib\\hooks\\feedSeenAndMutualHelpers.ts";
      if (!fs.existsSync(mobilePath)) {
        return;
      }
      const src = fs.readFileSync(mobilePath, "utf8");
      expect(src).not.toContain("MUTUAL_LIMIT_50");
      expect(src).toContain('res.code === "MUTUAL_LIMIT_REACHED"');
    });

    it("Web processMutualClaim refuses legacy handle_mutual_click on non-missing DB error (503 MUTUAL_RPC_UNAVAILABLE)", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const rpc = vi.fn(async () => ({
        data: null,
        error: { code: "57014", message: "canceling statement due to statement timeout" },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {},
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc, from: vi.fn() },
      }));

      const { processMutualClaim } = await import("../earn/mutualHandler");
      const out = await processMutualClaim({ adId: "ad-m1", emailKey: "viewer@test.com" });

      expect(out.errorResponse?.status).toBe(503);
      expect((await out.errorResponse!.json()).code).toBe("MUTUAL_RPC_UNAVAILABLE");
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc).not.toHaveBeenCalledWith("handle_mutual_click", expect.anything());
      expect(errSpy).toHaveBeenCalled();

      // Must NOT fall back when error message mentions record_mutual_click_atomic in a deadlock error
      rpc.mockResolvedValueOnce({
        data: null,
        error: { code: "40P01", message: "record_mutual_click_atomic: deadlock detected" },
      });
      const outNamed = await processMutualClaim({ adId: "ad-m1", emailKey: "viewer@test.com" });
      expect(outNamed.errorResponse?.status).toBe(503);
      expect((await outNamed.errorResponse!.json()).code).toBe("MUTUAL_RPC_UNAVAILABLE");
      expect(rpc).not.toHaveBeenCalledWith("handle_mutual_click", expect.anything());

      // Must NOT fall back when RPC throws a runtime error mentioning record_mutual_click_atomic
      rpc.mockRejectedValueOnce(new Error("record_mutual_click_atomic: connection reset"));
      const outThrow = await processMutualClaim({ adId: "ad-m1", emailKey: "viewer@test.com" });
      expect(outThrow.errorResponse?.status).toBe(503);
      expect((await outThrow.errorResponse!.json()).code).toBe("MUTUAL_RPC_UNAVAILABLE");
      expect(rpc).not.toHaveBeenCalledWith("handle_mutual_click", expect.anything());
    });

    it("Edge handleMutualAction refuses legacy handle_mutual_click on non-missing DB error", async () => {
      const rpc = vi.fn(async () => ({
        data: null,
        error: { code: "57014", message: "statement timeout" },
      }));
      const releaseLock = vi.fn(async () => {});
      const mod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": {
            computeAtwTierDetails: () => ({ tier: "ATW1", isUnlimited: false, holdingCap: 30000 }),
          },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: makeErrRes,
            jsonResponse: makeJsonRes,
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({
              monetizationNotified: false,
              atwNotified: false,
            }),
          },
          "../_shared/rateLimit.ts": {
            isUpstashQuotaCircuitOpen: () => false,
            upstashPipeline: vi.fn(async () => []),
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({
              effectiveUserCap: 1,
              maxPossibleUserCap: 1,
            }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeMutualLockAndPace: async () => ({
              ok: true,
              lockedInRedis: true,
              lockOwner: "own",
              progWasNew: true,
            }),
            archiveExhaustedAd: vi.fn(),
            extractFeedTokenParams: () => ({ token: "tok-m1", servedAtRaw: "123" }),
            getEarnSigningCandidateSecrets: () => ["sec"],
            getEarnSigningSecret: () => "sec",
            hashEdgeToken: async () => "hash-m1",
            releaseEdgeMutualLock: releaseLock,
            signHmacToken: async () => "sig",
            tryBurnEdgeFeedProgressWithStatus: async () => "ok",
            verifyFeedTokenMandatory: async () => null,
            verifyHmacToken: async () => true,
          },
          "./claimGuards.ts": {
            releaseEdgeAdBudgetSlot: vi.fn(),
            reserveEdgeAdBudgetSlot: vi.fn(),
          },
        },
      });
      const sb = {
        rpc,
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () =>
                table === "addsactive"
                  ? { data: { id: "ad-m2", user_email: "adv@paayh.com", is_paused: false, completed_at: null } }
                  : { data: { id: "u1", monetization_clicks: 5, mutual_count: 1 } },
            }),
          }),
        }),
      };

      const res = await (mod.handleMutualAction as any)(sb, "ad-m2", "viewer@paayh.com", "viewer@paayh.com", {});
      expect(res.status).toBe(400);
      expect(rpc).not.toHaveBeenCalledWith("handle_mutual_click", expect.anything());
      expect(releaseLock).toHaveBeenCalledTimes(1);

      // Must NOT fall back when error message mentions record_mutual_click_atomic in a deadlock/runtime error
      const rpcNamedErr = vi.fn(async () => ({
        data: null,
        error: { code: "40P01", message: "record_mutual_click_atomic: deadlock detected" },
      }));
      const sbNamedErr = { ...sb, rpc: rpcNamedErr };
      const resNamed = await (mod.handleMutualAction as any)(
        sbNamedErr,
        "ad-m2",
        "viewer@paayh.com",
        "viewer@paayh.com",
        {}
      );
      expect(resNamed.status).toBe(400);
      expect(rpcNamedErr).not.toHaveBeenCalledWith("handle_mutual_click", expect.anything());
    });
  });

  // ---------------------------------------------------------------------------
  // 5. Carry-overs: GET /api/profile shard flush cooldown
  // ---------------------------------------------------------------------------
  describe("5. Carry-overs: GET /api/profile flush cooldown", () => {
    it("GET /api/profile gates flush_agent_commission_shards_atomic behind acquireAgentShardFlushSlot cooldown", async () => {
      const acquireSlot = vi.fn(async () => false);
      const rpc = vi.fn(async () => ({ data: { credited: 5 }, error: null }));

      vi.doMock("@/lib/agent/agentNetwork", () => ({
        acquireAgentShardFlushSlot: acquireSlot,
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: async () => "agent@paayh.com",
        isAdminEmail: () => false,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: async () => null,
        setCachedProfile: async () => {},
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: async () => null, set: async () => "OK", del: async () => 1 },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc,
          from: () => ({
            select: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({
                    data: [
                      {
                        email: "agent@paayh.com",
                        is_agent: true,
                        agent_invites_count: 3,
                        balance: 100,
                        agent_total_earned: 50,
                      },
                    ],
                    error: null,
                  }),
                }),
                limit: async () => ({
                  data: [
                    {
                      email: "agent@paayh.com",
                      is_agent: true,
                      agent_invites_count: 3,
                      balance: 100,
                      agent_total_earned: 50,
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        },
        supabaseReadOnly: {
          from: () => ({
            select: () => ({
              eq: () => ({
                order: () => ({
                  limit: async () => ({
                    data: [
                      {
                        email: "agent@paayh.com",
                        is_agent: true,
                        agent_invites_count: 3,
                        balance: 100,
                        agent_total_earned: 50,
                      },
                    ],
                    error: null,
                  }),
                }),
                limit: async () => ({
                  data: [
                    {
                      email: "agent@paayh.com",
                      is_agent: true,
                      agent_invites_count: 3,
                      balance: 100,
                      agent_total_earned: 50,
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          }),
        },
      }));

      const { GET } = await import("../../app/api/profile/route");
      const req = new Request("http://localhost/api/profile", { method: "GET" }) as any;

      const r1 = await GET(req);
      expect(r1.status).toBe(200);
      expect(acquireSlot).toHaveBeenCalledWith("agent@paayh.com");
      expect(rpc).not.toHaveBeenCalledWith("flush_agent_commission_shards_atomic", expect.anything());

      acquireSlot.mockResolvedValueOnce(true);
      const r2 = await GET(req);
      expect(r2.status).toBe(200);
      const j2 = await r2.json();
      expect(rpc).toHaveBeenCalledWith("flush_agent_commission_shards_atomic", {
        p_target_email: "agent@paayh.com",
      });
      expect(j2.balance).toBe(105);
      expect(j2.agent_total_earned).toBe(55);
    });
  });
});
