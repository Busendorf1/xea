import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  inFlightCampaignPoolPromises,
  l1AdDetailsCache,
  l1SharedCampaignsPool,
} from "../feed/feedCaches";

type PipelineCmd = Array<string | number>;

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function makeJsonReq(url: string, body: Record<string, unknown>): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makeBizAd(id: string, overrides: Record<string, any> = {}) {
  return {
    id,
    user_email: `${id}@biz.paayh.com`,
    ad_type: "business",
    country: "Nigeria",
    targeting_all: false,
    is_admin_post: false,
    is_paused: false,
    completed_at: null,
    cost_per_impression: 100,
    bid_price: 200,
    is_bidded: true,
    impressions: 1000,
    impression_count: 10,
    user_frequency_cap: 1,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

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

  const customRequire = (specifier: string) => {
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts");
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts");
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
    EARN_TOKEN_SECRET: "test-earn-secret-rec18",
    ADMIN_EMAIL: "admin@paayh.com",
    ...(mocks.env || {}),
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, { env: { get: (k: string) => envMap[k] } });
  return mod.exports;
}

function makeChain(result: { data?: unknown; error?: unknown }, onExecute?: () => void) {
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

const makeCorsMod = () => ({
  errorResponse: (error: string, status = 400, extra: Record<string, unknown> = {}) =>
    new Response(JSON.stringify({ success: false, error, ...extra }), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  jsonResponse: (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  AFFILIATE_EMAILS: new Set<string>(),
  isAdminEmail: (email: string) => String(email || "").toLowerCase() === "admin@paayh.com",
});

function makeEdgeRedis(opts: { evalError?: string } = {}) {
  const strings = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  const commands: PipelineCmd[] = [];

  const getHash = (k: string) => {
    let h = hashes.get(k);
    if (!h) {
      h = new Map();
      hashes.set(k, h);
    }
    return h;
  };

  const exec = async (cmds: PipelineCmd[]) => {
    commands.push(...cmds);
    return cmds.map((cmd) => {
      const op = String(cmd[0]).toUpperCase();
      if (op === "GET") return { result: strings.get(String(cmd[1])) ?? null };
      if (op === "MGET") {
        return { result: cmd.slice(1).map((k) => strings.get(String(k)) ?? null) };
      }
      if (op === "SET") {
        const key = String(cmd[1]);
        const val = String(cmd[2]);
        const isNx = cmd.slice(3).some((a) => String(a).toUpperCase() === "NX");
        if (isNx && strings.has(key)) return { result: null };
        strings.set(key, val);
        return { result: "OK" };
      }
      if (op === "DEL") {
        let count = 0;
        for (const k of cmd.slice(1)) {
          const ks = String(k);
          if (strings.delete(ks)) count++;
          if (zsets.delete(ks)) count++;
          if (hashes.delete(ks)) count++;
          if (sets.delete(ks)) count++;
        }
        return { result: count };
      }
      if (op === "EXISTS") {
        const ks = String(cmd[1]);
        return { result: strings.has(ks) || zsets.has(ks) || sets.has(ks) ? 1 : 0 };
      }
      if (op === "EXPIRE") return { result: 1 };
      if (op === "HGET") {
        const h = hashes.get(String(cmd[1]));
        return { result: h?.get(String(cmd[2])) ?? null };
      }
      if (op === "HMGET") {
        const h = hashes.get(String(cmd[1]));
        return { result: cmd.slice(2).map((f) => h?.get(String(f)) ?? null) };
      }
      if (op === "HSET") {
        getHash(String(cmd[1])).set(String(cmd[2]), String(cmd[3]));
        return { result: 1 };
      }
      if (op === "HSETNX") {
        const h = getHash(String(cmd[1]));
        const f = String(cmd[2]);
        if (h.has(f)) return { result: 0 };
        h.set(f, String(cmd[3]));
        return { result: 1 };
      }
      if (op === "HINCRBY") {
        const h = getHash(String(cmd[1]));
        const f = String(cmd[2]);
        const next = (Number(h.get(f)) || 0) + Number(cmd[3]);
        h.set(f, String(next));
        return { result: next };
      }
      if (op === "ZADD") {
        const key = String(cmd[1]);
        let m = zsets.get(key);
        if (!m) {
          m = new Map();
          zsets.set(key, m);
        }
        for (let i = 2; i < cmd.length; i += 2) {
          m.set(String(cmd[i + 1]), Number(cmd[i]));
        }
        return { result: 1 };
      }
      if (op === "ZREM") {
        const m = zsets.get(String(cmd[1]));
        let removed = 0;
        if (m) {
          for (const member of cmd.slice(2)) {
            if (m.delete(String(member))) removed++;
          }
        }
        return { result: removed };
      }
      if (op === "ZREMRANGEBYRANK") {
        return { result: 0 };
      }
      if (op === "ZREVRANGE") {
        const m = zsets.get(String(cmd[1]));
        if (!m) return { result: [] };
        const start = Number(cmd[2] ?? 0);
        const stop = Number(cmd[3] ?? -1);
        const sorted = Array.from(m.entries())
          .sort((a, b) => b[1] - a[1])
          .map(([id]) => id);
        return { result: stop < 0 ? sorted.slice(start) : sorted.slice(start, stop + 1) };
      }
      if (op === "EVAL") {
        if (opts.evalError) return { error: opts.evalError };
        const script = String(cmd[1]);
        if (script.includes("ZREMRANGEBYRANK")) {
          const zKey = String(cmd[3]);
          const maxKeep = Number(cmd[5]) || 400;
          const nextMap = new Map<string, number>();
          for (let i = 6; i < cmd.length; i += 2) {
            nextMap.set(String(cmd[i + 1]), Number(cmd[i]));
          }
          zsets.set(zKey, nextMap);
          if (nextMap.size > maxKeep) {
            const trimmed = Array.from(nextMap.entries())
              .sort((a, b) => b[1] - a[1])
              .slice(0, maxKeep);
            zsets.set(zKey, new Map(trimmed));
          }
          return { result: nextMap.size };
        }
        return { result: [1, 1, 28800] };
      }
      if (op === "SMEMBERS") return { result: Array.from(sets.get(String(cmd[1])) || []) };
      if (op === "SADD") {
        let s = sets.get(String(cmd[1]));
        if (!s) {
          s = new Set();
          sets.set(String(cmd[1]), s);
        }
        for (const member of cmd.slice(2)) s.add(String(member));
        return { result: 1 };
      }
      if (op === "SMISMEMBER") {
        const s = sets.get(String(cmd[1]));
        return { result: cmd.slice(2).map((member) => (s?.has(String(member)) ? 1 : 0)) };
      }
      return { result: null };
    });
  };

  return { strings, zsets, hashes, sets, commands, exec };
}

describe("Recommendation #18: Pool ZSET incremental hydration, atomic swap & user:freq_seeded LRU bypass", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    l1SharedCampaignsPool.clear();
    l1AdDetailsCache.clear();
    inFlightCampaignPoolPromises.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("Static invariants across Web & Edge", () => {
    it("removes all user:freq_seeded blind-trust checks and all DEL-before-ZADD pool refreshes", () => {
      for (const rel of [
        "app/api/seen/route.ts",
        "app/api/campaigns/click/route.ts",
        "app/api/campaigns/poll/vote/pollVoteHelpers.ts",
        "supabase/functions/campaigns-action/engagementSeenClick.ts",
        "supabase/functions/earn-payout/engagementActions.ts",
      ]) {
        const codeOnly = readRepoFile(rel).replace(/\/\/.*$/gm, "");
        expect(codeOnly, `${rel} should not reference user:freq_seeded in code`).not.toContain(
          "user:freq_seeded",
        );
      }

      const webPool = readRepoFile("lib/feed/poolLoader.ts");
      expect(webPool).toContain("ATOMIC_ZSET_SWAP_LUA");
      expect(webPool).not.toContain("zPipe.del(zsetKey)");

      const edgePool = readRepoFile("supabase/functions/campaigns-action/feedAds.ts");
      expect(edgePool).toContain("ATOMIC_ZSET_SWAP_LUA");
      expect(edgePool).not.toContain('["DEL", emptyKey, zsetKey]');
    });
  });

  describe("Web lib/feed/poolLoader.ts", () => {
    it("399 cached hits + 1 missing ad:detail fetches ONLY the 1 missing ID, backfills 1800s TTL, and avoids full pool reload", async () => {
      const ids = Array.from({ length: 400 }, (_, i) => `ad-b-${i + 1}`);
      const missingId = "ad-b-200";
      const kv = new Map<string, string>();
      for (const id of ids) {
        if (id !== missingId) {
          kv.set(`ad:detail:${id}`, JSON.stringify(makeBizAd(id)));
        }
      }

      const inCalls: string[][] = [];
      let fullPoolQueries = 0;
      const setCalls: Array<[string, string, string, number]> = [];
      const zremCalls: Array<[string, ...string[]]> = [];

      const mockRedis = {
        status: "ready",
        zrevrange: vi.fn(async (k: string) => (k === "pool:cat:zset:nigeria:business" ? ids : [])),
        mget: vi.fn(async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null)),
        smismember: vi.fn(async () => []),
        zrem: vi.fn(async (k: string, ...members: string[]) => {
          zremCalls.push([k, ...members]);
          return members.length;
        }),
        pipeline: vi.fn(() => {
          const p: Record<string, any> = {
            set: vi.fn((k: string, v: string, ex: string, ttl: number) => {
              setCalls.push([k, v, ex, ttl]);
              kv.set(k, v);
              return p;
            }),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      };

      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn((table?: string) => {
            if (table === "deactivated_users") {
              const dq: Record<string, any> = {
                select: () => dq,
                in: async () => ({ data: [], error: null }),
              };
              return dq;
            }
            let requestedIds: string[] | null = null;
            let isBizShard = false;
            const chain: Record<string, any> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: (expr: string) => {
                if (String(expr).includes("ad_type.eq.business")) isBizShard = true;
                return chain;
              },
              order: () => chain,
              limit: () => chain,
              in: (_col: string, vals: string[]) => {
                requestedIds = vals;
                inCalls.push(vals);
                return chain;
              },
              then: (onFulfilled: (v: unknown) => unknown) => {
                if (requestedIds) {
                  return Promise.resolve({
                    data: requestedIds.map((rid) => makeBizAd(rid)),
                    error: null,
                  }).then(onFulfilled);
                }
                if (isBizShard) fullPoolQueries += 1;
                return Promise.resolve({ data: [], error: null }).then(onFulfilled);
              },
            };
            return chain;
          }),
        },
      }));

      const { loadSharedActiveAdsForCountry } = await import("../feed/poolLoader");
      const ads = await loadSharedActiveAdsForCountry("Nigeria", ["business"]);

      expect(inCalls).toEqual([[missingId]]);
      expect(fullPoolQueries).toBe(0);
      expect(ads).toHaveLength(400);
      expect(ads.some((a: any) => a.id === missingId)).toBe(true);
      expect(setCalls).toContainEqual([
        `ad:detail:${missingId}`,
        expect.stringContaining(missingId),
        "EX",
        1800,
      ]);
      expect(zremCalls).toEqual([]);
    });

    it("ZREMs deleted, paused, completed, wrong-category, and corrupt entries while preserving all valid cached hits", async () => {
      const ids = ["ad-ok-1", "ad-ok-2", "ad-paused", "ad-wrong-cat", "ad-corrupt", "ad-deleted"];
      const kv = new Map<string, string>([
        ["ad:detail:ad-ok-1", JSON.stringify(makeBizAd("ad-ok-1"))],
        ["ad:detail:ad-ok-2", JSON.stringify(makeBizAd("ad-ok-2"))],
        ["ad:detail:ad-paused", JSON.stringify(makeBizAd("ad-paused", { is_paused: true }))],
        ["ad:detail:ad-wrong-cat", JSON.stringify(makeBizAd("ad-wrong-cat", { ad_type: "politics" }))],
        ["ad:detail:ad-corrupt", "{bad-json"],
      ]);

      const inCalls: string[][] = [];
      const zremCalls: Array<[string, ...string[]]> = [];
      let fullPoolQueries = 0;

      const mockRedis = {
        status: "ready",
        zrevrange: vi.fn(async (k: string) => (k === "pool:cat:zset:nigeria:business" ? ids : [])),
        mget: vi.fn(async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null)),
        smismember: vi.fn(async () => []),
        zrem: vi.fn(async (k: string, ...members: string[]) => {
          zremCalls.push([k, ...members]);
          return members.length;
        }),
        pipeline: vi.fn(() => {
          const p: Record<string, any> = {
            set: vi.fn(() => p),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      };

      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn((table?: string) => {
            if (table === "deactivated_users") {
              const dq: Record<string, any> = {
                select: () => dq,
                in: async () => ({ data: [], error: null }),
              };
              return dq;
            }
            let requestedIds: string[] | null = null;
            let isBizShard = false;
            const chain: Record<string, any> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: (expr: string) => {
                if (String(expr).includes("ad_type.eq.business")) isBizShard = true;
                return chain;
              },
              order: () => chain,
              limit: () => chain,
              in: (_col: string, vals: string[]) => {
                requestedIds = vals;
                inCalls.push(vals);
                return chain;
              },
              then: (onFulfilled: (v: unknown) => unknown) => {
                if (requestedIds) {
                  // ad-deleted is absent from DB
                  return Promise.resolve({ data: [], error: null }).then(onFulfilled);
                }
                if (isBizShard) fullPoolQueries += 1;
                return Promise.resolve({ data: [], error: null }).then(onFulfilled);
              },
            };
            return chain;
          }),
        },
      }));

      const { loadSharedActiveAdsForCountry } = await import("../feed/poolLoader");
      const ads = await loadSharedActiveAdsForCountry("Nigeria", ["business"]);

      expect(inCalls).toEqual([["ad-deleted"]]);
      expect(fullPoolQueries).toBe(0);
      expect(ads.map((a: any) => a.id).sort()).toEqual(["ad-ok-1", "ad-ok-2"]);
      expect(zremCalls).toHaveLength(1);
      expect(zremCalls[0][0]).toBe("pool:cat:zset:nigeria:business");
      expect(new Set(zremCalls[0].slice(1))).toEqual(
        new Set(["ad-paused", "ad-wrong-cat", "ad-corrupt", "ad-deleted"]),
      );
    });

    it("falls back to full pool query on 100% cache expiry or DB error during missing-ID fetch", async () => {
      const ids = ["ad-exp-1", "ad-exp-2"];
      const inCalls: string[][] = [];
      let fullPoolQueries = 0;

      const mockRedis = {
        status: "ready",
        zrevrange: vi.fn(async (k: string) => (k === "pool:cat:zset:nigeria:business" ? ids : [])),
        mget: vi.fn(async (...keys: string[]) => keys.map(() => null)),
        smismember: vi.fn(async () => []),
        pipeline: vi.fn(() => {
          const p: Record<string, any> = {
            set: vi.fn(() => p),
            eval: vi.fn(() => p),
            exec: vi.fn(async () => [[null, 1]]),
          };
          return p;
        }),
      };

      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn((table?: string) => {
            if (table === "deactivated_users") {
              const dq: Record<string, any> = {
                select: () => dq,
                in: async () => ({ data: [], error: null }),
              };
              return dq;
            }
            const chain: Record<string, any> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: () => chain,
              order: () => chain,
              limit: () => chain,
              in: (_col: string, vals: string[]) => {
                inCalls.push(vals);
                return chain;
              },
              then: (onFulfilled: (v: unknown) => unknown) => {
                fullPoolQueries += 1;
                return Promise.resolve({ data: [makeBizAd("ad-fresh")], error: null }).then(
                  onFulfilled,
                );
              },
            };
            return chain;
          }),
        },
      }));

      const { loadSharedActiveAdsForCountry } = await import("../feed/poolLoader");
      const ads = await loadSharedActiveAdsForCountry("Nigeria", ["business"]);
      expect(inCalls).toEqual([]);
      expect(fullPoolQueries).toBeGreaterThan(0);
      expect(ads.some((a: any) => a.id === "ad-fresh")).toBe(true);
    });

    it("uses single-key atomic Lua swap on DB refresh with zero DEL, and falls back to ZADD+ZREMRANGEBYRANK+EXPIRE when EVAL is unsupported", async () => {
      const pipeOps: Array<{ op: string; args: unknown[] }> = [];
      let shouldFailEval = true;

      const mockRedis = {
        status: "ready",
        zrevrange: vi.fn(async () => []),
        mget: vi.fn(async () => []),
        smismember: vi.fn(async () => []),
        pipeline: vi.fn(() => {
          const opsThisPipe: Array<{ op: string; args: unknown[] }> = [];
          const p: Record<string, any> = {
            del: vi.fn((...args: unknown[]) => {
              opsThisPipe.push({ op: "del", args });
              return p;
            }),
            set: vi.fn((...args: unknown[]) => {
              opsThisPipe.push({ op: "set", args });
              return p;
            }),
            eval: vi.fn((...args: unknown[]) => {
              opsThisPipe.push({ op: "eval", args });
              return p;
            }),
            zadd: vi.fn((...args: unknown[]) => {
              opsThisPipe.push({ op: "zadd", args });
              return p;
            }),
            zremrangebyrank: vi.fn((...args: unknown[]) => {
              opsThisPipe.push({ op: "zremrangebyrank", args });
              return p;
            }),
            expire: vi.fn((...args: unknown[]) => {
              opsThisPipe.push({ op: "expire", args });
              return p;
            }),
            exec: vi.fn(async () => {
              pipeOps.push(...opsThisPipe);
              if (shouldFailEval && opsThisPipe.some((o) => o.op === "eval")) {
                shouldFailEval = false;
                return [[new Error("NOPERM this user has no permissions to run the 'eval' command"), null]];
              }
              return opsThisPipe.map(() => [null, 1]);
            }),
          };
          return p;
        }),
      };

      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn(() => {
            const chain: Record<string, any> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: () => chain,
              order: () => chain,
              limit: () => chain,
              then: (onFulfilled: (v: unknown) => unknown) =>
                Promise.resolve({ data: [makeBizAd("ad-swap-1")], error: null }).then(onFulfilled),
            };
            return chain;
          }),
        },
      }));

      const { loadSharedActiveAdsForCountry } = await import("../feed/poolLoader");
      await loadSharedActiveAdsForCountry("Nigeria", ["business"]);
      await new Promise((r) => setTimeout(r, 15));

      expect(pipeOps.some((o) => o.op === "del")).toBe(false);
      expect(
        pipeOps.some(
          (o) =>
            o.op === "eval" &&
            o.args[1] === 1 &&
            o.args[2] === "pool:cat:zset:nigeria:business",
        ),
      ).toBe(true);
      expect(
        pipeOps.some((o) => o.op === "zadd" && o.args[0] === "pool:cat:zset:nigeria:business"),
      ).toBe(true);
      expect(
        pipeOps.some(
          (o) => o.op === "zremrangebyrank" && o.args[0] === "pool:cat:zset:nigeria:business",
        ),
      ).toBe(true);
      expect(
        pipeOps.some(
          (o) =>
            o.op === "expire" &&
            o.args[0] === "pool:cat:zset:nigeria:business" &&
            o.args[1] === 30,
        ),
      ).toBe(true);
    });

    it("falls back to full pool query on DB error during missing-ID fetch and when >80% of a >=20-item pool is missing", async () => {
      // 1. DB error during missing-ID fetch -> falls back to full DB pool reload
      const idsSmall = ["ad-err-1", "ad-err-2"];
      let fullPoolQueries = 0;
      const inCalls: string[][] = [];
      const mockRedis1 = {
        status: "ready",
        zrevrange: vi.fn(async (k: string) => (k === "pool:cat:zset:nigeria:business" ? idsSmall : [])),
        mget: vi.fn(async (...keys: string[]) =>
          keys.map((k) => (k === "ad:detail:ad-err-1" ? JSON.stringify(makeBizAd("ad-err-1")) : null)),
        ),
        smismember: vi.fn(async () => []),
        pipeline: vi.fn(() => {
          const p: Record<string, any> = {
            set: vi.fn(() => p),
            eval: vi.fn(() => p),
            exec: vi.fn(async () => [[null, 1]]),
          };
          return p;
        }),
      };

      vi.doMock("@/lib/redis", () => ({ default: mockRedis1, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn((table?: string) => {
            if (table === "deactivated_users") {
              const dq: Record<string, any> = {
                select: () => dq,
                in: async () => ({ data: [], error: null }),
              };
              return dq;
            }
            let isIn = false;
            const chain: Record<string, any> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: () => chain,
              order: () => chain,
              limit: () => chain,
              in: (_col: string, vals: string[]) => {
                isIn = true;
                inCalls.push(vals);
                return chain;
              },
              then: (onFulfilled: (v: unknown) => unknown) => {
                if (isIn) {
                  return Promise.resolve({ data: null, error: new Error("transient DB error") }).then(onFulfilled);
                }
                fullPoolQueries += 1;
                return Promise.resolve({ data: [makeBizAd("ad-err-recovered")], error: null }).then(onFulfilled);
              },
            };
            return chain;
          }),
        },
      }));

      const { loadSharedActiveAdsForCountry: load1 } = await import("../feed/poolLoader");
      const ads1 = await load1("Nigeria", ["business"]);
      // Primary, fallback, and minimal selects all failed before full DB pool fallback.
      expect(inCalls).toEqual([["ad-err-2"], ["ad-err-2"], ["ad-err-2"]]);
      expect(fullPoolQueries).toBeGreaterThan(0);
      expect(ads1.some((a: any) => a.id === "ad-err-recovered")).toBe(true);

      // 2. >80% missing on a >=20-item pool -> skips large .in() fetch and falls back to full pool query
      vi.resetModules();
      l1SharedCampaignsPool.clear();
      l1AdDetailsCache.clear();
      inFlightCampaignPoolPromises.clear();
      const ids25 = Array.from({ length: 25 }, (_, i) => `ad-m-${i + 1}`);
      const inCalls2: string[][] = [];
      let fullPoolQueries2 = 0;
      const mockRedis2 = {
        status: "ready",
        zrevrange: vi.fn(async (k: string) => (k === "pool:cat:zset:nigeria:business" ? ids25 : [])),
        mget: vi.fn(async (...keys: string[]) =>
          keys.map((k, idx) =>
            k.startsWith("ad:detail:") && idx < 2
              ? JSON.stringify(makeBizAd(k.replace("ad:detail:", "")))
              : null,
          ),
        ),
        smismember: vi.fn(async () => []),
        zrem: vi.fn(async () => 0),
        pipeline: vi.fn(() => {
          const p: Record<string, any> = {
            set: vi.fn(() => p),
            eval: vi.fn(() => p),
            exec: vi.fn(async () => [[null, 1]]),
          };
          return p;
        }),
      };

      vi.doMock("@/lib/redis", () => ({ default: mockRedis2, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn((table?: string) => {
            if (table === "deactivated_users") {
              const dq: Record<string, any> = {
                select: () => dq,
                in: async () => ({ data: [], error: null }),
              };
              return dq;
            }
            const chain: Record<string, any> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: () => chain,
              order: () => chain,
              limit: () => chain,
              in: (_col: string, vals: string[]) => {
                inCalls2.push(vals);
                return chain;
              },
              then: (onFulfilled: (v: unknown) => unknown) => {
                fullPoolQueries2 += 1;
                return Promise.resolve({ data: [makeBizAd("ad-m-fresh")], error: null }).then(onFulfilled);
              },
            };
            return chain;
          }),
        },
      }));

      const { loadSharedActiveAdsForCountry: load2 } = await import("../feed/poolLoader");
      const ads2 = await load2("Nigeria", ["business"]);
      expect(inCalls2).toEqual([]);
      expect(mockRedis2.zrem).not.toHaveBeenCalled();
      expect(fullPoolQueries2).toBeGreaterThan(0);
      expect(ads2.some((a: any) => a.id === "ad-m-fresh")).toBe(true);
    });

    it("ZREMs deactivated-owner ads and evicts them from L1 during partial missing-ID hydration", async () => {
      const ids = ["ad-keep", "ad-deact"];
      const zremCalls: Array<[string, ...string[]]> = [];

      const mockRedis = {
        status: "ready",
        zrevrange: vi.fn(async (k: string) => (k === "pool:cat:zset:nigeria:business" ? [...ids, "ad-deleted-l1"] : [])),
        mget: vi.fn(async (...keys: string[]) => {
          if (keys.some((k) => k.startsWith("deactivated:"))) {
            return keys.map((k) => (k === "deactivated:deact@biz.paayh.com" ? "1" : null));
          }
          return keys.map((k) =>
            k === "ad:detail:ad-keep" ? JSON.stringify(makeBizAd("ad-keep")) : null,
          );
        }),
        smismember: vi.fn(async () => [0]),
        zrem: vi.fn(async (k: string, ...members: string[]) => {
          zremCalls.push([k, ...members]);
          return members.length;
        }),
        pipeline: vi.fn(() => {
          const p: Record<string, any> = {
            set: vi.fn(() => p),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      };

      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn((table?: string) => {
            if (table === "deactivated_users") {
              const dq: Record<string, any> = {
                select: () => dq,
                in: async () => ({ data: [], error: null }),
              };
              return dq;
            }
            const chain: Record<string, any> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: () => chain,
              order: () => chain,
              limit: () => chain,
              in: () => chain,
              then: (onFulfilled: (v: unknown) => unknown) =>
                Promise.resolve({
                  data: [makeBizAd("ad-deact", { user_email: "deact@biz.paayh.com" })],
                  error: null,
                }).then(onFulfilled),
            };
            return chain;
          }),
        },
      }));

      const { l1AdDetailsCache: freshL1 } = await import("../feed/feedCaches");
      freshL1.set("ad-deact", { ad: makeBizAd("ad-deact") as any, expiresAt: Date.now() + 60_000 });
      freshL1.set("ad-deleted-l1", { ad: makeBizAd("ad-deleted-l1") as any, expiresAt: Date.now() + 60_000 });

      const { loadSharedActiveAdsForCountry } = await import("../feed/poolLoader");
      const ads = await loadSharedActiveAdsForCountry("Nigeria", ["business"]);
      expect(ads.map((a: any) => a.id)).toEqual(["ad-keep"]);
      expect(freshL1.has("ad-deact")).toBe(false);
      expect(freshL1.has("ad-deleted-l1")).toBe(false);
      expect(zremCalls).toHaveLength(1);
      expect(new Set(zremCalls[0].slice(1))).toEqual(new Set(["ad-deact", "ad-deleted-l1"]));
    });
  });

  describe("Edge supabase/functions/campaigns-action/feedAds.ts", () => {
    function makeFeedDeps(pipeline: (cmds: PipelineCmd[]) => Promise<unknown>) {
      const catMod = loadEdgeModule("supabase/functions/_shared/categoryPool.ts", {
        moduleExports: { "./rateLimit.ts": { upstashPipeline: pipeline } },
      });
      return {
        "../_shared/auth.ts": {
          evaluateAccountBlockRows: async () => ({ blocked: false }),
          getVerifiedUserEmail: async () => "viewer@paayh.com",
        },
        "../_shared/behavioralSegments.ts": {
          getUserBehavioralSnapshotEdge: async () => null,
          matchesBehavioralTargetingEdge: () => true,
          parseTargetingListEdge: () => [],
        },
        "../_shared/bookmarkCostGuard.ts": { isEdgeDbCircuitOpen: () => false },
        "../_shared/cors.ts": makeCorsMod(),
        "../_shared/rateLimit.ts": { upstashPipeline: pipeline },
        "../_shared/categoryPool.ts": catMod,
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({
            effectiveUserCap: 1,
            dailyUserCap: 1,
            baseUserCap: 1,
            minSpacingMs: 0,
            broadeningStage: 0,
            isScheduledFuture: false,
            isExpiredPlatformPost: false,
          }),
          evaluateAdTargeting: () => ({ matches: true, relevanceScore: 1 }),
          interleaveBiddedAndStandardAds: (ads: unknown[]) => ads,
          rankAndSpaceAds: (ads: unknown[]) => ads,
        },
        "./bookmarks.ts": {
          checkBookmarkedAdIdsEdge: async () => new Set<string>(),
        },
        "./feedProfiles.ts": {
          hydrateEdgePublisherProfiles: async () => ({}),
          isEdgePublisherAccountBlocked: () => false,
          sanitizeEdgePublicFeedItems: async (ads: unknown[]) => ads,
          signEarnTokenEdge: async () => "sig",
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

    it("399 cached + 1 missing fetches ONLY the 1 missing ID; invalid entries are ZREMed without discarding valid hits", async () => {
      const redis = makeEdgeRedis();
      const ids = Array.from({ length: 145 }, (_, i) => `edge-b-${i + 1}`);
      const missingId = "edge-b-50";
      const wrongCatId = "edge-b-75";
      const zMap = new Map<string, number>();
      ids.forEach((id, i) => {
        zMap.set(id, 1_000_000_000 - i);
        if (id === missingId) return;
        if (id === wrongCatId) {
          redis.strings.set(`ad:detail:${id}`, JSON.stringify(makeBizAd(id, { ad_type: "politics" })));
          return;
        }
        redis.strings.set(`ad:detail:${id}`, JSON.stringify(makeBizAd(id)));
      });
      redis.zsets.set("pool:cat:zset:nigeria:business", zMap);

      const inCalls: string[][] = [];
      let fullBusinessQueries = 0;
      const supabase = {
        from: (table: string) => {
          if (table === "users") {
            return makeChain({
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
          if (table === "deactivated_users") return makeChain({ data: null, error: null });
          if (table === "addsactive") {
            let reqIds: string[] | null = null;
            let isBiz = false;
            const chain: Record<string, any> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: (expr: string) => {
                if (String(expr).includes("ad_type.eq.business")) isBiz = true;
                return chain;
              },
              contains: () => chain,
              order: () => chain,
              limit: () => chain,
              in: (_col: string, vals: string[]) => {
                reqIds = vals;
                inCalls.push(vals);
                return chain;
              },
              then: (onFulfilled: (v: unknown) => unknown) => {
                if (reqIds) {
                  return Promise.resolve({
                    data: reqIds.map((rid) => makeBizAd(rid)),
                    error: null,
                  }).then(onFulfilled);
                }
                if (isBiz) fullBusinessQueries += 1;
                return Promise.resolve({ data: [], error: null }).then(onFulfilled);
              },
            };
            return chain;
          }
          return makeChain({ data: [], error: null });
        },
      };

      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps(redis.exec),
      });
      const res = await (mod.handleGetFeed as any)(
        supabase,
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" }),
        { limit: 50, offset: 0 },
      );
      expect(res.status).toBe(200);
      expect(inCalls).toEqual([[missingId]]);
      expect(fullBusinessQueries).toBe(0);
      expect(redis.strings.has(`ad:detail:${missingId}`)).toBe(true);
      expect(redis.zsets.get("pool:cat:zset:nigeria:business")?.has(wrongCatId)).toBe(false);
    });

    it("uses single-key DEL emptyKey + single-key atomic Lua swap (zero multi-key DEL and zero DEL zsetKey before ZADD) with safe fallback", async () => {
      const redis = makeEdgeRedis({ evalError: "NOPERM eval disallowed" });
      const supabase = {
        from: (table: string) => {
          if (table === "users") {
            return makeChain({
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
          if (table === "deactivated_users") return makeChain({ data: null, error: null });
          if (table === "addsactive") {
            let isBiz = false;
            const chain: Record<string, any> = {
              select: () => chain,
              is: () => chain,
              eq: () => chain,
              or: (expr: string) => {
                if (String(expr).includes("ad_type.eq.business")) isBiz = true;
                return chain;
              },
              contains: () => chain,
              order: () => chain,
              limit: () => chain,
              then: (onFulfilled: (v: unknown) => unknown) =>
                Promise.resolve({
                  data: isBiz ? [makeBizAd("edge-swap-1")] : [],
                  error: null,
                }).then(onFulfilled),
            };
            return chain;
          }
          return makeChain({ data: [], error: null });
        },
      };

      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        moduleExports: makeFeedDeps(redis.exec),
      });
      await (mod.handleGetFeed as any)(
        supabase,
        new Request("https://example.supabase.co/functions/v1/campaigns-action", { method: "POST" }),
        { limit: 10 },
      );
      await new Promise((r) => setTimeout(r, 15));

      const bizZsetKey = "pool:cat:zset:nigeria:business";
      expect(redis.commands.some((c) => c[0] === "DEL" && c.length > 2)).toBe(false);
      expect(redis.commands.some((c) => c[0] === "DEL" && c[1] === bizZsetKey)).toBe(false);
      expect(
        redis.commands.some((c) => c[0] === "EVAL" && c[2] === 1 && c[3] === bizZsetKey),
      ).toBe(true);
      expect(redis.commands.some((c) => c[0] === "ZADD" && c[1] === bizZsetKey)).toBe(true);
      expect(
        redis.commands.some((c) => c[0] === "ZREMRANGEBYRANK" && c[1] === bizZsetKey),
      ).toBe(true);
      expect(
        redis.commands.some((c) => c[0] === "EXPIRE" && c[1] === bizZsetKey && c[2] === 30),
      ).toBe(true);
    });
  });

  describe("Web /api/seen user:freq_seeded LRU eviction bypass", () => {
    function setupSeenMocks(opts: {
      cachedFreq: string | null;
      dbViewRow: { view_count: number } | null;
      dbError?: Error | null;
    }) {
      const hsetnxCalls: Array<[string, string, string]> = [];
      const hsetCalls: Array<[string, string, string]> = [];
      const expireCalls: Array<[string, number]> = [];
      const impQueries: Array<{ cols: string; eqs: Array<[string, unknown]>; limited?: number }> = [];
      const recordSeenSpy = vi.fn(async () => 6);
      const clickProgressSpy = vi.fn(async () => ({
        clicksCount: 5,
        isMonetized: false,
        atwTier: "ATW1",
        attentionWorthScore: 0.1,
        isExempt: false,
        milestoneNotified: false,
        monetizationUnlocked: false,
        atwUpgraded: false,
      }));
      const kv = new Map<string, string>([
        ["user:freq_seeded:evicted@paayh.com", "1"],
        ["ad:budget_rem:ad-cap-1", "10"],
        [
          "ad:detail:ad-cap-1",
          JSON.stringify(
            makeBizAd("ad-cap-1", {
              user_email: "owner@paayh.com",
              user_frequency_cap: 1,
            }),
          ),
        ],
      ]);

      const mockRedis = {
        status: "ready",
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
          if (args.includes("NX") && kv.has(k)) return null;
          kv.set(k, v);
          return "OK";
        }),
        hget: vi.fn(async () => opts.cachedFreq),
        hset: vi.fn(async (k: string, f: string, v: string) => {
          hsetCalls.push([k, f, v]);
          return 1;
        }),
        hsetnx: vi.fn(async (k: string, f: string, v: string) => {
          hsetnxCalls.push([k, f, v]);
          return 1;
        }),
        expire: vi.fn(async (k: string, ttl: number) => {
          expireCalls.push([k, ttl]);
          return 1;
        }),
        sadd: vi.fn(async () => 1),
        del: vi.fn(async (k: string) => {
          kv.delete(k);
          return 1;
        }),
        eval: vi.fn(async (_s: string, _n: number, key: string) => {
          if (String(key).startsWith("ad:8h_win:")) return [1, 1, 28800];
          const cur = Number(kv.get(key) || "0");
          if (cur > 0) {
            kv.set(key, String(cur - 1));
            return [1, cur - 1];
          }
          return [0, 0];
        }),
        pipeline: vi.fn(() => {
          const p: Record<string, any> = {
            hset: vi.fn((k: string, f: string, v: string) => {
              hsetCalls.push([k, f, v]);
              return p;
            }),
            hsetnx: vi.fn((k: string, f: string, v: string) => {
              hsetnxCalls.push([k, f, v]);
              return p;
            }),
            expire: vi.fn((k: string, ttl: number) => {
              expireCalls.push([k, ttl]);
              return p;
            }),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      };

      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "evicted@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/env", () => ({ env: { NODE_ENV: "test", AUTH0_SECRET: "seen-rec18-secret" } }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/impressionBuffer", () => ({ recordCoalescedAdSeen: recordSeenSpy }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: clickProgressSpy,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            const qRec: { cols: string; eqs: Array<[string, unknown]>; limited?: number } = {
              cols: "",
              eqs: [],
            };
            const chain: Record<string, any> = {
              select: (cols: string) => {
                qRec.cols = cols;
                return chain;
              },
              eq: (c: string, v: unknown) => {
                qRec.eqs.push([c, v]);
                return chain;
              },
              limit: (n: number) => {
                qRec.limited = n;
                return chain;
              },
              maybeSingle: async () => {
                if (table === "ad_impressions") impQueries.push(qRec);
                return { data: opts.dbViewRow, error: opts.dbError ?? null };
              },
            };
            return chain;
          }),
        },
      }));

      return { mockRedis, hsetnxCalls, hsetCalls, expireCalls, impQueries, recordSeenSpy, clickProgressSpy };
    }

    it("enforces frequency cap via exact (ad_id, user_email) lookup even when user:freq_seeded=1 and freq_lifetime is evicted", async () => {
      const ctx = setupSeenMocks({ cachedFreq: null, dbViewRow: { view_count: 1 } });
      const { signAdImpressionToken } = await import("../targetingEngine");
      const servedAt = Date.now() - 1000;
      const token = signAdImpressionToken("ad-cap-1", "evicted@paayh.com", servedAt);
      const { POST } = await import("../../app/api/seen/route");
      const res = await POST(makeJsonReq("http://localhost:3000/api/seen", { adId: "ad-cap-1", token, servedAt }));
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.frequencyCapped).toBe(true);
      expect(json.views).toBe(1);
      expect(ctx.recordSeenSpy).not.toHaveBeenCalled();
      expect(ctx.clickProgressSpy).not.toHaveBeenCalled();
      expect(ctx.impQueries).toHaveLength(1);
      expect(ctx.impQueries[0].eqs).toEqual([
        ["ad_id", "ad-cap-1"],
        ["user_email", "evicted@paayh.com"],
      ]);
      expect(ctx.impQueries[0].limited).toBeUndefined();
      expect(ctx.mockRedis.get).not.toHaveBeenCalledWith("user:freq_seeded:evicted@paayh.com");
      expect(ctx.hsetnxCalls).toContainEqual(["user:freq_lifetime:evicted@paayh.com", "ad-cap-1", "1"]);
    });

    it("backfills '0' via HSETNX on truly unseen (ad_id, user_email), handles corrupt cache strings, and never caches '0' on DB error", async () => {
      const buildSeenBody = async (adId: string) => {
        const { signAdImpressionToken } = await import("../targetingEngine");
        const servedAt = Date.now() - 1000;
        return { adId, token: signAdImpressionToken(adId, "evicted@paayh.com", servedAt), servedAt };
      };
      // 1. Truly unseen ad -> backfills "0"
      const ctx1 = setupSeenMocks({ cachedFreq: null, dbViewRow: null });
      const { POST: POST1 } = await import("../../app/api/seen/route");
      const r1 = await POST1(makeJsonReq("http://localhost:3000/api/seen", await buildSeenBody("ad-cap-1")));
      expect(r1.status).toBe(200);
      expect(ctx1.hsetnxCalls).toContainEqual(["user:freq_lifetime:evicted@paayh.com", "ad-cap-1", "0"]);
      expect(ctx1.expireCalls).toContainEqual(["user:freq_lifetime:evicted@paayh.com", 86400 * 60]);

      // 2. Corrupt cached string ("NaN") -> treated as miss, enforces DB cap & self-heals via HSET (not HSETNX)
      vi.resetModules();
      const ctx2 = setupSeenMocks({ cachedFreq: "NaN", dbViewRow: { view_count: 1 } });
      const { POST: POST2 } = await import("../../app/api/seen/route");
      const r2 = await POST2(makeJsonReq("http://localhost:3000/api/seen", await buildSeenBody("ad-cap-1")));
      const j2 = await r2.json();
      expect(j2.frequencyCapped).toBe(true);
      expect(ctx2.impQueries).toHaveLength(1);
      expect(ctx2.hsetCalls).toContainEqual(["user:freq_lifetime:evicted@paayh.com", "ad-cap-1", "1"]);
      expect(ctx2.hsetnxCalls).toEqual([]);

      // 2b. Corrupt cached string ("-1") with uncapped DB row (view_count=0) -> MUST self-heal via HSET, never HSETNX
      vi.resetModules();
      const ctx2b = setupSeenMocks({ cachedFreq: "-1", dbViewRow: { view_count: 0 } });
      const { POST: POST2b } = await import("../../app/api/seen/route");
      const r2b = await POST2b(makeJsonReq("http://localhost:3000/api/seen", await buildSeenBody("ad-cap-1")));
      expect(r2b.status).toBe(200);
      expect(ctx2b.impQueries).toHaveLength(1);
      expect(ctx2b.hsetCalls).toContainEqual(["user:freq_lifetime:evicted@paayh.com", "ad-cap-1", "0"]);
      expect(ctx2b.hsetnxCalls).toEqual([]);

      // 3. DB error -> must NOT backfill "0"
      vi.resetModules();
      const ctx3 = setupSeenMocks({
        cachedFreq: null,
        dbViewRow: null,
        dbError: new Error("timeout"),
      });
      const { POST: POST3 } = await import("../../app/api/seen/route");
      await POST3(makeJsonReq("http://localhost:3000/api/seen", await buildSeenBody("ad-cap-1")));
      expect(ctx3.hsetnxCalls).toEqual([]);
      expect(ctx3.hsetCalls).toEqual([]);

      // 4. Valid cached "0" -> zero DB queries
      vi.resetModules();
      const ctx4 = setupSeenMocks({ cachedFreq: "0", dbViewRow: { view_count: 1 } });
      const { POST: POST4 } = await import("../../app/api/seen/route");
      await POST4(makeJsonReq("http://localhost:3000/api/seen", await buildSeenBody("ad-cap-1")));
      expect(ctx4.impQueries).toEqual([]);
    });
  });

  describe("Web /api/campaigns/click & pollVoteHelpers user:freq_seeded bypass", () => {
    it("POST /api/campaigns/click verifies exact (ad_id, user_email) on evicted freq_lifetime even with user:freq_seeded=1", async () => {
      const hsetnxCalls: Array<[string, string, string]> = [];
      const kv = new Map<string, string>([
        ["user:freq_seeded:clicker@paayh.com", "1"],
        [
          "ad:detail:ad-click-cap",
          JSON.stringify(
            makeBizAd("ad-click-cap", {
              user_email: "owner@paayh.com",
              user_frequency_cap: 1,
            }),
          ),
        ],
      ]);
      const mockRedis = {
        status: "ready",
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
          if (args.includes("NX") && kv.has(k)) return null;
          kv.set(k, v);
          return "OK";
        }),
        exists: vi.fn(async () => 0),
        hget: vi.fn(async () => null),
        hincrby: vi.fn(async () => 1),
        del: vi.fn(async () => 1),
        pipeline: vi.fn(() => {
          const p: Record<string, any> = {
            hsetnx: vi.fn((k: string, f: string, v: string) => {
              hsetnxCalls.push([k, f, v]);
              return p;
            }),
            expire: vi.fn(() => p),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      };

      const recordSeenSpy = vi.fn(async () => 11);
      const clickProgressSpy = vi.fn(async () => ({ clicksCount: 1, isMonetized: false }));

      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "clicker@paayh.com") }));
      vi.doMock("@/lib/env", () => ({ env: { NODE_ENV: "test", AUTH0_SECRET: "click-rec18-secret" } }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => ({ allowed: true, limit: 2, count: 1, resetInSeconds: 28800 })),
        resolveDailyRetargetMultiplier: vi.fn(() => 1),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: vi.fn(async () => {}),
        recordCoalescedAdSeen: recordSeenSpy,
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: clickProgressSpy,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: { view_count: 1 }, error: null })),
          })),
        },
      }));

      const { signAdImpressionToken } = await import("../targetingEngine");
      const servedAt = Date.now() - 1000;
      const token = signAdImpressionToken("ad-click-cap", "clicker@paayh.com", servedAt);
      const { POST } = await import("../../app/api/campaigns/click/route");

      const res = await POST(
        makeJsonReq("http://localhost:3000/api/campaigns/click", {
          adId: "ad-click-cap",
          clickType: "whatsapp",
          token,
          servedAt,
          telemetry: [
            { x: 120, y: 340, t: 0, mode: "tap" },
            { x: 122, y: 341, t: 85, mode: "tap" },
            { x: 121, y: 342, t: 165, mode: "tap" },
          ],
        }),
      );
      expect(res.status).toBe(200);
      expect(recordSeenSpy).not.toHaveBeenCalled();
      expect(clickProgressSpy).not.toHaveBeenCalled();
      expect(mockRedis.get).not.toHaveBeenCalledWith("user:freq_seeded:clicker@paayh.com");
      expect(hsetnxCalls).toContainEqual(["user:freq_lifetime:clicker@paayh.com", "ad-click-cap", "1"]);
    });

    it("pollVoteHelpers verifies exact (ad_id, user_email) on evicted freq_lifetime even with user:freq_seeded=1", async () => {
      const hsetnxCalls: Array<[string, string, string]> = [];
      const mockRedis = {
        status: "ready",
        get: vi.fn(async (k: string) =>
          k === "user:freq_seeded:voter@paayh.com" ? "1" : null,
        ),
        set: vi.fn(async () => "OK"),
        exists: vi.fn(async () => 0),
        hget: vi.fn(async () => null),
        del: vi.fn(async () => 1),
        pipeline: vi.fn(() => {
          const p: Record<string, any> = {
            hsetnx: vi.fn((k: string, f: string, v: string) => {
              hsetnxCalls.push([k, f, v]);
              return p;
            }),
            expire: vi.fn(() => p),
            exec: vi.fn(async () => []),
          };
          return p;
        }),
      };
      const recordSeenSpy = vi.fn(async () => 11);
      const clickProgressSpy = vi.fn(async () => ({ clicksCount: 1, isMonetized: false }));

      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        registerL1FeedEvictionHandler: vi.fn(),
        evictAdFromL1FeedCaches: vi.fn(),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdSeen: recordSeenSpy,
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: clickProgressSpy,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: { view_count: 1 }, error: null })),
          })),
        },
      }));

      const { processNewPollVoteSideEffects } = await import(
        "../../app/api/campaigns/poll/vote/pollVoteHelpers"
      );
      const outcome = await processNewPollVoteSideEffects({
        request: makeJsonReq("http://localhost:3000/api/campaigns/poll/vote", {}),
        body: {},
        adId: "ad-poll-cap",
        emailLower: "voter@paayh.com",
        adOwnerEmail: "owner@paayh.com",
        targetAd: makeBizAd("ad-poll-cap", { user_frequency_cap: 1 }),
        token: "signed-tok",
        validSignedToken: true,
        isRecentlyCompleted: false,
        now: Date.now(),
      });

      expect(outcome.clicksCount).toBeUndefined();
      expect(recordSeenSpy).not.toHaveBeenCalled();
      expect(clickProgressSpy).not.toHaveBeenCalled();
      expect(mockRedis.get).not.toHaveBeenCalledWith("user:freq_seeded:voter@paayh.com");
      expect(hsetnxCalls).toContainEqual(["user:freq_lifetime:voter@paayh.com", "ad-poll-cap", "1"]);
    });
  });

  describe("Edge seen handlers HSETNX backfill on evicted freq_lifetime", () => {
    it("campaigns-action handleRecordSeen backfills '0' via HSETNX on miss and enforces cap on evicted key", async () => {
      const redis = makeEdgeRedis();
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        moduleExports: {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": makeCorsMod(),
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
            upstashPipeline: redis.exec,
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, limit: 2, count: 1, resetInSeconds: 28800 }),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: async () => 1,
            evictExhaustedAdCachesEdge: async () => {},
            finalizeSeenUserProgress: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
            handleRecordHighlightImpression: async () => new Response("ok"),
            releaseCampaignBudgetSlotEdge: async () => {},
            reserveCampaignBudgetSlotEdge: async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: false }),
            tryBurnSeenFeedProgressWithStatus: async () => "ok",
            verifySignedFeedTokenEdge: async () => ({ ok: true, token: "tok", nowMs: Date.now(), tokenScope: "feed" }),
          },
        },
      });

      const makeSb = (viewCount: number | null) => ({
        from: (table: string) => {
          if (table === "users") {
            return makeChain({ data: { id: "u1", ad_account_status: "active", is_blocked: false }, error: null });
          }
          if (table === "addsactive") {
            return makeChain({ data: makeBizAd("ad-e1", { user_email: "owner@paayh.com" }), error: null });
          }
          if (table === "ad_impressions") {
            return makeChain({ data: viewCount === null ? null : { view_count: viewCount }, error: null });
          }
          return makeChain({ data: null, error: null });
        },
        rpc: async () => ({ data: { success: true, impression_count: 11 }, error: null }),
      });

      // 1. Corrupt value ("NaN") + DB view_count=1 -> enforces cap AND self-heals with HSET (not HSETNX)
      redis.hashes.set("user:freq_lifetime:viewer@paayh.com", new Map([["ad-e1", "NaN"]]));
      const r1 = await (mod.handleRecordSeen as any)(makeSb(1), "viewer@paayh.com", { adId: "ad-e1" });
      const j1 = await r1.json();
      expect(j1.frequencyCapped).toBe(true);
      expect(
        redis.commands.some(
          (c) =>
            c[0] === "HSET" &&
            c[1] === "user:freq_lifetime:viewer@paayh.com" &&
            c[2] === "ad-e1" &&
            c[3] === "1",
        ),
      ).toBe(true);

      // 2. Truly unseen (null) -> backfills "0" via HSETNX
      redis.hashes.delete("user:freq_lifetime:viewer@paayh.com");
      redis.strings.clear();
      const r2 = await (mod.handleRecordSeen as any)(makeSb(null), "viewer@paayh.com", { adId: "ad-e1" });
      expect(r2.status).toBe(200);
      expect(
        redis.commands.some(
          (c) =>
            c[0] === "HSETNX" &&
            c[1] === "user:freq_lifetime:viewer@paayh.com" &&
            c[2] === "ad-e1" &&
            c[3] === "0",
        ),
      ).toBe(true);
    });

    it("campaigns-action handleRecordClick enforces cap on evicted freq_lifetime, backfills '0' via HSETNX, and self-heals corrupt 'NaN' via HSET", async () => {
      const redis = makeEdgeRedis();
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        moduleExports: {
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": makeCorsMod(),
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
            upstashPipeline: redis.exec,
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, limit: 2, count: 1, resetInSeconds: 28800 }),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: async () => 1,
            evictExhaustedAdCachesEdge: async () => {},
            finalizeSeenUserProgress: async () => new Response(JSON.stringify({ success: true, credited: true }), { status: 200 }),
            handleRecordHighlightImpression: async () => new Response("ok"),
            releaseCampaignBudgetSlotEdge: async () => {},
            reserveCampaignBudgetSlotEdge: async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: false }),
            tryBurnSeenFeedProgressWithStatus: async () => "ok",
            verifySignedFeedTokenEdge: async () => ({ ok: true, token: "tok", nowMs: Date.now(), tokenScope: "feed" }),
          },
        },
      });

      const makeSb = (viewCount: number | null) => ({
        from: (table: string) => {
          if (table === "users") {
            return makeChain({ data: { id: "u1", ad_account_status: "active", is_blocked: false }, error: null });
          }
          if (table === "addsactive") {
            return makeChain({ data: makeBizAd("ad-ec1", { user_email: "owner@paayh.com" }), error: null });
          }
          if (table === "ad_impressions") {
            return makeChain({ data: viewCount === null ? null : { view_count: viewCount }, error: null });
          }
          return makeChain({ data: null, error: null });
        },
        rpc: async () => ({ data: { success: true, impression_count: 11 }, error: null }),
      });

      // 1. Evicted (null) + DB view_count=1 -> does NOT credit seen progress, backfills "1" via HSETNX
      const r1 = await (mod.handleRecordClick as any)(makeSb(1), "viewer@paayh.com", {
        adId: "ad-ec1",
        clickType: "whatsapp",
        telemetry: [
          { x: 100, y: 200, t: 0, mode: "tap" },
          { x: 102, y: 201, t: 85, mode: "tap" },
          { x: 101, y: 202, t: 165, mode: "tap" },
        ],
      });
      const j1 = await r1.json();
      expect(r1.status).toBe(200);
      expect(j1.credited).toBeUndefined();
      expect(
        redis.commands.some(
          (c) =>
            c[0] === "HSETNX" &&
            c[1] === "user:freq_lifetime:viewer@paayh.com" &&
            c[2] === "ad-ec1" &&
            c[3] === "1",
        ),
      ).toBe(true);

      // 2. Corrupt ("NaN") + DB view_count=0 -> self-heals with HSET (not HSETNX)
      redis.commands.length = 0;
      redis.hashes.set("user:freq_lifetime:viewer@paayh.com", new Map([["ad-ec1", "NaN"]]));
      const r2 = await (mod.handleRecordClick as any)(makeSb(0), "viewer@paayh.com", {
        adId: "ad-ec1",
        clickType: "whatsapp",
        telemetry: [
          { x: 240, y: 410, t: 0, mode: "tap" },
          { x: 243, y: 412, t: 92, mode: "tap" },
          { x: 245, y: 413, t: 190, mode: "tap" },
        ],
      });
      const j2 = await r2.json();
      expect(r2.status).toBe(200);
      expect(j2.credited).toBe(true);
      expect(
        redis.commands.some(
          (c) =>
            c[0] === "HSET" &&
            c[1] === "user:freq_lifetime:viewer@paayh.com" &&
            c[2] === "ad-ec1" &&
            c[3] === "0",
        ),
      ).toBe(true);
      expect(
        redis.commands.some(
          (c) =>
            c[0] === "HSETNX" &&
            c[1] === "user:freq_lifetime:viewer@paayh.com" &&
            c[2] === "ad-ec1",
        ),
      ).toBe(false);
    });

    it("earn-payout handleSeenAction backfills '0' via HSETNX on miss and treats empty string as miss", async () => {
      const redis = makeEdgeRedis();
      const mod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", isUnlimited: false, holdingCap: 1000 }) },
          "../_shared/cors.ts": makeCorsMod(),
          "../_shared/milestoneNotifications.ts": {
            checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
          },
          "../_shared/rateLimit.ts": {
            upstashPipeline: redis.exec,
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "./tokenAndArchive.ts": {
            acquireEdgeMutualLockAndPace: async () => ({ ok: true }),
            archiveExhaustedAd: async () => {},
            extractFeedTokenParams: () => ({ token: "tok", servedAtRaw: String(Date.now() - 1000) }),
            getEarnSigningCandidateSecrets: () => ["secret"],
            getEarnSigningSecret: () => "secret",
            hashEdgeToken: async () => "hash1",
            releaseEdgeMutualLock: async () => {},
            signHmacToken: async () => "sig",
            tryBurnEdgeFeedProgressWithStatus: async () => "ok",
            verifyFeedTokenMandatory: async () => null,
            verifyHmacToken: async () => true,
          },
          "./claimGuards.ts": {
            releaseEdgeAdBudgetSlot: async () => {},
            reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: false }),
          },
        },
      });

      const makeSb = (viewCount: number | null) => ({
        from: (table: string) => {
          if (table === "users") {
            return makeChain({
              data: { id: "u1", ad_account_status: "active", is_blocked: false, monetization_clicks: 1 },
              error: null,
            });
          }
          if (table === "addsactive") {
            return makeChain({ data: makeBizAd("ad-ep1", { user_email: "owner@paayh.com" }), error: null });
          }
          if (table === "ad_impressions") {
            return makeChain({ data: viewCount === null ? null : { view_count: viewCount }, error: null });
          }
          return makeChain({ data: null, error: null });
        },
        rpc: async () => ({ data: { success: true, impression_count: 11, new_click_count: 2 }, error: null }),
      });

      redis.hashes.set("user:freq_lifetime:viewer@paayh.com", new Map([["ad-ep1", ""]]));
      const r1 = await (mod.handleSeenAction as any)(
        makeSb(1),
        "ad-ep1",
        "viewer@paayh.com",
        "viewer@paayh.com",
        { adId: "ad-ep1" },
      );
      const j1 = await r1.json();
      expect(j1.frequencyCapped).toBe(true);
      expect(
        redis.commands.some(
          (c) =>
            c[0] === "HSET" &&
            c[1] === "user:freq_lifetime:viewer@paayh.com" &&
            c[2] === "ad-ep1" &&
            c[3] === "1",
        ),
      ).toBe(true);

      redis.hashes.delete("user:freq_lifetime:viewer@paayh.com");
      redis.strings.clear();
      const r2 = await (mod.handleSeenAction as any)(
        makeSb(null),
        "ad-ep1",
        "viewer@paayh.com",
        "viewer@paayh.com",
        { adId: "ad-ep1" },
      );
      expect(r2.status).toBe(200);
      expect(
        redis.commands.some(
          (c) =>
            c[0] === "HSETNX" &&
            c[1] === "user:freq_lifetime:viewer@paayh.com" &&
            c[2] === "ad-ep1" &&
            c[3] === "0",
        ),
      ).toBe(true);
    });
  });
});
