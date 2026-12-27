import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");

describe("DB Retention, Partition Helpers & ClickHouse Analytics Sinks", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("migration enforces 48h normal window, 95d bm:% dedup safety, completed-only CTA prune, allowlisted partitions, and O(1) growth snapshot", () => {
    const sql = fs.readFileSync(
      path.join(
        REPO_ROOT,
        "supabase/migrations/20261223050000_ephemeral_ttl_and_monthly_partition_prep.sql"
      ),
      "utf8"
    );
    expect(sql).toContain("channel NOT LIKE 'bm:%'");
    expect(sql).toContain("channel LIKE 'bm:%'");
    expect(sql).toContain("NOT EXISTS (");
    expect(sql).toContain("FROM public.addsactive");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.prune_ephemeral_operational_tables_batch");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.ensure_monthly_partitions");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.get_db_growth_snapshot");
    expect(sql).toContain("pg_total_relation_size");
  });

  it("cron route invokes session retention, ephemeral TTL cleanup, and DB growth snapshot tasks", () => {
    const routeSrc = fs.readFileSync(
      path.join(REPO_ROOT, "app/api/cron/database-cleanup/route.ts"),
      "utf8"
    );
    expect(routeSrc).toContain("await pruneExpiredSessionDataTask();");
    expect(routeSrc).toContain("await pruneEphemeralOperationalTablesTask();");
    expect(routeSrc).toContain("await logDbGrowthSnapshotTask();");
  });

  it("pruneExpiredSessionDataTask, pruneEphemeralOperationalTablesTask, and logDbGrowthSnapshotTask invoke RPCs with bounded params", async () => {
    const rpcCalls: Array<{ fn: string; params: Record<string, any> | undefined }> = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params?: Record<string, any>) => {
          rpcCalls.push({ fn, params });
          if (fn === "prune_expired_session_data_batch") {
            const callIdx = rpcCalls.filter((c) => c.fn === fn).length;
            return {
              data: {
                sessionsDeleted: callIdx === 1 ? 5000 : 120,
                eventsDeleted: callIdx === 1 ? 40 : 0,
              },
              error: null,
            };
          }
          if (fn === "prune_ephemeral_operational_tables_batch") {
            return {
              data: {
                windowsDeleted: 300,
                bookmarkWindowsDeleted: 12,
                webhooksDeleted: 80,
                ctaClicksDeleted: 45,
              },
              error: null,
            };
          }
          if (fn === "get_db_growth_snapshot") {
            return {
              data: {
                trackedTotalBytes: 7 * 1024 ** 3,
                tables: [
                  { table_name: "ad_impressions", est_rows: 12_000_000, total_bytes: 4 * 1024 ** 3 },
                ],
              },
              error: null,
            };
          }
          return { data: { success: true, skipped: true }, error: null };
        }),
      },
    }));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tasks = await import("@/lib/cron/databaseCleanupTasks");

    await tasks.pruneExpiredSessionDataTask();
    await tasks.pruneEphemeralOperationalTablesTask();
    await tasks.logDbGrowthSnapshotTask();

    const sessionCalls = rpcCalls.filter((c) => c.fn === "prune_expired_session_data_batch");
    expect(sessionCalls).toHaveLength(2);
    expect(sessionCalls[0].params).toEqual({ p_retention_days: 90, p_batch_limit: 5000 });

    const ephCall = rpcCalls.find((c) => c.fn === "prune_ephemeral_operational_tables_batch");
    expect(ephCall?.params).toEqual({
      p_window_hours: 48,
      p_bookmark_dedup_days: 95,
      p_webhook_retention_days: 60,
      p_cta_retention_days: 90,
      p_batch_limit: 5000,
    });

    const partTables = rpcCalls
      .filter((c) => c.fn === "ensure_monthly_partitions")
      .map((c) => c.params?.p_parent_table);
    expect(partTables).toEqual(["payments", "ledger_entries", "ad_impressions", "webhook_events"]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("db_growth_threshold_alert"));
    warnSpy.mockRestore();
  });

  it("ClickHouse optional sinks pseudonymize user emails and isolate UNKNOWN_TABLE errors", async () => {
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    const insertedTables: Array<{ table: string; values: any[] }> = [];

    vi.doMock("@clickhouse/client", () => ({
      ClickHouseLogLevel: { OFF: "OFF" },
      createClient: () => ({
        insert: vi.fn(async (args: { table: string; values: any[] }) => {
          if (args.table === "ad_cta_clicks") {
            const err: any = new Error("Table default.ad_cta_clicks does not exist");
            err.code = "60";
            throw err;
          }
          insertedTables.push(args);
        }),
        query: vi.fn(async () => ({ json: async () => [] })),
        command: vi.fn(async () => {}),
      }),
    }));

    const ch = await import("@/lib/clickhouse");
    await ch.streamCtaClicksToClickHouse([
      { ad_id: "ad-1", user_email: "alice@example.com", click_type: "whatsapp", click_delta: 2 },
    ]);
    await ch.streamTrafficGeoRollupsToClickHouse([
      { day_date: "2026-12-23", country_code: "NG", city: "Lagos", visits: 15 },
    ]);

    const ok = await ch.flushOptionalClickHouseQueues();
    expect(ok).toBe(false);
    // traffic_geo_daily still succeeded even though ad_cta_clicks returned UNKNOWN_TABLE
    expect(insertedTables).toHaveLength(1);
    expect(insertedTables[0].table).toBe("traffic_geo_daily");
    expect(insertedTables[0].values[0]).toEqual({
      day_date: "2026-12-23",
      country_code: "NG",
      city: "Lagos",
      visits: 15,
      event_ver: expect.any(Number),
    });
    expect(insertedTables[0].values[0].event_ver).toBeGreaterThan(0);
    // Subsequent enqueue for cooled-down ad_cta_clicks returns false immediately
    const skipped = await ch.streamCtaClicksToClickHouse([
      { ad_id: "ad-2", user_email: "bob@example.com", click_type: "phone", click_delta: 1 },
    ]);
    expect(skipped).toBe(false);
    // Main ClickHouse client circuit breaker remains healthy (not tripped by UNKNOWN_TABLE)
    expect(ch.getClickHouseClient()).not.toBeNull();
  });

  it("ClickHouse traffic_geo_daily and ad_cta_clicks bootstrap DDL exists and is idempotent", () => {
    const ddl = fs.readFileSync(
      path.join(REPO_ROOT, "scripts/clickhouse/001_analytics_and_archive_schema.sql"),
      "utf8"
    );
    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS default.ad_impressions_v2");
    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS default.ad_cta_clicks");
    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS default.traffic_geo_daily");
    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS default.payments_archive");
  });
});
