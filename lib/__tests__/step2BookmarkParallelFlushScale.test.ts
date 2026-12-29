import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  areSameRedisSlot,
  getProcessingBatchKey,
  getProcessingIndexKey,
  getRedisClusterSlot,
} from "@/lib/redis/clusterKeys";

const REPO_ROOT = path.resolve(__dirname, "../..");

function createFakeClusterRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const delCalls: string[][] = [];
  const evalCalls: Array<{ lua: string; keys: string[]; argv: unknown[] }> = [];
  const setCalls: Array<{ key: string; value: string; args: unknown[] }> = [];
  const pipelineExecCount = { value: 0 };

  const getHash = (k: string) => {
    let h = hashes.get(k);
    if (!h) {
      h = new Map();
      hashes.set(k, h);
    }
    return h;
  };
  const getSet = (k: string) => {
    let s = sets.get(k);
    if (!s) {
      s = new Set();
      sets.set(k, s);
    }
    return s;
  };
  const getList = (k: string) => {
    let l = lists.get(k);
    if (!l) {
      l = [];
      lists.set(k, l);
    }
    return l;
  };

  const client = {
    status: "ready",
    kv,
    hashes,
    lists,
    sets,
    delCalls,
    evalCalls,
    setCalls,
    pipelineExecCount,
    get: vi.fn(async (k: string) => kv.get(k) ?? null),
    set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
      setCalls.push({ key: k, value: v, args });
      const hasNx = args.includes("NX");
      if (hasNx && kv.has(k)) {
        return null;
      }
      kv.set(k, String(v));
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      delCalls.push(keys);
      let count = 0;
      for (const k of keys) {
        if (kv.delete(k)) count++;
        if (hashes.delete(k)) count++;
        if (lists.delete(k)) count++;
      }
      return count;
    }),
    llen: vi.fn(async (k: string) => (lists.get(k) || []).length),
    rpush: vi.fn(async (k: string, v: string) => {
      const l = getList(k);
      l.push(String(v));
      return l.length;
    }),
    hset: vi.fn(async (k: string, f: string, v: string) => {
      getHash(k).set(f, String(v));
      return 1;
    }),
    hget: vi.fn(async (k: string, f: string) => hashes.get(k)?.get(f) ?? null),
    hmget: vi.fn(async (k: string, ...fields: string[]) => {
      const h = hashes.get(k);
      return fields.map((f) => h?.get(f) ?? null);
    }),
    expire: vi.fn(async () => 1),
    scard: vi.fn(async (k: string) => sets.get(k)?.size ?? 0),
    sadd: vi.fn(async (k: string, ...members: string[]) => {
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
    srem: vi.fn(async (k: string, ...members: string[]) => {
      const s = sets.get(k);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) {
        if (s.delete(m)) removed++;
      }
      return removed;
    }),
    sscan: vi.fn(async (k: string) => ["0", Array.from(sets.get(k) ?? [])]),
    smembers: vi.fn(async (k: string) => Array.from(sets.get(k) ?? [])),
    exists: vi.fn(async (k: string) => (kv.has(k) || lists.has(k) || hashes.has(k) ? 1 : 0)),
    pipeline: vi.fn(() => {
      const ops: Array<() => [Error | null, unknown]> = [];
      const pipe: any = {
        llen: vi.fn((k: string) => {
          ops.push(() => [null, (lists.get(k) || []).length]);
          return pipe;
        }),
        scard: vi.fn((k: string) => {
          ops.push(() => [null, sets.get(k)?.size ?? 0]);
          return pipe;
        }),
        del: vi.fn((...keys: string[]) => {
          delCalls.push(keys);
          ops.push(() => {
            let count = 0;
            for (const k of keys) {
              if (kv.delete(k)) count++;
              if (hashes.delete(k)) count++;
              if (lists.delete(k)) count++;
            }
            return [null, count];
          });
          return pipe;
        }),
        hset: vi.fn((k: string, f: string, v: string) => {
          ops.push(() => {
            getHash(k).set(f, String(v));
            return [null, 1];
          });
          return pipe;
        }),
        expire: vi.fn(() => {
          ops.push(() => [null, 1]);
          return pipe;
        }),
        hmget: vi.fn((k: string, ...fields: string[]) => {
          ops.push(() => {
            const h = hashes.get(k);
            return [null, fields.map((f) => h?.get(f) ?? null)];
          });
          return pipe;
        }),
        exec: vi.fn(async () => {
          pipelineExecCount.value += 1;
          return ops.map((fn) => fn());
        }),
      };
      return pipe;
    }),
    eval: vi.fn(async (lua: string, numKeys: number, ...rest: any[]) => {
      const keys = rest.slice(0, numKeys) as string[];
      const argv = rest.slice(numKeys);
      evalCalls.push({ lua, keys, argv });

      // Release lock Lua
      if (lua.includes("GET") && lua.includes("DEL") && lua.includes("KEYS[1]")) {
        if (kv.get(keys[0]) === String(argv[0])) {
          kv.delete(keys[0]);
          return 1;
        }
        return 0;
      }

      // Renew lock Lua
      if (lua.includes("PEXPIRE")) {
        return kv.get(keys[0]) === String(argv[0]) ? 1 : 0;
      }

      // Atomic enqueue Lua
      if (lua.includes("QUEUE_FULL")) {
        const [cdKey, shardKey] = keys;
        const [nextCd, _ttl, capStr, packed] = argv;
        const existingCd = kv.get(cdKey);
        if (existingCd) return ["COOLDOWN", existingCd];
        const l = getList(shardKey);
        if (l.length >= Number(capStr)) return ["QUEUE_FULL", String(l.length)];
        kv.set(cdKey, String(nextCd));
        l.push(String(packed));
        return ["OK", String(l.length)];
      }

      // Pop batch to processing Lua
      if (lua.includes("LRANGE") && lua.includes("LTRIM")) {
        const [listKey, processingKey, indexKey] = keys;
        const n = Math.max(0, Number(argv[0] || 1000));
        const src = getList(listKey);
        if (src.length === 0 || n === 0) return [];
        const popped = src.splice(0, n);
        lists.set(processingKey, [...(lists.get(processingKey) || []), ...popped]);
        if (indexKey) getSet(indexKey).add(processingKey);
        return popped;
      }

      // Restore processing list Lua
      if (lua.includes("LPUSH")) {
        const [processingKey, listKey, indexKey] = keys;
        const proc = lists.get(processingKey) || [];
        const dest = getList(listKey);
        if (proc.length > 0) {
          lists.set(listKey, [...proc, ...dest]);
          lists.delete(processingKey);
        }
        if (indexKey) sets.get(indexKey)?.delete(processingKey);
        return true;
      }

      return null;
    }),
  };

  return client;
}

describe("Step 2: Parallel Bookmark Reminder Flush Scaling", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/bookmarks/bookmarkBuffers");
    vi.doUnmock("@/lib/bookmarks/bookmarkCostGuard");
    vi.doUnmock("@/lib/workers/lifecycle");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/clickhouse");
    vi.doUnmock("@/lib/atwBuffer");
    vi.doUnmock("@/lib/impressionBuffer");
    vi.doUnmock("@/lib/queue");
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("co-locates every shard queue, processing key, processing index, cooldown, and flush lock in the same Redis Cluster slot", async () => {
    vi.doMock("@/lib/redis", () => ({
      default: createFakeClusterRedis(),
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

    const buffers = await import("@/lib/bookmarks/bookmarkBuffers");
    const slots = new Set<number>();

    for (let shard = 0; shard < buffers.BOOKMARK_MSG_SHARD_COUNT; shard++) {
      const queueKey = buffers.getBookmarkMsgShardKey(shard);
      const processingKey = getProcessingBatchKey(queueKey, "123_abc");
      const indexKey = getProcessingIndexKey(queueKey);
      const lockKey = buffers.getBookmarkMsgFlushLockKey(shard);

      expect(lockKey).toBe(`lock:{bm_s${shard}}:bm_msg_flush:s${shard}`);
      expect(areSameRedisSlot(queueKey, processingKey, indexKey, lockKey)).toBe(true);
      slots.add(getRedisClusterSlot(queueKey));
    }

    // Legacy queue + processing + index + lock share {bm_legacy}
    const legacyQueue = buffers.REDIS_KEY_BOOKMARK_MSG_QUEUE;
    const legacyProc = getProcessingBatchKey(legacyQueue, "999_xyz");
    const legacyIdx = getProcessingIndexKey(legacyQueue);
    const legacyLock = buffers.getBookmarkMsgFlushLockKey("legacy");
    expect(legacyLock).toBe("lock:{bm_legacy}:bm_msg_flush:legacy");
    expect(areSameRedisSlot(legacyQueue, legacyProc, legacyIdx, legacyLock)).toBe(true);

    // Cooldown key for any adId shares its resolved shard's flush lock slot
    const adId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const shard = buffers.getBookmarkMsgShard(adId);
    expect(
      areSameRedisSlot(
        buffers.getBookmarkMsgCooldownKey(adId),
        buffers.getBookmarkMsgShardKey(shard),
        buffers.getBookmarkMsgFlushLockKey(shard)
      )
    ).toBe(true);

    // Shards distribute across multiple distinct cluster slots
    expect(slots.size).toBeGreaterThan(8);
  });

  it("parses and clamps concurrency, batch, time budget, and lock TTL configs safely", async () => {
    vi.doMock("@/lib/redis", () => ({
      default: createFakeClusterRedis(),
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

    const buffers = await import("@/lib/bookmarks/bookmarkBuffers");

    expect(buffers.getBookmarkMsgFlushConcurrency(undefined)).toBe(6);
    expect(buffers.getBookmarkMsgFlushConcurrency("0")).toBe(1);
    expect(buffers.getBookmarkMsgFlushConcurrency("-4")).toBe(1);
    expect(buffers.getBookmarkMsgFlushConcurrency("8")).toBe(8);
    expect(buffers.getBookmarkMsgFlushConcurrency("16")).toBe(16);
    expect(buffers.getBookmarkMsgFlushConcurrency("64")).toBe(16);
    expect(buffers.getBookmarkMsgFlushConcurrency("abc")).toBe(6);

    expect(buffers.getBookmarkMsgMaxBatchesPerTick(undefined)).toBe(25);
    expect(buffers.getBookmarkMsgMaxBatchesPerTick("0")).toBe(1);
    expect(buffers.getBookmarkMsgMaxBatchesPerTick("50")).toBe(50);
    expect(buffers.getBookmarkMsgMaxBatchesPerTick("999")).toBe(100);

    expect(buffers.getBookmarkMsgFlushTimeBudgetMs(undefined)).toBe(8_000);
    expect(buffers.getBookmarkMsgFlushTimeBudgetMs("100")).toBe(1_000);
    expect(buffers.getBookmarkMsgFlushTimeBudgetMs("15000")).toBe(15_000);
    expect(buffers.getBookmarkMsgFlushTimeBudgetMs("999999")).toBe(20_000);

    expect(buffers.getBookmarkMsgFlushLockTTLMs(8_000)).toBe(30_000);
    expect(buffers.getBookmarkMsgFlushLockTTLMs(18_000)).toBe(41_000);
  });

  it("enforces owner-token Lua release, TTL renewal, and mutual exclusion per shard (while allowing distinct shards in parallel)", async () => {
    vi.useFakeTimers();
    const fakeRedis = createFakeClusterRedis();
    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

    const buffers = await import("@/lib/bookmarks/bookmarkBuffers");
    buffers.resetBookmarkBackpressureLogStateForTest();

    // Pre-held lock owned by another worker prevents acquisition and is never deleted
    const lockKey2 = buffers.getBookmarkMsgFlushLockKey(2);
    fakeRedis.kv.set(lockKey2, "foreign-owner-token");
    const blocked = await buffers.runWithBookmarkMsgShardLock(2, async () => "should-not-run");
    expect(blocked).toEqual({ acquired: false });
    expect(fakeRedis.kv.get(lockKey2)).toBe("foreign-owner-token");

    // Distinct shards run concurrently and renew TTL during long work
    let inFlight = 0;
    let peak = 0;
    const p0 = buffers.runWithBookmarkMsgShardLock(
      0,
      async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 12_000));
        inFlight--;
        return "shard0";
      },
      30_000
    );
    const p1 = buffers.runWithBookmarkMsgShardLock(
      1,
      async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 12_000));
        inFlight--;
        return "shard1";
      },
      30_000
    );
    // Same shard 0 concurrently must be rejected
    const p0Dup = await buffers.runWithBookmarkMsgShardLock(0, async () => "dup");
    expect(p0Dup).toEqual({ acquired: false });

    await vi.advanceTimersByTimeAsync(12_500);
    const [r0, r1] = await Promise.all([p0, p1]);
    expect(r0).toEqual({ acquired: true, value: "shard0", lockLost: false });
    expect(r1).toEqual({ acquired: true, value: "shard1", lockLost: false });
    expect(peak).toBe(2);
    expect(fakeRedis.evalCalls.some((c) => c.lua.includes("PEXPIRE"))).toBe(true);
    expect(fakeRedis.kv.has(buffers.getBookmarkMsgFlushLockKey(0))).toBe(false);
    expect(fakeRedis.kv.has(buffers.getBookmarkMsgFlushLockKey(1))).toBe(false);
  });

  it("caps parallel concurrency, skips empty shards via 1-pipeline probe, and drains legacy queue", async () => {
    const fakeRedis = createFakeClusterRedis();
    const rpcMock = vi.fn(async (_fn: string, params: any) => {
      await new Promise((r) => setTimeout(r, 15));
      return { data: { inserted: params.p_ad_ids.length, skipped: 0 }, error: null };
    });

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));

    const buffers = await import("@/lib/bookmarks/bookmarkBuffers");
    buffers.resetBookmarkBackpressureLogStateForTest();

    const activeTargets: Array<number | "legacy"> = [0, 1, 2, 3, 4, 5, 6, 7, 8, "legacy"];
    const sentAt = new Date("2026-12-28T10:00:00.000Z").toISOString();
    for (const target of activeTargets) {
      const key = buffers.getBookmarkMsgTargetListKey(target);
      fakeRedis.lists.set(key, [
        buffers.packBookmarkQueueEntry({
          adId: `00000000-0000-4000-8000-${String(target === "legacy" ? 999 : target).padStart(12, "0")}`,
          advertiserEmail: "adv@example.com",
          message: `Msg for ${target}.`,
          sentAt,
        }),
      ]);
    }

    let currentActiveLocks = 0;
    let maxConcurrentLocks = 0;
    const origSet = fakeRedis.set.getMockImplementation()!;
    fakeRedis.set.mockImplementation(async (k: string, v: string, ...args: unknown[]) => {
      if (k.includes(":bm_msg_flush:")) {
        currentActiveLocks++;
        maxConcurrentLocks = Math.max(maxConcurrentLocks, currentActiveLocks);
      }
      return origSet(k, v, ...args);
    });
    const origEval = fakeRedis.eval.getMockImplementation()!;
    fakeRedis.eval.mockImplementation(async (lua: string, numKeys: number, ...rest: any[]) => {
      if (lua.includes("GET") && lua.includes("DEL") && String(rest[0]).includes(":bm_msg_flush:")) {
        currentActiveLocks = Math.max(0, currentActiveLocks - 1);
      }
      return origEval(lua, numKeys, ...rest);
    });

    const res = await buffers.flushBookmarkMessageQueueToDB(100, { concurrency: 3 });
    expect(res).toEqual({ flushed: 10, skipped: 0 });
    expect(maxConcurrentLocks).toBeLessThanOrEqual(3);
    expect(maxConcurrentLocks).toBeGreaterThanOrEqual(2);

    // Only the 10 active shards got lock acquisitions (shards 9..15 were skipped!)
    const lockedKeys = fakeRedis.setCalls.map((c) => c.key);
    expect(lockedKeys).toHaveLength(10);
    expect(lockedKeys).toContain(buffers.getBookmarkMsgFlushLockKey("legacy"));
    for (let s = 9; s <= 15; s++) {
      expect(lockedKeys).not.toContain(buffers.getBookmarkMsgFlushLockKey(s));
    }

    // Subsequent idle call does 1 pipeline probe and 0 locks / 0 evals
    fakeRedis.setCalls.length = 0;
    fakeRedis.evalCalls.length = 0;
    const idleRes = await buffers.flushBookmarkMessageQueueToDB(100, { concurrency: 3 });
    expect(idleRes).toEqual({ flushed: 0, skipped: 0 });
    expect(fakeRedis.setCalls).toHaveLength(0);
    expect(fakeRedis.evalCalls).toHaveLength(0);
  });

  it("recovers orphaned processing keys, sorts RPC input deterministically, pipelines ad:detail DEL, and restores on DB error", async () => {
    const fakeRedis = createFakeClusterRedis();
    const rpcCalls: any[] = [];
    let shouldFail = false;

    const rpcMock = vi.fn(async (_fn: string, params: any) => {
      rpcCalls.push(params);
      if (shouldFail) return { data: null, error: { message: "pg down" } };
      return { data: { inserted: params.p_ad_ids.length, skipped: 0 }, error: null };
    });

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));

    const buffers = await import("@/lib/bookmarks/bookmarkBuffers");
    const guard = await import("@/lib/bookmarks/bookmarkCostGuard");
    guard.resetBookmarkGuardsForTest();

    const shard = 3;
    const listKey = buffers.getBookmarkMsgShardKey(shard);
    const indexKey = getProcessingIndexKey(listKey);
    const oldTs = Date.now() - 10 * 60 * 1000;
    const orphanKey = getProcessingBatchKey(listKey, `${oldTs}_dead`);
    const sentAt = "2026-12-28T10:00:00.000Z";
    const idZ = "zzzzzzzz-0000-4000-8000-000000000002";
    const idA = "aaaaaaaa-0000-4000-8000-000000000001";

    // Seed an orphaned processing key + one newer queued item (unsorted order)
    fakeRedis.lists.set(orphanKey, [
      buffers.packBookmarkQueueEntry({ adId: idZ, advertiserEmail: "z@example.com", message: "Orphan Z", sentAt }),
    ]);
    fakeRedis.sets.set(indexKey, new Set([orphanKey]));
    fakeRedis.lists.set(listKey, [
      buffers.packBookmarkQueueEntry({ adId: idA, advertiserEmail: "a@example.com", message: "Fresh A", sentAt }),
    ]);

    const res = await buffers.flushBookmarkMessageShardDetailed(shard, { maxBatchSize: 10, maxBatches: 5 });
    expect(res).toMatchObject({ flushed: 2, skipped: 0, batches: 1, hasMore: false, dbError: false });
    // Deterministic adId ASC sort order
    expect(rpcCalls[0].p_ad_ids).toEqual([idA, idZ]);
    // Orphan key cleaned up
    expect(fakeRedis.lists.has(orphanKey)).toBe(false);
    expect(fakeRedis.sets.get(indexKey)?.size ?? 0).toBe(0);
    // Pipelined ad:detail invalidations (1 pipeline exec, NOT 2 separate del calls)
    expect(fakeRedis.pipelineExecCount.value).toBe(1);

    // DB error path restores items back to the list and flags dbError + hasMore
    fakeRedis.lists.set(listKey, [
      buffers.packBookmarkQueueEntry({ adId: idA, advertiserEmail: "a@example.com", message: "Retry A", sentAt }),
    ]);
    shouldFail = true;
    const failRes = await buffers.flushBookmarkMessageShardDetailed(shard, { maxBatchSize: 10, maxBatches: 5 });
    expect(failRes).toMatchObject({ flushed: 0, batches: 1, dbError: true, hasMore: true });
    expect(fakeRedis.lists.get(listKey)?.length).toBe(1);

    // Open circuit short-circuits flush without popping from Redis
    for (let i = 0; i < 5; i++) guard.recordBookmarkDbFailure(new Error("boom"));
    const evalsBefore = fakeRedis.evalCalls.length;
    const circuitRes = await buffers.flushBookmarkMessageShardDetailed(shard);
    expect(circuitRes).toMatchObject({ flushed: 0, batches: 0, circuitOpen: true });
    expect(fakeRedis.evalCalls.length).toBe(evalsBefore);
  });

  it("emits throttled structured backpressure warnings (75% / 90%) and overflow error (100%)", async () => {
    const fakeRedis = createFakeClusterRedis();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

    const buffers = await import("@/lib/bookmarks/bookmarkBuffers");
    buffers.resetBookmarkBackpressureLogStateForTest();

    expect(buffers.reportBookmarkMsgShardBackpressure(4, 50_000, "enqueue")).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();

    // 75% -> warn
    expect(buffers.reportBookmarkMsgShardBackpressure(4, 75_000, "enqueue")).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warnSpy.mock.calls[0][0]))).toMatchObject({
      level: "warn",
      event: "bookmark_msg_shard_backpressure",
      shard: 4,
      utilizationPct: 75,
    });

    // Repeated call within throttle window does not spam
    expect(buffers.reportBookmarkMsgShardBackpressure(4, 76_000, "enqueue")).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Different shard at 95% -> error
    expect(buffers.reportBookmarkMsgShardBackpressure(5, 95_000, "flush")).toBe(true);
    expect(JSON.parse(String(errSpy.mock.calls[0][0]))).toMatchObject({
      level: "error",
      event: "bookmark_msg_shard_backpressure",
      shard: 5,
      utilizationPct: 95,
    });

    // Shard at 100% -> overflow error
    expect(buffers.reportBookmarkMsgShardBackpressure(6, 100_000, "enqueue")).toBe(true);
    expect(JSON.parse(String(errSpy.mock.calls[1][0]))).toMatchObject({
      level: "error",
      event: "bookmark_msg_shard_overflow",
      shard: 6,
      utilizationPct: 100,
    });
  });

  it("avoids CROSSSLOT multi-key DEL in atomicEnqueueBookmarkSalesMessage non-eval fallback", async () => {
    const fakeRedis = createFakeClusterRedis();
    // Strip eval to force non-eval fallback
    const noEvalRedis = { ...fakeRedis, eval: undefined };

    vi.doMock("@/lib/redis", () => ({
      default: noEvalRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

    const buffers = await import("@/lib/bookmarks/bookmarkBuffers");
    const res = await buffers.atomicEnqueueBookmarkSalesMessage({
      adId: "11111111-2222-4333-8444-555555555555",
      advertiserEmail: "adv@example.com",
      message: "Fallback enqueue ok.",
      sentAt: "2026-12-28T10:00:00.000Z",
      nextAllowedAt: "2026-12-29T10:00:00.000Z",
    });

    expect(res).toEqual({ ok: true, queueDepth: 1 });
    // Every DEL command targets strictly 1 key (zero CROSSSLOT!)
    for (const callKeys of fakeRedis.delCalls) {
      expect(callKeys.length).toBe(1);
    }
  });

  it("runs adaptive idle backoff, fast backlog draining, error backoff, and offline skip in lifecycle.ts", async () => {
    let redisReady = false;
    let circuitOpen = false;
    const mockMetrics = vi.fn();
    const mockDetailedFlush = vi.fn();
    const mockShardLock = vi.fn(async (_shard: any, fn: any) => ({
      acquired: true,
      value: await fn(),
    }));

    vi.doMock("@/lib/redis", () => ({
      default: createFakeClusterRedis(),
      isRedisReady: () => redisReady,
    }));
    vi.doMock("@/lib/bookmarks/bookmarkCostGuard", () => ({
      isBookmarkDbCircuitOpen: () => circuitOpen,
    }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      BOOKMARK_MSG_SHARD_COUNT: 16,
      getBookmarkMsgFlushConcurrency: () => 4,
      getBookmarkMsgFlushTimeBudgetMs: () => 8_000,
      getBookmarkMsgFlushLockTTLMs: () => 30_000,
      getBookmarkMsgFlushLockKey: (s: number | "legacy") =>
        s === "legacy" ? "lock:{bm_legacy}:bm_msg_flush:legacy" : `lock:{bm_s${s}}:bm_msg_flush:s${s}`,
      getBookmarkMsgQueueMetrics: mockMetrics,
      flushBookmarkMessageShardDetailed: mockDetailedFlush,
      flushBookmarkMessageShardToDB: vi.fn(),
      flushBookmarkMessageQueueToDB: vi.fn(async () => ({ flushed: 0, skipped: 0 })),
      flushBookmarkStateBuffersToDB: vi.fn(async () => ({})),
      runWithBookmarkMsgShardLock: mockShardLock,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      getClickHouseClient: () => null,
      flushAllClickHouseQueues: vi.fn(async () => true),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/queue", () => ({ closeAllQueues: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn(async () => ({})) } }));

    const lifecycle = await import("@/lib/workers/lifecycle");
    lifecycle.resetBookmarkMsgDrainStateForTest();

    // 1. Redis offline -> 0 metrics calls, 15s sleep
    const offline = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
    expect(offline).toMatchObject({ redisOffline: true, nextDelayMs: 15_000 });
    expect(mockMetrics).not.toHaveBeenCalled();

    // 2. Circuit open -> 0 metrics/lock/flush calls, error backoff
    redisReady = true;
    circuitOpen = true;
    const cb1 = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
    const cb2 = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
    expect(cb1).toMatchObject({ circuitOpen: true, nextDelayMs: 5_000 });
    expect(cb2).toMatchObject({ circuitOpen: true, nextDelayMs: 10_000 });
    expect(mockMetrics).not.toHaveBeenCalled();

    // 3. Idle exponential backoff (2s -> 5s -> 10s -> 20s -> 30s -> 30s), zero locks!
    circuitOpen = false;
    mockMetrics.mockResolvedValue({ activeShards: [], usedFallback: false });
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
      delays.push(r.nextDelayMs);
    }
    expect(delays).toEqual([2_000, 5_000, 10_000, 20_000, 30_000, 30_000]);
    expect(mockShardLock).not.toHaveBeenCalled();
    expect(mockDetailedFlush).not.toHaveBeenCalled();

    // 4. Backlog -> fast continuous drain (100ms) and resets backoff
    mockMetrics.mockResolvedValue({ activeShards: [0, 3, "legacy"], usedFallback: false });
    mockDetailedFlush.mockResolvedValue({
      flushed: 1000,
      skipped: 0,
      batches: 25,
      hasMore: true,
      dbError: false,
      circuitOpen: false,
    });
    const busy = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
    expect(busy).toMatchObject({ activeShards: 3, flushed: 3000, hasMore: true, nextDelayMs: 100 });

    // 5. Drained clean -> 1000ms follow-up
    mockDetailedFlush.mockResolvedValue({
      flushed: 10,
      skipped: 0,
      batches: 1,
      hasMore: false,
      dbError: false,
      circuitOpen: false,
    });
    const done = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
    expect(done).toMatchObject({ activeShards: 3, flushed: 30, hasMore: false, nextDelayMs: 1_000 });

    // 6. DB error -> backs off 5s -> 10s
    mockDetailedFlush.mockResolvedValue({
      flushed: 0,
      skipped: 0,
      batches: 1,
      hasMore: true,
      dbError: true,
      circuitOpen: false,
    });
    const err1 = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
    const err2 = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
    expect(err1).toMatchObject({ dbError: true, nextDelayMs: 5_000 });
    expect(err2).toMatchObject({ dbError: true, nextDelayMs: 10_000 });
  });

  it("ships an opt-in ad_bookmark_messages monthly partition cutover runbook under supabase/maintenance/", () => {
    const runbookPath = path.join(
      REPO_ROOT,
      "supabase/maintenance/ad_bookmark_messages_partition_cutover.sql"
    );
    expect(fs.existsSync(runbookPath)).toBe(true);
    const sql = fs.readFileSync(runbookPath, "utf8");

    expect(sql).toContain("DO NOT run inside automated `supabase db push` migrations");
    expect(sql).toContain("PARTITION BY RANGE (created_at)");
    expect(sql).toContain("PRIMARY KEY (id, created_at)");
    expect(sql).toContain("idx_ad_bookmark_messages_p_ad_created");
    expect(sql).toContain("idx_ad_bookmark_messages_p_created_desc");
    expect(sql).toContain("idx_ad_bookmark_messages_p_adv_created");
    expect(sql).toContain("ad_bookmark_messages_service_role_only");
    expect(sql).toContain("ensure_monthly_partitions('ad_bookmark_messages'");
    expect(sql).toContain("DETACH PARTITION public.ad_bookmark_messages_mYYYYMM CONCURRENTLY");
    expect(sql).toContain("DROP TABLE public.ad_bookmark_messages_mYYYYMM");
    expect(sql).toContain("ad_bookmark_latest");

    // Must NOT ship an auto-run migration locking ad_bookmark_messages
    const migrationsDir = path.join(REPO_ROOT, "supabase/migrations");
    const migrationFiles = fs.readdirSync(migrationsDir);
    expect(
      migrationFiles.some((f) => f.includes("ad_bookmark_messages_partition"))
    ).toBe(false);
  });

  it("handles Upstash/Redis degraded cooldown without 17-shard lock/flush thrash", async () => {
    let degraded = true;
    const fakeRedis = createFakeClusterRedis();
    const mockShardLock = vi.fn();
    const mockDetailedFlush = vi.fn();

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => degraded,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

    const buffers = await import("@/lib/bookmarks/bookmarkBuffers");
    const metrics = await buffers.getBookmarkMsgQueueMetrics();
    expect(metrics.redisOffline).toBe(true);
    expect(metrics.activeShards).toEqual([]);

    // Queue flush short-circuits with 0 locks / 0 evals
    const qRes = await buffers.flushBookmarkMessageQueueToDB();
    expect(qRes).toEqual({ flushed: 0, skipped: 0 });
    expect(fakeRedis.setCalls).toHaveLength(0);

    // lifecycle.ts checks both isRedisDegradedOrCooldown and metrics.redisOffline
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => degraded,
    }));
    vi.doMock("@/lib/bookmarks/bookmarkCostGuard", () => ({
      isBookmarkDbCircuitOpen: () => false,
    }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      BOOKMARK_MSG_SHARD_COUNT: 16,
      getBookmarkMsgQueueMetrics: vi.fn(async () => ({
        shards: [],
        activeShards: [],
        totalDepth: 0,
        maxUtilizationPct: 0,
        anyBackpressure: false,
        usedFallback: true,
        redisOffline: true,
      })),
      flushBookmarkMessageShardDetailed: mockDetailedFlush,
      flushBookmarkMessageShardToDB: vi.fn(),
      flushBookmarkMessageQueueToDB: vi.fn(async () => ({ flushed: 0, skipped: 0 })),
      flushBookmarkStateBuffersToDB: vi.fn(async () => ({})),
      runWithBookmarkMsgShardLock: mockShardLock,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      getClickHouseClient: () => null,
      flushAllClickHouseQueues: vi.fn(async () => true),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/queue", () => ({ closeAllQueues: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn(async () => ({})) } }));

    const lifecycle = await import("@/lib/workers/lifecycle");
    lifecycle.resetBookmarkMsgDrainStateForTest();

    const r1 = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
    expect(r1).toMatchObject({ redisOffline: true, activeShards: 0, nextDelayMs: 15_000 });
    expect(mockShardLock).not.toHaveBeenCalled();
    expect(mockDetailedFlush).not.toHaveBeenCalled();

    // Even if isRedisDegradedOrCooldown flips false, metrics.redisOffline still blocks 17-shard fallback
    degraded = false;
    const r2 = await lifecycle.runBookmarkMsgAdaptiveDrainCycle();
    expect(r2).toMatchObject({ redisOffline: true, activeShards: 0, nextDelayMs: 15_000 });
    expect(mockShardLock).not.toHaveBeenCalled();
    expect(mockDetailedFlush).not.toHaveBeenCalled();
  });

  it("fences batch draining on lock-renewal loss and fails closed in production on Redis set errors", async () => {
    vi.useFakeTimers();
    const fakeRedis = createFakeClusterRedis();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // Simulate lock renewal returning 0 (stolen/expired lock)
    const origEval = fakeRedis.eval.getMockImplementation()!;
    fakeRedis.eval.mockImplementation(async (lua: string, numKeys: number, ...rest: any[]) => {
      if (lua.includes("PEXPIRE")) {
        return 0;
      }
      return origEval(lua, numKeys, ...rest);
    });

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

    const buffers = await import("@/lib/bookmarks/bookmarkBuffers");
    buffers.resetBookmarkBackpressureLogStateForTest();

    let sawLostAfterRenew = false;
    const lockRes = await buffers.runWithBookmarkMsgShardLock(
      1,
      async (ctx) => {
        expect(ctx.isLockLost()).toBe(false);
        await vi.advanceTimersByTimeAsync(11_000);
        sawLostAfterRenew = ctx.isLockLost();
        return "done";
      },
      30_000
    );
    expect(sawLostAfterRenew).toBe(true);
    expect(lockRes).toEqual({ acquired: true, value: "done", lockLost: true });

    // Production fail-closed when Redis SET throws
    vi.useRealTimers();
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVitest = process.env.VITEST;
    try {
      (process.env as any).NODE_ENV = "production";
      delete process.env.VITEST;
      fakeRedis.set.mockRejectedValueOnce(new Error("ECONNRESET"));
      const prodFail = await buffers.runWithBookmarkMsgShardLock(2, async () => "must-not-run");
      expect(prodFail).toEqual({ acquired: false });
    } finally {
      (process.env as any).NODE_ENV = prevNodeEnv;
      if (prevVitest !== undefined) process.env.VITEST = prevVitest;
    }
  });

  it("gates half-open circuit breaker to a single probe, isolates 22P02 poison entries, and preserves hasMore on LLEN failure", async () => {
    const fakeRedis = createFakeClusterRedis();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const rpcMock = vi.fn();

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));

    const buffers = await import("@/lib/bookmarks/bookmarkBuffers");
    const guard = await import("@/lib/bookmarks/bookmarkCostGuard");
    guard.resetBookmarkGuardsForTest();
    buffers.resetBookmarkBackpressureLogStateForTest();

    // 1. Half-open single-probe gate
    vi.useFakeTimers();
    for (let i = 0; i < 5; i++) guard.recordBookmarkDbFailure(new Error("pg down"));
    expect(guard.tryBeginBookmarkDbHalfOpenProbe()).toBeNull();
    await vi.advanceTimersByTimeAsync(31_000);
    const probe1 = guard.tryBeginBookmarkDbHalfOpenProbe();
    const probe2 = guard.tryBeginBookmarkDbHalfOpenProbe();
    expect(typeof probe1).toBe("function");
    expect(probe2).toBeNull();
    probe1!();
    guard.recordBookmarkDbSuccess();
    vi.useRealTimers();

    // 2. 22P02 poison-pill isolation (1 bad non-UUID + 1 valid UUID)
    const shard = 7;
    const listKey = buffers.getBookmarkMsgShardKey(shard);
    const validId = "11111111-2222-4333-8444-555555555555";
    const sentAt = "2026-12-28T10:00:00.000Z";
    fakeRedis.lists.set(listKey, [
      buffers.packBookmarkQueueEntry({ adId: "bad-not-a-uuid", advertiserEmail: "bad@example.com", message: "Poison.", sentAt }),
      buffers.packBookmarkQueueEntry({ adId: validId, advertiserEmail: "ok@example.com", message: "Healthy.", sentAt }),
    ]);
    rpcMock
      .mockResolvedValueOnce({ data: null, error: { code: "22P02", message: "invalid input syntax for type uuid" } })
      .mockResolvedValueOnce({ data: { inserted: 1, skipped: 0 }, error: null });

    const poisonRes = await buffers.flushBookmarkMessageShardDetailed(shard, { maxBatchSize: 10, maxBatches: 2 });
    expect(poisonRes).toMatchObject({ flushed: 1, skipped: 1, batches: 1, dbError: false, hasMore: false });
    expect(rpcMock).toHaveBeenCalledTimes(2);
    expect(rpcMock.mock.calls[1][1].p_ad_ids).toEqual([validId]);
    expect(fakeRedis.lists.get(listKey)?.length ?? 0).toBe(0);
    expect(errSpy.mock.calls.some((c) => String(c[0]).includes("bookmark_msg_poison_entries_skipped"))).toBe(true);

    // 3. Preserve hasMore = true when LLEN throws after hitting maxBatches
    fakeRedis.lists.set(listKey, [
      buffers.packBookmarkQueueEntry({ adId: validId, advertiserEmail: "ok@example.com", message: "Batch 1.", sentAt }),
      buffers.packBookmarkQueueEntry({ adId: validId, advertiserEmail: "ok@example.com", message: "Batch 2.", sentAt }),
    ]);
    rpcMock.mockResolvedValue({ data: { inserted: 1, skipped: 0 }, error: null });
    fakeRedis.llen.mockRejectedValueOnce(new Error("redis timeout"));
    const llenErrRes = await buffers.flushBookmarkMessageShardDetailed(shard, { maxBatchSize: 1, maxBatches: 1 });
    expect(llenErrRes.hasMore).toBe(true);

    // 4. Emit flush-source backpressure log when remainingDepth >= 75_000
    errSpy.mockClear();
    fakeRedis.lists.set(listKey, [
      buffers.packBookmarkQueueEntry({ adId: validId, advertiserEmail: "ok@example.com", message: "Full.", sentAt }),
    ]);
    fakeRedis.llen.mockResolvedValueOnce(92_000);
    const bpRes = await buffers.flushBookmarkMessageShardDetailed(shard, { maxBatchSize: 1, maxBatches: 1 });
    expect(bpRes).toMatchObject({ hasMore: true, remainingDepth: 92_000 });
    expect(
      errSpy.mock.calls.some((c) => String(c[0]).includes('"event":"bookmark_msg_shard_backpressure"') && String(c[0]).includes('"source":"flush"'))
    ).toBe(true);

    // 5. Verify Lua empty-string truthiness guard & Edge CROSSSLOT fix
    expect(buffers.LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG).toContain("if raceCd and raceCd ~= '' then");
    const edgeBookmarksSql = fs.readFileSync(
      path.join(REPO_ROOT, "supabase/functions/campaigns-action/bookmarks.ts"),
      "utf8"
    );
    expect(edgeBookmarksSql).not.toContain('["DEL", campaignsKey, edgeCampaignsKey]');
  });
});
