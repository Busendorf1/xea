import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

function createStep4MockRedis(opts: { supportEval?: boolean } = {}) {
  const supportEval = opts.supportEval !== false;
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const hashes = new Map<string, Map<string, string>>();
  const strings = new Map<string, string>();
  const counters = new Map<string, number>();

  const getHash = (key: string) => {
    let h = hashes.get(key);
    if (!h) {
      h = new Map<string, string>();
      hashes.set(key, h);
    }
    return h;
  };

  const doRpush = (key: string, values: string[]) => {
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

  const doHincrby = (key: string, field: string, amount: number) => {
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
    set: vi.fn(async (key: string, val: string, ...args: unknown[]) => {
      if (args.includes("NX") && strings.has(key)) return null;
      strings.set(key, val);
      return "OK";
    }),
    get: vi.fn(async (key: string) => strings.get(key) ?? null),
    rpush: vi.fn(async (key: string, ...values: string[]) => doRpush(key, values)),
    ltrim: vi.fn(async (key: string, start: number, stop: number) => doLtrim(key, start, stop)),
    lrange: vi.fn(async (key: string, start: number, stop: number) => {
      const list = lists.get(key) || [];
      return stop === -1 ? list.slice(start) : list.slice(start, stop + 1);
    }),
    incrby: vi.fn(async (key: string, amount: number) => {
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
    sscan: vi.fn(async (key: string) => ["0", Array.from(sets.get(key) || [])]),
    exists: vi.fn(async (key: string) => (lists.has(key) || sets.has(key) ? 1 : 0)),
    del: vi.fn(async (key: string) => (lists.delete(key) ? 1 : 0)),
    hgetall: vi.fn(async (key: string) => {
      const h = hashes.get(key);
      return h ? Object.fromEntries(h.entries()) : {};
    }),
    hincrby: vi.fn(async (key: string, field: string, amount: number) =>
      doHincrby(key, field, amount)
    ),
    hget: vi.fn(async (key: string, field: string) => hashes.get(key)?.get(field) ?? null),
    hdel: vi.fn(async (key: string, ...fields: string[]) => {
      const h = hashes.get(key);
      if (!h) return 0;
      let removed = 0;
      for (const f of fields) {
        if (h.delete(f)) removed++;
      }
      if (h.size === 0) hashes.delete(key);
      return removed;
    }),
    pipeline: vi.fn(() => {
      const ops: Array<() => unknown> = [];
      const pipe: Record<string, any> = {
        rpush(key: string, ...values: string[]) {
          ops.push(() => doRpush(key, values));
          return pipe;
        },
        hincrby(key: string, field: string, amount: number) {
          ops.push(() => doHincrby(key, field, amount));
          return pipe;
        },
        async exec() {
          return ops.map((fn) => [null, fn()]);
        },
      };
      return pipe;
    }),
  };

  if (supportEval) {
    client.eval = vi.fn(async (script: string, _numKeys: number, ...args: string[]) => {
      if (script.includes("HGET") && script.includes("HDEL")) {
        const [activeKey, shardField, observedGen] = args;
        const h = hashes.get(activeKey);
        if (h && h.get(shardField) === observedGen) {
          h.delete(shardField);
          if (h.size === 0) hashes.delete(activeKey);
          return 1;
        }
        return 0;
      }
      if (script.includes("LPOP") && script.includes("SADD")) {
        const [src, dst, idx, countRaw] = args;
        const count = Number(countRaw) || 500;
        const srcList = lists.get(src) || [];
        const claimed = srcList.splice(0, count);
        if (srcList.length > 0) lists.set(src, srcList);
        else lists.delete(src);
        if (claimed.length > 0) {
          const dstList = lists.get(dst) || [];
          dstList.push(...claimed);
          lists.set(dst, dstList);
          const s = sets.get(idx) || new Set<string>();
          s.add(dst);
          sets.set(idx, s);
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
      if (script.includes("LRANGE") && script.includes("maxDlqDepth")) {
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
        sets.get(idx)?.delete(orphan);
        return [items.length, spilled, dropped];
      }
      return null;
    });
  }

  return client;
}

describe("Step 4 (P1 #4): Poison-pill bisection, DLQ quarantine, feedWorker fixes & queue/worker durability", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("@/lib/clickhouse");
    vi.clearAllMocks();
    vi.useRealTimers();
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "test-secret");
    vi.stubEnv("CLICKHOUSE_DATABASE", "default");
    vi.stubEnv("PSEUDONYM_SALT", "step4-test-salt-123456");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("bisects a batch of 5 with 1 deterministic TYPE_MISMATCH row, inserts all 4 valid rows, and quarantines the 1 poison row to default.event_bus_dlq", async () => {
    const mockRedis = createStep4MockRedis();
    const insertedGoodIds: string[] = [];
    const dlqRows: any[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          if (args.table === "event_bus_dlq") {
            dlqRows.push(...args.values);
            return;
          }
          if (args.values.some((v) => v.event_id === "evt-poison-3")) {
            const err: any = new Error("TYPE_MISMATCH: Cannot parse number for cost_per_impression");
            err.type = "TYPE_MISMATCH";
            err.code = "53";
            throw err;
          }
          insertedGoodIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    await ch.streamImpressionsToClickHouse([
      { event_id: "evt-ok-1", ad_id: "ad-1", user_email: "a@example.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "evt-ok-2", ad_id: "ad-1", user_email: "b@example.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "evt-poison-3", ad_id: "ad-1", user_email: "c@example.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "evt-ok-4", ad_id: "ad-1", user_email: "d@example.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "evt-ok-5", ad_id: "ad-1", user_email: "e@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);

    const ok = await ch.flushClickHouseQueue();
    expect(ok).toBe(true);
    expect(insertedGoodIds.sort()).toEqual(["evt-ok-1", "evt-ok-2", "evt-ok-4", "evt-ok-5"]);
    expect(dlqRows).toHaveLength(1);
    expect(dlqRows[0]).toMatchObject({
      source_topic: "ad_impressions_v2",
      kafka_offset: 0,
    });
    expect(typeof dlqRows[0].ingested_at).toBe("string");
    expect(dlqRows[0].raw_message).toContain("evt-poison-3");
    expect(dlqRows[0].raw_message).not.toContain("c@example.com");
    expect(dlqRows[0].error_msg).toContain("TYPE_MISMATCH");
    // Queue and processing lists are completely drained
    expect(mockRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue) || []).toHaveLength(0);
    expect(
      Array.from(mockRedis.lists.keys() as Iterable<string>).filter((k) => k.includes(":processing:"))
    ).toHaveLength(0);
  });

  it("quarantines malformed JSON and normalization-failed rows (with email redaction) and logs CRITICAL error when DLQ insert fails", async () => {
    const mockRedis = createStep4MockRedis();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const insertedGoodIds: string[] = [];
    const dlqRows: any[] = [];
    let failDlqInsert = false;

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          if (args.table === "event_bus_dlq") {
            if (failDlqInsert) {
              throw new Error("DLQ table temporarily unavailable");
            }
            dlqRows.push(...args.values);
            return;
          }
          insertedGoodIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const spec = ch.CLICKHOUSE_REDIS_QUEUES.impressions;
    const activeKey = ch.getClickHouseActiveShardsKey(spec);

    mockRedis.lists.set(spec.queue, [
      "{not-valid-json alice@pii.test",
      JSON.stringify({ event_id: "bad-norm", ad_id: "", user_email: "bob@pii.test" }),
      JSON.stringify({
        event_id: "evt-valid-after-bad",
        event_ver: 1735020000000,
        event_time: "2026-12-27 06:00:00.000",
        event_date: "2026-12-27",
        ad_id: "ad-good",
        user_hash: "u_good",
        cost_per_impression: 2,
        interaction_type: "view",
        device_type: "mobile",
        country: "NG",
        count_delta: 1,
      }),
    ]);
    mockRedis.hashes.set(activeKey, new Map([["0", "1"]]));

    expect(await ch.flushClickHouseQueue()).toBe(true);
    expect(insertedGoodIds).toEqual(["evt-valid-after-bad"]);
    expect(dlqRows).toHaveLength(2);
    expect(dlqRows[0].error_msg).toBe("malformed_json");
    expect(dlqRows[0].raw_message).toContain("[REDACTED_EMAIL]");
    expect(dlqRows[0].raw_message).not.toContain("alice@pii.test");
    expect(dlqRows[1].error_msg).toBe("normalization_failed");
    expect(dlqRows[1].raw_message).not.toContain("bob@pii.test");
    expect(warnSpy.mock.calls.flat().join("\n")).toContain("clickhouse_invalid_rows_quarantined");

    // Verify DLQ insert failure emits structured CRITICAL log (never silently drops)
    failDlqInsert = true;
    mockRedis.lists.set(spec.queue, ["{broken-again charlie@pii.test"]);
    mockRedis.hashes.set(activeKey, new Map([["0", "2"]]));
    await ch.flushClickHouseQueue();
    const errText = errSpy.mock.calls.flat().join("\n");
    expect(errText).toContain("clickhouse_event_bus_dlq_insert_failed");
    expect(errText).not.toContain("charlie@pii.test");
  });

  it("never bisects on auth 401/403, UNKNOWN_TABLE, or transient errors, and stops bisection safely if a sub-chunk hits ETIMEDOUT", async () => {
    const mockRedis = createStep4MockRedis();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dlqRows: any[] = [];
    let insertCalls = 0;
    let mode: "auth403" | "mid_timeout" = "auth403";

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          if (args.table === "event_bus_dlq") {
            dlqRows.push(...args.values);
            return;
          }
          insertCalls++;
          if (mode === "auth403") {
            const err: any = new Error("HTTP 403 Forbidden: ACCESS_DENIED");
            err.status = 403;
            throw err;
          }
          // mid_timeout: initial batch of 4 throws TYPE_MISMATCH, left half (2) throws ETIMEDOUT
          if (args.values.length === 4) {
            const err: any = new Error("CANNOT_PARSE_INPUT_ASSERTION_FAILED");
            err.code = "27";
            throw err;
          }
          const err: any = new Error("connect ETIMEDOUT");
          err.code = "ETIMEDOUT";
          throw err;
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const spec = ch.CLICKHOUSE_REDIS_QUEUES.impressions;
    await ch.streamImpressionsToClickHouse([
      { event_id: "e1", ad_id: "ad-1", user_email: "a@x.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "e2", ad_id: "ad-1", user_email: "b@x.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "e3", ad_id: "ad-1", user_email: "c@x.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "e4", ad_id: "ad-1", user_email: "d@x.com", cost_per_impression: 1, interaction_type: "view" },
    ]);

    // 403 must NOT bisect (single insert attempt, 0 DLQ rows, all 4 requeued)
    expect(await ch.flushClickHouseQueue()).toBe(false);
    expect(insertCalls).toBe(1);
    expect(dlqRows).toHaveLength(0);
    expect(ch.isClickHouseCircuitOpen()).toBe(false);
    expect(mockRedis.lists.get(spec.queue)).toHaveLength(4);

    // Mid-bisection ETIMEDOUT stops immediately, preserves ALL 4 rows, and quarantines 0!
    insertCalls = 0;
    mode = "mid_timeout";
    expect(await ch.flushClickHouseQueue()).toBe(false);
    expect(insertCalls).toBe(2); // initial 4 + left half 2 (right half never attempted)
    expect(dlqRows).toHaveLength(0);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    expect(mockRedis.lists.get(spec.queue)).toHaveLength(4);
  });

  it("quarantines retry-exhausted rows to default.event_bus_dlq after MAX_RETRY_ATTEMPTS", async () => {
    const mockRedis = createStep4MockRedis();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dlqRows: any[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          if (args.table === "event_bus_dlq") {
            dlqRows.push(...args.values);
            return;
          }
          const err: any = new Error("HTTP 500 Internal Server Error");
          err.code = "500";
          throw err;
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    await ch.streamImpressionsToClickHouse([
      { event_id: "evt-exhaust-1", ad_id: "ad-ex", user_email: "ex@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);

    for (let i = 0; i < 5; i++) {
      await ch.flushClickHouseQueue();
    }

    expect(dlqRows).toHaveLength(1);
    expect(dlqRows[0].source_topic).toBe("ad_impressions_v2");
    expect(dlqRows[0].error_msg).toContain("retry_exhausted:");
    expect(dlqRows[0].raw_message).toContain("evt-exhaust-1");
    expect(dlqRows[0].raw_message).not.toContain("ex@example.com");
  });

  it("classifies TimeoutError, ECONNRESET, EPIPE, 502, 503, and 429 with progressive backoff (15s -> 30s -> 60s -> 5m) and keeps 5m blackout for ECONNREFUSED", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T06:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const errors: any[] = [
      Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }),
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
      Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
      Object.assign(new Error("HTTP 503 Service Unavailable"), { status: 503 }),
      Object.assign(new Error("HTTP 429 Too Many Requests"), { status: 429 }),
      Object.assign(new Error("HTTP 502 Bad Gateway"), { status: 502 }),
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    ];
    let errIdx = 0;

    vi.doMock("@/lib/redis", () => ({
      default: { status: "close" },
      isRedisReady: () => false,
      isRedisDegradedOrCooldown: () => true,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async () => {
          const e = errors[errIdx++];
          if (e) throw e;
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    await ch.streamImpressionsToClickHouse([
      { event_id: "evt-bo-1", ad_id: "ad-bo", user_email: "bo@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);

    // 1st soft transient (TimeoutError) -> 15s (NOT 5m!)
    expect(await ch.flushClickHouseQueue()).toBe(false);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(ch.isClickHouseCircuitOpen()).toBe(false);

    // 2nd (ECONNRESET) -> 30s
    expect(await ch.flushClickHouseQueue()).toBe(false);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(ch.isClickHouseCircuitOpen()).toBe(false);

    // 3rd (EPIPE) -> 60s
    expect(await ch.flushClickHouseQueue()).toBe(false);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(ch.isClickHouseCircuitOpen()).toBe(false);

    // 4th (503) -> 5m (max step)
    expect(await ch.flushClickHouseQueue()).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(ch.isClickHouseCircuitOpen()).toBe(false);

    // Exhausted retry cap on 5th? Enqueue fresh item to test reset after success + ECONNREFUSED 5m
    errIdx = 99; // succeed
    await ch.streamImpressionsToClickHouse([
      { event_id: "evt-bo-2", ad_id: "ad-bo", user_email: "bo@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    expect(await ch.flushClickHouseQueue()).toBe(true);

    // Reset worked: 429 is back to 15s cooldown!
    errIdx = 4;
    await ch.streamImpressionsToClickHouse([
      { event_id: "evt-bo-3", ad_id: "ad-bo", user_email: "bo@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    expect(await ch.flushClickHouseQueue()).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ch.isClickHouseCircuitOpen()).toBe(false);

    // Hard offline (ECONNREFUSED) stays immediate 5m blackout
    errIdx = 6;
    expect(await ch.flushClickHouseQueue()).toBe(false);
    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(ch.isClickHouseCircuitOpen()).toBe(false);
  });

  it("chunks 1200 L1 rows into 500/500/200 inserts, preserves untouched chunks on mid-flight error, and returns false when isFlushing", async () => {
    const chunkSizes: number[] = [];
    const seenIds: string[] = [];
    let failChunk2 = false;
    let releaseSlowInsert: () => void = () => {};
    let holdInsert = false;

    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.doMock("@/lib/redis", () => ({
      default: { status: "close" },
      isRedisReady: () => false,
      isRedisDegradedOrCooldown: () => true,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: Array<{ event_id: string }> }) => {
          if (holdInsert) {
            await new Promise<void>((resolve) => {
              releaseSlowInsert = resolve;
            });
          }
          chunkSizes.push(args.values.length);
          if (failChunk2 && chunkSizes.length === 2) {
            const err: any = new Error("HTTP 500");
            err.code = "500";
            throw err;
          }
          seenIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const batch = Array.from({ length: 1200 }, (_, i) => ({
      event_id: `l1-chunk-${i}`,
      ad_id: "ad-chunk",
      user_email: "chunk@example.com",
      cost_per_impression: 1,
      interaction_type: "view",
    }));

    // Push in chunks of 24 so streamImpressions doesn't trigger overlapping background flush
    // Actually call streamImpressions with 1200 rows? That fires background flush immediately; use holdInsert=true!
    holdInsert = true;
    await ch.streamImpressionsToClickHouse(batch);
    // While first flush is in flight, concurrent flushClickHouseQueue() must return false!
    expect(await ch.flushClickHouseQueue()).toBe(false);
    holdInsert = false;
    releaseSlowInsert();
    await new Promise((r) => setTimeout(r, 20));
    expect(chunkSizes).toEqual([500, 500, 200]);
    expect(seenIds).toHaveLength(1200);

    // Mid-flight failure on chunk 2 preserves chunk 2 & chunk 3 without duplicating chunk 1
    chunkSizes.length = 0;
    seenIds.length = 0;
    failChunk2 = true;
    vi.useFakeTimers();
    await ch.streamImpressionsToClickHouse(
      Array.from({ length: 1100 }, (_, i) => ({
        event_id: `retry-chunk-${i}`,
        ad_id: "ad-chunk",
        user_email: "chunk@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      }))
    );
    // Flush triggered automatically at >=25 items; flush remaining microtasks
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(chunkSizes).toEqual([500, 500]);
    expect(seenIds).toHaveLength(500);

    // Recover and flush remaining 600 items (500 + 100)
    failChunk2 = false;
    chunkSizes.length = 0;
    await vi.advanceTimersByTimeAsync(1500);
    expect(chunkSizes).toEqual([500, 100]);
    expect(seenIds).toHaveLength(1100);
  });

  it("retains bounded L1 rows during optionalTableCooldownUntil and buffers CTA/geo to L1 during circuit-breaker window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T06:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let ctaTableExists = false;
    let tripBreaker = false;
    const insertedCta: string[] = [];
    const insertedGeo: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: { status: "close" },
      isRedisReady: () => false,
      isRedisDegradedOrCooldown: () => true,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          if (tripBreaker) {
            const err: any = new Error("connect ECONNREFUSED");
            err.code = "ECONNREFUSED";
            throw err;
          }
          if (args.table === "ad_cta_clicks") {
            if (!ctaTableExists) {
              const err: any = new Error("Table default.ad_cta_clicks does not exist");
              err.code = "60";
              throw err;
            }
            insertedCta.push(...args.values.map((v) => v.event_id));
            return;
          }
          if (args.table === "traffic_geo_daily") {
            insertedGeo.push(...args.values.map((v) => v.city));
          }
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    // 1. Buffer CTA click, fail with UNKNOWN_TABLE -> sets 10m cooldown, MUST retain L1 row!
    expect(
      await ch.streamCtaClicksToClickHouse([
        { event_id: "cta-retained-1", ad_id: "ad-1", user_email: "u@x.com", click_type: "whatsapp" },
      ])
    ).toBe(true);
    expect(await ch.flushOptionalClickHouseQueues()).toBe(false);
    // Repeated flush during cooldown still retains the L1 row (never splices it away!)
    expect(await ch.flushOptionalClickHouseQueues()).toBe(false);
    expect(insertedCta).toHaveLength(0);

    // Table is created & 10m cooldown expires -> retained row flushes cleanly!
    ctaTableExists = true;
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(await ch.flushOptionalClickHouseQueues()).toBe(true);
    expect(insertedCta).toEqual(["cta-retained-1"]);

    // 2. Trip circuit breaker, then call streamCtaClicks & streamTrafficGeoRollups:
    // both MUST buffer into L1 and return true instead of dropping!
    tripBreaker = true;
    await ch.streamTrafficGeoRollupsToClickHouse([
      { day_date: "2026-12-27", country_code: "NG", city: "TripCity", visits: 1 },
    ]);
    expect(await ch.flushOptionalClickHouseQueues()).toBe(false);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);

    expect(
      await ch.streamCtaClicksToClickHouse([
        { event_id: "cta-during-cb", ad_id: "ad-cb", user_email: "cb@x.com", click_type: "website" },
      ])
    ).toBe(true);
    expect(
      await ch.streamTrafficGeoRollupsToClickHouse([
        { day_date: "2026-12-27", country_code: "NG", city: "Abuja", visits: 9 },
      ])
    ).toBe(true);

    tripBreaker = false;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(await ch.flushOptionalClickHouseQueues()).toBe(true);
    expect(insertedCta).toContain("cta-during-cb");
    expect(insertedGeo).toEqual(expect.arrayContaining(["TripCity", "Abuja"]));
  });

  it("recoverOrphanedClickHouseProcessingKeys skips srem when eval returns null (safe Redis proxy disconnect/timeout)", async () => {
    const mockRedis = createStep4MockRedis();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));

    const ch = await import("@/lib/clickhouse");
    const spec = ch.CLICKHOUSE_REDIS_QUEUES.impressions;
    const orphanKey = `${spec.processingPrefix}${Date.now() - 10 * 60 * 1000}:safeproxy`;
    mockRedis.lists.set(orphanKey, [JSON.stringify({ event_id: "keep-me" })]);
    mockRedis.sets.set(spec.processingIndex, new Set([orphanKey]));
    mockRedis.eval.mockResolvedValueOnce(null);

    const recovered = await ch.recoverOrphanedClickHouseProcessingKeys();
    expect(recovered).toBe(0);
    expect(mockRedis.srem).not.toHaveBeenCalled();
    expect(mockRedis.sets.get(spec.processingIndex)?.has(orphanKey)).toBe(true);
    expect(mockRedis.lists.has(orphanKey)).toBe(true);
  });

  it("feedWorker.flushBatch skips failed jobs (including without job.id), emits deterministic event_ids, earn_claim (cpi 0), mutual_view (cpi 0), and routes actions to ad_cta_clicks", async () => {
    const impCalls: any[] = [];
    const ctaCalls: any[] = [];
    const mockRedis = createStep4MockRedis();

    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let workerProcessor: ((job: any) => Promise<void>) | null = null;
    vi.doMock("bullmq", () => ({
      Worker: class FakeWorker {
        constructor(_name: string, processor: (job: any) => Promise<void>) {
          workerProcessor = processor;
        }
        on() {}
        async close() {}
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      streamImpressionsToClickHouse: vi.fn(async (events: any[]) => {
        impCalls.push(...events);
        return true;
      }),
      streamCtaClicksToClickHouse: vi.fn(async (events: any[]) => {
        ctaCalls.push(...events);
        return true;
      }),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, args: any) => {
          if (fn === "record_ad_seen") {
            if (args.p_ad_id === "ad-seen-fail" || args.p_ad_id === "ad-seen-noid-fail") {
              return { error: new Error("seen rpc failed") };
            }
            return { error: null };
          }
          if (fn === "bulk_handle_earn_clicks") {
            return { error: new Error("force fallback") };
          }
          if (fn === "handle_earn_click") {
            return args.p_ad_id === "ad-earn-fail"
              ? { error: new Error("earn rpc failed") }
              : { error: null };
          }
          if (fn === "handle_mutual_click") {
            return args.p_ad_id === "ad-mutual-fail"
              ? { error: new Error("mutual rpc failed") }
              : { error: null };
          }
          if (fn === "increment_ad_click") {
            return args.p_ad_id === "ad-cta-fail"
              ? { error: new Error("cta rpc failed") }
              : { error: null };
          }
          if (fn === "increment_user_click_progress") {
            return { data: [{ new_click_count: 1, is_now_monetized: false }], error: null };
          }
          return { data: null, error: null };
        }),
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({ data: { balance: "0", monetization_clicks: 0 }, error: null })),
            })),
          })),
          update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
          insert: vi.fn(async () => ({ error: null })),
        })),
      },
    }));
    vi.doMock("@/lib/attentionTierEngine", () => ({
      getAtwBalanceLimit: () => 50_000,
      computeAtwTierDetails: () => ({ tierCode: "ATW1" }),
    }));
    vi.doMock("@/lib/adminHelper", () => ({
      isExemptFromBarriersAndInactivity: () => false,
    }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => {}),
    }));

    const { flushBatch } = await import("@/lib/workers/feedWorker");
    expect(workerProcessor).not.toBeNull();

    const jobs = [
      { id: "job-seen-ok", name: "seen", data: { type: "seen", adId: "ad-seen-ok", email: "u@x.com" } },
      { id: "job-seen-fail", name: "seen", data: { type: "seen", adId: "ad-seen-fail", email: "u@x.com" } },
      { id: undefined, name: "seen", data: { type: "seen", adId: "ad-seen-noid-fail", email: "u@x.com" } },
      { id: "job-earn-ok", name: "earn", data: { type: "earn", adId: "ad-earn-ok", email: "u@x.com", cpi: 50 } },
      { id: "job-earn-fail", name: "earn", data: { type: "earn", adId: "ad-earn-fail", email: "u@x.com", cpi: 50 } },
      { id: "job-mutual-ok", name: "mutual", data: { type: "mutual", adId: "ad-mutual-ok", email: "u@x.com", cpi: 20 } },
      { id: "job-mutual-fail", name: "mutual", data: { type: "mutual", adId: "ad-mutual-fail", email: "u@x.com" } },
      { id: "job-cta-ok", name: "action-click", data: { type: "action-click", adId: "ad-cta-ok", email: "u@x.com", clickType: "whatsapp" } },
      { id: "job-cta-fail", name: "action-click", data: { type: "action-click", adId: "ad-cta-fail", email: "u@x.com", clickType: "phone" } },
    ];

    const promises = jobs.map((job) => workerProcessor!(job));
    await flushBatch();
    const results = await Promise.allSettled(promises);

    // Failed jobs rejected; succeeded jobs resolved
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(5);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4);

    // Only succeeded non-CTA jobs go to ad_impressions_v2
    expect(impCalls).toHaveLength(3);
    const seenEvt = impCalls.find((e) => e.ad_id === "ad-seen-ok");
    const earnEvt = impCalls.find((e) => e.ad_id === "ad-earn-ok");
    const mutualEvt = impCalls.find((e) => e.ad_id === "ad-mutual-ok");

    expect(seenEvt.interaction_type).toBe("view");
    expect(seenEvt.event_id).toMatch(/^view_ad-seen-ok_[0-9a-f]{32}$/);
    expect(earnEvt.interaction_type).toBe("earn_claim");
    expect(earnEvt.cost_per_impression).toBe(0);
    expect(earnEvt.event_id).toMatch(/^earn_ad-earn-ok_[0-9a-f]{32}$/);
    expect(mutualEvt.interaction_type).toBe("mutual_view");
    expect(mutualEvt.cost_per_impression).toBe(0);
    expect(mutualEvt.event_id).toMatch(/^mutual_ad-mutual-ok_[0-9a-f]{32}$/);

    // Only succeeded action-click goes to ad_cta_clicks (NOT ad_impressions_v2)
    expect(ctaCalls).toHaveLength(1);
    expect(ctaCalls[0]).toMatchObject({
      ad_id: "ad-cta-ok",
      click_type: "whatsapp",
      click_delta: 1,
    });
    expect(ctaCalls[0].event_id).toMatch(/^cta_ad-cta-ok_[0-9a-f]{32}$/);

    // Deterministic event_id on retry of the exact same job ID
    const retryPromise = workerProcessor!({
      id: "job-earn-ok",
      name: "earn",
      data: { type: "earn", adId: "ad-earn-ok", email: "u@x.com" },
    });
    await flushBatch();
    await retryPromise;
    expect(impCalls[3].event_id).toBe(earnEvt.event_id);
  });

  it("shutdownWorkers runs loadedFlushBatch BEFORE final flushAllClickHouseQueues and calls closeClickHouseClient; Redis outage does not block local ClickHouse L1 flush in prod", async () => {
    vi.useFakeTimers();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("WORKER_ROLE", "core");
    vi.stubEnv("ENABLE_BULLMQ_WORKERS", "true");

    const order: string[] = [];
    const closeChMock = vi.fn(async () => {
      order.push("closeClickHouseClient");
    });
    const flushChMock = vi.fn(async () => {
      order.push("flushAllClickHouseQueues");
      return true;
    });
    const flushAtwMock = vi.fn(async () => {
      order.push("flushAtw");
    });
    const flushBatchMock = vi.fn(async () => {
      order.push("loadedFlushBatch");
    });

    vi.doMock("@/lib/redis", () => ({
      default: { status: "close", set: vi.fn(), eval: vi.fn() },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      getClickHouseClient: () => null,
      flushAllClickHouseQueues: flushChMock,
      closeClickHouseClient: closeChMock,
      isClickHouseCircuitOpen: () => false,
      wasLastClickHouseFlushActive: () => false,
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ flushAtwScoreBufferToDB: flushAtwMock }));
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
      feedWorker: { close: vi.fn(async () => { order.push("feedWorker.close"); }) },
      flushBatch: flushBatchMock,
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
    await lifecycle.startWorkers("core");

    // During Redis outage in production: ClickHouse L1 flush runs, ATW DB flush stays fail-closed!
    await vi.advanceTimersByTimeAsync(11_000);
    expect(flushChMock).toHaveBeenCalledTimes(1);
    expect(flushAtwMock).not.toHaveBeenCalled();

    order.length = 0;
    await lifecycle.shutdownWorkers();
    expect(order.indexOf("loadedFlushBatch")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("flushAllClickHouseQueues")).toBeGreaterThan(order.indexOf("loadedFlushBatch"));
    expect(order.indexOf("flushAllClickHouseQueues")).toBeGreaterThan(order.indexOf("feedWorker.close"));
    expect(order.indexOf("closeClickHouseClient")).toBeGreaterThan(order.indexOf("flushAllClickHouseQueues"));
    expect(closeChMock).toHaveBeenCalledTimes(1);
  });

  it("flush-impressions cron triggers flushAllClickHouseQueues() safety net when ClickHouse is configured and healthy", async () => {
    vi.stubEnv("CRON_SECRET", "step4-cron-secret");
    const flushAllCh = vi.fn(async () => true);

    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", set: vi.fn(async () => "OK"), eval: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      getClickHouseClient: () => ({}),
      isClickHouseCircuitOpen: () => false,
      flushAllClickHouseQueues: flushAllCh,
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      flushImpressionBuffersToDB: vi.fn(async () => ({ flushedImpressions: 1, flushedClicks: 0 })),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({
      flushAtwScoreBufferToDB: vi.fn(async () => ({ flushedUsers: 0, totalScoreFlushed: 0 })),
    }));
    vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
      flushMarketTelemetryBuffersToDB: vi.fn(async () => ({ flushedCtaClicks: 0, flushedImpressions: 0 })),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      flushBookmarkBuffersToDB: vi.fn(async () => ({
        flushedMessages: 0,
        flushedCounts: 0,
        flushedViews: 0,
        cleanedBookmarkRows: 0,
      })),
    }));
    vi.doMock("@/lib/analytics/trafficRollupService", () => ({
      flushTrafficRollupsToDB: vi.fn(async () => ({ flushedDays: 0, flushedGeoRows: 0 })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ error: null })) },
    }));

    const { GET } = await import("../../app/api/cron/flush-impressions/route");
    const res = await GET(
      new NextRequest("http://localhost/api/cron/flush-impressions", {
        headers: { authorization: "Bearer step4-cron-secret" },
      })
    );
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(flushAllCh).toHaveBeenCalledTimes(1);
    expect(json.flushedClickHouseQueues).toBe(true);
  });

  it("drainSingleRedisList requeues Redis-backed optional-table rows on UNKNOWN_TABLE instead of discarding processingKey", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T06:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const mockRedis = createStep4MockRedis();
    let tableReady = false;
    const insertedCta: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          if (args.table === "ad_cta_clicks" && !tableReady) {
            const err: any = new Error("Table default.ad_cta_clicks does not exist");
            err.code = "60";
            throw err;
          }
          if (args.table === "ad_cta_clicks") {
            insertedCta.push(...args.values.map((v) => v.event_id));
          }
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const spec = ch.CLICKHOUSE_REDIS_QUEUES.ctaClicks;
    await ch.streamCtaClicksToClickHouse([
      { event_id: "cta-redis-keep-1", ad_id: "ad-1", user_email: "a@x.com", click_type: "website" },
      { event_id: "cta-redis-keep-2", ad_id: "ad-2", user_email: "b@x.com", click_type: "whatsapp" },
    ]);

    expect(await ch.flushOptionalClickHouseQueues()).toBe(false);
    // Rows must be requeued back to Redis queue (processing list cleared), NOT permanently deleted!
    expect(mockRedis.lists.get(spec.queue) || []).toHaveLength(2);
    expect(
      Array.from(mockRedis.lists.keys() as Iterable<string>).filter((k) => k.includes(":processing:"))
    ).toHaveLength(0);

    tableReady = true;
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(await ch.flushOptionalClickHouseQueues()).toBe(true);
    expect(insertedCta.sort()).toEqual(["cta-redis-keep-1", "cta-redis-keep-2"]);
  });

  it("never bisects batch-wide schema errors (NO_SUCH_COLUMN_IN_TABLE) and never lets 'timeout'/'unauthorized' substrings hijack structured TYPE_MISMATCH", async () => {
    const mockRedis = createStep4MockRedis();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const dlqRows: any[] = [];
    const insertedGoodIds: string[] = [];
    let insertCalls = 0;
    let mode: "schema" | "type_mismatch_substring" = "schema";

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          if (args.table === "event_bus_dlq") {
            dlqRows.push(...args.values);
            return;
          }
          insertCalls++;
          if (mode === "schema") {
            const err: any = new Error("NO_SUCH_COLUMN_IN_TABLE: No such column country");
            err.type = "NO_SUCH_COLUMN_IN_TABLE";
            err.code = "16";
            throw err;
          }
          if (args.values.some((v) => v.event_id === "evt-substr-bad")) {
            const err: any = new Error("Cannot parse string 'unauthorized timeout' for column timeout_ms");
            err.type = "TYPE_MISMATCH";
            err.code = "53";
            throw err;
          }
          insertedGoodIds.push(...args.values.map((v) => v.event_id));
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    await ch.streamImpressionsToClickHouse([
      { event_id: "evt-s1", ad_id: "ad-1", user_email: "a@x.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "evt-s2", ad_id: "ad-1", user_email: "b@x.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "evt-substr-bad", ad_id: "ad-1", user_email: "c@x.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "evt-s4", ad_id: "ad-1", user_email: "d@x.com", cost_per_impression: 1, interaction_type: "view" },
    ]);

    // Schema error: exactly 1 insert attempt (no bisection!), 0 DLQ rows, all 4 requeued
    expect(await ch.flushClickHouseQueue()).toBe(false);
    expect(insertCalls).toBe(1);
    expect(dlqRows).toHaveLength(0);
    expect(mockRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue)).toHaveLength(4);

    // Structured TYPE_MISMATCH mentioning "unauthorized timeout": still bisects properly without tripping breaker!
    mode = "type_mismatch_substring";
    insertCalls = 0;
    expect(await ch.flushClickHouseQueue()).toBe(true);
    expect(ch.isClickHouseCircuitOpen()).toBe(false);
    expect(insertedGoodIds.sort()).toEqual(["evt-s1", "evt-s2", "evt-s4"]);
    expect(dlqRows).toHaveLength(1);
    expect(dlqRows[0].raw_message).toContain("evt-substr-bad");
  });

  it("isolates >10 poison rows in a 200-row batch across passes without exhausting valid rows on bisection budget", async () => {
    const mockRedis = createStep4MockRedis();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const insertedGoodIds = new Set<string>();
    const dlqRows: any[] = [];
    const poisonIds = new Set(Array.from({ length: 10 }, (_, i) => `evt-many-bad-${i * 19 + 1}`));

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          if (args.table === "event_bus_dlq") {
            dlqRows.push(...args.values);
            return;
          }
          if (args.values.some((v) => poisonIds.has(v.event_id))) {
            const err: any = new Error("TYPE_MISMATCH");
            err.type = "TYPE_MISMATCH";
            err.code = "53";
            throw err;
          }
          for (const v of args.values) insertedGoodIds.add(v.event_id);
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const batch = Array.from({ length: 200 }, (_, i) => ({
      event_id: poisonIds.has(`evt-many-bad-${i}`) ? `evt-many-bad-${i}` : `evt-many-ok-${i}`,
      ad_id: "ad-bulk",
      user_email: "bulk@x.com",
      cost_per_impression: 1,
      interaction_type: "view",
    }));
    await ch.streamImpressionsToClickHouse(batch);

    let drained = false;
    for (let pass = 0; pass < 10; pass++) {
      if (await ch.flushClickHouseQueue()) {
        drained = true;
        break;
      }
    }
    expect(drained).toBe(true);
    expect(insertedGoodIds.size).toBe(190);
    expect(dlqRows).toHaveLength(10);
  });

  it("handles overflow_dlq trim atomically via Lua, ignores safe-proxy null ltrim on non-Lua fallback, and skips orphan srem on disconnect", async () => {
    vi.stubEnv("CH_MAX_REDIS_QUEUE_DEPTH", "1000");
    vi.stubEnv("CH_MAX_OVERFLOW_DLQ_DEPTH", "5");
    const mockRedis = createStep4MockRedis({ supportEval: true });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dlqRows: any[] = [];

    let redisReady = true;
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => redisReady,
      isRedisDegradedOrCooldown: () => !redisReady,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          if (args.table === "event_bus_dlq") {
            dlqRows.push(...args.values);
          }
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const spec = ch.CLICKHOUSE_REDIS_QUEUES.impressions;
    mockRedis.lists.set(spec.overflowQueue, [
      JSON.stringify({ event_id: "ov-1" }),
      JSON.stringify({ event_id: "ov-2" }),
      JSON.stringify({ event_id: "ov-3" }),
      JSON.stringify({ event_id: "ov-4" }),
      JSON.stringify({ event_id: "ov-5" }),
    ]);

    // Trigger overflow_dlq trim via Lua by requeuing into full overflow_dlq (via non-Lua fallback test)
    const origEval = mockRedis.eval.getMockImplementation()!;
    mockRedis.lists.set(
      spec.queue,
      Array.from({ length: 1000 }, (_, i) => JSON.stringify({ event_id: `q-${i}` }))
    );
    // Force Lua unsupported for primary spill so it calls enqueueToRedisQueue(..., overflowQueue)
    mockRedis.eval.mockImplementation(async (script: string, numKeys: number, ...args: string[]) => {
      if (script.includes("Spill oldest items from primary queue to overflow_dlq")) {
        throw new Error("NOPERM eval disabled for spill");
      }
      return origEval(script, numKeys, ...args);
    });
    await ch.streamImpressionsToClickHouse([
      { event_id: "q-new-1", ad_id: "ad-1", user_email: "u@x.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "q-new-2", ad_id: "ad-1", user_email: "u@x.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    expect(mockRedis.lists.get(spec.overflowQueue)).toHaveLength(5);
    expect(mockRedis.counters.get(spec.droppedCounter)).toBe(2);
    expect(dlqRows).toHaveLength(2);
    expect(dlqRows[0].error_msg).toBe("overflow_dlq_evicted");
    expect(dlqRows[0].raw_message).toContain("ov-1");

    // Non-Lua fallback with safe-proxy null ltrim must NOT increment droppedCounter or quarantine
    dlqRows.length = 0;
    mockRedis.eval.mockRejectedValue(new Error("NOPERM eval disabled"));
    mockRedis.ltrim.mockResolvedValue(null);
    await ch.streamImpressionsToClickHouse([
      { event_id: "q-new-3", ad_id: "ad-1", user_email: "u@x.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    expect(mockRedis.counters.get(spec.droppedCounter)).toBe(2);
    expect(dlqRows).toHaveLength(0);

    // Orphan recovery: if exists returns 0 because Redis disconnected mid-loop, never call srem!
    const orphanKey = `${spec.processingPrefix}${Date.now() - 10 * 60 * 1000}:disc`;
    mockRedis.sets.set(spec.processingIndex, new Set([orphanKey]));
    mockRedis.exists.mockImplementationOnce(async () => {
      redisReady = false;
      return 0;
    });
    mockRedis.srem.mockClear();
    expect(await ch.recoverOrphanedClickHouseProcessingKeys()).toBe(0);
    expect(mockRedis.srem).not.toHaveBeenCalled();
  });

  it("reschedules L1 fallback timer across circuit-breaker blackout and waits for in-flight insert before closeClickHouseClient() closes client", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T06:00:00.000Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    let failTimeout = true;
    let holdInsert = false;
    let releaseInsert: () => void = () => {};
    const events: string[] = [];
    const inserted: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: { status: "close" },
      isRedisReady: () => false,
      isRedisDegradedOrCooldown: () => true,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: Array<{ event_id: string }> }) => {
          if (failTimeout) {
            throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
          }
          if (holdInsert) {
            events.push("insert-started");
            await new Promise<void>((resolve) => {
              releaseInsert = resolve;
            });
            events.push("insert-finished");
          }
          inserted.push(...args.values.map((v) => v.event_id));
        }),
        close: vi.fn(async () => {
          events.push("client-closed");
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    await ch.streamImpressionsToClickHouse([
      { event_id: "evt-cb-auto", ad_id: "ad-cb", user_email: "cb@x.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    // 1st flush trips 15s soft-transient circuit breaker
    expect(await ch.flushClickHouseQueue()).toBe(false);
    expect(ch.isClickHouseCircuitOpen()).toBe(true);

    // Recover ClickHouse; timer MUST auto-fire after 15s and drain evt-cb-auto with NO manual call!
    failTimeout = false;
    await vi.advanceTimersByTimeAsync(16_000);
    expect(inserted).toEqual(["evt-cb-auto"]);

    // In-flight insert must complete BEFORE closeClickHouseClient() calls client.close()
    vi.useRealTimers();
    holdInsert = true;
    await ch.streamImpressionsToClickHouse([
      { event_id: "evt-inflight-close", ad_id: "ad-ic", user_email: "ic@x.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    const flushPromise = ch.flushClickHouseQueue();
    await new Promise((r) => setTimeout(r, 15));
    const closePromise = ch.closeClickHouseClient();
    await new Promise((r) => setTimeout(r, 15));
    expect(events).toEqual(["insert-started"]);
    releaseInsert();
    await Promise.all([flushPromise, closePromise]);
    expect(events).toEqual(["insert-started", "insert-finished", "client-closed"]);
  });

  it("quarantineToEventBusDlq stops on auth/offline failure without hammering remaining DLQ chunks", async () => {
    const mockRedis = createStep4MockRedis();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let dlqCalls = 0;

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string }) => {
          if (args.table === "event_bus_dlq") {
            dlqCalls++;
            const err: any = new Error("HTTP 403 Forbidden");
            err.status = 403;
            throw err;
          }
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const spec = ch.CLICKHOUSE_REDIS_QUEUES.impressions;
    // 250 malformed JSON rows = 3 DLQ chunks (100/100/50); must break after chunk 1 on HTTP 403!
    mockRedis.lists.set(spec.queue, Array.from({ length: 250 }, () => "{bad-json"));
    mockRedis.hashes.set(ch.getClickHouseActiveShardsKey(spec), new Map([["0", "1"]]));
    await ch.flushClickHouseQueue();
    expect(dlqCalls).toBe(1);
    expect(errSpy.mock.calls.flat().join("\n")).toContain('"count":250');
  });

  it("flush-impressions cron reports clickhouse_queues in failedJobs when 8s timeout expires", async () => {
    vi.useFakeTimers();
    vi.stubEnv("CRON_SECRET", "step4-cron-secret");
    vi.spyOn(console, "error").mockImplementation(() => {});

    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", set: vi.fn(async () => "OK"), eval: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      getClickHouseClient: () => ({}),
      isClickHouseCircuitOpen: () => false,
      flushAllClickHouseQueues: vi.fn(() => new Promise<boolean>(() => {})),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      flushImpressionBuffersToDB: vi.fn(async () => ({ flushedImpressions: 0, flushedClicks: 0 })),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({
      flushAtwScoreBufferToDB: vi.fn(async () => ({ flushedUsers: 0, totalScoreFlushed: 0 })),
    }));
    vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
      flushMarketTelemetryBuffersToDB: vi.fn(async () => ({ flushedCtaClicks: 0, flushedImpressions: 0 })),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      flushBookmarkBuffersToDB: vi.fn(async () => ({
        flushedMessages: 0,
        flushedCounts: 0,
        flushedViews: 0,
        cleanedBookmarkRows: 0,
      })),
    }));
    vi.doMock("@/lib/analytics/trafficRollupService", () => ({
      flushTrafficRollupsToDB: vi.fn(async () => ({ flushedDays: 0, flushedGeoRows: 0 })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ error: null })) },
    }));

    const { GET } = await import("../../app/api/cron/flush-impressions/route");
    const resPromise = GET(
      new NextRequest("http://localhost/api/cron/flush-impressions", {
        headers: { authorization: "Bearer step4-cron-secret" },
      })
    );
    await vi.advanceTimersByTimeAsync(8_100);
    const res = await resPromise;
    const json = await res.json();
    expect(res.status).toBe(500);
    expect(json.flushedClickHouseQueues).toBe(false);
    expect(json.failedJobs).toContain("clickhouse_queues");
  });
});
