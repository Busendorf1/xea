import crypto from "crypto";
import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

interface FakeRedisOptions {
  supportEval?: boolean;
  supportLmove?: boolean;
  supportRpoplpush?: boolean;
  failRpush?: boolean;
  failRpushAfter?: number;
}

function createFakeRedis(opts: FakeRedisOptions = {}) {
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const rpushCalls: Array<{ key: string; values: string[] }> = [];
  const ltrimCalls: Array<{ key: string; start: number; stop: number }> = [];
  const delCalls: string[] = [];
  const lmoveCalls: Array<{ src: string; dst: string; from: string; to: string }> = [];
  const rpoplpushCalls: Array<{ src: string; dst: string }> = [];
  let rpushCount = 0;

  const doRpush = (key: string, values: string[]) => {
    rpushCount++;
    if (opts.failRpush) {
      throw new Error("Redis RPUSH failure");
    }
    if (opts.failRpushAfter !== undefined && rpushCount > opts.failRpushAfter) {
      throw new Error("Redis RPUSH failure after threshold");
    }
    rpushCalls.push({ key, values: [...values] });
    const list = lists.get(key) || [];
    list.push(...values);
    lists.set(key, list);
    return list.length;
  };

  const doLtrim = (key: string, start: number, stop: number) => {
    ltrimCalls.push({ key, start, stop });
    const list = lists.get(key);
    if (!list) return "OK";
    const len = list.length;
    const s = start < 0 ? Math.max(0, len + start) : start;
    const e = stop < 0 ? len + stop : stop;
    lists.set(key, list.slice(s, e + 1));
    return "OK";
  };

  const doDel = (key: string) => {
    delCalls.push(key);
    return lists.delete(key) ? 1 : 0;
  };

  const client: Record<string, any> = {
    status: "ready",
    lists,
    sets,
    rpushCalls,
    ltrimCalls,
    delCalls,
    lmoveCalls,
    rpoplpushCalls,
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
    sscan: vi.fn(async (key: string, _cursor: string) => {
      return ["0", Array.from(sets.get(key) || [])];
    }),
    smembers: vi.fn(async (key: string) => Array.from(sets.get(key) || [])),
    exists: vi.fn(async (key: string) => (lists.has(key) || sets.has(key) ? 1 : 0)),
    rpush: vi.fn(async (key: string, ...values: string[]) => doRpush(key, values)),
    ltrim: vi.fn(async (key: string, start: number, stop: number) => doLtrim(key, start, stop)),
    del: vi.fn(async (key: string) => doDel(key)),
    lrange: vi.fn(async (key: string, start: number, stop: number) => {
      const list = lists.get(key) || [];
      if (stop === -1) return list.slice(start);
      return list.slice(start, stop + 1);
    }),
    scan: vi.fn(async (_cursor: string, _matchKw: string, pattern: string) => {
      const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
      const matched = Array.from(lists.keys()).filter((k) =>
        pattern.endsWith("*") ? k.startsWith(prefix) : k === pattern
      );
      return ["0", matched];
    }),
    pipeline: vi.fn(() => {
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
          return ops.map((fn) => {
            try {
              return [null, fn()];
            } catch (err) {
              return [err, null];
            }
          });
        },
      };
      return pipe;
    }),
  };

  if (opts.supportEval !== false) {
    client.eval = vi.fn(async (script: string, _numKeys: number, ...args: string[]) => {
      if (script.includes("LPOP")) {
        const [src, dst, countRaw] = args;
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
      if (script.includes("LRANGE")) {
        const [orphan, queue, maxDepthRaw] = args;
        const maxDepth = Number(maxDepthRaw) || 50000;
        const items = lists.get(orphan) || [];
        if (items.length > 0) {
          const q = lists.get(queue) || [];
          q.push(...items);
          lists.set(queue, q.length > maxDepth ? q.slice(-maxDepth) : q);
        }
        lists.delete(orphan);
        return items.length;
      }
      return null;
    });
  }

  if (opts.supportLmove) {
    client.lmove = vi.fn(async (src: string, dst: string, from: string, to: string) => {
      lmoveCalls.push({ src, dst, from, to });
      const srcList = lists.get(src);
      if (!srcList || srcList.length === 0) return null;
      const item = from === "LEFT" ? srcList.shift()! : srcList.pop()!;
      if (srcList.length === 0) lists.delete(src);
      const dstList = lists.get(dst) || [];
      if (to === "RIGHT") dstList.push(item);
      else dstList.unshift(item);
      lists.set(dst, dstList);
      return item;
    });
  }

  if (opts.supportRpoplpush) {
    client.rpoplpush = vi.fn(async (src: string, dst: string) => {
      rpoplpushCalls.push({ src, dst });
      const srcList = lists.get(src);
      if (!srcList || srcList.length === 0) return null;
      const item = srcList.pop()!;
      if (srcList.length === 0) lists.delete(src);
      const dstList = lists.get(dst) || [];
      dstList.unshift(item);
      lists.set(dst, dstList);
      return item;
    });
  }

  return client;
}

describe("Rec #20: ClickHouse schema, dedup, archive ordering, PSEUDONYM_SALT, and durable Redis queue", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("001 and 002 ClickHouse SQL schemas enforce ReplacingMergeTree(event_ver), event_id dedup, and payments_archive user_hash ORDER BY", () => {
    const ddl001 = fs.readFileSync(
      path.join(REPO_ROOT, "scripts/clickhouse/001_analytics_and_archive_schema.sql"),
      "utf8"
    );
    const ddl002 = fs.readFileSync(
      path.join(REPO_ROOT, "scripts/clickhouse/002_replacing_mergetree_and_payments_archive_order.sql"),
      "utf8"
    );

    for (const ddl of [ddl001, ddl002]) {
      expect(ddl).toMatch(
        /ad_impressions_v2[\s\S]*?event_id\s+String[\s\S]*?event_ver\s+UInt64[\s\S]*?ENGINE\s*=\s*ReplacingMergeTree\(event_ver\)[\s\S]*?ORDER BY\s*\(event_date,\s*ad_id,\s*interaction_type,\s*user_hash,\s*event_id\)/
      );
      expect(ddl).toMatch(
        /ad_cta_clicks[\s\S]*?event_id\s+String[\s\S]*?event_ver\s+UInt64[\s\S]*?ENGINE\s*=\s*ReplacingMergeTree\(event_ver\)[\s\S]*?ORDER BY\s*\(event_date,\s*ad_id,\s*click_type,\s*user_hash,\s*event_id\)/
      );
      expect(ddl).toMatch(
        /payments_archive[\s\S]*?ORDER BY\s*\(user_hash,\s*created_at,\s*id\)/
      );
    }

    expect(ddl002).toContain("default.ad_impressions_v2_new");
    expect(ddl002).toContain("default.ad_cta_clicks_new");
    expect(ddl002).toContain("default.payments_archive_new");
    expect(ddl002).toContain("EXCHANGE TABLES");
    expect(ddl002).toContain("RENAME TABLE");
    expect(ddl002).toContain("generateUUIDv4()");
    expect(ddl002).not.toContain("rowNumberInAllBlocks()");
  });

  it("render.yaml configures PSEUDONYM_SALT on xea-background-worker without duplicating on xea-web or touching Rec #19 crons", () => {
    const renderYaml = fs.readFileSync(path.join(REPO_ROOT, "render.yaml"), "utf8");
    const webSection = renderYaml.split("- type: worker")[0];
    const workerSection = renderYaml
      .split("name: xea-background-worker")[1]
      .split("name: xea-hls-worker")[0];

    expect((webSection.match(/key:\s*PSEUDONYM_SALT/g) || []).length).toBe(1);
    expect(workerSection).toMatch(/key:\s*PSEUDONYM_SALT\s*\n\s*sync:\s*false/);
    expect(renderYaml).toContain("name: xea-cron-flush-impressions");
    expect(renderYaml).toContain("name: xea-cron-database-cleanup");
  });

  it("scripts/test-clickhouse.ts targets default.ad_impressions_v2 FINAL and flushes before querying", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "scripts/test-clickhouse.ts"), "utf8");
    expect(src).toContain("default.ad_impressions_v2 FINAL");
    expect(src).toContain("flushClickHouseQueue()");
    expect(src).not.toMatch(/FROM\s+default\.ad_impressions(?!_v2)\b/i);
  });

  it("lib/clickhouse.ts writes to ad_impressions_v2 with schema-aligned columns, no row expansion, FINAL reads, and user_hash erasure", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "super-secret-salt-value-123456");

    const fakeRedis = createFakeRedis();
    const inserts: Array<{ table: string; values: any[] }> = [];
    const commands: Array<{ query: string; query_params?: any }> = [];
    const queries: Array<{ query: string; query_params?: any }> = [];

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          inserts.push(args);
        }),
        command: vi.fn(async (args: { query: string; query_params?: any }) => {
          commands.push(args);
        }),
        query: vi.fn(async (args: { query: string; query_params?: any }) => {
          queries.push(args);
          return {
            json: async () => [{ ad_id: "ad-1", total_delivered: "17" }],
          };
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const expectedHash = `u_${crypto
      .createHmac("sha256", "super-secret-salt-value-123456")
      .update("alice@example.com")
      .digest("hex")
      .slice(0, 32)}`;

    const queued = await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-fixed-1",
        event_ver: 1735020000123,
        ad_id: "ad-1",
        user_email: "Alice@Example.com",
        cost_per_impression: 12.5,
        interaction_type: "view",
        device_type: "mobile",
        country: "NG",
        count_delta: 50,
      },
    ]);
    expect(queued).toBe(true);

    // Raw email must NOT be persisted in the Redis queue payload
    const rawQueue = fakeRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue) || [];
    expect(rawQueue).toHaveLength(1);
    expect(rawQueue[0]).not.toContain("alice@example.com");
    expect(rawQueue[0]).not.toContain("Alice@Example.com");
    expect(rawQueue[0]).toContain(expectedHash);

    const flushed = await ch.flushClickHouseQueue();
    expect(flushed).toBe(true);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].table).toBe("ad_impressions_v2");
    expect(inserts[0].values).toHaveLength(1); // NO row expansion!
    expect(inserts[0].values[0]).toEqual({
      event_id: "evt-fixed-1",
      event_ver: 1735020000123,
      event_time: new Date(1735020000123).toISOString().replace("T", " ").replace("Z", ""),
      event_date: new Date(1735020000123).toISOString().slice(0, 10),
      ad_id: "ad-1",
      user_hash: expectedHash,
      cost_per_impression: 12.5,
      interaction_type: "view",
      device_type: "mobile",
      country: "NG",
      count_delta: 50,
    });
    expect(inserts[0].values[0]).not.toHaveProperty("user_email");
    expect(inserts[0].values[0]).not.toHaveProperty("_retryCount");

    // Delivery counts query reads pre-aggregated ad_daily_stats_dedup AggregatingMergeTree rollup WITHOUT FINAL (Step 6 / P1 #6)
    const counts = await ch.getCampaignDeliveryCounts(["ad-1"]);
    expect(counts).toEqual({ "ad-1": 17 });
    expect(queries[0].query).toContain("ad_daily_stats_dedup");
    expect(queries[0].query).toContain("uniqExactMerge(views_state) + uniqExactMerge(mutual_views_state)");
    expect(queries[0].query).not.toMatch(/uniqExactMerge\s*\([^)]*\+/i);
    expect(queries[0].query).not.toMatch(/\bFINAL\b/i);
    expect(queries[0].query).not.toMatch(/\.ad_impressions(?!_v2)\b/);

    // User erasure targets ad_impressions_v2 and ad_cta_clicks by user_hash (never payments_archive)
    const erased = await ch.deleteClickHouseUserData("Alice@Example.com");
    expect(erased).toBe(true);
    expect(commands).toHaveLength(2);
    expect(commands[0].query).toContain(".ad_impressions_v2 DELETE WHERE user_hash = {hash:String}");
    expect(commands[0].query_params).toEqual({ hash: expectedHash });
    expect(commands[1].query).toContain(".ad_cta_clicks DELETE WHERE user_hash = {hash:String}");
    expect(commands[1].query_params).toEqual({ hash: expectedHash });
    expect(commands.every((c) => !c.query.includes("payments_archive"))).toBe(true);
  });

  it("enqueues durably to Redis with RPUSH + LTRIM and does NOT rely on setTimeout(1000)", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "super-secret-salt-value-123456");

    const setTimeoutSpy = vi.spyOn(global, "setTimeout");
    const fakeRedis = createFakeRedis();

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async () => {}),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const impOk = await ch.streamImpressionsToClickHouse([
      {
        ad_id: "ad-9",
        user_email: "bob@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);
    const ctaOk = await ch.streamCtaClicksToClickHouse([
      {
        ad_id: "ad-9",
        user_email: "bob@example.com",
        click_type: "whatsapp",
      },
    ]);
    const geoOk = await ch.streamTrafficGeoRollupsToClickHouse([
      {
        day_date: "2026-12-24",
        country_code: "NG",
        city: "Lagos",
        visits: 42,
      },
    ]);

    expect(impOk).toBe(true);
    expect(ctaOk).toBe(true);
    expect(geoOk).toBe(true);

    // Cluster hash-tag safe queues
    expect(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue).toBe("ch:{impressions}:queue");
    expect(ch.CLICKHOUSE_REDIS_QUEUES.impressions.processingPrefix).toBe("ch:{impressions}:processing:");
    expect(ch.CLICKHOUSE_REDIS_QUEUES.ctaClicks.queue).toBe("ch:{cta_clicks}:queue");
    expect(ch.CLICKHOUSE_REDIS_QUEUES.ctaClicks.processingPrefix).toBe("ch:{cta_clicks}:processing:");
    expect(ch.CLICKHOUSE_REDIS_QUEUES.trafficGeo.queue).toBe("ch:{traffic_geo}:queue");
    expect(ch.CLICKHOUSE_REDIS_QUEUES.trafficGeo.processingPrefix).toBe("ch:{traffic_geo}:processing:");

    expect(fakeRedis.rpushCalls).toHaveLength(3);
    // Step 4: primary enqueue does NOT blindly LTRIM oldest items away on under-cap writes
    // (overflow spills atomically to overflow_dlq instead of dropping).
    expect(fakeRedis.ltrimCalls).toHaveLength(0);
    // Zero setTimeout calls when Redis enqueue succeeds
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    setTimeoutSpy.mockRestore();
  });

  it("preserves exact event_id, event_ver, event_time, event_date, and user_hash across ClickHouse 500 requeue and caps retries", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "retry-salt-123456");

    const fakeRedis = createFakeRedis();
    let shouldFail = true;
    const seenAttempts: any[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          seenAttempts.push(...args.values);
          if (shouldFail) {
            const err: any = new Error("HTTP 500 Internal Server Error");
            err.code = "500";
            throw err;
          }
        }),
      }),
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ch = await import("@/lib/clickhouse");

    // No caller event_id supplied: generated once at enqueue time and preserved across retries
    await ch.streamImpressionsToClickHouse([
      {
        ad_id: "ad-retry",
        user_email: "retry@example.com",
        cost_per_impression: 5,
        interaction_type: "view",
      },
    ]);

    const firstFlush = await ch.flushClickHouseQueue();
    expect(firstFlush).toBe(false);
    expect(seenAttempts).toHaveLength(1);

    // Verify requeued item preserved exact identity and incremented _retryCount
    const requeuedRaw = fakeRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue) || [];
    expect(requeuedRaw).toHaveLength(1);
    const requeuedObj = JSON.parse(requeuedRaw[0]);
    expect(requeuedObj.event_id).toBe(seenAttempts[0].event_id);
    expect(requeuedObj.event_ver).toBe(seenAttempts[0].event_ver);
    expect(requeuedObj.event_time).toBe(seenAttempts[0].event_time);
    expect(requeuedObj.event_date).toBe(seenAttempts[0].event_date);
    expect(requeuedObj.user_hash).toBe(seenAttempts[0].user_hash);
    expect(requeuedObj._retryCount).toBe(1);

    // Processing key was deleted AFTER requeue
    const lingeringProcessing = (Array.from(fakeRedis.lists.keys()) as string[]).filter((k) =>
      k.includes(":processing:")
    );
    expect(lingeringProcessing).toHaveLength(0);

    // Retry succeeds with identical event_id and event_ver
    shouldFail = false;
    const secondFlush = await ch.flushClickHouseQueue();
    expect(secondFlush).toBe(true);
    expect(seenAttempts).toHaveLength(2);
    expect(seenAttempts[1].event_id).toBe(seenAttempts[0].event_id);
    expect(seenAttempts[1].event_ver).toBe(seenAttempts[0].event_ver);
    expect(seenAttempts[1].event_date).toBe(seenAttempts[0].event_date);
    expect(fakeRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue) || []).toHaveLength(0);

    // Exhaust retry cap on persistent HTTP 500
    shouldFail = true;
    await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-poison",
        ad_id: "ad-poison",
        user_email: "poison@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);
    for (let i = 0; i < 5; i++) {
      await ch.flushClickHouseQueue();
    }
    expect(fakeRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue) || []).toHaveLength(0);
    warnSpy.mockRestore();
  });

  it("leaves processing key intact for orphan recovery if Redis requeue fails after ClickHouse failure", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "orphan-salt-123456");

    // Allow initial enqueue (rpush #1), fail requeue (rpush #2)
    const fakeRedis = createFakeRedis({ failRpushAfter: 1 });

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async () => {
          throw new Error("HTTP 500");
        }),
      }),
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ch = await import("@/lib/clickhouse");
    await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-crash",
        ad_id: "ad-crash",
        user_email: "crash@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);

    const ok = await ch.flushClickHouseQueue();
    expect(ok).toBe(false);

    // Processing key must remain in Redis so orphan recovery picks it up!
    const processingKeys = (Array.from(fakeRedis.lists.keys()) as string[]).filter((k) =>
      k.startsWith(ch.CLICKHOUSE_REDIS_QUEUES.impressions.processingPrefix)
    );
    expect(processingKeys).toHaveLength(1);
    expect(fakeRedis.lists.get(processingKeys[0])).toHaveLength(1);
    warnSpy.mockRestore();
  });

  it("supports atomic LMOVE fallback when eval is unavailable and recovers stale orphan processing keys", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "lmove-salt-123456");

    const fakeRedis = createFakeRedis({ supportEval: false, supportLmove: true });
    const inserts: any[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          inserts.push(...args.values);
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const staleTs = Date.now() - 10 * 60 * 1000;
    const freshTs = Date.now() - 10 * 1000;
    const staleKey = `${ch.CLICKHOUSE_REDIS_QUEUES.impressions.processingPrefix}${staleTs}:deadbeef`;
    const freshKey = `${ch.CLICKHOUSE_REDIS_QUEUES.impressions.processingPrefix}${freshTs}:live1234`;

    fakeRedis.lists.set(staleKey, [
      JSON.stringify({
        event_id: "evt-stale-1",
        event_ver: 1735000000000,
        event_time: "2026-12-23 12:00:00.000",
        event_date: "2026-12-23",
        ad_id: "ad-stale",
        user_hash: "u_deadbeef",
        cost_per_impression: 2,
        interaction_type: "view",
        device_type: "desktop",
        country: "NG",
        count_delta: 1,
      }),
    ]);
    fakeRedis.lists.set(freshKey, [
      JSON.stringify({
        event_id: "evt-fresh-1",
        event_ver: 1735020000000,
        event_time: "2026-12-24 06:00:00.000",
        event_date: "2026-12-24",
        ad_id: "ad-fresh",
        user_hash: "u_live1234",
        cost_per_impression: 2,
        interaction_type: "view",
        device_type: "mobile",
        country: "NG",
        count_delta: 1,
      }),
    ]);
    fakeRedis.sets.set(
      ch.CLICKHOUSE_REDIS_QUEUES.impressions.processingIndex,
      new Set([staleKey, freshKey])
    );

    const recovered = await ch.recoverOrphanedClickHouseProcessingKeys();
    expect(recovered).toBe(1);
    expect(fakeRedis.lists.has(staleKey)).toBe(false);
    expect(fakeRedis.lists.has(freshKey)).toBe(true); // active claim untouched

    const flushed = await ch.flushClickHouseQueue();
    expect(flushed).toBe(true);
    expect(fakeRedis.lmoveCalls.length).toBeGreaterThan(0);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].event_id).toBe("evt-stale-1");
  });

  it("refuses unsalted user_hash emission and fails closed on erasure when PSEUDONYM_SALT is missing in strict production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("PSEUDONYM_SALT", "");
    vi.stubEnv("CLICKHOUSE_EMAIL_SALT", "");
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");

    const fakeRedis = createFakeRedis();
    const insertMock = vi.fn(async () => {});
    const commandMock = vi.fn(async () => {});

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: insertMock,
        command: commandMock,
      }),
    }));

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ch = await import("@/lib/clickhouse");

    const enqImp = await ch.streamImpressionsToClickHouse([
      {
        ad_id: "ad-1",
        user_email: "alice@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);
    const enqCta = await ch.streamCtaClicksToClickHouse([
      {
        ad_id: "ad-1",
        user_email: "alice@example.com",
        click_type: "website",
      },
    ]);
    const erased = await ch.deleteClickHouseUserData("alice@example.com");

    expect(enqImp).toBe(false);
    expect(enqCta).toBe(false);
    expect(erased).toBe(false);
    expect(insertMock).not.toHaveBeenCalled();
    expect(commandMock).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("PSEUDONYM_SALT"));
    errSpy.mockRestore();
  });

  it("wires periodic ClickHouse queue drain timer and shutdown drain in lib/workers/lifecycle.ts", () => {
    const lifecycleSrc = fs.readFileSync(
      path.join(REPO_ROOT, "lib/workers/lifecycle.ts"),
      "utf8"
    );
    expect(lifecycleSrc).toContain("CLICKHOUSE_FLUSH_INTERVAL_MS");
    expect(lifecycleSrc).toContain("clickhouseFlushTimer");
    expect(lifecycleSrc).toContain('runWithDistributedFlushLock("clickhouse", () => flushAllClickHouseQueues())');
    expect(lifecycleSrc).toContain("clearInterval(clickhouseFlushTimer)");
    expect(lifecycleSrc).toContain("flushAllClickHouseQueues().catch(() => {})");
  });

  it("treats empty pipeline.exec() [] and null rpush() from safe Redis proxy as failures (never silently drops events)", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "proxy-empty-salt-123456");

    const fakeRedis = createFakeRedis();
    const inserts: any[] = [];
    let returnEmptyExec = false;

    fakeRedis.pipeline = vi.fn(() => {
      const ops: Array<() => unknown> = [];
      const pipe = {
        rpush(key: string, ...values: string[]) {
          ops.push(() => {
            const list = fakeRedis.lists.get(key) || [];
            list.push(...values);
            fakeRedis.lists.set(key, list);
            return list.length;
          });
          return pipe;
        },
        ltrim(key: string, start: number, stop: number) {
          ops.push(() => {
            const list = fakeRedis.lists.get(key);
            if (!list) return "OK";
            const len = list.length;
            const s = start < 0 ? Math.max(0, len + start) : start;
            const e = stop < 0 ? len + stop : stop;
            fakeRedis.lists.set(key, list.slice(s, e + 1));
            return "OK";
          });
          return pipe;
        },
        async exec() {
          if (returnEmptyExec) {
            // Simulates lib/redis.ts safe proxy returning [] on timeout/disconnect/quota
            return [];
          }
          return ops.map((fn) => [null, fn()]);
        },
      };
      return pipe;
    });

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          inserts.push(...args.values);
          throw new Error("HTTP 500");
        }),
      }),
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ch = await import("@/lib/clickhouse");

    // 1. Successful enqueue to Redis
    await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-empty-exec",
        ad_id: "ad-empty-exec",
        user_email: "proxy@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);

    // 2. Now ClickHouse returns 500 and safe proxy returns [] on requeue
    returnEmptyExec = true;
    const ok = await ch.flushClickHouseQueue();
    expect(ok).toBe(false);

    // Processing key MUST remain intact for orphan recovery — never deleted!
    const processingKeys = (Array.from(fakeRedis.lists.keys()) as string[]).filter((k) =>
      k.startsWith(ch.CLICKHOUSE_REDIS_QUEUES.impressions.processingPrefix)
    );
    expect(processingKeys).toHaveLength(1);
    expect(fakeRedis.lists.get(processingKeys[0])).toHaveLength(1);
    expect(fakeRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue) || []).toHaveLength(0);

    // 3. Also verify non-pipeline rpush returning null falls back to L1 instead of dropping
    fakeRedis.pipeline = undefined as any;
    fakeRedis.rpush = vi.fn(async () => null);
    const enqFallback = await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-null-rpush",
        ad_id: "ad-null-rpush",
        user_email: "proxy2@example.com",
        cost_per_impression: Number.POSITIVE_INFINITY,
        interaction_type: "view",
      },
    ]);
    expect(enqFallback).toBe(true);
    // Flush drains L1 and verifies Infinity cost_per_impression was sanitized to 0
    await ch.flushClickHouseQueue();
    const l1Attempt = inserts.find((row) => row.event_id === "evt-null-rpush");
    expect(l1Attempt).toBeDefined();
    expect(l1Attempt.cost_per_impression).toBe(0);

    warnSpy.mockRestore();
  });

  it("falls back to atomic LMOVE and LRANGE when Redis EVAL is restricted/disabled", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "eval-disabled-salt-123456");

    const fakeRedis = createFakeRedis({ supportEval: false, supportLmove: true });
    // Real ioredis proxy ALWAYS exposes `eval` as a function even when Redis ACL blocks EVAL
    fakeRedis.eval = vi.fn(async () => {
      throw new Error("NOPERM this user has no permissions to run the 'eval' command");
    });

    const inserts: any[] = [];
    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          inserts.push(...args.values);
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const staleKey = `${ch.CLICKHOUSE_REDIS_QUEUES.impressions.processingPrefix}${
      Date.now() - 10 * 60 * 1000
    }:old12345`;
    fakeRedis.lists.set(staleKey, [
      JSON.stringify({
        event_id: "evt-noperm-1",
        event_ver: 1735000000001,
        event_time: "2026-12-23 12:00:00.001",
        event_date: "2026-12-23",
        ad_id: "ad-noperm",
        user_hash: "u_noperm",
        cost_per_impression: 3,
        interaction_type: "view",
        device_type: "mobile",
        country: "NG",
        count_delta: 1,
      }),
    ]);
    fakeRedis.sets.set(
      ch.CLICKHOUSE_REDIS_QUEUES.impressions.processingIndex,
      new Set([staleKey])
    );

    const recovered = await ch.recoverOrphanedClickHouseProcessingKeys();
    expect(recovered).toBe(1);
    expect(fakeRedis.lists.has(staleKey)).toBe(false);

    const flushed = await ch.flushClickHouseQueue();
    expect(flushed).toBe(true);
    expect(fakeRedis.eval).toHaveBeenCalled();
    expect(fakeRedis.lmoveCalls.length).toBeGreaterThan(0);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].event_id).toBe("evt-noperm-1");
  });

  it("logs CRITICAL error when events are dropped after exhausting retry cap", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "drop-log-salt-123456");

    const fakeRedis = createFakeRedis();
    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async () => {
          throw new Error("HTTP 500");
        }),
      }),
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ch = await import("@/lib/clickhouse");

    await ch.streamImpressionsToClickHouse([
      {
        event_id: "evt-drop-log-1",
        ad_id: "ad-drop",
        user_email: "drop@example.com",
        cost_per_impression: 1,
        interaction_type: "view",
      },
    ]);

    for (let i = 0; i < 5; i++) {
      await ch.flushClickHouseQueue();
    }

    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("Dropped 1 ClickHouse ad_impressions_v2 event(s)")
    );
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("evt-drop-log-1"));
    expect(errSpy.mock.calls.flat().join(" ")).not.toContain("drop@example.com");

    warnSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("promotes optional L1 retryables into Redis when Redis recovers without double-burning retry count", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "opt-promote-salt-123456");

    const fakeRedis = createFakeRedis();
    let redisOnline = false;
    let insertCalls = 0;

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => redisOnline,
      isRedisDegradedOrCooldown: () => !redisOnline,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async () => {
          insertCalls++;
          throw new Error("HTTP 500");
        }),
      }),
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ch = await import("@/lib/clickhouse");

    // Enqueue while Redis is offline -> buffered in L1
    await ch.streamCtaClicksToClickHouse([
      {
        event_id: "evt-cta-promote-1",
        ad_id: "ad-cta",
        user_email: "cta@example.com",
        click_type: "whatsapp",
      },
    ]);

    // Redis comes back online before flush
    redisOnline = true;
    const ok = await ch.flushOptionalClickHouseQueues();
    expect(ok).toBe(false);
    // Must only attempt ClickHouse once this tick (no immediate re-drain retry burn!)
    expect(insertCalls).toBe(1);

    const queued = fakeRedis.lists.get(ch.CLICKHOUSE_REDIS_QUEUES.ctaClicks.queue) || [];
    expect(queued).toHaveLength(1);
    const parsed = JSON.parse(queued[0]);
    expect(parsed.event_id).toBe("evt-cta-promote-1");
    expect(parsed._retryCount).toBe(1);
    expect(queued[0]).not.toContain("cta@example.com");

    warnSpy.mockRestore();
  });
});
