import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NEW_SIGNUP_WINDOW_DAYS } from "../ads/deliveryControl";

function loadEdgeModule(
  relPath: string,
  mocks: Record<string, Record<string, unknown>> = {}
): Record<string, any> {
  const fullPath = path.join(process.cwd(), relPath);
  const source = fs.readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: fullPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const modExports: Record<string, unknown> = {};
  const modObj = { exports: modExports };
  const customRequire = (specifier: string) => {
    if (Object.prototype.hasOwnProperty.call(mocks, specifier)) {
      return mocks[specifier];
    }
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };
  const fn = new Function("require", "module", "exports", outputText);
  fn(customRequire, modObj, modExports);
  return modObj.exports as Record<string, any>;
}

function createFakeRedis() {
  const strings = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const ttls = new Map<string, number>();
  const cmdCounts: Record<string, number> = {};
  const bump = (cmd: string) => {
    cmdCounts[cmd] = (cmdCounts[cmd] || 0) + 1;
  };
  let mgetError: Error | null = null;

  const getSet = (k: string) => {
    let s = sets.get(k);
    if (!s) {
      s = new Set();
      sets.set(k, s);
    }
    return s;
  };

  const client = {
    status: "ready",
    strings,
    sets,
    ttls,
    cmdCounts,
    setMgetError(err: Error | null) {
      mgetError = err;
    },
    resetCounts() {
      for (const k of Object.keys(cmdCounts)) delete cmdCounts[k];
    },
    get: vi.fn(async (k: string) => {
      bump("GET");
      return strings.get(k) ?? null;
    }),
    mget: vi.fn(async (...keys: string[]) => {
      bump("MGET");
      if (mgetError) throw mgetError;
      return keys.map((k) => strings.get(k) ?? null);
    }),
    set: vi.fn(async (k: string, v: string, ...args: any[]) => {
      bump("SET");
      if (args.includes("NX") && strings.has(k)) return null;
      strings.set(k, String(v));
      const exIdx = args.indexOf("EX");
      if (exIdx >= 0) ttls.set(k, Number(args[exIdx + 1]) * 1000);
      const pxIdx = args.indexOf("PX");
      if (pxIdx >= 0) ttls.set(k, Number(args[pxIdx + 1]));
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      bump("DEL");
      let count = 0;
      for (const k of keys) {
        if (strings.delete(k)) count++;
        if (sets.delete(k)) count++;
        ttls.delete(k);
      }
      return count;
    }),
    scard: vi.fn(async (k: string) => {
      bump("SCARD");
      return sets.get(k)?.size ?? 0;
    }),
    sadd: vi.fn(async (k: string, ...members: string[]) => {
      bump("SADD");
      const s = getSet(k);
      let added = 0;
      for (const m of members) {
        if (!s.has(m)) {
          s.add(m);
          added++;
        }
      }
      return added;
    }),
    spop: vi.fn(async (k: string, count = 1) => {
      bump("SPOP");
      const s = sets.get(k);
      if (!s || s.size === 0) return [];
      const out: string[] = [];
      for (const m of Array.from(s)) {
        if (out.length >= count) break;
        s.delete(m);
        out.push(m);
      }
      return out;
    }),
    expire: vi.fn(async (k: string, sec: number) => {
      bump("EXPIRE");
      ttls.set(k, sec * 1000);
      return 1;
    }),
    eval: vi.fn(async (_lua: string, _numKeys: number, key: string, owner: string) => {
      bump("EVAL");
      if (strings.get(key) === owner) {
        strings.delete(key);
        return 1;
      }
      return 0;
    }),
    pipeline: vi.fn(() => {
      bump("PIPELINE");
      const ops: Array<() => Promise<unknown>> = [];
      const pipe = {
        get: (k: string) => {
          ops.push(() => client.get(k));
          return pipe;
        },
        sadd: (k: string, ...members: string[]) => {
          ops.push(() => client.sadd(k, ...members));
          return pipe;
        },
        expire: (k: string, sec: number) => {
          ops.push(() => client.expire(k, sec));
          return pipe;
        },
        exec: async () => {
          const out: Array<[null, unknown]> = [];
          for (const op of ops) {
            out.push([null, await op()]);
          }
          return out;
        },
      };
      return pipe;
    }),
  };

  return client;
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

describe("New Signup Supply Hot Path (Zero-DB Feed + Batched MGET + SWR + Background Refresher)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T22:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("makes 0 DB RPCs on cold miss, 0 Redis calls when empty, 1 single MGET for N ads, SWR on stale L1, and throttles dirty enqueues", async () => {
    const fakeRedis = createFakeRedis();
    let degraded = false;

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => !degraded,
      isRedisDegradedOrCooldown: () => degraded,
    }));

    const {
      NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY,
      getAdNewSignupCacheKey,
      loadEligibleNewSignupCountsByAdIds,
      loadRecentNewSignupCount,
      resetNewSignupSupplyCachesForTest,
    } = await import("../ads/newSignupSupply");
    resetNewSignupSupplyCachesForTest();

    const rpcSpy = vi.fn(async () => ({ data: 99, error: null }));
    const fakeDb = { rpc: rpcSpy };

    // 1. Empty ads array -> 0 Redis calls, 0 DB calls
    expect(await loadEligibleNewSignupCountsByAdIds([], fakeDb)).toEqual({});
    expect(fakeRedis.cmdCounts).toEqual({});
    expect(rpcSpy).not.toHaveBeenCalled();

    // 2. Cold L1 + cold Redis miss for 4 ads -> 1 single MGET, 0 GETs, 0 DB RPCs, 1 batched SADD enqueue
    const ads = [
      { id: "ad-1", country: "Nigeria" },
      { id: "ad-2", country: "Nigeria" },
      { id: "ad-3", country: "Ghana" },
      { id: "ad-4", country: "Kenya" },
    ];
    const missRes = await loadEligibleNewSignupCountsByAdIds(ads, fakeDb);
    await Promise.resolve();
    expect(missRes).toEqual({
      "ad-1": null,
      "ad-2": null,
      "ad-3": null,
      "ad-4": null,
    });
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(fakeRedis.cmdCounts.MGET).toBe(1);
    expect(fakeRedis.cmdCounts.GET || 0).toBe(0);
    expect(fakeRedis.cmdCounts.SADD).toBe(1);
    expect(Array.from(fakeRedis.sets.get(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY) || [])).toEqual([
      "ad-1",
      "ad-2",
      "ad-3",
      "ad-4",
    ]);

    // 3. Thundering herd: 50 concurrent calls for ad-1 inside 60s enqueue cooldown -> 0 extra SADD!
    for (let i = 0; i < 50; i++) {
      await loadEligibleNewSignupCountsByAdIds([{ id: "ad-1" }], fakeDb);
    }
    await Promise.resolve();
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(fakeRedis.cmdCounts.SADD).toBe(1);

    // 4. Populate Redis with fresh envelope (0 explicitly cached!) and legacy numeric string
    const now = Date.now();
    fakeRedis.strings.set(
      getAdNewSignupCacheKey("ad-1"),
      JSON.stringify({ c: 0, f: now + 300_000 })
    );
    fakeRedis.strings.set(getAdNewSignupCacheKey("ad-2"), "17");
    fakeRedis.strings.set(
      getAdNewSignupCacheKey("ad-3"),
      JSON.stringify({ c: 9, f: now - 10_000 }) // stale Redis envelope -> still returned via SWR + queued
    );
    fakeRedis.resetCounts();

    const warmRes = await loadEligibleNewSignupCountsByAdIds(
      [{ id: "ad-1" }, { id: "ad-2" }, { id: "ad-3" }],
      fakeDb
    );
    expect(warmRes).toEqual({
      "ad-1": 0,
      "ad-2": 17,
      "ad-3": 9,
    });
    expect(fakeRedis.cmdCounts.MGET).toBe(1);
    expect(fakeRedis.cmdCounts.GET || 0).toBe(0);
    expect(rpcSpy).not.toHaveBeenCalled();

    // 5. Fresh L1 hit -> 0 Redis calls
    fakeRedis.resetCounts();
    const l1Res = await loadEligibleNewSignupCountsByAdIds(
      [{ id: "ad-1" }, { id: "ad-2" }],
      fakeDb
    );
    expect(l1Res).toEqual({ "ad-1": 0, "ad-2": 17 });
    expect(fakeRedis.cmdCounts).toEqual({});

    // 6. Stale L1 hit (advance 65s past 45s L1 fresh TTL, inside 10m SWR window) -> immediate return + 0 MGET
    vi.advanceTimersByTime(65_000);
    fakeRedis.resetCounts();
    const swrRes = await loadEligibleNewSignupCountsByAdIds([{ id: "ad-2" }], fakeDb);
    await Promise.resolve();
    expect(swrRes).toEqual({ "ad-2": 17 });
    expect(fakeRedis.cmdCounts.MGET || 0).toBe(0);
    expect(fakeRedis.cmdCounts.SADD).toBe(1);
    expect(rpcSpy).not.toHaveBeenCalled();

    // 7. Degraded Redis -> 0 Redis reads/writes, 0 DB RPCs
    degraded = true;
    fakeRedis.resetCounts();
    const degradedRes = await loadEligibleNewSignupCountsByAdIds([{ id: "ad-cold-deg" }], fakeDb);
    expect(degradedRes).toEqual({ "ad-cold-deg": null });
    expect(fakeRedis.cmdCounts).toEqual({});
    expect(rpcSpy).not.toHaveBeenCalled();

    // 8. loadRecentNewSignupCount also never calls DB RPC on cold miss
    degraded = false;
    fakeRedis.resetCounts();
    expect(await loadRecentNewSignupCount("Nigeria", fakeDb)).toBeNull();
    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it("falls back cleanly from MGET to single-key GET pipeline on Redis Cluster CROSSSLOT error", async () => {
    const fakeRedis = createFakeRedis();
    fakeRedis.setMgetError(new Error("CROSSSLOT Keys in request don't hash to the same slot"));
    fakeRedis.strings.set(`new_signups:ad:slot-a:${NEW_SIGNUP_WINDOW_DAYS}d`, "12");
    fakeRedis.strings.set(`new_signups:ad:slot-b:${NEW_SIGNUP_WINDOW_DAYS}d`, JSON.stringify({ c: 0, f: Date.now() + 60_000 }));

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));

    const { loadEligibleNewSignupCountsByAdIds, resetNewSignupSupplyCachesForTest } = await import(
      "../ads/newSignupSupply"
    );
    resetNewSignupSupplyCachesForTest();

    const first = await loadEligibleNewSignupCountsByAdIds([{ id: "slot-a" }, { id: "slot-b" }]);
    expect(first).toEqual({ "slot-a": 12, "slot-b": 0 });
    expect(fakeRedis.cmdCounts.MGET).toBe(1);
    expect(fakeRedis.cmdCounts.PIPELINE).toBe(1);
    expect(fakeRedis.cmdCounts.GET).toBe(2);

    // Subsequent miss skips failing MGET and goes straight to single-key GET pipeline
    fakeRedis.resetCounts();
    fakeRedis.strings.set(`new_signups:ad:slot-c:${NEW_SIGNUP_WINDOW_DAYS}d`, "33");
    const second = await loadEligibleNewSignupCountsByAdIds([{ id: "slot-c" }]);
    expect(second).toEqual({ "slot-c": 33 });
    expect(fakeRedis.cmdCounts.MGET || 0).toBe(0);
    expect(fakeRedis.cmdCounts.PIPELINE).toBe(1);
  });

  it("evicts oldest entries from bounded L1 cache at 5,000 max cap", async () => {
    const fakeRedis = createFakeRedis();
    const now = Date.now();
    for (let i = 0; i < 5001; i++) {
      fakeRedis.strings.set(
        `new_signups:ad:cap-${i}:${NEW_SIGNUP_WINDOW_DAYS}d`,
        JSON.stringify({ c: i % 10, f: now + 300_000 })
      );
    }

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));

    const { loadEligibleNewSignupCountsByAdIds, resetNewSignupSupplyCachesForTest } = await import(
      "../ads/newSignupSupply"
    );
    resetNewSignupSupplyCachesForTest();

    for (let start = 0; start < 5001; start += 50) {
      const batch = [];
      for (let i = start; i < Math.min(5001, start + 50); i++) {
        batch.push({ id: `cap-${i}` });
      }
      await loadEligibleNewSignupCountsByAdIds(batch);
    }

    // cap-0 should have been evicted; reading it hits Redis MGET again
    fakeRedis.resetCounts();
    await loadEligibleNewSignupCountsByAdIds([{ id: "cap-0" }]);
    expect(fakeRedis.cmdCounts.MGET).toBe(1);

    // cap-5000 should still be in L1 -> 0 Redis calls
    fakeRedis.resetCounts();
    await loadEligibleNewSignupCountsByAdIds([{ id: "cap-5000" }]);
    expect(fakeRedis.cmdCounts).toEqual({});
  });

  it("refreshDirtyNewSignupSupplyCache handles idle/degraded Redis with 0 DB burn, caches 0 explicitly, coalesces singleflight, and falls back pre-migration", async () => {
    const fakeRedis = createFakeRedis();
    let degraded = false;

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => !degraded,
      isRedisDegradedOrCooldown: () => degraded,
    }));

    const {
      NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY,
      getAdNewSignupCacheKey,
      refreshDirtyNewSignupSupplyCache,
      warmNewSignupSupplyForAd,
      resetNewSignupSupplyCachesForTest,
    } = await import("../ads/newSignupSupply");
    resetNewSignupSupplyCachesForTest();

    const rpcSpy = vi.fn();
    const fromSpy = vi.fn();
    const fakeDb = { rpc: rpcSpy, from: fromSpy };

    // 1. Degraded Redis -> 0 Redis calls, 0 DB calls
    degraded = true;
    const degRes = await refreshDirtyNewSignupSupplyCache(fakeDb);
    expect(degRes.skipped).toBe(true);
    expect(degRes.reason).toBe("redis_unavailable");
    expect(fakeRedis.cmdCounts).toEqual({});
    expect(rpcSpy).not.toHaveBeenCalled();

    // 2. Empty dirty set & no proactive sweep -> 1 SCARD, 0 DB calls
    degraded = false;
    fakeRedis.resetCounts();
    const idleRes = await refreshDirtyNewSignupSupplyCache(fakeDb, {
      includeProactiveActive: false,
    });
    expect(idleRes.skipped).toBe(true);
    expect(idleRes.reason).toBe("idle");
    expect(fakeRedis.cmdCounts.SCARD).toBe(1);
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(fromSpy).not.toHaveBeenCalled();

    // 3. Drains dirty set, skips paused/disabled ads, caches 0 explicitly for exhausted niche
    fakeRedis.sets.set(
      NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY,
      new Set(["ad-empty-niche", "ad-paused", "ad-smart-on"])
    );
    fromSpy.mockReturnValueOnce({
      select: () => ({
        in: () => ({
          limit: async () => ({
            data: [
              {
                id: "ad-empty-niche",
                country: "Nigeria",
                allow_new_signups: true,
                allow_smart_broadening: false,
                completed_at: null,
                is_paused: false,
              },
              {
                id: "ad-paused",
                country: "Nigeria",
                allow_new_signups: true,
                allow_smart_broadening: false,
                completed_at: null,
                is_paused: true,
              },
              {
                id: "ad-smart-on",
                country: "Nigeria",
                allow_new_signups: true,
                allow_smart_broadening: true,
                completed_at: null,
                is_paused: false,
              },
            ],
            error: null,
          }),
        }),
      }),
    });
    rpcSpy.mockResolvedValueOnce({ data: 0, error: null });

    const drainRes = await refreshDirtyNewSignupSupplyCache(fakeDb, {
      maxAds: 50,
      includeProactiveActive: false,
    });
    expect(drainRes.dirtyDrained).toBe(3);
    expect(drainRes.skippedActiveCheck).toBe(2);
    expect(drainRes.refreshed).toBe(1);
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(rpcSpy).toHaveBeenCalledWith("count_eligible_new_signups_for_ad", {
      p_ad_id: "ad-empty-niche",
      p_window_days: NEW_SIGNUP_WINDOW_DAYS,
      p_cap: 500,
    });
    const storedRaw = fakeRedis.strings.get(getAdNewSignupCacheKey("ad-empty-niche"));
    expect(storedRaw).toBeDefined();
    expect(JSON.parse(storedRaw!)).toMatchObject({ c: 0 });
    expect(fakeRedis.ttls.get(getAdNewSignupCacheKey("ad-empty-niche"))).toBe(900_000);

    // 4. Singleflight coalescing for concurrent warmNewSignupSupplyForAd calls
    let resolveRpc!: (v: unknown) => void;
    rpcSpy.mockClear();
    rpcSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        })
    );
    const p1 = warmNewSignupSupplyForAd({ id: "ad-sf-1" }, fakeDb);
    const p2 = warmNewSignupSupplyForAd({ id: "ad-sf-1" }, fakeDb);
    await Promise.resolve();
    await Promise.resolve();
    resolveRpc({ data: 27, error: null });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(27);
    expect(r2).toBe(27);
    expect(rpcSpy).toHaveBeenCalledTimes(1);

    // 5. Distributed per-ad lock held by another worker skips duplicate RPC
    rpcSpy.mockClear();
    fakeRedis.strings.set("lock:{ns_supply}:refresh:ad-locked", "other-worker");
    const lockedOut = await warmNewSignupSupplyForAd({ id: "ad-locked" }, fakeDb);
    expect(lockedOut).toBeNull();
    expect(rpcSpy).not.toHaveBeenCalled();

    // 6. Pre-migration fallback: 42883 on count_eligible_new_signups_for_ad shares count_recent_new_signups by country
    rpcSpy.mockClear();
    fakeRedis.sets.set(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY, new Set(["ad-fb-1", "ad-fb-2"]));
    fromSpy.mockReturnValueOnce({
      select: () => ({
        in: () => ({
          limit: async () => ({
            data: [
              {
                id: "ad-fb-1",
                country: "Ghana",
                allow_new_signups: true,
                allow_smart_broadening: false,
                completed_at: null,
                is_paused: false,
              },
              {
                id: "ad-fb-2",
                country: "Ghana",
                allow_new_signups: true,
                allow_smart_broadening: false,
                completed_at: null,
                is_paused: false,
              },
            ],
            error: null,
          }),
        }),
      }),
    });
    rpcSpy.mockImplementation(async (name: string) => {
      if (name === "count_eligible_new_signups_for_ad") {
        return {
          data: null,
          error: { code: "42883", message: "function count_eligible_new_signups_for_ad does not exist" },
        };
      }
      if (name === "count_recent_new_signups") {
        return { data: 14, error: null };
      }
      return { data: null, error: null };
    });

    const fbRes = await refreshDirtyNewSignupSupplyCache(fakeDb, {
      includeProactiveActive: false,
    });
    expect(fbRes.missingRpcFallback).toBe(true);
    expect(fbRes.refreshed).toBe(2);
    // Country fallback RPC only called ONCE for both Ghana ads in the batch
    expect(
      rpcSpy.mock.calls.filter((c) => c[0] === "count_recent_new_signups")
    ).toHaveLength(1);
    expect(JSON.parse(fakeRedis.strings.get(getAdNewSignupCacheKey("ad-fb-1"))!)).toMatchObject({ c: 14 });
    expect(JSON.parse(fakeRedis.strings.get(getAdNewSignupCacheKey("ad-fb-2"))!)).toMatchObject({ c: 14 });

    // 7. Multi-pod dedupe: dirty ad already fresh in Redis (>60s remaining) skips DB RPC
    rpcSpy.mockClear();
    fromSpy.mockClear();
    fakeRedis.sets.set(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY, new Set(["ad-fb-1"]));
    const dedupedRes = await refreshDirtyNewSignupSupplyCache(fakeDb, {
      includeProactiveActive: false,
    });
    expect(dedupedRes.dirtyDrained).toBe(1);
    expect(dedupedRes.refreshed).toBe(0);
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(fromSpy).not.toHaveBeenCalled();

    // 8. Proactive sweep skips already-fresh Redis keys (0 RPCs for warm ads)
    rpcSpy.mockClear();
    fromSpy.mockReturnValueOnce({
      select: () => ({
        eq: () => ({
          eq: () => ({
            is: () => ({
              or: () => ({
                order: () => ({
                  limit: async () => ({
                    data: [
                      {
                        id: "ad-fb-1",
                        country: "Ghana",
                        allow_new_signups: true,
                        allow_smart_broadening: false,
                      },
                    ],
                    error: null,
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    });
    const proRes = await refreshDirtyNewSignupSupplyCache(fakeDb, {
      includeProactiveActive: true,
    });
    expect(proRes.proactiveScanned).toBe(0);
    expect(rpcSpy).not.toHaveBeenCalled();

    // 9. Next idle tick within 4m local proactive cooldown sends ONLY 1 SCARD (0 SET NX)
    fakeRedis.resetCounts();
    const idleCooldownRes = await refreshDirtyNewSignupSupplyCache(fakeDb, {
      includeProactiveActive: true,
    });
    expect(idleCooldownRes.skipped).toBe(true);
    expect(idleCooldownRes.reason).toBe("idle");
    expect(fakeRedis.cmdCounts.SCARD).toBe(1);
    expect(fakeRedis.cmdCounts.SET || 0).toBe(0);

    // 10. Pre-migration missing-column fallback in loadDirtyAdsMetadata preserves country/targeting_all
    resetNewSignupSupplyCachesForTest();
    rpcSpy.mockClear();
    fakeRedis.strings.clear();
    fakeRedis.sets.set(NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY, new Set(["ad-premig-ke"]));
    let selectCallIdx = 0;
    fromSpy.mockImplementation(() => ({
      select: () => ({
        in: () => ({
          limit: async () => {
            selectCallIdx += 1;
            if (selectCallIdx === 1) {
              return {
                data: null,
                error: { code: "42703", message: 'column "allow_new_signups" does not exist' },
              };
            }
            return {
              data: [
                {
                  id: "ad-premig-ke",
                  country: "Kenya",
                  targeting_all: false,
                  completed_at: null,
                  is_paused: false,
                },
              ],
              error: null,
            };
          },
        }),
      }),
    }));
    rpcSpy.mockImplementation(async (name: string) => {
      if (name === "count_eligible_new_signups_for_ad") {
        return {
          data: null,
          error: { code: "42883", message: "function count_eligible_new_signups_for_ad does not exist" },
        };
      }
      if (name === "count_recent_new_signups") {
        return { data: 21, error: null };
      }
      return { data: null, error: null };
    });
    const premigRes = await refreshDirtyNewSignupSupplyCache(fakeDb, {
      includeProactiveActive: false,
    });
    expect(premigRes.refreshed).toBe(1);
    expect(rpcSpy).toHaveBeenCalledWith("count_recent_new_signups", {
      p_country: "kenya",
      p_window_days: NEW_SIGNUP_WINDOW_DAYS,
      p_cap: 500,
    });
  });

  it("Edge loadEligibleNewSignupCountsByAdIdsEdge uses 1 batched pipeline MGET, handles CROSSSLOT, throttles enqueues, and makes 0 DB RPCs", async () => {
    const fetchCalls: Array<{ url: string; commands: unknown }> = [];
    let simulateCrossslot = false;
    const redisStore = new Map<string, string>();
    const dirtySet = new Set<string>();

    const envMap: Record<string, string> = {
      UPSTASH_REDIS_REST_URL: "https://fake-upstash.local",
      UPSTASH_REDIS_REST_TOKEN: "test-token",
    };
    vi.stubGlobal("Deno", { env: { get: (k: string) => envMap[k] } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const commands = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        fetchCalls.push({ url, commands });
        const results = commands.map((cmd) => {
          const op = String(cmd[0]).toUpperCase();
          if (op === "MGET") {
            if (simulateCrossslot) {
              return { error: "CROSSSLOT Keys in request don't hash to the same slot" };
            }
            return {
              result: cmd.slice(1).map((k) => redisStore.get(String(k)) ?? null),
            };
          }
          if (op === "GET") {
            return { result: redisStore.get(String(cmd[1])) ?? null };
          }
          if (op === "SET") {
            redisStore.set(String(cmd[1]), String(cmd[2]));
            return { result: "OK" };
          }
          if (op === "SADD") {
            for (const m of cmd.slice(2)) dirtySet.add(String(m));
            return { result: cmd.length - 2 };
          }
          if (op === "EXPIRE") {
            return { result: 1 };
          }
          return { result: null };
        });
        return new Response(JSON.stringify(results), { status: 200 });
      })
    );

    const rateLimitMod = loadEdgeModule("supabase/functions/_shared/rateLimit.ts");
    const deliveryControlMod = loadEdgeModule("supabase/functions/_shared/deliveryControl.ts");
    const edgeSupply = loadEdgeModule("supabase/functions/_shared/newSignupSupply.ts", {
      "./rateLimit.ts": rateLimitMod,
      "./deliveryControl.ts": deliveryControlMod,
    });
    const {
      loadEligibleNewSignupCountsByAdIdsEdge,
      warmNewSignupSupplyForAdEdge,
      resetNewSignupSupplyCachesEdgeForTest,
    } = edgeSupply;
    resetNewSignupSupplyCachesEdgeForTest();

    // 1. Cold miss on 3 ads -> 1 MGET pipeline + 1 SADD/EXPIRE pipeline, 0 individual GETs
    const miss = await loadEligibleNewSignupCountsByAdIdsEdge([
      { id: "e1" },
      { id: "e2" },
      { id: "e3" },
    ]);
    await Promise.resolve();
    expect(miss).toEqual({ e1: null, e2: null, e3: null });
    expect(fetchCalls).toHaveLength(2);
    expect((fetchCalls[0].commands as string[][])[0][0]).toBe("MGET");
    expect((fetchCalls[1].commands as string[][])[0][0]).toBe("SADD");
    expect(Array.from(dirtySet)).toEqual(["e1", "e2", "e3"]);

    // 2. Repeated miss inside cooldown -> 0 extra SADD pipelines
    fetchCalls.length = 0;
    await loadEligibleNewSignupCountsByAdIdsEdge([{ id: "e1" }]);
    await Promise.resolve();
    expect(fetchCalls).toHaveLength(1);
    expect((fetchCalls[0].commands as string[][])[0][0]).toBe("MGET");

    // 3. CROSSSLOT fallback -> single batched GET pipeline
    fetchCalls.length = 0;
    simulateCrossslot = true;
    redisStore.set(`new_signups:ad:e4:${NEW_SIGNUP_WINDOW_DAYS}d`, JSON.stringify({ c: 8, f: Date.now() + 60_000 }));
    redisStore.set(`new_signups:ad:e5:${NEW_SIGNUP_WINDOW_DAYS}d`, "0");
    const crossRes = await loadEligibleNewSignupCountsByAdIdsEdge([{ id: "e4" }, { id: "e5" }]);
    expect(crossRes).toEqual({ e4: 8, e5: 0 });
    expect(fetchCalls).toHaveLength(2);
    expect((fetchCalls[0].commands as string[][])[0][0]).toBe("MGET");
    expect((fetchCalls[1].commands as string[][]).map((c) => c[0])).toEqual(["GET", "GET"]);

    // 4. warmNewSignupSupplyForAdEdge caches 0 explicitly and warms isolate L1
    const edgeRpc = vi.fn(async () => ({ data: 0, error: null }));
    const warmed = await warmNewSignupSupplyForAdEdge({ id: "e6" }, { rpc: edgeRpc });
    expect(warmed).toBe(0);
    fetchCalls.length = 0;
    expect(await loadEligibleNewSignupCountsByAdIdsEdge([{ id: "e6" }])).toEqual({ e6: 0 });
    expect(fetchCalls).toHaveLength(0);
  });

  it("enforces zero hot-path RPCs, background scheduling, and index-backed SQL across Web, Edge, and migrations", () => {
    const resolverSrc = readRepoFile("app/api/feed/feedCandidateResolver.ts");
    expect(resolverSrc).not.toContain("loadEligibleNewSignupCountsByAdIds(newSignupOnlyAds, supabaseReadOnly)");
    expect(resolverSrc).not.toContain("loadEligibleNewSignupCountsByAdIds(coldNewSignupOnlyAds, supabaseReadOnly)");
    expect(resolverSrc).toContain("computeCampaignBroadeningPlan(a, nowMs).broadeningStage === 1");

    const edgeFeedSrc = readRepoFile("supabase/functions/campaigns-action/feedAds.ts");
    expect(edgeFeedSrc).toContain("loadEligibleNewSignupCountsByAdIdsEdge");
    expect(edgeFeedSrc).not.toContain('rpc("count_eligible_new_signups_for_ad"');
    expect(edgeFeedSrc).not.toContain('rpc("count_recent_new_signups"');
    expect(edgeFeedSrc).toContain("computeCampaignBroadeningPlanEdge(ad, nowMs).broadeningStage === 1");

    const lifecycleSrc = readRepoFile("lib/workers/lifecycle.ts");
    expect(lifecycleSrc).toContain("export async function refreshPendingNewSignupSupplyCache");
    expect(lifecycleSrc).toContain('runWithDistributedFlushLock("new_signup_supply"');
    expect(lifecycleSrc).toMatch(/if\s*\(isRedisAvailableForBookmarkDrain\(\)\)\s*\{\s*runWithDistributedFlushLock\("new_signup_supply"/);

    const cronOrchSrc = readRepoFile("lib/services/cronOrchestrator.ts");
    expect(cronOrchSrc).toContain('"new-signup-supply"');
    expect(cronOrchSrc).toContain('jobRes.reason !== "idle"');

    const deliveryRouteSrc = readRepoFile("app/api/campaigns/delivery-control/route.ts");
    expect(deliveryRouteSrc).toContain("after(runWarmup)");
    expect(deliveryRouteSrc).toContain("if (count === null)");

    const rolloverCronSrc = readRepoFile("app/api/cron/process-rollover/route.ts");
    expect(rolloverCronSrc).toContain("refreshDirtyNewSignupSupplyCache");

    const mig03 = readRepoFile("supabase/migrations/20261229000300_ad_delivery_control_and_new_signups.sql");
    expect(mig03).toContain("SET statement_timeout = '2s'");
    expect(mig03).toContain("AND lower(ai.user_email) = lower(btrim(COALESCE(u.email, '')))");
    expect(mig03).toContain("'targeting_all', COALESCE(v_ad.targeting_all, FALSE)");
    expect(mig03).toContain("ELSIF cardinality(v_countries) = 1 THEN");
    expect(mig03).toContain("lower(btrim(COALESCE(u.country, ''))) = v_countries[1]");
    expect(mig03).toContain("lower(btrim(COALESCE(u.country, ''))) = ANY(v_countries)");

    const mig04 = readRepoFile("supabase/migrations/20261229000400_new_signup_supply_concurrent_indexes.sql");
    expect(mig04).not.toMatch(/^\s*BEGIN\s*;/im);
    expect(mig04).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_created_at_desc");
    expect(mig04).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_country_created_at_desc");
    expect(mig04).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_addsactive_new_signup_only");
  });
});
