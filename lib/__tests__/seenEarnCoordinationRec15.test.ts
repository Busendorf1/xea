import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const EARN_SECRET = "test-earn-secret-rec15-must-be-32ch!";

function signHmacSha384(payload: string, secret = EARN_SECRET): string {
  return crypto.createHmac("sha384", secret).update(payload).digest("hex");
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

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
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts", {});
    }
    if (specifier === "../_shared/geoDistribution.ts") {
      return loadEdgeModule("supabase/functions/_shared/geoDistribution.ts", {
        "./bufferShards.ts": loadRealSharedBufferShards(),
        "./rateLimit.ts": moduleExports["../_shared/rateLimit.ts"] || { upstashPipeline: async () => [] },
      });
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const origDeno = (globalThis as Record<string, unknown>).Deno;
  const mockDeno = {
    env: {
      get: (key: string) => {
        if (key === "SUPABASE_URL") return "https://example.supabase.co";
        if (key === "SUPABASE_SERVICE_ROLE_KEY") return "test-service-key";
        if (key === "UPSTASH_REDIS_REST_URL") return "https://fake-upstash.example.com";
        if (key === "UPSTASH_REDIS_REST_TOKEN") return "fake-upstash-token";
        if (key === "EARN_TOKEN_SECRET") return EARN_SECRET;
        if (key === "DENO_ENV") return "test";
        return undefined;
      },
    },
  };
  (globalThis as Record<string, unknown>).Deno = mockDeno;

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("exports", "require", "module", transpiled);
  fn(mod.exports, customRequire, mod);
  void origDeno;
  return mod.exports;
}

const makeJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeError = (msg: string, status = 400, extra: Record<string, unknown> = {}) =>
  makeJson({ success: false, error: msg, ...extra }, status);

const makeHumanTelemetry = (baseTime = Date.now() - 25_000) => [
  { x: 100, y: 200, p: 0.45, t: baseTime },
  { x: 108, y: 204, p: 0.52, t: baseTime + 60 },
  { x: 121, y: 211, p: 0.61, t: baseTime + 135 },
  { x: 136, y: 215, p: 0.57, t: baseTime + 220 },
  { x: 149, y: 220, p: 0.49, t: baseTime + 310 },
];

describe("Recommendation #15: /api/seen vs /api/earn token burn, last_earned_at cooldown & budget exhaustion", () => {
  const prevEarnSecret = process.env.EARN_TOKEN_SECRET;
  const prevAuth0Secret = process.env.AUTH0_SECRET;
  const prevDeno = (globalThis as Record<string, unknown>).Deno;

  beforeEach(() => {
    vi.resetModules();
    process.env.EARN_TOKEN_SECRET = EARN_SECRET;
    process.env.AUTH0_SECRET = EARN_SECRET;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevEarnSecret === undefined) delete process.env.EARN_TOKEN_SECRET;
    else process.env.EARN_TOKEN_SECRET = prevEarnSecret;
    if (prevAuth0Secret === undefined) delete process.env.AUTH0_SECRET;
    else process.env.AUTH0_SECRET = prevAuth0Secret;
    if (prevDeno === undefined) delete (globalThis as Record<string, unknown>).Deno;
    else (globalThis as Record<string, unknown>).Deno = prevDeno;
  });

  describe("1. SQL forward migration contract (20261223130000_rec15_last_earned_at_and_earn_cooldown.sql)", () => {
    const migPath = path.join(
      process.cwd(),
      "supabase/migrations/20261223130000_rec15_last_earned_at_and_earn_cooldown.sql",
    );
    const rawSql = fs.readFileSync(migPath, "utf8");
    const stripped = rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

    it("adds metadata-only earn tracking columns and passes CI security/hygiene rules", () => {
      expect(stripped).toContain("ADD COLUMN IF NOT EXISTS last_earned_at TIMESTAMPTZ");
      expect(stripped).toContain("ADD COLUMN IF NOT EXISTS earned_count INT NOT NULL DEFAULT 0");
      expect(stripped).toContain("ADD COLUMN IF NOT EXISTS today_earned_count INT NOT NULL DEFAULT 0");
      expect(stripped).toContain("SECURITY DEFINER");
      expect(stripped).toContain("SET search_path = pg_catalog, public");
      expect(stripped).toContain(
        "DROP FUNCTION IF EXISTS public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT);",
      );
      expect(stripped).toContain(
        "REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) FROM PUBLIC, anon, authenticated;",
      );
      expect(stripped).toContain(
        "GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) TO service_role;",
      );
      expect(stripped).not.toMatch(/\bILIKE\b/i);
    });

    it("bases FREQUENCY_CAP_REACHED, RETARGET_COOLDOWN, and bonus_seconds clamp on last_earned_at (not last_viewed_at)", () => {
      expect(stripped).toContain("p_skip_progress_counter BOOLEAN DEFAULT FALSE");
      expect(stripped).toContain("v_has_prior_earn :=");
      expect(stripped).toContain("v_effective_earned_count >=");
      expect(stripped).toContain("IF v_has_prior_earn AND v_effective_today_earns >= v_daily_user_cap THEN");
      expect(stripped).toContain("IF v_has_prior_earn AND v_effective_last_earned_at IS NOT NULL THEN");
      expect(stripped).toContain("EXTRACT(EPOCH FROM (now() - v_effective_last_earned_at))");
      expect(stripped).not.toContain("EXTRACT(EPOCH FROM (now() - v_last_viewed_at))");
      expect(stripped).toContain("v_next_clicks := CASE WHEN v_skip_progress THEN v_current_clicks ELSE v_current_clicks + 1 END;");
      expect(stripped).toContain("IF NOT v_skip_progress AND (NOT FOUND OR COALESCE(v_existing_views, 0) = 0) AND v_effective_cap > 1 THEN");
      expect(stripped).toContain("earned_count = GREATEST(COALESCE(public.ad_impressions.earned_count, 0), v_effective_earned_count) + 1");
      expect(stripped).toContain("last_earned_at = now()");
      expect(stripped).toContain("'progress_skipped', v_skip_progress");
    });

    it("preserves Rec #5 (write_double_entry_ledger_pair & payments check) and Rec #11 (authoritative rate)", () => {
      expect(stripped).toContain("public.payments statement table is missing");
      expect(stripped).toContain("PERFORM public.write_double_entry_ledger_pair(");
      expect(stripped).toContain("v_bonus_seconds := LEAST(GREATEST(COALESCE(p_bonus_seconds, 0), 0), 20);");
      expect(stripped).toContain("v_attention_share := 0.492 + (v_bonus_seconds::NUMERIC / 20.0) * 0.328;");
      expect(stripped).not.toMatch(/v_earn_rate\s*:=\s*.*p_expected_rate/);
    });
  });

  describe("2. Web checkRetargetCooldownGate uses last_earned_at (never /api/seen last_viewed_at)", () => {
    it("allows first Earn+ when ad_impressions only has a recent /api/seen row (last_earned_at = null, total_earned = 0)", async () => {
      const now = Date.now();
      const redisMock = {
        get: vi.fn(async () => null),
        del: vi.fn(async () => 1),
      };
      const supabaseMock = {
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    view_count: 1,
                    earned_count: 0,
                    last_earned_at: null,
                    total_earned: 0,
                    last_viewed_at: new Date(now - 25_000).toISOString(),
                  },
                  error: null,
                }),
              }),
            }),
          }),
        })),
      };
      vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: supabaseMock }));

      const { checkRetargetCooldownGate } = await import("@/lib/earn/claimPostProcess");
      const res = await checkRetargetCooldownGate({
        adId: "ad-retarget-1",
        emailKey: "viewer@test.com",
        now,
        dailyRetargetCap: 1,
        earnCdKey: "ad:earn_cd:viewer@test.com:ad-retarget-1",
        adIdToUnlock: "ad-retarget-1",
      });
      expect(res).toBeNull();
    });

    it("blocks immediate Earn+ #2 with 429 RETARGET_COOLDOWN when last_earned_at is recent", async () => {
      const now = Date.now();
      const supabaseMock = {
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    view_count: 1,
                    earned_count: 1,
                    last_earned_at: new Date(now - 60_000).toISOString(),
                    total_earned: 12.3,
                    last_viewed_at: new Date(now - 60_000).toISOString(),
                  },
                  error: null,
                }),
              }),
            }),
          }),
        })),
      };
      vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(async () => null) }, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: supabaseMock }));

      const { checkRetargetCooldownGate } = await import("@/lib/earn/claimPostProcess");
      const res = await checkRetargetCooldownGate({
        adId: "ad-retarget-1",
        emailKey: "viewer@test.com",
        now,
        dailyRetargetCap: 1,
        earnCdKey: "ad:earn_cd:viewer@test.com:ad-retarget-1",
        adIdToUnlock: "ad-retarget-1",
      });
      expect(res?.errorResponse?.status).toBe(429);
      const body = await res!.errorResponse!.json();
      expect(body.code).toBe("RETARGET_COOLDOWN");
    });

    it("handles pre-migration DB (missing last_earned_at column): zero total_earned passes, positive total_earned blocks", async () => {
      const now = Date.now();
      let selectCalls = 0;
      let totalEarnedVal = 0;
      const supabaseMock = {
        from: vi.fn(() => ({
          select: (cols: string) => {
            selectCalls++;
            const missingNewCol = cols.includes("last_earned_at");
            return {
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () =>
                    missingNewCol
                      ? { data: null, error: { code: "42703", message: "column last_earned_at does not exist" } }
                      : {
                          data: {
                            view_count: 1,
                            total_earned: totalEarnedVal,
                            last_viewed_at: new Date(now - 60_000).toISOString(),
                          },
                          error: null,
                        },
                }),
              }),
            };
          },
        })),
      };
      vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(async () => null) }, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: supabaseMock }));

      const { checkRetargetCooldownGate } = await import("@/lib/earn/claimPostProcess");

      // Case 1: seen-only legacy row (total_earned = 0) -> MUST NOT deadlock
      const allowRes = await checkRetargetCooldownGate({
        adId: "ad-retarget-legacy",
        emailKey: "viewer@test.com",
        now,
        dailyRetargetCap: 1,
        earnCdKey: "ad:earn_cd:viewer@test.com:ad-retarget-legacy",
        adIdToUnlock: "ad-retarget-legacy",
      });
      expect(selectCalls).toBe(2);
      expect(allowRes).toBeNull();

      // Case 2: genuinely earned legacy row (total_earned > 0) -> MUST block with 429 RETARGET_COOLDOWN
      totalEarnedVal = 12.3;
      const blockRes = await checkRetargetCooldownGate({
        adId: "ad-retarget-legacy",
        emailKey: "viewer@test.com",
        now,
        dailyRetargetCap: 1,
        earnCdKey: "ad:earn_cd:viewer@test.com:ad-retarget-legacy",
        adIdToUnlock: "ad-retarget-legacy",
      });
      expect(blockRes?.errorResponse?.status).toBe(429);
      const body = await blockRes!.errorResponse!.json();
      expect(body.code).toBe("RETARGET_COOLDOWN");
    });
  });

  describe("3. Web token coordination: Poll Vote/Seen -> Earn+ (no double count, still earnable)", () => {
    it("pohHmacChecks detects used:feed_progress without rejecting Earn+ as TOKEN_REPLAYED", async () => {
      const now = Date.now();
      const servedAt = now - 30_000;
      const viewStartedAt = now - 25_000;
      const adId = "ad-poll-1";
      const email = "viewer@test.com";
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`);
      const viewToken = signHmacSha384(`view:${adId}:${email}:${viewStartedAt}:${servedAt}`);
      const tokenHash = sha256Hex(token);

      const kv = new Map<string, string>([
        [`used:feed_progress:${tokenHash}`, "1"],
      ]);

      const redisMock = {
        pipeline: () => {
          const ops: Array<() => [null, unknown]> = [];
          const p = {
            get: (k: string) => {
              ops.push(() => [null, kv.get(k) ?? null]);
              return p;
            },
            exists: (k: string) => {
              ops.push(() => [null, kv.has(k) ? 1 : 0]);
              return p;
            },
            exec: async () => ops.map((fn) => fn()),
          };
          return p;
        },
        get: async (k: string) => kv.get(k) ?? null,
        exists: async (k: string) => (kv.has(k) ? 1 : 0),
      };

      vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));

      const { verifyEarnHmacAndDwell } = await import("@/lib/earn/pohHmacChecks");
      const out = await verifyEarnHmacAndDwell(
        {
          adId,
          type: "earn",
          emailKey: email,
          rawEmail: email,
          token,
          servedAt: String(servedAt),
          viewToken,
          viewStartedAt: String(viewStartedAt),
          telemetry: makeHumanTelemetry(),
        },
        null,
      );

      expect(out.earlyReturn).toBeUndefined();
      expect(out.progressAlreadyCounted).toBe(true);
    });

    it("Web processEarnClaim skips reserveAdBudgetSlot, bufferAdImpression, and user:freq* when progressAlreadyCounted=true, and retries 6-arg on 42883", async () => {
      const reserveAdBudgetSlot = vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }));
      const releaseAdBudgetSlot = vi.fn(async () => {});
      const bufferAdImpression = vi.fn(async () => {});
      const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
      const pipeCmds: string[] = [];

      const redisMock = {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
        sadd: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
        hincrby: vi.fn(async (k: string) => {
          pipeCmds.push(`HINCRBY:${k}`);
          return 1;
        }),
        hset: vi.fn(async (k: string) => {
          pipeCmds.push(`HSET:${k}`);
          return 1;
        }),
        incr: vi.fn(async () => 1),
        pipeline: () => {
          const p: Record<string, unknown> = {
            set: () => p,
            del: () => p,
            incr: () => p,
            hincrby: (k: string) => {
              pipeCmds.push(`HINCRBY:${k}`);
              return p;
            },
            hset: (k: string) => {
              pipeCmds.push(`HSET:${k}`);
              return p;
            },
            expire: () => p,
            sadd: () => p,
            get: () => p,
            exec: async () => [],
          };
          return p;
        },
      };

      const supabaseMock = {
        rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
          rpcCalls.push({ fn, params });
          if (fn === "claim_ad_earning_atomic" && "p_skip_progress_counter" in params) {
            return {
              data: null,
              error: { code: "42883", message: "could not find the function claim_ad_earning_atomic(p_skip_progress_counter)" },
            };
          }
          return {
            data: {
              success: true,
              code: "CLAIMED",
              new_balance: 112.3,
              net_credited: 12.3,
              clicks: 501,
              views_used: 1,
              max_views: 1,
              is_monetized: true,
              raw_cpi: 25,
              bonus_seconds: 0,
              affiliate_credited: true,
              agent_commission_applied: true,
            },
            error: null,
          };
        }),
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        })),
      };

      vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: supabaseMock }));
      vi.doMock("@/lib/utils/cache", () => ({
        atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
        getCachedProfile: vi.fn(async () => ({ monetized: "true", monetization_clicks: 501 })),
        setCachedProfile: vi.fn(async () => {}),
        publishLiveBalanceUpdate: vi.fn(async () => {}),
        evictAdFromL1FeedCaches: vi.fn(),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        reserveAdBudgetSlot,
        releaseAdBudgetSlot,
        bufferAdImpression,
        recordL1UserAdImpression: vi.fn(),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdImpressionTelemetry: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: vi.fn(async () => {}) }));

      const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
      const req = new NextRequest("http://localhost:3000/api/earn", { method: "POST" });

      const out = await processEarnClaim({
        request: req,
        adId: "ad-poll-1",
        emailKey: "viewer@test.com",
        rawCpi: 25,
        bonusSeconds: 0,
        attentionSharePercent: 0.492,
        now: Date.now(),
        logToTerminal: () => {},
        cachedProf: { monetized: "true", monetization_clicks: 501 },
        adDetail: { id: "ad-poll-1", user_email: "owner@test.com", user_frequency_cap: 1, campaign_days: 1 },
        progressAlreadyCounted: true,
      });

      expect(out.errorResponse).toBeUndefined();
      expect(out.earnedRateNumber).toBe(12.3);
      // MUST NOT reserve/decrement paid budget or buffer a second impression!
      expect(reserveAdBudgetSlot).not.toHaveBeenCalled();
      expect(releaseAdBudgetSlot).not.toHaveBeenCalled();
      expect(bufferAdImpression).not.toHaveBeenCalled();
      // First RPC passes p_skip_ad_counter: true & p_skip_progress_counter: true; retries 6-arg on 42883
      expect(rpcCalls[0].params.p_skip_ad_counter).toBe(true);
      expect(rpcCalls[0].params.p_skip_progress_counter).toBe(true);
      expect(rpcCalls[1].params.p_skip_ad_counter).toBe(true);
      expect("p_skip_progress_counter" in rpcCalls[1].params).toBe(false);
      // MUST NOT double-increment user:freq / user:freq_lifetime / user:pacing
      expect(pipeCmds.some((c) => c.includes("user:freq"))).toBe(false);
      expect(pipeCmds.some((c) => c.includes("user:pacing"))).toBe(false);
    });
  });

  describe("4. Web /api/seen exhaustion check (distinguishes -1 uninitialized vs 0 exhausted vs >=1 reserved; mutual & platform unaffected)", () => {
    function setupWebSeenMocks(opts: {
      adRow: Record<string, unknown>;
      reserveResult?: { reserved: boolean; exhausted: boolean; fallbackToDbCounter: boolean };
      tokenAlreadyBurned?: boolean;
    }) {
      const reserveAdBudgetSlot = vi.fn(
        async () => opts.reserveResult ?? { reserved: true, exhausted: false, fallbackToDbCounter: false },
      );
      const releaseAdBudgetSlot = vi.fn(async () => {});
      const recordCoalescedAdSeen = vi.fn(async () => 10);
      const recordUserClickProgress = vi.fn(async () => ({
        clicksCount: 101,
        isMonetized: false,
        atwTier: "ATW1",
        isExempt: false,
        attentionWorthScore: 0.1,
        milestoneNotified: false,
        monetizationUnlocked: false,
        atwUpgraded: false,
      }));
      const evictExhaustedAdCaches = vi.fn(async () => {});

      const redisSetKeys: string[] = [];
      const redisMock = {
        get: vi.fn(async (k: string) => {
          if (k.startsWith("ad:detail:")) return JSON.stringify(opts.adRow);
          return null;
        }),
        exists: vi.fn(async (k: string) => {
          if (opts.tokenAlreadyBurned && k.startsWith("used:feed_progress:")) return 1;
          return 0;
        }),
        hget: vi.fn(async () => "0"),
        set: vi.fn(async (k: string) => {
          redisSetKeys.push(k);
          if (opts.tokenAlreadyBurned && k.startsWith("used:feed_progress:")) return null;
          return "OK";
        }),
        del: vi.fn(async () => 1),
        hset: vi.fn(async () => 1),
        sadd: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
        eval: vi.fn(async () => [1, 5]),
      };

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@test.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => ({ allowed: true, limit: 2, count: 1, resetInSeconds: 3600 })),
        resolveDailyRetargetMultiplier: vi.fn(() => 1),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        reserveAdBudgetSlot,
        releaseAdBudgetSlot,
        recordCoalescedAdSeen,
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({ recordUserClickProgress }));
      vi.doMock("@/lib/earn/claimPostProcess", () => ({ evictExhaustedAdCaches }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdImpressionTelemetry: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/timeseriesBuffer", () => ({ recordLiveTimeseriesTick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: () => ({
              eq: () => ({
                eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
                maybeSingle: async () => ({ data: opts.adRow, error: null }),
                limit: async () => ({ data: [], error: null }),
              }),
            }),
          })),
        },
      }));

      return {
        reserveAdBudgetSlot,
        releaseAdBudgetSlot,
        recordCoalescedAdSeen,
        recordUserClickProgress,
        evictExhaustedAdCaches,
        redisSetKeys,
      };
    }

    it("rejects exhausted paid campaign (ad:budget_rem === 0) without buffering impressions or incrementing monetization_clicks, and evicts caches", async () => {
      const spies = setupWebSeenMocks({
        adRow: {
          id: "ad-exhausted-1",
          user_email: "owner@test.com",
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 100,
          user_frequency_cap: 1,
          is_admin_post: false,
        },
        reserveResult: { reserved: false, exhausted: true, fallbackToDbCounter: false },
      });

      const { POST } = await import("@/app/api/seen/route");
      const servedAt = Date.now() - 5_000;
      const token = signHmacSha384(`ad-exhausted-1:viewer@test.com:${servedAt}`);
      const req = new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        body: JSON.stringify({ adId: "ad-exhausted-1", token, servedAt: String(servedAt) }),
      });

      const res = await POST(req);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.code).toBe("CAMPAIGN_COMPLETED");
      expect(body.exhausted).toBe(true);
      expect(spies.reserveAdBudgetSlot).toHaveBeenCalledWith("ad-exhausted-1");
      expect(spies.evictExhaustedAdCaches).toHaveBeenCalledWith("ad-exhausted-1");
      expect(spies.recordCoalescedAdSeen).not.toHaveBeenCalled();
      expect(spies.recordUserClickProgress).not.toHaveBeenCalled();
      // MUST NOT burn used:feed_progress when exhausted!
      expect(spies.redisSetKeys.some((k) => k.startsWith("used:feed_progress:"))).toBe(false);
    });

    it("returns duplicate:true when Earn+ already burned used:feed_progress (zero double-count)", async () => {
      const spies = setupWebSeenMocks({
        adRow: {
          id: "ad-already-earned-1",
          user_email: "owner@test.com",
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 10,
          user_frequency_cap: 1,
          is_admin_post: false,
        },
        tokenAlreadyBurned: true,
      });

      const { POST } = await import("@/app/api/seen/route");
      const servedAt = Date.now() - 5_000;
      const token = signHmacSha384(`ad-already-earned-1:viewer@test.com:${servedAt}`);
      const req = new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        body: JSON.stringify({ adId: "ad-already-earned-1", token, servedAt: String(servedAt) }),
      });

      const res = await POST(req);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.duplicate).toBe(true);
      expect(spies.reserveAdBudgetSlot).not.toHaveBeenCalled();
      expect(spies.recordCoalescedAdSeen).not.toHaveBeenCalled();
      expect(spies.recordUserClickProgress).not.toHaveBeenCalled();
    });

    it("NEVER touches paid ad:budget_rem for mutual target views even when paid impressions are exhausted", async () => {
      const spies = setupWebSeenMocks({
        adRow: {
          id: "ad-mutual-1",
          user_email: "owner@test.com",
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 100,
          mutual_targets: ["viewer@test.com"],
          mutual_impression_count: 0,
          user_frequency_cap: 1,
          is_admin_post: false,
        },
        reserveResult: { reserved: false, exhausted: true, fallbackToDbCounter: false },
      });

      const { POST } = await import("@/app/api/seen/route");
      const servedAt = Date.now() - 5_000;
      const token = signHmacSha384(`ad-mutual-1:viewer@test.com:${servedAt}`);
      const req = new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        body: JSON.stringify({ adId: "ad-mutual-1", token, servedAt: String(servedAt) }),
      });

      const res = await POST(req);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.isMutualView).toBe(true);
      expect(spies.reserveAdBudgetSlot).not.toHaveBeenCalled();
      expect(spies.evictExhaustedAdCaches).not.toHaveBeenCalled();
      expect(spies.recordCoalescedAdSeen).toHaveBeenCalledTimes(1);
    });

    it("NEVER touches paid ad:budget_rem for platform posts", async () => {
      const spies = setupWebSeenMocks({
        adRow: {
          id: "ad-platform-1",
          user_email: "admin@test.com",
          cost_per_impression: 0,
          impressions: 0,
          impression_count: 0,
          user_frequency_cap: 1,
          is_admin_post: true,
        },
        reserveResult: { reserved: false, exhausted: true, fallbackToDbCounter: false },
      });

      const { POST } = await import("@/app/api/seen/route");
      const servedAt = Date.now() - 5_000;
      const token = signHmacSha384(`ad-platform-1:viewer@test.com:${servedAt}`);
      const req = new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        body: JSON.stringify({ adId: "ad-platform-1", token, servedAt: String(servedAt) }),
      });

      const res = await POST(req);
      expect(res.status).toBe(200);
      expect(spies.reserveAdBudgetSlot).not.toHaveBeenCalled();
      expect(spies.evictExhaustedAdCaches).not.toHaveBeenCalled();
      expect(spies.recordCoalescedAdSeen).toHaveBeenCalledTimes(1);
    });
  });

  describe("5. Edge parity: earn-payout tokenAndArchive, campaigns-action engagementSeenClick & earn-payout engagementActions", () => {
    it("Edge checkEdgeEarnTokenReplay reports progressAlreadyCounted=true without rejecting Earn+ as TOKEN_REPLAYED", async () => {
      const token = "feed-tok-123";
      const tokenHash = sha256Hex(token);
      const upstashPipeline = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((cmd) => {
          if (cmd[0] === "EXISTS" && cmd[1] === `used:feed_progress:${tokenHash}`) {
            return { result: 1 };
          }
          if (cmd[0] === "EXISTS") {
            return { result: 0 };
          }
          return { result: null };
        }),
      );

      const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}) },
        "../_shared/cors.ts": { jsonResponse: makeJson },
        "../_shared/rateLimit.ts": { upstashPipeline },
      }) as {
        checkEdgeEarnTokenReplay: (
          email: string,
          tok: string,
          telKey?: string,
        ) => Promise<{ ok: boolean; tokenHash?: string; progressAlreadyCounted?: boolean }>;
      };

      const res = await mod.checkEdgeEarnTokenReplay("viewer@test.com", token, "used:telemetry:abc");
      expect(res.ok).toBe(true);
      expect(res.tokenHash).toBe(tokenHash);
      expect(res.progressAlreadyCounted).toBe(true);
    });

    it("Edge campaigns-action handleRecordSeen rejects exhausted ad (budget {0, 0}) without calling record_ad_seen or increment_user_click_progress", async () => {
      const evictExhaustedAdCachesEdge = vi.fn(async () => {});
      const reserveCampaignBudgetSlotEdge = vi.fn(async () => ({
        reserved: false,
        exhausted: true,
        fallbackToDbCounter: false,
      }));
      const tryBurnSeenFeedProgressWithStatus = vi.fn(async () => "ok");
      const rpc = vi.fn(async () => ({ data: { success: true }, error: null }));

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
        "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
          upstashPipeline: async () => [
            { result: null },
            { result: "OK" },
            { result: "OK" },
            { result: "0" },
          ],
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
        },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, unavailable: false, limit: 2, count: 1, resetInSeconds: 3600 }),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: vi.fn(),
          evictExhaustedAdCachesEdge,
          finalizeSeenUserProgress: vi.fn(),
          handleRecordHighlightImpression: vi.fn(),
          releaseCampaignBudgetSlotEdge: vi.fn(async () => {}),
          reserveCampaignBudgetSlotEdge,
          tryBurnSeenFeedProgressWithStatus,
          verifySignedFeedTokenEdge: async () => ({ ok: true, token: "t1", nowMs: Date.now(), tokenScope: "feed" }),
        },
      }) as {
        handleRecordSeen: (sb: unknown, email: string, body: Record<string, unknown>) => Promise<Response>;
      };

      const sb = {
        rpc,
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () =>
                table === "users"
                  ? { data: { id: "u1", ad_account_status: "active", monetization_clicks: 10 }, error: null }
                  : {
                      data: {
                        id: "ad-ex-edge",
                        user_email: "owner@test.com",
                        is_paused: false,
                        completed_at: null,
                        is_admin_post: false,
                        cost_per_impression: 25,
                        impressions: 50,
                        impression_count: 50,
                        mutual_targets: [],
                        user_frequency_cap: 1,
                      },
                      error: null,
                    },
            }),
          }),
        }),
      };

      const res = await mod.handleRecordSeen(sb, "viewer@test.com", { adId: "ad-ex-edge" });
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.code).toBe("CAMPAIGN_COMPLETED");
      expect(body.exhausted).toBe(true);
      expect(reserveCampaignBudgetSlotEdge).toHaveBeenCalledTimes(1);
      expect(evictExhaustedAdCachesEdge).toHaveBeenCalledTimes(1);
      // MUST NOT burn used:feed_progress when exhausted!
      expect(tryBurnSeenFeedProgressWithStatus).not.toHaveBeenCalled();
      expect(rpc).not.toHaveBeenCalledWith("record_ad_seen", expect.anything());
      expect(rpc).not.toHaveBeenCalledWith("increment_user_click_progress", expect.anything());
    });

    it("Edge campaigns-action reserveCampaignBudgetSlotEdge distinguishes -1 (uninitialized) vs 0 (exhausted) vs 1 (reserved)", async () => {
      let luaReturn: unknown = [-1, 0];
      const pipelineCalls: Array<Array<Array<string | number>>> = [];
      const upstashPipeline = vi.fn(async (cmds: Array<Array<string | number>>) => {
        pipelineCalls.push(cmds);
        return cmds.map((c) => {
          if (c[0] === "EVAL") {
            const out = luaReturn;
            if (Array.isArray(luaReturn) && luaReturn[0] === -1) luaReturn = [1, 4];
            return { result: out };
          }
          if (c[0] === "HGET") return { result: "5" };
          return { result: "OK" };
        });
      });

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: vi.fn() },
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}) },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/highlightImpressionToken.ts": {
          HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
          HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
          HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
          HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
          HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
          verifyHighlightImpressionTokenEdge: vi.fn(async () => ({ valid: true, expSec: 9999999999 })),
        },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({})) },
        "../_shared/rateLimit.ts": { checkEdgeRateLimit: vi.fn(), upstashPipeline },
      }) as {
        reserveCampaignBudgetSlotEdge: (
          adRow: Record<string, unknown>,
          adId: string,
        ) => Promise<{ reserved: boolean; exhausted: boolean; fallbackToDbCounter: boolean }>;
      };

      // Case 1: uninitialized (-1) -> seeds remaining = 100 - 90 - 5 = 5, then reserves (1 -> 4)
      const uninitRes = await mod.reserveCampaignBudgetSlotEdge(
        { impressions: 100, impression_count: 90, is_admin_post: false },
        "ad-init-1",
      );
      expect(uninitRes).toEqual({ reserved: true, exhausted: false, fallbackToDbCounter: false });
      expect(pipelineCalls.some((batch) => batch.some((c) => c[0] === "SET" && c[1] === "ad:budget_rem:ad-init-1" && c[2] === "5"))).toBe(true);

      // Case 2: exhausted (0) -> returns exhausted: true immediately
      luaReturn = [0, 0];
      const exRes = await mod.reserveCampaignBudgetSlotEdge(
        { impressions: 100, impression_count: 90, is_admin_post: false },
        "ad-ex-1",
      );
      expect(exRes).toEqual({ reserved: false, exhausted: true, fallbackToDbCounter: false });
    });

    it("Edge earn-payout handleSeenAction rejects exhausted ad without calling record_ad_seen or increment_user_click_progress, and allows mutual views", async () => {
      const archiveExhaustedAd = vi.fn(async () => {});
      const reserveEdgeAdBudgetSlot = vi.fn(async () => ({
        reserved: false,
        exhausted: true,
        skipAdCounter: false,
      }));
      const rpc = vi.fn(async () => ({ data: { success: true, impression_count: 0, mutual_impression_count: 1 }, error: null }));

      const mod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        "../_shared/atwEngine.ts": {
          computeAtwTierDetails: () => ({ tier: "ATW1", tierLevel: 1, effectiveClicks: 10, holdingCap: 30000, isUnlimited: false }),
        },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline: async (cmds: Array<Array<string | number>>) =>
            cmds.map((c) => {
              if (c[0] === "SET") return { result: "OK" };
              if (c[0] === "HGET") return { result: "0" };
              if (c[0] === "EVAL") return { result: [1, 1, 3600] };
              return { result: null };
            }),
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeMutualLockAndPace: vi.fn(),
          archiveExhaustedAd,
          extractFeedTokenParams: () => ({ token: "tok", servedAtRaw: String(Date.now() - 5_000) }),
          getEarnSigningCandidateSecrets: () => [EARN_SECRET],
          getEarnSigningSecret: () => EARN_SECRET,
          hashEdgeToken: async () => "hash",
          releaseEdgeMutualLock: vi.fn(),
          signHmacToken: vi.fn(),
          tryBurnEdgeFeedProgressWithStatus: async () => "ok",
          verifyFeedTokenMandatory: async () => null,
          verifyHmacToken: async () => true,
        },
        "./claimGuards.ts": {
          releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
          reserveEdgeAdBudgetSlot,
        },
      }) as {
        handleSeenAction: (
          sb: unknown,
          adId: string,
          cleanEmail: string,
          reqEmail: string,
          body: Record<string, unknown>,
        ) => Promise<Response>;
      };

      const makeSb = (mutualTargets: string[]) => ({
        rpc,
        from: (table: string) => ({
          update: () => ({ eq: async () => ({ error: null }) }),
          select: () => ({
            eq: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
              maybeSingle: async () =>
                table === "users"
                  ? { data: { id: "u1", ad_account_status: "active", monetization_clicks: 10 }, error: null }
                  : {
                      data: {
                        id: "ad-edge-1",
                        user_email: "owner@test.com",
                        is_paused: false,
                        completed_at: null,
                        is_admin_post: false,
                        cost_per_impression: 25,
                        impressions: 50,
                        impression_count: 50,
                        mutual_targets: mutualTargets,
                        mutual_impression_count: 0,
                        user_frequency_cap: 1,
                      },
                      error: null,
                    },
            }),
          }),
        }),
      });

      // Paid exhausted -> 400 CAMPAIGN_COMPLETED, zero RPC counts
      const exRes = await mod.handleSeenAction(makeSb([]), "ad-edge-1", "viewer@test.com", "viewer@test.com", {});
      expect(exRes.status).toBe(400);
      expect((await exRes.json()).code).toBe("CAMPAIGN_COMPLETED");
      expect(archiveExhaustedAd).toHaveBeenCalledTimes(1);
      expect(rpc).not.toHaveBeenCalledWith("record_ad_seen", expect.anything());
      expect(rpc).not.toHaveBeenCalledWith("increment_user_click_progress", expect.anything());

      // Mutual view on same exhausted ad -> 200 OK, paid budget untouched
      reserveEdgeAdBudgetSlot.mockClear();
      const mutRes = await mod.handleSeenAction(
        makeSb(["viewer@test.com"]),
        "ad-edge-1",
        "viewer@test.com",
        "viewer@test.com",
        {},
      );
      expect(mutRes.status).toBe(200);
      expect((await mutRes.json()).isMutualView).toBe(true);
      expect(reserveEdgeAdBudgetSlot).not.toHaveBeenCalled();
    });

    it("Edge claimProcessor and claimFallback align with Web on last_earned_at & progressAlreadyCounted", () => {
      const edgeClaimSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/earn-payout/claimProcessor.ts"),
        "utf8",
      );
      const edgeFallbackSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/earn-payout/claimFallback.ts"),
        "utf8",
      );
      const edgeActionsSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/earn-payout/engagementActions.ts"),
        "utf8",
      );

      expect(edgeClaimSrc).toContain("last_earned_at");
      expect(edgeClaimSrc).toContain("p_skip_progress_counter: true");
      expect(edgeClaimSrc).toContain("progressAlreadyCounted");
      expect(edgeClaimSrc).not.toContain("if (budgetSlot.skipAdCounter) {\n      postEarnCmds.push([\"HINCRBY\", \"buffer:ad_impressions\"");
      expect(edgeFallbackSrc).toContain("last_earned_at");
      expect(edgeFallbackSrc).toContain("earned_count");
      expect(edgeFallbackSrc).toContain("today_earned_count");
      expect(edgeFallbackSrc).toContain("progressAlreadyCounted");
      expect(edgeActionsSrc).not.toContain("SEEN_DECREMENT_BUDGET_IF_INIT_LUA");
    });
  });

  describe("6. Deep runtime verification: claimFallback earn_count advancement, rollback & Poll Vote budget sync", () => {
    it("Web claimFallback advances earned_count from effectiveEarnedCount on pre-migration row and preserves addsactive on rollback when progressAlreadyCounted=true", async () => {
      const now = Date.now();
      const impUpdates: Array<{ patch: Record<string, unknown>; eqs: Array<[string, unknown]> }> = [];
      const adUpdates: Array<Record<string, unknown>> = [];
      let userUpdateShouldConflict = false;
      const oldEarnedIso = new Date(now - 25 * 3600 * 1000).toISOString();

      const supabaseMock = {
        rpc: vi.fn(async () => ({ data: null, error: null })),
        from: vi.fn((table: string) => {
          let op: "select" | "update" | "insert" | "delete" = "select";
          let patch: Record<string, unknown> = {};
          const eqs: Array<[string, unknown]> = [];
          const q: Record<string, unknown> = {
            select: () => q,
            update: (p: Record<string, unknown>) => {
              op = "update";
              patch = p;
              if (table === "ad_impressions") impUpdates.push({ patch: p, eqs });
              if (table === "addsactive") adUpdates.push(p);
              return q;
            },
            insert: async () => ({ data: null, error: null }),
            delete: () => {
              op = "delete";
              return q;
            },
            eq: (k: string, v: unknown) => {
              eqs.push([k, v]);
              return q;
            },
            is: () => q,
            maybeSingle: async () => {
              if (table === "users") {
                if (op === "update") {
                  return userUpdateShouldConflict
                    ? { data: null, error: null }
                    : { data: { id: "u1" }, error: null };
                }
                return {
                  data: {
                    id: "u1",
                    balance: 100,
                    monetization_clicks: 500,
                    monetized: "true",
                    has_cancelled_monetization: false,
                    atw_tier: "ATW1",
                    attention_worth_score: 0.1,
                    is_affiliate: false,
                    is_career: false,
                    mutuals: [],
                  },
                  error: null,
                };
              }
              if (table === "deactivated_users") return { data: null, error: null };
              if (table === "addsactive") {
                return {
                  data: {
                    id: "ad-ret-1",
                    user_email: "owner@test.com",
                    cost_per_impression: 25,
                    user_frequency_cap: 2,
                    impressions: 100,
                    impression_count: 100,
                    completed_at: null,
                    is_paused: false,
                    is_admin_post: false,
                    mutual_targets: [],
                    campaign_days: 2,
                    created_at: new Date(now - 2 * 86400_000).toISOString(),
                    approved_at: new Date(now - 2 * 86400_000).toISOString(),
                    ad_type: "business",
                  },
                  error: null,
                };
              }
              if (table === "ad_impressions") {
                if (op === "update") return { data: { id: "imp-1" }, error: null };
                return {
                  data: {
                    id: "imp-1",
                    view_count: 1,
                    today_view_count: 1,
                    last_viewed_at: oldEarnedIso,
                    earned_count: 0, // pre-migration row had 1 earn (total_earned > 0) before column was added
                    today_earned_count: 0,
                    last_earned_at: null,
                    total_earned: 12.3,
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            },
          };
          return q;
        }),
      };

      vi.doMock("@/lib/redis", () => ({ default: { sadd: vi.fn(async () => 1) }, isRedisReady: () => false }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: supabaseMock }));
      vi.doMock("@/lib/impressionBuffer", () => ({ bufferAdImpression: vi.fn(async () => {}) }));
      vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })),
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        computeEarnRetargetSpacingMs: (dailyCap: number) => Math.floor(86400_000 / Math.max(1, dailyCap)),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        registerL1FeedEvictionHandler: vi.fn(),
      }));

      const { runEarnClaimFallback } = await import("@/lib/earn/claimFallback");

      // Case A: success with progressAlreadyCounted=true -> advances earned_count to 2 (NOT 1), skips clicks & view_count & addsactive
      const okRes = await runEarnClaimFallback({
        adId: "ad-ret-1",
        emailKey: "viewer@test.com",
        adIdToUnlock: null,
        rawCpi: 25,
        bonusSeconds: 0,
        now,
        evictExhaustedAdCaches: async () => {},
        progressAlreadyCounted: true,
      });
      expect(okRes.errorResponse).toBeUndefined();
      expect(okRes.liveClicks).toBe(500);
      expect(impUpdates[0].patch.earned_count).toBe(2);
      expect(impUpdates[0].patch.view_count).toBeUndefined();
      expect(adUpdates).toHaveLength(0);

      // Case B: BALANCE_CONFLICT with progressAlreadyCounted=true -> rolls back via last_earned_at & NEVER decrements addsactive
      impUpdates.length = 0;
      adUpdates.length = 0;
      userUpdateShouldConflict = true;
      const conflictRes = await runEarnClaimFallback({
        adId: "ad-ret-1",
        emailKey: "viewer@test.com",
        adIdToUnlock: null,
        rawCpi: 25,
        bonusSeconds: 0,
        now,
        evictExhaustedAdCaches: async () => {},
        progressAlreadyCounted: true,
      });
      expect(conflictRes.errorResponse?.status).toBe(409);
      expect(adUpdates).toHaveLength(0);
      expect(impUpdates.length).toBe(2);
      expect(impUpdates[1].eqs.some(([k]) => k === "last_earned_at")).toBe(true);
      expect(impUpdates[1].patch.last_earned_at).toBeNull();
      expect(impUpdates[1].patch.earned_count).toBe(0);
    });

    it("Web processNewPollVoteSideEffects reserves ad:budget_rem before burning used:feed_progress and skips burning when exhausted", async () => {
      const now = Date.now();
      const servedAt = now - 5_000;
      const adId = "ad-poll-budget-1";
      const email = "viewer@test.com";
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`);
      const redisSetKeys: string[] = [];

      const reserveAdBudgetSlot = vi.fn(async () => ({
        reserved: false,
        exhausted: true,
        fallbackToDbCounter: false,
      }));
      const recordCoalescedAdSeen = vi.fn(async () => 100);
      const recordUserClickProgress = vi.fn(async () => ({
        clicksCount: 10,
        isMonetized: false,
        atwTier: "ATW1",
        isExempt: false,
        attentionWorthScore: 0.1,
        monetizationUnlocked: false,
        atwUpgraded: false,
        milestoneNotified: false,
      }));

      vi.doMock("@/lib/redis", () => ({
        default: {
          exists: vi.fn(async () => 0),
          set: vi.fn(async (k: string) => {
            redisSetKeys.push(k);
            return "OK";
          }),
          del: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        reserveAdBudgetSlot,
        releaseAdBudgetSlot: vi.fn(async () => {}),
        recordCoalescedAdSeen,
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({ recordUserClickProgress }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));

      const { processNewPollVoteSideEffects } = await import("@/app/api/campaigns/poll/vote/pollVoteHelpers");
      const req = new NextRequest("http://localhost:3000/api/campaigns/poll/vote", { method: "POST" });

      await processNewPollVoteSideEffects({
        request: req,
        body: { token, servedAt: String(servedAt) },
        adId,
        emailLower: email,
        adOwnerEmail: "owner@test.com",
        targetAd: {
          id: adId,
          is_admin_post: false,
          impressions: 100,
          impression_count: 100,
          user_frequency_cap: 1,
          mutual_targets: [],
        },
        token,
        validSignedToken: true,
        isRecentlyCompleted: false,
        now,
      });

      expect(reserveAdBudgetSlot).toHaveBeenCalledWith(adId);
      expect(redisSetKeys.some((k) => k.startsWith("used:feed_progress:"))).toBe(false);
      expect(recordCoalescedAdSeen).not.toHaveBeenCalled();
      expect(recordUserClickProgress).not.toHaveBeenCalled();
    });

    it("Edge claimFallback advances earned_count from effectiveEarnedCount and rolls back via last_earned_at when progressAlreadyCounted=true", async () => {
      const now = Date.now();
      const oldEarnedIso = new Date(now - 25 * 3600 * 1000).toISOString();
      const impUpdates: Array<{ patch: Record<string, unknown>; eqs: Array<[string, unknown]> }> = [];
      const adUpdates: Array<Record<string, unknown>> = [];
      let userUpdateShouldConflict = false;

      const mod = loadEdgeModule("supabase/functions/earn-payout/claimFallback.ts", {
        "../_shared/atwEngine.ts": {
          computeAtwTierDetails: () => ({ tier: "ATW1", tierLevel: 1, holdingCap: 30000, isUnlimited: false, score: 0.1 }),
        },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "./tokenAndArchive.ts": { archiveExhaustedAd: vi.fn(async () => {}) },
        "../_shared/targetingRank.ts": {
          computeCampaignBroadeningPlanEdge: () => ({
            effectiveUserCap: 2,
            maxPossibleUserCap: 2,
            dailyUserCap: 1,
            minSpacingMs: 86400_000,
            broadeningStage: 0,
            isUnpaidPlatform: false,
          }),
        },
        "../_shared/retargetCohort.ts": {
          evaluateFreshCohortEnrollmentEdge: () => ({ allowed: true, reservedSlots: 0, unreservedSlots: 10 }),
          loadReservedSlotsByAdIdsEdge: async () => ({}),
        },
      }) as {
        executeDirectDbEarnFallback: (args: Record<string, unknown>) => Promise<Response>;
      };

      const sb = {
        rpc: vi.fn(async () => ({ data: null, error: null })),
        from: vi.fn((table: string) => {
          let op: "select" | "update" = "select";
          const eqs: Array<[string, unknown]> = [];
          const q: Record<string, unknown> = {
            select: () => q,
            update: (p: Record<string, unknown>) => {
              op = "update";
              if (table === "ad_impressions") impUpdates.push({ patch: p, eqs });
              if (table === "addsactive") adUpdates.push(p);
              return q;
            },
            eq: (k: string, v: unknown) => {
              eqs.push([k, v]);
              return q;
            },
            is: () => q,
            maybeSingle: async () => {
              if (table === "users") {
                if (op === "update") {
                  return userUpdateShouldConflict ? { data: null, error: null } : { data: { id: "u1" }, error: null };
                }
                return {
                  data: {
                    id: "u1",
                    email: "viewer@test.com",
                    balance: 100,
                    monetization_clicks: 500,
                    monetized: "true",
                    has_cancelled_monetization: false,
                    atw_tier: "ATW1",
                    attention_worth_score: 0.1,
                    is_affiliate: false,
                    is_career: false,
                    mutuals: [],
                  },
                  error: null,
                };
              }
              if (table === "ad_impressions") {
                if (op === "update") return { data: { id: "imp-1" }, error: null };
                return {
                  data: {
                    id: "imp-1",
                    view_count: 1,
                    today_view_count: 1,
                    last_viewed_at: oldEarnedIso,
                    earned_count: 0,
                    today_earned_count: 0,
                    last_earned_at: null,
                    total_earned: 12.3,
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            },
          };
          return q;
        }),
      };

      const adRow = {
        id: "ad-ret-e1",
        user_email: "owner@test.com",
        cost_per_impression: 25,
        user_frequency_cap: 2,
        impressions: 100,
        impression_count: 100,
        ad_type: "business",
      };

      const okRes = await mod.executeDirectDbEarnFallback({
        supabase: sb,
        adId: "ad-ret-e1",
        cleanEmail: "viewer@test.com",
        adRow,
        currentImpCount: 100,
        targetImpressions: 100,
        rawCpi: 25,
        earnedRate: 12.3,
        progressAlreadyCounted: true,
        onRecordPayment: async () => {},
      });
      expect(okRes.status).toBe(200);
      expect((await okRes.json()).clicks).toBe(500);
      expect(impUpdates[0].patch.earned_count).toBe(2);
      expect(impUpdates[0].patch.view_count).toBeUndefined();
      expect(adUpdates).toHaveLength(0);

      impUpdates.length = 0;
      adUpdates.length = 0;
      userUpdateShouldConflict = true;
      const conflictRes = await mod.executeDirectDbEarnFallback({
        supabase: sb,
        adId: "ad-ret-e1",
        cleanEmail: "viewer@test.com",
        adRow,
        currentImpCount: 100,
        targetImpressions: 100,
        rawCpi: 25,
        earnedRate: 12.3,
        progressAlreadyCounted: true,
        onRecordPayment: async () => {},
      });
      expect(conflictRes.status).toBe(409);
      expect(adUpdates).toHaveLength(0);
      expect(impUpdates.length).toBe(2);
      expect(impUpdates[1].eqs.some(([k]) => k === "last_earned_at")).toBe(true);
      expect(impUpdates[1].patch.last_earned_at).toBeNull();
      expect(impUpdates[1].patch.earned_count).toBe(0);
    });
  });
});
