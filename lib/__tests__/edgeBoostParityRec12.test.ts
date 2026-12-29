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
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts", { env: envMap });
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, mocks.moduleExports);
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

function makeChain(
  result: { data?: any; error?: any } = { data: null, error: null },
  onExec?: () => void
) {
  let executed = false;
  const run = () => {
    if (!executed) {
      executed = true;
      onExec?.();
    }
    return result;
  };
  const chain: any = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    limit: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => run()),
    single: vi.fn(async () => run()),
    then: (resolve: any, reject: any) => Promise.resolve(run()).then(resolve, reject),
  };
  return chain;
}

function makeSupabaseMock(
  handler: (table: string, op: string, payload?: any) => { data?: any; error?: any },
  events: string[]
) {
  return {
    from: vi.fn((table: string) => ({
      select: vi.fn(() => makeChain(handler(table, "select"), () => events.push(`${table}.select`))),
      insert: vi.fn((payload: any) =>
        makeChain(handler(table, "insert", payload), () => events.push(`${table}.insert`))
      ),
      upsert: vi.fn((payload: any) =>
        makeChain(handler(table, "upsert", payload), () => events.push(`${table}.upsert`))
      ),
      update: vi.fn((payload: any) =>
        makeChain(handler(table, "update", payload), () => events.push(`${table}.update`))
      ),
      delete: vi.fn(() => makeChain(handler(table, "delete"), () => events.push(`${table}.delete`))),
    })),
  };
}

function makeJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeErrorResponse(error: string, status = 400, extra?: Record<string, unknown>) {
  return makeJsonResponse({ error, ...(extra || {}) }, status);
}

/**
 * In-memory Redis pipeline simulator supporting SET NX EX, EVAL compare-and-del, ZADD, ZREM, DEL, INCR.
 * Lets us verify lock ownership semantics and final Redis state accurately.
 */
function createFakeRedis() {
  const strings = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  const cmdLog: PipelineCmd[] = [];

  const pipeline = vi.fn(async (commands: PipelineCmd[]) => {
    const out: Array<{ result?: unknown; error?: string }> = [];
    for (const cmd of commands) {
      cmdLog.push(cmd);
      const op = String(cmd[0] || "").toUpperCase();
      if (op === "SET") {
        const key = String(cmd[1]);
        const val = String(cmd[2]);
        const isNx = cmd.slice(3).some((t) => String(t).toUpperCase() === "NX");
        if (isNx && strings.has(key)) {
          out.push({ result: null });
        } else {
          strings.set(key, val);
          out.push({ result: "OK" });
        }
      } else if (op === "EVAL") {
        const script = String(cmd[1]);
        const key = String(cmd[3]);
        const expected = String(cmd[4]);
        if (script.includes("get") && script.includes("del")) {
          if (strings.get(key) === expected) {
            strings.delete(key);
            out.push({ result: 1 });
          } else {
            out.push({ result: 0 });
          }
        } else {
          out.push({ result: 0 });
        }
      } else if (op === "ZADD") {
        const key = String(cmd[1]);
        const score = Number(cmd[2]);
        const member = String(cmd[3]);
        let set = zsets.get(key);
        if (!set) {
          set = new Map();
          zsets.set(key, set);
        }
        set.set(member, score);
        out.push({ result: 1 });
      } else if (op === "ZREM") {
        const key = String(cmd[1]);
        const member = String(cmd[2]);
        const deleted = zsets.get(key)?.delete(member) ? 1 : 0;
        out.push({ result: deleted });
      } else if (op === "DEL") {
        let count = 0;
        for (const k of cmd.slice(1)) {
          if (strings.delete(String(k))) count++;
        }
        out.push({ result: count });
      } else if (op === "INCR") {
        const key = String(cmd[1]);
        const next = Number(strings.get(key) || 0) + 1;
        strings.set(key, String(next));
        out.push({ result: next });
      } else if (op === "SCAN") {
        out.push({ result: ["0", []] });
      } else {
        out.push({ result: null });
      }
    }
    return out;
  });

  return { strings, zsets, cmdLog, pipeline };
}

function loadManageBoostWithRealCategoryPool(options: {
  pipelineFn: (cmds: PipelineCmd[]) => Promise<unknown>;
  env?: Record<string, string | undefined>;
  isAdmin?: boolean;
  buildBoostPlan?: any;
  deductWalletAtomic?: any;
  refundWalletAtomic?: any;
}) {
  const realCategoryPool = loadEdgeModule("supabase/functions/_shared/categoryPool.ts", {
    moduleExports: {
      "./rateLimit.ts": { upstashPipeline: options.pipelineFn },
    },
    env: options.env,
  });

  return loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
    moduleExports: {
      "../_shared/cors.ts": {
        errorResponse: makeErrorResponse,
        isAdminEmail: () => Boolean(options.isAdmin),
        jsonResponse: makeJsonResponse,
      },
      "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: vi.fn(async () => "tok") },
      "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: vi.fn() },
      "../_shared/categoryPool.ts": realCategoryPool,
      "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
      "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
      "../_shared/paymentActivation.ts": {
        deductWalletAtomic:
          options.deductWalletAtomic || vi.fn(async () => ({ success: true, newBalance: 12000 })),
        refundWalletAtomic:
          options.refundWalletAtomic || vi.fn(async () => ({ success: true, newBalance: 17000 })),
      },
      "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
      "../_shared/rateLimit.ts": { upstashPipeline: options.pipelineFn },
      "../_shared/userIdResolver.ts": {
        resolveUserIdByEmailEdge: vi.fn(async () => null),
        primeUserIdCacheEdge: vi.fn(),
      },
      "../_shared/securityControls.ts": {
        checkEdgeFinancialSecurityGuards: vi.fn(async () => ({ allowed: true })),
        checkEdgeRedisSecurityHold: vi.fn(async () => ({ active: false })),
      },
      "../_shared/urlValidation.ts": { validateSafeUrl: (u: string) => ({ valid: true, sanitized: u }) },
      "../_shared/walletPin.ts": {
        verifyTransactionPinEdge: vi.fn(async () => ({ valid: true })),
      },
      "./analytics.ts": {
        buildEdgeCampaignAnalyticsPayload: vi.fn(),
        computeAdSpendMetricsEdge: vi.fn(),
      },
      "./engagementPollVote.ts": {
        normalizePollCountsEdge: () => [],
        normalizePollOptionsEdge: () => [],
      },
      "./manageBoostPlan.ts": {
        buildBoostPlan:
          options.buildBoostPlan ||
          vi.fn(async () => ({
            ok: true,
            totalCost: 5000,
            effectiveCostPerUnit: 35,
            customPriorityNgn: 0,
            addImpNum: 200,
            addDays: 0,
            normalizedBoostFreqCap: 1,
            updateFields: {
              impressions: 1200,
              cost_per_impression: 35,
              bid_price: 35,
              is_bidded: true,
              is_boosted: true,
              boosted_amount: 5000,
              boosted_at: "2026-12-25T12:00:00.000Z",
              is_admin_post: false,
            },
          })),
      },
    },
    env: options.env,
  });
}

describe("Recommendation #12 (P1 #4): Edge manageBoostAndList + paymentResourceActivator parity", () => {
  const redisEnv = {
    UPSTASH_REDIS_REST_URL: "https://redis.upstash.test",
    UPSTASH_REDIS_REST_TOKEN: "test-token",
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("Dual mutex locks (lock:boost + lock:wallet) with owner-checked Lua release", () => {
    it("acquires BOTH lock:boost and lock:wallet with distinct owner tokens and releases BOTH via Lua EVAL", async () => {
      const redis = createFakeRedis();
      const events: string[] = [];
      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return {
            data: { id: "ad-lock-1", user_email: "adv@paayh.com", ad_type: "business", country: "Nigeria" },
            error: null,
          };
        }
        return { data: null, error: null };
      }, events);

      const mod = loadManageBoostWithRealCategoryPool({ pipelineFn: redis.pipeline, env: redisEnv });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-lock-1", paymentMethod: "wallet", pin: "1234" }
      );

      expect(res.status).toBe(200);
      const boostSet = redis.cmdLog.find((c) => c[0] === "SET" && c[1] === "lock:boost:ad-lock-1");
      const walletSet = redis.cmdLog.find((c) => c[0] === "SET" && c[1] === "lock:wallet:adv@paayh.com");
      expect(boostSet).toBeDefined();
      expect(walletSet).toBeDefined();
      expect(boostSet!.slice(3)).toEqual(["NX", "EX", 60]);
      expect(walletSet!.slice(3)).toEqual(["NX", "EX", 60]);
      expect(boostSet![2]).not.toBe(walletSet![2]);

      const evalUnlocks = redis.cmdLog.filter((c) => c[0] === "EVAL");
      expect(evalUnlocks).toHaveLength(2);
      expect(evalUnlocks.find((c) => c[3] === "lock:boost:ad-lock-1")?.[4]).toBe(boostSet![2]);
      expect(evalUnlocks.find((c) => c[3] === "lock:wallet:adv@paayh.com")?.[4]).toBe(walletSet![2]);
      expect(String(evalUnlocks[0][1])).toContain("redis.call('get', KEYS[1]) == ARGV[1]");
      expect(redis.strings.has("lock:boost:ad-lock-1")).toBe(false);
      expect(redis.strings.has("lock:wallet:adv@paayh.com")).toBe(false);
    });

    it("returns 409 when lock:wallet is busy and releases lock:boost without touching the foreign wallet lock", async () => {
      const redis = createFakeRedis();
      redis.strings.set("lock:wallet:adv@paayh.com", "other-request-token");
      const deductSpy = vi.fn();
      const events: string[] = [];
      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-lock-2", user_email: "adv@paayh.com", ad_type: "business" }, error: null };
        }
        return { data: null, error: null };
      }, events);

      const mod = loadManageBoostWithRealCategoryPool({
        pipelineFn: redis.pipeline,
        env: redisEnv,
        deductWalletAtomic: deductSpy,
      });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-lock-2", paymentMethod: "wallet", pin: "1234" }
      );

      expect(res.status).toBe(409);
      expect(deductSpy).not.toHaveBeenCalled();
      expect(redis.strings.has("lock:boost:ad-lock-2")).toBe(false);
      expect(redis.strings.get("lock:wallet:adv@paayh.com")).toBe("other-request-token");
    });

    it("returns 503 when Redis is configured and lock:wallet errors, and still releases lock:boost", async () => {
      const cmdLog: PipelineCmd[] = [];
      const pipeline = vi.fn(async (cmds: PipelineCmd[]) => {
        cmdLog.push(...cmds);
        const first = cmds[0];
        if (first[0] === "SET" && first[1] === "lock:boost:ad-lock-3") {
          return [{ result: "OK" }];
        }
        if (first[0] === "SET" && first[1] === "lock:wallet:adv@paayh.com") {
          return null;
        }
        return [{ result: 1 }];
      });
      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-lock-3", user_email: "adv@paayh.com", ad_type: "business" }, error: null };
        }
        return { data: null, error: null };
      }, []);

      const mod = loadManageBoostWithRealCategoryPool({ pipelineFn: pipeline, env: redisEnv });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-lock-3", paymentMethod: "wallet", pin: "1234" }
      );

      expect(res.status).toBe(503);
      expect(cmdLog.some((c) => c[0] === "EVAL" && c[3] === "lock:boost:ad-lock-3")).toBe(true);
    });

    it("returns 503 when Redis is configured and lock:boost returns null or command error", async () => {
      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-lock-err", user_email: "adv@paayh.com", ad_type: "business" }, error: null };
        }
        return { data: null, error: null };
      }, []);

      const modNull = loadManageBoostWithRealCategoryPool({
        pipelineFn: vi.fn(async () => null),
        env: redisEnv,
      });
      const resNull = await (modNull.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-lock-err", paymentMethod: "wallet", pin: "1234" }
      );
      expect(resNull.status).toBe(503);

      const modErr = loadManageBoostWithRealCategoryPool({
        pipelineFn: vi.fn(async () => [{ error: "ERR cluster down" }]),
        env: redisEnv,
      });
      const resErr = await (modErr.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-lock-err", paymentMethod: "wallet", pin: "1234" }
      );
      expect(resErr.status).toBe(503);

      const modEmpty = loadManageBoostWithRealCategoryPool({
        pipelineFn: vi.fn(async () => []),
        env: redisEnv,
      });
      const resEmpty = await (modEmpty.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-lock-err", paymentMethod: "wallet", pin: "1234" }
      );
      expect(resEmpty.status).toBe(503);

      // Malformed empty array on lock:wallet returns 503 AND releases lock:boost
      const walletEmptyLog: PipelineCmd[] = [];
      const modWalletEmpty = loadManageBoostWithRealCategoryPool({
        pipelineFn: vi.fn(async (cmds: PipelineCmd[]) => {
          walletEmptyLog.push(...cmds);
          if (cmds[0]?.[0] === "SET" && cmds[0]?.[1] === "lock:boost:ad-lock-err") {
            return [{ result: "OK" }];
          }
          if (cmds[0]?.[0] === "SET" && cmds[0]?.[1] === "lock:wallet:adv@paayh.com") {
            return [];
          }
          return [{ result: 1 }];
        }),
        env: redisEnv,
      });
      const resWalletEmpty = await (modWalletEmpty.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-lock-err", paymentMethod: "wallet", pin: "1234" }
      );
      expect(resWalletEmpty.status).toBe(503);
      expect(walletEmptyLog.some((c) => c[0] === "EVAL" && c[3] === "lock:boost:ad-lock-err")).toBe(true);
    });

    it("releases BOTH locks via owner-checked Lua EVAL even when primary DB update fails", async () => {
      const redis = createFakeRedis();
      const refundSpy = vi.fn(async () => ({ success: true }));
      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return { data: { id: "ad-lock-dbfail", user_email: "adv@paayh.com", ad_type: "business" }, error: null };
        }
        if (table === "addsactive" && op === "update") {
          return { error: { message: "boom" } };
        }
        return { data: null, error: null };
      }, []);

      const mod = loadManageBoostWithRealCategoryPool({
        pipelineFn: redis.pipeline,
        env: redisEnv,
        refundWalletAtomic: refundSpy,
      });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-lock-dbfail", paymentMethod: "wallet", pin: "1234" }
      );

      expect(res.status).toBe(500);
      expect(refundSpy).toHaveBeenCalledTimes(1);
      expect(redis.strings.has("lock:boost:ad-lock-dbfail")).toBe(false);
      expect(redis.strings.has("lock:wallet:adv@paayh.com")).toBe(false);
      expect(redis.cmdLog.filter((c) => c[0] === "EVAL")).toHaveLength(2);
    });
  });

  describe("bidded_ads, bids:zset, attention:market_rates, and owner cache invalidation", () => {
    it("syncs bidded_ads, re-ZADDs bids:zset:${category} AFTER ZREM, clears attention:market_rates, and invalidates user:campaigns:${email}", async () => {
      const redis = createFakeRedis();
      redis.strings.set("attention:market_rates", "{\"avg\":20}");
      redis.strings.set("user:campaigns:adv@paayh.com", "{\"stale\":true}");
      redis.strings.set("user:campaign_analytics:adv@paayh.com", "{\"stale\":true}");
      redis.strings.set("user:profile:adv@paayh.com", "{\"balance\":17000}");
      redis.strings.set("profile:adv@paayh.com", "{\"balance\":17000}");
      redis.zsets.set("bids:zset:business", new Map([["ad-bid-1", 18]]));

      const events: string[] = [];
      const biddedInserts: any[] = [];
      const sb = makeSupabaseMock((table, op, payload) => {
        if (table === "addsactive" && op === "select") {
          return {
            data: {
              id: "ad-bid-1",
              user_email: "adv@paayh.com",
              ad_type: "business",
              industry: ["Technology"],
              country: "Nigeria",
              bid_price: 18,
              cost_per_impression: 18,
              is_bidded: true,
            },
            error: null,
          };
        }
        if (table === "bidded_ads" && op === "insert") {
          biddedInserts.push(payload);
        }
        return { data: null, error: null };
      }, events);
      const rpcCalls: Array<{ fn: string; args: any }> = [];
      (sb as any).rpc = vi.fn(async (fn: string, args: any) => {
        rpcCalls.push({ fn, args });
        events.push(`rpc.${fn}`);
        return { data: { success: true, action: "updated" }, error: null };
      });

      const mod = loadManageBoostWithRealCategoryPool({ pipelineFn: redis.pipeline, env: redisEnv });
      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-bid-1", paymentMethod: "wallet", pin: "1234" }
      );

      expect(res.status).toBe(200);
      expect(events).toContain("rpc.upsert_bidded_ad_atomic");
      expect(events).not.toContain("bidded_ads.delete");
      expect(rpcCalls).toContainEqual({
        fn: "upsert_bidded_ad_atomic",
        args: {
          p_ad_id: "ad-bid-1",
          p_user_email: "adv@paayh.com",
          p_industry: "business",
          p_bid_price: 35,
          p_is_active: true,
        },
      });

      // Ensure ZADD runs AFTER ZREM so the boosted ad is NOT left evicted!
      const zremIdx = redis.cmdLog.findIndex(
        (c) => c[0] === "ZREM" && c[1] === "bids:zset:business" && c[2] === "ad-bid-1"
      );
      const zaddIdx = redis.cmdLog.findIndex(
        (c) => c[0] === "ZADD" && c[1] === "bids:zset:business" && c[3] === "ad-bid-1"
      );
      expect(zremIdx).toBeGreaterThan(-1);
      expect(zaddIdx).toBeGreaterThan(zremIdx);
      expect(redis.zsets.get("bids:zset:business")?.get("ad-bid-1")).toBe(35);
      expect(redis.strings.has("attention:market_rates")).toBe(false);

      // Exact Web cache keys invalidated
      expect(redis.strings.has("user:campaigns:adv@paayh.com")).toBe(false);
      expect(redis.strings.has("user:campaign_analytics:adv@paayh.com")).toBe(false);
      expect(redis.strings.has("user:profile:adv@paayh.com")).toBe(false);
      expect(redis.strings.has("profile:adv@paayh.com")).toBe(false);
      expect(redis.strings.get("statement:ver:adv@paayh.com")).toBe("1");
    });

    it("skips bidded_ads and bids:zset ZADD for admin posts", async () => {
      const redis = createFakeRedis();
      redis.strings.set("user:campaigns:admin@paayh.com", "{\"stale\":true}");
      const events: string[] = [];
      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return {
            data: {
              id: "ad-admin-1",
              user_email: "admin@paayh.com",
              ad_type: "business",
              is_admin_post: true,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }, events);

      const mod = loadManageBoostWithRealCategoryPool({
        pipelineFn: redis.pipeline,
        env: redisEnv,
        isAdmin: true,
        buildBoostPlan: vi.fn(async () => ({
          ok: true,
          totalCost: 0,
          effectiveCostPerUnit: 0,
          addImpNum: 500,
          addDays: 0,
          normalizedBoostFreqCap: 1,
          updateFields: {
            impressions: 1500,
            cost_per_impression: 0,
            bid_price: 0,
            is_bidded: false,
            is_admin_post: true,
            total_cost: 0,
            boosted_amount: 0,
          },
        })),
      });

      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "admin@paayh.com",
        "boost_ad",
        { adId: "ad-admin-1", paymentMethod: "wallet" }
      );

      expect(res.status).toBe(200);
      expect(events).not.toContain("bidded_ads.insert");
      expect(redis.cmdLog.some((c) => c[0] === "ZADD")).toBe(false);
      expect(redis.strings.has("user:campaigns:admin@paayh.com")).toBe(false);
    });

    it("invalidates user:campaigns:${email} and highlights pool on Edge wallet boost_highlight", async () => {
      const redis = createFakeRedis();
      redis.strings.set("user:campaigns:adv@paayh.com", "{\"stale\":true}");
      redis.strings.set("user:campaign_analytics:adv@paayh.com", "{\"stale\":true}");
      redis.strings.set("highlights:active_pool:v3", "{\"stale\":true}");
      const sb = makeSupabaseMock((table, op) => {
        if (table === "newsactive" && op === "select") {
          return {
            data: { id: "hl-1", user_email: "adv@paayh.com", campaign_days: 3, bid_price: 1000 },
            error: null,
          };
        }
        return { data: null, error: null };
      }, []);

      const mod = loadManageBoostWithRealCategoryPool({
        pipelineFn: redis.pipeline,
        env: redisEnv,
        buildBoostPlan: vi.fn(async () => ({
          ok: true,
          totalCost: 2000,
          effectiveCostPerUnit: 1500,
          addImpNum: 0,
          addDays: 1,
          normalizedBoostFreqCap: undefined,
          updateFields: {
            campaign_days: 4,
            bid_price: 1500,
            is_bidded: true,
            is_boosted: true,
            boosted_amount: 2000,
          },
        })),
      });

      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_highlight",
        { highlightId: "hl-1", paymentMethod: "wallet", pin: "1234" }
      );

      expect(res.status).toBe(200);
      expect(redis.strings.has("user:campaigns:adv@paayh.com")).toBe(false);
      expect(redis.strings.has("user:campaign_analytics:adv@paayh.com")).toBe(false);
      expect(redis.strings.has("highlights:active_pool:v3")).toBe(false);
      expect(redis.strings.get("highlights:v4:ver")).toBe("1");
    });

    it("logs warning without failing when bidded_ads insert returns an error", async () => {
      const redis = createFakeRedis();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const realCategoryPool = loadEdgeModule("supabase/functions/_shared/categoryPool.ts", {
        moduleExports: {
          "./rateLimit.ts": { upstashPipeline: redis.pipeline },
        },
        env: redisEnv,
      });
      const sb = makeSupabaseMock((table, op) => {
        if (table === "bidded_ads" && op === "insert") {
          return { error: { message: "bidded_ads insert failed" } };
        }
        return { data: null, error: null };
      }, []);

      const res = await (realCategoryPool.syncBiddedAdActivationEdge as any)(sb, {
        adId: "ad-warn-1",
        userEmail: "adv@paayh.com",
        adType: "product_sales",
        bidPrice: 42,
        isBidded: true,
        isAdminPost: false,
      });

      expect(res).toEqual({ synced: true, industry: "product_sales", bidPrice: 42 });
      expect(warnSpy).toHaveBeenCalled();
      expect(redis.zsets.get("bids:zset:product_sales")?.get("ad-warn-1")).toBe(42);
    });

    it("logs warning when Redis pipeline returns null or command error in syncBiddedAdActivationEdge", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const sb = makeSupabaseMock(() => ({ data: null, error: null }), []);

      const catNull = loadEdgeModule("supabase/functions/_shared/categoryPool.ts", {
        moduleExports: { "./rateLimit.ts": { upstashPipeline: vi.fn(async () => null) } },
        env: redisEnv,
      });
      await (catNull.syncBiddedAdActivationEdge as any)(sb, {
        adId: "ad-rnull-1",
        userEmail: "adv@paayh.com",
        adType: "business",
        bidPrice: 25,
        isBidded: true,
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Redis ZSET sync warning"),
        expect.objectContaining({ adId: "ad-rnull-1" })
      );

      warnSpy.mockClear();
      const catErr = loadEdgeModule("supabase/functions/_shared/categoryPool.ts", {
        moduleExports: {
          "./rateLimit.ts": { upstashPipeline: vi.fn(async () => [{ error: "WRONGTYPE" }, { result: 1 }]) },
        },
        env: redisEnv,
      });
      await (catErr.syncBiddedAdActivationEdge as any)(sb, {
        adId: "ad-rerr-1",
        userEmail: "adv@paayh.com",
        adType: "business",
        bidPrice: 25,
        isBidded: true,
      });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Redis ZSET sync warning"),
        expect.objectContaining({ errors: ["WRONGTYPE"] })
      );
    });

    it("evicts array-typed country pool ZSETs on boost_ad and cleans up prior bidded_ads + old category ZSET on admin flip", async () => {
      const redis = createFakeRedis();
      const events: string[] = [];
      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return {
            data: {
              id: "ad-arr-country",
              user_email: "adv@paayh.com",
              ad_type: "business",
              country: ["Nigeria", "Ghana"],
              is_bidded: true,
              is_admin_post: false,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }, events);

      const mod = loadManageBoostWithRealCategoryPool({
        pipelineFn: redis.pipeline,
        env: redisEnv,
        buildBoostPlan: vi.fn(async () => ({
          ok: true,
          totalCost: 5000,
          effectiveCostPerUnit: 35,
          addImpNum: 200,
          addDays: 0,
          normalizedBoostFreqCap: 1,
          updateFields: {
            country: ["Nigeria", "Kenya"],
            impressions: 1200,
            cost_per_impression: 35,
            bid_price: 35,
            is_bidded: true,
            is_admin_post: false,
          },
        })),
      });

      const res = await (mod.handleBoostCampaignOrHighlight as any)(
        sb,
        "adv@paayh.com",
        "boost_ad",
        { adId: "ad-arr-country", paymentMethod: "wallet", pin: "1234" }
      );
      expect(res.status).toBe(200);
      expect(redis.cmdLog).toContainEqual(["ZREM", "pool:cat:zset:nigeria:business", "ad-arr-country"]);
      expect(redis.cmdLog).toContainEqual(["ZREM", "pool:cat:zset:ghana:business", "ad-arr-country"]);
      expect(redis.cmdLog).toContainEqual(["ZREM", "pool:cat:zset:kenya:business", "ad-arr-country"]);

      // Admin flip on a previously bidded non-admin ad
      const adminRedis = createFakeRedis();
      const adminEvents: string[] = [];
      adminRedis.zsets.set("bids:zset:business", new Map([["ad-flip-1", 40]]));
      const adminSb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return {
            data: {
              id: "ad-flip-1",
              user_email: "admin@paayh.com",
              ad_type: "business",
              country: "Nigeria",
              is_bidded: true,
              is_admin_post: false,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }, adminEvents);

      const adminMod = loadManageBoostWithRealCategoryPool({
        pipelineFn: adminRedis.pipeline,
        env: redisEnv,
        isAdmin: true,
        buildBoostPlan: vi.fn(async () => ({
          ok: true,
          totalCost: 0,
          effectiveCostPerUnit: 0,
          addImpNum: 500,
          addDays: 0,
          normalizedBoostFreqCap: 1,
          updateFields: {
            impressions: 1500,
            cost_per_impression: 0,
            bid_price: 0,
            is_bidded: false,
            is_admin_post: true,
            total_cost: 0,
            boosted_amount: 0,
          },
        })),
      });

      const adminRes = await (adminMod.handleBoostCampaignOrHighlight as any)(
        adminSb,
        "admin@paayh.com",
        "boost_ad",
        { adId: "ad-flip-1", paymentMethod: "wallet" }
      );
      expect(adminRes.status).toBe(200);
      expect(adminEvents).toContain("bidded_ads.delete");
      expect(adminEvents).not.toContain("bidded_ads.insert");
      expect(adminRedis.zsets.get("bids:zset:business")?.has("ad-flip-1")).toBe(false);
    });
  });

  describe("Edge card-boost webhook activator (paymentResourceActivator.ts)", () => {
    function loadActivator(redis: ReturnType<typeof createFakeRedis>, options?: { isAdmin?: boolean }) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const commands = JSON.parse(String(init?.body || "[]")) as PipelineCmd[];
          const data = await redis.pipeline(commands);
          return new Response(JSON.stringify(data), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        })
      );

      const realCat = loadEdgeModule("supabase/functions/_shared/categoryPool.ts", {
        moduleExports: { "./rateLimit.ts": { upstashPipeline: redis.pipeline } },
        env: redisEnv,
      });

      return loadEdgeModule("supabase/functions/_shared/paymentResourceActivator.ts", {
        moduleExports: {
          "./cors.ts": { isAdminEmail: () => Boolean(options?.isAdmin) },
          "./categoryPool.ts": realCat,
          "./adPricing.ts": {
            computeHighlightTierDailyNgnEdge: () => 1000,
            convertUsdToNgnEdge: (n: number) => n,
            getCanonicalHighlightFloorRateNgnEdge: () => 1000,
            getLocalizedAdFloorRateEdge: () => 15,
            getUserCurrencyEdge: () => "NGN",
            resolveUserPricingCountryEdge: async () => "Nigeria",
          },
        },
        env: redisEnv,
      });
    }

    it("boost_campaign syncs bidded_ads, ZADDs bids:zset, clears attention:market_rates, and invalidates user:campaigns:${email}", async () => {
      const redis = createFakeRedis();
      redis.strings.set("attention:market_rates", "{\"avg\":15}");
      redis.strings.set("user:campaigns:card@paayh.com", "{\"stale\":true}");
      redis.strings.set("user:campaign_analytics:card@paayh.com", "{\"stale\":true}");
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const biddedInserts: any[] = [];
      const events: string[] = [];

      const sb = makeSupabaseMock((table, op, payload) => {
        if (table === "addsactive" && op === "select") {
          return {
            data: {
              id: "ad-card-boost-1",
              user_email: "card@paayh.com",
              ad_type: "creators_and_artist",
              impressions: 1000,
              impression_count: 100,
              cost_per_impression: 20,
              bid_price: 20,
              is_bidded: true,
              is_paused: false,
              admin_statement: "APPROVED:2026-12-25T00:00:00.000Z",
            },
            error: null,
          };
        }
        if (table === "bidded_ads" && op === "insert") {
          biddedInserts.push(payload);
        }
        return { data: null, error: null };
      }, events);

      const rpcCalls: Array<{ fn: string; args: any }> = [];
      (sb as any).rpc = vi.fn(async (fn: string, args: any) => {
        rpcCalls.push({ fn, args });
        events.push(`rpc.${fn}`);
        return { data: { success: true, action: "updated" }, error: null };
      });

      const mod = loadActivator(redis);
      const res = await (mod.activatePaidResource as any)(
        sb,
        "boost_campaign",
        "card@paayh.com",
        25000,
        {
          ad_id: "ad-card-boost-1",
          additional_impressions: 100,
          newCostPerImpression: 30,
        }
      );

      expect(res.success).toBe(true);
      expect(events).toContain("rpc.upsert_bidded_ad_atomic");
      expect(events).not.toContain("bidded_ads.delete");
      expect(rpcCalls).toContainEqual({
        fn: "upsert_bidded_ad_atomic",
        args: {
          p_ad_id: "ad-card-boost-1",
          p_user_email: "card@paayh.com",
          p_industry: "creators_and_artist",
          p_bid_price: 30,
          p_is_active: true,
        },
      });
      expect(redis.zsets.get("bids:zset:creators_and_artist")?.get("ad-card-boost-1")).toBe(30);
      expect(redis.strings.has("attention:market_rates")).toBe(false);
      expect(redis.strings.has("user:campaigns:card@paayh.com")).toBe(false);
      expect(redis.strings.has("user:campaign_analytics:card@paayh.com")).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("boost_highlight invalidates user:campaigns:${email} and bumps highlights:v4:ver", async () => {
      const redis = createFakeRedis();
      redis.strings.set("user:campaigns:hlcard@paayh.com", "{\"stale\":true}");
      redis.strings.set("user:campaign_analytics:hlcard@paayh.com", "{\"stale\":true}");
      redis.strings.set("highlights:active_pool:v3", "{\"stale\":true}");
      const sb = makeSupabaseMock((table, op) => {
        if (table === "newsactive" && op === "select") {
          return {
            data: {
              id: "hl-card-1",
              user_email: "hlcard@paayh.com",
              campaign_days: 2,
              bid_price: 1000,
              total_cost: 2000,
              is_paused: false,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }, []);

      const mod = loadActivator(redis);
      const res = await (mod.activatePaidResource as any)(
        sb,
        "boost_highlight",
        "hlcard@paayh.com",
        2000,
        { highlight_id: "hl-card-1", additional_days: 1 }
      );

      expect(res.success).toBe(true);
      expect(redis.strings.has("user:campaigns:hlcard@paayh.com")).toBe(false);
      expect(redis.strings.has("user:campaign_analytics:hlcard@paayh.com")).toBe(false);
      expect(redis.strings.has("highlights:active_pool:v3")).toBe(false);
      expect(redis.strings.get("highlights:v4:ver")).toBe("1");
    });

    it("invalidates owner cache (not admin) and cleans stale bidded_ads/bids:zset when admin activates boost_campaign/boost_highlight", async () => {
      const redis = createFakeRedis();
      redis.strings.set("user:campaigns:owner@paayh.com", "{\"stale\":true}");
      redis.strings.set("user:campaigns:admin@paayh.com", "{\"keep\":true}");
      redis.zsets.set("bids:zset:business", new Map([["ad-adm-flip", 50]]));
      const events: string[] = [];

      const sb = makeSupabaseMock((table, op) => {
        if (table === "addsactive" && op === "select") {
          return {
            data: {
              id: "ad-adm-flip",
              user_email: "owner@paayh.com",
              ad_type: "business",
              impressions: 1000,
              impression_count: 100,
              cost_per_impression: 50,
              bid_price: 50,
              is_bidded: true,
              is_admin_post: false,
            },
            error: null,
          };
        }
        if (table === "newsactive" && op === "select") {
          return {
            data: {
              id: "hl-adm-1",
              user_email: "owner@paayh.com",
              campaign_days: 2,
              bid_price: 1000,
              total_cost: 2000,
              is_paused: false,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }, events);

      const mod = loadActivator(redis, { isAdmin: true });
      const adRes = await (mod.activatePaidResource as any)(
        sb,
        "boost_campaign",
        "admin@paayh.com",
        0,
        { ad_id: "ad-adm-flip", additional_impressions: 100 }
      );
      expect(adRes.success).toBe(true);
      expect(events).toContain("bidded_ads.delete");
      expect(events).not.toContain("bidded_ads.insert");
      expect(redis.zsets.get("bids:zset:business")?.has("ad-adm-flip")).toBe(false);
      expect(redis.strings.has("user:campaigns:owner@paayh.com")).toBe(false);
      expect(redis.strings.has("user:campaigns:admin@paayh.com")).toBe(true);

      redis.strings.set("user:campaigns:owner@paayh.com", "{\"stale\":true}");
      const hlRes = await (mod.activatePaidResource as any)(
        sb,
        "boost_highlight",
        "admin@paayh.com",
        0,
        { highlight_id: "hl-adm-1", additional_days: 1 }
      );
      expect(hlRes.success).toBe(true);
      expect(redis.strings.has("user:campaigns:owner@paayh.com")).toBe(false);
      expect(redis.strings.has("user:campaigns:admin@paayh.com")).toBe(true);
    });
  });

  describe("manageBoostPlan.ts boost metadata parity", () => {
    it("sets is_boosted, cumulative boosted_amount, and boosted_at for non-admin ad & highlight boosts", async () => {
      const planMod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostPlan.ts", {
        moduleExports: {
          "../_shared/adCapacity.ts": {
            assessAdDeliveryCapacityEdge: async () => ({ telemetryAvailable: false, allowed: true }),
            isConcreteTargetingValue: () => false,
            toPublicEdgeCapacityResponse: () => ({}),
          },
          "../_shared/adPricing.ts": {
            convertUsdToNgnEdge: (n: number) => n,
            getCanonicalHighlightFloorRateNgnEdge: () => 1000,
            getLocalizedAdFloorRateEdge: () => 15,
            getUserCurrencyEdge: () => "NGN",
            MAX_AD_DURATION_DAYS: 90,
            MIN_AD_ATTENTIONS: 100,
            resolveUserPricingCountryEdge: async () => "Nigeria",
          },
          "../_shared/cors.ts": {
            errorResponse: makeErrorResponse,
          },
        },
      });

      const adPlan = await (planMod.buildBoostPlan as any)(
        {},
        "adv@paayh.com",
        false,
        "boost_ad",
        {
          ad_type: "individual",
          impressions: 500,
          impression_count: 100,
          campaign_days: 3,
          cost_per_impression: 15,
          boosted_amount: 1000,
        },
        { additionalImpressions: 100, newCostPerImpression: 20 }
      );
      expect(adPlan.ok).toBe(true);
      expect(adPlan.updateFields.is_boosted).toBe(true);
      expect(adPlan.updateFields.boosted_amount).toBe(1000 + adPlan.totalCost);
      expect(Number.isFinite(Date.parse(String(adPlan.updateFields.boosted_at)))).toBe(true);

      const hlPlan = await (planMod.buildBoostPlan as any)(
        {},
        "adv@paayh.com",
        false,
        "boost_highlight",
        {
          highlight_type: "status",
          campaign_days: 2,
          bid_price: 1000,
          boosted_amount: 500,
          created_at: "2026-12-25T00:00:00.000Z",
        },
        { additionalDays: 1 }
      );
      expect(hlPlan.ok).toBe(true);
      expect(hlPlan.updateFields.is_boosted).toBe(true);
      expect(hlPlan.updateFields.boosted_amount).toBe(500 + hlPlan.totalCost);
      expect(Number.isFinite(Date.parse(String(hlPlan.updateFields.boosted_at)))).toBe(true);
    });
  });
});
