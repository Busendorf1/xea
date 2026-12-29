import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

type PipelineCmd = Array<string | number>;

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

function loadRealSharedTelemetryReplay(): Record<string, unknown> {
  const absPath = path.join(process.cwd(), "supabase/functions/_shared/telemetryReplay.ts");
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
      throw new Error(`Unexpected import in telemetryReplay.ts: ${s}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
    serveCapture?: (fn: (req: Request) => Promise<Response>) => void;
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

  const customRequire = (specifier: string) => {
    if (specifier === "https://deno.land/std@0.224.0/http/server.ts") {
      return {
        serve: (fn: (req: Request) => Promise<Response>) => {
          mocks.serveCapture?.(fn);
        },
      };
    }
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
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
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadRealSharedTelemetryReplay();
    }
    if (specifier === "../_shared/savedAudience.ts") {
      return loadEdgeModule("supabase/functions/_shared/savedAudience.ts");
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, mocks.moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    UPSTASH_REDIS_REST_URL: "https://redis.example.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "test-redis-token",
    EARN_TOKEN_SECRET: "test-earn-secret-rec13",
    ADMIN_EMAIL: "admin@paayh.com",
    ...(mocks.env || {}),
  };

  const denoStub = {
    env: {
      get: (k: string) => envMap[k],
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

const makeJson = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const makeError = (error: string, status = 400, extra: Record<string, unknown> = {}) =>
  makeJson({ success: false, error, ...extra }, status);

const makeCorsMod = () => ({
  errorResponse: makeError,
  handleCorsOptions: () => new Response(null, { status: 204 }),
  jsonResponse: makeJson,
  withCors: (r: Response) => r,
  AFFILIATE_EMAILS: new Set<string>(),
  sanitizeCsvArray: (v: unknown) => (Array.isArray(v) ? v : v ? [String(v)] : []),
  isAdminEmail: (email: string) => String(email || "").toLowerCase() === "admin@paayh.com",
});

function makeCategoryPoolMod(pipelineFn: (cmds: PipelineCmd[]) => Promise<unknown>) {
  return loadEdgeModule("supabase/functions/_shared/categoryPool.ts", {
    moduleExports: {
      "./rateLimit.ts": { upstashPipeline: pipelineFn },
    },
  });
}

function makeQueryChain(result: { data?: unknown; error?: unknown }, onExecute?: () => void) {
  let executed = false;
  const run = () => {
    if (!executed) {
      executed = true;
      onExecute?.();
    }
    return Promise.resolve(result);
  };
  const chain: Record<string, unknown> = {
    select: () => chain,
    eq: () => chain,
    neq: () => chain,
    in: () => chain,
    is: () => chain,
    or: () => chain,
    gte: () => chain,
    contains: () => chain,
    order: () => chain,
    limit: () => chain,
    maybeSingle: run,
    single: run,
    update: () => chain,
    delete: () => chain,
    upsert: () => chain,
    insert: () => chain,
    then: (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      run().then(onFulfilled, onRejected),
  };
  return chain;
}

function makeInMemoryRedisPipeline() {
  const strings = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  const sets = new Map<string, Set<string>>();
  const commands: PipelineCmd[] = [];

  const exec = async (cmds: PipelineCmd[]) => {
    commands.push(...cmds);
    return cmds.map((cmd) => {
      const op = String(cmd[0]).toUpperCase();
      if (op === "GET") {
        return { result: strings.get(String(cmd[1])) ?? null };
      }
      if (op === "MGET") {
        return {
          result: cmd.slice(1).map((k) => strings.get(String(k)) ?? null),
        };
      }
      if (op === "SET") {
        strings.set(String(cmd[1]), String(cmd[2]));
        return { result: "OK" };
      }
      if (op === "DEL") {
        let count = 0;
        for (const k of cmd.slice(1)) {
          const ks = String(k);
          if (strings.delete(ks)) count++;
          if (zsets.delete(ks)) count++;
          if (sets.delete(ks)) count++;
        }
        return { result: count };
      }
      if (op === "INCR") {
        const key = String(cmd[1]);
        const next = (Number(strings.get(key)) || 0) + 1;
        strings.set(key, String(next));
        return { result: next };
      }
      if (op === "EXISTS") {
        const ks = String(cmd[1]);
        return { result: strings.has(ks) || zsets.has(ks) || sets.has(ks) ? 1 : 0 };
      }
      if (op === "EXPIRE") {
        return { result: 1 };
      }
      if (op === "ZADD") {
        const key = String(cmd[1]);
        let map = zsets.get(key);
        if (!map) {
          map = new Map();
          zsets.set(key, map);
        }
        for (let i = 2; i < cmd.length; i += 2) {
          map.set(String(cmd[i + 1]), Number(cmd[i]));
        }
        return { result: 1 };
      }
      if (op === "ZREM") {
        const key = String(cmd[1]);
        const map = zsets.get(key);
        let removed = 0;
        if (map) {
          for (const m of cmd.slice(2)) {
            if (map.delete(String(m))) removed++;
          }
        }
        return { result: removed };
      }
      if (op === "ZREVRANGE") {
        const key = String(cmd[1]);
        const start = Number(cmd[2] ?? 0);
        const stop = Number(cmd[3] ?? -1);
        const map = zsets.get(key);
        if (!map) return { result: [] };
        const sorted = Array.from(map.entries())
          .sort((a, b) => b[1] - a[1])
          .map(([id]) => id);
        return { result: stop < 0 ? sorted.slice(start) : sorted.slice(start, stop + 1) };
      }
      if (op === "SMEMBERS") {
        return { result: Array.from(sets.get(String(cmd[1])) || []) };
      }
      if (op === "SADD") {
        const key = String(cmd[1]);
        let s = sets.get(key);
        if (!s) {
          s = new Set();
          sets.set(key, s);
        }
        for (const m of cmd.slice(2)) s.add(String(m));
        return { result: 1 };
      }
      if (op === "HMGET") {
        return { result: cmd.slice(2).map(() => null) };
      }
      if (op === "SMISMEMBER") {
        return { result: cmd.slice(2).map(() => 0) };
      }
      return { result: null };
    });
  };

  return { strings, zsets, sets, commands, exec };
}

function makeFeedDeps(options: {
  pipeline: (cmds: PipelineCmd[]) => Promise<unknown>;
  verifiedEmail?: string;
  hydrateProfiles?: ReturnType<typeof vi.fn>;
  isPublisherBlocked?: (e: string) => boolean;
}) {
  const catMod = makeCategoryPoolMod(options.pipeline);
  return {
    "../_shared/auth.ts": {
      evaluateAccountBlockRows: async () => ({ blocked: false }),
      getVerifiedUserEmail: async () => options.verifiedEmail ?? "viewer@paayh.com",
      checkAccountBlockedEdge: async () => ({ blocked: false }),
    },
    "../_shared/behavioralSegments.ts": {
      getUserBehavioralSnapshotEdge: async () => null,
      matchesBehavioralTargetingEdge: ({
        targetEmails,
        viewerEmail,
      }: {
        targetEmails?: unknown;
        viewerEmail: string;
      }) => {
        if (!Array.isArray(targetEmails) || targetEmails.length === 0) return true;
        return targetEmails.map((e) => String(e).toLowerCase().trim()).includes(viewerEmail);
      },
      parseTargetingListEdge: (v: unknown) =>
        Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : [],
    },
    "../_shared/bookmarkCostGuard.ts": {
      isEdgeDbCircuitOpen: () => false,
    },
    "../_shared/cors.ts": makeCorsMod(),
    "../_shared/highlightImpressionToken.ts": {
      signHighlightImpressionTokenEdge: async (id: string, email: string) => `hlimp_${id}_${email}`,
    },
    "../_shared/rateLimit.ts": {
      upstashPipeline: options.pipeline,
    },
    "../_shared/categoryPool.ts": catMod,
    "../_shared/targeting.ts": {
      computeCampaignBroadeningPlanEdge: () => ({
        isScheduledFuture: false,
        isExpiredPlatformPost: false,
        baseUserCap: 1,
        effectiveUserCap: 1,
        dailyUserCap: 1,
        minSpacingMs: 0,
        broadeningStage: 0,
        urgencyMultiplier: 1,
        isUnpaidPlatform: false,
      }),
      evaluateAdTargeting: () => ({ eligible: true, relevanceScore: 10 }),
      interleaveBiddedAndStandardAds: (ads: unknown[]) => ads,
      rankAndSpaceAds: (ads: unknown[]) => ads,
      normalizeStringList: (v: unknown) =>
        Array.isArray(v)
          ? v.map((x) => String(x).toLowerCase().trim()).filter(Boolean)
          : typeof v === "string"
          ? v.split(",").map((x) => x.toLowerCase().trim()).filter(Boolean)
          : [],
    },
    "./bookmarks.ts": {
      checkBookmarkedAdIdsEdge: vi.fn(async () => new Set<string>()),
    },
    "./feedProfiles.ts": {
      hydrateEdgePublisherProfiles:
        options.hydrateProfiles ?? vi.fn(async () => ({})),
      isEdgePublisherAccountBlocked: options.isPublisherBlocked ?? (() => false),
      sanitizeEdgePublicFeedItems: async (items: Array<Record<string, unknown>>) =>
        items.map((it) => {
          const copy = { ...it };
          delete copy.user_email;
          delete copy.target_user_emails;
          delete copy.target_behavior_segments;
          return copy;
        }),
      signEarnTokenEdge: async (id: string) => `tok_${id}`,
    },
    "./engagementPollVote.ts": {
      normalizePollCountsEdge: () => [],
      normalizePollOptionsEdge: () => [],
    },
    "../_shared/retargetCohort.ts": {
      evaluateFreshCohortEnrollmentEdge: () => ({ allowed: true }),
      loadReservedSlotsByAdIdsEdge: async () => ({}),
    },
  };
}

describe("Recommendation #13: Edge Shared Pool Cache (L1 + L2 Upstash Redis)", () => {
  describe("feedAds.ts per-category pool cache", () => {
    it("populates L1 + L2 pool:cat:zset:* + ad:detail:* on cold miss, serves L1 hit with 0 DB queries, and serves L2 hit on cold isolate with 0 DB queries", async () => {
      const redis = makeInMemoryRedisPipeline();
      let addsactiveQueries = 0;

      const sampleAd = {
        id: "ad_biz_1",
        user_email: "biz@paayh.com",
        ad_content: "Business campaign",
        ad_type: "business",
        cost_per_impression: 100,
        bid_price: 250,
        is_bidded: true,
        impressions: 1000,
        impression_count: 10,
        country: "Nigeria",
        targeting_all: false,
        is_paused: false,
        completed_at: null,
      };

      const makeSupabase = () => ({
        from: (table: string) => {
          if (table === "users") {
            return makeQueryChain({
              data: {
                id: "u1",
                email: "viewer@paayh.com",
                country: "Nigeria",
                industry: ["Technology"],
                ad_account_status: "active",
                monetized: "yes",
              },
              error: null,
            });
          }
          if (table === "deactivated_users") {
            return makeQueryChain({ data: null, error: null });
          }
          if (table === "addsactive") {
            return makeQueryChain({ data: [sampleAd], error: null }, () => {
              addsactiveQueries += 1;
            });
          }
          return makeQueryChain({ data: [], error: null });
        },
      });

      const mod1 = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const handleGetFeed1 = mod1.handleGetFeed as (
        sb: unknown,
        req: Request,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const req = new Request("https://example.supabase.co/functions/v1/campaigns-action", {
        method: "POST",
      });

      // 1. Cold miss -> queries DB and writes L2 ZSET + ad:detail
      const res1 = await handleGetFeed1(makeSupabase(), req, { limit: 10, offset: 0 });
      expect(res1.status).toBe(200);
      const data1 = await res1.json();
      expect(data1.ads.map((a: { id: string }) => a.id)).toContain("ad_biz_1");
      expect(addsactiveQueries).toBeGreaterThan(0);

      // Verify exact L2 keys match Web Rec #12
      expect(redis.zsets.has("pool:cat:zset:nigeria:business")).toBe(true);
      expect(redis.strings.has("ad:detail:ad_biz_1")).toBe(true);
      expect(
        redis.commands.some(
          (c) =>
            c[0] === "EXPIRE" &&
            c[1] === "pool:cat:zset:nigeria:business" &&
            c[2] === 30,
        ),
      ).toBe(true);
      expect(
        redis.commands.some(
          (c) => c[0] === "SET" && c[1] === "ad:detail:ad_biz_1" && c[4] === 1800,
        ),
      ).toBe(true);

      // 2. Warm L1 hit -> 0 addsactive DB queries & 0 ZREVRANGE calls
      addsactiveQueries = 0;
      const beforeCmdLen = redis.commands.length;
      const res2 = await handleGetFeed1(makeSupabase(), req, { limit: 10, offset: 0 });
      expect(res2.status).toBe(200);
      expect(addsactiveQueries).toBe(0);
      expect(
        redis.commands.slice(beforeCmdLen).some((c) => c[0] === "ZREVRANGE"),
      ).toBe(false);

      // 3. Cold L1 isolate + warm L2 Redis ZSET -> 0 addsactive DB queries
      const mod2 = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const handleGetFeed2 = mod2.handleGetFeed as typeof handleGetFeed1;
      addsactiveQueries = 0;
      const res3 = await handleGetFeed2(makeSupabase(), req, { limit: 10, offset: 0 });
      expect(res3.status).toBe(200);
      const data3 = await res3.json();
      expect(data3.ads.map((a: { id: string }) => a.id)).toContain("ad_biz_1");
      expect(addsactiveQueries).toBe(0);
    });

    it("rejects stale or wrong-category entries in L2 ad:detail:* and falls back to DB", async () => {
      const redis = makeInMemoryRedisPipeline();
      redis.zsets.set(
        "pool:cat:zset:nigeria:business",
        new Map([["ad_wrong_cat", 1_000_000_500]]),
      );
      // Poisoned wrong-category ad (politics stored under business shard)
      redis.strings.set(
        "ad:detail:ad_wrong_cat",
        JSON.stringify({
          id: "ad_wrong_cat",
          user_email: "pol@paayh.com",
          ad_type: "politics",
          country: "Nigeria",
          impressions: 500,
          impression_count: 1,
          is_paused: false,
          completed_at: null,
        }),
      );

      let dbRefetchedBusiness = false;
      const makeSupabase = () => ({
        from: (table: string) => {
          if (table === "users") {
            return makeQueryChain({
              data: {
                id: "u1",
                email: "viewer@paayh.com",
                country: "Nigeria",
                industry: ["Technology"],
                ad_account_status: "active",
                monetized: "yes",
              },
              error: null,
            });
          }
          if (table === "deactivated_users") {
            return makeQueryChain({ data: null, error: null });
          }
          if (table === "addsactive") {
            return makeQueryChain(
              {
                data: [
                  {
                    id: "ad_valid_biz",
                    user_email: "biz@paayh.com",
                    ad_type: "business",
                    country: "Nigeria",
                    impressions: 500,
                    impression_count: 1,
                    is_paused: false,
                    completed_at: null,
                  },
                ],
                error: null,
              },
              () => {
                dbRefetchedBusiness = true;
              },
            );
          }
          return makeQueryChain({ data: [], error: null });
        },
      });

      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const handleGetFeed = mod.handleGetFeed as (
        sb: unknown,
        req: Request,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const res = await handleGetFeed(
        makeSupabase(),
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" }),
        { limit: 10, offset: 0 },
      );
      const data = await res.json();
      expect(dbRefetchedBusiness).toBe(true);
      const ids = data.ads.map((a: { id: string }) => a.id);
      expect(ids).toContain("ad_valid_biz");
      expect(ids).not.toContain("ad_wrong_cat");
    });

    it("coalesces concurrent cold requests via single-flight and does NOT poison L1/L2 on DB errors", async () => {
      const redis = makeInMemoryRedisPipeline();
      let businessMainCalls = 0;
      let shouldFail = true;

      const makeSupabase = () => ({
        from: (table: string) => {
          if (table === "users") {
            return makeQueryChain({
              data: {
                id: "u1",
                email: "viewer@paayh.com",
                country: "Nigeria",
                industry: ["Technology"],
                ad_account_status: "active",
                monetized: "yes",
              },
              error: null,
            });
          }
          if (table === "deactivated_users") {
            return makeQueryChain({ data: null, error: null });
          }
          if (table === "addsactive") {
            let isBusinessShard = false;
            let isMainSlice = true;
            const chain: Record<string, unknown> = {
              select: () => chain,
              is: () => chain,
              eq: (_col: string, val: unknown) => {
                if (val === "business") isBusinessShard = true;
                if (_col === "is_rollover" && val === true) isMainSlice = false;
                return chain;
              },
              or: (expr: string) => {
                if (String(expr).includes("ad_type.eq.business")) isBusinessShard = true;
                if (String(expr).includes("is_bidded.is.null")) isMainSlice = false;
                return chain;
              },
              contains: () => chain,
              in: () => chain,
              order: () => chain,
              limit: () => chain,
              then: (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
                const run = async () => {
                  if (isBusinessShard && isMainSlice) {
                    businessMainCalls += 1;
                    await new Promise((r) => setTimeout(r, 25));
                  }
                  if (shouldFail) {
                    return { data: null, error: new Error("transient db failure") };
                  }
                  return {
                    data: isBusinessShard
                      ? [
                          {
                            id: "ad_recovered",
                            user_email: "biz@paayh.com",
                            ad_type: "business",
                            country: "Nigeria",
                            impressions: 500,
                            impression_count: 0,
                            is_paused: false,
                            completed_at: null,
                          },
                        ]
                      : [],
                    error: null,
                  };
                };
                return run().then(onFulfilled, onRejected);
              },
            };
            return chain;
          }
          return makeQueryChain({ data: [], error: null });
        },
      });

      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const handleGetFeed = mod.handleGetFeed as (
        sb: unknown,
        req: Request,
        body: Record<string, unknown>,
      ) => Promise<Response>;
      const req = new Request("https://example.supabase.co/functions/v1/campaigns-action", {
        method: "POST",
      });

      // Two concurrent failing cold requests coalesce to 1 DB call per shard and do NOT cache []
      await Promise.all([
        handleGetFeed(makeSupabase(), req, { limit: 10 }),
        handleGetFeed(makeSupabase(), req, { limit: 10 }),
      ]);
      expect(businessMainCalls).toBe(1);
      expect(redis.zsets.has("pool:cat:zset:nigeria:business")).toBe(false);

      // Next request succeeds because DB error was NOT poisoned into L1/L2
      shouldFail = false;
      const resOk = await handleGetFeed(makeSupabase(), req, { limit: 10 });
      const dataOk = await resOk.json();
      expect(dataOk.ads.map((a: { id: string }) => a.id)).toContain("ad_recovered");
      expect(businessMainCalls).toBe(2);
    });

    it("fetches ONLY missing ad:detail IDs on partial L2 hit without discarding cached hits", async () => {
      const redis = makeInMemoryRedisPipeline();
      redis.zsets.set(
        "pool:cat:zset:nigeria:business",
        new Map([
          ["ad_cached", 1_000_000_200],
          ["ad_missing", 1_000_000_100],
        ]),
      );
      redis.strings.set(
        "ad:detail:ad_cached",
        JSON.stringify({
          id: "ad_cached",
          user_email: "biz@paayh.com",
          ad_type: "business",
          country: "Nigeria",
          bid_price: 200,
          is_bidded: true,
          impressions: 500,
          impression_count: 1,
          is_paused: false,
          completed_at: null,
        }),
      );

      const inCalls: unknown[][] = [];
      const makeSupabase = () => ({
        from: (table: string) => {
          if (table === "users") {
            return makeQueryChain({
              data: {
                id: "u1",
                email: "viewer@paayh.com",
                country: "Nigeria",
                industry: ["Technology"],
                ad_account_status: "active",
                monetized: "yes",
              },
              error: null,
            });
          }
          if (table === "deactivated_users") {
            return makeQueryChain({ data: null, error: null });
          }
          if (table === "addsactive") {
            let requestedIds: unknown[] | null = null;
            const chain: Record<string, unknown> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: () => chain,
              contains: () => chain,
              order: () => chain,
              limit: () => chain,
              in: (_col: string, vals: unknown[]) => {
                requestedIds = vals;
                inCalls.push(vals);
                return chain;
              },
              then: (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
                const payload = requestedIds
                  ? [
                      {
                        id: "ad_missing",
                        user_email: "biz2@paayh.com",
                        ad_type: "business",
                        country: "Nigeria",
                        bid_price: 100,
                        is_bidded: true,
                        impressions: 500,
                        impression_count: 0,
                        is_paused: false,
                        completed_at: null,
                      },
                    ]
                  : [];
                return Promise.resolve({ data: payload, error: null }).then(onFulfilled, onRejected);
              },
            };
            return chain;
          }
          return makeQueryChain({ data: [], error: null });
        },
      });

      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const handleGetFeed = mod.handleGetFeed as (
        sb: unknown,
        req: Request,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const res = await handleGetFeed(
        makeSupabase(),
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" }),
        { limit: 10 },
      );
      const data = await res.json();
      expect(inCalls).toContainEqual(["ad_missing"]);
      const ids = data.ads.map((a: { id: string }) => a.id);
      expect(ids).toContain("ad_cached");
      expect(ids).toContain("ad_missing");
      expect(redis.strings.has("ad:detail:ad_missing")).toBe(true);
    });
  });

  describe("feedHighlights.ts shared active pool cache", () => {
    it("caches highlights:active_pool:v3 with targeting intact, serves L1/L2 hits with 0 DB queries, and filters per-viewer AFTER loading from pool", async () => {
      const redis = makeInMemoryRedisPipeline();
      let newsactiveQueries = 0;
      const nowIso = new Date().toISOString();

      const rows = [
        {
          id: "hl_vip",
          title: "VIP Only",
          content: "Secret offer",
          created_at: nowIso,
          campaign_days: 7,
          user_email: "pub@paayh.com",
          country: "Nigeria",
          interest: "Tech",
          is_bidded: true,
          bid_price: 5000,
          target_user_emails: ["vip@paayh.com"],
          target_behavior_segments: [],
        },
        {
          id: "hl_public",
          title: "Public Highlight",
          content: "For everyone",
          created_at: nowIso,
          campaign_days: 7,
          user_email: "pub@paayh.com",
          country: "Nigeria",
          interest: "General",
          is_bidded: false,
          bid_price: 0,
          target_user_emails: [],
          target_behavior_segments: [],
        },
      ];

      const makeSupabase = () => ({
        from: (table: string) => {
          if (table === "newsactive") {
            return makeQueryChain({ data: rows, error: null }, () => {
              newsactiveQueries += 1;
            });
          }
          if (table === "users") {
            return makeQueryChain({
              data: { country: "Nigeria", interest: "Tech", monetized: "yes" },
              error: null,
            });
          }
          return makeQueryChain({ data: [], error: null });
        },
      });

      let currentEmail = "vip@paayh.com";
      const mod1 = loadEdgeModule("supabase/functions/campaigns-action/feedHighlights.ts", {
        moduleExports: makeFeedDeps({
          pipeline: redis.exec,
          verifiedEmail: "vip@paayh.com",
        }),
      });
      // Override auth dynamically for viewer switching
      const authStub = {
        getVerifiedUserEmail: async () => currentEmail,
        checkAccountBlockedEdge: async () => ({ blocked: false }),
      };
      const deps1 = {
        ...makeFeedDeps({ pipeline: redis.exec }),
        "../_shared/auth.ts": authStub,
      };
      const modShared = loadEdgeModule("supabase/functions/campaigns-action/feedHighlights.ts", {
        moduleExports: deps1,
      });
      const getHighlights = modShared.handleGetHighlights as (
        sb: unknown,
        req: Request,
        body: Record<string, unknown>,
        opts?: { blockChecked?: boolean },
      ) => Promise<Response>;
      void mod1;

      const req = new Request("https://example.supabase.co/functions/v1/campaigns-action", {
        method: "POST",
      });

      // 1. Cold miss as VIP viewer -> loads Nigeria + __global__ x (feed, status) shards (4 DB queries), writes non-stripped targeting into L2
      const resVip = await getHighlights(makeSupabase(), req, {}, { blockChecked: true });
      const dataVip = await resVip.json();
      expect(dataVip.highlights.map((h: { id: string }) => h.id)).toEqual([
        "hl_vip",
        "hl_public",
      ]);
      const coldMissQueries = newsactiveQueries;
      expect(coldMissQueries).toBe(4);
      const cachedPool = JSON.parse(
        redis.strings.get("highlights:active_pool:v4:0:nigeria:feed") || "[]",
      );
      expect(cachedPool[0].target_user_emails).toEqual(["vip@paayh.com"]);

      // 2. Different viewer hits SAME L1/L2 cache -> 0 extra DB queries, NEVER leaks hl_vip!
      currentEmail = "other@paayh.com";
      const resOther = await getHighlights(makeSupabase(), req, {}, { blockChecked: true });
      const dataOther = await resOther.json();
      expect(dataOther.highlights.map((h: { id: string }) => h.id)).toEqual(["hl_public"]);
      expect(newsactiveQueries).toBe(coldMissQueries);

      // 3. Fresh isolate hits L2 sharded/city-scoped cache -> 0 extra DB queries, still filters per-viewer!
      const mod2 = loadEdgeModule("supabase/functions/campaigns-action/feedHighlights.ts", {
        moduleExports: deps1,
      });
      const getHighlights2 = mod2.handleGetHighlights as typeof getHighlights;
      const resOther2 = await getHighlights2(makeSupabase(), req, {}, { blockChecked: true });
      const dataOther2 = await resOther2.json();
      expect(dataOther2.highlights.map((h: { id: string }) => h.id)).toEqual(["hl_public"]);
      expect(newsactiveQueries).toBe(coldMissQueries);
    });

    it("coalesces concurrent cold requests and does NOT poison L1/L2 on DB errors", async () => {
      const redis = makeInMemoryRedisPipeline();
      let newsactiveQueries = 0;
      let failDb = true;

      const makeSupabase = () => ({
        from: (table: string) => {
          if (table === "newsactive") {
            const chain: Record<string, unknown> = {
              select: () => chain,
              or: () => chain,
              gte: () => chain,
              order: () => chain,
              limit: () => chain,
              then: (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
                const run = async () => {
                  newsactiveQueries += 1;
                  await new Promise((r) => setTimeout(r, 25));
                  if (failDb) return { data: null, error: new Error("timeout") };
                  return {
                    data: [
                      {
                        id: "hl_ok",
                        title: "Recovered",
                        content: "Back online",
                        created_at: new Date().toISOString(),
                        campaign_days: 3,
                        user_email: "pub@paayh.com",
                      },
                    ],
                    error: null,
                  };
                };
                return run().then(onFulfilled, onRejected);
              },
            };
            return chain;
          }
          return makeQueryChain({ data: [], error: null });
        },
      });

      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedHighlights.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const getHighlights = mod.handleGetHighlights as (
        sb: unknown,
        req: Request,
        body: Record<string, unknown>,
        opts?: { blockChecked?: boolean },
      ) => Promise<Response>;
      const req = new Request("https://example.supabase.co/functions/v1/campaigns-action", {
        method: "POST",
      });

      await Promise.all([
        getHighlights(makeSupabase(), req, {}, { blockChecked: true }),
        getHighlights(makeSupabase(), req, {}, { blockChecked: true }),
      ]);
      // Single-flight coalesces concurrent cold requests per shard (__global__ x 2 types = 2 queries total)
      expect(newsactiveQueries).toBe(2);
      expect(redis.strings.has("highlights:active_pool:v4:0:__global__:feed")).toBe(false);
      expect(redis.strings.has("highlights:active_pool:v4:0:__global__:status")).toBe(false);

      failDb = false;
      const res = await getHighlights(makeSupabase(), req, {}, { blockChecked: true });
      const data = await res.json();
      expect(data.highlights.map((h: { id: string }) => h.id)).toEqual(["hl_ok"]);
      expect(newsactiveQueries).toBe(4);
    });
  });

  describe("feedProfiles.ts L1 + L2 publisher profile cache", () => {
    it("caches publisher:profile:* in L2 with sensitive fields stripped, serves L1/L2 hits with 0 DB queries, and filters deactivated/perm_banned", async () => {
      const redis = makeInMemoryRedisPipeline();
      let dbQueries = 0;

      const makeSupabase = () => ({
        from: () =>
          makeQueryChain(
            {
              data: [
                {
                  email: "active@paayh.com",
                  username: "activebrand",
                  business_name: "Active Brand",
                  firstName: "Alice",
                  profileImage: "https://cdn.example/a.png",
                  monetized: true,
                  ad_account_status: "active",
                  passphrase: "SECRET",
                  wallet_pin_hash: "HASH1",
                  bvn_hash: "HASH2",
                  nin_hash: "HASH3",
                },
                {
                  email: "banned@paayh.com",
                  username: "badactor",
                  business_name: "Bad Co",
                  firstName: "Bob",
                  ad_account_status: "perm_banned",
                  passphrase: "SECRET",
                },
              ],
              error: null,
            },
            () => {
              dbQueries += 1;
            },
          ),
      });

      const makeProfileDeps = () => ({
        "../_shared/crypto.ts": {
          decryptSensitiveFieldEdge: async (v: string) => v,
        },
        "../_shared/cors.ts": makeCorsMod(),
        "../_shared/rateLimit.ts": { upstashPipeline: redis.exec },
      });

      const mod1 = loadEdgeModule("supabase/functions/campaigns-action/feedProfiles.ts", {
        moduleExports: makeProfileDeps(),
      });
      const hydrate1 = mod1.hydrateEdgePublisherProfiles as (
        sb: unknown,
        emails: string[],
      ) => Promise<Record<string, Record<string, unknown>>>;
      const isBlocked1 = mod1.isEdgePublisherAccountBlocked as (e: string) => boolean;

      const res1 = await hydrate1(makeSupabase(), ["active@paayh.com", "banned@paayh.com"]);
      expect(dbQueries).toBe(1);
      expect(Object.keys(res1)).toHaveLength(1);
      expect(isBlocked1("banned@paayh.com")).toBe(true);
      expect(isBlocked1("active@paayh.com")).toBe(false);

      // Verify sensitive fields stripped from Redis JSON
      const storedActive = redis.strings.get("publisher:profile:active@paayh.com") || "";
      expect(storedActive).not.toContain("passphrase");
      expect(storedActive).not.toContain("wallet_pin_hash");
      expect(storedActive).not.toContain("bvn_hash");
      expect(storedActive).not.toContain("nin_hash");
      expect(storedActive).not.toContain("active@paayh.com");

      // L1 hit -> 0 DB queries
      dbQueries = 0;
      const resL1 = await hydrate1(makeSupabase(), ["active@paayh.com", "banned@paayh.com"]);
      expect(dbQueries).toBe(0);
      expect(Object.keys(resL1)).toHaveLength(1);

      // Fresh isolate L2 MGET hit -> 0 DB queries & banned still filtered
      const mod2 = loadEdgeModule("supabase/functions/campaigns-action/feedProfiles.ts", {
        moduleExports: makeProfileDeps(),
      });
      const hydrate2 = mod2.hydrateEdgePublisherProfiles as typeof hydrate1;
      const isBlocked2 = mod2.isEdgePublisherAccountBlocked as typeof isBlocked1;
      const resL2 = await hydrate2(makeSupabase(), ["active@paayh.com", "banned@paayh.com"]);
      expect(dbQueries).toBe(0);
      expect(Object.keys(resL2)).toHaveLength(1);
      expect(isBlocked2("banned@paayh.com")).toBe(true);
    });
  });

  describe("earn-payout/index.ts module-scope createClient & read replica", () => {
    it("initializes createClient once at module scope across multiple requests", async () => {
      const createClientSpy = vi.fn(() => ({ from: () => makeQueryChain({ data: null, error: null }) }));
      let handler: ((req: Request) => Promise<Response>) | null = null;

      loadEdgeModule("supabase/functions/earn-payout/index.ts", {
        env: {
          SUPABASE_URL: "https://primary.supabase.co",
          SUPABASE_SERVICE_ROLE_KEY: "primary-key",
          SUPABASE_READONLY_URL: "https://replica.supabase.co",
          SUPABASE_READONLY_SERVICE_ROLE_KEY: "replica-key",
        },
        serveCapture: (fn) => {
          handler = fn;
        },
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: createClientSpy },
          "../_shared/auth.ts": {
            checkAccountBlockedEdge: async () => ({ blocked: false }),
            getVerifiedUserEmail: async () => "viewer@paayh.com",
          },
          "../_shared/cors.ts": makeCorsMod(),
          "./claimProcessor.ts": {
            handleEarnClaim: async () => makeJson({ success: true }),
          },
          "./engagementActions.ts": {
            handleMutualAction: async () => makeJson({ success: true }),
            handleSeenAction: async () => makeJson({ success: true }),
            handleViewStartAction: async () => makeJson({ success: true }),
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: async () => ({ allowed: true, remaining: 50, retryAfter: 0 }),
          },
          "../_shared/securityControls.ts": {
            checkEdgeSecurityControls: async () => ({ allowed: true }),
          },
        },
      });

      expect(createClientSpy).toHaveBeenCalledTimes(2); // 1 primary + 1 read replica at module load
      for (let i = 0; i < 3; i++) {
        const res = await handler!(
          new Request("https://primary.supabase.co/functions/v1/earn-payout", {
            method: "POST",
            body: JSON.stringify({ type: "earn", adId: "ad_1" }),
          }),
        );
        expect(res.status).toBe(200);
      }
      // Still strictly 2 total — zero per-request client creation!
      expect(createClientSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("Cache invalidation hooks on Edge mutations & read replica routing", () => {
    it("evicts L1 + L2 pool:cat:zset:* and highlights:active_pool:v3 on pause_ad, cancel_ad, pause_highlight, delete_highlight", async () => {
      const redis = makeInMemoryRedisPipeline();
      const catMod = makeCategoryPoolMod(redis.exec);
      const evictAdL1 = vi.fn();
      const invalidateHlL1 = vi.fn();

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementManage.ts", {
        moduleExports: {
          "https://esm.sh/@supabase/supabase-js@2": { createClient: () => ({}) },
          "../_shared/atwEngine.ts": {
            computeAtwTierDetails: () => ({ tier: "T1", tierLevel: 1 }),
            getScoreIncrementForStars: () => 0.1,
          },
          "../_shared/categoryPool.ts": catMod,
          "../_shared/cors.ts": makeCorsMod(),
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({}),
            parseNumericAtwLevel: () => 1,
          },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: async () => ({ allowed: true, remaining: 5, retryAfter: 0 }),
            upstashPipeline: redis.exec,
          },
          "../_shared/recovery.ts": {
            archiveRowsToRecoveryTrashEdge: async () => {},
          },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: evictAdL1 },
          "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: invalidateHlL1 },
        },
      });

      const handlePauseOrCancel = mod.handlePauseOrCancel as (
        sb: unknown,
        email: string,
        action: "pause_ad" | "pause_highlight" | "cancel_ad" | "delete_highlight",
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const sb = {
        rpc: async () => ({ data: null, error: null }),
        from: (table: string) => {
          if (table === "deactivated_users") {
            return makeQueryChain({ data: null, error: null });
          }
          if (table === "addsactive") {
            return makeQueryChain({
              data: {
                id: "ad_99",
                user_email: "owner@paayh.com",
                ad_type: "business",
                country: "Nigeria",
                is_paused: false,
                admin_statement: null,
              },
              error: null,
            });
          }
          if (table === "newsactive") {
            return makeQueryChain({
              data: {
                id: "hl_99",
                user_email: "owner@paayh.com",
                is_paused: false,
                admin_statement: null,
                image_url: "",
              },
              error: null,
            });
          }
          return makeQueryChain({ data: null, error: null });
        },
      };

      // Pre-seed L2 caches
      redis.strings.set("ad:detail:ad_99", "{}");
      redis.zsets.set("pool:cat:zset:nigeria:business", new Map([["ad_99", 500]]));
      redis.strings.set("highlights:active_pool:v3", "[]");

      const r1 = await handlePauseOrCancel(sb, "owner@paayh.com", "pause_ad", {
        adId: "ad_99",
        isPaused: true,
      });
      expect(r1.status).toBe(200);
      expect(evictAdL1).toHaveBeenCalledWith("ad_99");
      expect(redis.strings.has("ad:detail:ad_99")).toBe(false);
      expect(redis.zsets.get("pool:cat:zset:nigeria:business")?.has("ad_99")).toBe(false);

      // Re-seed and test cancel_ad
      redis.strings.set("ad:detail:ad_99", "{}");
      redis.zsets.set("pool:cat:zset:nigeria:business", new Map([["ad_99", 500]]));
      const r2 = await handlePauseOrCancel(sb, "owner@paayh.com", "cancel_ad", { adId: "ad_99" });
      expect(r2.status).toBe(200);
      expect(evictAdL1).toHaveBeenCalledTimes(2);
      expect(redis.strings.has("ad:detail:ad_99")).toBe(false);

      // Test pause_highlight & delete_highlight
      const r3 = await handlePauseOrCancel(sb, "owner@paayh.com", "pause_highlight", {
        highlightId: "hl_99",
        isPaused: true,
      });
      expect(r3.status).toBe(200);
      expect(invalidateHlL1).toHaveBeenCalledTimes(1);
      expect(redis.strings.has("highlights:active_pool:v3")).toBe(false);
      expect(redis.strings.get("highlights:v3:ver")).toBe("1");

      redis.strings.set("highlights:active_pool:v3", "[]");
      const r4 = await handlePauseOrCancel(sb, "owner@paayh.com", "delete_highlight", {
        highlightId: "hl_99",
      });
      expect(r4.status).toBe(200);
      expect(invalidateHlL1).toHaveBeenCalledTimes(2);
      expect(redis.strings.has("highlights:active_pool:v3")).toBe(false);
      expect(redis.strings.get("highlights:v3:ver")).toBe("2");
    });

    it("verifies campaigns-action/index.ts routes get_highlights to supabaseReadOnly while keeping block check on primary", () => {
      const idxSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/index.ts"),
        "utf8",
      );
      expect(idxSrc).toContain(
        "checkAccountBlockedEdge(supabase, hlEmailKey)",
      );
      expect(idxSrc).toContain(
        "handleGetHighlights(supabaseReadOnly, req, body, { blockChecked: true })",
      );
    });

    it("verifies boost, submit edit, and archiveExhaustedAd wire invalidation hooks", () => {
      const boostSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/manageBoostAndList.ts"),
        "utf8",
      );
      expect(boostSrc).toContain("evictAdFromEdgeL1FeedCaches(targetId)");
      expect(boostSrc).toContain("evictAdFromRedisCategoryPoolsEdge(targetId");
      expect(boostSrc).toContain("invalidateEdgeHighlightsPoolL1()");
      expect(boostSrc).toContain("invalidateHighlightsPoolCacheEdge(targetId)");

      const submitAdSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/manageAds.ts"),
        "utf8",
      );
      expect(submitAdSrc).toContain("evictAdFromEdgeL1FeedCaches(editingId)");
      expect(submitAdSrc).toContain("evictAdFromRedisCategoryPoolsEdge(editingId");

      const submitHlSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/manageHighlights.ts"),
        "utf8",
      );
      expect(submitHlSrc).toContain("invalidateEdgeHighlightsPoolL1()");
      expect(submitHlSrc).toContain("invalidateHighlightsPoolCacheEdge(editingId)");

      const archiveSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/earn-payout/tokenAndArchive.ts"),
        "utf8",
      );
      expect(archiveSrc).toContain("evictAdFromRedisCategoryPoolsEdge(adId");
    });

    it("never trusts stale security/block flags from L2 user:profile:* and checks DB fresh", async () => {
      const redis = makeInMemoryRedisPipeline();
      redis.strings.set(
        "user:profile:viewer@paayh.com",
        JSON.stringify({
          email: "viewer@paayh.com",
          country: "Nigeria",
          industry: ["Technology"],
          ad_account_status: "active",
          suspended_until: null,
        }),
      );

      let userStatus = "active";
      const makeSupabase = () => ({
        from: (table: string) => {
          if (table === "users") {
            return makeQueryChain({
              data: {
                id: "u1",
                email: "viewer@paayh.com",
                ad_account_status: userStatus,
                monetized: "yes",
              },
              error: null,
            });
          }
          if (table === "deactivated_users") {
            return makeQueryChain({ data: null, error: null });
          }
          return makeQueryChain({ data: [], error: null });
        },
      });

      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const handleGetFeed = mod.handleGetFeed as (
        sb: unknown,
        req: Request,
        body: Record<string, unknown>,
      ) => Promise<Response>;
      const req = new Request("https://example.supabase.co/functions/v1/campaigns-action", {
        method: "POST",
      });

      // Warm L1 targeting cache while active
      const r1 = await handleGetFeed(makeSupabase(), req, { limit: 10 });
      expect(r1.status).toBe(200);

      // Account deactivated in DB while L1 & L2 still have stale profile -> MUST return 403
      userStatus = "deactivated";
      const r2 = await handleGetFeed(makeSupabase(), req, { limit: 10 });
      expect(r2.status).toBe(403);
    });

    it("upstashPipeline handles ZREVRANGE/ZADD/ZREM/MGET/DEL/EXPIRE/INCR cleanly without tripping quota on non-quota errors and fails closed on checkEdgeRateLimit", async () => {
      const origFetch = globalThis.fetch;
      const sentBodies: unknown[] = [];
      try {
        globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body || "[]"));
          sentBodies.push(parsed);
          return new Response(
            JSON.stringify([
              { result: ["ad_1"] },
              { result: 1 },
              { result: 1 },
              { result: ["{}"] },
              { result: 1 },
              { result: 1 },
              { result: 2 },
            ]),
            { status: 200 },
          );
        }) as unknown as typeof fetch;

        const mod = loadEdgeModule("supabase/functions/_shared/rateLimit.ts");
        const upstashPipeline = mod.upstashPipeline as (
          cmds: PipelineCmd[],
        ) => Promise<Array<{ result?: unknown; error?: string }> | null>;
        const isOpen = mod.isUpstashQuotaCircuitOpen as () => boolean;
        const checkEdgeRateLimit = mod.checkEdgeRateLimit as (
          key: string,
          limit: number,
          windowSec: number,
          opts?: { failClosed?: boolean },
        ) => Promise<{ allowed: boolean; unavailable?: boolean }>;

        const cmds: PipelineCmd[] = [
          ["ZREVRANGE", "pool:cat:zset:nigeria:business", 0, 50],
          ["ZADD", "pool:cat:zset:nigeria:business", 100, "ad_1"],
          ["ZREM", "pool:cat:zset:nigeria:business", "ad_1"],
          ["MGET", "ad:detail:ad_1"],
          ["DEL", "ad:detail:ad_1"],
          ["EXPIRE", "pool:cat:zset:nigeria:business", 30],
          ["INCR", "highlights:v3:ver"],
        ];
        const out = await upstashPipeline(cmds);
        expect(out).toHaveLength(7);
        expect(sentBodies[0]).toEqual(cmds);
        expect(isOpen()).toBe(false);

        // Non-quota HTTP 400 (e.g. command syntax issue) must NOT falsely trip quota circuit
        globalThis.fetch = vi.fn(
          async () => new Response("ERR syntax error", { status: 400 }),
        ) as unknown as typeof fetch;
        expect(await upstashPipeline([["ZREVRANGE", "k", 0, 1]])).toBeNull();
        expect(isOpen()).toBe(false);

        // failClosed security check MUST deny when Redis pipeline fails
        const rl = await checkEdgeRateLimit("sec:test", 10, 60, { failClosed: true });
        expect(rl.allowed).toBe(false);
        expect(rl.unavailable).toBe(true);
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it("evicts both old and new country ZSET pools when editing an ad changes country", async () => {
      const redis = makeInMemoryRedisPipeline();
      const catMod = makeCategoryPoolMod(redis.exec);
      const evictAdL1 = vi.fn();
      redis.zsets.set("pool:cat:zset:nigeria:business", new Map([["ad_edit_1", 500]]));
      redis.zsets.set("pool:cat:zset:ghana:business", new Map([["ad_edit_1", 500]]));
      redis.strings.set("ad:detail:ad_edit_1", "{}");

      const mod = loadEdgeModule("supabase/functions/campaigns-action/manageAds.ts", {
        moduleExports: {
          "../_shared/adCapacity.ts": {
            assessAdDeliveryCapacityEdge: async () => ({ telemetryAvailable: false, allowed: true }),
            toPublicEdgeCapacityResponse: () => ({}),
          },
          "../_shared/adPricing.ts": {
            MAX_AD_DURATION_DAYS: 90,
            resolveUserPricingCountryEdge: async () => "Nigeria",
            validateAdCtasForCategoryEdge: () => ({ ok: true }),
            validateAndComputeAdPricingEdge: async () => ({
              ok: true,
              adCategory: "business",
              impressionsCount: 100,
              canonicalRateNgn: 10,
              canonicalTotalCostNgn: 1000,
              isBidded: false,
            }),
            validatePollPayloadEdge: () => ({ ok: true, hasPoll: false, pollOptions: [], pollQuestion: null }),
          },
          "../_shared/categoryPool.ts": catMod,
          "../_shared/cors.ts": makeCorsMod(),
          "../_shared/urlValidation.ts": {
            validateSafeMediaUrl: () => ({ valid: true, sanitized: null }),
            validateSafeUrl: () => ({ valid: true, sanitized: null }),
          },
          "../_shared/phoneFormat.ts": {
            normalizePhoneToE164Edge: (v: string) => v,
          },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: evictAdL1 },
          "./manageShared.ts": {
            ensureActiveAdvertiser: async () => ({ ok: true }),
            checkCampaignQueueLimitEdge: async () => ({ ok: true }),
          },
        },
      });

      const handleSubmitAd = mod.handleSubmitAd as (
        sb: unknown,
        email: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const sb = {
        from: (table: string) => {
          if (table === "addsactive") {
            return makeQueryChain({
              data: { id: "ad_edit_1", user_email: "owner@paayh.com", country: "Nigeria" },
              error: null,
            });
          }
          if (table === "adds") {
            return makeQueryChain({
              data: { id: "ad_edit_1", user_email: "owner@paayh.com", country: "Ghana" },
              error: null,
            });
          }
          return makeQueryChain({ data: null, error: null });
        },
      };

      const res = await handleSubmitAd(sb, "owner@paayh.com", {
        editingId: "ad_edit_1",
        ad_content: "Relocated campaign",
        ad_type: "business",
        country: "Ghana",
        impressions: 100,
        campaign_days: 3,
      });
      expect(res.status).toBe(200);
      expect(evictAdL1).toHaveBeenCalledWith("ad_edit_1");
      expect(redis.strings.has("ad:detail:ad_edit_1")).toBe(false);
      expect(redis.zsets.get("pool:cat:zset:nigeria:business")?.has("ad_edit_1")).toBe(false);
      expect(redis.zsets.get("pool:cat:zset:ghana:business")?.has("ad_edit_1")).toBe(false);
    });

    it("expires L1 ad:detail after 30s (not 1800s) while keeping Redis ad:detail TTL at 1800s", async () => {
      vi.useFakeTimers();
      try {
        const redis = makeInMemoryRedisPipeline();
        let dbSharedFetches = 0;
        let adPaused = false;
        const makeSupabase = () => ({
          from: (table: string) => {
            if (table === "users") {
              return makeQueryChain({
                data: { id: "u1", email: "viewer@paayh.com", country: "Nigeria", ad_account_status: "active", monetized: "yes" },
                error: null,
              });
            }
            if (table === "deactivated_users") return makeQueryChain({ data: null, error: null });
            if (table === "addsactive") {
              return makeQueryChain(
                {
                  data: adPaused
                    ? { id: "ad_sh_1", user_email: "biz@paayh.com", ad_type: "business", is_paused: true, completed_at: null }
                    : { id: "ad_sh_1", user_email: "biz@paayh.com", ad_type: "business", is_paused: false, completed_at: null },
                  error: null,
                },
                () => { dbSharedFetches += 1; },
              );
            }
            return makeQueryChain({ data: [], error: null });
          },
        });

        const mod = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
          moduleExports: makeFeedDeps({ pipeline: redis.exec }),
        });
        const handleGetFeed = mod.handleGetFeed as (sb: unknown, req: Request, body: Record<string, unknown>) => Promise<Response>;
        const req = new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" });

        // Cold load caches L1 (30s) and L2 (1800s)
        const r1 = await handleGetFeed(makeSupabase(), req, { sharedAdId: "ad_sh_1" });
        expect((await r1.json()).ads.map((a: { id: string }) => a.id)).toEqual(["ad_sh_1"]);
        expect(dbSharedFetches).toBe(1);
        expect(redis.commands.some((c) => c[0] === "SET" && c[1] === "ad:detail:ad_sh_1" && c[4] === 1800)).toBe(true);

        // Web pauses ad & deletes Redis key; advance 31s so L1 expires -> MUST refetch and drop paused ad
        adPaused = true;
        redis.strings.delete("ad:detail:ad_sh_1");
        vi.advanceTimersByTime(31_000);

        const r2 = await handleGetFeed(makeSupabase(), req, { sharedAdId: "ad_sh_1" });
        const d2 = await r2.json();
        expect(d2.ads).toEqual([]);
        expect(d2.sharedAdUnavailable).toBe(true);
        expect(dbSharedFetches).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stores mutual ad IDs in feed:mutual:ids:* and immediately drops paused mutual ads when ad:detail is deleted", async () => {
      const redis = makeInMemoryRedisPipeline();
      let mutualDbCalls = 0;
      let mutualPaused = false;
      const mutualAd = () => ({
        id: "ad_mut_1",
        user_email: "friend@paayh.com",
        ad_type: "individual",
        country: "Nigeria",
        mutual_targets: ["viewer@paayh.com"],
        impressions: 100,
        impression_count: 0,
        is_paused: mutualPaused,
        completed_at: null,
      });

      const makeSupabase = () => ({
        from: (table: string) => {
          if (table === "users") {
            return makeQueryChain({
              data: { id: "u1", email: "viewer@paayh.com", country: "Nigeria", industry: ["Technology"], ad_account_status: "active", monetized: "yes" },
              error: null,
            });
          }
          if (table === "deactivated_users") return makeQueryChain({ data: null, error: null });
          if (table === "addsactive") {
            let isMutual = false;
            const chain: Record<string, unknown> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: () => chain,
              in: () => chain,
              order: () => chain,
              limit: () => chain,
              contains: () => { isMutual = true; return chain; },
              then: (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) => {
                if (isMutual) {
                  mutualDbCalls += 1;
                  return Promise.resolve({ data: mutualPaused ? [] : [mutualAd()], error: null }).then(onFulfilled, onRejected);
                }
                return Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
              },
            };
            return chain;
          }
          return makeQueryChain({ data: [], error: null });
        },
      });

      const mod1 = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const req = new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" });
      const r1 = await (mod1.handleGetFeed as (sb: unknown, req: Request, body: Record<string, unknown>) => Promise<Response>)(
        makeSupabase(), req, { limit: 10 },
      );
      expect((await r1.json()).ads.map((a: { id: string }) => a.id)).toContain("ad_mut_1");
      expect(mutualDbCalls).toBe(1);
      expect(redis.strings.get("feed:mutual:ids:viewer@paayh.com")).toBe(JSON.stringify(["ad_mut_1"]));
      expect(redis.strings.has("ad:detail:ad_mut_1")).toBe(true);

      // Fresh isolate while ad:detail is live -> 0 mutual DB queries
      const mod2 = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const r2 = await (mod2.handleGetFeed as (sb: unknown, req: Request, body: Record<string, unknown>) => Promise<Response>)(
        makeSupabase(), req, { limit: 10 },
      );
      expect((await r2.json()).ads.map((a: { id: string }) => a.id)).toContain("ad_mut_1");
      expect(mutualDbCalls).toBe(1);

      // Advertiser pauses ad (deletes ad:detail:ad_mut_1) -> fresh isolate refetches & drops paused ad immediately
      mutualPaused = true;
      redis.strings.delete("ad:detail:ad_mut_1");
      const mod3 = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const r3 = await (mod3.handleGetFeed as (sb: unknown, req: Request, body: Record<string, unknown>) => Promise<Response>)(
        makeSupabase(), req, { limit: 10 },
      );
      expect((await r3.json()).ads.map((a: { id: string }) => a.id)).not.toContain("ad_mut_1");
      expect(mutualDbCalls).toBe(2);
    });

    it("merges Postgres blocklists when blocked:*:sync:* sentinel is absent so partial Redis sets never shadow older blocks", async () => {
      const redis = makeInMemoryRedisPipeline();
      // Simulate Redis flush followed by 1 new block (sync sentinel absent!)
      redis.sets.set("blocked:ads:viewer@paayh.com", new Set(["ad_new_block"]));
      redis.sets.set("blocked:advertisers:viewer@paayh.com", new Set(["adv_new@paayh.com"]));

      const makeSupabase = () => ({
        from: (table: string) => {
          if (table === "users") {
            return makeQueryChain({
              data: { id: "u1", email: "viewer@paayh.com", country: "Nigeria", industry: ["Technology"], ad_account_status: "active", monetized: "yes" },
              error: null,
            });
          }
          if (table === "deactivated_users") return makeQueryChain({ data: null, error: null });
          if (table === "blocked_ads") {
            return makeQueryChain({ data: [{ ad_id: "ad_old_block" }], error: null });
          }
          if (table === "blocked_advertisers") {
            return makeQueryChain({ data: [{ advertiser_email: "adv_old@paayh.com" }], error: null });
          }
          if (table === "addsactive") {
            return makeQueryChain({
              data: [
                { id: "ad_old_block", user_email: "ok@paayh.com", ad_type: "business", country: "Nigeria", impressions: 100, impression_count: 0, is_paused: false, completed_at: null },
                { id: "ad_new_block", user_email: "ok@paayh.com", ad_type: "business", country: "Nigeria", impressions: 100, impression_count: 0, is_paused: false, completed_at: null },
                { id: "ad_adv_old", user_email: "adv_old@paayh.com", ad_type: "business", country: "Nigeria", impressions: 100, impression_count: 0, is_paused: false, completed_at: null },
                { id: "ad_ok", user_email: "ok@paayh.com", ad_type: "business", country: "Nigeria", impressions: 100, impression_count: 0, is_paused: false, completed_at: null },
              ],
              error: null,
            });
          }
          return makeQueryChain({ data: [], error: null });
        },
      });

      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps({ pipeline: redis.exec }),
      });
      const res = await (mod.handleGetFeed as (sb: unknown, req: Request, body: Record<string, unknown>) => Promise<Response>)(
        makeSupabase(),
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" }),
        { limit: 10 },
      );
      const ids = (await res.json()).ads.map((a: { id: string }) => a.id);
      expect(ids).toEqual(["ad_ok"]);
      expect(redis.strings.get("blocked:ads:sync:viewer@paayh.com")).toBe("1");
      expect(redis.sets.get("blocked:ads:viewer@paayh.com")?.has("ad_old_block")).toBe(true);
      expect(redis.sets.get("blocked:ads:viewer@paayh.com")?.has("ad_new_block")).toBe(true);
      expect(redis.strings.get("blocked:advertisers:sync:viewer@paayh.com")).toBe("1");
      expect(redis.sets.get("blocked:advertisers:viewer@paayh.com")?.has("adv_old@paayh.com")).toBe(true);
      expect(redis.sets.get("blocked:advertisers:viewer@paayh.com")?.has("adv_new@paayh.com")).toBe(true);
    });

    it("feedHighlights ignores partial user:profile:* missing monetization flags and loads fresh from DB", async () => {
      const redis = makeInMemoryRedisPipeline();
      redis.strings.set(
        "user:profile:viewer@paayh.com",
        JSON.stringify({ email: "viewer@paayh.com", country: "Nigeria", interest: "Tech" }),
      );
      let userDbCalls = 0;
      const nowIso = new Date().toISOString();
      const makeSupabase = () => ({
        from: (table: string) => {
          if (table === "users") {
            return makeQueryChain(
              {
                data: {
                  country: "Nigeria",
                  interest: "Tech",
                  monetized: "yes",
                  has_cancelled_monetization: false,
                  is_career: false,
                  is_affiliate: false,
                },
                error: null,
              },
              () => { userDbCalls += 1; },
            );
          }
          if (table === "newsactive") {
            return makeQueryChain({
              data: [
                {
                  id: "hl_monetized",
                  title: "Monetized",
                  content: "Only monetized",
                  created_at: nowIso,
                  campaign_days: 3,
                  user_email: "pub@paayh.com",
                  target_behavior_segments: ["monetized_only"],
                },
              ],
              error: null,
            });
          }
          return makeQueryChain({ data: [], error: null });
        },
      });

      const deps = {
        ...makeFeedDeps({ pipeline: redis.exec }),
        "../_shared/behavioralSegments.ts": {
          getUserBehavioralSnapshotEdge: async () => null,
          matchesBehavioralTargetingEdge: ({ isMonetized }: { isMonetized: boolean }) => Boolean(isMonetized),
          parseTargetingListEdge: (v: unknown) => (Array.isArray(v) ? v.map(String) : []),
        },
      };
      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedHighlights.ts", {
        moduleExports: deps,
      });
      const res = await (mod.handleGetHighlights as (
        sb: unknown,
        req: Request,
        body: Record<string, unknown>,
        opts?: { blockChecked?: boolean },
      ) => Promise<Response>)(
        makeSupabase(),
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" }),
        {},
        { blockChecked: true },
      );
      expect(userDbCalls).toBe(1);
      expect((await res.json()).highlights.map((h: { id: string }) => h.id)).toEqual(["hl_monetized"]);
    });

    it("archiveExhaustedAd re-reads live addsactive row on RPC fallback so partial cached snapshots never zero out clicks or totals", async () => {
      const redis = makeInMemoryRedisPipeline();
      const catMod = makeCategoryPoolMod(redis.exec);
      const upsertedCompleted: Array<Record<string, unknown>> = [];

      const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        moduleExports: {
          "../_shared/categoryPool.ts": catMod,
          "../_shared/cors.ts": makeCorsMod(),
          "../_shared/rateLimit.ts": { upstashPipeline: redis.exec },
        },
      });
      const archiveExhaustedAd = mod.archiveExhaustedAd as (
        sb: unknown,
        adRow: Record<string, unknown>,
        finalCount: number,
      ) => Promise<void>;

      const sb = {
        rpc: async () => ({ error: new Error("rpc unavailable") }),
        from: (table: string) => {
          if (table === "addsactive") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: "ad_arch_1",
                      user_id: "uid_123",
                      user_email: "owner@paayh.com",
                      ad_type: "business",
                      country: "Nigeria",
                      impressions: 100,
                      impression_count: 100,
                      total_cost: 50000,
                      clicks_website: 17,
                      clicks_poll: 9,
                      fraud_intercepted_count: 3,
                    },
                    error: null,
                  }),
                }),
              }),
              delete: () => makeQueryChain({ data: null, error: null }),
            };
          }
          if (table === "completed_ads") {
            return {
              upsert: (row: Record<string, unknown>) => {
                upsertedCompleted.push(row);
                return Promise.resolve({ error: null });
              },
            };
          }
          return makeQueryChain({ data: null, error: null });
        },
      };

      // Pass partial cached adRow (missing clicks_website, total_cost, user_id, fraud_intercepted_count)
      await archiveExhaustedAd(
        sb,
        { id: "ad_arch_1", ad_type: "business", country: "Nigeria", impressions: 100, impression_count: 99 },
        100,
      );
      expect(upsertedCompleted).toHaveLength(1);
      expect(upsertedCompleted[0].user_id).toBe("uid_123");
      expect(upsertedCompleted[0].total_cost).toBe(50000);
      expect(upsertedCompleted[0].clicks_website).toBe(17);
      expect(upsertedCompleted[0].clicks_poll).toBe(9);
      expect(upsertedCompleted[0].fraud_intercepted_count).toBe(3);
      expect(upsertedCompleted[0].impression_count).toBe(100);
    });

    it("claimProcessor rejects minimal ad:detail entries missing poll_options/mutual_targets and enforces poll gate from live DB", async () => {
      const redis = makeInMemoryRedisPipeline();
      // Minimal schema entry missing poll_options & mutual_targets
      redis.strings.set(
        "ad:detail:ad_poll_1",
        JSON.stringify({
          id: "ad_poll_1",
          user_email: "owner@paayh.com",
          cost_per_impression: 100,
          impressions: 500,
          impression_count: 10,
          is_paused: false,
          completed_at: null,
        }),
      );
      let dbAdLookups = 0;

      const mod = loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
        moduleExports: {
          "../_shared/botDetection.ts": {
            evaluateEarningVelocity: () => ({ isBotSuspect: false }),
          },
          "../_shared/cors.ts": makeCorsMod(),
          "../_shared/kinematics.ts": {
            evaluateKinematics: () => ({ isHuman: true, reasons: [], botScore: 0 }),
          },
          "../_shared/ledgerSeal.ts": {
            recordLedgerSealEdge: async () => ({ persisted: true }),
          },
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({}),
          },
          "../_shared/rateLimit.ts": { upstashPipeline: redis.exec },
          "../_shared/targetingRank.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, dailyUserCap: 1, minSpacingMs: 0 }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeEarnClaimLockAndPace: async () => ({ ok: true, lockOwner: "l1", lockedInRedis: true }),
            archiveExhaustedAd: async () => {},
            buildEdgeTelemetryReplayKey: async () => "tel:1",
            buildEdgeTelemetryReplayKeys: async () => ({ primary: "tel:1", coarse: "" }),
            checkEdgeEarnTokenReplay: async () => ({ ok: true, tokenHash: "h1" }),
            commitEdgeEarnTokens: async () => {},
            extractFeedTokenParams: () => ({ token: "tok1" }),
            releaseEdgeEarnClaimLockAndPace: async () => {},
            verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 25_000 }),
          },
          "./claimGuards.ts": {
            checkPollVoteSatisfiedEdge: async (_sb: unknown, _id: string, _em: string, row: Record<string, unknown>) =>
              !Array.isArray(row.poll_options) || row.poll_options.length < 2,
            clearEdgePerAdPohRetry: async () => {},
            enrichRpcEarningPaymentMetadata: async () => {},
            incrementEdgePerAdPohRetry: async () => 1,
            MAX_POH_RETRIES: 2,
            POH_CHALLENGE_TYPES: ["tap"],
            releaseEdgeAdBudgetSlot: async () => {},
            reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false, skipAdCounter: false }),
          },
          "./claimFallback.ts": {
            executeDirectDbEarnFallback: async () => ({ ok: false }),
          },
        },
      });

      const sb = {
        rpc: async () => ({ data: null, error: null }),
        from: (table: string) => {
          if (table === "addsactive") {
            return makeQueryChain(
              {
                data: {
                  id: "ad_poll_1",
                  user_email: "owner@paayh.com",
                  cost_per_impression: 100,
                  impressions: 500,
                  impression_count: 10,
                  poll_options: ["Yes", "No"],
                  mutual_targets: [],
                },
                error: null,
              },
              () => { dbAdLookups += 1; },
            );
          }
          if (table === "users") {
            return makeQueryChain({
              data: { id: "u1", email: "viewer@paayh.com", monetized: "yes", mutuals: [] },
              error: null,
            });
          }
          return makeQueryChain({ data: null, error: null });
        },
      };

      const res = await (mod.handleEarnClaim as (
        sb: unknown,
        adId: string,
        email: string,
        reqEmail: string,
        body: Record<string, unknown>,
      ) => Promise<Response>)(sb, "ad_poll_1", "viewer@paayh.com", "viewer@paayh.com", {});
      const data = await res.json();
      expect(res.status).toBe(400);
      expect(data.code).toBe("POLL_REQUIRED");
      expect(dbAdLookups).toBe(1);
    });
  });
});
