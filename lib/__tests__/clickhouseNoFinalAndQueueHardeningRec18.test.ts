import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { areSameRedisSlot } from "@/lib/redis/clusterKeys";

const REPO_ROOT = path.resolve(__dirname, "../..");

function createMockRedis(opts: { usePipeline?: boolean; supportEval?: boolean } = {}) {
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const counters = new Map<string, number>();
  const rpushCalls: Array<{ key: string; values: string[] }> = [];
  const incrbyCalls: Array<{ key: string; amount: number }> = [];

  const doRpush = (key: string, values: string[]) => {
    rpushCalls.push({ key, values: [...values] });
    const list = lists.get(key) || [];
    list.push(...values);
    lists.set(key, list);
    return list.length;
  };

  const doLtrim = (key: string, start: number, stop: number) => {
    const list = lists.get(key);
    if (!list) return "OK";
    const len = list.length;
    const s = start < 0 ? Math.max(0, len + start) : start;
    const e = stop < 0 ? len + stop : stop;
    lists.set(key, list.slice(s, e + 1));
    return "OK";
  };

  const client: {
    status: string;
    lists: Map<string, string[]>;
    sets: Map<string, Set<string>>;
    counters: Map<string, number>;
    rpushCalls: Array<{ key: string; values: string[] }>;
    incrbyCalls: Array<{ key: string; amount: number }>;
    rpush: ReturnType<typeof vi.fn>;
    ltrim: ReturnType<typeof vi.fn>;
    incrby: ReturnType<typeof vi.fn>;
    sadd: ReturnType<typeof vi.fn>;
    srem: ReturnType<typeof vi.fn>;
    sscan: ReturnType<typeof vi.fn>;
    exists: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
    lrange: ReturnType<typeof vi.fn>;
    pipeline?: ReturnType<typeof vi.fn>;
    eval?: ReturnType<typeof vi.fn>;
  } = {
    status: "ready",
    lists,
    sets,
    counters,
    rpushCalls,
    incrbyCalls,
    rpush: vi.fn(async (key: string, ...values: string[]) => doRpush(key, values)),
    ltrim: vi.fn(async (key: string, start: number, stop: number) => doLtrim(key, start, stop)),
    incrby: vi.fn(async (key: string, amount: number) => {
      incrbyCalls.push({ key, amount });
      const next = (counters.get(key) || 0) + amount;
      counters.set(key, next);
      return next;
    }),
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      const s = sets.get(key) || new Set<string>();
      for (const m of members) s.add(m);
      sets.set(key, s);
      return members.length;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      const s = sets.get(key);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) {
        if (s.delete(m)) removed++;
      }
      return removed;
    }),
    sscan: vi.fn(async (key: string, _cursor: string) => ["0", Array.from(sets.get(key) || [])]),
    exists: vi.fn(async (key: string) => (lists.has(key) || sets.has(key) ? 1 : 0)),
    del: vi.fn(async (key: string) => (lists.delete(key) ? 1 : 0)),
    lrange: vi.fn(async (key: string, start: number, stop: number) => {
      const list = lists.get(key) || [];
      return stop === -1 ? list.slice(start) : list.slice(start, stop + 1);
    }),
  };

  if (opts.usePipeline !== false) {
    client.pipeline = vi.fn(() => {
      const ops: Array<() => unknown> = [];
      const pipe = {
        rpush(key: string, ...values: string[]) {
          ops.push(() => doRpush(key, values));
          return pipe;
        },
        ltrim(key: string, start: number, stop: number) {
          ops.push(() => doLtrim(key, start, stop));
          return pipe;
        },
        async exec() {
          return ops.map((fn) => [null, fn()]);
        },
      };
      return pipe;
    });
  }

  if (opts.supportEval !== false) {
    client.eval = vi.fn(async (script: string, _numKeys: number, ...args: string[]) => {
      if (script.includes("LPOP") && script.includes("SADD")) {
        const [src, dst, _idx, countRaw] = args;
        const count = Number(countRaw) || 500;
        const srcList = lists.get(src) || [];
        const claimed: string[] = [];
        for (let i = 0; i < count; i++) {
          const item = srcList.shift();
          if (item === undefined) break;
          claimed.push(item);
        }
        if (srcList.length > 0) lists.set(src, srcList);
        else lists.delete(src);
        if (claimed.length > 0) {
          const dstList = lists.get(dst) || [];
          dstList.push(...claimed);
          lists.set(dst, dstList);
        }
        return claimed;
      }
      if (script.includes("Atomically capture oldest evicted overflow_dlq entries")) {
        const [queue, droppedKey, maxDepthRaw, maxInspectRaw] = args;
        const maxDepth = Number.isFinite(Number(maxDepthRaw)) ? Number(maxDepthRaw) : 50_000;
        const maxInspect = Number.isFinite(Number(maxInspectRaw)) ? Number(maxInspectRaw) : 500;
        const q = lists.get(queue) || [];
        if (q.length <= maxDepth) return [0, []];
        const overflow = q.length - maxDepth;
        const evicted = q.slice(0, maxInspect > 0 ? Math.min(overflow, maxInspect) : 0);
        q.splice(0, overflow);
        lists.set(queue, q);
        if (droppedKey) {
          counters.set(droppedKey, (counters.get(droppedKey) || 0) + overflow);
        }
        return [overflow, evicted];
      }
      if (script.includes("Spill oldest items from primary queue to overflow_dlq")) {
        const [queue, dlq, droppedKey, maxDepthRaw, maxDlqRaw] = args;
        const maxDepth = Number.isFinite(Number(maxDepthRaw)) ? Number(maxDepthRaw) : 100_000;
        const maxDlq = Number.isFinite(Number(maxDlqRaw)) ? Number(maxDlqRaw) : 50_000;
        const q = lists.get(queue) || [];
        if (q.length <= maxDepth) return [0, 0];
        const overflow = q.length - maxDepth;
        let spilled = 0;
        let dropped = 0;
        if (dlq && maxDlq > 0) {
          const evicted = q.splice(0, overflow);
          const dlqList = lists.get(dlq) || [];
          for (const item of evicted) {
            if (dlqList.length < maxDlq) {
              dlqList.push(item);
              spilled++;
            } else {
              dropped++;
            }
          }
          if (dlqList.length > 0) lists.set(dlq, dlqList);
        } else {
          q.splice(0, overflow);
          dropped = overflow;
        }
        lists.set(queue, q);
        if (dropped > 0 && droppedKey) {
          counters.set(droppedKey, (counters.get(droppedKey) || 0) + dropped);
        }
        return [spilled, dropped];
      }
      if (script.includes("LRANGE") && script.includes("overflow_dlq") === false && script.includes("maxDlqDepth")) {
        const [orphan, queue, idx, dlq, droppedKey, maxDepthRaw, maxDlqRaw] = args;
        const maxDepth = Number.isFinite(Number(maxDepthRaw)) ? Number(maxDepthRaw) : 100_000;
        const maxDlq = Number.isFinite(Number(maxDlqRaw)) ? Number(maxDlqRaw) : 50_000;
        const items = lists.get(orphan) || [];
        let spilled = 0;
        let dropped = 0;
        if (items.length > 0) {
          const q = lists.get(queue) || [];
          q.push(...items);
          if (q.length > maxDepth) {
            const overflow = q.length - maxDepth;
            const dlqList = lists.get(dlq) || [];
            for (let i = 0; i < overflow; i++) {
              const evicted = q.shift();
              if (evicted === undefined) break;
              if (dlqList.length < maxDlq) {
                dlqList.push(evicted);
                spilled++;
              } else {
                dropped++;
              }
            }
            if (dlqList.length > 0) lists.set(dlq, dlqList);
            if (dropped > 0) {
              counters.set(droppedKey, (counters.get(droppedKey) || 0) + dropped);
            }
          }
          lists.set(queue, q);
        }
        lists.delete(orphan);
        const s = sets.get(idx);
        if (s) s.delete(orphan);
        return [items.length, spilled, dropped];
      }
      return null;
    });
  }

  return client;
}

describe("Rec #18 (P2 #3): ClickHouse FINAL elimination & queue overflow/sharding hardening", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "test-secret");
    vi.stubEnv("CLICKHOUSE_DATABASE", "default");
    vi.stubEnv("PSEUDONYM_SALT", "rec18-test-salt-123456");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  describe("1. Eliminate FINAL on My Ads ClickHouse reads", () => {
    it("reads pre-aggregated AggregatingMergeTree ad_daily_stats_dedup without FINAL", async () => {
      const queries: Array<{ query: string; query_params?: Record<string, unknown> }> = [];
      vi.doMock("@/lib/redis", () => ({
        default: createMockRedis(),
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({
          query: vi.fn(async (args: { query: string; query_params?: Record<string, unknown> }) => {
            queries.push(args);
            return {
              json: async () => [
                { ad_id: "ad-1", total_delivered: "42" },
                { ad_id: "ad-2", total_delivered: 13 },
              ],
            };
          }),
        }),
      }));

      const ch = await import("@/lib/clickhouse");
      const counts = await ch.getCampaignDeliveryCounts(["ad-1", "ad-2"]);

      expect(counts).toEqual({ "ad-1": 42, "ad-2": 13 });
      expect(queries).toHaveLength(1);
      expect(queries[0].query).toContain("default.ad_daily_stats_dedup");
      expect(queries[0].query).toContain("uniqExactMerge(views_state) + uniqExactMerge(mutual_views_state)");
      expect(queries[0].query).not.toMatch(/uniqExactMerge\s*\([^)]*\+/i);
      expect(queries[0].query).toContain("WHERE ad_id IN ({adIds:Array(String)})");
      expect(queries[0].query).not.toMatch(/\bFINAL\b/i);
      expect(queries[0].query_params).toEqual({ adIds: ["ad-1", "ad-2"] });
    });

    it("falls back ad_daily_stats_dedup -> ad_daily_stats -> ad_impressions_v2 FINAL ONLY on UNKNOWN_TABLE and cools down for 10m", async () => {
      const queries: string[] = [];
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: createMockRedis(),
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({
          query: vi.fn(async (args: { query: string }) => {
            queries.push(args.query);
            if (args.query.includes("ad_daily_stats_dedup")) {
              const err: Error & { type?: string; code?: string } = new Error(
                "Table default.ad_daily_stats_dedup doesn't exist"
              );
              err.type = "UNKNOWN_TABLE";
              err.code = "60";
              throw err;
            }
            if (args.query.includes("ad_daily_stats")) {
              const err: Error & { type?: string; code?: string } = new Error(
                "Table default.ad_daily_stats doesn't exist"
              );
              err.type = "UNKNOWN_TABLE";
              err.code = "60";
              throw err;
            }
            return {
              json: async () => [{ ad_id: "ad-99", total_delivered: "8" }],
            };
          }),
        }),
      }));

      const ch = await import("@/lib/clickhouse");

      const first = await ch.getCampaignDeliveryCounts(["ad-99"]);
      expect(first).toEqual({ "ad-99": 8 });
      expect(queries).toHaveLength(3);
      expect(queries[0]).toContain("default.ad_daily_stats_dedup");
      expect(queries[1]).toContain("default.ad_daily_stats");
      expect(queries[1]).toContain("sum(views + mutual_views)");
      expect(queries[2]).toContain("default.ad_impressions_v2 FINAL");
      expect(queries[2]).toContain("lower(interaction_type) IN");
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("005_dedup_ad_daily_stats_views.sql"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("004_ad_daily_stats_mv.sql"));

      // Second call during 10m cooldown skips both doomed rollup queries (only 1 query fired)
      const second = await ch.getCampaignDeliveryCounts(["ad-99"]);
      expect(second).toEqual({ "ad-99": 8 });
      expect(queries).toHaveLength(4);
      expect(queries[3]).toContain("default.ad_impressions_v2 FINAL");
    });

    it("suppresses FINAL fallback on UNKNOWN_TABLE when CLICKHOUSE_ALLOW_FINAL_FALLBACK=false", async () => {
      vi.stubEnv("CLICKHOUSE_ALLOW_FINAL_FALLBACK", "false");
      const queries: string[] = [];
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: createMockRedis(),
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({
          query: vi.fn(async (args: { query: string }) => {
            queries.push(args.query);
            const err: Error & { code?: string } = new Error("Unknown table");
            err.code = "60";
            throw err;
          }),
        }),
      }));

      const ch = await import("@/lib/clickhouse");
      const res1 = await ch.getCampaignDeliveryCounts(["ad-1"]);
      const res2 = await ch.getCampaignDeliveryCounts(["ad-1"]);

      expect(res1).toEqual({});
      expect(res2).toEqual({});
      expect(queries).toHaveLength(2);
      expect(queries[0]).toContain("default.ad_daily_stats_dedup");
      expect(queries[1]).toContain("default.ad_daily_stats");
      expect(queries[0]).not.toMatch(/\bFINAL\b/i);
      expect(queries[1]).not.toMatch(/\bFINAL\b/i);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("clickhouse_dedup_rollup_table_missing"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("clickhouse_rollup_table_missing"));
    });

    it("never fires a FINAL fallback on non-UNKNOWN_TABLE errors (e.g. HTTP 500 or timeout)", async () => {
      const queries: string[] = [];
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: createMockRedis(),
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({
          query: vi.fn(async (args: { query: string }) => {
            queries.push(args.query);
            const err: Error & { code?: string } = new Error("HTTP 500 Internal Server Error");
            err.code = "500";
            throw err;
          }),
        }),
      }));

      const ch = await import("@/lib/clickhouse");
      const res = await ch.getCampaignDeliveryCounts(["ad-err-1", "ad-err-2"]);

      expect(res).toEqual({});
      expect(Object.keys(res)).toHaveLength(0); // never synthesizes 0 entries
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain("default.ad_daily_stats");
      expect(queries[0]).not.toMatch(/\bFINAL\b/i);
      expect(warnSpy).toHaveBeenCalled();
    });

    it("short-circuits empty/blank adIds arrays without hitting ClickHouse and never triggers FINAL on UNKNOWN_DATABASE or missing column", async () => {
      const queries: Array<{ query: string; query_params?: Record<string, unknown> }> = [];
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: createMockRedis(),
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));

      let mode: "ok" | "unknown_db" | "missing_col" = "ok";
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({
          query: vi.fn(async (args: { query: string; query_params?: Record<string, unknown> }) => {
            queries.push(args);
            if (mode === "unknown_db") {
              const err: Error & { type?: string; code?: string } = new Error(
                "Database analytics does not exist"
              );
              err.type = "UNKNOWN_DATABASE";
              err.code = "81";
              throw err;
            }
            if (mode === "missing_col") {
              throw new Error("Column mutual_views does not exist");
            }
            return { json: async () => [{ ad_id: "ad-clean", total_delivered: "5" }] };
          }),
        }),
      }));

      const ch = await import("@/lib/clickhouse");

      expect(await ch.getCampaignDeliveryCounts([])).toEqual({});
      expect(await ch.getCampaignDeliveryCounts(["", "   "])).toEqual({});
      expect(queries).toHaveLength(0);

      // Trims and deduplicates IDs before querying
      expect(await ch.getCampaignDeliveryCounts([" ad-clean ", "ad-clean", ""])).toEqual({
        "ad-clean": 5,
      });
      expect(queries).toHaveLength(1);
      expect(queries[0].query_params).toEqual({ adIds: ["ad-clean"] });

      // UNKNOWN_DATABASE must NOT fire FINAL fallback or log clickhouse_rollup_table_missing
      mode = "unknown_db";
      expect(await ch.getCampaignDeliveryCounts(["ad-db"])).toEqual({});
      expect(queries).toHaveLength(2);
      expect(queries[1].query).not.toMatch(/\bFINAL\b/i);

      // Missing column ("does not exist" without UNKNOWN_TABLE) must NOT fire FINAL fallback
      mode = "missing_col";
      expect(await ch.getCampaignDeliveryCounts(["ad-col"])).toEqual({});
      expect(queries).toHaveLength(3);
      expect(queries[2].query).not.toMatch(/\bFINAL\b/i);

      const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(warnings).not.toContain("clickhouse_rollup_table_missing");
    });
  });

  describe("2. Queue depth configuration, sharding, and zero silent overflow drops", () => {
    it("defaults MAX_REDIS_QUEUE_DEPTH higher than 50k and clamps env overrides safely", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: createMockRedis(),
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      const ch = await import("@/lib/clickhouse");

      expect(ch.DEFAULT_MAX_REDIS_QUEUE_DEPTH).toBe(100_000);
      expect(ch.resolveMaxRedisQueueDepth({})).toBe(100_000);
      expect(ch.resolveMaxRedisQueueDepth({ CH_MAX_REDIS_QUEUE_DEPTH: "250000" })).toBe(250_000);
      expect(ch.resolveMaxRedisQueueDepth({ CH_MAX_REDIS_QUEUE_DEPTH: "50" })).toBe(1_000);
      expect(ch.resolveMaxRedisQueueDepth({ CH_MAX_REDIS_QUEUE_DEPTH: "99999999" })).toBe(1_000_000);
      expect(ch.resolveRedisQueueShards({})).toBe(1);
      expect(ch.resolveRedisQueueShards({ CH_REDIS_QUEUE_SHARDS: "4" })).toBe(4);
      expect(ch.resolveRedisQueueShards({ CH_REDIS_QUEUE_SHARDS: "999" })).toBe(32);
    });

    it("spills oldest items to overflow_dlq on pipeline overflow (never drops silently), and increments dropped_count when DLQ is disabled", async () => {
      vi.stubEnv("CH_MAX_REDIS_QUEUE_DEPTH", "1000");
      const mockRedis = createMockRedis({ usePipeline: true });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));

      const ch = await import("@/lib/clickhouse");
      // Pre-fill queue to exact cap (1000 items)
      mockRedis.lists.set(
        ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue,
        Array.from({ length: 1000 }, (_, i) => JSON.stringify({ event_id: `old-${i}` }))
      );

      const ok = await ch.streamImpressionsToClickHouse([
        { event_id: "new-1", ad_id: "ad-1", user_email: "overflow@example.com", cost_per_impression: 1, interaction_type: "view" },
        { event_id: "new-2", ad_id: "ad-1", user_email: "overflow@example.com", cost_per_impression: 1, interaction_type: "view" },
        { event_id: "new-3", ad_id: "ad-1", user_email: "overflow@example.com", cost_per_impression: 1, interaction_type: "view" },
      ]);

      expect(ok).toBe(true);
      // Oldest 3 items spilled to overflow_dlq instead of being dropped via LTRIM
      const dlq = mockRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.overflowQueue) || [];
      expect(dlq).toHaveLength(3);
      expect(JSON.parse(dlq[0]).event_id).toBe("old-0");
      expect(JSON.parse(dlq[2]).event_id).toBe("old-2");
      expect(mockRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue)).toHaveLength(1000);
      expect(ch.getClickHouseQueueTelemetry().totalSpilledLocal).toBe(3);
      expect(ch.getClickHouseQueueTelemetry().totalDroppedLocal).toBe(0);
      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(warned).toContain("clickhouse_queue_overflow_spilled_to_dlq");
      expect(warned).not.toContain("overflow@example.com");

      // When DLQ is disabled (maxDlqDepth = 0), overflow drops and increments dropped_count loudly
      vi.stubEnv("CH_MAX_OVERFLOW_DLQ_DEPTH", "0");
      await ch.streamImpressionsToClickHouse([
        { event_id: "new-4", ad_id: "ad-1", user_email: "overflow@example.com", cost_per_impression: 1, interaction_type: "view" },
        { event_id: "new-5", ad_id: "ad-1", user_email: "overflow@example.com", cost_per_impression: 1, interaction_type: "view" },
      ]);
      expect(mockRedis.counters.get("ch:{impressions}:dropped_count")).toBe(2);
      const logged = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain("clickhouse_queue_overflow_dropped");
      expect(logged).toContain('"dropped_count":2');
      expect(logged).toContain('"severity":"CRITICAL"');
      expect(logged).not.toContain("overflow@example.com");
    });

    it("spills oldest items to overflow_dlq on non-pipeline rpush overflow without silent LTRIM loss", async () => {
      vi.stubEnv("CH_MAX_REDIS_QUEUE_DEPTH", "1000");
      const mockRedis = createMockRedis({ usePipeline: false });
      vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));

      const ch = await import("@/lib/clickhouse");
      mockRedis.lists.set(
        ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue,
        Array.from({ length: 1000 }, (_, i) => JSON.stringify({ event_id: `np-${i}` }))
      );

      await ch.streamImpressionsToClickHouse([
        { event_id: "np-new-1", ad_id: "ad-1", user_email: "np@example.com", cost_per_impression: 1, interaction_type: "view" },
        { event_id: "np-new-2", ad_id: "ad-1", user_email: "np@example.com", cost_per_impression: 1, interaction_type: "view" },
      ]);

      const dlq = mockRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.overflowQueue) || [];
      expect(dlq).toHaveLength(2);
      expect(JSON.parse(dlq[0]).event_id).toBe("np-0");
      expect(JSON.parse(dlq[1]).event_id).toBe("np-1");
      expect(mockRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue)).toHaveLength(1000);
      expect(mockRedis.counters.get("ch:{impressions}:dropped_count")).toBeUndefined();
    });

    it("shards queues across Cluster-safe hash-tagged slots, drains ALL shards + overflow_dlq, and leaves zero events stranded", async () => {
      vi.stubEnv("CH_REDIS_QUEUE_SHARDS", "4");
      const mockRedis = createMockRedis({ usePipeline: true, supportEval: true });
      const insertedEventIds: string[] = [];

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({
          insert: vi.fn(async (args: { table: string; values: Array<{ event_id: string }> }) => {
            insertedEventIds.push(...args.values.map((v) => v.event_id));
          }),
        }),
      }));

      const ch = await import("@/lib/clickhouse");
      const shards = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions);
      expect(shards).toHaveLength(4);
      expect(shards[0].queue).toBe("ch:{impressions}:queue");
      expect(shards[1].queue).toBe("ch:{impressions:1}:queue");
      expect(shards[2].queue).toBe("ch:{impressions:2}:queue");
      expect(shards[3].queue).toBe("ch:{impressions:3}:queue");

      for (const s of shards) {
        expect(
          areSameRedisSlot(
            s.queue,
            `${s.processingPrefix}1700000000000:abcd`,
            s.processingIndex,
            s.droppedCounter,
            s.overflowQueue
          )
        ).toBe(true);
      }

      // 8 sequential enqueue calls distribute evenly across all 4 shards (2 each)
      for (let i = 0; i < 8; i++) {
        const ok = await ch.streamImpressionsToClickHouse([
          {
            event_id: `evt-shard-${i}`,
            ad_id: "ad-viral", // even a single viral ad spreads across all shards!
            user_email: `u${i}@example.com`,
            cost_per_impression: 1,
            interaction_type: "view",
          },
        ]);
        expect(ok).toBe(true);
      }

      for (const s of shards) {
        expect(mockRedis.lists.get(s.queue)).toHaveLength(2);
      }

      // Seed an event in shard 2's overflow_dlq to prove DLQ draining works too
      mockRedis.lists.set(shards[2].overflowQueue, [
        JSON.stringify({
          event_id: "evt-dlq-stranded-check",
          event_ver: 1735020000000,
          event_time: "2026-12-25 12:00:00.000",
          event_date: "2026-12-25",
          ad_id: "ad-dlq",
          user_hash: "u_dlqhash",
          cost_per_impression: 2,
          interaction_type: "view",
          device_type: "mobile",
          country: "NG",
          count_delta: 1,
        }),
      ]);

      const flushed = await ch.flushClickHouseQueue();
      expect(flushed).toBe(true);

      // Every single event across all 4 shards + overflow_dlq was drained
      expect(insertedEventIds).toHaveLength(9);
      for (let i = 0; i < 8; i++) {
        expect(insertedEventIds).toContain(`evt-shard-${i}`);
      }
      expect(insertedEventIds).toContain("evt-dlq-stranded-check");
      for (const s of shards) {
        expect(mockRedis.lists.get(s.queue) || []).toHaveLength(0);
        expect(mockRedis.lists.get(s.overflowQueue) || []).toHaveLength(0);
      }
    });

    it("recovers orphaned processing keys across ALL shards and spills overflow to overflow_dlq before dropping", async () => {
      vi.stubEnv("CH_REDIS_QUEUE_SHARDS", "2");
      vi.stubEnv("CH_MAX_REDIS_QUEUE_DEPTH", "1000");
      vi.stubEnv("CH_MAX_OVERFLOW_DLQ_DEPTH", "1");

      const mockRedis = createMockRedis({ usePipeline: true, supportEval: true });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));

      const ch = await import("@/lib/clickhouse");
      const shards = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions);
      const shard1 = shards[1];

      // Pre-fill shard 1 queue to capacity (1000) and attach an orphan batch of 2 events
      mockRedis.lists.set(
        shard1.queue,
        Array.from({ length: 1000 }, (_, i) => JSON.stringify({ event_id: `s1-${i}` }))
      );
      const orphanKey = `${shard1.processingPrefix}${Date.now() - 10 * 60 * 1000}:orphan01`;
      mockRedis.lists.set(orphanKey, [
        JSON.stringify({ event_id: "orph-1" }),
        JSON.stringify({ event_id: "orph-2" }),
      ]);
      mockRedis.sets.set(shard1.processingIndex, new Set([orphanKey]));

      const recovered = await ch.recoverOrphanedClickHouseProcessingKeys();
      expect(recovered).toBe(2);
      // 1 event spilled to overflow_dlq, 1 dropped because maxDlqDepth = 1
      expect(mockRedis.lists.get(shard1.overflowQueue)).toHaveLength(1);
      expect(mockRedis.counters.get(shard1.droppedCounter)).toBe(1);

      const telemetry = ch.getClickHouseQueueTelemetry();
      expect(telemetry.totalSpilledLocal).toBe(1);
      expect(telemetry.totalDroppedLocal).toBe(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("clickhouse_queue_overflow_spilled_to_dlq"));
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("orphan_recovery_dlq_full"));
    });

    it("logs CRITICAL structured error when bounded L1 fallback overflows", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: { status: "close" },
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => true,
      }));
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({
          insert: vi.fn(async () => {
            throw new Error("offline");
          }),
        }),
      }));

      const ch = await import("@/lib/clickhouse");
      const batch = Array.from({ length: 10_005 }, (_, i) => ({
        event_id: `l1-${i}`,
        ad_id: "ad-l1",
        user_email: "l1@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      }));

      const ok = await ch.streamImpressionsToClickHouse(batch);
      expect(ok).toBe(true);
      expect(ch.getClickHouseQueueTelemetry().droppedLocalByKey["l1:ad_impressions_v2"]).toBe(5);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("l1_overflow_trim"));
      expect(errSpy.mock.calls.flat().join(" ")).not.toContain("l1@example.com");
    });

    it("attributes overflow_dlq trim drops to the overflow_dlq key and safely handles disabled DLQ retries without fake dropped_count", async () => {
      vi.stubEnv("CH_MAX_OVERFLOW_DLQ_DEPTH", "1000");
      const mockRedis = createMockRedis({ usePipeline: true, supportEval: true });
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({
          insert: vi.fn(async () => {
            throw new Error("HTTP 500 transient");
          }),
        }),
      }));

      const ch = await import("@/lib/clickhouse");
      const spec = ch.CLICKHOUSE_REDIS_QUEUES.impressions;
      expect(ch.getClickHouseQueueShards(spec, Number.NaN)).toHaveLength(1);

      // Fill overflow_dlq to cap (1000) so draining + retrying 1 item overflows overflow_dlq
      mockRedis.lists.set(
        spec.overflowQueue,
        Array.from({ length: 1000 }, (_, i) =>
          JSON.stringify({
            event_id: `dlq-${i}`,
            event_ver: 1735020000000 + i,
            event_time: "2026-12-25 12:00:00.000",
            event_date: "2026-12-25",
            ad_id: "ad-dlq",
            user_hash: "u_dlq",
            cost_per_impression: 1,
            interaction_type: "view",
            device_type: "mobile",
            country: "NG",
            count_delta: 1,
          })
        )
      );

      // Wait: claiming drains batch of 500 from DLQ (leaving 500), so requeue of 500 stays at 1000.
      // Put 1002 items in DLQ and verify draining batch of 500 -> fails -> requeues 500 -> 1002 > 1000 -> trims 2.
      mockRedis.lists.get(spec.overflowQueue)!.push(
        JSON.stringify({
          event_id: "dlq-1000",
          event_ver: 1735020001000,
          event_time: "2026-12-25 12:00:00.000",
          event_date: "2026-12-25",
          ad_id: "ad-dlq",
          user_hash: "u_dlq",
          cost_per_impression: 1,
          interaction_type: "view",
          device_type: "mobile",
          country: "NG",
          count_delta: 1,
        }),
        JSON.stringify({
          event_id: "dlq-1001",
          event_ver: 1735020001001,
          event_time: "2026-12-25 12:00:00.000",
          event_date: "2026-12-25",
          ad_id: "ad-dlq",
          user_hash: "u_dlq",
          cost_per_impression: 1,
          interaction_type: "view",
          device_type: "mobile",
          country: "NG",
          count_delta: 1,
        })
      );

      const flushed = await ch.flushClickHouseQueue();
      expect(flushed).toBe(false);
      const telemetry = ch.getClickHouseQueueTelemetry();
      expect(telemetry.droppedLocalByKey[spec.overflowQueue]).toBe(2);
      expect(telemetry.droppedLocalByKey[spec.queue]).toBeUndefined();
      expect(mockRedis.counters.get(spec.droppedCounter)).toBe(2);
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(`"queue":"${spec.overflowQueue}"`));

      // Now disable DLQ (maxDlqDepth = 0) and drain a single retryable item from overflow_dlq:
      // it must fall back to primary spec.queue without falsely incrementing dropped_count.
      vi.stubEnv("CH_MAX_OVERFLOW_DLQ_DEPTH", "0");
      mockRedis.lists.set(spec.overflowQueue, [
        JSON.stringify({
          event_id: "dlq-disabled-1",
          event_ver: 1735020002000,
          event_time: "2026-12-25 12:00:00.000",
          event_date: "2026-12-25",
          ad_id: "ad-dlq",
          user_hash: "u_dlq",
          cost_per_impression: 1,
          interaction_type: "view",
          device_type: "mobile",
          country: "NG",
          count_delta: 1,
        }),
      ]);
      mockRedis.lists.delete(spec.queue);

      await ch.flushClickHouseQueue();
      expect(mockRedis.lists.get(spec.queue)).toHaveLength(1);
      expect(mockRedis.lists.get(spec.overflowQueue) || []).toHaveLength(0);
      expect(mockRedis.counters.get(spec.droppedCounter)).toBe(2); // unchanged!
    });
  });

  describe("3. eventBusAdapter routing when configured", () => {
    it("routes impressions, ctaClicks, and trafficGeo through http_proxy and falls back to sharded Redis on failure", async () => {
      vi.stubEnv("EVENT_BUS_MODE", "http_proxy");
      vi.stubEnv("EVENT_BUS_HTTP_URL", "https://kafka-proxy.internal");
      vi.stubEnv("CH_REDIS_QUEUE_SHARDS", "2");

      const mockRedis = createMockRedis({ usePipeline: true, supportEval: true });
      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));

      let shouldFailHttp = false;
      const fetchMock = vi.fn(async () =>
        shouldFailHttp
          ? new Response("down", { status: 500 })
          : new Response(JSON.stringify({ offsets: [{ partition: 0, offset: 1 }] }), { status: 200 })
      );
      vi.stubGlobal("fetch", fetchMock);

      const ch = await import("@/lib/clickhouse");
      expect(ch.getClickHouseEventBusMode()).toBe("http_proxy");

      expect(
        await ch.streamImpressionsToClickHouse([
          { event_id: "eb-imp-1", event_ver: 1735020001000, ad_id: "ad-1", user_email: "a@example.com", cost_per_impression: 1, interaction_type: "view" },
        ])
      ).toBe(true);
      expect(
        await ch.streamCtaClicksToClickHouse([
          { event_id: "eb-cta-1", event_ver: 1735020002000, ad_id: "ad-1", user_email: "a@example.com", click_type: "whatsapp" },
        ])
      ).toBe(true);
      expect(
        await ch.streamTrafficGeoRollupsToClickHouse([
          { day_date: "2026-12-25", country_code: "NG", city: "Lagos", visits: 10 },
        ])
      ).toBe(true);

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(mockRedis.rpushCalls).toHaveLength(0);

      // Now simulate proxy outage -> fallback lands in sharded Redis with original event_id/event_ver
      shouldFailHttp = true;
      expect(
        await ch.streamImpressionsToClickHouse([
          { event_id: "eb-imp-fb", event_ver: 1735020003000, ad_id: "ad-1", user_email: "b@example.com", cost_per_impression: 2, interaction_type: "view" },
        ])
      ).toBe(true);
      expect(mockRedis.rpushCalls).toHaveLength(1);
      expect(mockRedis.rpushCalls[0].key).toMatch(/^ch:\{impressions(?::1)?\}:queue$/);
      const fallbackRow = JSON.parse(mockRedis.rpushCalls[0].values[0]);
      expect(fallbackRow.event_id).toBe("eb-imp-fb");
      expect(fallbackRow.event_ver).toBe(1735020003000);
      expect(fallbackRow.user_email).toBeUndefined();
    });
  });

  describe("4. ClickHouse SQL & bootstrap alignment", () => {
    it("000_new_account_bootstrap.sql and 004_ad_daily_stats_mv.sql include ad_daily_stats rollup without FINAL reads", () => {
      const sql000 = fs.readFileSync(
        path.join(REPO_ROOT, "scripts/clickhouse/000_new_account_bootstrap.sql"),
        "utf8"
      );
      const sql004 = fs.readFileSync(
        path.join(REPO_ROOT, "scripts/clickhouse/004_ad_daily_stats_mv.sql"),
        "utf8"
      );
      expect(sql000).toContain("CREATE TABLE IF NOT EXISTS default.ad_daily_stats");
      expect(sql000).toContain("CREATE MATERIALIZED VIEW IF NOT EXISTS default.ad_daily_stats_impressions_mv");
      expect(sql000).toContain("CREATE MATERIALIZED VIEW IF NOT EXISTS default.ad_daily_stats_clicks_mv");
      expect(sql004).toContain("sum(views + mutual_views) AS total_delivered");
    });
  });
});
