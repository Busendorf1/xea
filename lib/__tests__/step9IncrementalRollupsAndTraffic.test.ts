import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIGRATION_PATH = "supabase/migrations/20261226220000_incremental_admin_rollups_c5c6.sql";

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function stripSqlComments(rawSql: string): string {
  return rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractFunctionBlock(sql: string, fnName: string): string {
  const re = new RegExp(
    `CREATE OR REPLACE FUNCTION public\\.${fnName}\\([\\s\\S]*?\\$\\$;`,
    "i"
  );
  const match = sql.match(re);
  if (!match) {
    throw new Error(`Function public.${fnName} not found in migration`);
  }
  return match[0];
}

describe("Step 9: C-5, C-6, H2.10, H2.12 — Incremental Admin Rollups, Shared Market Lock & Traffic Reconciliation", () => {
  const originalCronSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.CRON_SECRET = "step9-test-cron-secret";
  });

  afterEach(() => {
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("1. SQL Migration 20261226220000_incremental_admin_rollups_c5c6.sql", () => {
    it("is idempotent, forward-only, has zero active ILIKE, zero BEGIN wrapping CONCURRENTLY, and locks all RPCs to service_role", () => {
      const rawSql = readRepoFile(MIGRATION_PATH);
      const codeSql = stripSqlComments(rawSql);

      expect(codeSql).not.toMatch(/\bILIKE\b/i);
      expect(codeSql).not.toMatch(/\bCONCURRENTLY\b/i);

      // 5 campaign aggregate columns on platform_stats_rollup
      expect(codeSql).toContain("total_views BIGINT NOT NULL DEFAULT 0");
      expect(codeSql).toContain("total_cta_clicks BIGINT NOT NULL DEFAULT 0");
      expect(codeSql).toContain("total_poll_votes BIGINT NOT NULL DEFAULT 0");
      expect(codeSql).toContain("total_fraud_intercepted BIGINT NOT NULL DEFAULT 0");
      expect(codeSql).toContain("total_ad_spend NUMERIC(20, 2) NOT NULL DEFAULT 0.00");

      // Cursor columns on incremental rollups
      expect(codeSql).toMatch(/ALTER TABLE IF EXISTS public\.admin_master_statement_rollup[\s\S]*?cursor_created_at TIMESTAMPTZ[\s\S]*?cursor_id UUID/);
      expect(codeSql).toMatch(/ALTER TABLE IF EXISTS public\.admin_platform_fee_rollup[\s\S]*?cursor_created_at TIMESTAMPTZ[\s\S]*?cursor_id UUID/);

      const expectedFns = [
        "get_admin_campaign_aggregates",
        "refresh_platform_stats_rollup",
        "get_admin_overview_stats",
        "refresh_admin_master_statement_rollup",
        "refresh_admin_platform_fee_rollup",
        "get_admin_timeseries_bucketed_atomic",
        "get_traffic_geo_aggregated_atomic",
        "refresh_admin_market_rollups",
      ];

      const fnCount = (codeSql.match(/CREATE OR REPLACE FUNCTION public\./g) || []).length;
      expect(fnCount).toBe(expectedFns.length);

      for (const fn of expectedFns) {
        const block = extractFunctionBlock(codeSql, fn);
        expect(block).toContain("SECURITY DEFINER");
        expect(block).toContain("SET search_path = pg_catalog, public, pg_temp");
        expect(block).toMatch(/SET statement_timeout = '\d+s'/);
        expect(block).toContain("SET lock_timeout = '3s'");
        expect(codeSql).toMatch(
          new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([^)]*\\) FROM PUBLIC, anon, authenticated;`)
        );
        expect(codeSql).toMatch(
          new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([^)]*\\) TO service_role;`)
        );
      }

      // Comment preserving forfeited_balance_resolution accounting policy in base migration
      expect(rawSql).toContain("forfeited_balance_resolution");
      expect(codeSql).toContain("NOTIFY pgrst, 'reload schema';");

      // Forward-only patch excludes forfeited_balance_resolution from total_inflows
      const patchSql = stripSqlComments(
        readRepoFile("supabase/migrations/20261227010000_exclude_forfeited_resolution_from_inflows.sql")
      );
      const patchFn = extractFunctionBlock(patchSql, "refresh_admin_master_statement_rollup");
      expect(patchFn).toContain("'forfeited_balance_resolution'");
      expect(patchFn).toContain("SET search_path = pg_catalog, public, pg_temp");
      expect(patchSql).toContain(
        "REVOKE ALL ON FUNCTION public.refresh_admin_master_statement_rollup() FROM PUBLIC, anon, authenticated;"
      );
      expect(patchSql).toContain(
        "GRANT EXECUTE ON FUNCTION public.refresh_admin_master_statement_rollup() TO service_role;"
      );
    });

    it("deduplicates completed_ads and conditionally handles clicks_share without per-row to_jsonb", () => {
      const codeSql = stripSqlComments(readRepoFile(MIGRATION_PATH));
      const aggFn = extractFunctionBlock(codeSql, "get_admin_campaign_aggregates");
      expect(aggFn).toContain("information_schema.columns");
      expect(aggFn).toContain("'clicks_share'");
      expect(aggFn).toContain("NOT EXISTS (SELECT 1 FROM public.addsactive a WHERE a.id = c.id)");
      expect(aggFn).not.toMatch(/\bto_jsonb\b/i);

      const marketFn = extractFunctionBlock(codeSql, "refresh_admin_market_rollups");
      expect(marketFn).toContain("SET statement_timeout = '45s'");
      expect(marketFn).toContain("information_schema.columns");
      expect(marketFn).toContain("'clicks_share'");
      expect(marketFn).toContain("NOT EXISTS (SELECT 1 FROM active_norm a WHERE a.id = c.id)");
    });

    it("persists and reads all 5 campaign aggregate fields in O(1) platform_stats_rollup RPCs", () => {
      const codeSql = stripSqlComments(readRepoFile(MIGRATION_PATH));
      const refreshFn = extractFunctionBlock(codeSql, "refresh_platform_stats_rollup");
      expect(refreshFn).toContain("public.get_admin_campaign_aggregates()");
      expect(refreshFn).toContain("total_views = EXCLUDED.total_views");
      expect(refreshFn).toContain("total_cta_clicks = EXCLUDED.total_cta_clicks");
      expect(refreshFn).toContain("total_poll_votes = EXCLUDED.total_poll_votes");
      expect(refreshFn).toContain("total_fraud_intercepted = EXCLUDED.total_fraud_intercepted");
      expect(refreshFn).toContain("total_ad_spend = EXCLUDED.total_ad_spend");

      const overviewFn = extractFunctionBlock(codeSql, "get_admin_overview_stats");
      expect(overviewFn).toContain("'totalViews', COALESCE(v_rollup.total_views, 0)");
      expect(overviewFn).toContain("'totalCtaClicks', COALESCE(v_rollup.total_cta_clicks, 0)");
      expect(overviewFn).toContain("'totalPollVotes', COALESCE(v_rollup.total_poll_votes, 0)");
      expect(overviewFn).toContain("'totalFraudIntercepted', COALESCE(v_rollup.total_fraud_intercepted, 0)");
      expect(overviewFn).toContain("'totalAdSpend', ROUND(COALESCE(v_rollup.total_ad_spend, 0)::NUMERIC, 2)");
    });

    it("converts master statement and platform fee rollups into locked incremental checkpointed batches", () => {
      const codeSql = stripSqlComments(readRepoFile(MIGRATION_PATH));

      const masterFn = extractFunctionBlock(codeSql, "refresh_admin_master_statement_rollup");
      expect(masterFn).toContain("FOR UPDATE");
      expect(masterFn).toContain("(p.created_at, p.id) > (v_cursor_ts, v_cursor_id)");
      expect(masterFn).toContain("ORDER BY p.created_at ASC, p.id ASC");
      expect(masterFn).toContain("p.created_at < v_cutoff_ts");
      expect(masterFn).toContain("cursor_created_at = v_next_cursor_ts");
      expect(masterFn).toContain("cursor_id = v_next_cursor_id");
      expect(masterFn).toContain("'hasMore', v_has_more");

      const feeFn = extractFunctionBlock(codeSql, "refresh_admin_platform_fee_rollup");
      expect(feeFn).toContain("FOR UPDATE");
      expect(feeFn).toContain("(f.created_at, f.id) > (v_cursor_ts, v_cursor_id)");
      expect(feeFn).toContain("ORDER BY f.created_at ASC, f.id ASC");
      expect(feeFn).toContain("f.created_at < v_cutoff_ts");
      expect(feeFn).toContain("IF NOT v_has_more THEN");
      expect(feeFn).toContain("WHERE f.created_at >= NOW() - INTERVAL '30 days'");
      expect(feeFn).toContain("'hasMore', v_has_more");
    });

    it("fixes UTC-safe timeseries bucketing/formatting and adds 400-day guard on geo aggregation", () => {
      const codeSql = stripSqlComments(readRepoFile(MIGRATION_PATH));

      const tsFn = extractFunctionBlock(codeSql, "get_admin_timeseries_bucketed_atomic");
      expect(tsFn).toContain("SET statement_timeout = '15s'");
      expect(tsFn).toContain("date_trunc(v_trunc, created_at AT TIME ZONE 'UTC')");
      expect(tsFn).toContain("to_char(bucket_ts, 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')");
      expect(tsFn).not.toContain("to_char(bucket_ts AT TIME ZONE 'UTC'");

      const geoFn = extractFunctionBlock(codeSql, "get_traffic_geo_aggregated_atomic");
      expect(geoFn).toContain("(p_end_date - p_start_date) > 400");
      expect(geoFn).toContain("ERRCODE = '22023'");
      expect(geoFn).toContain("p_end_date < p_start_date");
    });
  });

  describe("2. H2.12 — Atomic Lua lock release & shared market rollup cache invalidation", () => {
    it("triggerLockedMarketRollupsRefresh uses Lua compare-and-delete and invalidates BOTH summary and full caches", async () => {
      const delCalls: string[] = [];
      const evalCalls: unknown[][] = [];
      const rpcSpy = vi.fn(async () => ({ data: { refreshed_at: new Date().toISOString() }, error: null }));

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
        supabaseReadOnly: { rpc: rpcSpy, from: vi.fn() },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => "OK"),
          get: vi.fn(async () => null),
          del: vi.fn(async (k: string) => {
            delCalls.push(k);
            return 1;
          }),
          eval: vi.fn(async (...args: unknown[]) => {
            evalCalls.push(args);
            return 1;
          }),
        },
        isRedisReady: () => true,
      }));

      const { triggerLockedMarketRollupsRefresh } = await import(
        "@/app/api/admin/market-intelligence/rollups"
      );
      const result = await triggerLockedMarketRollupsRefresh();
      expect(result).toEqual({ refreshed: true });
      expect(rpcSpy).toHaveBeenCalledWith("refresh_admin_market_rollups");
      expect(delCalls).toContain("admin:market-intelligence:summary:v3");
      expect(delCalls).toContain("admin:market-intelligence:v1");
      expect(evalCalls).toHaveLength(1);
      expect(String(evalCalls[0][0])).toContain('redis.call("GET", KEYS[1]) == ARGV[1]');
      expect(evalCalls[0][1]).toBe(1);
      expect(evalCalls[0][2]).toBe("lock:admin:market_rollups:refresh:v1");
      expect(String(evalCalls[0][3])).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );
    });

    it("triggerLockedMarketRollupsRefresh keeps lock alive with 45s TTL on client-side timeout instead of unlocking early", async () => {
      vi.useFakeTimers();
      const expireCalls: unknown[][] = [];
      const evalCalls: unknown[][] = [];
      const rpcSpy = vi.fn(() => new Promise(() => {})); // hangs past 15s client timeout

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
        supabaseReadOnly: { rpc: rpcSpy, from: vi.fn() },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => "OK"),
          get: vi.fn(async () => null),
          del: vi.fn(async () => 1),
          eval: vi.fn(async (...args: unknown[]) => {
            evalCalls.push(args);
            return 1;
          }),
          expire: vi.fn(async (...args: unknown[]) => {
            expireCalls.push(args);
            return 1;
          }),
        },
        isRedisReady: () => true,
      }));

      const { triggerLockedMarketRollupsRefresh } = await import(
        "@/app/api/admin/market-intelligence/rollups"
      );
      const pending = triggerLockedMarketRollupsRefresh();
      await vi.advanceTimersByTimeAsync(15_050);
      const result = await pending;
      expect(result).toEqual({ refreshed: false, reason: "rollup_refresh_timeout" });
      expect(evalCalls).toHaveLength(0);
      expect(expireCalls).toEqual([["lock:admin:market_rollups:refresh:v1", 45]]);
    });

    it("cron reconcile-ledger routes refresh through shared lock and skips cleanly when locked", async () => {
      const setCalls: Array<[string, ...unknown[]]> = [];
      const rpcSpy = vi.fn(async (name: string) => {
        if (name === "get_admin_reconciliation_metrics") {
          return {
            data: {
              total_sent_naira: 100,
              total_received_naira: 100,
              variance_naira: 0,
              settlement_lag_seconds: 120,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async (key: string, ...rest: unknown[]) => {
            setCalls.push([key, ...rest]);
            if (key === "lock:admin:market_rollups:refresh:v1") {
              return null; // shared lock held by admin POST trigger
            }
            return "OK";
          }),
          get: vi.fn(async () => null),
          del: vi.fn(async () => 1),
          eval: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcSpy,
          from: () => ({
            insert: () => ({
              select: () => ({
                single: async () => ({ data: { id: "log-1" }, error: null }),
              }),
            }),
          }),
        },
      }));

      const { GET } = await import("@/app/api/cron/reconcile-ledger/route");
      const res = await GET(
        new NextRequest("http://localhost/api/cron/reconcile-ledger", {
          headers: { authorization: "Bearer step9-test-cron-secret" },
        })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.rollup_refresh_status).toBe("skipped");
      expect(setCalls.some((c) => c[0] === "lock:admin:market_rollups:refresh:v1")).toBe(true);
      expect(rpcSpy).not.toHaveBeenCalledWith("refresh_admin_market_rollups");
    });
  });

  describe("3. H2.10 — Traffic rollup live today reconciliation, exact 90D window & degraded cache guard", () => {
    it("queries SQL RPC up to yesterdayUtc when today has live Redis geo data and overlays Math.max(DB_today, Redis_today)", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
      const today = "2026-12-26";
      const yesterday = "2026-12-25";

      const rpcCalls: Array<{ name: string; args: Record<string, any> }> = [];
      const dailyLteCalls: Array<{ col: string; val: string }> = [];

      const fakeRedis: any = {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        hgetall: vi.fn(async (k: string) => {
          if (k === `traffic:daily:${today}`) return { pv: "120", web: "100", ios: "20", android: "0" };
          return {};
        }),
        pfcount: vi.fn(async () => 45),
        hscan: vi.fn(async (k: string) => {
          if (k === `traffic:geo:country:${today}`) return ["0", ["NG", "75", "US", "20"]];
          if (k === `traffic:geo:city:${today}`) return ["0", ["NG|Lagos", "55"]];
          return ["0", []];
        }),
      };

      const dbMock = {
        rpc: vi.fn(async (name: string, args: Record<string, any>) => {
          rpcCalls.push({ name, args });
          if (name === "get_traffic_geo_aggregated_atomic") {
            return {
              data: {
                countries: [
                  { country_code: "NG", visits: 100 },
                  { country_code: "US", visits: 50 },
                ],
                cities: [{ country_code: "NG", city: "Lagos", visits: 80 }],
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => {
          const filters: Record<string, any> = {};
          const q: any = {
            select: () => q,
            gte: (c: string, v: string) => {
              filters[`gte_${c}`] = v;
              return q;
            },
            lte: (c: string, v: string) => {
              if (table === "traffic_daily_totals") dailyLteCalls.push({ col: c, val: v });
              filters[`lte_${c}`] = v;
              return q;
            },
            lt: (c: string, v: string) => {
              filters[`lt_${c}`] = v;
              return q;
            },
            eq: (c: string, v: string) => {
              filters[`eq_${c}`] = v;
              return q;
            },
            neq: (c: string, v: string) => {
              filters[`neq_${c}`] = v;
              return q;
            },
            order: () => q,
            limit: async () => {
              if (table === "traffic_daily_totals") {
                return {
                  data: [
                    { day_date: yesterday, page_views: 90, unique_visitors_est: 30, web_views: 90, ios_views: 0, android_views: 0 },
                    { day_date: today, page_views: 50, unique_visitors_est: 20, web_views: 50, ios_views: 0, android_views: 0 },
                  ],
                  error: null,
                };
              }
              if (table === "traffic_geo_daily" && filters.eq_day_date === today) {
                if (filters.eq_city === "") {
                  return {
                    data: [
                      { day_date: today, country_code: "NG", city: "", visits: 40 },
                      { day_date: today, country_code: "US", city: "", visits: 35 },
                    ],
                    error: null,
                  };
                }
                if (filters.neq_city === "") {
                  return {
                    data: [{ day_date: today, country_code: "NG", city: "Lagos", visits: 30 }],
                    error: null,
                  };
                }
              }
              return { data: [], error: null };
            },
          };
          return q;
        },
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: dbMock,
        supabaseReadOnly: dbMock,
      }));

      const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
      const res = await getAdminTrafficAnalytics(30, { fresh: true });

      expect(res.degraded).toBeUndefined();
      expect(dailyLteCalls).toEqual([{ col: "day_date", val: today }]);
      expect(rpcCalls).toHaveLength(1);
      expect(rpcCalls[0].args.p_end_date).toBe(yesterday);

      // NG: 100 (prior days SQL) + max(40 DB today, 75 Redis today) = 175
      expect(res.countries.find((c) => c.countryCode === "NG")?.visits).toBe(175);
      // US: 50 (prior days SQL) + max(35 DB today, 20 Redis today) = 85
      expect(res.countries.find((c) => c.countryCode === "US")?.visits).toBe(85);
      // Lagos: 80 (prior days SQL) + max(30 DB today, 55 Redis today) = 135
      expect(res.cities.find((c) => c.city === "Lagos")?.visits).toBe(135);
      expect(fakeRedis.set).toHaveBeenCalledTimes(1);
    });

    it("uses exact full calendar months for 90D monthly queries and separates country vs city queries", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
      // 90D ending 2026-12-26 starts 2026-09-28 (mid-month -> partial Sep 28..30, full Oct+Nov, current Dec 1..26)

      const monthlyQueries: Array<{ gte?: string; lt?: string; eqCity?: string; neqCity?: string }> = [];
      const rpcRanges: Array<{ start: string; end: string }> = [];

      const dbMock = {
        rpc: vi.fn(async (name: string, args: Record<string, any>) => {
          if (name === "get_traffic_geo_aggregated_atomic") {
            rpcRanges.push({ start: args.p_start_date, end: args.p_end_date });
            if (args.p_start_date === "2026-09-28") {
              return {
                data: {
                  countries: [{ country_code: "GB", visits: 7 }],
                  cities: [],
                },
                error: null,
              };
            }
            return {
              data: {
                countries: [{ country_code: "GB", visits: 10 }],
                cities: [],
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => {
          const meta: { gte?: string; lt?: string; eqCity?: string; neqCity?: string } = {};
          const q: any = {
            select: () => q,
            gte: (_c: string, v: string) => {
              meta.gte = v;
              return q;
            },
            lte: () => q,
            lt: (_c: string, v: string) => {
              meta.lt = v;
              return q;
            },
            eq: (c: string, v: string) => {
              if (c === "city") meta.eqCity = v;
              return q;
            },
            neq: (c: string, v: string) => {
              if (c === "city") meta.neqCity = v;
              return q;
            },
            order: () => q,
            limit: async () => {
              if (table === "traffic_geo_monthly") {
                monthlyQueries.push({ ...meta });
                if (meta.eqCity === "") {
                  return {
                    data: [{ month_start: "2026-10-01", country_code: "GB", city: "", visits: 30 }],
                    error: null,
                  };
                }
                if (meta.neqCity === "") {
                  return {
                    data: [{ month_start: "2026-10-01", country_code: "NG", city: "Lagos", visits: 9999 }],
                    error: null,
                  };
                }
              }
              return { data: [], error: null };
            },
          };
          return q;
        },
      };

      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: dbMock,
        supabaseReadOnly: dbMock,
      }));

      const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
      const res = await getAdminTrafficAnalytics(90, { fresh: true });

      expect(res.degraded).toBeUndefined();
      // Monthly query MUST start on 2026-10-01 (first FULL month), NOT 2026-09-01
      expect(monthlyQueries).toHaveLength(2);
      for (const mq of monthlyQueries) {
        expect(mq.gte).toBe("2026-10-01");
        expect(mq.lt).toBe("2026-12-01");
      }
      expect(monthlyQueries.some((mq) => mq.eqCity === "")).toBe(true);
      expect(monthlyQueries.some((mq) => mq.neqCity === "")).toBe(true);

      // Leading partial days (Sep 28..30) and current month (Dec 1..26) both queried via daily RPC
      expect(rpcRanges).toContainEqual({ start: "2026-09-28", end: "2026-09-30" });
      expect(rpcRanges).toContainEqual({ start: "2026-12-01", end: "2026-12-26" });

      // GB: 7 (partial Sep) + 30 (full Oct+Nov) + 10 (Dec) = 47
      expect(res.countries.find((c) => c.countryCode === "GB")?.visits).toBe(47);
      expect(res.cities.find((c) => c.city === "Lagos")?.visits).toBe(9999);
    });

    it("ignores errored pipe.exec() tuples and refuses to cache degraded responses in Redis", async () => {
      const redisSetSpy = vi.fn(async () => "OK");
      const todayIso = new Date().toISOString().slice(0, 10);
      const fakeRedis: any = {
        get: vi.fn(async () => null),
        set: redisSetSpy,
        pipeline: () => {
          const ops: string[] = [];
          return {
            hgetall: function (k: string) {
              ops.push(k);
              return this;
            },
            pfcount: function (k: string) {
              ops.push(k);
              return this;
            },
            exec: async () => {
              const isToday = ops.some((k) => k.endsWith(todayIso));
              if (!isToday) {
                return ops.map((k) => [null, k.includes(":uv:") ? 0 : {}]);
              }
              return [
                [new Error("WRONGTYPE"), null],
                [null, "12"],
                [new Error("ERR timeout"), null],
                [null, { "NG|Lagos": "8" }],
              ];
            },
          };
        },
      };

      const dbMock = {
        rpc: vi.fn(async () => ({ data: null, error: { code: "57014", message: "timeout" } })),
        from: () => {
          const q: any = {
            select: () => q,
            gte: () => q,
            lte: () => q,
            lt: () => q,
            eq: () => q,
            neq: () => q,
            order: () => q,
            limit: async () => ({ data: [], error: null }),
          };
          return q;
        },
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: dbMock,
        supabaseReadOnly: dbMock,
      }));

      const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
      const res = await getAdminTrafficAnalytics(30, { fresh: true });

      expect(res.degraded).toBe(true);
      expect(res.totals.uniqueVisitorsEst).toBe(12);
      expect(res.cities.find((c) => c.city === "Lagos")?.visits).toBe(8);
      // Errored country tuple must not crash or inject garbage
      expect(res.countries).toEqual([]);
      // MUST NOT cache degraded response
      expect(redisSetSpy).not.toHaveBeenCalled();
    });

    it("marks degraded on Redis pipeline error even when DB RPC succeeds, rejects NaN/Infinity, and trims Redis city names", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-26T12:00:00Z"));
      const today = "2026-12-26";
      const redisSetSpy = vi.fn(async () => "OK");
      const fakeRedis: any = {
        get: vi.fn(async () => null),
        set: redisSetSpy,
        pipeline: () => {
          const ops: string[] = [];
          return {
            hgetall: function (k: string) {
              ops.push(k);
              return this;
            },
            pfcount: function (k: string) {
              ops.push(k);
              return this;
            },
            exec: async () => {
              const isToday = ops.some((k) => k.endsWith(today));
              if (!isToday) {
                return ops.map((k) => [null, k.includes(":uv:") ? 0 : {}]);
              }
              return [
                [null, { pv: "corrupt", web: "Infinity", ios: "15", android: "-3" }],
                [new Error("ERR uv failed"), null],
                [null, { NG: "NaN", US: "10" }],
                [null, { "NG|Lagos ": "50" }],
              ];
            },
          };
        },
      };

      const dbMock = {
        rpc: vi.fn(async (name: string) => {
          if (name === "get_traffic_geo_aggregated_atomic") {
            return { data: { countries: [], cities: [] }, error: null };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => {
          const filters: Record<string, any> = {};
          const q: any = {
            select: () => q,
            gte: () => q,
            lte: () => q,
            lt: () => q,
            eq: (c: string, v: string) => {
              filters[`eq_${c}`] = v;
              return q;
            },
            neq: (c: string, v: string) => {
              filters[`neq_${c}`] = v;
              return q;
            },
            order: () => q,
            limit: async () => {
              if (table === "traffic_geo_daily" && filters.eq_day_date === today && filters.neq_city === "") {
                return {
                  data: [{ day_date: today, country_code: "NG", city: "Lagos", visits: 30 }],
                  error: null,
                };
              }
              return { data: [], error: null };
            },
          };
          return q;
        },
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: dbMock,
        supabaseReadOnly: dbMock,
      }));

      const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
      const res = await getAdminTrafficAnalytics(30, { fresh: true });

      expect(res.degraded).toBe(true);
      expect(Number.isFinite(res.totals.pageViews)).toBe(true);
      expect(res.totals.pageViews).toBe(0);
      expect(res.totals.webViews).toBe(0);
      expect(res.totals.iosViews).toBe(15);
      expect(res.countries).toEqual([{ countryCode: "US", visits: 10, sharePct: 100 }]);
      // "NG|Lagos " trimmed to "NG|Lagos" and reconciled via Math.max(30, 50) = 50 (no duplicate!)
      expect(res.cities).toEqual([{ countryCode: "NG", city: "Lagos", visits: 50, sharePct: 100 }]);
      expect(redisSetSpy).not.toHaveBeenCalled();
    });
  });

  describe("4. Cron refresh-admin-rollups incremental loop & error sanitization", () => {
    it("loops incremental RPCs when hasMore is true up to 5 passes and strips raw DB errors on 500", async () => {
      let masterCalls = 0;
      const rpcMock = vi.fn(
        async (
          name: string
        ): Promise<{ data: { hasMore?: boolean; ok?: boolean } | null; error: { message: string } | null }> => {
          if (name === "refresh_admin_master_statement_rollup") {
            masterCalls += 1;
            return { data: { hasMore: masterCalls < 3 }, error: null };
          }
          if (name === "refresh_admin_platform_fee_rollup") {
            return { data: { hasMore: true }, error: null };
          }
          return { data: { ok: true }, error: null };
        }
      );

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcMock },
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: () => true,
        default: {
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
          eval: vi.fn(async () => 1),
        },
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        recordSecuritySignal: vi.fn(async () => undefined),
      }));

      const { POST } = await import("@/app/api/cron/refresh-admin-rollups/route");
      const okRes = await POST(
        new NextRequest("http://localhost/api/cron/refresh-admin-rollups", {
          method: "POST",
          headers: { authorization: "Bearer step9-test-cron-secret" },
        })
      );
      expect(okRes.status).toBe(200);
      const okJson = await okRes.json();
      expect(okJson.hasMore).toBe(true);
      expect(okJson.results.find((r: any) => r.name === "refresh_admin_master_statement_rollup")).toMatchObject({
        ok: true,
        iterations: 3,
        hasMore: false,
      });
      expect(okJson.results.find((r: any) => r.name === "refresh_admin_platform_fee_rollup")).toMatchObject({
        ok: true,
        iterations: 5,
        hasMore: true,
      });

      // Verify raw Postgres error string is never leaked on 500
      rpcMock.mockImplementation(async (name: string) => {
        if (name === "refresh_platform_stats_rollup") {
          return { data: null, error: { message: 'ERROR: relation "secret_internal_table" does not exist' } };
        }
        return { data: { hasMore: false }, error: null };
      });

      const errRes = await POST(
        new NextRequest("http://localhost/api/cron/refresh-admin-rollups", {
          method: "POST",
          headers: { authorization: "Bearer step9-test-cron-secret" },
        })
      );
      expect(errRes.status).toBe(500);
      const errText = await errRes.text();
      expect(errText).not.toContain("secret_internal_table");
      expect(errText).not.toContain("relation");
    });

    it("returns 200 with hasMore: true and invalidates caches when a later catch-up pass hits the per-RPC deadline", async () => {
      vi.useFakeTimers();
      let masterCalls = 0;
      const redisDelMock = vi.fn(async () => 1);
      const rpcMock = vi.fn(async (name: string) => {
        if (name === "refresh_admin_master_statement_rollup") {
          masterCalls += 1;
          if (masterCalls === 1) {
            await new Promise((r) => setTimeout(r, 15_000));
            return { data: { hasMore: true }, error: null };
          }
          return new Promise(() => {}); // hangs past remaining 10s budget
        }
        return { data: { hasMore: false }, error: null };
      });

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcMock },
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: () => true,
        default: {
          set: vi.fn(async () => "OK"),
          del: redisDelMock,
          eval: vi.fn(async () => 1),
        },
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        recordSecuritySignal: vi.fn(async () => undefined),
      }));

      const { POST } = await import("@/app/api/cron/refresh-admin-rollups/route");
      const pending = POST(
        new NextRequest("http://localhost/api/cron/refresh-admin-rollups", {
          method: "POST",
          headers: { authorization: "Bearer step9-test-cron-secret" },
        })
      );
      await vi.advanceTimersByTimeAsync(25_100);
      const res = await pending;
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.hasMore).toBe(true);
      expect(json.results.find((r: any) => r.name === "refresh_admin_master_statement_rollup")).toMatchObject({
        ok: true,
        iterations: 1,
        hasMore: true,
      });
      expect(redisDelMock).toHaveBeenCalledWith("admin:master_statement:metrics");
    });
  });

  describe("5. GET /api/admin/stats consumes all 5 rollup aggregates directly from get_admin_overview_stats", () => {
    it("skips get_admin_campaign_aggregates and addsactive/completed_ads scans on cache miss", async () => {
      const fromSpy = vi.fn();
      const rpcSpy = vi.fn(async (name: string) => {
        if (name === "get_admin_overview_stats") {
          return {
            data: {
              totalUsers: 1000,
              totalViews: 50000,
              totalCtaClicks: 1200,
              totalPollVotes: 300,
              totalFraudIntercepted: 42,
              totalAdSpend: 250000.5,
              source: "rollup",
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          hscan: vi.fn(async () => ["0", []]),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: fromSpy },
        supabaseReadOnly: { rpc: rpcSpy, from: fromSpy },
      }));
      vi.doMock("@/lib/payment/platformFeeService", () => ({
        getPaayhPlatformFeeSummary: vi.fn(async () => null),
      }));

      const { GET } = await import("@/app/api/admin/stats/route");
      const res = await GET(new NextRequest("http://localhost/api/admin/stats"));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.totalViews).toBe(50000);
      expect(json.totalCtaClicks).toBe(1200);
      expect(json.totalPollVotes).toBe(300);
      expect(json.totalFraudIntercepted).toBe(42);
      expect(json.totalAdSpend).toBe(250000.5);
      expect(json.metricsDegraded).toBeUndefined();
      expect(rpcSpy).toHaveBeenCalledTimes(1);
      expect(rpcSpy).toHaveBeenCalledWith("get_admin_overview_stats");
      expect(fromSpy).not.toHaveBeenCalled();
    });
  });
});
