import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { areSameRedisSlot } from "@/lib/redis/clusterKeys";

interface Step2MockRedisOptions {
  supportActiveShardHash?: boolean;
  supportPipeHincrby?: boolean;
  supportEval?: boolean;
  evalThrowsNoPerm?: boolean;
  onBeforeClearActiveShard?: (activeKey: string, shardField: string, observedGen: string) => void;
}

function createStep2MockRedis(opts: Step2MockRedisOptions = {}) {
  const supportActiveHash = opts.supportActiveShardHash !== false;
  const supportPipeHincrby = opts.supportPipeHincrby !== false;
  const supportEval = opts.supportEval !== false;

  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const hashes = new Map<string, Map<string, string>>();
  const strings = new Map<string, string>();
  const counters = new Map<string, number>();

  const commandLog: Array<{ cmd: string; key?: string; args?: unknown[] }> = [];
  const evalQueueKeys: string[] = [];

  const getHash = (key: string) => {
    let h = hashes.get(key);
    if (!h) {
      h = new Map<string, string>();
      hashes.set(key, h);
    }
    return h;
  };

  const doRpush = (key: string, values: string[]) => {
    commandLog.push({ cmd: "RPUSH", key, args: [values.length] });
    const list = lists.get(key) || [];
    list.push(...values);
    lists.set(key, list);
    return list.length;
  };

  const doLtrim = (key: string, start: number, stop: number) => {
    commandLog.push({ cmd: "LTRIM", key, args: [start, stop] });
    const list = lists.get(key);
    if (!list) return "OK";
    const len = list.length;
    const s = start < 0 ? Math.max(0, len + start) : start;
    const e = stop < 0 ? len + stop : stop;
    lists.set(key, list.slice(s, e + 1));
    return "OK";
  };

  const doHincrby = (key: string, field: string, amount: number) => {
    commandLog.push({ cmd: "HINCRBY", key, args: [field, amount] });
    const h = getHash(key);
    const next = (Number(h.get(field)) || 0) + amount;
    h.set(field, String(next));
    return next;
  };

  const client: Record<string, any> = {
    status: "ready",
    lists,
    sets,
    hashes,
    strings,
    counters,
    commandLog,
    evalQueueKeys,
    set: vi.fn(async (key: string, val: string, ...args: unknown[]) => {
      commandLog.push({ cmd: "SET", key, args });
      if (args.includes("NX") && strings.has(key)) return null;
      strings.set(key, val);
      return "OK";
    }),
    rpush: vi.fn(async (key: string, ...values: string[]) => doRpush(key, values)),
    ltrim: vi.fn(async (key: string, start: number, stop: number) => doLtrim(key, start, stop)),
    incrby: vi.fn(async (key: string, amount: number) => {
      commandLog.push({ cmd: "INCRBY", key, args: [amount] });
      const next = (counters.get(key) || 0) + amount;
      counters.set(key, next);
      return next;
    }),
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      commandLog.push({ cmd: "SADD", key, args: members });
      const s = sets.get(key) || new Set<string>();
      for (const m of members) s.add(m);
      sets.set(key, s);
      return members.length;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      commandLog.push({ cmd: "SREM", key, args: members });
      const s = sets.get(key);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) {
        if (s.delete(m)) removed++;
      }
      return removed;
    }),
    sscan: vi.fn(async (key: string, _cursor: string) => {
      commandLog.push({ cmd: "SSCAN", key });
      return ["0", Array.from(sets.get(key) || [])];
    }),
    exists: vi.fn(async (key: string) => {
      commandLog.push({ cmd: "EXISTS", key });
      return lists.has(key) || sets.has(key) ? 1 : 0;
    }),
    del: vi.fn(async (key: string) => {
      commandLog.push({ cmd: "DEL", key });
      return lists.delete(key) ? 1 : 0;
    }),
    lrange: vi.fn(async (key: string, start: number, stop: number) => {
      commandLog.push({ cmd: "LRANGE", key, args: [start, stop] });
      const list = lists.get(key) || [];
      return stop === -1 ? list.slice(start) : list.slice(start, stop + 1);
    }),
    lmove: vi.fn(async (src: string, dst: string, from: string, to: string) => {
      commandLog.push({ cmd: "LMOVE", key: src, args: [dst, from, to] });
      const srcList = lists.get(src);
      if (!srcList || srcList.length === 0) return null;
      const item = from === "LEFT" ? srcList.shift()! : srcList.pop()!;
      if (srcList.length === 0) lists.delete(src);
      const dstList = lists.get(dst) || [];
      if (to === "RIGHT") dstList.push(item);
      else dstList.unshift(item);
      lists.set(dst, dstList);
      return item;
    }),
    pipeline: vi.fn(() => {
      const ops: Array<() => unknown> = [];
      const pipe: Record<string, any> = {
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
      if (supportActiveHash && supportPipeHincrby) {
        pipe.hincrby = (key: string, field: string, amount: number) => {
          ops.push(() => doHincrby(key, field, amount));
          return pipe;
        };
      }
      return pipe;
    }),
  };

  if (supportActiveHash) {
    client.hgetall = vi.fn(async (key: string) => {
      commandLog.push({ cmd: "HGETALL", key });
      const h = hashes.get(key);
      if (!h) return {};
      return Object.fromEntries(h.entries());
    });
    client.hincrby = vi.fn(async (key: string, field: string, amount: number) =>
      doHincrby(key, field, amount)
    );
    client.hget = vi.fn(async (key: string, field: string) => {
      commandLog.push({ cmd: "HGET", key, args: [field] });
      return hashes.get(key)?.get(field) ?? null;
    });
    client.hdel = vi.fn(async (key: string, ...fields: string[]) => {
      commandLog.push({ cmd: "HDEL", key, args: fields });
      const h = hashes.get(key);
      if (!h) return 0;
      let removed = 0;
      for (const f of fields) {
        if (h.delete(f)) removed++;
      }
      if (h.size === 0) hashes.delete(key);
      return removed;
    });
  }

  if (supportEval) {
    client.eval = vi.fn(async (script: string, _numKeys: number, ...args: string[]) => {
      if (opts.evalThrowsNoPerm) {
        throw new Error("NOPERM this user has no permissions to run the 'eval' command");
      }

      if (script.includes("HGET") && script.includes("HDEL")) {
        const [activeKey, shardField, observedGen] = args;
        opts.onBeforeClearActiveShard?.(activeKey, shardField, observedGen);
        commandLog.push({ cmd: "EVAL_CLEAR_ACTIVE", key: activeKey, args: [shardField, observedGen] });
        const h = hashes.get(activeKey);
        if (h && h.get(shardField) === observedGen) {
          h.delete(shardField);
          if (h.size === 0) hashes.delete(activeKey);
          return 1;
        }
        return 0;
      }

      if (script.includes("LPOP") && script.includes("SADD")) {
        const [src, dst, _idx, countRaw] = args;
        commandLog.push({ cmd: "EVAL_CLAIM", key: src });
        evalQueueKeys.push(src);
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

      if (script.includes("LRANGE") && script.includes("maxDlqDepth")) {
        const [orphan, queue, idx, dlq, droppedKey, maxDepthRaw, maxDlqRaw] = args;
        commandLog.push({ cmd: "EVAL_RECOVER", key: orphan });
        const maxDepth = Number(maxDepthRaw) || 100_000;
        const maxDlq = Number(maxDlqRaw) || 50_000;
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
        sets.get(idx)?.delete(orphan);
        return [items.length, spilled, dropped];
      }

      // Lock release script
      if (script.includes('redis.call("get", KEYS[1]) == ARGV[1]')) {
        const [lockKey, owner] = args;
        commandLog.push({ cmd: "EVAL_UNLOCK", key: lockKey });
        if (strings.get(lockKey) === owner) {
          strings.delete(lockKey);
          return 1;
        }
        return 0;
      }

      return null;
    });
  }

  return client;
}

describe("Step 2 (P0 #2): Idle Upstash burn elimination & dead circuit breaker fix", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("@/lib/clickhouse");
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "test-secret");
    vi.stubEnv("CLICKHOUSE_DATABASE", "default");
    vi.stubEnv("PSEUDONYM_SALT", "step2-test-salt-123456");
    vi.stubEnv("CH_REDIS_QUEUE_SHARDS", "16");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("issues only 3 HGETALL commands (0 Lua EVALs, 0 SSCANs) when idle with CH_REDIS_QUEUE_SHARDS=16", async () => {
    const mockRedis = createStep2MockRedis();
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({ insert: vi.fn(async () => {}) }),
    }));

    const ch = await import("@/lib/clickhouse");

    // Verify Cluster slot co-location of active_shards with shard 0 keys
    for (const spec of Object.values(ch.CLICKHOUSE_REDIS_QUEUES)) {
      expect(
        areSameRedisSlot(
          spec.queue,
          spec.processingIndex,
          spec.overflowQueue,
          ch.getClickHouseActiveShardsKey(spec)
        )
      ).toBe(true);
    }

    const ok = await ch.flushAllClickHouseQueues();
    expect(ok).toBe(true);
    expect(ch.wasLastClickHouseFlushActive()).toBe(false);
    expect(mockRedis.commandLog).toHaveLength(3);
    expect(mockRedis.commandLog.map((c: { cmd: string }) => c.cmd)).toEqual([
      "HGETALL",
      "HGETALL",
      "HGETALL",
    ]);
    expect(mockRedis.evalQueueKeys).toHaveLength(0);
    expect(mockRedis.sscan).not.toHaveBeenCalled();
  });

  it("marks enqueued shard active via pipelined HINCRBY, drains ONLY that shard, and returns to 0 EVALs after clearing", async () => {
    const mockRedis = createStep2MockRedis({ supportPipeHincrby: true });
    const inserted: Array<{ table: string; values: Array<{ event_id: string }> }> = [];
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: Array<{ event_id: string }> }) => {
          inserted.push(args);
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const shards = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions, 16);
    const activeKey = ch.getClickHouseActiveShardsKey(ch.CLICKHOUSE_REDIS_QUEUES.impressions);

    const enq = await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-active-shard-0",
        ad_id: "ad-1",
        user_email: "active@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);
    expect(enq).toBe(true);
    expect(mockRedis.hashes.get(activeKey)?.get("0")).toBe("1");
    expect(mockRedis.hincrby).not.toHaveBeenCalled(); // went through pipeline (0 extra RTT)

    mockRedis.commandLog.length = 0;
    mockRedis.evalQueueKeys.length = 0;

    const ok1 = await ch.flushAllClickHouseQueues();
    expect(ok1).toBe(true);
    expect(ch.wasLastClickHouseFlushActive()).toBe(true);
    expect(inserted).toHaveLength(1);
    expect(inserted[0].values[0].event_id).toBe("evt-active-shard-0");

    // Touched ONLY shard 0 (queue + overflow_dlq), never shards 1..15!
    const uniqueClaimedQueues = Array.from(new Set(mockRedis.evalQueueKeys));
    expect(uniqueClaimedQueues).toEqual([shards[0].queue, shards[0].overflowQueue]);
    expect(mockRedis.hashes.has(activeKey)).toBe(false);

    // Next idle tick returns to 3 HGETALL commands and 0 EVALs
    mockRedis.commandLog.length = 0;
    mockRedis.evalQueueKeys.length = 0;
    const ok2 = await ch.flushAllClickHouseQueues();
    expect(ok2).toBe(true);
    expect(ch.wasLastClickHouseFlushActive()).toBe(false);
    expect(mockRedis.commandLog.map((c: { cmd: string }) => c.cmd)).toEqual([
      "HGETALL",
      "HGETALL",
      "HGETALL",
    ]);
    expect(mockRedis.evalQueueKeys).toHaveLength(0);
  });

  it("prevents concurrent enqueue stranding via single-key Lua generation compare-and-delete", async () => {
    let injectedRace = false;
    const racePayload = JSON.stringify({
      event_id: "evt-concurrent-race",
      event_ver: 1735020001000,
      event_time: "2026-12-26 12:00:00.000",
      event_date: "2026-12-26",
      ad_id: "ad-race",
      user_hash: "u_race",
      cost_per_impression: 1,
      interaction_type: "view",
      device_type: "mobile",
      country: "NG",
      count_delta: 1,
    });

    const mockRedis = createStep2MockRedis({
      onBeforeClearActiveShard: (activeKey, shardField) => {
        if (!injectedRace && activeKey === "ch:{impressions}:active_shards" && shardField === "0") {
          injectedRace = true;
          // Simulate concurrent producer RPUSH + HINCRBY arriving right before compare-and-delete
          const q = mockRedis.lists.get("ch:{impressions}:queue") || [];
          q.push(racePayload);
          mockRedis.lists.set("ch:{impressions}:queue", q);
          const h = mockRedis.hashes.get(activeKey) || new Map<string, string>();
          h.set(shardField, String((Number(h.get(shardField)) || 0) + 1));
          mockRedis.hashes.set(activeKey, h);
        }
      },
    });
    const insertedIds: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { values: Array<{ event_id: string }> }) => {
          insertedIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-first",
        ad_id: "ad-race",
        user_email: "race@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);

    // Tick 1 drains evt-first, hits race before clearing shard 0 -> MUST keep shard 0 active!
    await ch.flushAllClickHouseQueues();
    expect(injectedRace).toBe(true);
    expect(insertedIds).toEqual(["evt-first"]);
    expect(mockRedis.hashes.get("ch:{impressions}:active_shards")?.get("0")).toBe("2");

    // Tick 2 drains evt-concurrent-race and THEN cleanly removes shard 0
    await ch.flushAllClickHouseQueues();
    expect(insertedIds).toEqual(["evt-first", "evt-concurrent-race"]);
    expect(mockRedis.hashes.has("ch:{impressions}:active_shards")).toBe(false);
  });

  it("uses hget+hdel fallback when EVAL returns NOPERM and still protects against concurrent gen bumps", async () => {
    const mockRedis = createStep2MockRedis({
      supportEval: true,
      evalThrowsNoPerm: true,
    });
    const insertedIds: string[] = [];
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { values: Array<{ event_id: string }> }) => {
          insertedIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-noperm-clear",
        ad_id: "ad-1",
        user_email: "noperm@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);

    const ok = await ch.flushAllClickHouseQueues();
    expect(ok).toBe(true);
    expect(insertedIds).toEqual(["evt-noperm-clear"]);
    expect(mockRedis.hget).toHaveBeenCalledWith("ch:{impressions}:active_shards", "0");
    expect(mockRedis.hdel).toHaveBeenCalledWith("ch:{impressions}:active_shards", "0");
    expect(mockRedis.hashes.has("ch:{impressions}:active_shards")).toBe(false);
  });

  it("keeps shard active when drain hits MAX_DRAIN_BATCHES_PER_CALL or transient HTTP 500", async () => {
    const mockRedis = createStep2MockRedis();
    let failHttp500 = false;
    let totalInserted = 0;
    vi.spyOn(console, "warn").mockImplementation(() => {});

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { values: unknown[] }) => {
          if (failHttp500) {
            const err: Error & { code?: string } = new Error("HTTP 500 transient");
            err.code = "500";
            throw err;
          }
          totalInserted += args.values.length;
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const shards = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions, 16);
    const activeKey = ch.getClickHouseActiveShardsKey(ch.CLICKHOUSE_REDIS_QUEUES.impressions);

    // Seed 5,005 items (> 10 * 500 = 5,000 MAX_DRAIN_BATCHES_PER_CALL)
    mockRedis.lists.set(
      shards[0].queue,
      Array.from({ length: 5005 }, (_, i) =>
        JSON.stringify({
          event_id: `evt-bulk-${i}`,
          event_ver: 1735020000000 + i,
          event_time: "2026-12-26 12:00:00.000",
          event_date: "2026-12-26",
          ad_id: "ad-bulk",
          user_hash: "u_bulk",
          cost_per_impression: 1,
          interaction_type: "view",
          device_type: "mobile",
          country: "NG",
          count_delta: 1,
        })
      )
    );
    mockRedis.hashes.set(activeKey, new Map([["0", "1"]]));

    // Tick 1 drains 5,000 items, leaves 5 remaining -> shard 0 MUST remain active!
    expect(await ch.flushAllClickHouseQueues()).toBe(true);
    expect(totalInserted).toBe(5000);
    expect(mockRedis.hashes.get(activeKey)?.get("0")).toBe("1");
    expect(ch.wasLastClickHouseFlushActive()).toBe(true);

    // Tick 2 hits HTTP 500 (NOT circuit-breaker open) -> requeue bumps gen (1 -> 2) and shard 0 MUST remain active!
    failHttp500 = true;
    expect(await ch.flushAllClickHouseQueues()).toBe(false);
    expect(ch.isClickHouseCircuitOpen()).toBe(false);
    expect(mockRedis.hashes.get(activeKey)?.get("0")).toBe("2");
    expect(ch.wasLastClickHouseFlushActive()).toBe(true);

    // Tick 3 recovers -> drains remaining 5 items and clears shard 0!
    failHttp500 = false;
    expect(await ch.flushAllClickHouseQueues()).toBe(true);
    expect(totalInserted).toBe(5005);
    expect(mockRedis.hashes.has(activeKey)).toBe(false);
  });

  it("discovers legacy shard entries during 15m periodic reconciliation sweep, drains shrunk shards, and prunes invalid fields", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));

    const mockRedis = createStep2MockRedis();
    const insertedIds: string[] = [];
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { values: Array<{ event_id: string }> }) => {
          insertedIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const shards = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions, 16);
    const activeKey = ch.getClickHouseActiveShardsKey(ch.CLICKHOUSE_REDIS_QUEUES.impressions);

    // Legacy instance pushed straight to shard 7 without updating active_shards
    mockRedis.lists.set(shards[7].queue, [
      JSON.stringify({
        event_id: "evt-legacy-shard-7",
        event_ver: 1735020000007,
        event_time: "2026-12-26 12:00:00.000",
        event_date: "2026-12-26",
        ad_id: "ad-leg",
        user_hash: "u_leg",
        cost_per_impression: 1,
        interaction_type: "view",
        device_type: "desktop",
        country: "NG",
        count_delta: 1,
      }),
    ]);

    // Before 15m: fast path skips shard 7 (only 3 HGETALLs)
    await ch.flushAllClickHouseQueues();
    expect(insertedIds).toEqual([]);
    expect(mockRedis.sscan).not.toHaveBeenCalled();

    // At 15m: reconciliation sweep scans all 16 shards (discovers shard 7) AND orphan recovery runs
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    await ch.flushAllClickHouseQueues();
    expect(insertedIds).toEqual(["evt-legacy-shard-7"]);
    expect(mockRedis.sscan).toHaveBeenCalledTimes(48); // 3 streams * 16 shards

    // Next tick returns to fast path (3 HGETALLs, 0 EVALs, 0 SSCANs)
    mockRedis.commandLog.length = 0;
    mockRedis.evalQueueKeys.length = 0;
    mockRedis.sscan.mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    await ch.flushAllClickHouseQueues();
    expect(mockRedis.commandLog.map((c: { cmd: string }) => c.cmd)).toEqual([
      "HGETALL",
      "HGETALL",
      "HGETALL",
    ]);
    expect(mockRedis.evalQueueKeys).toHaveLength(0);
    expect(mockRedis.sscan).not.toHaveBeenCalled();

    // Shard-count shrink safety (16 -> 4): active shard 12 is still drained & invalid fields are pruned
    vi.stubEnv("CH_REDIS_QUEUE_SHARDS", "4");
    const shard12 = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions, 16)[12];
    mockRedis.lists.set(shard12.queue, [
      JSON.stringify({
        event_id: "evt-shrunk-shard-12",
        event_ver: 1735020000012,
        event_time: "2026-12-26 12:15:05.000",
        event_date: "2026-12-26",
        ad_id: "ad-shrink",
        user_hash: "u_shrink",
        cost_per_impression: 1,
        interaction_type: "view",
        device_type: "mobile",
        country: "NG",
        count_delta: 1,
      }),
    ]);
    mockRedis.hashes.set(
      activeKey,
      new Map([
        ["12", "1"],
        ["bogus", "1"],
        ["99", "1"],
      ])
    );

    await ch.flushAllClickHouseQueues();
    expect(insertedIds).toEqual(["evt-legacy-shard-7", "evt-shrunk-shard-12"]);
    expect(mockRedis.hashes.has(activeKey)).toBe(false);
  });

  it("orphan recovery marks recovered shard active and uses 5m cadence when active vs 15m when idle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));

    const mockRedis = createStep2MockRedis();
    const insertedIds: string[] = [];
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { values: Array<{ event_id: string }> }) => {
          insertedIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const shard3 = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions, 16)[3];
    const orphanKey = `${shard3.processingPrefix}${Date.now() - 10 * 60 * 1000}:orph3`;
    mockRedis.lists.set(orphanKey, [
      JSON.stringify({
        event_id: "evt-orphan-s3",
        event_ver: 1735020000003,
        event_time: "2026-12-26 11:50:00.000",
        event_date: "2026-12-26",
        ad_id: "ad-orph",
        user_hash: "u_orph",
        cost_per_impression: 1,
        interaction_type: "view",
        device_type: "mobile",
        country: "NG",
        count_delta: 1,
      }),
    ]);
    mockRedis.sets.set(shard3.processingIndex, new Set([orphanKey]));

    // Trigger active Redis work so next orphan sweep uses 5m active cadence (not 15m)
    await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-live-before-orphan",
        ad_id: "ad-live",
        user_email: "live@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);
    await ch.flushAllClickHouseQueues();
    expect(mockRedis.sscan).not.toHaveBeenCalled();

    // At 5m: active orphan sweep runs, recovers shard 3, marks active, and drains it same tick!
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await ch.flushAllClickHouseQueues();
    expect(mockRedis.sscan).toHaveBeenCalledTimes(48);
    expect(insertedIds).toEqual(["evt-live-before-orphan", "evt-orphan-s3"]);
    expect(ch.wasLastClickHouseFlushActive()).toBe(true);

    // At +5m again (now after an active recovery, next tick after that goes idle)
    mockRedis.sscan.mockClear();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await ch.flushAllClickHouseQueues(); // 5m since orphan recovery (recovered > 0 kept active)
    expect(mockRedis.sscan).toHaveBeenCalledTimes(48);

    // Now completely idle -> at +5m (only 5m < 15m idle interval), SSCAN must NOT run!
    mockRedis.sscan.mockClear();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await ch.flushAllClickHouseQueues();
    expect(mockRedis.sscan).not.toHaveBeenCalled();
  });

  it("gracefully falls back to direct shard draining when mocked Redis lacks hgetall/hincrby/sadd/smembers", async () => {
    const mockRedis = createStep2MockRedis({ supportActiveShardHash: false });
    delete mockRedis.sadd;
    const insertedIds: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { values: Array<{ event_id: string }> }) => {
          insertedIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const okEnq = await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-legacy-mock",
        ad_id: "ad-lm",
        user_email: "lm@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);
    expect(okEnq).toBe(true);

    const okFlush = await ch.flushAllClickHouseQueues();
    expect(okFlush).toBe(true);
    expect(insertedIds).toEqual(["evt-legacy-mock"]);
    // Without active-shard hash methods, it fell back to draining all 16*2*3 = 96 lists
    // (+1 extra claim confirming shard 0 primary queue is drained empty after claiming 1 item)
    expect(new Set(mockRedis.evalQueueKeys).size).toBe(96);
    expect(mockRedis.evalQueueKeys).toHaveLength(97);
  });

  it("aborts drainRedisStream() and flushAllClickHouseQueues() immediately when shard 0 trips circuit breaker", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // Use mock without active-shard hash so all 16 shards would otherwise be looped
    const mockRedis = createStep2MockRedis({ supportActiveShardHash: false });
    const createClientSpy = vi.fn();
    let insertCalls = 0;

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: (...args: unknown[]) => {
        createClientSpy(...args);
        return {
          insert: vi.fn(async () => {
            insertCalls++;
            const err: Error & { code?: string } = new Error("connect ECONNREFUSED 10.0.0.1:8443");
            err.code = "ECONNREFUSED";
            throw err;
          }),
        };
      },
    }));

    const ch = await import("@/lib/clickhouse");
    const shards = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions, 16);
    const makeRow = (id: string) =>
      JSON.stringify({
        event_id: id,
        event_ver: 1735020000000,
        event_time: "2026-12-26 12:00:00.000",
        event_date: "2026-12-26",
        ad_id: "ad-cb",
        user_hash: "u_cb",
        cost_per_impression: 1,
        interaction_type: "view",
        device_type: "mobile",
        country: "NG",
        count_delta: 1,
      });

    // Seed shard 0, shard 0 overflow_dlq, shard 1..15, ctaClicks, and trafficGeo
    mockRedis.lists.set(shards[0].queue, [makeRow("evt-s0")]);
    mockRedis.lists.set(shards[0].overflowQueue, [makeRow("evt-s0-dlq")]);
    mockRedis.lists.set(shards[1].queue, [makeRow("evt-s1")]);
    mockRedis.lists.set(ch.CLICKHOUSE_REDIS_QUEUES.ctaClicks.queue, [
      JSON.stringify({
        event_id: "evt-cta",
        event_ver: 1735020000000,
        event_time: "2026-12-26 12:00:00.000",
        event_date: "2026-12-26",
        ad_id: "ad-cb",
        user_hash: "u_cb",
        click_type: "whatsapp",
        click_delta: 1,
      }),
    ]);
    mockRedis.lists.set(ch.CLICKHOUSE_REDIS_QUEUES.trafficGeo.queue, [
      JSON.stringify({ day_date: "2026-12-26", country_code: "NG", city: "Lagos", visits: 1 }),
    ]);

    const ok = await ch.flushAllClickHouseQueues();
    expect(ok).toBe(false);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    expect(ch.wasLastClickHouseFlushActive()).toBe(false);
    expect(insertCalls).toBe(1);
    expect(createClientSpy).toHaveBeenCalledTimes(1);

    // ONLY shard 0 primary queue was claimed — shards 1..15, shard 0 overflow_dlq, ctaClicks, and trafficGeo untouched!
    expect(mockRedis.evalQueueKeys).toEqual([shards[0].queue]);

    // Subsequent call while circuit breaker is open issues ZERO Redis commands and ZERO ClickHouse calls
    mockRedis.commandLog.length = 0;
    mockRedis.evalQueueKeys.length = 0;
    expect(await ch.flushAllClickHouseQueues()).toBe(false);
    expect(mockRedis.commandLog).toHaveLength(0);
    expect(insertCalls).toBe(1);

    // After 5m circuit-breaker cooldown expires, client can try again
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(ch.isClickHouseCircuitOpen()).toBe(false);
  });

  it("does not advance full-sweep timestamp when a 15m reconciliation sweep aborts mid-way on ETIMEDOUT", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const mockRedis = createStep2MockRedis();
    let shouldTimeout = true;
    const insertedIds: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { values: Array<{ event_id: string }> }) => {
          if (shouldTimeout) {
            const err: Error & { code?: string } = new Error("ETIMEDOUT");
            err.code = "ETIMEDOUT";
            throw err;
          }
          insertedIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const shards = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions, 16);
    const makeRow = (id: string) =>
      JSON.stringify({
        event_id: id,
        event_ver: 1735020000000,
        event_time: "2026-12-26 12:00:00.000",
        event_date: "2026-12-26",
        ad_id: "ad-to",
        user_hash: "u_to",
        cost_per_impression: 1,
        interaction_type: "view",
        device_type: "mobile",
        country: "NG",
        count_delta: 1,
      });

    // Legacy items on shard 0 and shard 11 (neither in active_shards)
    mockRedis.lists.set(shards[0].queue, [makeRow("evt-sweep-s0")]);
    mockRedis.lists.set(shards[11].queue, [makeRow("evt-sweep-s11")]);

    // Baseline tick at t=0 initializes per-stream sweep clock (fast path skips legacy items)
    expect(await ch.flushAllClickHouseQueues()).toBe(true);
    expect(mockRedis.evalQueueKeys).toHaveLength(0);

    // Advance 15m -> sweep starts, shard 0 trips ETIMEDOUT, shard 11 is NOT reached
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(await ch.flushAllClickHouseQueues()).toBe(false);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    expect(mockRedis.evalQueueKeys).toEqual([shards[0].queue]);

    // Advance 5m until circuit breaker closes -> sweep MUST re-run immediately and catch shard 11!
    shouldTimeout = false;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(await ch.flushAllClickHouseQueues()).toBe(true);
    expect(insertedIds).toContain("evt-sweep-s0");
    expect(insertedIds).toContain("evt-sweep-s11");
  });

  it("stops flushOptionalClickHouseQueues() before trafficGeo L1 & Redis drain when ctaClickQueue trips ENOTFOUND", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockRedis = createStep2MockRedis();
    const insertedTables: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: { status: "close" },
      isRedisReady: () => false,
      isRedisDegradedOrCooldown: () => true,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string }) => {
          insertedTables.push(args.table);
          if (args.table === "ad_cta_clicks") {
            const err: Error & { code?: string } = new Error("getaddrinfo ENOTFOUND dead.clickhouse.cloud");
            err.code = "ENOTFOUND";
            throw err;
          }
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    // Enqueue both L1 queues while Redis is offline
    await ch.streamCtaClicksToClickHouse([
      { event_id: "cta-l1", ad_id: "ad-1", user_email: "a@example.com", click_type: "phone" },
    ]);
    await ch.streamTrafficGeoRollupsToClickHouse([
      { day_date: "2026-12-26", country_code: "NG", city: "Lagos", visits: 5 },
    ]);

    // Now swap nothing — flushOptionalClickHouseQueues hits ad_cta_clicks first, trips ENOTFOUND, must NOT touch traffic_geo_daily!
    const ok = await ch.flushOptionalClickHouseQueues();
    expect(ok).toBe(false);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    expect(insertedTables).toEqual(["ad_cta_clicks"]);
    expect(mockRedis.commandLog).toHaveLength(0);
  });

  it("lifecycle.ts applies adaptive idle backoff (5s -> 15s -> 30s -> 60s), resets to 5s when active, ignores skipped locks, and clears on shutdown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ENABLE_BULLMQ_WORKERS", "true");
    vi.stubEnv("WORKER_ROLE", "core");

    const mockRedis = createStep2MockRedis();
    let flushActive = false;
    let lockAvailable = true;
    const flushTimestamps: number[] = [];

    const origSet = mockRedis.set.getMockImplementation()!;
    mockRedis.set.mockImplementation(async (key: string, val: string, ...args: unknown[]) => {
      if (!lockAvailable) return null;
      return origSet(key, val, ...args);
    });

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      getClickHouseClient: () => null,
      flushClickHouseQueue: vi.fn(async () => true),
      flushAllClickHouseQueues: vi.fn(async () => {
        flushTimestamps.push(Date.now());
        return true;
      }),
      wasLastClickHouseFlushActive: () => flushActive,
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      BOOKMARK_MSG_SHARD_COUNT: 1,
      flushBookmarkMessageQueueToDB: vi.fn(async () => {}),
      flushBookmarkMessageShardToDB: vi.fn(async () => {}),
      flushBookmarkStateBuffersToDB: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/queue", () => ({ closeAllQueues: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn(async () => ({})) } }));
    vi.doMock("@/lib/workers/feedWorker", () => ({
      feedWorker: { close: vi.fn(async () => {}) },
      flushBatch: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/workers/paymentRatingWorkers", () => ({
      paymentWorker: { close: vi.fn(async () => {}) },
      adRatingWorker: { close: vi.fn(async () => {}) },
    }));
    vi.doMock("@/lib/workers/campaignHlsWorkers", () => ({
      campaignsWorker: { close: vi.fn(async () => {}) },
      hlsWorker: { close: vi.fn(async () => {}), pause: vi.fn(async () => {}) },
    }));

    const lifecycle = await import("@/lib/workers/lifecycle");
    const t0 = Date.now();

    // Idle progression: 5s -> 20s (+15s) -> 50s (+30s) -> 110s (+60s) -> 170s (+60s)
    await vi.advanceTimersByTimeAsync(170_000);
    expect(flushTimestamps.map((t) => t - t0)).toEqual([5_000, 20_000, 50_000, 110_000, 170_000]);

    // When lock is unavailable, tick skips cleanly and does NOT reset or break schedule
    lockAvailable = false;
    await vi.advanceTimersByTimeAsync(60_000); // t=230s
    expect(flushTimestamps).toHaveLength(5);

    // Next tick after lock returns (t=235s, because backoff wasn't pushed forward by skipped lock!)
    // reports active work -> resets immediately back to 5s!
    lockAvailable = true;
    flushActive = true;
    await vi.advanceTimersByTimeAsync(5_000); // t=235s
    expect(flushTimestamps.at(-1)! - t0).toBe(235_000);

    await vi.advanceTimersByTimeAsync(10_000); // t=240s, t=245s (5s cadence restored!)
    expect(flushTimestamps.slice(-2).map((t) => t - t0)).toEqual([240_000, 245_000]);

    // Shutdown drains once and clears timer cleanly (no further interval ticks)
    const countBeforeShutdown = flushTimestamps.length;
    await lifecycle.shutdownWorkers();
    expect(flushTimestamps).toHaveLength(countBeforeShutdown + 1);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(flushTimestamps).toHaveLength(countBeforeShutdown + 1);
  });

  it("never clears active_shards or advances 15m sweep clock when claimBatchFromRedisQueue fails (thrown error, proxy null, or missing lmove/rpoplpush)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const mockRedis = createStep2MockRedis();
    const origEval = mockRedis.eval.getMockImplementation()!;
    let claimBehavior: "normal" | "throw" | "null" | "noperm_no_fallback" = "normal";
    const insertedIds: string[] = [];

    mockRedis.eval.mockImplementation(async (script: string, numKeys: number, ...args: string[]) => {
      if (script.includes("LPOP") && script.includes("SADD")) {
        if (claimBehavior === "throw") {
          throw new Error("READONLY You can't write against a read only replica.");
        }
        if (claimBehavior === "null") {
          // Simulate lib/redis.ts safe proxy returning null on Command timed out / disconnect
          return null;
        }
        if (claimBehavior === "noperm_no_fallback") {
          throw new Error("NOPERM this user has no permissions to run 'eval'");
        }
      }
      return origEval(script, numKeys, ...args);
    });
    delete mockRedis.lmove;

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { values: Array<{ event_id: string }> }) => {
          insertedIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const shards = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions, 16);
    const activeKey = ch.getClickHouseActiveShardsKey(ch.CLICKHOUSE_REDIS_QUEUES.impressions);

    const makeRow = (id: string) =>
      JSON.stringify({
        event_id: id,
        event_ver: 1735020000000,
        event_time: "2026-12-26 12:00:00.000",
        event_date: "2026-12-26",
        ad_id: "ad-claim-fail",
        user_hash: "u_claim",
        cost_per_impression: 1,
        interaction_type: "view",
        device_type: "mobile",
        country: "NG",
        count_delta: 1,
      });

    // Seed active shard 0 and non-canonical field "00"
    mockRedis.lists.set(shards[0].queue, [makeRow("evt-keep-active")]);
    mockRedis.hashes.set(
      activeKey,
      new Map([
        ["0", "1"],
        ["00", "1"],
      ])
    );

    // 1. Thrown eval error -> MUST NOT clear shard 0 (but "00" is pruned as invalid!)
    claimBehavior = "throw";
    expect(await ch.flushAllClickHouseQueues()).toBe(false);
    expect(mockRedis.hashes.get(activeKey)?.get("0")).toBe("1");
    expect(mockRedis.hashes.get(activeKey)?.has("00")).toBe(false);

    // 2. Safe proxy null return -> MUST NOT clear shard 0
    claimBehavior = "null";
    expect(await ch.flushAllClickHouseQueues()).toBe(false);
    expect(mockRedis.hashes.get(activeKey)?.get("0")).toBe("1");

    // 3. NOPERM with neither lmove nor rpoplpush -> MUST NOT clear shard 0
    claimBehavior = "noperm_no_fallback";
    expect(await ch.flushAllClickHouseQueues()).toBe(false);
    expect(mockRedis.hashes.get(activeKey)?.get("0")).toBe("1");

    // 3b. NOPERM with lmove present but throwing -> MUST NOT clear shard 0
    mockRedis.lmove = vi.fn(async () => {
      throw new Error("Connection reset during LMOVE");
    });
    expect(await ch.flushAllClickHouseQueues()).toBe(false);
    expect(mockRedis.hashes.get(activeKey)?.get("0")).toBe("1");
    delete mockRedis.lmove;

    // 4. Legacy item on shard 9 during 15m sweep when claim fails with null -> sweep clock MUST NOT advance!
    mockRedis.lists.set(shards[9].queue, [makeRow("evt-legacy-after-claim-fail")]);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    claimBehavior = "null";
    expect(await ch.flushAllClickHouseQueues()).toBe(false);

    // Next tick (only +5s, NOT +15m) recovers -> sweep re-runs immediately and drains BOTH shard 0 and legacy shard 9!
    claimBehavior = "normal";
    await vi.advanceTimersByTimeAsync(5000);
    expect(await ch.flushAllClickHouseQueues()).toBe(true);
    expect(insertedIds).toContain("evt-keep-active");
    expect(insertedIds).toContain("evt-legacy-after-claim-fail");
    expect(mockRedis.hashes.has(activeKey)).toBe(false);
  });

  it("falls back to markShardActive() when pipelined HINCRBY fails, is missing, or returns 0", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockRedis = createStep2MockRedis({ supportPipeHincrby: true });
    let pipeHincrbyMode: "error" | "missing" | "zero" = "error";

    mockRedis.pipeline.mockImplementation(() => {
      const ops: Array<() => unknown> = [];
      let rpushLen = 0;
      const pipe: Record<string, unknown> = {
        rpush(key: string, ...values: string[]) {
          ops.push(() => {
            const list = mockRedis.lists.get(key) || [];
            list.push(...values);
            mockRedis.lists.set(key, list);
            rpushLen = list.length;
            return rpushLen;
          });
          return pipe;
        },
        ltrim(_key: string, _start: number, _stop: number) {
          ops.push(() => "OK");
          return pipe;
        },
        hincrby(_key: string, _field: string, _amount: number) {
          if (pipeHincrbyMode === "error") {
            ops.push(() => "ERROR");
          } else if (pipeHincrbyMode === "zero") {
            ops.push(() => 0);
          }
          // "missing" omits the 3rd response entry entirely
          return pipe;
        },
        async exec() {
          return ops.map((fn) => {
            const out = fn();
            if (out === "ERROR") {
              return [new Error("CLUSTERDOWN transient on slot 0"), null];
            }
            return [null, out];
          });
        },
      };
      return pipe;
    });

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({ insert: vi.fn(async () => {}) }),
    }));

    const ch = await import("@/lib/clickhouse");
    const activeKey = ch.getClickHouseActiveShardsKey(ch.CLICKHOUSE_REDIS_QUEUES.impressions);

    for (const mode of ["error", "missing", "zero"] as const) {
      pipeHincrbyMode = mode;
      const ok = await ch.streamImpressionsToClickHouse([
        {
          event_id: `evt-pipe-${mode}`,
          ad_id: "ad-pipe",
          user_email: "pipe@example.com",
          cost_per_impression: 1,
          interaction_type: "view",
        },
      ]);
      expect(ok).toBe(true);
    }

    expect(mockRedis.hincrby).toHaveBeenCalledTimes(3);
    expect(mockRedis.hashes.get(activeKey)?.get("0")).toBe("1");
    expect(mockRedis.hashes.get(activeKey)?.get("1")).toBe("1");
    expect(mockRedis.hashes.get(activeKey)?.get("2")).toBe("1");
  });

  it("returns ok=false when Redis flips unavailable during hgetall(), and initializes all 3 streams' sweep clocks at module load", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const mockRedis = createStep2MockRedis();
    let redisReady = true;
    let tripBreaker = true;
    const insertedIds: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => redisReady,
      isRedisDegradedOrCooldown: () => !redisReady,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { values: Array<{ event_id?: string; city?: string }> }) => {
          if (tripBreaker) {
            const err: Error & { code?: string } = new Error("ECONNREFUSED");
            err.code = "ECONNREFUSED";
            throw err;
          }
          for (const v of args.values) {
            insertedIds.push(v.event_id || v.city || "row");
          }
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const impShards = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.impressions, 16);
    const ctaShards = ch.getClickHouseQueueShards(ch.CLICKHOUSE_REDIS_QUEUES.ctaClicks, 16);
    const activeImpKey = ch.getClickHouseActiveShardsKey(ch.CLICKHOUSE_REDIS_QUEUES.impressions);

    // 1. If Redis flips unavailable mid-hgetall, drainRedisStream must NOT report ok=true
    mockRedis.hgetall.mockImplementationOnce(async () => {
      redisReady = false;
      return {};
    });
    expect(await ch.flushAllClickHouseQueues()).toBe(false);
    redisReady = true;

    // 2. Trip circuit breaker on impressions at t=0 (ctaClicks & trafficGeo are NOT visited at t=0)
    mockRedis.lists.set(impShards[0].queue, [
      JSON.stringify({
        event_id: "evt-imp-cb",
        event_ver: 1735020000000,
        event_time: "2026-12-26 12:00:00.000",
        event_date: "2026-12-26",
        ad_id: "ad-1",
        user_hash: "u_1",
        cost_per_impression: 1,
        interaction_type: "view",
        device_type: "mobile",
        country: "NG",
        count_delta: 1,
      }),
    ]);
    mockRedis.hashes.set(activeImpKey, new Map([["0", "1"]]));
    // Legacy item on ctaClicks shard 5 (not in active_shards)
    mockRedis.lists.set(ctaShards[5].queue, [
      JSON.stringify({
        event_id: "evt-cta-legacy-s5",
        event_ver: 1735020000000,
        event_time: "2026-12-26 12:00:00.000",
        event_date: "2026-12-26",
        ad_id: "ad-1",
        user_hash: "u_1",
        click_type: "whatsapp",
        click_delta: 1,
      }),
    ]);

    expect(await ch.flushAllClickHouseQueues()).toBe(false);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);

    // At t=5m: breaker closes, impressions drains; ctaClicks still hasn't hit 15m
    tripBreaker = false;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(await ch.flushAllClickHouseQueues()).toBe(true);
    expect(insertedIds).toEqual(["evt-imp-cb"]);

    // At t=15m (NOT t=20m!): ctaClicks sweep MUST fire because all 3 streams initialized at module load!
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(await ch.flushAllClickHouseQueues()).toBe(true);
    expect(insertedIds).toEqual(["evt-imp-cb", "evt-cta-legacy-s5"]);
  });

  it("lifecycle.ts skips Redis distributed lock acquisition while isClickHouseCircuitOpen() is true", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("ENABLE_BULLMQ_WORKERS", "true");
    vi.stubEnv("WORKER_ROLE", "core");

    const mockRedis = createStep2MockRedis();
    let circuitOpen = true;
    const flushCalls: number[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      getClickHouseClient: () => null,
      flushClickHouseQueue: vi.fn(async () => true),
      flushAllClickHouseQueues: vi.fn(async () => {
        flushCalls.push(Date.now());
        return true;
      }),
      isClickHouseCircuitOpen: () => circuitOpen,
      wasLastClickHouseFlushActive: () => false,
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: vi.fn(async () => {}) }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      BOOKMARK_MSG_SHARD_COUNT: 1,
      flushBookmarkMessageQueueToDB: vi.fn(async () => {}),
      flushBookmarkMessageShardToDB: vi.fn(async () => {}),
      flushBookmarkStateBuffersToDB: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/queue", () => ({ closeAllQueues: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn(async () => ({})) } }));
    vi.doMock("@/lib/workers/feedWorker", () => ({
      feedWorker: { close: vi.fn(async () => {}) },
      flushBatch: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/workers/paymentRatingWorkers", () => ({
      paymentWorker: { close: vi.fn(async () => {}) },
      adRatingWorker: { close: vi.fn(async () => {}) },
    }));
    vi.doMock("@/lib/workers/campaignHlsWorkers", () => ({
      campaignsWorker: { close: vi.fn(async () => {}) },
      hlsWorker: { close: vi.fn(async () => {}), pause: vi.fn(async () => {}) },
    }));

    const lifecycle = await import("@/lib/workers/lifecycle");
    const t0 = Date.now();

    // While circuit breaker is open: 0 clickhouse lock SETs and 0 flushAllClickHouseQueues() calls
    await vi.advanceTimersByTimeAsync(60_000);
    expect(flushCalls).toHaveLength(0);
    expect(
      mockRedis.commandLog.filter(
        (c: { cmd: string; key?: string }) => c.cmd === "SET" && c.key === "lock:flush:clickhouse"
      )
    ).toHaveLength(0);

    // Once circuit closes: resumes on the very next 5s tick!
    circuitOpen = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(flushCalls.map((t) => t - t0)).toEqual([65_000]);
    expect(
      mockRedis.commandLog.filter(
        (c: { cmd: string; key?: string }) => c.cmd === "SET" && c.key === "lock:flush:clickhouse"
      )
    ).toHaveLength(1);

    await lifecycle.shutdownWorkers();
  });
});
