import fs from "fs";
import path from "path";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { areSameRedisSlot } from "@/lib/redis/clusterKeys";
import {
  GEO_OTHER_BUCKET,
  GEO_UNKNOWN_COUNTRY,
  MAX_GEO_REGION_KEYS,
  aggregateGeoAcrossAds,
  buildGeoDistributionSummary,
  capGeoMapWithOther,
  extractViewerGeoFromHeaders,
  formatGeoRegionLabel,
  getGeoShardTags,
  mergeGeoCountMaps,
  mergeMonotonicGeoMaps,
  normalizeGeoCountryCode,
  normalizeGeoRegionCode,
  queueGeoCommandsOnPipe,
  resolveGeoBucketKeys,
  sanitizeGeoCountryMap,
  sanitizeGeoRegionMap,
} from "@/lib/ads/geoDistribution";
import { buildCompletedAdSnapshot } from "@/lib/ads/completedAdSnapshot";
import { mergeActiveAdEditCounters, ACTIVE_AD_PRESERVED_SELECT_COLS } from "@/lib/ads/activeEditMerge";
import { mergeMonotonicAdMetrics } from "@/lib/campaignsClient";

function loadEdgeSharedModule(
  relPath: string,
  extraDeps: Record<string, any> = {}
): Record<string, any> {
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
  const mod = { exports: {} as Record<string, any> };
  const req = (spec: string) => {
    if (spec in extraDeps) return extraDeps[spec];
    if (spec === "../_shared/replayGuardDb.ts") {
      return {
        dbCheckReplayGuardKeys: async () => ({ ok: false }),
        dbAcquireReplayGuard: async () => ({ ok: false, unavailable: true }),
        dbReleaseReplayGuard: async () => true,
        dbSetReplayGuardKey: async () => false,
        dbAcquireNamedLock: async () => ({ ok: false, unavailable: true }),
        dbReleaseNamedLock: async () => false,
      };
    }
    throw new Error(`Unexpected import in ${relPath}: ${spec}`);
  };
  new Function("require", "module", "exports", transpiled)(req, mod, mod.exports);
  return mod.exports;
}

const edgeBufferShards = loadEdgeSharedModule("supabase/functions/_shared/bufferShards.ts");
const {
  buildGeoPipelineCommandsEdge,
  extractViewerGeoFromHeadersEdge,
  getGeoReadTagsForAdEdge,
  normalizeGeoCountryCodeEdge,
  normalizeGeoRegionCodeEdge,
  recordAdGeoFallbackEdge,
  resetAdGeoFallbackStateForTestEdge,
  resolveGeoBucketKeysEdge,
  sanitizeGeoRegionMapEdge,
} = loadEdgeSharedModule("supabase/functions/_shared/geoDistribution.ts", {
  "./bufferShards.ts": edgeBufferShards,
  "./rateLimit.ts": { upstashPipeline: async () => [] },
});

const mocks = vi.hoisted(() => ({
  redisReady: true,
  redisStatus: "ready",
  redisStore: new Map<string, any>(),
  redisEvalCalls: [] as Array<{ args: any[] }>,
  redisDelCalls: [] as string[][],
  redisSremCalls: [] as Array<{ key: string; members: string[] }>,
  redisPipeCmds: [] as Array<Array<any>>,
  redisPipeOverride: null as null | ((cmds: Array<Array<any>>) => Array<[Error | null, any]>),
  redisHincrbyOverride: null as null | ((k: string, f: string, inc: number) => Promise<number>),
  redisEvalOverride: null as null | ((...args: any[]) => any),
  redisSrandmemberOverride: null as null | ((key: string, count: number) => Promise<string[]>),
  redisSmembersOverride: null as null | ((key: string) => Promise<string[]>),
  redisScardOverride: null as null | ((key: string) => Promise<number>),
  rpcCalls: [] as Array<{ fn: string; params: Record<string, any> }>,
  rpcImpl: null as null | ((fn: string, params: Record<string, any>) => Promise<any>),
  afterCalls: [] as Array<() => Promise<unknown> | unknown>,
  afterThrow: false,
}));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: (fn: () => Promise<unknown> | unknown) => {
      if (mocks.afterThrow) throw new Error("outside request scope");
      mocks.afterCalls.push(fn);
      return undefined;
    },
  };
});

vi.mock("@/lib/redis", () => {
  const makePipe = () => {
    const cmds: Array<Array<any>> = [];
    const pipe: any = {
      hincrby: (k: string, f: string, inc: number) => {
        cmds.push(["hincrby", k, f, inc]);
        return pipe;
      },
      hset: (k: string, f: string, v: string) => {
        cmds.push(["hset", k, f, v]);
        return pipe;
      },
      sadd: (k: string, m: string) => {
        cmds.push(["sadd", k, m]);
        return pipe;
      },
      srem: (k: string, ...ms: string[]) => {
        cmds.push(["srem", k, ...ms]);
        return pipe;
      },
      del: (...ks: string[]) => {
        cmds.push(["del", ...ks]);
        return pipe;
      },
      expire: (k: string, ttl: number) => {
        cmds.push(["expire", k, ttl]);
        return pipe;
      },
      hgetall: (k: string) => {
        cmds.push(["hgetall", k]);
        return pipe;
      },
      scard: (k: string) => {
        cmds.push(["scard", k]);
        return pipe;
      },
      eval: (...args: any[]) => {
        cmds.push(["eval", ...args]);
        return pipe;
      },
      exec: async () => {
        mocks.redisPipeCmds.push(...cmds);
        if (mocks.redisPipeOverride) {
          return mocks.redisPipeOverride(cmds);
        }
        return cmds.map((c) => {
          const op = c[0];
          if (op === "del") {
            mocks.redisDelCalls.push(c.slice(1));
            return [null, c.length - 1];
          }
          if (op === "srem") {
            mocks.redisSremCalls.push({ key: c[1], members: c.slice(2) });
            return [null, c.length - 2];
          }
          if (op === "hgetall") {
            return [null, mocks.redisStore.get(c[1]) ?? null];
          }
          if (op === "scard") {
            return [null, 1];
          }
          if (op === "eval" && mocks.redisEvalOverride) {
            return [null, mocks.redisEvalOverride(...c.slice(1))];
          }
          return [null, 1];
        });
      },
    };
    return pipe;
  };

  return {
    isRedisReady: () => mocks.redisReady,
    isRedisDegradedOrCooldown: () => !mocks.redisReady,
    default: {
      get status() {
        return mocks.redisStatus;
      },
      pipeline: () => makePipe(),
      hincrby: vi.fn(async (k: string, f: string, inc: number) => {
        if (mocks.redisHincrbyOverride) return mocks.redisHincrbyOverride(k, f, inc);
        const cur = mocks.redisStore.get(k) || {};
        cur[f] = (Number(cur[f] || 0) || 0) + inc;
        mocks.redisStore.set(k, cur);
        return cur[f];
      }),
      sadd: vi.fn(async () => 1),
      srem: vi.fn(async (k: string, ...ms: string[]) => {
        mocks.redisSremCalls.push({ key: k, members: ms });
        return ms.length;
      }),
      del: vi.fn(async (...ks: string[]) => {
        mocks.redisDelCalls.push(ks);
        return ks.length;
      }),
      hgetall: vi.fn(async (k: string) => mocks.redisStore.get(k) ?? null),
      srandmember: vi.fn(async (k: string, count: number) => {
        if (mocks.redisSrandmemberOverride) return mocks.redisSrandmemberOverride(k, count);
        return [];
      }),
      smembers: vi.fn(async (k: string) => {
        if (mocks.redisSmembersOverride) return mocks.redisSmembersOverride(k);
        return [];
      }),
      scard: vi.fn(async (k: string) => {
        if (mocks.redisScardOverride) return mocks.redisScardOverride(k);
        return 1;
      }),
      eval: vi.fn(async (...args: any[]) => {
        mocks.redisEvalCalls.push({ args });
        if (mocks.redisEvalOverride) return mocks.redisEvalOverride(...args);
        return 0;
      }),
    },
  };
});

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: {
    rpc: vi.fn(async (fn: string, params: Record<string, any>) => {
      mocks.rpcCalls.push({ fn, params });
      if (mocks.rpcImpl) return mocks.rpcImpl(fn, params);
      return { data: { success: true, flushed_ads: 1 }, error: null };
    }),
  },
}));

import {
  flushAdGeoBuffersToDB,
  getPendingAdGeoDeltas,
  overlayPendingGeoMetrics,
  recordAdGeoDelta,
  recordAdGeoPatch,
  resetAdGeoOrphanSweepStateForTest,
  scheduleAdGeoDelta,
} from "@/lib/ads/adGeoBuffer";
import { recordCoalescedAdClick, recordCoalescedAdSeen } from "@/lib/impressions/coalescer";

const AD_1 = "11111111-1111-4111-8111-111111111111";
const AD_2 = "22222222-2222-4222-8222-222222222222";

describe("Ad Geo Distribution (500M+ Scale, Zero Double-Count & Parity)", () => {
  beforeEach(() => {
    mocks.redisReady = true;
    mocks.redisStatus = "ready";
    mocks.redisStore.clear();
    mocks.redisEvalCalls.length = 0;
    mocks.redisDelCalls.length = 0;
    mocks.redisSremCalls.length = 0;
    mocks.redisPipeCmds.length = 0;
    mocks.redisPipeOverride = null;
    mocks.redisHincrbyOverride = null;
    mocks.redisEvalOverride = null;
    mocks.redisSrandmemberOverride = null;
    mocks.redisSmembersOverride = null;
    mocks.redisScardOverride = null;
    mocks.rpcCalls.length = 0;
    mocks.rpcImpl = null;
    mocks.afterCalls.length = 0;
    mocks.afterThrow = false;
    resetAdGeoOrphanSweepStateForTest();
    resetAdGeoFallbackStateForTestEdge();
    delete process.env.REDIS_BUFFER_SHARDS;
  });

  it("validates ISO countries & regions strictly and collapses spoofed headers to XX", () => {
    expect(normalizeGeoCountryCode("ng")).toBe("NG");
    expect(normalizeGeoCountryCode("US\u0000|bad")).toBe(GEO_UNKNOWN_COUNTRY);
    expect(normalizeGeoCountryCode("ZZZ")).toBe(GEO_UNKNOWN_COUNTRY);
    expect(normalizeGeoCountryCode("T1")).toBe(GEO_UNKNOWN_COUNTRY);
    expect(normalizeGeoRegionCode("NG", "la")).toBe("NG-LA");
    expect(normalizeGeoRegionCode("NG", "NG-FC")).toBe("NG-FC");
    expect(normalizeGeoRegionCode("NG", "US-CA")).toBeNull();
    expect(normalizeGeoRegionCode("NG", "FOOBAR-LA")).toBeNull();
    expect(normalizeGeoRegionCode("NG", "US-CA-1")).toBeNull();
    expect(normalizeGeoRegionCodeEdge("NG", "FOOBAR-LA")).toBeNull();
    expect(normalizeGeoRegionCode("NG", "LAGOS_FREE_TEXT")).toBeNull();
    expect(normalizeGeoRegionCode("XX", "LA")).toBeNull();

    const h = new Headers({
      "x-vercel-ip-country": "NG",
      "x-vercel-ip-country-region": "LA",
    });
    expect(extractViewerGeoFromHeaders(h)).toEqual({ country: "NG", region: "NG-LA" });
    expect(extractViewerGeoFromHeadersEdge(h)).toEqual({ country: "NG", region: "NG-LA" });

    const cf = new Headers({
      "cf-ipcountry": "gb",
      "cf-region-code": "eng",
    });
    expect(extractViewerGeoFromHeaders(cf)).toEqual({ country: "GB", region: "GB-ENG" });
    expect(extractViewerGeoFromHeadersEdge(cf)).toEqual({ country: "GB", region: "GB-ENG" });

    const spoof = new Headers({
      "x-vercel-ip-country": "BOTNET_12345",
      "x-vercel-ip-country-region": "HACK",
    });
    expect(extractViewerGeoFromHeaders(spoof)).toEqual({ country: "XX", region: null });
    expect(extractViewerGeoFromHeadersEdge(spoof)).toEqual({ country: "XX", region: null });
    expect(formatGeoRegionLabel("NG-LA")).toBe("Lagos, Nigeria");
    expect(formatGeoRegionLabel("US-CA")).toBe("CA, United States");
  });

  it("keeps all shard keys single-slot (CROSSSLOT-safe) and identical between Web & Edge", () => {
    for (const shards of [1, 8, 16]) {
      const web = resolveGeoBucketKeys(AD_1, shards);
      const edge = resolveGeoBucketKeysEdge(AD_1, shards);
      expect(web.shardTag).toBe(edge.shardTag);
      expect(web.dirtyKey).toBe(edge.dirtyKey);
      expect(web.viewsKey).toBe(edge.viewsKey);
      expect(web.clicksKey).toBe(edge.clicksKey);
      expect(web.regionViewsKey).toBe(edge.regionViewsKey);
      expect(web.regionClicksKey).toBe(edge.regionClicksKey);
      expect(
        areSameRedisSlot(
          web.dirtyKey,
          web.processingIndexKey,
          web.viewsKey,
          web.clicksKey,
          web.regionViewsKey,
          web.regionClicksKey,
          web.procKey("123_abc", "v"),
          web.procKey("123_abc", "c"),
          web.procKey("123_abc", "rv"),
          web.procKey("123_abc", "rc")
        )
      ).toBe(true);
    }

    process.env.REDIS_BUFFER_SHARDS = "4";
    expect(getGeoShardTags()).toEqual(["ad_geo", "ad_geo:s0", "ad_geo:s1", "ad_geo:s2", "ad_geo:s3"]);
    expect(getGeoReadTagsForAdEdge(AD_1)).toContain("ad_geo");
    expect(getGeoReadTagsForAdEdge(AD_1).length).toBe(2);
  });

  it("appends SADD dirty strictly AFTER HINCRBY on both Web and Edge pipelines", () => {
    const cmds: Array<Array<any>> = [];
    const pipe = {
      hincrby: (k: string, f: string, inc: number) => cmds.push(["HINCRBY", k, f, inc]),
      sadd: (k: string, m: string) => cmds.push(["SADD", k, m]),
    };
    const ok = queueGeoCommandsOnPipe(pipe, AD_1, { country: "NG", region: "NG-LA" }, "view", 1);
    expect(ok).toBe(true);
    expect(cmds.length).toBe(3);
    expect(cmds[0][0]).toBe("HINCRBY");
    expect(cmds[1][0]).toBe("HINCRBY");
    expect(cmds[2][0]).toBe("SADD");

    const edgeCmds = buildGeoPipelineCommandsEdge(AD_1, { country: "NG", region: "NG-LA" }, "view", 1);
    expect(edgeCmds).toEqual(cmds);

    // Partial mock pipe without sadd must safely return false instead of throwing
    expect(queueGeoCommandsOnPipe({ hincrby: () => {} }, AD_1, { country: "NG", region: null }, "view")).toBe(false);
  });

  it("caps region maps losslessly into __OTHER__ and keeps country maps exact", () => {
    const hugeRegions: Record<string, number> = {};
    for (let i = 0; i < 130; i++) {
      const code = i < 100 ? `NG-${String(i).padStart(2, "0")}` : `US-${String(i - 100).padStart(2, "0")}`;
      hugeRegions[code] = i + 1;
    }
    const totalBefore = Object.values(hugeRegions).reduce((s, n) => s + n, 0);
    const capped = capGeoMapWithOther(hugeRegions, MAX_GEO_REGION_KEYS);
    const totalAfter = Object.values(capped).reduce((s, n) => s + n, 0);
    expect(Object.keys(capped).length).toBe(MAX_GEO_REGION_KEYS);
    expect(capped[GEO_OTHER_BUCKET]).toBeGreaterThan(0);
    expect(totalAfter).toBe(totalBefore);

    expect(sanitizeGeoCountryMap({ ng: 4, INVALID: 2, us: -1, gb: 0 })).toEqual({ NG: 4, XX: 2 });
    expect(sanitizeGeoRegionMap({ "NG-LA": 5, bad_key: 3 })).toEqual({
      "NG-LA": 5,
      [GEO_OTHER_BUCKET]: 3,
    });
  });

  it("computes accurate view/click shares, CTR, click-only locations, and deduplicates mirrored ads", () => {
    const summary = buildGeoDistributionSummary(
      { NG: 80, US: 20 },
      { NG: 10, GB: 5 },
      { "NG-LA": 50, "NG-FC": 30 },
      { "NG-LA": 8 },
      "views"
    );
    expect(summary.totalLocatedViews).toBe(100);
    expect(summary.totalLocatedClicks).toBe(15);
    expect(summary.uniqueCountries).toBe(3);
    expect(summary.topCountry?.code).toBe("NG");
    expect(summary.topClickCountry?.code).toBe("NG");
    expect(summary.topRegion?.code).toBe("NG-LA");
    const gb = summary.countries.find((c) => c.code === "GB")!;
    expect(gb.views).toBe(0);
    expect(gb.clicks).toBe(5);
    expect(gb.clickSharePct).toBe(33.3);
    expect(gb.ctr).toBeNull();

    const byClicks = buildGeoDistributionSummary({ NG: 80, US: 20 }, { NG: 2, US: 10 }, {}, {}, "clicks");
    expect(byClicks.countries[0].code).toBe("US");

    const agg = aggregateGeoAcrossAds([
      { id: AD_1, geo_views: { NG: 10 }, geo_clicks: { NG: 2 } },
      { id: AD_1, geo_views: { NG: 10 }, geo_clicks: { NG: 2 } }, // mirrored row must NOT double count
      { id: AD_2, geo_views: { NG: 5, US: 7 }, geo_clicks: { US: 1 } },
    ]);
    expect(agg.views).toEqual({ NG: 15, US: 7 });
    expect(agg.clicks).toEqual({ NG: 2, US: 1 });
  });

  it("preserves monotonic geo maps on client cache merge without regressing on replica lag", () => {
    expect(mergeMonotonicGeoMaps({ NG: 10, US: 4 }, { NG: 8, GH: 2 })).toEqual({
      NG: 10,
      US: 4,
      GH: 2,
    });
    const prev = [{ id: AD_1, impression_count: 10, geo_views: { NG: 10 }, geo_clicks: { NG: 2 } }];
    const staleNext = [{ id: AD_1, impression_count: 8, geo_views: { NG: 8 }, geo_clicks: { NG: 1 } }];
    const merged = mergeMonotonicAdMetrics(prev, staleNext);
    expect(merged[0].geo_views).toEqual({ NG: 10 });
    expect(merged[0].geo_clicks).toEqual({ NG: 2 });

    // Equal geo maps keep referential equality
    const sameNext = [{ id: AD_1, impression_count: 10, geo_views: { NG: 10 }, geo_clicks: { NG: 2 } }];
    const mergedSame = mergeMonotonicAdMetrics(prev, sameNext);
    expect(mergedSame[0]).toBe(sameNext[0]);
  });

  it("overlays pending Redis geo deltas accurately across 250+ ads via chunked pipelines", async () => {
    const keys1 = resolveGeoBucketKeys(AD_1);
    mocks.redisStore.set(keys1.viewsKey, ["NG", "3", "US", "1", "GH", "0"]);
    mocks.redisStore.set(keys1.clicksKey, ["NG", "2"]);

    const ids: string[] = [AD_1];
    for (let i = 0; i < 249; i++) {
      ids.push(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    }
    const pending = await getPendingAdGeoDeltas(ids);
    expect(pending[AD_1]).toEqual({
      views: { NG: 3, US: 1 },
      clicks: { NG: 2 },
      regionViews: {},
      regionClicks: {},
    });
    // 250 ads * 4 hashes = 1000 hgetall ops (+ 1 scard gate cmd), chunked into 400-op pipelines
    expect(mocks.redisPipeCmds.filter((c) => c[0] === "hgetall").length).toBe(1000);

    // SCARD == 0 skips ALL HGETALLs for legacy unsharded ad_geo / empty shards (rolling-deploy safe)
    process.env.REDIS_BUFFER_SHARDS = "4";
    mocks.redisPipeCmds.length = 0;
    mocks.redisPipeOverride = (cmds) =>
      cmds.map((c) => {
        if (c[0] === "scard") {
          return [null, String(c[1]).includes("{ad_geo}:dirty") ? 0 : 1];
        }
        if (c[0] === "hgetall") return [null, null];
        return [null, 1];
      });
    await getPendingAdGeoDeltas([AD_1, AD_2]);
    const hgetalls = mocks.redisPipeCmds.filter((c) => c[0] === "hgetall");
    expect(hgetalls.length).toBe(8); // 2 ads * 4 routed hashes only (0 legacy HGETALLs!)
    expect(hgetalls.some((c) => String(c[1]).startsWith("buf:{ad_geo}:"))).toBe(false);

    // SCARD error fails safe and reads legacy tag so in-flight rolling-deploy deltas are never dropped
    mocks.redisPipeCmds.length = 0;
    mocks.redisPipeOverride = (cmds) =>
      cmds.map((c) => {
        if (c[0] === "scard") return [new Error("ERR timeout"), null];
        if (c[0] === "hgetall") return [null, null];
        return [null, 1];
      });
    await getPendingAdGeoDeltas([AD_1]);
    expect(mocks.redisPipeCmds.filter((c) => c[0] === "hgetall").length).toBe(8); // legacy + routed read safely

    const overlaid = overlayPendingGeoMetrics(
      [{ id: AD_1, geo_views: { NG: 10 }, geo_clicks: { NG: 1 } }],
      pending
    );
    expect(overlaid[0].geo_views).toEqual({ NG: 13, US: 1 });
    expect(overlaid[0].geo_clicks).toEqual({ NG: 3 });
  });

  it("flushes geo batches safely: deletes on commit, restores on BUSY/42883, skips restore on timeout", async () => {
    const keys = resolveGeoBucketKeys(AD_1);
    const makeClaimResult = () => [
      ["NG", "7", "US", "2"],
      ["NG", "1"],
      ["NG-LA", "5"],
      [],
    ];

    // 1. Success commit -> batch-level idem_id (1 row per batch across multiple ads) + DEL proc/batch keys
    mocks.redisEvalOverride = (script: string) =>
      script.includes("RENAME") ? makeClaimResult() : 1;
    let callCount = 0;
    mocks.redisSrandmemberOverride = async (key: string) =>
      key.endsWith(":dirty") && callCount++ === 0 ? [AD_1, AD_2] : [];
    const okRes = await flushAdGeoBuffersToDB();
    expect(okRes.flushedAds).toBe(2);
    expect(okRes.flushedViews).toBe(18);
    expect(okRes.flushedClicks).toBe(2);
    expect(mocks.rpcCalls[0].fn).toBe("flush_ad_geo_batch");
    const batchIdUsed = String(mocks.rpcCalls[0].params.p_rows[0].idem_id);
    expect(batchIdUsed).toMatch(/^\d+_[a-z0-9]+$/i);
    expect(mocks.rpcCalls[0].params.p_rows[1].idem_id).toBe(batchIdUsed);
    expect(batchIdUsed).not.toContain(AD_1);
    expect(mocks.redisDelCalls.flat().some((k) => k.includes(`:batch_ads:${batchIdUsed}`))).toBe(true);
    expect(mocks.redisSremCalls.some((c) => c.key.endsWith(":processing_batches") && c.members.includes(batchIdUsed))).toBe(true);
    // Claim Lua passes 11 keys + batch TTL (14d)
    const claimPipeCmd = mocks.redisPipeCmds.find((c) => c[0] === "eval" && String(c[1]).includes("RENAME"));
    expect(claimPipeCmd?.[2]).toBe(11);
    expect(claimPipeCmd?.[claimPipeCmd.length - 1]).toBe(String(14 * 86400));

    // 2. Definite BUSY error -> restores all non-empty claimed hashes
    mocks.redisEvalCalls.length = 0;
    mocks.redisPipeCmds.length = 0;
    callCount = 0;
    mocks.rpcImpl = async () => ({ data: { success: false, code: "BUSY", error: "locked" }, error: null });
    const busyRes = await flushAdGeoBuffersToDB();
    expect(busyRes.flushedAds).toBe(0);
    expect(mocks.redisEvalCalls.some((c) => c.args[c.args.length - 1] === "0")).toBe(true);

    // 3. Missing RPC (42883) -> restores with 14d TTL and flags migrationPending
    mocks.redisEvalCalls.length = 0;
    callCount = 0;
    mocks.rpcImpl = async () => ({ data: null, error: { code: "42883", message: "function does not exist" } });
    const missingRes = await flushAdGeoBuffersToDB();
    expect(missingRes.migrationPending).toBe(true);
    expect(mocks.redisEvalCalls.some((c) => c.args[c.args.length - 1] === String(14 * 86400))).toBe(true);

    // 4. Ambiguous timeout -> does NOT restore (prevents double count)
    mocks.redisEvalCalls.length = 0;
    mocks.redisDelCalls.length = 0;
    callCount = 0;
    mocks.rpcImpl = async () => {
      throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
    };
    const timeoutRes = await flushAdGeoBuffersToDB();
    expect(timeoutRes.flushedAds).toBe(0);
    expect(mocks.redisEvalCalls.length).toBe(0);
    expect(mocks.redisDelCalls.length).toBe(0);

    // 5a. Batch-level orphan recovery submits ENTIRE batch under batchId (EXACTLY-ONCE)
    const oldBatchId = `${Date.now() - 10 * 60_000}_deadbeef0001`;
    const freshBatchId = `${Date.now() - 10_000}_cafebabe0002`;
    const oldProcV1 = keys.procKey(oldBatchId, "v");
    const oldProcC1 = keys.procKey(oldBatchId, "c");
    const keys2 = resolveGeoBucketKeys(AD_2);
    const oldProcV2 = keys2.procKey(oldBatchId, "v");
    mocks.redisStore.set(oldProcV1, ["NG", "4"]);
    mocks.redisStore.set(oldProcC1, ["NG", "1"]);
    mocks.redisStore.set(oldProcV2, ["US", "2"]);
    mocks.rpcCalls.length = 0;
    mocks.redisDelCalls.length = 0;
    mocks.redisEvalCalls.length = 0;
    mocks.redisSremCalls.length = 0;
    mocks.rpcImpl = async () => ({ data: { success: true, flushed_ads: 0, duplicate_rows: 2 }, error: null });
    mocks.redisSrandmemberOverride = async (key: string) =>
      key.endsWith(":processing_batches") ? [oldBatchId, freshBatchId] : [];
    mocks.redisSmembersOverride = async (key: string) =>
      key.endsWith(`:batch_ads:${oldBatchId}`) ? [AD_1, AD_2] : [];
    resetAdGeoOrphanSweepStateForTest();
    const orphanBatchRes = await flushAdGeoBuffersToDB();
    expect(orphanBatchRes.recoveredOrphans).toBe(2);
    expect(mocks.rpcCalls.length).toBe(1);
    expect(mocks.rpcCalls[0].params.p_rows).toEqual([
      { ad_id: AD_1, idem_id: oldBatchId, views: { NG: 4 }, clicks: { NG: 1 }, region_views: {}, region_clicks: {} },
      { ad_id: AD_2, idem_id: oldBatchId, views: { US: 2 }, clicks: {}, region_views: {}, region_clicks: {} },
    ]);
    expect(mocks.redisEvalCalls.length).toBe(0);
    expect(mocks.redisDelCalls.flat()).toContain(oldProcV1);
    expect(mocks.redisDelCalls.flat()).toContain(oldProcV2);
    expect(mocks.redisSremCalls.some((c) => c.key.endsWith(":processing_batches") && c.members.includes(oldBatchId))).toBe(true);

    // 5b. Batch orphan recovery ABORTS if ANY sibling HGETALL errors (never submits partial batch)
    mocks.rpcCalls.length = 0;
    mocks.redisPipeOverride = (cmds) =>
      cmds.map((c) =>
        c[0] === "hgetall" && c[1] === oldProcV2
          ? [new Error("CLUSTERDOWN"), null]
          : c[0] === "hgetall"
          ? [null, mocks.redisStore.get(c[1]) ?? null]
          : [null, 1]
      );
    resetAdGeoOrphanSweepStateForTest();
    const partialRes = await flushAdGeoBuffersToDB();
    expect(partialRes.recoveredOrphans).toBe(0);
    expect(mocks.rpcCalls.length).toBe(0);

    // 5c. Batch orphan recovery DROPS (never replays) batches older than 21d (strictly < 30d DB retention)
    mocks.redisPipeOverride = null;
    mocks.rpcCalls.length = 0;
    mocks.redisDelCalls.length = 0;
    const ancientBatchId = `${Date.now() - 25 * 24 * 60 * 60 * 1000}_00000000aaaa`;
    mocks.redisSrandmemberOverride = async (key: string) =>
      key.endsWith(":processing_batches") ? [ancientBatchId] : [];
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    resetAdGeoOrphanSweepStateForTest();
    const ancientRes = await flushAdGeoBuffersToDB();
    expect(ancientRes.recoveredOrphans).toBe(0);
    expect(mocks.rpcCalls.length).toBe(0);
    expect(mocks.redisDelCalls.flat().some((k) => k.includes(`:batch_ads:${ancientBatchId}`))).toBe(true);
    errSpy.mockRestore();

    // 5d. Legacy rolling-deploy processing_index orphan recovery still works with `${batchId}:${adId}`
    const legacyBatchId = `${Date.now() - 10 * 60_000}_deadbeef9999`;
    const legacyProcV = keys.procKey(legacyBatchId, "v");
    const legacyProcC = keys.procKey(legacyBatchId, "c");
    const freshProcV = keys.procKey(freshBatchId, "v");
    mocks.redisStore.set(legacyProcV, ["NG", "4"]);
    mocks.redisStore.set(legacyProcC, ["NG", "1"]);
    mocks.rpcCalls.length = 0;
    mocks.redisDelCalls.length = 0;
    mocks.redisEvalCalls.length = 0;
    mocks.rpcImpl = async () => ({ data: { success: true, flushed_ads: 0, duplicate_rows: 1 }, error: null });
    mocks.redisSrandmemberOverride = async (key: string) =>
      key.endsWith(":processing_index") ? [legacyProcV, freshProcV] : [];
    resetAdGeoOrphanSweepStateForTest();
    const orphanRes = await flushAdGeoBuffersToDB();
    expect(orphanRes.recoveredOrphans).toBe(1);
    expect(mocks.rpcCalls.length).toBe(1);
    expect(mocks.rpcCalls[0].fn).toBe("flush_ad_geo_batch");
    expect(mocks.rpcCalls[0].params.p_rows).toEqual([
      {
        ad_id: AD_1,
        idem_id: `${legacyBatchId}:${AD_1}`,
        views: { NG: 4 },
        clicks: { NG: 1 },
        region_views: {},
        region_clicks: {},
      },
    ]);
    expect(mocks.redisEvalCalls.length).toBe(0);
    expect(mocks.redisDelCalls.flat()).toContain(legacyProcV);
    expect(mocks.redisDelCalls.flat()).toContain(legacyProcC);

    // 6. Definite Postgres rollback code (57014 / 40P01) restores cleanly instead of leaving orphaned
    mocks.redisEvalCalls.length = 0;
    mocks.redisSrandmemberOverride = async (key: string) =>
      key.endsWith(":dirty") ? [AD_1] : [];
    mocks.redisEvalOverride = (script: string) =>
      script.includes("RENAME") ? makeClaimResult() : 1;
    let calledPgRollback = false;
    mocks.redisSrandmemberOverride = async (key: string) => {
      if (key.endsWith(":dirty") && !calledPgRollback) {
        calledPgRollback = true;
        return [AD_1];
      }
      return [];
    };
    mocks.rpcImpl = async () => ({
      data: null,
      error: { code: "57014", message: "canceling statement due to statement timeout" },
    });
    resetAdGeoOrphanSweepStateForTest();
    const pgRollbackRes = await flushAdGeoBuffersToDB();
    expect(pgRollbackRes.flushedAds).toBe(0);
    expect(mocks.redisEvalCalls.some((c) => c.args[c.args.length - 1] === "0")).toBe(true);
  });

  it("records geo delta in-pipeline inside recordCoalescedAdSeen and falls back safely when Redis offline", async () => {
    await recordCoalescedAdSeen(AD_1, "viewer@example.com", {
      userCap: 1,
      isPlatformPost: false,
      viewerGeo: { country: "NG", region: "NG-FC" },
    });
    const hincrOps = mocks.redisPipeCmds.filter((c) => c[0] === "hincrby");
    const saddOps = mocks.redisPipeCmds.filter((c) => c[0] === "sadd");
    expect(hincrOps.some((c) => String(c[1]).includes(":v:") && c[2] === "NG")).toBe(true);
    expect(hincrOps.some((c) => String(c[1]).includes(":rv:") && c[2] === "NG-FC")).toBe(true);
    expect(saddOps.some((c) => String(c[1]).includes(":dirty") && c[2] === AD_1)).toBe(true);

    // Redis offline fallback uses single-row flush_ad_geo_batch RPC
    mocks.redisReady = false;
    mocks.redisStatus = "close";
    const ok = await recordAdGeoDelta(AD_2, { country: "GH", region: null }, "click");
    expect(ok).toBe(true);
    expect(mocks.rpcCalls[0].fn).toBe("flush_ad_geo_batch");
    expect(mocks.rpcCalls[0].params.p_rows).toEqual([
      { ad_id: AD_2, views: {}, clicks: { GH: 1 }, region_views: {}, region_clicks: {} },
    ]);

    // Missing RPC (42883) triggers backoff so Redis outages never stampede Postgres
    mocks.rpcCalls.length = 0;
    mocks.rpcImpl = async () => ({ data: null, error: { code: "42883", message: "function does not exist" } });
    const firstMissing = await recordAdGeoDelta(AD_2, { country: "GH", region: null }, "view");
    const secondBackedOff = await recordAdGeoDelta(AD_2, { country: "GH", region: null }, "view");
    expect(firstMissing).toBe(false);
    expect(secondBackedOff).toBe(false);
    expect(mocks.rpcCalls.length).toBe(1);

    // recordCoalescedAdClick retries geo ONLY when click succeeds and geo tail errors
    mocks.redisReady = true;
    mocks.redisStatus = "ready";
    mocks.redisPipeCmds.length = 0;
    let firstClickPipe = true;
    mocks.redisPipeOverride = (cmds) => {
      if (firstClickPipe) {
        firstClickPipe = false;
        // Click command (index 0) succeeded, geo command (index 1) errored
        return cmds.map((_, i) => (i === 1 ? [new Error("WRONGTYPE"), null] : [null, 1]));
      }
      return cmds.map(() => [null, 1]);
    };
    mocks.afterCalls.length = 0;
    await recordCoalescedAdClick(AD_1, "website", "owner@example.com", { country: "US", region: "US-CA" });
    expect(mocks.afterCalls.length).toBe(1);
    for (const fn of mocks.afterCalls.splice(0)) {
      await fn();
    }
    const clickBufCalls = mocks.redisPipeCmds.filter((c) => String(c[1]).includes("clicks_website"));
    const geoClickCalls = mocks.redisPipeCmds.filter((c) => String(c[1]).includes(":c:"));
    expect(clickBufCalls.length).toBe(1); // never double-incremented!
    expect(geoClickCalls.length).toBe(2); // retried geo cleanly via after()!

    // recordCoalescedAdClick falls back to bufferAdClick when click command (index 0) errors
    mocks.redisPipeCmds.length = 0;
    mocks.redisPipeOverride = (cmds) => cmds.map((_, i) => (i === 0 ? [new Error("READONLY"), null] : [null, 1]));
    const redisMod = await import("@/lib/redis");
    const hincrSpy = vi.mocked(redisMod.default.hincrby);
    hincrSpy.mockClear();
    await recordCoalescedAdClick(AD_1, "website", "owner@example.com", { country: "US", region: null });
    expect(hincrSpy).toHaveBeenCalledTimes(1);
    expect(String(hincrSpy.mock.calls[0][0])).toContain("clicks_website");
  });

  it("preserves all geo, pin, reminder, and shard invariants across SQL migration and snapshots", () => {
    const snap = buildCompletedAdSnapshot({
      id: AD_1,
      geo_views: { NG: 5 },
      geo_clicks: { NG: 1 },
      geo_region_views: { "NG-LA": 4 },
      geo_region_clicks: { "NG-LA": 1 },
    });
    expect(snap.geo_views).toEqual({ NG: 5 });
    expect(snap.geo_clicks).toEqual({ NG: 1 });
    expect(snap.geo_region_views).toEqual({ "NG-LA": 4 });
    expect(snap.geo_region_clicks).toEqual({ "NG-LA": 1 });

    const legacySnap = buildCompletedAdSnapshot({ id: AD_2 });
    expect("geo_views" in legacySnap).toBe(false);

    const migSql = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261229040000_ad_geo_distribution.sql"),
      "utf8"
    );
    expect(migSql).toContain("ADD COLUMN IF NOT EXISTS geo_views JSONB NOT NULL DEFAULT '{}'::JSONB");
    expect(migSql).toContain("CREATE OR REPLACE FUNCTION public.merge_geo_jsonb_add");
    expect(migSql).toContain("CREATE OR REPLACE FUNCTION public.merge_geo_jsonb_max");
    expect(migSql).toContain("CREATE OR REPLACE FUNCTION public.flush_ad_geo_batch");
    expect(migSql).toContain("pin_count");
    expect(migSql).toContain("reminder_sent_count");
    expect(migSql).toContain("ad_pin_shards");
    expect(migSql).toContain("ad_pitch_shards");
    expect(migSql).toContain("CREATE TABLE IF NOT EXISTS public.ad_geo_flush_batches");
    expect(migSql).toContain("ALTER TABLE public.ad_geo_flush_batches ENABLE ROW LEVEL SECURITY;");
    expect(migSql).toContain("distinct_idems AS");
    expect(migSql).toContain("interval '30 days'");
    expect(migSql).toContain("FOR UPDATE SKIP LOCKED");
    expect(migSql).toContain("char_length(e.value) <= 18");
    expect(migSql).toContain("LEAST(SUM(v), 9223372036854775807::NUMERIC)::BIGINT");
    expect(migSql).toContain("'sha256:' || encode(sha256(convert_to(trim(r.idem_id), 'UTF8')), 'hex')");
    expect(migSql).not.toContain("OR char_length(rr.idem_id) > 200");
    expect(migSql).toContain("LIMIT LEAST(1000, GREATEST(20, v_inserted_idem_count * 2))");
    expect(migSql).not.toContain("v_agg_rows := v_agg_rows || jsonb_build_array");
    expect(migSql).toContain("WHEN lock_not_available OR deadlock_detected THEN");
    expect(migSql).toContain("REVOKE ALL ON FUNCTION public.flush_ad_geo_batch(JSONB) FROM PUBLIC, anon, authenticated;");
    expect(migSql).toContain("GRANT EXECUTE ON FUNCTION public.flush_ad_geo_batch(JSONB) TO service_role;");

    // Active ad edit merge preserves geo distributions and select list includes all 4 columns
    expect(ACTIVE_AD_PRESERVED_SELECT_COLS).toContain("geo_views");
    expect(ACTIVE_AD_PRESERVED_SELECT_COLS).toContain("geo_clicks");
    expect(ACTIVE_AD_PRESERVED_SELECT_COLS).toContain("geo_region_views");
    expect(ACTIVE_AD_PRESERVED_SELECT_COLS).toContain("geo_region_clicks");
    const edited = mergeActiveAdEditCounters(
      { id: AD_1, geo_views: {}, geo_clicks: {}, geo_region_views: {}, geo_region_clicks: {} },
      {
        id: AD_1,
        geo_views: { NG: 10 },
        geo_clicks: { NG: 3 },
        geo_region_views: { "NG-LA": 8 },
        geo_region_clicks: { "NG-LA": 2 },
      },
      { targetId: AD_1 }
    );
    expect(edited.geo_views).toEqual({ NG: 10 });
    expect(edited.geo_clicks).toEqual({ NG: 3 });
    expect(edited.geo_region_views).toEqual({ "NG-LA": 8 });
    expect(edited.geo_region_clicks).toEqual({ "NG-LA": 2 });

    // Client monotonic merge must NOT double-count evicted tail regions once __OTHER__ appears
    const prevRegions: Record<string, number> = {};
    for (let i = 0; i < 100; i++) prevRegions[`NG-${String(i).padStart(2, "0")}`] = 1;
    const nextRegions: Record<string, number> = {};
    for (let i = 2; i < 100; i++) nextRegions[`NG-${String(i).padStart(2, "0")}`] = 1;
    nextRegions["JP-13"] = 5;
    nextRegions[GEO_OTHER_BUCKET] = 2; // NG-00 and NG-01 folded into __OTHER__
    const mergedCapped = mergeMonotonicAdMetrics(
      [{ id: AD_1, impression_count: 100, geo_region_views: prevRegions }],
      [{ id: AD_1, impression_count: 105, geo_region_views: nextRegions }]
    );
    expect(Object.keys(mergedCapped[0].geo_region_views).length).toBe(100);
    expect(
      Object.values(mergedCapped[0].geo_region_views).reduce((s: number, v: any) => s + Number(v), 0)
    ).toBe(105);

    // Verify /api/campaigns/details overlays live geo deltas
    const detailsRoute = fs.readFileSync(
      path.join(process.cwd(), "app/api/campaigns/details/route.ts"),
      "utf8"
    );
    expect(detailsRoute).toContain("getPendingAdGeoDeltas");
    expect(detailsRoute).toContain("overlayPendingGeoMetrics");

    // Verify Edge manageBoostAndList accepts plain-object HGETALL responses, chunks in parallel, gates via SCARD, and caps regions
    const edgeList = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/manageBoostAndList.ts"),
      "utf8"
    );
    expect(edgeList).toContain("const CHUNK_SIZE = 400;");
    expect(edgeList).toContain("Promise.all(");
    expect(edgeList).toContain("sanitizeGeoRegionMapEdge");
    expect(edgeList).toContain("SCARD");
    expect(edgeList).toContain("entry.result === null || entry.result === undefined");

    // Verify Edge poll vote gates geo click behind voteRecordedOk
    const edgePollVote = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/engagementPollVote.ts"),
      "utf8"
    );
    expect(edgePollVote).toContain("} else if (voteRecordedOk) {");

    // Verify Edge mutual action covers legacy fallback and tail geo reconciliation (no double-count)
    const edgeMutual = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/earn-payout/engagementActions.ts"),
      "utf8"
    );
    expect(edgeMutual).toContain("else if (!handledByAtomicRpc && recordMutualImpression)");
    expect(edgeMutual).toContain(
      "reconcileGeoTailEdge(supabase, adId, mutualGeo, \"view\", mutualGeoCmds, geoEntries);"
    );
    expect(edgeMutual).not.toContain("recordAdGeoFallbackEdge");
    expect(edgeMutual).toContain("if (!usedRedisWriteBehind && !seenFallbackFailed)");

    // Verify no-double-count + durable after() scheduling across Web & Edge
    const webEarn = fs.readFileSync(path.join(process.cwd(), "lib/earn/claimProcessor.ts"), "utf8");
    expect(webEarn).toContain("if (!paidImpressionAlreadyCounted && !geoViewCommitted)");
    expect(webEarn).toContain("scheduleAdGeoDelta(adId, earnViewerGeo, \"view\")");

    const webMutual = fs.readFileSync(path.join(process.cwd(), "lib/earn/mutualHandler.ts"), "utf8");
    expect(webMutual).toContain("if (recordFallbackMutualImpression) {\n          needMutualGeoView = true;");
    expect(webMutual).toContain("scheduleAdGeoDelta(adId, viewerGeo, \"view\")");

    const webPoll = fs.readFileSync(
      path.join(process.cwd(), "app/api/campaigns/poll/vote/pollVoteHelpers.ts"),
      "utf8"
    );
    expect(webPoll).toContain("scheduleAdGeoDelta(adId, viewerGeo, \"click\")");

    const webMonetize = fs.readFileSync(
      path.join(process.cwd(), "app/api/monetize/route.ts"),
      "utf8"
    );
    expect(webMonetize).toContain("viewerGeo: extractViewerGeoFromHeaders(req)");

    const webCampaignsRoute = fs.readFileSync(
      path.join(process.cwd(), "app/api/campaigns/route.ts"),
      "utf8"
    );
    expect(webCampaignsRoute).toContain("getPendingAdGeoDeltas(geoAdIds)");

    const geoCard = fs.readFileSync(
      path.join(process.cwd(), "components/MyAds/GeoDistributionCard.tsx"),
      "utf8"
    );
    expect(geoCard).toContain("region-tagged views");
    expect(geoCard).toContain("state/region");
    expect(geoCard).toContain("not yet attributed to a location:");

    const edgeEarn = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/earn-payout/claimProcessor.ts"),
      "utf8"
    );
    expect(edgeEarn).toContain("const earnGeoCmds = !paidImpressionAlreadyCounted");
    expect(edgeEarn).toContain(
      "reconcileGeoTailEdge(supabase, adId, earnViewerGeo, \"view\", earnGeoCmds, geoEntries);"
    );
    expect(edgeEarn).not.toContain("recordAdGeoFallbackEdge");

    const edgeIndex = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/index.ts"),
      "utf8"
    );
    expect(edgeIndex).toContain("handleRecordSeen(supabase, cleanEmail, body, req)");
    expect(edgeIndex).toContain("handleRecordClick(supabase, cleanEmail, body, req)");
    expect(edgeIndex).toContain("handleVotePoll(supabase, cleanEmail, body, req)");

    const edgeClick = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/engagementSeenClick.ts"),
      "utf8"
    );
    expect(edgeClick).toContain("rollbackClickGeoCmds.push([\"HINCRBY\", cmd[1], cmd[2], -delta]);");
    expect(edgeClick).toContain(
      "compensateGeoPipelineEdge(clickViewGeoCmds, writeBehindRes.slice(2, 2 + clickViewGeoCmds.length));"
    );
    expect(edgeClick).toContain(
      "reconcileGeoTailEdge(supabase, adId, clickViewerGeo, \"click\", clickGeoCmds, clickGeoEntries);"
    );
    expect(edgeClick).not.toContain("recordAdGeoFallbackEdge");

    const edgePoll = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/engagementPollVote.ts"),
      "utf8"
    );
    expect(edgePoll).toContain('scheduleGeoDeltaEdge(supabase, adId, viewerGeo, "click", true)');

    expect(mergeGeoCountMaps({ NG: 2 }, { NG: 3, US: 1 })).toEqual({ NG: 5, US: 1 });
    expect(normalizeGeoCountryCodeEdge("ng")).toBe("NG");
    expect(normalizeGeoRegionCodeEdge("NG", "LA")).toBe("NG-LA");
  });

  it("caps Edge region maps at 100 keys, protects Edge fallback from stampedes, and defers Web writes via after()", async () => {
    // 1. Edge region capping parity
    const manyRegions: Record<string, number> = {};
    for (let i = 0; i < 125; i++) {
      manyRegions[i < 100 ? `NG-${String(i).padStart(2, "0")}` : `US-${String(i - 100).padStart(2, "0")}`] = i + 1;
    }
    const cappedEdge = sanitizeGeoRegionMapEdge(manyRegions);
    expect(Object.keys(cappedEdge).length).toBe(100);
    expect(
      Object.values(cappedEdge).reduce((s: number, v: any) => s + Number(v), 0)
    ).toBe(Object.values(manyRegions).reduce((s, v) => s + v, 0));

    // 2. Edge fallback concurrency cap (max 4 in-flight)
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slowRpc = vi.fn(async () => {
      await slowGate;
      return { data: { success: true }, error: null };
    });
    const pendingFallback = Array.from({ length: 10 }, () =>
      recordAdGeoFallbackEdge({ rpc: slowRpc }, AD_1, { country: "NG", region: "NG-LA" }, "view")
    );
    expect(slowRpc).toHaveBeenCalledTimes(4);
    releaseSlow();
    await Promise.all(pendingFallback);

    // 3. Edge fallback 42883 backoff prevents repeated RPC stampedes
    const missingRpc = vi.fn(async () => ({
      data: null,
      error: { code: "42883", message: "function flush_ad_geo_batch does not exist" },
    }));
    await recordAdGeoFallbackEdge({ rpc: missingRpc }, AD_1, { country: "GH", region: null }, "click");
    await recordAdGeoFallbackEdge({ rpc: missingRpc }, AD_1, { country: "GH", region: null }, "click");
    expect(missingRpc).toHaveBeenCalledTimes(1);

    // 4. Web scheduleAdGeoDelta registers task in next/server after() and falls back if outside request scope
    mocks.afterCalls.length = 0;
    scheduleAdGeoDelta(AD_1, { country: "NG", region: "NG-LA" }, "view");
    expect(mocks.afterCalls.length).toBe(1);
    await mocks.afterCalls[0]();

    mocks.afterThrow = true;
    mocks.redisPipeCmds.length = 0;
    scheduleAdGeoDelta(AD_2, { country: "KE", region: null }, "click");
    await new Promise((r) => setTimeout(r, 10));
    expect(mocks.redisPipeCmds.some((c) => String(c[1]).includes(AD_2))).toBe(true);
  });

  it("records mutual geo view in Web mutualHandler even when legacy handle_mutual_click succeeds", async () => {
    vi.resetModules();
    const pipeCmds: Array<Array<any>> = [];
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
      default: {
        status: "ready",
        pipeline: () => {
          const cmds: Array<Array<any>> = [];
          const p: any = {
            set: (...a: any[]) => (cmds.push(["set", ...a]), p),
            del: (...a: any[]) => (cmds.push(["del", ...a]), p),
            hincrby: (...a: any[]) => (cmds.push(["hincrby", ...a]), p),
            hset: (...a: any[]) => (cmds.push(["hset", ...a]), p),
            sadd: (...a: any[]) => (cmds.push(["sadd", ...a]), p),
            expire: (...a: any[]) => (cmds.push(["expire", ...a]), p),
            exec: async () => {
              pipeCmds.push(...cmds);
              return cmds.map(() => [null, 1]);
            },
          };
          return p;
        },
        hincrby: vi.fn(async () => 1),
        sadd: vi.fn(async () => 1),
      },
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "record_mutual_click_atomic") {
            return { data: null, error: { code: "42883", message: "function public.record_mutual_click_atomic does not exist" } };
          }
          if (fn === "handle_mutual_click") {
            return { data: true, error: null }; // legacyRpcSucceeded === true!
          }
          return { data: { success: true }, error: null };
        }),
        from: vi.fn((tbl: string) => ({
          select: vi.fn().mockReturnThis(),
          update: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          or: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () =>
            tbl === "addsactive"
              ? {
                  data: {
                    id: AD_1,
                    user_email: "owner@example.com",
                    mutual_targets: ["viewer@example.com"],
                    mutual_adds_count: 0,
                    impression_count: 5,
                    user_frequency_cap: 1,
                    impressions: 100,
                    cost_per_impression: 10,
                    campaign_days: 1,
                  },
                  error: null,
                }
              : {
                  data: {
                    id: "u-1",
                    balance: 10,
                    monetization_clicks: 5,
                    monetized: false,
                    has_cancelled_monetization: false,
                    mutuals: [],
                    mutual_count: 0,
                  },
                  error: null,
                }
          ),
        })),
      },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      incrementCachedMutualCount: vi.fn(async () => 1),
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdMutualImpression: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      streamImpressionsToClickHouse: vi.fn(async () => true),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
    }));

    const { processMutualClaim } = await import("@/lib/earn/mutualHandler");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await processMutualClaim({
      request: new Request("http://localhost:3000/api/earn", {
        method: "POST",
        headers: { "x-vercel-ip-country": "NG", "x-vercel-ip-country-region": "LA" },
      }),
      adId: AD_1,
      emailKey: "viewer@example.com",
      adDetail: { mutual_targets: ["viewer@example.com"] },
    });
    warnSpy.mockRestore();

    expect(pipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:v:${AD_1}`) && c[2] === "NG")).toBe(true);
    expect(pipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:rv:${AD_1}`) && c[2] === "NG-LA")).toBe(true);
    expect(pipeCmds.some((c) => c[0] === "sadd" && String(c[1]).includes(":dirty") && c[2] === AD_1)).toBe(true);
    // Pipelined onto the SAME single exec() call (zero extra Redis RTT)
    expect(pipeCmds.some((c) => c[0] === "del")).toBe(true);

    // Unknown override input.country ("XX") must NOT clobber valid header geo
    pipeCmds.length = 0;
    await processMutualClaim({
      request: new Request("http://localhost:3000/api/earn", {
        method: "POST",
        headers: { "x-vercel-ip-country": "NG", "x-vercel-ip-country-region": "LA" },
      }),
      adId: AD_1,
      emailKey: "viewer@example.com",
      country: "XX",
      adDetail: { mutual_targets: ["viewer@example.com"] },
    });
    expect(pipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:v:${AD_1}`) && c[2] === "NG")).toBe(true);
    expect(pipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:rv:${AD_1}`) && c[2] === "NG-LA")).toBe(true);
  });

  it("handles partial multi-chunk Redis failures safely in getPendingAdGeoDeltas and aborts partial claim batches in flushAdGeoBuffersToDB", async () => {
    const ad3 = "33333333-3333-4333-8333-333333333333";
    const ids: string[] = [AD_1];
    for (let i = 0; i < 199; i++) {
      ids.push(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    }
    ids.push(ad3); // index 200 -> lands in chunk 2 (ops 800..803)
    const keys1 = resolveGeoBucketKeys(AD_1);
    const keys3 = resolveGeoBucketKeys(ad3);

    // Chunk 0 returns null (failure); chunk 1 is shortened (399 instead of 400); chunk 2 succeeds.
    // Healthy chunk 2 MUST still be returned aligned to ad3 (never dropped or shifted!).
    let hgetChunkIdx = 0;
    mocks.redisPipeOverride = (cmds) => {
      if (cmds[0]?.[0] === "scard") return cmds.map(() => [null, 1]);
      const idx = hgetChunkIdx++;
      if (idx === 0) return null as any;
      if (idx === 1) return cmds.slice(0, 399).map(() => [null, null]);
      return cmds.map((c) =>
        c[1] === keys3.viewsKey ? [null, ["GB", "9"]] : [null, null]
      );
    };
    const pending = await getPendingAdGeoDeltas(ids);
    expect(pending[AD_1]).toBeUndefined();
    expect(pending[ad3]).toEqual({
      views: { GB: 9 },
      clicks: {},
      regionViews: {},
      regionClicks: {},
    });

    // Claim error on chunk 2 MUST abort batch WITHOUT calling flush_ad_geo_batch or deleting batch_ads
    const manyDirty: string[] = [];
    for (let i = 0; i < 150; i++) {
      manyDirty.push(`10000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    }
    let claimPipeCall = 0;
    mocks.redisSrandmemberOverride = async (key: string) =>
      key.endsWith(":dirty") ? manyDirty : [];
    mocks.redisPipeOverride = (cmds) => {
      claimPipeCall += 1;
      if (claimPipeCall === 2) {
        return cmds.map((c, idx) =>
          idx === 5 ? [new Error("CLUSTERDOWN"), null] : [null, [["NG", "1"], [], [], []]]
        );
      }
      return cmds.map(() => [null, [["NG", "1"], [], [], []]]);
    };
    mocks.rpcCalls.length = 0;
    mocks.redisDelCalls.length = 0;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const partialClaimRes = await flushAdGeoBuffersToDB();
    errSpy.mockRestore();
    expect(partialClaimRes.flushedAds).toBe(0);
    expect(mocks.rpcCalls.length).toBe(0);
    expect(mocks.redisDelCalls.length).toBe(0);

    // Oversized claim response on chunk 1 is treated as invalid/errored and does not crash
    mocks.redisPipeOverride = (cmds) => {
      if (cmds[0]?.[0] === "scard") return cmds.map(() => [null, 1]);
      return cmds.map((c) => (c[1] === keys1.viewsKey ? [null, ["NG", "2"]] : [null, null]));
    };
    mocks.redisSrandmemberOverride = async (key: string) => (key.endsWith(":dirty") ? [AD_1] : []);
    mocks.redisPipeOverride = () => {
      throw new Error("ECONNRESET during claim");
    };
    const errSpy2 = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrownClaimRes = await flushAdGeoBuffersToDB();
    errSpy2.mockRestore();
    expect(thrownClaimRes.flushedAds).toBe(0);
    expect(mocks.rpcCalls.length).toBe(0);
  });

  it("registers direct Edge recordAdGeoFallbackEdge calls with EdgeRuntime.waitUntil, runs Edge SCARD in parallel, handles >400 geo commands & caps >100 regions", async () => {
    const waitUntilCalls: Array<Promise<unknown>> = [];
    const prevRuntime = (globalThis as any).EdgeRuntime;
    (globalThis as any).EdgeRuntime = {
      waitUntil: (p: Promise<unknown>) => waitUntilCalls.push(p),
    };
    try {
      await recordAdGeoFallbackEdge(
        { rpc: async () => ({ data: { success: true }, error: null }) },
        AD_1,
        { country: "NG", region: "NG-LA" },
        "view"
      );
      expect(waitUntilCalls.length).toBe(1);
    } finally {
      if (prevRuntime === undefined) delete (globalThis as any).EdgeRuntime;
      else (globalThis as any).EdgeRuntime = prevRuntime;
    }

    // Load real manageBoostAndList.ts with an instrumented upstashPipeline
    const pipelineBatches: Array<Array<Array<string | number>>> = [];
    const adIds: string[] = [];
    for (let i = 0; i < 120; i++) {
      adIds.push(`20000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    }
    const lastAdId = adIds[119];
    const regionPayload: string[] = [];
    for (let i = 0; i < 115; i++) {
      regionPayload.push(i < 100 ? `NG-${String(i).padStart(2, "0")}` : `US-${String(i - 100).padStart(2, "0")}`);
      regionPayload.push(String(i + 1));
    }
    let scardResolved = false;
    let nonGeoDispatchedWhileScardPending = false;
    const mockUpstashPipeline = async (cmds: Array<Array<string | number>>) => {
      pipelineBatches.push(cmds);
      if (cmds.length === 1 && cmds[0][0] === "GET") {
        return [
          {
            result: JSON.stringify({
              __edgeCampaignCacheV1: true,
              base: {
                adsQueue: [],
                adsActive: adIds.map((id) => ({
                  id,
                  user_email: "adv@example.com",
                  impressions: 100,
                  impression_count: 10,
                  geo_views: {},
                  geo_clicks: {},
                  geo_region_views: {},
                  geo_region_clicks: {},
                })),
                highlightsQueue: [],
                highlightsActive: [],
              },
            }),
          },
        ];
      }
      if (cmds[0]?.[0] === "SCARD") {
        await new Promise((r) => setTimeout(r, 15));
        scardResolved = true;
        return cmds.map(() => ({ result: 1 }));
      }
      if (cmds[0]?.[0] === "HMGET") {
        if (!scardResolved) nonGeoDispatchedWhileScardPending = true;
        return cmds.map(() => ({ result: adIds.map(() => null) }));
      }
      if (cmds[0]?.[0] === "HGETALL") {
        // 120 ads * 4 = 480 HGETALL commands -> 2 parallel chunks (400 + 80).
        // Make chunk 0 fail while chunk 1 returns oversized array containing lastAdId's >100 regions.
        if (cmds.length === 400) return null;
        const mapped = cmds.map((c) => {
          const key = String(c[1]);
          if (key.includes(`:rv:${lastAdId}`)) return { result: regionPayload };
          if (key.includes(`:v:${lastAdId}`)) return { result: { NG: "5" } };
          return { result: null };
        });
        // Append extra bogus entry to verify strict slice(0, chunkLen) bounds safety
        return [...mapped, { result: { XX: "999" } }];
      }
      return cmds.map(() => ({ result: null }));
    };

    const edgeRateLimitMock = {
      upstashPipeline: mockUpstashPipeline,
    };
    const edgeBufShards = loadEdgeSharedModule("supabase/functions/_shared/bufferShards.ts");
    const edgeGeo = loadEdgeSharedModule("supabase/functions/_shared/geoDistribution.ts", {
      "./bufferShards.ts": edgeBufShards,
      "./rateLimit.ts": edgeRateLimitMock,
    });
    const edgeManage = loadEdgeSharedModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
      "../_shared/cors.ts": {
        errorResponse: (msg: string, s = 400) => new Response(JSON.stringify({ error: msg }), { status: s }),
        isAdminEmail: () => false,
        jsonResponse: (data: unknown, s = 200, headers: Record<string, string> = {}) =>
          new Response(JSON.stringify(data), { status: s, headers }),
      },
      "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: async () => null },
      "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: async () => null },
      "../_shared/paymentActivation.ts": {},
      "../_shared/payoutProvider.ts": {},
      "../_shared/categoryPool.ts": {},
      "../_shared/rateLimit.ts": edgeRateLimitMock,
      "../_shared/bufferShards.ts": edgeBufShards,
      "../_shared/geoDistribution.ts": edgeGeo,
      "../_shared/userIdResolver.ts": { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => null },
      "./feedAds.ts": {},
      "./feedHighlights.ts": {},
      "../_shared/securityControls.ts": {},
      "../_shared/urlValidation.ts": {},
      "../_shared/walletPin.ts": {},
      "./analytics.ts": {
        buildEdgeCampaignAnalyticsPayload: async () => ({ analyticsSeries: [], analyticsSummary: {}, adAnalyticsMap: {} }),
        computeAdSpendMetricsEdge: () => ({ total_spend: 0, effective_cpc: 0, total_clicks: 0, ctr: 0 }),
      },
      "./engagementPollVote.ts": { normalizePollCountsEdge: () => [], normalizePollOptionsEdge: () => [] },
      "./manageBoostPlan.ts": { buildBoostPlan: async () => ({ ok: false }) },
      "../_shared/moderation.ts": {
        ACTIVE_MODERATION_REPORT_STATUSES: [],
        MODERATION_BOOST_FREEZE_THRESHOLD: 3,
        aggregateModerationReportsByAdEdge: () => ({ reportsMap: {}, escalatedReportsMap: {} }),
        evaluateBoostModerationHoldEdge: () => ({ hasActiveReports: false }),
      },
    });

    const resp = await edgeManage.handleListCampaigns(
      { from: () => { throw new Error("should hit cache"); } },
      "adv@example.com",
      new Request("https://example.com/campaigns-action?action=list"),
      {}
    );
    expect(resp.status).toBe(200);
    const body = await resp.json();
    const lastAd = body.adsActive.find((a: any) => a.id === lastAdId);
    expect(lastAd.geo_views).toEqual({ NG: 5 });
    expect(Object.keys(lastAd.geo_region_views).length).toBe(100);
    expect(lastAd.geo_region_views[GEO_OTHER_BUCKET]).toBeGreaterThan(0);
    expect(
      Object.values(lastAd.geo_region_views).reduce((s: number, v: any) => s + Number(v), 0)
    ).toBe((115 * 116) / 2);
    expect(nonGeoDispatchedWhileScardPending).toBe(true);
    expect(pipelineBatches.filter((b) => b[0]?.[0] === "HGETALL").map((b) => b.length)).toEqual([400, 80]);
  });

  it("pipelines Edge legacy mutual geo view onto mutualSyncCmds and only falls back on pipeline error", async () => {
    const upstashBatches: Array<Array<Array<string | number>>> = [];
    const rpcCalls: Array<{ fn: string; params: Record<string, any> }> = [];
    const edgeBufShards = loadEdgeSharedModule("supabase/functions/_shared/bufferShards.ts");
    const rateLimitMock = {
      isUpstashQuotaCircuitOpen: () => false,
      upstashPipeline: async (cmds: Array<Array<string | number>>) => {
        upstashBatches.push(cmds);
        return cmds.map(() => ({ result: 1 }));
      },
    };
    const edgeGeo = loadEdgeSharedModule("supabase/functions/_shared/geoDistribution.ts", {
      "./bufferShards.ts": edgeBufShards,
      "./rateLimit.ts": rateLimitMock,
    });
    const prevDeno = (globalThis as any).Deno;
    (globalThis as any).Deno = { env: { get: () => undefined } };
    try {
      const engagementActions = loadEdgeSharedModule("supabase/functions/earn-payout/engagementActions.ts", {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1" }) },
        "../_shared/bufferShards.ts": edgeBufShards,
        "../_shared/geoDistribution.ts": edgeGeo,
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set(),
          errorResponse: (m: string, s = 400) => new Response(JSON.stringify({ error: m }), { status: s }),
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": rateLimitMock,
        "../_shared/userIdResolver.ts": { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => null },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeMutualLockAndPace: async () => ({ ok: true, lockedInRedis: true, lockOwner: "o", progWasNew: true }),
          archiveExhaustedAd: async () => {},
          extractFeedTokenParams: () => ({ token: "tok" }),
          getEarnSigningCandidateSecrets: () => ["s"],
          getEarnSigningSecret: () => "s",
          hashEdgeToken: async () => "h",
          releaseEdgeMutualLock: async () => {},
          signHmacToken: async () => "sig",
          tryBurnEdgeFeedProgressWithStatus: async () => "ok",
          verifyFeedTokenMandatory: async () => null,
          verifyHmacToken: async () => true,
        },
        "./claimGuards.ts": {
          releaseEdgeAdBudgetSlot: async () => {},
          reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false }),
        },
      });
      const supabaseStub = {
        rpc: async (fn: string, params: Record<string, any>) => {
          rpcCalls.push({ fn, params });
          if (fn === "record_mutual_click_atomic") {
            return { data: null, error: { code: "42883", message: "function public.record_mutual_click_atomic does not exist" } };
          }
          if (fn === "handle_mutual_click") return { data: true, error: null };
          return { data: { new_click_count: 2 }, error: null };
        },
        from: (tbl: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () =>
                tbl === "addsactive"
                  ? { data: { id: AD_1, user_email: "adv@example.com", mutual_targets: ["v@example.com"], impressions: 10, cost_per_impression: 5 }, error: null }
                  : { data: { id: "u1", monetization_clicks: 1, mutual_count: 0 }, error: null },
            }),
          }),
          update: () => ({ eq: async () => ({ error: null }) }),
        }),
      };
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const resp = await engagementActions.handleMutualAction(
        supabaseStub,
        AD_1,
        "v@example.com",
        "v@example.com",
        {},
        new Request("https://example.com/earn-payout", {
          method: "POST",
          headers: { "cf-ipcountry": "GH", "cf-region-code": "AA" },
        })
      );
      warnSpy.mockRestore();
      expect(resp.status).toBe(200);
      expect(upstashBatches.length).toBe(1);
      expect(upstashBatches[0].some((c) => c[0] === "HINCRBY" && String(c[1]).includes(`:v:${AD_1}`) && c[2] === "GH")).toBe(true);
      expect(upstashBatches[0].some((c) => c[0] === "HINCRBY" && String(c[1]).includes(`:rv:${AD_1}`) && c[2] === "GH-AA")).toBe(true);
      expect(upstashBatches[0].some((c) => c[0] === "HINCRBY" && String(c[1]).includes("buffer:{ad_mutual_impressions}"))).toBe(false);
      expect(rpcCalls.some((c) => c.fn === "flush_ad_geo_batch")).toBe(false);
    } finally {
      if (prevDeno === undefined) delete (globalThis as any).Deno;
      else (globalThis as any).Deno = prevDeno;
    }
  });

  it("clamps SUM(v) in merge_geo_jsonb_max final_agg, reconciles partial/shortened Redis pipeline failures with zero drift, and pipelines geo in syncPostEarnCaches + bufferAdCtaClick", async () => {
    // 1. Verify merge_geo_jsonb_max specifically clamps SUM(v) in final_agg (not just merge_geo_jsonb_add)
    const migSql = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261229040000_ad_geo_distribution.sql"),
      "utf8"
    );
    const maxFnStart = migSql.indexOf("CREATE OR REPLACE FUNCTION public.merge_geo_jsonb_max");
    const maxFnEnd = migSql.indexOf("$$;", maxFnStart);
    expect(maxFnStart).toBeGreaterThan(-1);
    const maxFnBody = migSql.slice(maxFnStart, maxFnEnd);
    expect(maxFnBody).toContain("LEAST(SUM(v), 9223372036854775807::NUMERIC)::BIGINT");
    expect(maxFnBody).toContain("e.value <= '9223372036854775807'");
    expect(maxFnBody).not.toMatch(/final_agg\s+AS\s*\(\s*SELECT\s+k,\s*SUM\(v\)::BIGINT/i);
    // Also verify merge_geo_jsonb_add & flush_ad_geo_batch keep clamped 19-digit values instead of dropping them
    const addFnStart = migSql.indexOf("CREATE OR REPLACE FUNCTION public.merge_geo_jsonb_add");
    const addFnEnd = migSql.indexOf("$$;", addFnStart);
    expect(migSql.slice(addFnStart, addFnEnd)).toContain("e.value <= '9223372036854775807'");
    const flushFnStart = migSql.indexOf("CREATE OR REPLACE FUNCTION public.flush_ad_geo_batch");
    const flushFnEnd = migSql.indexOf("$$;", flushFnStart);
    expect(migSql.slice(flushFnStart, flushFnEnd)).toContain("e.value <= '9223372036854775807'");

    // 2. recordCoalescedAdSeen: when userImpKey errors while geo succeeds, throw AND compensate ONLY succeeded geo HINCRBY (-1)
    mocks.redisPipeCmds.length = 0;
    mocks.afterCalls.length = 0;
    let seenPipeCall = 0;
    mocks.redisPipeOverride = (cmds) => {
      seenPipeCall += 1;
      if (seenPipeCall === 1) {
        return cmds.map((c) => {
          const key = String(c[1] || "");
          if (key.includes("user_ad_impressions")) return [new Error("OOM userImp"), null];
          if (key.includes(`:rv:${AD_1}`)) return [new Error("WRONGTYPE region"), null];
          return [null, 1];
        });
      }
      return cmds.map(() => [null, 1]);
    };
    await expect(
      recordCoalescedAdSeen(AD_1, "viewer@example.com", {
        userCap: 1,
        isPlatformPost: false,
        viewerGeo: { country: "NG", region: "NG-FC" },
      })
    ).rejects.toThrow("OOM userImp");
    expect(mocks.afterCalls.length).toBe(1);
    mocks.redisPipeCmds.length = 0;
    await mocks.afterCalls.shift()!();
    // Must decrement ONLY country (NG, -1) and NEVER region (failed) or SADD dirty
    expect(mocks.redisPipeCmds).toEqual([
      ["hincrby", resolveGeoBucketKeys(AD_1).viewsKey, "NG", -1],
    ]);
    expect(mocks.rpcCalls.length).toBe(0);

    // 3. recordCoalescedAdSeen: shortened response dropping ALL geo commands retries full geo via after()
    mocks.redisPipeCmds.length = 0;
    mocks.afterCalls.length = 0;
    let shortenedCall = 0;
    mocks.redisPipeOverride = (cmds) => {
      shortenedCall += 1;
      if (shortenedCall === 1) {
        // Drop trailing 3 geo commands (country + region + dirty)
        return cmds.slice(0, cmds.length - 3).map(() => [null, 1]);
      }
      return cmds.map(() => [null, 1]);
    };
    await recordCoalescedAdSeen(AD_1, "viewer2@example.com", {
      userCap: 1,
      isPlatformPost: false,
      viewerGeo: { country: "NG", region: "NG-LA" },
    });
    expect(mocks.afterCalls.length).toBe(1);
    mocks.redisPipeCmds.length = 0;
    await mocks.afterCalls.shift()!();
    expect(mocks.redisPipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:v:${AD_1}`) && c[2] === "NG" && c[3] === 1)).toBe(true);
    expect(mocks.redisPipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:rv:${AD_1}`) && c[2] === "NG-LA" && c[3] === 1)).toBe(true);
    expect(mocks.redisPipeCmds.some((c) => c[0] === "sadd" && String(c[1]).includes(":dirty") && c[2] === AD_1)).toBe(true);

    // 3b. recordCoalescedAdSeen: empty pipeRes = [] retries full geo via after()
    mocks.redisPipeCmds.length = 0;
    mocks.afterCalls.length = 0;
    mocks.redisPipeOverride = (cmds) => (cmds.length > 3 ? [] : cmds.map(() => [null, 1]));
    await recordCoalescedAdSeen(AD_1, "viewer-empty@example.com", {
      userCap: 1,
      isPlatformPost: false,
      viewerGeo: { country: "FR", region: "FR-IDF" },
    });
    expect(mocks.afterCalls.length).toBe(1);
    mocks.redisPipeCmds.length = 0;
    await mocks.afterCalls.shift()!();
    expect(mocks.redisPipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:v:${AD_1}`) && c[2] === "FR")).toBe(true);
    expect(mocks.redisPipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:rv:${AD_1}`) && c[2] === "FR-IDF")).toBe(true);
    expect(mocks.redisPipeCmds.some((c) => c[0] === "sadd" && String(c[1]).includes(":dirty") && c[2] === AD_1)).toBe(true);

    // 4. recordCoalescedAdSeen: partial failure where ONLY region fails retries ONLY region + dirty (zero country +1 drift)
    mocks.redisPipeCmds.length = 0;
    mocks.afterCalls.length = 0;
    let partialSeenCall = 0;
    mocks.redisPipeOverride = (cmds) => {
      partialSeenCall += 1;
      if (partialSeenCall === 1) {
        return cmds.map((c) =>
          String(c[1] || "").includes(`:rv:${AD_1}`) ? [new Error("region err"), null] : [null, 1]
        );
      }
      return cmds.map(() => [null, 1]);
    };
    await recordCoalescedAdSeen(AD_1, "viewer3@example.com", {
      userCap: 1,
      isPlatformPost: false,
      viewerGeo: { country: "US", region: "US-CA" },
    });
    expect(mocks.afterCalls.length).toBe(1);
    mocks.redisPipeCmds.length = 0;
    await mocks.afterCalls.shift()!();
    expect(mocks.redisPipeCmds.some((c) => String(c[1]).includes(`:v:${AD_1}`))).toBe(false);
    expect(mocks.redisPipeCmds).toEqual([
      ["hincrby", resolveGeoBucketKeys(AD_1).regionViewsKey, "US-CA", 1],
      ["sadd", resolveGeoBucketKeys(AD_1).dirtyKey, AD_1],
    ]);

    // 5. recordCoalescedAdClick: click (idx 0) fails while geo succeeds -> bufferAdClick runs, NO duplicate geo retry!
    mocks.redisPipeCmds.length = 0;
    mocks.afterCalls.length = 0;
    mocks.redisStore.clear();
    mocks.redisPipeOverride = (cmds) =>
      cmds.map((_, i) => (i === 0 ? [new Error("READONLY"), null] : [null, 1]));
    await recordCoalescedAdClick(AD_1, "website", "owner@example.com", { country: "US", region: "US-NY" });
    const clickBufEntry = Array.from(mocks.redisStore.entries()).find(([k]) =>
      String(k).includes("clicks_website")
    );
    expect(clickBufEntry?.[1]).toEqual({ [AD_1]: 1 });
    expect(mocks.afterCalls.length).toBe(0);

    // 6. recordCoalescedAdClick: click succeeds and shortened response drops ALL geo commands -> retries via after()
    mocks.redisPipeCmds.length = 0;
    mocks.afterCalls.length = 0;
    let shortClick = 0;
    mocks.redisPipeOverride = (cmds) => {
      shortClick += 1;
      if (shortClick === 1) return [cmds[0]].map(() => [null, 1]);
      return cmds.map(() => [null, 1]);
    };
    await recordCoalescedAdClick(AD_1, "website", "owner@example.com", { country: "GB", region: null });
    expect(mocks.afterCalls.length).toBe(1);
    mocks.redisPipeCmds.length = 0;
    await mocks.afterCalls.shift()!();
    expect(mocks.redisPipeCmds).toEqual([
      ["hincrby", resolveGeoBucketKeys(AD_1).clicksKey, "GB", 1],
      ["sadd", resolveGeoBucketKeys(AD_1).dirtyKey, AD_1],
    ]);

    // 6b. recordCoalescedAdClick: click (idx 0) fails, country succeeds, region fails, AND bufferAdClick falls back to DB -> commits click via DB RPC and retries ONLY missing region + dirty (zero country double-count)
    mocks.redisPipeCmds.length = 0;
    mocks.afterCalls.length = 0;
    mocks.rpcCalls.length = 0;
    mocks.redisHincrbyOverride = async () => {
      mocks.redisHincrbyOverride = null;
      throw new Error("bufferAdClick redis fail");
    };
    const warnClickSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.redisPipeOverride = (cmds) =>
      cmds.map((c, i) => {
        if (i === 0) return [new Error("READONLY"), null];
        if (String(c[1] || "").includes(`:rc:${AD_1}`)) return [new Error("WRONGTYPE"), null];
        return [null, 1];
      });
    mocks.rpcImpl = async () => ({ data: { success: true }, error: null });
    await recordCoalescedAdClick(AD_1, "website", "owner@example.com", { country: "NG", region: "NG-LA" });
    warnClickSpy.mockRestore();
    mocks.redisHincrbyOverride = null;
    expect(mocks.rpcCalls.some((c) => c.fn === "increment_ad_clicks_bulk")).toBe(true);
    expect(mocks.afterCalls.length).toBe(1);
    mocks.redisPipeCmds.length = 0;
    mocks.redisPipeOverride = (cmds) => cmds.map(() => [null, 1]);
    await mocks.afterCalls.shift()!();
    expect(mocks.redisPipeCmds).toEqual([
      ["hincrby", resolveGeoBucketKeys(AD_1).regionClicksKey, "NG-LA", 1],
      ["sadd", resolveGeoBucketKeys(AD_1).dirtyKey, AD_1],
    ]);

    // 7. recordAdGeoDelta: partial Redis failure repairs only missing fields instead of falling through to DB RPC
    mocks.redisPipeCmds.length = 0;
    mocks.rpcCalls.length = 0;
    let deltaPipe = 0;
    mocks.redisPipeOverride = (cmds) => {
      deltaPipe += 1;
      if (deltaPipe === 1) {
        return cmds.map((_, i) => (i === 1 ? [new Error("ERR"), null] : [null, 1]));
      }
      return cmds.map(() => [null, 1]);
    };
    const deltaOk = await recordAdGeoDelta(AD_1, { country: "DE", region: "DE-BE" }, "view");
    expect(deltaOk).toBe(true);
    expect(mocks.rpcCalls.length).toBe(0);
    expect(mocks.redisPipeCmds.slice(-2)).toEqual([
      ["hincrby", resolveGeoBucketKeys(AD_1).regionViewsKey, "DE-BE", 1],
      ["sadd", resolveGeoBucketKeys(AD_1).dirtyKey, AD_1],
    ]);

    // 7b. recordAdGeoPatch: when retry pipe succeeds for country but fails for region, DB fallback sends ONLY region (no country double-count)
    mocks.rpcCalls.length = 0;
    mocks.rpcImpl = async () => ({ data: { success: true, flushed_ads: 1 }, error: null });
    mocks.redisPipeOverride = (cmds) =>
      cmds.map((c) => (String(c[1] || "").includes(`:rv:${AD_1}`) ? [new Error("region fail"), null] : [null, 1]));
    const patchFallbackOk = await recordAdGeoPatch(AD_1, { country: "ZA", region: "ZA-GP" }, "view", {
      country: true,
      region: true,
      dirty: true,
      delta: 1,
    });
    expect(patchFallbackOk).toBe(true);
    expect(mocks.rpcCalls.length).toBe(1);
    expect(mocks.rpcCalls[0].params.p_rows).toEqual([
      { ad_id: AD_1, views: {}, clicks: {}, region_views: { "ZA-GP": 1 }, region_clicks: {} },
    ]);

    // 8. Edge compensateGeoPipelineEdge & reconcileGeoTailEdge (including partial retry failure -> missing-only DB fallback)
    const edgeUpstashCalls: Array<Array<Array<string | number>>> = [];
    let failEdgeRetryRegion = false;
    const edgeBufShards = loadEdgeSharedModule("supabase/functions/_shared/bufferShards.ts");
    const edgeGeo = loadEdgeSharedModule("supabase/functions/_shared/geoDistribution.ts", {
      "./bufferShards.ts": edgeBufShards,
      "./rateLimit.ts": {
        upstashPipeline: async (cmds: Array<Array<string | number>>) => {
          edgeUpstashCalls.push(cmds);
          if (failEdgeRetryRegion) {
            return cmds.map((c) =>
              String(c[1] || "").includes(`:rv:${AD_1}`) ? { error: "ERR" } : { result: 1 }
            );
          }
          return cmds.map(() => ({ result: 1 }));
        },
      },
    });
    const edgeGeoCmds = edgeGeo.buildGeoPipelineCommandsEdge(
      AD_1,
      { country: "NG", region: "NG-LA" },
      "view",
      1
    );
    edgeGeo.compensateGeoPipelineEdge(edgeGeoCmds, [{ result: 1 }, { error: "ERR" }, { result: 1 }]);
    await Promise.resolve();
    expect(edgeUpstashCalls).toEqual([
      [["HINCRBY", edgeGeoCmds[0][1], "NG", -1]],
    ]);
    edgeUpstashCalls.length = 0;
    const edgeFallbackCalls: Array<{ fn: string; params: any }> = [];
    edgeGeo.reconcileGeoTailEdge(
      {
        rpc: async (fn: string, params: any) => {
          edgeFallbackCalls.push({ fn, params });
          return { data: { success: true }, error: null };
        },
      },
      AD_1,
      { country: "NG", region: "NG-LA" },
      "view",
      edgeGeoCmds,
      [{ result: 1 }, { error: "ERR" }, { result: 1 }]
    );
    await Promise.resolve();
    expect(edgeUpstashCalls).toEqual([
      [edgeGeoCmds[1], edgeGeoCmds[2]],
    ]);
    expect(edgeFallbackCalls.length).toBe(0);

    // Edge reconcileGeoTailEdge retry fails for region -> DB fallback writes ONLY region_views
    failEdgeRetryRegion = true;
    edgeGeo.reconcileGeoTailEdge(
      {
        rpc: async (fn: string, params: any) => {
          edgeFallbackCalls.push({ fn, params });
          return { data: { success: true }, error: null };
        },
      },
      AD_1,
      { country: "NG", region: "NG-LA" },
      "view",
      edgeGeoCmds,
      [{ result: 1 }, { error: "ERR" }, { result: 1 }]
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(edgeFallbackCalls).toEqual([
      {
        fn: "flush_ad_geo_batch",
        params: {
          p_rows: [
            { ad_id: AD_1, views: {}, clicks: {}, region_views: { "NG-LA": 1 }, region_clicks: {} },
          ],
        },
      },
    ]);

    // 8b. Edge handleMutualAction partial geo failure retries ONLY region + dirty (zero country double-count / DB fallback)
    const mutualEdgeCalls: Array<Array<Array<string | number>>> = [];
    const mutualEdgeRpcs: Array<{ fn: string; params: any }> = [];
    let mutualPipeCount = 0;
    const mutualRlMock = {
      isUpstashQuotaCircuitOpen: () => false,
      upstashPipeline: async (cmds: Array<Array<string | number>>) => {
        mutualEdgeCalls.push(cmds);
        mutualPipeCount += 1;
        if (mutualPipeCount === 1) {
          return cmds.map((c) =>
            String(c[1] || "").includes(`:rv:${AD_1}`) ? { error: "ERR" } : { result: 1 }
          );
        }
        return cmds.map(() => ({ result: 1 }));
      },
    };
    const mutualEdgeGeo = loadEdgeSharedModule("supabase/functions/_shared/geoDistribution.ts", {
      "./bufferShards.ts": edgeBufShards,
      "./rateLimit.ts": mutualRlMock,
    });
    const prevDenoMutual = (globalThis as any).Deno;
    (globalThis as any).Deno = { env: { get: () => undefined } };
    try {
      const engagementMod = loadEdgeSharedModule("supabase/functions/earn-payout/engagementActions.ts", {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1" }) },
        "../_shared/bufferShards.ts": edgeBufShards,
        "../_shared/geoDistribution.ts": mutualEdgeGeo,
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set(),
          errorResponse: (m: string, s = 400) => new Response(JSON.stringify({ error: m }), { status: s }),
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": mutualRlMock,
        "../_shared/userIdResolver.ts": { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => null },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeMutualLockAndPace: async () => ({ ok: true, lockedInRedis: true, lockOwner: "o", progWasNew: true }),
          archiveExhaustedAd: async () => {},
          extractFeedTokenParams: () => ({ token: "tok" }),
          getEarnSigningCandidateSecrets: () => ["s"],
          getEarnSigningSecret: () => "s",
          hashEdgeToken: async () => "h",
          releaseEdgeMutualLock: async () => {},
          signHmacToken: async () => "sig",
          tryBurnEdgeFeedProgressWithStatus: async () => "ok",
          verifyFeedTokenMandatory: async () => null,
          verifyHmacToken: async () => true,
        },
        "./claimGuards.ts": {
          releaseEdgeAdBudgetSlot: async () => {},
          reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false }),
        },
      });
      const mRes = await engagementMod.handleMutualAction(
        {
          rpc: async (fn: string, params: any) => {
            mutualEdgeRpcs.push({ fn, params });
            if (fn === "record_mutual_click_atomic") {
              return { data: { success: true, clicks: 2, is_mutual_target: true }, error: null };
            }
            return { data: { success: true }, error: null };
          },
          from: (tbl: string) => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () =>
                  tbl === "addsactive"
                    ? { data: { id: AD_1, user_email: "adv@example.com", mutual_targets: ["v@example.com"], impressions: 10, cost_per_impression: 5 }, error: null }
                    : { data: { id: "u1", monetization_clicks: 1, mutual_count: 0 }, error: null },
              }),
            }),
            update: () => ({ eq: async () => ({ error: null }) }),
          }),
        },
        AD_1,
        "v@example.com",
        "v@example.com",
        {},
        new Request("https://example.com/earn-payout", {
          method: "POST",
          headers: { "cf-ipcountry": "NG", "cf-region-code": "LA" },
        })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(mRes.status).toBe(200);
      expect(mutualEdgeCalls.length).toBe(2);
      expect(mutualEdgeCalls[1]).toEqual([
        ["HINCRBY", mutualEdgeGeo.resolveGeoBucketKeysEdge(AD_1).regionViewsKey, "NG-LA", 1],
        ["SADD", mutualEdgeGeo.resolveGeoBucketKeysEdge(AD_1).dirtyKey, AD_1],
      ]);
      expect(mutualEdgeRpcs.some((c) => c.fn === "flush_ad_geo_batch")).toBe(false);
    } finally {
      if (prevDenoMutual === undefined) delete (globalThis as any).Deno;
      else (globalThis as any).Deno = prevDenoMutual;
    }

    // 8c. Edge handleRecordSeen: adImpKey error while geo country succeeds + region fails -> compensates ONLY country (-1)
    const seenEdgeCalls: Array<Array<Array<string | number>>> = [];
    const seenRlMock = {
      checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
      releaseEdgeLocalRateLimit: () => {},
      isUpstashQuotaCircuitOpen: () => false,
      upstashPipeline: async (cmds: Array<Array<string | number>>) => {
        seenEdgeCalls.push(cmds);
        if (cmds[0]?.[0] === "GET") {
          return cmds.map((c) =>
            c[0] === "SET" ? { result: "OK" } : c[0] === "HGET" ? { result: "0" } : { result: null }
          );
        }
        if (cmds.some((c) => String(c[1] || "").includes("buffer:{ad_impressions}"))) {
          return cmds.map((c, i) => {
            if (i === 0) return { error: "OOM adImp" };
            if (String(c[1] || "").includes(`:rv:${AD_1}`)) return { error: "WRONGTYPE" };
            return { result: 1 };
          });
        }
        return cmds.map(() => ({ result: 1 }));
      },
    };
    const seenEdgeGeo = loadEdgeSharedModule("supabase/functions/_shared/geoDistribution.ts", {
      "./bufferShards.ts": edgeBufShards,
      "./rateLimit.ts": seenRlMock,
    });
    const prevDenoSeen = (globalThis as any).Deno;
    (globalThis as any).Deno = {
      env: {
        get: (k: string) =>
          k === "UPSTASH_REDIS_REST_URL"
            ? "https://fake-upstash"
            : k === "UPSTASH_REDIS_REST_TOKEN"
            ? "tok"
            : undefined,
      },
    };
    try {
      const seenMod = loadEdgeSharedModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        "../_shared/bufferShards.ts": edgeBufShards,
        "../_shared/geoDistribution.ts": seenEdgeGeo,
        "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
        "../_shared/cors.ts": {
          errorResponse: (m: string, s = 400) => new Response(JSON.stringify({ error: m }), { status: s }),
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
        },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": seenRlMock,
        "../_shared/telemetryReplay.ts": { buildEdgeTelemetryReplayKeys: async () => ({ primary: "p", coarse: "c" }) },
        "../_shared/userIdResolver.ts": { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => null },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }) },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, unavailable: false, limit: 2, count: 1, resetInSeconds: 3600 }),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: async () => 1,
          evictExhaustedAdCachesEdge: async () => {},
          finalizeSeenUserProgress: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
          handleRecordHighlightImpression: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
          releaseCampaignBudgetSlotEdge: async () => {},
          reserveCampaignBudgetSlotEdge: async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }),
          tryBufferEdgeUserClickProgress: async () => null,
          tryBurnSeenFeedProgressWithStatus: async () => "ok",
          verifySignedFeedTokenEdge: async () => ({ ok: true, token: "tok", nowMs: Date.now(), tokenScope: "feed" }),
        },
      });
      const seenResp = await seenMod.handleRecordSeen(
        {
          rpc: async () => ({ data: null, error: null }),
          from: (tbl: string) => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () =>
                  tbl === "addsactive"
                    ? { data: { id: AD_1, user_email: "adv@example.com", impressions: 100, impression_count: 1, cost_per_impression: 10, user_frequency_cap: 1 }, error: null }
                    : { data: { id: "u1", monetization_clicks: 1, ad_account_status: "active" }, error: null },
              }),
            }),
          }),
        },
        "v@example.com",
        { adId: AD_1 },
        new Request("https://example.com/campaigns-action", {
          method: "POST",
          headers: { "cf-ipcountry": "NG", "cf-region-code": "LA" },
        })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(seenResp.status).toBe(503);
      expect(
        seenEdgeCalls.some(
          (batch) =>
            batch.length === 1 &&
            batch[0][0] === "HINCRBY" &&
            batch[0][1] === seenEdgeGeo.resolveGeoBucketKeysEdge(AD_1).viewsKey &&
            batch[0][2] === "NG" &&
            batch[0][3] === -1
        )
      ).toBe(true);
    } finally {
      if (prevDenoSeen === undefined) delete (globalThis as any).Deno;
      else (globalThis as any).Deno = prevDenoSeen;
    }

    // 8d. Edge handleRecordClick: when view write-behind fails after click buffered with partial click geo (country ok, region err)
    //     and partial view geo (country ok, region err), compensates ONLY succeeded country for both click AND view (zero region/dirty rollback)
    const clickEdgeCalls: Array<Array<Array<string | number>>> = [];
    const clickRlMock = {
      checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
      releaseEdgeLocalRateLimit: () => {},
      isUpstashQuotaCircuitOpen: () => false,
      upstashPipeline: async (cmds: Array<Array<string | number>>) => {
        clickEdgeCalls.push(cmds);
        if (cmds.some((c) => String(c[1] || "").includes("buffer:{clicks_website}") && c[3] === "1")) {
          return cmds.map((c) =>
            String(c[1] || "").includes(`:rc:${AD_1}`) ? { error: "ERR rc" } : { result: 1 }
          );
        }
        if (cmds.some((c) => String(c[1] || "").includes("buffer:{ad_impressions}"))) {
          return cmds.map((c, i) => {
            if (i === 0) return { error: "OOM adImp" };
            if (String(c[1] || "").includes(`:rv:${AD_1}`)) return { error: "ERR rv" };
            return { result: 1 };
          });
        }
        return cmds.map(() => ({ result: "OK" }));
      },
    };
    const clickEdgeGeo = loadEdgeSharedModule("supabase/functions/_shared/geoDistribution.ts", {
      "./bufferShards.ts": edgeBufShards,
      "./rateLimit.ts": clickRlMock,
    });
    const prevDenoClick = (globalThis as any).Deno;
    (globalThis as any).Deno = {
      env: {
        get: (k: string) =>
          k === "UPSTASH_REDIS_REST_URL"
            ? "https://fake-upstash"
            : k === "UPSTASH_REDIS_REST_TOKEN"
            ? "tok"
            : k === "DENO_ENV"
            ? "test"
            : undefined,
      },
    };
    try {
      const clickMod = loadEdgeSharedModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        "../_shared/bufferShards.ts": edgeBufShards,
        "../_shared/geoDistribution.ts": clickEdgeGeo,
        "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
        "../_shared/cors.ts": {
          errorResponse: (m: string, s = 400) => new Response(JSON.stringify({ error: m }), { status: s }),
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
        },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": clickRlMock,
        "../_shared/telemetryReplay.ts": { buildEdgeTelemetryReplayKeys: async () => ({ primary: "p", coarse: "c" }) },
        "../_shared/userIdResolver.ts": { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => null },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }) },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, unavailable: false, limit: 2, count: 1, resetInSeconds: 3600 }),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: async () => 1,
          evictExhaustedAdCachesEdge: async () => {},
          finalizeSeenUserProgress: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
          handleRecordHighlightImpression: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
          releaseCampaignBudgetSlotEdge: async () => {},
          reserveCampaignBudgetSlotEdge: async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }),
          tryBufferEdgeUserClickProgress: async () => null,
          tryBurnSeenFeedProgressWithStatus: async () => "ok",
          verifySignedFeedTokenEdge: async () => ({ ok: true, token: "tok", nowMs: Date.now(), tokenScope: "feed" }),
        },
      });
      const clickResp = await clickMod.handleRecordClick(
        {
          rpc: async () => ({ data: null, error: null }),
          from: (tbl: string) => {
            const chain: any = {
              select: () => chain,
              eq: () => chain,
              maybeSingle: async () =>
                tbl === "addsactive"
                  ? {
                      data: {
                        id: AD_1,
                        ad_type: "Standard",
                        user_email: "adv@example.com",
                        impressions: 100,
                        impression_count: 1,
                        cost_per_impression: 10,
                        user_frequency_cap: 1,
                      },
                      error: null,
                    }
                  : { data: null, error: null },
            };
            return chain;
          },
        },
        "v@example.com",
        { adId: AD_1, clickType: "website", telemetry: [{ x: 1, y: 2, t: 10 }] },
        new Request("https://example.com/campaigns-action", {
          method: "POST",
          headers: { "cf-ipcountry": "NG", "cf-region-code": "LA" },
        })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(clickResp.status).toBe(503);
      const viewComp = clickEdgeCalls.find(
        (batch) =>
          batch.length === 1 &&
          batch[0][0] === "HINCRBY" &&
          batch[0][1] === clickEdgeGeo.resolveGeoBucketKeysEdge(AD_1).viewsKey &&
          batch[0][2] === "NG" &&
          batch[0][3] === -1
      );
      expect(viewComp).toBeTruthy();
      const clickRollback = clickEdgeCalls.find((batch) =>
        batch.some((c) => String(c[1] || "").includes("buffer:{clicks_website}") && c[3] === "-1")
      );
      expect(clickRollback).toBeTruthy();
      expect(
        clickRollback!.filter((c) => String(c[1] || "").includes(`:c:${AD_1}`) || String(c[1] || "").includes(`:rc:${AD_1}`))
      ).toEqual([
        ["HINCRBY", clickEdgeGeo.resolveGeoBucketKeysEdge(AD_1).clicksKey, "NG", -1],
      ]);
      // Must NOT retry click geo region after rolling back the click (only the initial click pipeline contained :rc:)
      expect(
        clickEdgeCalls.filter((batch) =>
          batch.some((c) => String(c[1] || "").includes(`:rc:${AD_1}`) && c[3] === 1)
        ).length
      ).toBe(1);
    } finally {
      if (prevDenoClick === undefined) delete (globalThis as any).Deno;
      else (globalThis as any).Deno = prevDenoClick;
    }

    // 9. syncPostEarnCaches + bufferAdCtaClick inline geo pipelining & call-site wiring
    vi.resetModules();
    const syncPipeCmds: Array<Array<any>> = [];
    const syncAfterCalls: Array<() => Promise<unknown> | unknown> = [];
    let syncPipeMode: "ok" | "partial_region" = "ok";
    vi.doMock("next/server", async (importOriginal) => {
      const actual = await importOriginal<typeof import("next/server")>();
      return {
        ...actual,
        after: (fn: () => Promise<unknown> | unknown) => {
          syncAfterCalls.push(fn);
        },
      };
    });
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
      default: {
        status: "ready",
        hincrby: vi.fn(async () => 1),
        pipeline: () => {
          const cmds: Array<Array<any>> = [];
          const p: any = {
            set: (...a: any[]) => (cmds.push(["set", ...a]), p),
            del: (...a: any[]) => (cmds.push(["del", ...a]), p),
            incr: (...a: any[]) => (cmds.push(["incr", ...a]), p),
            get: (...a: any[]) => (cmds.push(["get", ...a]), p),
            hincrby: (...a: any[]) => (cmds.push(["hincrby", ...a]), p),
            hset: (...a: any[]) => (cmds.push(["hset", ...a]), p),
            sadd: (...a: any[]) => (cmds.push(["sadd", ...a]), p),
            expire: (...a: any[]) => (cmds.push(["expire", ...a]), p),
            exec: async () => {
              syncPipeCmds.push(...cmds);
              if (syncPipeMode === "partial_region") {
                return cmds.map((c) =>
                  String(c[1] || "").includes(`:rv:${AD_1}`) || String(c[1] || "").includes(`:rc:${AD_1}`)
                    ? [new Error("region fail"), null]
                    : [null, c[0] === "get" ? JSON.stringify({ email: "e@example.com", balance: 100 }) : 1]
                );
              }
              return cmds.map((c) => [
                null,
                c[0] === "get" ? JSON.stringify({ email: "e@example.com", balance: 100 }) : 1,
              ]);
            },
          };
          return p;
        },
      },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictL1ProfileCache: vi.fn(),
      setCachedProfile: vi.fn(async () => {}),
      publishLiveBalanceUpdate: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(), from: vi.fn() },
    }));

    const { syncPostEarnCaches } = await import("@/lib/earn/redisSync");
    let geoCommitted = false;
    await syncPostEarnCaches({
      emailKey: "e@example.com",
      adId: AD_1,
      liveClicks: 500,
      updatedBalance: 250,
      atomicViews: 1,
      atomicCap: 1,
      viewerGeo: { country: "NG", region: "NG-LA" },
      onGeoCommitted: () => {
        geoCommitted = true;
      },
    });
    expect(geoCommitted).toBe(true);
    expect(syncAfterCalls.length).toBe(0);
    // Single pipeline carried BOTH geo view AND profile GET (index stayed aligned)
    expect(syncPipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:v:${AD_1}`) && c[2] === "NG")).toBe(true);
    expect(syncPipeCmds.some((c) => c[0] === "get" && c[1] === "user:profile:e@example.com")).toBe(true);

    // Partial region error inside syncPostEarnCaches still marks onGeoCommitted and repairs ONLY region + dirty
    syncPipeMode = "partial_region";
    syncPipeCmds.length = 0;
    geoCommitted = false;
    await syncPostEarnCaches({
      emailKey: "e@example.com",
      adId: AD_1,
      liveClicks: 500,
      updatedBalance: 250,
      atomicViews: 1,
      atomicCap: 1,
      viewerGeo: { country: "NG", region: "NG-LA" },
      onGeoCommitted: () => {
        geoCommitted = true;
      },
    });
    expect(geoCommitted).toBe(true);
    expect(syncAfterCalls.length).toBe(1);
    syncPipeMode = "ok";
    syncPipeCmds.length = 0;
    await syncAfterCalls.shift()!();
    expect(syncPipeCmds).toEqual([
      ["hincrby", resolveGeoBucketKeys(AD_1).regionViewsKey, "NG-LA", 1],
      ["sadd", resolveGeoBucketKeys(AD_1).dirtyKey, AD_1],
    ]);

    // bufferAdCtaClick with viewerGeo pipelines click geo onto the same exec() call
    const { bufferAdCtaClick } = await import("@/lib/admin/marketTelemetryBuffer");
    syncPipeCmds.length = 0;
    let ctaGeoCommitted = false;
    await bufferAdCtaClick(AD_1, "e@example.com", "poll", {
      viewerGeo: { country: "KE", region: "KE-30" },
      onGeoCommitted: () => {
        ctaGeoCommitted = true;
      },
    });
    expect(ctaGeoCommitted).toBe(true);
    expect(syncAfterCalls.length).toBe(0);
    expect(syncPipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:c:${AD_1}`) && c[2] === "KE")).toBe(true);
    expect(syncPipeCmds.some((c) => c[0] === "hincrby" && String(c[1]).includes(`:rc:${AD_1}`) && c[2] === "KE-30")).toBe(true);
    // 3-arg call omits geo commands cleanly
    syncPipeCmds.length = 0;
    await bufferAdCtaClick(AD_1, "e@example.com", "share");
    expect(syncPipeCmds.some((c) => String(c[1]).includes(":c:"))).toBe(false);

    // Static guard: claimProcessor keeps bufferAdImpression(adId) 1-arg and folds geo into syncPostEarnCaches; pollVoteHelpers folds geo into bufferAdCtaClick
    const claimSrc = fs.readFileSync(path.join(process.cwd(), "lib/earn/claimProcessor.ts"), "utf8");
    expect(claimSrc).toContain("bufferAdImpression(adId).catch");
    expect(claimSrc).toContain("viewerGeo: earnViewerGeo");
    expect(claimSrc).toContain("onGeoCommitted: () => {");
    const pollSrc = fs.readFileSync(path.join(process.cwd(), "app/api/campaigns/poll/vote/pollVoteHelpers.ts"), "utf8");
    expect(pollSrc).toContain('bufferAdCtaClick(adId, emailLower, "poll", {');
    expect(pollSrc).toContain("onGeoCommitted: () => {");
  });

  it("reconciles click geo before returning 503 CLICK_TELEMETRY_UNAVAILABLE when increment_ad_clicks_bulk committed but record_ad_cta_click_atomic failed", async () => {
    const localBufShards = {
      computeBufferShardIndexEdge: () => 0,
      getRedisBufferShardCountEdge: () => 1,
      parseRedisBufferShardCountEdge: () => 1,
      resolveBufferShardKeyEdge: (k: string) => k,
    };
    const clickEdgeCalls: Array<Array<Array<string | number>>> = [];
    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const clickRlMock = {
      checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
      releaseEdgeLocalRateLimit: () => {},
      isUpstashQuotaCircuitOpen: () => false,
      upstashPipeline: async (cmds: Array<Array<string | number>>) => {
        clickEdgeCalls.push(cmds);
        // Force !bufferedInRedis on the click buffer pipeline (cmd 0..2 error)
        // while country NG + dirty succeed and region NG-LA fails.
        if (cmds.some((c) => String(c[1] || "").includes("buffer:{clicks_website}"))) {
          return cmds.map((c) => {
            const k = String(c[1] || "");
            if (k.includes(`:rc:${AD_1}`)) return { error: "WRONGTYPE region" };
            if (k.includes(`:c:${AD_1}`)) return { result: 1 };
            if (k.includes(":dirty")) return { result: 1 };
            return { error: "READONLY" };
          });
        }
        return cmds.map(() => ({ result: "OK" }));
      },
    };
    const clickEdgeGeo = loadEdgeSharedModule("supabase/functions/_shared/geoDistribution.ts", {
      "./bufferShards.ts": localBufShards,
      "./rateLimit.ts": clickRlMock,
    });
    const prevDeno = (globalThis as any).Deno;
    (globalThis as any).Deno = {
      env: {
        get: (k: string) =>
          k === "UPSTASH_REDIS_REST_URL"
            ? "https://fake-upstash"
            : k === "UPSTASH_REDIS_REST_TOKEN"
            ? "tok"
            : k === "DENO_ENV"
            ? "test"
            : undefined,
      },
    };
    try {
      const edgeMod = loadEdgeSharedModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        "../_shared/bufferShards.ts": localBufShards,
        "../_shared/geoDistribution.ts": clickEdgeGeo,
        "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
        "../_shared/cors.ts": {
          errorResponse: (m: string, s = 400, extra?: Record<string, unknown>) =>
            new Response(JSON.stringify({ error: m, ...(extra || {}) }), { status: s }),
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
        },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": clickRlMock,
        "../_shared/telemetryReplay.ts": { buildEdgeTelemetryReplayKeys: async () => ({ primary: "p", coarse: "c" }) },
        "../_shared/userIdResolver.ts": { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => null },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }) },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, unavailable: false, limit: 2, count: 1, resetInSeconds: 3600 }),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: async () => 1,
          evictExhaustedAdCachesEdge: async () => {},
          finalizeSeenUserProgress: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
          handleRecordHighlightImpression: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
          releaseCampaignBudgetSlotEdge: async () => {},
          reserveCampaignBudgetSlotEdge: async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }),
          tryBufferEdgeUserClickProgress: async () => null,
          tryBurnSeenFeedProgressWithStatus: async () => "ok",
          verifySignedFeedTokenEdge: async () => ({ ok: true, token: "tok", nowMs: Date.now(), tokenScope: "feed" }),
        },
      });
      const resp = await edgeMod.handleRecordClick(
        {
          rpc: async (fn: string, params: Record<string, unknown>) => {
            rpcCalls.push({ fn, params });
            if (fn === "increment_ad_clicks_bulk") return { data: { success: true }, error: null };
            if (fn === "record_ad_cta_click_atomic") return { data: null, error: { message: "cta down" } };
            return { data: null, error: null };
          },
          from: (tbl: string) => {
            const chain: any = {
              select: () => chain,
              eq: () => chain,
              in: () => chain,
              delete: () => chain,
              maybeSingle: async () =>
                tbl === "addsactive"
                  ? {
                      data: {
                        id: AD_1,
                        ad_type: "Standard",
                        user_email: "owner@example.com",
                        impressions: 100,
                        impression_count: 10,
                        cost_per_impression: 10,
                        user_frequency_cap: 1,
                      },
                      error: null,
                    }
                  : { data: null, error: null },
            };
            return chain;
          },
        },
        "v@example.com",
        { adId: AD_1, clickType: "website", telemetry: [{ x: 1, y: 2, t: 10 }] },
        new Request("https://example.com/campaigns-action", {
          method: "POST",
          headers: { "cf-ipcountry": "NG", "cf-region-code": "LA" },
        })
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(resp.status).toBe(503);
      const body = await resp.json();
      expect(body.code).toBe("CLICK_TELEMETRY_UNAVAILABLE");
      expect(rpcCalls.some((c) => c.fn === "increment_ad_clicks_bulk")).toBe(true);
      expect(rpcCalls.some((c) => c.fn === "record_ad_cta_click_atomic")).toBe(true);
      // Must reconcile ONLY missing region + dirty (never double-count succeeded country NG)
      const retryBatch = clickEdgeCalls.find(
        (batch) =>
          batch.length === 2 &&
          batch[0][0] === "HINCRBY" &&
          batch[0][1] === clickEdgeGeo.resolveGeoBucketKeysEdge(AD_1).regionClicksKey &&
          batch[0][2] === "NG-LA" &&
          batch[0][3] === 1 &&
          batch[1][0] === "SADD"
      );
      expect(retryBatch).toBeTruthy();
      expect(
        clickEdgeCalls.filter((batch) =>
          batch.some((c) => c[0] === "HINCRBY" && c[1] === clickEdgeGeo.resolveGeoBucketKeysEdge(AD_1).clicksKey && c[2] === "NG")
        ).length
      ).toBe(1);
    } finally {
      if (prevDeno === undefined) delete (globalThis as any).Deno;
      else (globalThis as any).Deno = prevDeno;
    }
  });
});
