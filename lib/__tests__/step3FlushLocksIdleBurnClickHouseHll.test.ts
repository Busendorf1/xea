import crypto from "crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

function signHmacSha384(payload: string, secret: string): string {
  return crypto.createHmac("sha384", secret).update(payload).digest("hex");
}

function createFakeRedis() {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const ttls = new Map<string, number>();
  const cmdCounts: Record<string, number> = {};
  const bump = (cmd: string) => {
    cmdCounts[cmd] = (cmdCounts[cmd] || 0) + 1;
  };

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

  const redis = {
    status: "ready",
    strings,
    hashes,
    lists,
    sets,
    ttls,
    cmdCounts,
    resetCounts: () => {
      for (const k of Object.keys(cmdCounts)) delete cmdCounts[k];
    },
    get: vi.fn(async (k: string) => {
      bump("GET");
      return strings.get(k) ?? null;
    }),
    set: vi.fn(async (k: string, v: string, ...args: any[]) => {
      bump("SET");
      if (args.includes("NX") && strings.has(k)) return null;
      strings.set(k, String(v));
      const pxIdx = args.indexOf("PX");
      if (pxIdx >= 0) ttls.set(k, Number(args[pxIdx + 1]));
      const exIdx = args.indexOf("EX");
      if (exIdx >= 0) ttls.set(k, Number(args[exIdx + 1]) * 1000);
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      bump("DEL");
      let count = 0;
      for (const k of keys) {
        if (strings.delete(k)) count++;
        if (hashes.delete(k)) count++;
        if (lists.delete(k)) count++;
        ttls.delete(k);
      }
      return count;
    }),
    exists: vi.fn(async (k: string) => {
      bump("EXISTS");
      return strings.has(k) || hashes.has(k) || lists.has(k) || sets.has(k) ? 1 : 0;
    }),
    expire: vi.fn(async (k: string, sec: number) => {
      bump("EXPIRE");
      ttls.set(k, sec * 1000);
      return 1;
    }),
    hget: vi.fn(async (k: string, f: string) => {
      bump("HGET");
      return hashes.get(k)?.get(f) ?? null;
    }),
    hset: vi.fn(async (k: string, f: string, v: string) => {
      bump("HSET");
      getHash(k).set(f, String(v));
      return 1;
    }),
    hsetnx: vi.fn(async (k: string, f: string, v: string) => {
      bump("HSETNX");
      const h = getHash(k);
      if (h.has(f)) return 0;
      h.set(f, String(v));
      return 1;
    }),
    hdel: vi.fn(async (k: string, ...fields: string[]) => {
      bump("HDEL");
      const h = hashes.get(k);
      if (!h) return 0;
      let removed = 0;
      for (const f of fields) {
        if (h.delete(f)) removed++;
      }
      return removed;
    }),
    hgetall: vi.fn(async (k: string) => {
      bump("HGETALL");
      const h = hashes.get(k);
      if (!h || h.size === 0) return {};
      return Object.fromEntries(h.entries());
    }),
    hincrby: vi.fn(async (k: string, f: string, delta: number) => {
      bump("HINCRBY");
      const h = getHash(k);
      const next = (Number(h.get(f)) || 0) + Number(delta);
      h.set(f, String(next));
      return next;
    }),
    hincrbyfloat: vi.fn(async (k: string, f: string, delta: number) => {
      bump("HINCRBYFLOAT");
      const h = getHash(k);
      const next = (parseFloat(h.get(f) || "0") || 0) + Number(delta);
      h.set(f, String(next));
      return String(next);
    }),
    hmget: vi.fn(async (k: string, ...fields: string[]) => {
      bump("HMGET");
      const h = hashes.get(k);
      return fields.map((f) => h?.get(f) ?? null);
    }),
    llen: vi.fn(async (k: string) => {
      bump("LLEN");
      return (lists.get(k) || []).length;
    }),
    rpush: vi.fn(async (k: string, v: string) => {
      bump("RPUSH");
      const l = getList(k);
      l.push(String(v));
      return l.length;
    }),
    sadd: vi.fn(async (k: string, ...members: string[]) => {
      bump("SADD");
      const s = getSet(k);
      for (const m of members) s.add(m);
      return members.length;
    }),
    srem: vi.fn(async (k: string, ...members: string[]) => {
      bump("SREM");
      const s = sets.get(k);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) {
        if (s.delete(m)) removed++;
      }
      return removed;
    }),
    scard: vi.fn(async (k: string) => {
      bump("SCARD");
      return sets.get(k)?.size ?? 0;
    }),
    sscan: vi.fn(async (k: string) => {
      bump("SSCAN");
      return ["0", Array.from(sets.get(k) ?? [])];
    }),
    smembers: vi.fn(async (k: string) => {
      bump("SMEMBERS");
      return Array.from(sets.get(k) ?? []);
    }),
    pipeline: vi.fn(() => {
      bump("PIPELINE");
      const ops: Array<() => [Error | null, unknown]> = [];
      const pipe: any = {
        set: vi.fn((k: string, v: string, ...args: any[]) => {
          ops.push(() => {
            if (args.includes("NX") && strings.has(k)) return [null, null];
            strings.set(k, String(v));
            const pxIdx = args.indexOf("PX");
            if (pxIdx >= 0) ttls.set(k, Number(args[pxIdx + 1]));
            const exIdx = args.indexOf("EX");
            if (exIdx >= 0) ttls.set(k, Number(args[exIdx + 1]) * 1000);
            return [null, "OK"];
          });
          return pipe;
        }),
        get: vi.fn((k: string) => {
          ops.push(() => [null, strings.get(k) ?? null]);
          return pipe;
        }),
        del: vi.fn((...keys: string[]) => {
          ops.push(() => {
            let count = 0;
            for (const k of keys) {
              if (strings.delete(k)) count++;
              if (hashes.delete(k)) count++;
              if (lists.delete(k)) count++;
            }
            return [null, count];
          });
          return pipe;
        }),
        exists: vi.fn((k: string) => {
          ops.push(() => [null, strings.has(k) || hashes.has(k) || lists.has(k) || sets.has(k) ? 1 : 0]);
          return pipe;
        }),
        hget: vi.fn((k: string, f: string) => {
          ops.push(() => [null, hashes.get(k)?.get(f) ?? null]);
          return pipe;
        }),
        hset: vi.fn((k: string, f: string, v: string) => {
          ops.push(() => {
            getHash(k).set(f, String(v));
            return [null, 1];
          });
          return pipe;
        }),
        hsetnx: vi.fn((k: string, f: string, v: string) => {
          ops.push(() => {
            const h = getHash(k);
            if (h.has(f)) return [null, 0];
            h.set(f, String(v));
            return [null, 1];
          });
          return pipe;
        }),
        hincrby: vi.fn((k: string, f: string, d: number) => {
          ops.push(() => {
            const h = getHash(k);
            const next = (Number(h.get(f)) || 0) + Number(d);
            h.set(f, String(next));
            return [null, next];
          });
          return pipe;
        }),
        hincrbyfloat: vi.fn((k: string, f: string, d: number) => {
          ops.push(() => {
            const h = getHash(k);
            const next = (parseFloat(h.get(f) || "0") || 0) + Number(d);
            h.set(f, String(next));
            return [null, String(next)];
          });
          return pipe;
        }),
        sadd: vi.fn((k: string, ...members: string[]) => {
          ops.push(() => {
            const s = getSet(k);
            for (const m of members) s.add(m);
            return [null, members.length];
          });
          return pipe;
        }),
        llen: vi.fn((k: string) => {
          ops.push(() => [null, (lists.get(k) || []).length]);
          return pipe;
        }),
        scard: vi.fn((k: string) => {
          ops.push(() => [null, sets.get(k)?.size ?? 0]);
          return pipe;
        }),
        expire: vi.fn((k: string, sec: number) => {
          ops.push(() => {
            ttls.set(k, sec * 1000);
            return [null, 1];
          });
          return pipe;
        }),
        exec: vi.fn(async () => ops.map((fn) => fn())),
      };
      return pipe;
    }),
    eval: vi.fn(async (script: string, numKeys: number, ...rest: any[]) => {
      bump("EVAL");
      const keys = rest.slice(0, numKeys) as string[];
      const argv = rest.slice(numKeys);

      // Renew fenced lock
      if (script.includes("PEXPIRE")) {
        const [lockKey] = keys;
        const [owner, ttlMs] = argv;
        if (strings.get(lockKey) === String(owner)) {
          ttls.set(lockKey, Number(ttlMs));
          return 1;
        }
        return 0;
      }

      // Release fenced lock
      if (
        (script.includes('redis.call("GET", KEYS[1]) == ARGV[1]') ||
          script.includes('redis.call("get", KEYS[1]) == ARGV[1]')) &&
        (script.includes("DEL") || script.includes("del"))
      ) {
        const [lockKey] = keys;
        const [owner] = argv;
        if (strings.get(lockKey) === String(owner)) {
          strings.delete(lockKey);
          ttls.delete(lockKey);
          return 1;
        }
        return 0;
      }

      // Conditional clear active shard if generation unchanged
      if (script.includes("redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2]")) {
        const [hashKey] = keys;
        const [field, expected] = argv;
        const h = hashes.get(hashKey);
        if (h && h.get(String(field)) === String(expected)) {
          h.delete(String(field));
          return 1;
        }
        return 0;
      }

      // Enqueue bookmark message Lua
      if (script.includes("QUEUE_FULL")) {
        const [cdKey, shardKey] = keys;
        const [nextCd, _ttl, capStr, packed] = argv;
        if (strings.has(cdKey)) return ["COOLDOWN", strings.get(cdKey)];
        const l = getList(shardKey);
        if (l.length >= Number(capStr)) return ["QUEUE_FULL", String(l.length)];
        strings.set(cdKey, String(nextCd));
        l.push(String(packed));
        return ["OK", String(l.length)];
      }

      // Rename hash to processing
      if (script.includes("RENAME")) {
        const [srcKey, dstKey, idxKey] = keys;
        const src = hashes.get(srcKey);
        if (!src || src.size === 0) return [];
        const copy = new Map(src);
        hashes.set(dstKey, copy);
        hashes.delete(srcKey);
        if (idxKey) getSet(idxKey).add(dstKey);
        const flat: string[] = [];
        for (const [f, v] of copy) flat.push(f, v);
        return flat;
      }

      // Selective restore (int or float)
      if (script.includes("local skip = {}")) {
        const [srcKey, dstKey, idxKey] = keys;
        const skipSet = new Set(argv.map(String));
        const src = hashes.get(srcKey);
        let restored = 0;
        const isFloat = script.includes("HINCRBYFLOAT");
        if (src && src.size > 0) {
          const dst = getHash(dstKey);
          for (const [f, v] of src) {
            if (!skipSet.has(f)) {
              const cur = isFloat ? parseFloat(dst.get(f) || "0") || 0 : Number(dst.get(f)) || 0;
              const inc = isFloat ? parseFloat(v) || 0 : Number(v) || 0;
              dst.set(f, String(cur + inc));
              restored++;
            }
          }
          hashes.delete(srcKey);
        }
        if (idxKey) sets.get(idxKey)?.delete(srcKey);
        return restored;
      }

      // Full restore (int or float)
      if (script.includes("HINCRBYFLOAT") || script.includes("HINCRBY")) {
        const [srcKey, dstKey, idxKey] = keys;
        const src = hashes.get(srcKey);
        const isFloat = script.includes("HINCRBYFLOAT");
        if (src && src.size > 0) {
          const dst = getHash(dstKey);
          for (const [f, v] of src) {
            const cur = isFloat ? parseFloat(dst.get(f) || "0") || 0 : Number(dst.get(f)) || 0;
            const inc = isFloat ? parseFloat(v) || 0 : Number(v) || 0;
            dst.set(f, String(cur + inc));
          }
          hashes.delete(srcKey);
        }
        if (idxKey) sets.get(idxKey)?.delete(srcKey);
        return true;
      }

      return null;
    }),
  };

  return redis;
}

describe("Step 3: Per-Job Fenced Flush Locks, Idle Redis Burn, Pipelined Seen/Click & ClickHouse HLL Readiness", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/redis/fencedLock");
    vi.doUnmock("@/lib/impressionBuffer");
    vi.doUnmock("@/lib/atwBuffer");
    vi.doUnmock("@/lib/admin/marketTelemetryBuffer");
    vi.doUnmock("@/lib/bookmarks/bookmarkBuffers");
    vi.doUnmock("@/lib/analytics/trafficRollupService");
    vi.doUnmock("@/lib/clickhouse");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/notifications/milestoneNotifications");
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/ads/eightHourWindowCap");
    vi.doUnmock("@/lib/monetization/recordUserClickProgress");
    vi.doUnmock("@/lib/webhookDispatcher");
    vi.doUnmock("@/lib/admin/timeseriesBuffer");
    vi.doUnmock("@/lib/earn/claimPostProcess");
    vi.doUnmock("@clickhouse/client");
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = originalEnv;
  });

  // -------------------------------------------------------------------------
  // 1. Fenced distributed lock helper
  // -------------------------------------------------------------------------
  describe("1. lib/redis/fencedLock.ts", () => {
    it("renews TTL via owner-token Lua, sets lockLost on owner mismatch, and never deletes another worker's lock", async () => {
      vi.useFakeTimers();
      const fakeRedis = createFakeRedis();
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));

      const { runWithFencedDistributedLock, resetInFlightFencedLocksForTest } = await import(
        "../redis/fencedLock"
      );
      resetInFlightFencedLocksForTest();

      let resolveWork!: () => void;
      let isLostFn!: () => boolean;
      const promise = runWithFencedDistributedLock(
        "lock:test:job",
        async (ctx) => {
          isLostFn = ctx.isLockLost;
          await new Promise<void>((r) => {
            resolveWork = r;
          });
          return "done";
        },
        { ttlMs: 30_000, renewIntervalMs: 10_000, eventPrefix: "test_lock" }
      );

      await vi.advanceTimersByTimeAsync(10);
      const owner = fakeRedis.strings.get("lock:test:job");
      expect(owner).toBeTruthy();
      expect(isLostFn()).toBe(false);

      // Healthy renewal extends TTL
      await vi.advanceTimersByTimeAsync(10_000);
      expect(isLostFn()).toBe(false);

      // Another worker steals lock
      fakeRedis.strings.set("lock:test:job", "stolen-owner");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(isLostFn()).toBe(true);

      resolveWork();
      const res = await promise;
      expect(res.acquired).toBe(true);
      expect(res.lockLost).toBe(true);
      // Must NOT delete stolen-owner's lock
      expect(fakeRedis.strings.get("lock:test:job")).toBe("stolen-owner");
    });

    it("fails closed in production when Redis is unavailable", async () => {
      vi.stubEnv("NODE_ENV", "production");
      delete process.env.VITEST;
      vi.doMock("@/lib/redis", () => ({ default: null, isRedisReady: () => false }));

      const { runWithFencedDistributedLock } = await import("../redis/fencedLock");
      const work = vi.fn(async () => "should-not-run");
      const res = await runWithFencedDistributedLock("lock:prod:test", work, { failClosedInProd: true });
      expect(res.acquired).toBe(false);
      expect(res.reason).toBe("redis_unavailable");
      expect(work).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 2. Per-job lock isolation in app/api/cron/flush-impressions/route.ts
  // -------------------------------------------------------------------------
  describe("2. app/api/cron/flush-impressions/route.ts per-job locks", () => {
    it("isolates held locks: held bookmark_buffers lock returns 200 with skippedJobs while ad_impressions still flushes", async () => {
      vi.stubEnv("CRON_SECRET", "cron-step3-secret");
      const fakeRedis = createFakeRedis();
      fakeRedis.strings.set("lock:flush:impressions:bookmark_buffers", "other-worker");
      vi.spyOn(console, "warn").mockImplementation(() => {});

      const impFlush = vi.fn(async () => ({
        flushedImpressions: 42,
        flushedClicks: 7,
        flushedUserAdImpressions: 12,
        flushedUserClickProgress: 9,
      }));
      const bmFlush = vi.fn(async () => ({
        flushedMessages: 99,
        flushedCounts: 0,
        flushedViews: 0,
        cleanedBookmarkRows: 0,
      }));

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: impFlush }));
      vi.doMock("@/lib/atwBuffer", () => ({
        flushAtwScoreBufferToDB: vi.fn(async () => ({ flushedUsers: 3, totalScoreFlushed: 1.5 })),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        flushMarketTelemetryBuffersToDB: vi.fn(async () => ({ flushedCtaClicks: 2, flushedImpressions: 4 })),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({ flushBookmarkBuffersToDB: bmFlush }));
      vi.doMock("@/lib/analytics/trafficRollupService", () => ({
        flushTrafficRollupsToDB: vi.fn(async () => ({ flushedDays: 1, flushedGeoRows: 2 })),
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        getClickHouseClient: () => null,
        isClickHouseCircuitOpen: () => false,
        flushAllClickHouseQueues: vi.fn(async () => false),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(async () => ({ data: { success: true }, error: null })) },
      }));

      const { GET } = await import("../../app/api/cron/flush-impressions/route");
      const res = await GET(
        new NextRequest("http://localhost/api/cron/flush-impressions", {
          headers: { authorization: "Bearer cron-step3-secret" },
        })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.flushedImpressions).toBe(42);
      expect(json.skippedJobs).toEqual(["bookmark_buffers"]);
      expect(bmFlush).not.toHaveBeenCalled();
      expect(impFlush).toHaveBeenCalledTimes(1);
      expect(typeof (impFlush.mock.calls[0] as any)[0]?.shouldAbort).toBe("function");
      // Other worker's lock untouched
      expect(fakeRedis.strings.get("lock:flush:impressions:bookmark_buffers")).toBe("other-worker");
    });

    it("returns 200 with skipped=true when ALL job locks are held, and 200 when pitch shard returns BUSY", async () => {
      vi.stubEnv("CRON_SECRET", "cron-step3-secret");
      const fakeRedis = createFakeRedis();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      for (const job of [
        "ad_impressions",
        "atw_scores",
        "market_telemetry",
        "bookmark_buffers",
        "traffic_rollups",
        "commission_shards",
        "yield_shards",
        "pitch_shards",
        "pin_shards",
        "ad_geo",
        "saved_audience_shards",
      ]) {
        fakeRedis.strings.set(`lock:flush:impressions:${job}`, "busy-owner");
      }

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: vi.fn() }));
      vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn() }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ flushMarketTelemetryBuffersToDB: vi.fn() }));
      vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({ flushBookmarkBuffersToDB: vi.fn() }));
      vi.doMock("@/lib/analytics/trafficRollupService", () => ({ flushTrafficRollupsToDB: vi.fn() }));
      vi.doMock("@/lib/clickhouse", () => ({
        getClickHouseClient: () => null,
        isClickHouseCircuitOpen: () => false,
        flushAllClickHouseQueues: vi.fn(async () => false),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(async () => ({ data: { success: false, code: "BUSY" }, error: null })) },
      }));

      const { GET } = await import("../../app/api/cron/flush-impressions/route");
      const res = await GET(
        new NextRequest("http://localhost/api/cron/flush-impressions", {
          headers: { authorization: "Bearer cron-step3-secret" },
        })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.skipped).toBe(true);
      expect(json.reason).toBe("lock_held");
      expect(json.skippedJobs).toHaveLength(11);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Idle Redis command burn reduction & active-shard tracking
  // -------------------------------------------------------------------------
  describe("3. Idle Redis command burn & safety sweeps", () => {
    it("bookmarkBuffers tracks active shards via HGETALL (1 cmd when idle vs 34 cmds) and re-sweeps after 15m", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-28T12:00:00Z"));
      const fakeRedis = createFakeRedis();
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

      const bm = await import("../bookmarks/bookmarkBuffers");
      bm.resetBookmarkMsgActiveShardSweepForTest();

      // First call runs full 17-shard safety sweep
      const first = await bm.getBookmarkMsgQueueMetrics();
      expect(first.activeShards).toEqual([]);
      expect(fakeRedis.cmdCounts.PIPELINE).toBe(1);

      // Next idle poll uses ONLY 1 HGETALL command (zero pipeline / zero LLEN / zero SCARD)
      fakeRedis.resetCounts();
      const idle = await bm.getBookmarkMsgQueueMetrics();
      expect(idle.activeShards).toEqual([]);
      expect(fakeRedis.cmdCounts.HGETALL).toBe(1);
      expect(fakeRedis.cmdCounts.PIPELINE || 0).toBe(0);

      // Enqueue marks shard active in queue:{bm_meta}:active_shards with 0 extra RTT
      const enq = await bm.atomicEnqueueBookmarkSalesMessage({
        adId: "11111111-1111-4111-8111-111111111111",
        advertiserEmail: "adv@paayh.com",
        message: "Reminder!",
        sentAt: new Date().toISOString(),
        nextAllowedAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
      expect(enq.ok).toBe(true);
      const targetShard = bm.getBookmarkMsgShard("11111111-1111-4111-8111-111111111111");
      expect(fakeRedis.hashes.get(bm.REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS)?.has(String(targetShard))).toBe(true);

      // Metrics detects the active shard via targeted pipeline (1 shard, not 17)
      fakeRedis.resetCounts();
      const activeMetrics = await bm.getBookmarkMsgQueueMetrics();
      expect(activeMetrics.activeShards).toEqual([targetShard]);
      expect(activeMetrics.shards).toHaveLength(1);

      // Advance 15m -> safety sweep catches an untracked orphan shard
      const orphanShard = (targetShard + 1) % 16;
      fakeRedis.lists.set(bm.getBookmarkMsgShardKey(orphanShard), [
        bm.packBookmarkQueueEntry({
          adId: "22222222-2222-4222-8222-222222222222",
          advertiserEmail: "o@paayh.com",
          message: "Orphan!",
          sentAt: new Date().toISOString(),
        }),
      ]);
      vi.advanceTimersByTime(15 * 60 * 1000 + 1);
      const sweepMetrics = await bm.getBookmarkMsgQueueMetrics();
      expect(sweepMetrics.activeShards).toContain(orphanShard);
    });

    it("atwBuffer cuts idle polls to 1 HGETALL and fixes multi-batch HDEL failure without double-counting", async () => {
      const fakeRedis = createFakeRedis();
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      const rpcMock = vi.fn(async () => ({ data: { upgraded_users: [] }, error: null }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        syncSqlAtwUpgradeNotifications: vi.fn(async () => {}),
      }));

      const atw = await import("../atwBuffer");
      atw.resetAtwActiveShardSweepForTest();

      // Initial sweep establishes baseline
      await atw.flushAtwScoreBufferToDB();
      fakeRedis.resetCounts();

      // Idle poll issues ONLY 1 HGETALL
      const idleRes = await atw.flushAtwScoreBufferToDB();
      expect(idleRes).toEqual({ flushedUsers: 0, totalScoreFlushed: 0 });
      expect(fakeRedis.cmdCounts.HGETALL).toBe(1);
      expect(fakeRedis.cmdCounts.EVAL || 0).toBe(0);

      // Seed 520 users (2 batches: 500 + 20) and fail HDEL on batch 1
      const hash = new Map<string, string>();
      for (let i = 0; i < 520; i++) {
        hash.set(`user${String(i).padStart(4, "0")}@paayh.com`, "1");
      }
      fakeRedis.hashes.set(atw.REDIS_KEY_ATW_BUFFER, hash);
      fakeRedis.hashes.set(atw.REDIS_KEY_ATW_ACTIVE_SHARDS, new Map([[atw.REDIS_KEY_ATW_BUFFER, "1"]]));
      fakeRedis.hdel.mockRejectedValue(new Error("hdel failed"));

      const res = await atw.flushAtwScoreBufferToDB();
      expect(res.flushedUsers).toBe(500);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("atw_flush_hdel_failed"))).toBe(true);
      // Only the 20 uncommitted users may be restored (committed 500 must NOT be restored!)
      const remaining = fakeRedis.hashes.get(atw.REDIS_KEY_ATW_BUFFER);
      expect(remaining?.size).toBe(20);
      expect(remaining?.has("user0000@paayh.com")).toBe(false);
      expect(remaining?.has("user0500@paayh.com")).toBe(true);
    });

    it("impressionFlushWorker skips idle Lua EVALs via 1 pipelined EXISTS and gates SSCAN orphan sweeps to 60s", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-28T12:00:00Z"));
      const fakeRedis = createFakeRedis();
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

      const worker = await import("../ads/impressionFlushWorker");
      worker.resetImpressionOrphanSweepStateForTest();

      // Tick 1 runs initial orphan sweep + 1 pipelined EXISTS, 0 EVALs
      await worker.runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:{ad_impressions}",
        clickBufferRedisKeys: { website: "buffer:{clicks_website}" },
      });
      expect(fakeRedis.cmdCounts.EVAL || 0).toBe(0);
      expect(fakeRedis.cmdCounts.PIPELINE).toBe(1);

      // Tick 2 (10s later) runs 0 SSCANs, 0 EVALs, ONLY 1 pipelined EXISTS
      fakeRedis.resetCounts();
      vi.advanceTimersByTime(10_000);
      await worker.runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:{ad_impressions}",
        clickBufferRedisKeys: { website: "buffer:{clicks_website}" },
      });
      expect(fakeRedis.cmdCounts.SSCAN || 0).toBe(0);
      expect(fakeRedis.cmdCounts.EVAL || 0).toBe(0);
      expect(fakeRedis.cmdCounts.PIPELINE).toBe(1);

      // Tick 3 (61s later) runs periodic orphan recovery, catches AND flushes the orphan on the same tick!
      const oldTs = Date.now() - 400_000;
      const orphanKey = `buffer:{ad_impressions}:processing:${oldTs}_old`;
      fakeRedis.hashes.set(orphanKey, new Map([["ad-orphan", "5"]]));
      fakeRedis.sets.set("buffer:{ad_impressions}:processing_index", new Set([orphanKey]));
      vi.advanceTimersByTime(61_000);
      const rpcMock = vi.fn(async () => ({ data: [{ ad_id: "ad-orphan", is_exhausted: false }], error: null }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));
      const flushRes = await worker.runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:{ad_impressions}",
        clickBufferRedisKeys: { website: "buffer:{clicks_website}" },
      });
      expect(flushRes.flushedImpressions).toBe(5);
      expect(fakeRedis.hashes.has("buffer:{ad_impressions}")).toBe(false);
    });

    it("atwBuffer falls back to DB / returns false on per-command pipeline tuple errors and keeps shards active while processing_index is non-empty", async () => {
      const fakeRedis = createFakeRedis();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const rpcMock = vi.fn(async () => ({ data: null, error: null }));
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        syncSqlAtwUpgradeNotifications: vi.fn(async () => {}),
      }));

      const atw = await import("../atwBuffer");
      atw.resetAtwActiveShardSweepForTest();

      const origPipeline = fakeRedis.pipeline;
      fakeRedis.pipeline = vi.fn(() => {
        const pipe = origPipeline();
        pipe.exec = vi.fn(async () => [
          [new Error("READONLY You can't write against a read only replica."), null],
          [null, 1],
        ]);
        return pipe;
      });

      await atw.bufferUserAtwIncrement("fallback@paayh.com", 0.5);
      expect(rpcMock).toHaveBeenCalledWith("bulk_apply_atw_deltas", {
        p_emails: ["fallback@paayh.com"],
        p_deltas: [0.5],
      });

      const bulkOk = await atw.bufferBulkUserAtwIncrements([{ email: "b@paayh.com", delta: 0.25 }]);
      expect(bulkOk).toBe(false);

      // Restore normal pipeline and verify active_shards is NOT cleared when :processing_index has a live young batch key
      fakeRedis.pipeline = origPipeline;
      const idxKey = "buffer:{atw_score_deltas}:processing_index";
      const youngKey = `buffer:{atw_score_deltas}:processing:${Date.now()}_young`;
      fakeRedis.hashes.set(youngKey, new Map([["inflight@paayh.com", "1.0"]]));
      fakeRedis.sets.set(idxKey, new Set([youngKey]));
      fakeRedis.hashes.set(atw.REDIS_KEY_ATW_ACTIVE_SHARDS, new Map([[atw.REDIS_KEY_ATW_BUFFER, "3"]]));

      await atw.flushAtwScoreBufferToDB();
      expect(fakeRedis.hashes.get(atw.REDIS_KEY_ATW_ACTIVE_SHARDS)?.get(atw.REDIS_KEY_ATW_BUFFER)).toBe("3");
    });

    it("bookmarkBuffers.flushBookmarkStateBuffersToDB skips idle EVALs via 1 pipelined EXISTS, gates orphan SSCAN, and honors shouldAbort", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-28T12:00:00Z"));
      const fakeRedis = createFakeRedis();
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      const rpcMock = vi.fn(async () => ({ data: 0, error: null }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));

      const bm = await import("../bookmarks/bookmarkBuffers");
      bm.resetBookmarkStateOrphanSweepStateForTest();

      await bm.flushBookmarkStateBuffersToDB();
      expect(fakeRedis.cmdCounts.EVAL || 0).toBe(0);
      expect(fakeRedis.cmdCounts.PIPELINE).toBe(1);

      // Second idle tick within 60s skips SSCAN and EVAL completely
      fakeRedis.resetCounts();
      vi.advanceTimersByTime(10_000);
      await bm.flushBookmarkStateBuffersToDB();
      expect(fakeRedis.cmdCounts.SSCAN || 0).toBe(0);
      expect(fakeRedis.cmdCounts.EVAL || 0).toBe(0);
      expect(fakeRedis.cmdCounts.PIPELINE).toBe(1);

      // shouldAbort stops immediately without issuing any Redis commands
      fakeRedis.resetCounts();
      const abortedRes = await bm.flushBookmarkStateBuffersToDB({ shouldAbort: () => true });
      expect(abortedRes).toEqual({ flushedCounts: 0, flushedViews: 0, cleanedBookmarkRows: 0 });
      expect(fakeRedis.cmdCounts.PIPELINE || 0).toBe(0);
    });

    it("marketTelemetryBuffer restores+cleans processing_index on checkAbort and handles HDEL fail in isMissingRpcError fallback", async () => {
      const fakeRedis = createFakeRedis();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const ctaMap = new Map<string, string>();
      for (let i = 0; i < 2; i++) {
        const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        ctaMap.set(`${id}|abort${i}@paayh.com|website`, "1");
      }
      fakeRedis.hashes.set("buffer:{admin_ad_cta_clicks}", ctaMap);

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));
      const telemetry = await import("../admin/marketTelemetryBuffer");
      telemetry.resetMarketTelemetryOrphanSweepStateForTest();

      let checks = 0;
      const abortRes = await telemetry.flushMarketTelemetryBuffersToDB({
        shouldAbort: () => ++checks >= 3,
      });
      expect(abortRes.aborted).toBe(true);
      expect(fakeRedis.hashes.get("buffer:{admin_ad_cta_clicks}")?.size).toBe(2);
      expect(fakeRedis.sets.get("buffer:{admin_ad_cta_clicks}:processing_index")?.size ?? 0).toBe(0);

      // isMissingRpcError fallback with 510 rows + HDEL failure preserves only uncommitted 10 rows
      const fbMap = new Map<string, string>();
      for (let i = 0; i < 510; i++) {
        const id = `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        fbMap.set(`${id}|fb${i}@paayh.com|website`, "1");
      }
      fakeRedis.hashes.set("buffer:{admin_ad_cta_clicks}", fbMap);
      fakeRedis.hdel.mockRejectedValue(new Error("hdel fail"));
      const rpcMock = vi.fn(async (name: string) => {
        if (name === "flush_ad_cta_clicks_batch") {
          return { data: null, error: { code: "42883", message: "function does not exist" } };
        }
        return { data: null, error: null };
      });
      vi.resetModules();
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));
      vi.doMock("@/lib/clickhouse", () => ({ streamCtaClicksToClickHouse: vi.fn(async () => false) }));
      const telemetry2 = await import("../admin/marketTelemetryBuffer");
      telemetry2.resetMarketTelemetryOrphanSweepStateForTest();

      const fbRes = await telemetry2.flushMarketTelemetryBuffersToDB();
      expect(fbRes.flushedCtaClicks).toBe(500);
      expect(fakeRedis.hashes.get("buffer:{admin_ad_cta_clicks}")?.size).toBe(10);
    });

    it("cron flush-impressions returns 503 in prod when Redis is in degraded/cooldown state", async () => {
      vi.stubEnv("CRON_SECRET", "cron-step3-secret");
      vi.stubEnv("NODE_ENV", "production");
      delete process.env.VITEST;
      const fakeRedis = createFakeRedis();
      vi.doMock("@/lib/authHelper", () => ({ verifyAdminUser: vi.fn(async () => null) }));
      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => true,
      }));
      const impFlush = vi.fn();
      vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: impFlush }));
      vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn() }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ flushMarketTelemetryBuffersToDB: vi.fn() }));
      vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({ flushBookmarkBuffersToDB: vi.fn() }));
      vi.doMock("@/lib/analytics/trafficRollupService", () => ({ flushTrafficRollupsToDB: vi.fn() }));
      vi.doMock("@/lib/clickhouse", () => ({
        getClickHouseClient: () => null,
        isClickHouseCircuitOpen: () => false,
        flushAllClickHouseQueues: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

      const { GET } = await import("../../app/api/cron/flush-impressions/route");
      const res = await GET(
        new NextRequest("http://localhost/api/cron/flush-impressions", {
          headers: { authorization: "Bearer cron-step3-secret" },
        })
      );
      expect(res.status).toBe(503);
      expect(impFlush).not.toHaveBeenCalled();
    });

    it("atwBuffer skips restore on ambiguous RPC timeout (57014) to prevent double-counting", async () => {
      const fakeRedis = createFakeRedis();
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: null, error: { code: "57014", message: "statement timeout" } })),
        },
      }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        syncSqlAtwUpgradeNotifications: vi.fn(async () => {}),
      }));

      const atw = await import("../atwBuffer");
      atw.resetAtwActiveShardSweepForTest();
      fakeRedis.hashes.set(atw.REDIS_KEY_ATW_BUFFER, new Map([["ambig@paayh.com", "2.5"]]));
      fakeRedis.hashes.set(atw.REDIS_KEY_ATW_ACTIVE_SHARDS, new Map([[atw.REDIS_KEY_ATW_BUFFER, "1"]]));

      await atw.flushAtwScoreBufferToDB();
      expect(fakeRedis.hashes.get(atw.REDIS_KEY_ATW_BUFFER)?.size ?? 0).toBe(0);
      expect(
        errSpy.mock.calls.some((c) => String(c[0]).includes("atw_flush_ambiguous_rpc_error_skipping_restore"))
      ).toBe(true);
    });

    it("marketTelemetryBuffer skips idle EVALs via 1 pipelined EXISTS and gates SSCAN orphan sweeps to 60s", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-28T12:00:00Z"));
      const fakeRedis = createFakeRedis();
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn() } }));

      const telemetry = await import("../admin/marketTelemetryBuffer");
      telemetry.resetMarketTelemetryOrphanSweepStateForTest();

      await telemetry.flushMarketTelemetryBuffersToDB();
      expect(fakeRedis.cmdCounts.EVAL || 0).toBe(0);
      expect(fakeRedis.cmdCounts.PIPELINE).toBe(1);

      fakeRedis.resetCounts();
      vi.advanceTimersByTime(10_000);
      await telemetry.flushMarketTelemetryBuffersToDB();
      expect(fakeRedis.cmdCounts.SSCAN || 0).toBe(0);
      expect(fakeRedis.cmdCounts.EVAL || 0).toBe(0);
      expect(fakeRedis.cmdCounts.PIPELINE).toBe(1);
    });

    it("marketTelemetryBuffer selectively restores uncommitted chunk 2 on HDEL failure without double-counting chunk 1", async () => {
      const fakeRedis = createFakeRedis();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const ctaMap = new Map<string, string>();
      for (let i = 0; i < 510; i++) {
        const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        ctaMap.set(`${id}|user${i}@paayh.com|website`, "1");
      }
      fakeRedis.hashes.set("buffer:{admin_ad_cta_clicks}", ctaMap);
      fakeRedis.hdel.mockRejectedValue(new Error("hdel down"));

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(async () => ({ data: null, error: null })) },
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamCtaClicksToClickHouse: vi.fn(async () => false),
      }));

      const telemetry = await import("../admin/marketTelemetryBuffer");
      telemetry.resetMarketTelemetryOrphanSweepStateForTest();

      const res = await telemetry.flushMarketTelemetryBuffersToDB();
      expect(res.flushedCtaClicks).toBe(500);
      const restored = fakeRedis.hashes.get("buffer:{admin_ad_cta_clicks}");
      // Only 10 uncommitted fields remain; committed 500 are NOT restored!
      expect(restored?.size).toBe(10);
      expect(restored?.has("00000000-0000-4000-8000-000000000000|user0@paayh.com|website")).toBe(false);
      expect(restored?.has("00000000-0000-4000-8000-000000000509|user509@paayh.com|website")).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Pipelined /api/seen & /api/campaigns/click hot paths
  // -------------------------------------------------------------------------
  describe("4. Pipelined /api/seen hot path preserves invariants", () => {
    it("batches the 7 initial Redis checks into 1 pipeline RTT while preserving EX 7500 replay burn", async () => {
      const secret = "step3-seen-secret";
      const adId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const email = "pipeviewer@paayh.com";
      const servedAt = Date.now() - 2000;
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);

      const fakeRedis = createFakeRedis();
      fakeRedis.strings.set(
        `ad:detail:${adId}`,
        JSON.stringify({
          id: adId,
          user_email: "owner@paayh.com",
          cost_per_impression: 10,
          impressions: 100,
          impression_count: 5,
          user_frequency_cap: 2,
          is_admin_post: false,
        })
      );
      fakeRedis.hashes.set(`user:freq_lifetime:${email}`, new Map([[adId, "0"]]));

      vi.stubEnv("EARN_TOKEN_SECRET", secret);
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
        isAdminEmail: () => false,
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdSeen: vi.fn(async () => 6),
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => ({ allowed: true, limit: 2, count: 1, resetInSeconds: 100 })),
        resolveDailyRetargetMultiplier: () => 1,
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({
          clicksCount: 11,
          isMonetized: false,
          atwTier: "ATW1",
          attentionWorthScore: 0.1,
          isExempt: false,
          milestoneNotified: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
        })),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdImpressionTelemetry: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/timeseriesBuffer", () => ({ recordLiveTimeseriesTick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/earn/claimPostProcess", () => ({ evictExhaustedAdCaches: vi.fn(async () => {}) }));

      const { POST } = await import("../../app/api/seen/route");
      const res = await POST(
        new NextRequest("http://localhost/api/seen", {
          method: "POST",
          body: JSON.stringify({ adId, token, servedAt }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.impressionCount).toBe(6);

      // Must have used pipeline (1 RTT) instead of 7 separate GET/HGET/EXISTS/SET calls
      expect(fakeRedis.cmdCounts.PIPELINE).toBe(1);
      const tokHash = crypto.createHash("sha256").update(token).digest("hex");
      expect(fakeRedis.ttls.get(`used:feed_progress:${tokHash}`)).toBe(7_500_000);
    });

    it("app/api/campaigns/click pipelines ad:detail prefetch and progress/freq_lifetime checks", async () => {
      const secret = "step3-click-secret";
      const adId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const email = "clickpipe@paayh.com";
      const servedAt = Date.now() - 2000;
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);

      const fakeRedis = createFakeRedis();
      fakeRedis.strings.set(
        `ad:detail:${adId}`,
        JSON.stringify({
          id: adId,
          ad_type: "product",
          user_email: "owner@paayh.com",
          cost_per_impression: 10,
          impressions: 100,
          impression_count: 5,
          user_frequency_cap: 2,
          is_admin_post: false,
          is_paused: false,
          allow_bookmark: true,
        })
      );
      fakeRedis.hashes.set(`user:freq_lifetime:${email}`, new Map([[adId, "0"]]));

      vi.stubEnv("EARN_TOKEN_SECRET", secret);
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/security/kinematicsEvaluator", () => ({
        evaluateKinematics: () => ({ isHuman: true }),
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => ({ allowed: true, limit: 2, count: 1, resetInSeconds: 100 })),
        resolveDailyRetargetMultiplier: () => 1,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: vi.fn(async () => {}),
        recordCoalescedAdSeen: vi.fn(async () => 6),
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({
          clicksCount: 12,
          isMonetized: false,
          atwTier: "ATW1",
          attentionWorthScore: 0.1,
          isExempt: false,
          milestoneNotified: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
        })),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));

      const { POST } = await import("../../app/api/campaigns/click/route");
      const res = await POST(
        new NextRequest("http://localhost/api/campaigns/click", {
          method: "POST",
          body: JSON.stringify({
            adId,
            clickType: "website",
            token,
            servedAt,
            isTrusted: true,
            telemetry: [
              { x: 10, y: 10, t: 0 },
              { x: 25, y: 18, t: 80 },
              { x: 40, y: 24, t: 160 },
            ],
          }),
          headers: { "content-type": "application/json" },
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.impressionCount).toBe(6);

      // Pipeline 1 = telemetry replay + ad:detail prefetch; Pipeline 2 = EXISTS progress + HGET freq_lifetime
      expect(fakeRedis.cmdCounts.PIPELINE).toBe(2);
      expect(fakeRedis.cmdCounts.GET || 0).toBe(0);
      expect(fakeRedis.cmdCounts.EXISTS || 0).toBe(0);
      expect(fakeRedis.cmdCounts.HGET || 0).toBe(0);
      const tokHash = crypto.createHash("sha256").update(token).digest("hex");
      expect(fakeRedis.ttls.get(`used:feed_progress:${tokHash}`)).toBe(7_500_000);
    });
  });

  // -------------------------------------------------------------------------
  // 5. ClickHouse HLL feature flag & 008 blueprint alignment
  // -------------------------------------------------------------------------
  describe("5. ClickHouse HLL (008) readiness & feature flag", () => {
    it("defaults to ad_daily_stats_dedup when CLICKHOUSE_USE_HLL_STATS is unset or false", async () => {
      delete process.env.CLICKHOUSE_USE_HLL_STATS;
      const queries: string[] = [];
      const mockClient = {
        query: vi.fn(async ({ query }: { query: string }) => {
          queries.push(query);
          return {
            json: async () => [{ ad_id: "ad-1", total_delivered: 10, event_date: "2026-12-28", views: 8, mutual_views: 2, earns: 1 }],
          };
        }),
        close: vi.fn(async () => {}),
      };

      vi.doMock("@clickhouse/client", () => ({
        createClient: vi.fn(() => mockClient),
        ClickHouseLogLevel: { OFF: "OFF" },
      }));
      vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test");
      vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");

      const ch = await import("../clickhouse");
      expect(ch.isClickHouseHllStatsEnabled()).toBe(false);
      await ch.getCampaignDeliveryCounts(["ad-1"]);
      await ch.getAdDailyStatsSeriesFromClickHouse(["ad-1"], "2026-12-01");
      await ch.getPlatformDailyImpressionSeriesFromClickHouse("2026-12-01");

      expect(queries).toHaveLength(3);
      for (const q of queries) {
        expect(q).toContain("ad_daily_stats_dedup");
        expect(q).not.toContain("ad_daily_stats_hll");
      }
    });

    it("queries ad_daily_stats_hll when CLICKHOUSE_USE_HLL_STATS=true and falls back to dedup on UNKNOWN_TABLE", async () => {
      vi.stubEnv("CLICKHOUSE_USE_HLL_STATS", "true");
      vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test");
      vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");

      const queries: string[] = [];
      let failHllMissing = false;
      const mockClient = {
        query: vi.fn(async ({ query }: { query: string }) => {
          queries.push(query);
          if (failHllMissing && query.includes("ad_daily_stats_hll")) {
            const err: any = new Error("Table default.ad_daily_stats_hll does not exist");
            err.code = "60";
            err.type = "UNKNOWN_TABLE";
            throw err;
          }
          return {
            json: async () => [{ ad_id: "ad-1", total_delivered: 12, event_date: "2026-12-28", views: 9, mutual_views: 3, earns: 2 }],
          };
        }),
        close: vi.fn(async () => {}),
      };

      vi.doMock("@clickhouse/client", () => ({
        createClient: vi.fn(() => mockClient),
        ClickHouseLogLevel: { OFF: "OFF" },
      }));
      vi.spyOn(console, "warn").mockImplementation(() => {});

      const ch = await import("../clickhouse");
      ch.resetClickHouseHllCooldownForTest();
      expect(ch.isClickHouseHllStatsEnabled()).toBe(true);

      const d = await ch.getCampaignDeliveryCounts(["ad-1"]);
      const s = await ch.getAdDailyStatsSeriesFromClickHouse(["ad-1"], "2026-12-01");
      const p = await ch.getPlatformDailyImpressionSeriesFromClickHouse("2026-12-01");
      expect(d["ad-1"]).toBe(12);
      expect(s?.[0].views).toBe(9);
      expect(p?.[0].mutual_views).toBe(3);
      expect(queries.every((q) => q.includes("ad_daily_stats_hll") && q.includes("uniqMerge("))).toBe(true);

      // Simulate missing table (code 60) -> cools down and falls back to ad_daily_stats_dedup
      queries.length = 0;
      failHllMissing = true;
      const fb = await ch.getCampaignDeliveryCounts(["ad-1"]);
      expect(fb["ad-1"]).toBe(12);
      expect(queries.some((q) => q.includes("ad_daily_stats_hll"))).toBe(true);
      expect(queries.some((q) => q.includes("ad_daily_stats_dedup"))).toBe(true);
    });

    it("008 blueprint aligns column names, MV predicates, and backfill comments with lib/clickhouse.ts", () => {
      const sql = fs.readFileSync(
        path.join(process.cwd(), "scripts/clickhouse/008_hll_scale_and_gdpr_cdc_blueprint.sql"),
        "utf8"
      );
      expect(sql).toContain("default.ad_daily_stats_hll");
      expect(sql).toContain("views_hll");
      expect(sql).toContain("mutual_views_hll");
      expect(sql).toContain("earns_hll");
      expect(sql).toContain("uniqStateIf(event_id");
      expect(sql).toContain("uniqMerge(views_hll)");
      expect(sql).toContain("CLICKHOUSE_USE_HLL_STATS");
      expect(sql).toContain("GRANT SELECT ON default.ad_daily_stats_hll");
    });
  });
});
