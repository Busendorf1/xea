import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

function createStep5FakeRedis(opts: {
  includeZset?: boolean;
  includeSadd?: boolean;
  saddReturnsNull?: boolean;
  saddThrows?: boolean;
} = {}) {
  const includeZset = opts.includeZset !== false;
  const includeSadd = opts.includeSadd !== false;
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const hashes = new Map<string, Map<string, string>>();
  const zsets = new Map<string, Map<string, number>>();
  const commandLog: Array<{ cmd: string; key: string; args?: unknown[] }> = [];

  const client: Record<string, any> = {
    status: "ready",
    lists,
    sets,
    hashes,
    zsets,
    commandLog,
    set: vi.fn(async (key: string, _val: string, ...args: unknown[]) => {
      commandLog.push({ cmd: "SET", key, args });
      return "OK";
    }),
    get: vi.fn(async (key: string) => {
      commandLog.push({ cmd: "GET", key });
      return null;
    }),
    del: vi.fn(async (key: string) => {
      commandLog.push({ cmd: "DEL", key });
      return lists.delete(key) ? 1 : 0;
    }),
    exists: vi.fn(async (key: string) => (lists.has(key) || sets.has(key) ? 1 : 0)),
    rpush: vi.fn(async (key: string, ...values: string[]) => {
      commandLog.push({ cmd: "RPUSH", key, args: [values.length] });
      const list = lists.get(key) || [];
      list.push(...values);
      lists.set(key, list);
      return list.length;
    }),
    lrange: vi.fn(async (key: string, start: number, stop: number) => {
      const list = lists.get(key) || [];
      return stop === -1 ? list.slice(start) : list.slice(start, stop + 1);
    }),
    ltrim: vi.fn(async (key: string, start: number, stop: number) => {
      const list = lists.get(key) || [];
      const len = list.length;
      const s = start < 0 ? Math.max(0, len + start) : start;
      const e = stop < 0 ? len + stop : stop;
      lists.set(key, list.slice(s, e + 1));
      return "OK";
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
    smembers: vi.fn(async (key: string) => {
      commandLog.push({ cmd: "SMEMBERS", key });
      return Array.from(sets.get(key) || []);
    }),
    sscan: vi.fn(async (key: string) => {
      commandLog.push({ cmd: "SSCAN", key });
      return ["0", Array.from(sets.get(key) || [])];
    }),
    hgetall: vi.fn(async (key: string) => {
      commandLog.push({ cmd: "HGETALL", key });
      const h = hashes.get(key);
      if (!h) return {};
      return Object.fromEntries(h.entries());
    }),
    hget: vi.fn(async (key: string, field: string) => {
      return hashes.get(key)?.get(field) ?? null;
    }),
    hdel: vi.fn(async (key: string, ...fields: string[]) => {
      commandLog.push({ cmd: "HDEL", key, args: fields });
      const h = hashes.get(key);
      if (!h) return 0;
      let removed = 0;
      for (const f of fields) {
        if (h.delete(f)) removed++;
      }
      return removed;
    }),
    hincrby: vi.fn(async (key: string, field: string, amount: number) => {
      commandLog.push({ cmd: "HINCRBY", key, args: [field, amount] });
      const h = hashes.get(key) || new Map<string, string>();
      const next = (Number(h.get(field)) || 0) + Number(amount);
      h.set(field, String(next));
      hashes.set(key, h);
      return next;
    }),
    pipeline: vi.fn(() => {
      const ops: Array<() => unknown> = [];
      const pipe: Record<string, any> = {
        rpush(key: string, ...values: string[]) {
          ops.push(() => {
            const list = lists.get(key) || [];
            list.push(...values);
            lists.set(key, list);
            return list.length;
          });
          return pipe;
        },
        hincrby(key: string, field: string, amount: number) {
          ops.push(() => {
            const h = hashes.get(key) || new Map<string, string>();
            const next = (Number(h.get(field)) || 0) + Number(amount);
            h.set(field, String(next));
            hashes.set(key, h);
            return next;
          });
          return pipe;
        },
        async exec() {
          return ops.map((fn) => [null, fn()]);
        },
      };
      return pipe;
    }),
    eval: vi.fn(async (script: string, _numKeys: number, ...args: string[]) => {
      if (script.includes("LPOP")) {
        const [src, dst, idx, countStr] = args;
        commandLog.push({ cmd: "EVAL_CLAIM", key: src });
        const srcList = lists.get(src) || [];
        const take = Math.min(srcList.length, Number(countStr) || 500);
        if (take === 0) return [];
        const claimed = srcList.splice(0, take);
        lists.set(src, srcList);
        const dstList = lists.get(dst) || [];
        dstList.push(...claimed);
        lists.set(dst, dstList);
        if (idx) {
          const s = sets.get(idx) || new Set<string>();
          s.add(dst);
          sets.set(idx, s);
        }
        return claimed;
      }
      if (script.includes("HGET")) {
        const [activeKey, shardField, expectedGen] = args;
        const h = hashes.get(activeKey);
        if (h && h.get(shardField) === expectedGen) {
          h.delete(shardField);
          return 1;
        }
        return 0;
      }
      if (script.includes("PEXPIRE")) return 1;
      if (script.includes("del")) return 1;
      return 0;
    }),
  };

  if (includeSadd) {
    client.sadd = vi.fn(async (key: string, ...members: string[]) => {
      commandLog.push({ cmd: "SADD", key, args: members });
      if (opts.saddThrows) throw new Error("Redis SADD down");
      if (opts.saddReturnsNull) return null;
      const s = sets.get(key) || new Set<string>();
      let added = 0;
      for (const m of members) {
        if (!s.has(m)) {
          s.add(m);
          added++;
        }
      }
      sets.set(key, s);
      return added;
    });
  }

  if (includeZset) {
    client.zadd = vi.fn(async (key: string, score: number, member: string) => {
      commandLog.push({ cmd: "ZADD", key, args: [score, member] });
      const z = zsets.get(key) || new Map<string, number>();
      const existed = z.has(member);
      z.set(member, Number(score));
      zsets.set(key, z);
      return existed ? 0 : 1;
    });
    client.zrangebyscore = vi.fn(async (key: string, min: number | string, max: number | string) => {
      commandLog.push({ cmd: "ZRANGEBYSCORE", key, args: [min, max] });
      const z = zsets.get(key);
      if (!z) return [];
      const minNum = min === "-inf" ? -Infinity : Number(min);
      const maxNum = max === "+inf" ? Infinity : Number(max);
      const out: string[] = [];
      for (const [m, s] of z.entries()) {
        if (s >= minNum && s <= maxNum) out.push(m);
      }
      return out;
    });
    client.zremrangebyscore = vi.fn(async (key: string, min: number | string, max: number | string) => {
      commandLog.push({ cmd: "ZREMRANGEBYSCORE", key, args: [min, max] });
      const z = zsets.get(key);
      if (!z) return 0;
      const minNum = min === "-inf" ? -Infinity : Number(min);
      const maxNum = max === "+inf" ? Infinity : Number(max);
      let removed = 0;
      for (const [m, s] of Array.from(z.entries())) {
        if (s >= minNum && s <= maxNum) {
          z.delete(m);
          removed++;
        }
      }
      return removed;
    });
  }

  return client;
}

function loadEdgeDeactivationWithMocks(envOverrides: Record<string, string> = {}) {
  const relPath = "supabase/functions/user-action/deactivation.ts";
  const absPath = path.join(REPO_ROOT, relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const pipelineCalls: Array<Array<Array<string | number>>> = [];
  let pipelineResult: Array<{ result?: unknown; error?: string }> | null = [
    { result: 1 },
    { result: 1 },
  ];
  const upstashPipelineMock = vi.fn(async (cmds: Array<Array<string | number>>) => {
    pipelineCalls.push(cmds);
    return pipelineResult;
  });

  const stubMod = (specifier: string) => {
    switch (specifier) {
      case "../_shared/auth.ts":
        return { invalidateEdgeAuthCacheForUser: vi.fn() };
      case "../_shared/categoryPool.ts":
        return { invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}) };
      case "../_shared/cors.ts":
        return {
          errorResponse: (message: string, status = 400, extra?: Record<string, unknown>) =>
            new Response(JSON.stringify({ error: message, ...(extra || {}) }), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
          jsonResponse: (payload: unknown, status = 200) =>
            new Response(JSON.stringify(payload), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
        };
      case "../_shared/rateLimit.ts":
        return { upstashPipeline: upstashPipelineMock };
      case "../_shared/walletPin.ts":
        return { verifyTransactionPinEdge: vi.fn(async () => ({ valid: true })) };
      case "../_shared/userIdResolver.ts":
        return {
          evictUserIdCacheEdge: vi.fn(async () => {}),
          primeUserIdCacheEdge: vi.fn(),
          resolveUserIdByEmailEdge: vi.fn(async () => null),
        };
      default:
        throw new Error(`Unexpected import in deactivation.ts: ${specifier}`);
    }
  };

  const envMap: Record<string, string> = { ...envOverrides };
  const denoStub = {
    env: {
      get: (k: string) => envMap[k] ?? "",
    },
  };

  const mod = {
    exports: {} as {
      handleDeactivateAccount: (
        supabase: unknown,
        cleanEmail: string,
        body: Record<string, unknown>,
        req?: Request
      ) => Promise<Response>;
      hashUserEmailForClickHouseEdge: (email: string) => Promise<string | null>;
    },
  };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(stubMod, mod, mod.exports, denoStub);
  return {
    ...mod.exports,
    upstashPipelineMock,
    pipelineCalls,
    setPipelineResult: (res: Array<{ result?: unknown; error?: string }> | null) => {
      pipelineResult = res;
    },
  };
}

function createFakeSupabaseForEdge(userRow: Record<string, unknown> | null) {
  const makeChain = (table: string) => {
    const chain: Record<string, any> = {
      select: () => chain,
      delete: () => chain,
      update: () => chain,
      insert: () => chain,
      upsert: () => chain,
      eq: () => chain,
      or: () => chain,
      in: () => chain,
      contains: () => chain,
      limit: () => chain,
      maybeSingle: async () => {
        if (table === "users") {
          return { data: userRow, error: userRow ? null : null };
        }
        return { data: null, error: null };
      },
      then: (resolve: (v: unknown) => void) =>
        Promise.resolve({ data: [], error: null }).then(resolve),
    };
    return chain;
  };
  return {
    from: (table: string) => makeChain(table),
    rpc: vi.fn(async (name: string) => {
      if (name === "deactivate_user_atomic") {
        return {
          data: {
            success: true,
            notifications_sent: 1,
            ledger_pseudonym: "deleted_00000000000000000000000000000000@pseudonym.paayh.invalid",
          },
          error: null,
        };
      }
      return { data: null, error: null };
    }),
    storage: {
      from: () => ({ remove: vi.fn(async () => ({ data: [], error: null })) }),
    },
  };
}

describe("Step 5 (P1 #5): GDPR erasure durability, anti-resurrection, Edge parity, and heartbeat gating", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doUnmock("@/lib/clickhouse");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@clickhouse/client");
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("confirms only ad_impressions_v2 and ad_cta_clicks carry user_hash (rollups & geo do not)", () => {
    const schema001 = fs.readFileSync(
      path.join(REPO_ROOT, "scripts/clickhouse/001_analytics_and_archive_schema.sql"),
      "utf8"
    );
    const schema004 = fs.readFileSync(
      path.join(REPO_ROOT, "scripts/clickhouse/004_ad_daily_stats_mv.sql"),
      "utf8"
    );
    const schema005 = fs.readFileSync(
      path.join(REPO_ROOT, "scripts/clickhouse/005_dedup_ad_daily_stats_views.sql"),
      "utf8"
    );
    const trafficBlock = schema001
      .split("CREATE TABLE IF NOT EXISTS default.traffic_geo_daily")[1]
      .split("-- 4.")[0];
    expect(trafficBlock).not.toContain("user_hash");
    expect(schema004).not.toContain("user_hash");
    expect(schema005).not.toContain("user_hash");
  });

  it("does NOT swallow non-UNKNOWN_TABLE errors on ad_cta_clicks (returns false, enqueues pending hash, records tombstone, sends mutations_sync=1)", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "step5-salt-1234567890-abcdef");

    const fakeRedis = createStep5FakeRedis();
    const commands: any[] = [];
    const errorCases = [
      Object.assign(new Error("ACCESS_DENIED: not allowed"), { type: "ACCESS_DENIED", code: "497" }),
      Object.assign(new Error("Not enough privileges for table default.ad_cta_clicks (or table does not exist)"), { type: "ACCESS_DENIED", code: "497" }),
      Object.assign(new Error("Column user_hash does not exist in table default.ad_cta_clicks"), { type: "NO_SUCH_COLUMN_IN_TABLE", code: "16" }),
      Object.assign(new Error("UNKNOWN_DATABASE: db missing"), { type: "UNKNOWN_DATABASE", code: "81" }),
      new Error("Column foo in table default.ad_cta_clicks does not exist"),
      // Put soft-transient TIMEOUT_EXCEEDED last since it trips the circuit breaker
      Object.assign(new Error("TIMEOUT_EXCEEDED"), { type: "TIMEOUT_EXCEEDED", code: "159" }),
    ];

    let activeErr: Error = errorCases[0];
    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        command: vi.fn(async (params: any) => {
          commands.push(params);
          if (params.query.includes(".ad_cta_clicks")) {
            throw activeErr;
          }
        }),
      }),
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ch = await import("@/lib/clickhouse");
    const expectedHash = ch.hashUserEmailForClickHouse("Alice@Example.com");
    expect(expectedHash).toMatch(/^u_[0-9a-f]{32}$/);

    for (const err of errorCases) {
      activeErr = err;
      commands.length = 0;
      fakeRedis.sets.clear();
      fakeRedis.zsets.clear();

      const ok = await ch.deleteClickHouseUserData("Alice@Example.com");
      expect(ok).toBe(false);
      expect(commands).toHaveLength(2);
      expect(commands[0].query).toContain(".ad_impressions_v2 DELETE WHERE user_hash = {hash:String}");
      expect(commands[0].clickhouse_settings).toEqual({ mutations_sync: "1" });
      expect(commands[0].abort_signal).toBeInstanceOf(AbortSignal);
      expect(commands[1].query).toContain(".ad_cta_clicks DELETE WHERE user_hash = {hash:String}");
      expect(commands[1].clickhouse_settings).toEqual({ mutations_sync: "1" });
      expect(commands[1].abort_signal).toBeInstanceOf(AbortSignal);
      expect(commands.every((c) => !c.query.includes("payments_archive"))).toBe(true);

      const pending = Array.from(fakeRedis.sets.get("ch:gdpr_erasure:pending") || []);
      expect(pending).toEqual([expectedHash]);
      expect(pending[0]).not.toContain("@");

      const tombstones = fakeRedis.zsets.get("ch:erased_users");
      expect(tombstones?.has(expectedHash)).toBe(true);
      expect((tombstones?.get(expectedHash) || 0) > Date.now() + 6 * 86400 * 1000).toBe(true);
    }
    warnSpy.mockRestore();
  });

  it("ignores true UNKNOWN_TABLE on ad_cta_clicks and returns true without enqueuing pending retry", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "step5-salt-1234567890-abcdef");

    const fakeRedis = createStep5FakeRedis();
    const commands: any[] = [];
    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        command: vi.fn(async (params: any) => {
          commands.push(params);
          if (params.query.includes(".ad_cta_clicks")) {
            throw Object.assign(new Error("Table default.ad_cta_clicks does not exist"), {
              type: "UNKNOWN_TABLE",
              code: "60",
            });
          }
        }),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const expectedHash = ch.hashUserEmailForClickHouse("bob@example.com");
    const ok = await ch.deleteClickHouseUserData("bob@example.com");
    expect(ok).toBe(true);
    expect(commands).toHaveLength(2);
    expect(fakeRedis.sets.get("ch:gdpr_erasure:pending")?.size || 0).toBe(0);
    expect(fakeRedis.zsets.get("ch:erased_users")?.has(expectedHash)).toBe(true);
  });

  it("suppresses tombstoned rows in Redis queues and L1 queues, allows surviving rows, and issues 0 tombstone Redis commands when idle or for traffic_geo_daily", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "step5-salt-1234567890-abcdef");

    const fakeRedis = createStep5FakeRedis();
    const inserts: any[] = [];
    let redisOnline = true;
    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => redisOnline,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (params: any) => {
          inserts.push(params);
        }),
        command: vi.fn(async () => {}),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    const erasedHash = ch.hashUserEmailForClickHouse("erased@example.com");
    const keepHash = ch.hashUserEmailForClickHouse("keep@example.com");

    // 1. Idle flush executes ZERO tombstone Redis commands
    fakeRedis.commandLog.length = 0;
    await ch.flushAllClickHouseQueues();
    const idleTombstoneCmds = fakeRedis.commandLog.filter((c: { cmd: string }) =>
      ["ZRANGEBYSCORE", "ZREMRANGEBYSCORE", "ZADD", "SMEMBERS"].includes(c.cmd)
    );
    expect(idleTombstoneCmds).toHaveLength(0);

    // 2. Seed Redis queues with erased + surviving + expired-tombstone rows
    const expiredHash = ch.hashUserEmailForClickHouse("expired@example.com");
    const now = Date.now();
    fakeRedis.zsets.set(
      "ch:erased_users",
      new Map([
        [erasedHash, now + 60_000],
        [expiredHash, now - 60_000],
      ])
    );

    const impQueueKey = ch.CLICKHOUSE_REDIS_QUEUES.impressions.queue;
    const ctaQueueKey = ch.CLICKHOUSE_REDIS_QUEUES.ctaClicks.queue;
    const geoQueueKey = ch.CLICKHOUSE_REDIS_QUEUES.trafficGeo.queue;

    await ch.streamImpressionsToClickHouse([
      { event_id: "e1", ad_id: "ad-1", user_email: "erased@example.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "e2", ad_id: "ad-1", user_email: "keep@example.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "e3", ad_id: "ad-1", user_email: "expired@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    await ch.streamCtaClicksToClickHouse([
      { event_id: "c1", ad_id: "ad-1", user_email: "erased@example.com", click_type: "website" },
    ]);
    await ch.streamTrafficGeoRollupsToClickHouse([
      { day_date: "2026-12-27", country_code: "NG", city: "Lagos", visits: 10 },
    ]);
    expect(fakeRedis.lists.get(impQueueKey)).toHaveLength(3);
    expect(fakeRedis.lists.get(ctaQueueKey)).toHaveLength(1);
    expect(fakeRedis.lists.get(geoQueueKey)).toHaveLength(1);

    fakeRedis.commandLog.length = 0;
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const flushed = await ch.flushAllClickHouseQueues();
    expect(flushed).toBe(true);

    // Exactly 1 ZRANGEBYSCORE for impressions batch + 1 for ctaClicks batch, 0 for traffic_geo_daily!
    const zrangeCmds = fakeRedis.commandLog.filter((c: { cmd: string }) => c.cmd === "ZRANGEBYSCORE");
    expect(zrangeCmds).toHaveLength(2);

    // Only surviving + expired-tombstone impressions inserted; all-tombstoned CTA batch skipped completely
    expect(inserts).toHaveLength(2);
    expect(inserts[0].table).toBe("ad_impressions_v2");
    expect(inserts[0].values.map((r: any) => r.user_hash)).toEqual([keepHash, expiredHash]);
    expect(inserts[1].table).toBe("traffic_geo_daily");
    expect(fakeRedis.lists.get(ctaQueueKey) || []).toHaveLength(0);

    // 3. L1 queue purge & L1 anti-resurrection when Redis is offline
    redisOnline = false;
    await ch.streamImpressionsToClickHouse([
      { event_id: "l1-1", ad_id: "ad-2", user_email: "l1erased@example.com", cost_per_impression: 1, interaction_type: "view" },
      { event_id: "l1-2", ad_id: "ad-2", user_email: "keep@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    await ch.streamCtaClicksToClickHouse([
      { event_id: "l1-c1", ad_id: "ad-2", user_email: "l1erased@example.com", click_type: "phone" },
    ]);
    // Immediately erases matching rows from L1 queues AND adds L1 tombstone
    const l1ErasedOk = await ch.deleteClickHouseUserData("l1erased@example.com");
    expect(l1ErasedOk).toBe(true);

    // Re-enqueuing an in-flight event into L1 for the erased user is still filtered on flush
    await ch.streamImpressionsToClickHouse([
      { event_id: "l1-late", ad_id: "ad-2", user_email: "l1erased@example.com", cost_per_impression: 1, interaction_type: "view" },
    ]);
    inserts.length = 0;
    await ch.flushAllClickHouseQueues();
    expect(inserts).toHaveLength(1);
    expect(inserts[0].table).toBe("ad_impressions_v2");
    expect(inserts[0].values.map((r: any) => r.user_hash)).toEqual([keepHash]);
    infoSpy.mockRestore();
  });

  it("gracefully skips Redis tombstones when mocked Redis lacks zadd/zrangebyscore/zremrangebyscore, and rejects raw emails", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "step5-salt-1234567890-abcdef");

    const fakeRedis = createStep5FakeRedis({ includeZset: false, saddReturnsNull: true });
    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async () => {}),
        command: vi.fn(async () => {}),
      }),
    }));

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ch = await import("@/lib/clickhouse");
    expect(await ch.deleteClickHouseUserData("safe@example.com")).toBe(true);
    expect(await ch.recordClickHouseUserErasureTombstone("raw@example.com")).toBe(false);
    expect(await ch.recordClickHouseUserErasureTombstone("555-123-4567")).toBe(false);
    expect(await ch.recordClickHouseUserErasureTombstone("deleted_hmac_abcdef")).toBe(false);
    expect(await ch.enqueuePendingClickHouseErasure("raw@example.com")).toBe(false);
    expect(await ch.enqueuePendingClickHouseErasure("deleted_hmac_abcdef")).toBe(false);

    // When Redis SADD returns null (safe proxy outage), enqueuePendingClickHouseErasure logs CRITICAL and returns false
    const validHash = ch.hashUserEmailForClickHouse("safe@example.com");
    expect(await ch.enqueuePendingClickHouseErasure(validHash)).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("clickhouse_gdpr_erasure_enqueue_failed"));
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining("raw@example.com"));
    errSpy.mockRestore();
  });

  it("processPendingClickHouseErasures retries pending hashes, removes on success, keeps on failure, escalates CRITICAL, and avoids ClickHouse when empty", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "step5-salt-1234567890-abcdef");

    const fakeRedis = createStep5FakeRedis();
    let createClientCalls = 0;
    const deletedHashes: string[] = [];
    const failingHashHolder: { hash: string } = { hash: "" };

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => {
        createClientCalls++;
        return {
          command: vi.fn(async (params: any) => {
            const h = params.query_params?.hash;
            if (h === failingHashHolder.hash && params.query.includes(".ad_cta_clicks")) {
              throw Object.assign(new Error("HTTP 500 boom"), { status: 500 });
            }
            if (params.query.includes(".ad_impressions_v2")) {
              deletedHashes.push(h);
            }
          }),
        };
      },
    }));

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ch = await import("@/lib/clickhouse");

    // Empty pending set -> 0 ClickHouse client instantiations / requests
    const emptyRes = await ch.processPendingClickHouseErasures();
    expect(emptyRes).toEqual({ processed: 0, succeeded: 0, failed: 0 });
    expect(createClientCalls).toBe(0);

    const okHash = ch.hashUserEmailForClickHouse("ok@example.com");
    const failHash = ch.hashUserEmailForClickHouse("fail@example.com");
    const unrelatedExpiredHash = ch.hashUserEmailForClickHouse("old-expired@example.com");
    failingHashHolder.hash = failHash;

    // Seed unrelated expired tombstone + okHash (expired before retry) + failHash + invalid raw email entry
    fakeRedis.zsets.set(
      "ch:erased_users",
      new Map([
        [unrelatedExpiredHash, Date.now() - 10_000],
        [okHash, Date.now() - 10_000],
        [failHash, Date.now() + 60_000],
      ])
    );
    fakeRedis.sets.set(
      "ch:gdpr_erasure:pending",
      new Set([okHash, failHash, "bad-raw@example.com"])
    );

    const res1 = await ch.processPendingClickHouseErasures();
    expect(res1).toEqual({ processed: 2, succeeded: 1, failed: 1 });
    expect(deletedHashes).toEqual([okHash, failHash]);
    // Unrelated expired tombstone is pruned by ZREMRANGEBYSCORE
    expect(fakeRedis.zsets.get("ch:erased_users")?.has(unrelatedExpiredHash)).toBe(false);
    // Actively retried pending hashes refresh their Redis tombstone for cross-replica anti-resurrection
    expect((fakeRedis.zsets.get("ch:erased_users")?.get(okHash) || 0) > Date.now() + 6 * 86400 * 1000).toBe(true);
    expect(fakeRedis.zsets.get("ch:erased_users")?.has(failHash)).toBe(true);
    expect(Array.from(fakeRedis.sets.get("ch:gdpr_erasure:pending") || [])).toEqual([failHash]);
    expect(fakeRedis.hashes.get("ch:gdpr_erasure:attempts")?.get(failHash)).toBe("1");
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("clickhouse_gdpr_erasure_invalid_pending_entry_removed"));
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining("bad-raw@example.com"));

    // Repeat failures to verify CRITICAL escalation at attempts >= 5 without dropping entry
    for (let i = 0; i < 4; i++) {
      await ch.processPendingClickHouseErasures();
    }
    expect(fakeRedis.hashes.get("ch:gdpr_erasure:attempts")?.get(failHash)).toBe("5");
    expect(Array.from(fakeRedis.sets.get("ch:gdpr_erasure:pending") || [])).toEqual([failHash]);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("clickhouse_gdpr_erasure_retry_stuck"));

    errSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("processPendingClickHouseErasures prioritizes fresh hashes ahead of 25 stuck hashes, stops mid-sweep on circuit open, and keeps entry if SREM fails", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("PSEUDONYM_SALT", "step5-salt-1234567890-abcdef");

    const fakeRedis = createStep5FakeRedis();
    const deletedHashes: string[] = [];
    let failMode: "none" | "timeout" = "none";
    let failSremFor: string | null = null;
    const origSrem = fakeRedis.srem;
    fakeRedis.srem = vi.fn(async (key: string, ...members: string[]) => {
      if (failSremFor && members.includes(failSremFor)) {
        throw new Error("Redis SREM transient failure");
      }
      return origSrem(key, ...members);
    });

    vi.doMock("@/lib/redis", () => ({
      default: fakeRedis,
      isRedisReady: () => true,
      isRedisDegradedOrCooldown: () => false,
    }));
    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        command: vi.fn(async (params: any) => {
          const h = params.query_params?.hash;
          if (failMode === "timeout" && params.query.includes(".ad_impressions_v2")) {
            throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
          }
          if (params.query.includes(".ad_impressions_v2")) {
            deletedHashes.push(h);
          }
        }),
      }),
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ch = await import("@/lib/clickhouse");

    // 1. 25 stuck hashes with high attempts + 1 fresh hash (inserted last!) -> fresh hash MUST run first
    const pendingSet = new Set<string>();
    const attemptsMap = new Map<string, string>();
    const stuckHashes: string[] = [];
    for (let i = 0; i < 25; i++) {
      const h = ch.hashUserEmailForClickHouse(`stuck-${i}@example.com`);
      stuckHashes.push(h);
      pendingSet.add(h);
      attemptsMap.set(h, "5");
    }
    const freshHash = ch.hashUserEmailForClickHouse("fresh-user@example.com");
    pendingSet.add(freshHash);
    fakeRedis.sets.set("ch:gdpr_erasure:pending", pendingSet);
    fakeRedis.hashes.set("ch:gdpr_erasure:attempts", attemptsMap);

    const sweepRes = await ch.processPendingClickHouseErasures();
    expect(sweepRes.processed).toBe(25);
    expect(deletedHashes[0]).toBe(freshHash);
    expect(fakeRedis.sets.get("ch:gdpr_erasure:pending")?.has(freshHash)).toBe(false);
    // Exactly 1 stuck hash remains deferred to the next sweep
    expect(fakeRedis.sets.get("ch:gdpr_erasure:pending")?.size).toBe(1);

    // 2. SREM failure keeps entry in pending set for safe idempotent retry
    const remainingHash = Array.from(fakeRedis.sets.get("ch:gdpr_erasure:pending") as Set<string>)[0];
    failSremFor = remainingHash;
    deletedHashes.length = 0;
    const sremRes = await ch.processPendingClickHouseErasures();
    expect(sremRes).toEqual({ processed: 1, succeeded: 1, failed: 0 });
    expect(fakeRedis.sets.get("ch:gdpr_erasure:pending")?.has(remainingHash)).toBe(true);
    failSremFor = null;

    // 3. Mid-sweep circuit breaker trip stops immediately after first transient timeout
    const t1 = ch.hashUserEmailForClickHouse("timeout-1@example.com");
    const t2 = ch.hashUserEmailForClickHouse("timeout-2@example.com");
    fakeRedis.sets.set("ch:gdpr_erasure:pending", new Set([t1, t2]));
    failMode = "timeout";
    const timeoutRes = await ch.processPendingClickHouseErasures();
    expect(timeoutRes).toEqual({ processed: 1, succeeded: 0, failed: 1 });
    expect(ch.isClickHouseCircuitOpen()).toBe(true);
    expect(fakeRedis.sets.get("ch:gdpr_erasure:pending")?.size).toBe(2);
    warnSpy.mockRestore();
  });

  it("Web callers (deactivate route & admin delete) enqueue pending erasure + tombstone when deleteClickHouseUserData returns false or throws", async () => {
    vi.stubEnv("PSEUDONYM_SALT", "step5-caller-salt-1234567890");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. Test /api/profile/deactivate when deleteClickHouseUserData returns false AND tombstone call throws
    const recordTombstoneMock = vi.fn(async (): Promise<boolean> => {
      throw new Error("tombstone zadd boom");
    });
    const enqueuePendingMock = vi.fn(async () => true);
    const fakeHash = "u_0123456789abcdef0123456789abcdef";

    vi.doMock("@/lib/clickhouse", () => ({
      deleteClickHouseUserData: vi.fn(async () => false),
      hashUserEmailForClickHouse: vi.fn(() => fakeHash),
      recordClickHouseUserErasureTombstone: recordTombstoneMock,
      enqueuePendingClickHouseErasure: enqueuePendingMock,
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "victim@example.com"),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
        incr: vi.fn(async () => 1),
        sadd: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      isProtectedAdminAccount: vi.fn(async () => false),
      invalidateAdminRbacCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateAllHighlights: vi.fn(async () => {}),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/agent/agentCache", () => ({
      purgeDeletedUserFromAgentCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      deleteAuth0IdentitiesByEmail: vi.fn(async () => true),
    }));
    vi.doMock("@/lib/admin/timeseriesBuffer", () => ({
      recordLiveTimeseriesTick: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({
      extractStoragePaths: vi.fn(() => []),
      purgeStorageMedia: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      evictUserIdCache: vi.fn(async () => {}),
      primeUserIdCache: vi.fn(),
      resolveUserIdByEmail: vi.fn(async () => "u-1"),
      resolveUserIdsByEmails: vi.fn(async () => new Map()),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (name: string) => {
          if (name === "deactivate_user_atomic") {
            return {
              data: {
                success: true,
                notifications_sent: 1,
                ledger_pseudonym: "deleted_00000000000000000000000000000000@pseudonym.paayh.invalid",
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => {
          const chain: Record<string, any> = {
            select: () => chain,
            eq: () => chain,
            or: () => chain,
            limit: () => chain,
            upsert: () => chain,
            insert: () => chain,
            maybeSingle: async () =>
              table === "users"
                ? {
                    data: {
                      id: "u-1",
                      email: "victim@example.com",
                      username: "victim",
                      balance: 0,
                      wallet_pin_hash: null,
                      passphrase: null,
                      profileImage: null,
                    },
                    error: null,
                  }
                : { data: null, error: null },
            then: (resolve: (v: unknown) => void) =>
              Promise.resolve({ data: [], error: null }).then(resolve),
          };
          return chain;
        },
      },
    }));

    const freshJwt = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({ auth_time: Math.floor(Date.now() / 1000) - 30 })
    ).toString("base64url")}.sig`;
    const { POST } = await import("@/app/api/profile/deactivate/route");
    const res = await POST(
      new NextRequest("http://localhost/api/profile/deactivate", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${freshJwt}`,
        },
        body: JSON.stringify({ confirmText: "DEACTIVATE" }),
      })
    );
    expect(res.status).toBe(200);
    expect(recordTombstoneMock).toHaveBeenCalledWith(fakeHash);
    expect(enqueuePendingMock).toHaveBeenCalledWith(fakeHash);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("clickhouse_user_erasure_deferred"));

    // 2. Test adminUserSecurityActions.handleDeleteUser when deleteClickHouseUserData throws with email in error
    vi.resetModules();
    recordTombstoneMock.mockClear();
    enqueuePendingMock.mockClear();
    errSpy.mockClear();
    vi.doMock("@/lib/clickhouse", () => ({
      deleteClickHouseUserData: vi.fn(async () => {
        throw new Error("boom for victim@example.com");
      }),
      hashUserEmailForClickHouse: vi.fn(() => fakeHash),
      recordClickHouseUserErasureTombstone: recordTombstoneMock,
      enqueuePendingClickHouseErasure: enqueuePendingMock,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      isProtectedAdminAccount: vi.fn(async () => false),
      invalidateAdminRbacCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateAllHighlights: vi.fn(async () => {}),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/agent/agentCache", () => ({
      purgeDeletedUserFromAgentCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      deleteAuth0IdentitiesByEmail: vi.fn(async () => true),
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({
      extractStoragePaths: vi.fn(() => []),
      purgeStorageMedia: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (name: string) => {
          if (name === "deactivate_user_atomic") {
            return {
              data: {
                success: true,
                notifications_sent: 1,
                referrer_email: null,
                referee_emails: [],
                mutual_holder_emails: [],
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => {
          const chain: Record<string, any> = {
            select: () => chain,
            delete: () => chain,
            eq: () => chain,
            maybeSingle: async () =>
              table === "users"
                ? {
                    data: {
                      id: "u-1",
                      email: "victim@example.com",
                      username: "victim",
                      profileImage: null,
                      referral_code: null,
                    },
                    error: null,
                  }
                : { data: null, error: null },
            then: (resolve: (v: unknown) => void) =>
              Promise.resolve({ data: [], error: null }).then(resolve),
          };
          return chain;
        },
      },
    }));
    vi.doMock("@/lib/admin/adminUserBanActions", () => ({
      recordAdminAudit: vi.fn(async () => {}),
    }));

    const { handleDeleteUser } = await import("@/lib/admin/adminUserSecurityActions");
    const adminRes = await handleDeleteUser("admin@paayh.com", "u-1");
    expect(adminRes.status).toBe(200);
    expect(recordTombstoneMock).toHaveBeenCalledWith(fakeHash);
    expect(enqueuePendingMock).toHaveBeenCalledWith(fakeHash);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("clickhouse_user_erasure_exception"));
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining("victim@example.com"));

    // 3. Test forfeitDormantAccountsTask fallback calls deleteClickHouseUserData and enqueues on false
    vi.resetModules();
    recordTombstoneMock.mockReset().mockResolvedValue(true);
    enqueuePendingMock.mockReset().mockResolvedValue(true);
    errSpy.mockClear();
    const deleteChMock = vi.fn(async () => false);
    vi.doMock("@/lib/clickhouse", () => ({
      deleteClickHouseUserData: deleteChMock,
      hashUserEmailForClickHouse: vi.fn(() => fakeHash),
      recordClickHouseUserErasureTombstone: recordTombstoneMock,
      enqueuePendingClickHouseErasure: enqueuePendingMock,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (name: string) => {
          if (name === "forfeit_dormant_user_balances_60_days") {
            return { data: null, error: { message: "force fallback" } };
          }
          return { data: { success: true }, error: null };
        }),
        from: (table: string) => {
          const chain: Record<string, any> = {
            select: () => chain,
            lt: () => chain,
            neq: () => chain,
            or: () => chain,
            limit: () => chain,
            update: () => chain,
            insert: () => chain,
            upsert: () => chain,
            eq: () => chain,
            then: (resolve: (v: unknown) => void) =>
              Promise.resolve({
                data:
                  table === "users"
                    ? [{ id: "dormant-1", email: "dormant@example.com", username: "dormant", balance: 0 }]
                    : [],
                error: null,
              }).then(resolve),
          };
          return chain;
        },
      },
    }));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { forfeitDormantAccountsTask } = await import("@/lib/cron/databaseCleanupTasks");
    await forfeitDormantAccountsTask({
      cronBatchId: "batch-step5",
      archiveRows: vi.fn(async () => {}),
    });
    expect(deleteChMock).toHaveBeenCalledWith("dormant@example.com");
    expect(recordTombstoneMock).toHaveBeenCalledWith(fakeHash);
    expect(enqueuePendingMock).toHaveBeenCalledWith(fakeHash);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("clickhouse_user_erasure_deferred"));
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("app/api/cron/database-cleanup invokes processPendingClickHouseErasures when circuit is closed and skips when open", async () => {
    vi.stubEnv("CRON_SECRET", "step5-cron-secret");
    const runCronWithCircuit = async (circuitOpen: boolean) => {
      vi.resetModules();
      const processErasuresMock = vi.fn(async () => ({ processed: 0, succeeded: 0, failed: 0 }));
      vi.doMock("@/lib/clickhouse", () => ({
        processPendingClickHouseErasures: processErasuresMock,
        isClickHouseCircuitOpen: () => circuitOpen,
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          set: vi.fn(async () => "OK"),
          eval: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: null, error: null })),
          from: () => {
            const chain: Record<string, any> = {
              select: () => chain,
              eq: () => chain,
              lt: () => Promise.resolve({ count: 0, error: null }),
            };
            return chain;
          },
        },
      }));
      vi.doMock("@/lib/services/recoveryService", () => ({
        archiveRowsToRecoveryTrash: vi.fn(async () => {}),
        purgeExpiredRecoveryTrash: vi.fn(async () => ({ purgedCount: 0, partitionsDropped: 0, hasMore: false })),
      }));
      vi.doMock("@/lib/cron/databaseCleanupTasks", () => ({
        advanceHighlightBroadeningStagesTask: vi.fn(async () => {}),
        archiveExpiredPlatformAdsTask: vi.fn(async () => {}),
        classifyAndPurgeExpiredCompletedAdsTask: vi.fn(async () => {}),
        deleteTableRowsInBoundedBatches: vi.fn(async () => 0),
        flushRealtimeBuffersAndShards: vi.fn(async () => {}),
        forfeitDormantAccountsTask: vi.fn(async () => {}),
        inspectAutoPartitionThresholdTask: vi.fn(async () => {}),
        logDbGrowthSnapshotTask: vi.fn(async () => {}),
        pruneEphemeralOperationalTablesTask: vi.fn(async () => {}),
        pruneExpiredReplayGuardKeysTask: vi.fn(async () => {}),
        pruneExpiredSessionDataTask: vi.fn(async () => {}),
        pruneOldTrafficFallbackShardsTask: vi.fn(async () => {}),
        pruneTransferIdempotencyKeysTask: vi.fn(async () => {}),
        purgeExpiredApprovedCampaignsTask: vi.fn(async () => {}),
        purgeExpiredHighlightsTask: vi.fn(async () => {}),
        purgeExpiredNotificationsAndReadsTask: vi.fn(async () => {}),
        purgeResolvedHelpTicketsTask: vi.fn(async () => {}),
        resetInactiveMonetizedUsersTask: vi.fn(async () => {}),
        runRolloverSweepTask: vi.fn(async () => {}),
      }));
      const { POST } = await import("@/app/api/cron/database-cleanup/route");
      const res = await POST(
        new NextRequest("http://localhost/api/cron/database-cleanup", {
          method: "POST",
          headers: { authorization: "Bearer step5-cron-secret" },
        })
      );
      return { res, processErasuresMock };
    };

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const closed = await runCronWithCircuit(false);
    expect(closed.res.status).toBe(200);
    expect(closed.processErasuresMock).toHaveBeenCalledTimes(1);

    const open = await runCronWithCircuit(true);
    expect(open.res.status).toBe(200);
    expect(open.processErasuresMock).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it("Edge user-action/deactivation.ts HMAC u_<32hex> matches Web hashUserEmailForClickHouse verbatim and enqueues ZADD + SADD without raw email", async () => {
    const salt = "shared-step5-hmac-salt-value-987654";
    vi.stubEnv("PSEUDONYM_SALT", salt);
    vi.doUnmock("@/lib/clickhouse");
    vi.doMock("@/lib/redis", () => ({
      default: createStep5FakeRedis(),
      isRedisReady: () => false,
    }));
    const ch = await import("@/lib/clickhouse");
    const edge = loadEdgeDeactivationWithMocks({ PSEUDONYM_SALT: salt });

    for (const email of ["Alice@Example.com", "  mixed.CASE+tag@domain.ng  ", "user@paayh.com"]) {
      const webHash = ch.hashUserEmailForClickHouse(email);
      const edgeHash = await edge.hashUserEmailForClickHouseEdge(email);
      expect(edgeHash).toBe(webHash);
      expect(edgeHash).toMatch(/^u_[0-9a-f]{32}$/);
    }

    // Normal deactivation path enqueues ZADD ch:erased_users + SADD ch:gdpr_erasure:pending
    const targetEmail = "edgeuser@example.com";
    const expectedHash = ch.hashUserEmailForClickHouse(targetEmail);
    const sbNormal = createFakeSupabaseForEdge({
      id: "edge-u-1",
      email: targetEmail,
      username: "edgeuser",
      balance: 0,
      wallet_pin_hash: null,
      passphrase: null,
      profileImage: null,
      referral_code: null,
    });
    const freshEdgeJwt = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({ auth_time: Math.floor(Date.now() / 1000) - 30 })
    ).toString("base64url")}.sig`;
    const resNormal = await edge.handleDeactivateAccount(
      sbNormal,
      targetEmail,
      { confirmText: "DEACTIVATE" },
      new Request("https://edge.test/user-action", {
        headers: { authorization: `Bearer ${freshEdgeJwt}` },
      })
    );
    expect(resNormal.status).toBe(200);
    const chPipe = edge.pipelineCalls.find((cmds) =>
      cmds.some((c) => c[0] === "ZADD" && c[1] === "ch:erased_users")
    );
    expect(chPipe).toBeDefined();
    expect(chPipe![0][0]).toBe("ZADD");
    expect(chPipe![0][1]).toBe("ch:erased_users");
    expect(Number(chPipe![0][2])).toBeGreaterThan(Date.now() + 6 * 86400 * 1000);
    expect(chPipe![0][3]).toBe(expectedHash);
    expect(chPipe![1]).toEqual(["SADD", "ch:gdpr_erasure:pending", expectedHash]);
    expect(JSON.stringify(chPipe)).not.toContain(targetEmail);
    expect(JSON.stringify(chPipe)).not.toContain(salt);

    // Already-deleted early-return path also enqueues tombstone + pending erasure, and never fails when Upstash is null
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    edge.pipelineCalls.length = 0;
    edge.setPipelineResult(null);
    const sbMissing = createFakeSupabaseForEdge(null);
    const resMissing = await edge.handleDeactivateAccount(sbMissing, targetEmail, {
      confirmText: "DEACTIVATE",
    });
    expect(resMissing.status).toBe(200);
    const missingChPipe = edge.pipelineCalls.find((cmds) =>
      cmds.some((c) => c[0] === "ZADD" && c[1] === "ch:erased_users")
    );
    expect(missingChPipe).toBeDefined();
    expect(missingChPipe![1]).toEqual(["SADD", "ch:gdpr_erasure:pending", expectedHash]);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("edge_clickhouse_erasure_enqueue_failed"));
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining(targetEmail));

    // Truncated Upstash pipeline response (missing SADD entry) must log CRITICAL
    errSpy.mockClear();
    edge.pipelineCalls.length = 0;
    edge.setPipelineResult([{ result: 1 }]);
    const resTruncated = await edge.handleDeactivateAccount(sbMissing, targetEmail, {
      confirmText: "DEACTIVATE",
    });
    expect(resTruncated.status).toBe(200);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("edge_clickhouse_erasure_enqueue_failed"));
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining(targetEmail));

    // Missing salt skips enqueue cleanly without failing deactivation or logging email
    errSpy.mockClear();
    const edgeNoSalt = loadEdgeDeactivationWithMocks({});
    expect(await edgeNoSalt.hashUserEmailForClickHouseEdge(targetEmail)).toBeNull();
    const resNoSalt = await edgeNoSalt.handleDeactivateAccount(sbMissing, targetEmail, {
      confirmText: "DEACTIVATE",
    });
    expect(resNoSalt.status).toBe(200);
    expect(
      edgeNoSalt.pipelineCalls.some((cmds) =>
        cmds.some((c) => c[1] === "ch:erased_users" || c[1] === "ch:gdpr_erasure:pending")
      )
    ).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("edge_clickhouse_erasure_missing_salt"));
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining(targetEmail));
    errSpy.mockRestore();
  });

  it("lifecycle.ts gates clickhouseWarmupTimer and clickhouseHeartbeatTimer behind CLICKHOUSE_KEEP_ALIVE=true and runs 15m erasure sweep", async () => {
    const setupLifecycle = async (keepAliveValue: string | undefined) => {
      vi.resetModules();
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-27T06:00:00.000Z"));
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("ENABLE_BULLMQ_WORKERS", "true");
      vi.stubEnv("WORKER_ROLE", "core");
      if (keepAliveValue === undefined) {
        delete process.env.CLICKHOUSE_KEEP_ALIVE;
      } else {
        vi.stubEnv("CLICKHOUSE_KEEP_ALIVE", keepAliveValue);
      }

      const pingMock = vi.fn(async () => ({ success: true }));
      const queryMock = vi.fn(async () => ({ json: async () => [] }));
      const processErasuresMock = vi.fn(async () => ({ processed: 0, succeeded: 0, failed: 0 }));
      const fakeRedis = createStep5FakeRedis();

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        getClickHouseClient: () => ({ ping: pingMock, query: queryMock }),
        flushAllClickHouseQueues: vi.fn(async () => true),
        wasLastClickHouseFlushActive: () => false,
        isClickHouseCircuitOpen: () => false,
        processPendingClickHouseErasures: processErasuresMock,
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
      return { lifecycle, pingMock, queryMock, processErasuresMock };
    };

    // Unset -> NO warmup or heartbeat pings
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const offUnset = await setupLifecycle(undefined);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(offUnset.pingMock).not.toHaveBeenCalled();
    expect(offUnset.queryMock).not.toHaveBeenCalled();
    expect(offUnset.processErasuresMock).toHaveBeenCalledTimes(1);
    await offUnset.lifecycle.shutdownWorkers();

    // "false" -> NO warmup or heartbeat pings
    const offFalse = await setupLifecycle("false");
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(offFalse.pingMock).not.toHaveBeenCalled();
    expect(offFalse.queryMock).not.toHaveBeenCalled();
    await offFalse.lifecycle.shutdownWorkers();

    // "true" -> warmup at 10s + heartbeat at 5m and 10m
    const onTrue = await setupLifecycle("true");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onTrue.pingMock).toHaveBeenCalledTimes(1);
    expect(onTrue.queryMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(onTrue.pingMock).toHaveBeenCalledTimes(2);
    await onTrue.lifecycle.shutdownWorkers();
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(onTrue.pingMock).toHaveBeenCalledTimes(2);
    expect(onTrue.processErasuresMock).toHaveBeenCalledTimes(0);
    logSpy.mockRestore();
  });
});
