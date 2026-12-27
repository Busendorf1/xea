import fs from "fs";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}

function createStep7MockRedis(opts: { supportEval?: boolean; supportLmove?: boolean } = {}) {
  const supportEval = opts.supportEval ?? true;
  const supportLmove = opts.supportLmove ?? true;
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const hashes = new Map<string, Map<string, string>>();
  const counters = new Map<string, number>();

  const client: Record<string, any> = {
    status: "ready",
    rpush: vi.fn(async (key: string, ...values: string[]) => {
      const list = lists.get(key) || [];
      list.push(...values);
      lists.set(key, list);
      return list.length;
    }),
    llen: vi.fn(async (key: string) => (lists.get(key) || []).length),
    lrange: vi.fn(async (key: string, start: number, stop: number) => {
      const list = lists.get(key) || [];
      const end = stop < 0 ? list.length + stop + 1 : stop + 1;
      return list.slice(start, end);
    }),
    del: vi.fn(async (key: string) => {
      lists.delete(key);
      sets.delete(key);
      hashes.delete(key);
      return 1;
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
      for (const m of members) s.delete(m);
      if (s.size === 0) sets.delete(key);
      return members.length;
    }),
    sscan: vi.fn(async () => ["0", []]),
    hgetall: vi.fn(async (key: string) => {
      const h = hashes.get(key);
      if (!h) return {};
      return Object.fromEntries(h.entries());
    }),
    hincrby: vi.fn(async (key: string, field: string, inc: number) => {
      const h = hashes.get(key) || new Map<string, string>();
      const next = (Number(h.get(field) || "0") || 0) + inc;
      h.set(field, String(next));
      hashes.set(key, h);
      return next;
    }),
    hdel: vi.fn(async (key: string, ...fields: string[]) => {
      const h = hashes.get(key);
      if (!h) return 0;
      for (const f of fields) h.delete(f);
      if (h.size === 0) hashes.delete(key);
      return fields.length;
    }),
    zrangebyscore: vi.fn(async () => []),
    incrby: vi.fn(async (key: string, inc: number) => {
      const next = (counters.get(key) || 0) + inc;
      counters.set(key, next);
      return next;
    }),
    pipeline: vi.fn(() => {
      const ops: Array<() => any> = [];
      const pipe: Record<string, any> = {
        rpush: (key: string, ...values: string[]) => {
          ops.push(() => {
            const list = lists.get(key) || [];
            list.push(...values);
            lists.set(key, list);
            return list.length;
          });
          return pipe;
        },
        hincrby: (key: string, field: string, inc: number) => {
          ops.push(() => {
            const h = hashes.get(key) || new Map<string, string>();
            const next = (Number(h.get(field) || "0") || 0) + inc;
            h.set(field, String(next));
            hashes.set(key, h);
            return next;
          });
          return pipe;
        },
        exec: async () => ops.map((fn) => [null, fn()]),
      };
      return pipe;
    }),
  };

  if (supportLmove) {
    client.lmove = vi.fn(async (src: string, dst: string) => {
      const srcList = lists.get(src) || [];
      const item = srcList.shift();
      if (item === undefined) return null;
      if (srcList.length > 0) lists.set(src, srcList);
      else lists.delete(src);
      const dstList = lists.get(dst) || [];
      dstList.push(item);
      lists.set(dst, dstList);
      return item;
    });
  }

  if (supportEval) {
    client.eval = vi.fn(async (script: string, _numKeys: number, ...args: string[]) => {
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
          if (idx) {
            const s = sets.get(idx) || new Set<string>();
            s.add(dst);
            sets.set(idx, s);
          }
        }
        return claimed;
      }
      if (script.includes("HGET")) {
        const [activeKey, shardField, expectedGen] = args;
        const h = hashes.get(activeKey);
        if (h && h.get(shardField) === expectedGen) {
          h.delete(shardField);
          if (h.size === 0) hashes.delete(activeKey);
          return 1;
        }
        return 0;
      }
      if (script.includes("Atomically capture")) {
        return [0, []];
      }
      return 0;
    });
  }

  return { client, lists, sets, hashes };
}

afterEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Step 7 — ClickHouse schema versioning, client safety caps, redundant SADD removal, and docs", () => {
  it("caps max_open_connections (default 12) and sets clickhouse_settings.max_execution_time (default 15) with bounded env overrides", async () => {
    const capturedConfigs: Array<Record<string, any>> = [];
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: (cfg: Record<string, any>) => {
        capturedConfigs.push(cfg);
        return { close: vi.fn(async () => {}) };
      },
    }));

    const cases: Array<{
      maxConn?: string;
      maxExec?: string;
      expectedConn: number;
      expectedExec: number;
    }> = [
      { expectedConn: 12, expectedExec: 15 },
      { maxConn: "24", maxExec: "30", expectedConn: 24, expectedExec: 30 },
      { maxConn: "999", maxExec: "999", expectedConn: 64, expectedExec: 120 },
      { maxConn: "1", maxExec: "1", expectedConn: 1, expectedExec: 1 },
      { maxConn: "0", maxExec: "-5", expectedConn: 12, expectedExec: 15 },
      { maxConn: "16abc", maxExec: "12.5", expectedConn: 12, expectedExec: 15 },
    ];

    for (const tc of cases) {
      vi.resetModules();
      vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
      vi.stubEnv("CLICKHOUSE_PASSWORD", "test-secret");
      vi.stubEnv("CLICKHOUSE_MAX_OPEN_CONNECTIONS", tc.maxConn ?? "");
      vi.stubEnv("CLICKHOUSE_MAX_EXECUTION_TIME", tc.maxExec ?? "");

      const ch = await import("@/lib/clickhouse");
      expect(ch.getClickHouseClient()).not.toBeNull();
      const latest = capturedConfigs[capturedConfigs.length - 1];
      expect(latest.max_open_connections).toBe(tc.expectedConn);
      expect(latest.clickhouse_settings).toEqual({ max_execution_time: tc.expectedExec });
      await ch.closeClickHouseClient();
    }
  });

  it("emits deterministic event_ver on traffic_geo_daily rows, preserves it across retries, fills legacy missing event_ver, and aligns event bus envelope event_ver", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "test-secret");
    vi.stubEnv("CH_REDIS_QUEUE_SHARDS", "1");

    const { client: mockRedis, lists, hashes } = createStep7MockRedis();
    const inserted: Array<{ table: string; values: Array<Record<string, any>> }> = [];

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: Array<Record<string, any>> }) => {
          inserted.push(args);
        }),
        close: vi.fn(async () => {}),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const explicitVer = 1798350000123;

    await ch.streamTrafficGeoRollupsToClickHouse([
      { day_date: "2026-12-27", country_code: "NG", city: "Lagos", visits: 10, event_ver: explicitVer },
      { day_date: "2026-12-27", country_code: "GH", city: "Accra", visits: 4, event_ver: -5 },
      { day_date: "2026-12-27", country_code: "KE", city: "Nairobi", visits: 7 },
    ]);

    // Legacy item without event_ver queued directly in Redis
    const geoQueue = ch.CLICKHOUSE_REDIS_QUEUES.trafficGeo.queue;
    await mockRedis.rpush(
      geoQueue,
      JSON.stringify({ day_date: "2026-12-26", country_code: "ZA", city: "Cape Town", visits: 2 })
    );
    await mockRedis.hincrby("ch:{traffic_geo}:active_shards", "0", 1);
    expect(lists.get(geoQueue)).toHaveLength(4);
    expect(hashes.size).toBeGreaterThan(0);

    expect(await ch.flushOptionalClickHouseQueues()).toBe(true);
    const geoInsert = inserted.find((i) => i.table === "traffic_geo_daily");
    expect(geoInsert).toBeDefined();
    expect(geoInsert!.values).toHaveLength(4);

    const byCity = new Map(geoInsert!.values.map((r) => [r.city, r]));
    expect(byCity.get("Lagos")?.event_ver).toBe(explicitVer);
    expect(Number.isInteger(byCity.get("Accra")?.event_ver)).toBe(true);
    expect(byCity.get("Accra")?.event_ver).toBeGreaterThan(0);
    expect(Number.isInteger(byCity.get("Nairobi")?.event_ver)).toBe(true);
    expect(byCity.get("Nairobi")?.event_ver).toBeGreaterThan(0);
    expect(Number.isInteger(byCity.get("Cape Town")?.event_ver)).toBe(true);
    expect(byCity.get("Cape Town")?.event_ver).toBeGreaterThan(0);

    // Event bus envelope event_ver matches row.event_ver
    vi.stubEnv("EVENT_BUS_MODE", "http_proxy");
    vi.stubEnv("EVENT_BUS_HTTP_URL", "https://bus.test.local");
    let capturedBody: any = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body || "{}"));
        return new Response(JSON.stringify({ offsets: [{ partition: 0, offset: 1 }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      })
    );

    expect(
      await ch.streamTrafficGeoRollupsToClickHouse([
        { day_date: "2026-12-27", country_code: "NG", city: "Abuja", visits: 3, event_ver: 1798350000999 },
      ])
    ).toBe(true);
    expect(capturedBody.records[0].value.event_ver).toBe(1798350000999);
    expect(capturedBody.records[0].value.payload.event_ver).toBe(1798350000999);
  });

  it("does not issue redundant client.sadd after LUA_CLAIM_BATCH, but keeps client.sadd on non-Lua LMOVE fallback", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "test-secret");
    vi.stubEnv("PSEUDONYM_SALT", "step7-salt-1234567890-abcdef");
    vi.stubEnv("CH_REDIS_QUEUE_SHARDS", "1");

    // 1. Lua path: LUA_CLAIM_BATCH already executes SADD atomically -> zero client.sadd calls
    const luaRedis = createStep7MockRedis({ supportEval: true, supportLmove: true });
    vi.doMock("@/lib/redis", () => ({
      default: luaRedis.client,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      }),
    }));

    let ch = await import("@/lib/clickhouse");
    await ch.streamImpressionsToClickHouse([
      { event_id: "lua-1", ad_id: "ad-1", user_email: "u@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    expect(await ch.flushClickHouseQueue()).toBe(true);
    expect(luaRedis.client.eval).toHaveBeenCalled();
    expect(luaRedis.client.sadd).not.toHaveBeenCalled();

    // 2. Non-Lua fallback path (EVAL absent -> LMOVE) MUST still register processing key via client.sadd
    vi.resetModules();
    const fallbackRedis = createStep7MockRedis({ supportEval: false, supportLmove: true });
    vi.doMock("@/lib/redis", () => ({
      default: fallbackRedis.client,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      }),
    }));

    ch = await import("@/lib/clickhouse");
    await ch.streamImpressionsToClickHouse([
      { event_id: "lmove-1", ad_id: "ad-1", user_email: "u@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    expect(await ch.flushClickHouseQueue()).toBe(true);
    expect(fallbackRedis.client.lmove).toHaveBeenCalled();
    expect(fallbackRedis.client.sadd).toHaveBeenCalledWith(
      ch.CLICKHOUSE_REDIS_QUEUES.impressions.processingIndex,
      expect.stringContaining(ch.CLICKHOUSE_REDIS_QUEUES.impressions.processingPrefix)
    );
  });

  it("folds 004, 005, and 007 into 000_new_account_bootstrap.sql and keeps 007_version_traffic_geo_daily.sql safe", () => {
    const sql000 = stripSqlComments(readRepoFile("scripts/clickhouse/000_new_account_bootstrap.sql"));
    expect(sql000).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+default\.traffic_geo_daily[\s\S]*event_ver\s+UInt64\s+DEFAULT\s+toUnixTimestamp64Milli\(now64\(3\)\)[\s\S]*ENGINE\s*=\s*ReplacingMergeTree\(event_ver\)/i);
    expect(sql000).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+default\.ad_daily_stats\b/i);
    expect(sql000).toMatch(/CREATE\s+MATERIALIZED\s+VIEW\s+IF\s+NOT\s+EXISTS\s+default\.ad_daily_stats_impressions_mv/i);
    expect(sql000).toMatch(/CREATE\s+MATERIALIZED\s+VIEW\s+IF\s+NOT\s+EXISTS\s+default\.ad_daily_stats_clicks_mv/i);
    expect(sql000).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+default\.ad_daily_stats_dedup\b/i);
    expect(sql000).toMatch(/CREATE\s+MATERIALIZED\s+VIEW\s+IF\s+NOT\s+EXISTS\s+default\.ad_daily_stats_dedup_impressions_mv/i);
    expect(sql000).toMatch(/uniqExactStateIf/i);
    for (const version of [
      "000_new_account_bootstrap",
      "004_ad_daily_stats_mv",
      "005_dedup_ad_daily_stats_views",
      "007_version_traffic_geo_daily",
    ]) {
      expect(sql000).toContain(`'${version}'`);
    }

    const sql007Raw = readRepoFile("scripts/clickhouse/007_version_traffic_geo_daily.sql");
    const sql007 = stripSqlComments(sql007Raw);
    expect(sql007).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+default\.traffic_geo_daily_new/i);
    expect(sql007).toMatch(/event_ver\s+UInt64\s+DEFAULT\s+toUnixTimestamp64Milli\(now64\(3\)\)/i);
    expect(sql007).toMatch(/ENGINE\s*=\s*ReplacingMergeTree\(event_ver\)/i);
    expect(sql007).not.toMatch(/\bEXCHANGE\s+TABLES\b/i);
    expect(sql007Raw).toMatch(/--\s*EXCHANGE\s+TABLES\s+default\.traffic_geo_daily\s+AND\s+default\.traffic_geo_daily_new/i);
    expect(sql007).toContain("'007_version_traffic_geo_daily'");
  });

  it("keeps docs/multi_region_r2_eventbus_rec32.md cron count and names aligned with render.yaml", () => {
    const renderYaml = readRepoFile("render.yaml");
    const cronNames = Array.from(renderYaml.matchAll(/^\s*name:\s*(xea-cron-[a-z0-9-]+)\s*$/gm)).map(
      (m) => m[1]
    );
    expect(cronNames).toHaveLength(6);

    const doc = readRepoFile("docs/multi_region_r2_eventbus_rec32.md");
    expect(doc).toContain(`(${cronNames.length} jobs)`);
    expect(doc).toContain("`default.traffic_geo_daily` (`ReplacingMergeTree(event_ver)`)");
    expect(doc).not.toContain("`default.traffic_geo_daily` (`ReplacingMergeTree()`)");
    for (const cronName of cronNames) {
      expect(doc).toContain(cronName);
    }

    const sql001 = stripSqlComments(readRepoFile("scripts/clickhouse/001_analytics_and_archive_schema.sql"));
    expect(sql001).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+default\.traffic_geo_daily[\s\S]*event_ver\s+UInt64\s+DEFAULT\s+toUnixTimestamp64Milli\(now64\(3\)\)[\s\S]*ENGINE\s*=\s*ReplacingMergeTree\(event_ver\)/i
    );
    const sql003 = readRepoFile("scripts/clickhouse/003_kafka_redpanda_event_bus_blueprint.sql");
    expect(sql003).toContain("default.traffic_geo_daily   ReplacingMergeTree(event_ver)");
    expect(sql003).toContain("if(event_ver > 0, event_ver, toUnixTimestamp64Milli(now64(3))) AS event_ver");
  });

  it("closeClickHouseClient({ flushPending: false }) skips draining L1 while default still drains", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "test-secret");
    vi.stubEnv("PSEUDONYM_SALT", "step7-close-salt-1234567890");

    const inserted: unknown[] = [];
    const closeSpy = vi.fn(async () => {});
    vi.doMock("@/lib/redis", () => ({
      default: { status: "end" },
      isRedisReady: () => false,
      isRedisDegradedOrCooldown: () => true,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { values: unknown[] }) => {
          inserted.push(...args.values);
        }),
        close: closeSpy,
      }),
    }));

    // 1. flushPending: false drops L1 buffer on close without inserting
    let ch = await import("@/lib/clickhouse");
    ch.getClickHouseClient();
    await ch.streamImpressionsToClickHouse([
      { event_id: "skip-flush-1", ad_id: "ad-1", user_email: "u@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    await ch.closeClickHouseClient({ flushPending: false });
    expect(inserted).toHaveLength(0);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // 2. Default closeClickHouseClient() drains L1 buffer before closing
    vi.resetModules();
    inserted.length = 0;
    closeSpy.mockClear();
    ch = await import("@/lib/clickhouse");
    ch.getClickHouseClient();
    await ch.streamImpressionsToClickHouse([
      { event_id: "do-flush-1", ad_id: "ad-1", user_email: "u@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    await ch.closeClickHouseClient();
    expect(inserted).toHaveLength(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("makes scripts/test-clickhouse.ts self-cleaning without resurrecting failed L1 writes or wiping pre-existing orphan rollups", () => {
    const script = readRepoFile("scripts/test-clickhouse.ts");
    expect(script).toContain("crypto.randomBytes");
    expect(script).toContain("--keep");
    expect(script).toContain("ad_impressions_v2 FINAL");
    expect(script).toContain("ad_daily_stats_dedup");
    expect(script).toContain("uniqExactMerge(views_state)");
    expect(script).toContain('mutations_sync: "1"');
    expect(script).toContain("AbortSignal.timeout(10_000)");
    expect(script).not.toContain("AbortSignal.timeout(30_000)");
    expect(script).toContain("baselineImpRows === 0 && baselineStatsRows === 0 && baselineDedupRows === 0");
    expect(script).toContain("closeClickHouseClient({ flushPending: keepRows || !inserted || flushed })");
    expect(script).toContain("process.exitCode = 1");
  });

  it("scripts/test-clickhouse.ts does not resurrect L1 rows after failed flush and preserves pre-existing orphan rollups", async () => {
    const origArgv = process.argv;
    const origExitCode = process.exitCode;
    const runScenario = async (opts: {
      failFirstInsert?: boolean;
      baselineStatsRows?: number;
      baselineDedupRows?: number;
      keep?: boolean;
    }) => {
      vi.resetModules();
      vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
      vi.stubEnv("CLICKHOUSE_PASSWORD", "test-secret");
      vi.stubEnv("CLICKHOUSE_DATABASE", "default");
      vi.stubEnv("PSEUDONYM_SALT", "step7-script-salt-1234567890");
      process.argv = opts.keep ? ["node", "scripts/test-clickhouse.ts", "--keep"] : ["node", "scripts/test-clickhouse.ts"];
      process.exitCode = 0;

      const insertCalls: unknown[] = [];
      const deleteQueries: string[] = [];
      const closeSpy = vi.fn(async () => {});
      let insertAttempt = 0;

      vi.doMock("dotenv", () => ({ default: { config: vi.fn() } }));
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => true,
      }));
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({
          ping: vi.fn(async () => ({ success: true })),
          query: vi.fn(async (args: { query: string }) => {
            if (args.query.includes("FROM default.ad_impressions_v2 FINAL")) {
              if (args.query.includes("event_id =")) {
                return { json: async () => [{ total_rows: "1", total_units: "1" }] };
              }
              return { json: async () => [{ total_rows: "0" }] };
            }
            if (args.query.includes("FROM default.ad_daily_stats\n") || args.query.includes("FROM default.ad_daily_stats ")) {
              return { json: async () => [{ total_rows: String(opts.baselineStatsRows ?? 0) }] };
            }
            if (args.query.includes("FROM default.ad_daily_stats_dedup")) {
              if (args.query.includes("total_rows")) {
                return {
                  json: async () => [
                    {
                      total_rows: String(opts.baselineDedupRows ?? 0),
                      dedup_views: String(opts.baselineDedupRows ?? 0),
                    },
                  ],
                };
              }
              return { json: async () => [{ dedup_views: String((opts.baselineDedupRows ?? 0) + 1) }] };
            }
            return { json: async () => [] };
          }),
          insert: vi.fn(async (args: { values: unknown[] }) => {
            insertAttempt++;
            insertCalls.push(args.values);
            if (opts.failFirstInsert && insertAttempt === 1) {
              const err = Object.assign(new Error("HTTP 500 transient insert failure"), { code: "500" });
              throw err;
            }
          }),
          command: vi.fn(async (args: { query: string }) => {
            deleteQueries.push(args.query);
          }),
          close: closeSpy,
        }),
      }));

      vi.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});

      await import("../../scripts/test-clickhouse");
      // Allow main() async chain to settle (script runs main() at import time)
      for (let i = 0; i < 10 && closeSpy.mock.calls.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const exitCode = process.exitCode;
      process.argv = origArgv;
      process.exitCode = origExitCode;
      return { insertCalls, deleteQueries, closeSpy, warnSpy, exitCode };
    };

    try {
      // 1. Transient HTTP 500 leaves event in L1 -> closeClickHouseClient MUST NOT flush it after DELETE
      const failedFlush = await runScenario({ failFirstInsert: true });
      expect(failedFlush.exitCode).toBe(1);
      expect(failedFlush.insertCalls).toHaveLength(1);
      expect(failedFlush.closeSpy).toHaveBeenCalledTimes(1);
      expect(failedFlush.warnSpy).toHaveBeenCalledWith(expect.stringContaining("suppressing close-time L1 flush"));

      // 2. Orphaned pre-existing rollup row with 0 impression rows -> MUST NOT delete rollups
      const orphanRollup = await runScenario({ baselineStatsRows: 1, baselineDedupRows: 0 });
      expect(orphanRollup.exitCode).toBe(0);
      expect(orphanRollup.deleteQueries).toHaveLength(1);
      expect(orphanRollup.deleteQueries[0]).toContain("ad_impressions_v2 DELETE");

      // 3. Clean baseline -> deletes ad_impressions_v2, ad_daily_stats, ad_daily_stats_dedup
      const cleanRun = await runScenario({});
      expect(cleanRun.exitCode).toBe(0);
      expect(cleanRun.deleteQueries).toHaveLength(3);
      expect(cleanRun.deleteQueries[0]).toContain("ad_impressions_v2 DELETE");
      expect(cleanRun.deleteQueries[1]).toContain("ad_daily_stats DELETE");
      expect(cleanRun.deleteQueries[2]).toContain("ad_daily_stats_dedup DELETE");

      // 4. --keep -> executes zero DELETE commands
      const keepRun = await runScenario({ keep: true });
      expect(keepRun.exitCode).toBe(0);
      expect(keepRun.deleteQueries).toHaveLength(0);
    } finally {
      process.argv = origArgv;
      process.exitCode = origExitCode;
    }
  });
});
