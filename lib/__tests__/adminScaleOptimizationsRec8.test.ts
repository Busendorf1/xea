import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function stripSqlComments(rawSql: string): string {
  return rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("Recommendation #8: 500M+ DB, Redis, Analytics & UI Polling Scale Optimizations", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  describe("1. Admin stats cache hit, platformFeeSummary & bounded HSCAN", () => {
    it("stores platformFeeSummary in cached payload on miss and returns it on hit using cached overlay", async () => {
      const redisStore = new Map<string, string>();
      const hscanSpy = vi.fn(async (key: string, cursor: string) => {
        if (key === "buffer:{ad_impressions}" && cursor === "0") {
          return ["0", ["ad-1", "12"]];
        }
        if (key === "fraud:{intercepted}:buffer:v1" && cursor === "0") {
          return ["0", ["ad-1", "4"]];
        }
        return ["0", []];
      });
      const hgetallSpy = vi.fn(async () => ({}));
      const feeSummarySpy = vi.fn(async () => ({
        totalFeeNgn: 5000,
        totalTransactions: 500,
        todayFeeNgn: 100,
        todayTransactions: 10,
        last30dFeeNgn: 2000,
        last30dTransactions: 200,
        totalFeeUsdNative: 1.5,
        byType: { withdrawal: 2000, p2p_transfer: 1000, ad_payment: 1500, highlight: 300, boost: 200 },
        source: "rpc" as const,
      }));
      const rpcSpy = vi.fn(async () => ({
        data: {
          totalUsers: 100,
          totalViews: 50,
          totalCtaClicks: 5,
          totalPollVotes: 0,
          totalFraudIntercepted: 2,
          totalAdSpend: 1000,
        },
        error: null,
      }));

      const fakeRedis: any = {
        get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          redisStore.set(k, v);
          return "OK";
        }),
        hscan: hscanSpy,
        hgetall: hgetallSpy,
      };

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        redisConnection: fakeRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
        supabaseReadOnly: { rpc: rpcSpy, from: vi.fn() },
      }));
      vi.doMock("@/lib/payment/platformFeeService", () => ({
        getPaayhPlatformFeeSummary: feeSummarySpy,
      }));

      const { GET } = await import("@/app/api/admin/stats/route");

      // Cache miss populates DB snapshot + platformFeeSummary
      const res1 = await GET(new NextRequest("http://localhost/api/admin/stats"));
      expect(res1.status).toBe(200);
      const j1 = await res1.json();
      expect(j1.cached).toBe(false);
      expect(j1.totalViews).toBe(62); // 50 + 12
      expect(j1.totalFraudIntercepted).toBe(6); // 2 + 4
      expect(j1.platformFeeSummary?.totalFeeNgn).toBe(5000);
      expect(hgetallSpy).not.toHaveBeenCalled();
      expect(hscanSpy).toHaveBeenCalled();
      expect(feeSummarySpy).toHaveBeenCalledTimes(1);

      const hscanCountAfterMiss = hscanSpy.mock.calls.length;

      // Second call hits BOTH stats cache and pending overlay cache (zero new DB or HSCAN/HGETALL calls)
      const res2 = await GET(new NextRequest("http://localhost/api/admin/stats"));
      expect(res2.status).toBe(200);
      const j2 = await res2.json();
      expect(j2.cached).toBe(true);
      expect(j2.totalViews).toBe(62);
      expect(j2.totalFraudIntercepted).toBe(6);
      expect(j2.platformFeeSummary?.totalFeeNgn).toBe(5000);
      expect(feeSummarySpy).toHaveBeenCalledTimes(1);
      expect(rpcSpy).toHaveBeenCalledTimes(1);
      expect(hgetallSpy).not.toHaveBeenCalled();
      expect(hscanSpy.mock.calls.length).toBe(hscanCountAfterMiss);
    });

    it("refetches platformFeeSummary on cache hit if cached value is null (no transient null poisoning)", async () => {
      const redisStore = new Map<string, string>([
        [
          "admin:overview:stats:v2",
          JSON.stringify({ totalUsers: 10, totalViews: 5, platformFeeSummary: null }),
        ],
        [
          "admin:overview:pending_overlay:v1",
          JSON.stringify({
            pendingImpressions: 0,
            pendingClicks: 0,
            pendingClicksByType: {},
            pendingHighlightImpressions: 0,
            pendingFraud: 0,
          }),
        ],
      ]);
      const feeSummarySpy = vi.fn(async () => ({
        totalFeeNgn: 1234,
        totalTransactions: 12,
        todayFeeNgn: 50,
        todayTransactions: 2,
        last30dFeeNgn: 500,
        last30dTransactions: 5,
        totalFeeUsdNative: 0,
        byType: { withdrawal: 1234, p2p_transfer: 0, ad_payment: 0, highlight: 0, boost: 0 },
        source: "rpc" as const,
      }));
      const fakeRedis: any = {
        get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
        set: vi.fn(async () => "OK"),
      };

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        redisConnection: fakeRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(), from: vi.fn() },
        supabaseReadOnly: { rpc: vi.fn(), from: vi.fn() },
      }));
      vi.doMock("@/lib/payment/platformFeeService", () => ({
        getPaayhPlatformFeeSummary: feeSummarySpy,
      }));

      const { GET } = await import("@/app/api/admin/stats/route");
      const res = await GET(new NextRequest("http://localhost/api/admin/stats"));
      expect(res.status).toBe(200);
      const j = await res.json();
      expect(j.cached).toBe(true);
      expect(j.platformFeeSummary?.totalFeeNgn).toBe(1234);
      expect(feeSummarySpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("2. Fraud telemetry avoids inline request-path DB flushes & uses HSCAN", () => {
    it("coalesces recordFraudIntercepted in Redis without flushing inline below threshold", async () => {
      const hincrbySpy = vi.fn(async () => 1);
      const hlenSpy = vi.fn(async () => 5);
      const rpcSpy = vi.fn(async () => ({ data: { success: true }, error: null }));

      const fakeRedis: any = {
        hincrby: hincrbySpy,
        hlen: hlenSpy,
        set: vi.fn(async () => "OK"),
        hscan: vi.fn(async () => ["0", ["ad-1", "7", "ad-2", "3"]]),
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        redisConnection: fakeRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));

      const { recordFraudIntercepted, getGlobalPendingFraudInterceptedTotal } = await import(
        "@/lib/security/fraudTelemetry"
      );

      await recordFraudIntercepted("ad-1", 1);
      expect(hincrbySpy).toHaveBeenCalledWith("fraud:{intercepted}:buffer:v1", "ad-1", 1);
      expect(rpcSpy).not.toHaveBeenCalled();

      const total = await getGlobalPendingFraudInterceptedTotal();
      expect(total).toBe(10);
      expect(fakeRedis.hscan).toHaveBeenCalled();
    });
  });

  describe("3. Market intelligence snapshot bounds, locked POST refresh, and read-only GET", () => {
    it("GET handleSummaryView never calls refresh_admin_market_rollups when rollup is stale", async () => {
      const rpcSpy = vi.fn(async () => ({ data: null, error: null }));
      const staleIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const dbMock = {
        rpc: rpcSpy,
        from: (table: string) => {
          const q: any = {
            select: () => q,
            eq: () => q,
            order: () => q,
            limit: async () => ({ data: [], error: null }),
            maybeSingle: async () => {
              if (table === "admin_market_summary_rollup") {
                return { data: { id: 1, in_circulation_total: 1000, updated_at: staleIso }, error: null };
              }
              return { data: null, error: null };
            },
            then: (resolve: any) => resolve({ data: [], error: null }),
          };
          return q;
        },
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: dbMock,
        supabaseReadOnly: dbMock,
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
        isRedisReady: () => true,
      }));

      const { handleSummaryView } = await import("@/app/api/admin/market-intelligence/rollups");
      const res = await handleSummaryView(dbMock, true);
      expect(res.success).toBe(true);
      expect(res.mode).toBe("rollup");
      expect((res as any).stale).toBe(true);
      expect(rpcSpy).not.toHaveBeenCalledWith("refresh_admin_market_rollups");
    });

    it("triggerLockedMarketRollupsRefresh skips when Redis lock is already held", async () => {
      const rpcSpy = vi.fn(async () => ({ data: null, error: null }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => null), // lock already held
          get: vi.fn(async () => null),
          del: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));

      const { triggerLockedMarketRollupsRefresh } = await import(
        "@/app/api/admin/market-intelligence/rollups"
      );
      const out = await triggerLockedMarketRollupsRefresh();
      expect(out.refreshed).toBe(false);
      expect(out.skipped).toBe(true);
      expect(out.reason).toBe("refresh_locked");
      expect(rpcSpy).not.toHaveBeenCalled();
    });

    it("computeMarketSnapshot caps table limits and profile decryption loop and flags degraded: true", async () => {
      const recordedLimits: Record<string, number[]> = {};
      const recordedEmailInSizes: number[] = [];

      const dbMock = {
        rpc: vi.fn(async () => ({ data: null, error: null })),
        from: (table: string) => {
          const q: any = {
            select: () => q,
            eq: () => q,
            in: (col: string, vals: any[]) => {
              if (table === "users" && col === "email") {
                recordedEmailInSizes.push(vals.length);
              }
              return q;
            },
            order: () => q,
            limit: (n: number) => {
              recordedLimits[table] = recordedLimits[table] || [];
              recordedLimits[table].push(n);
              return q;
            },
            then: (resolve: any) => {
              if (table === "addsactive") {
                const rows = Array.from({ length: 80 }, (_, i) => ({
                  id: `ad-${i}`,
                  user_email: `adv${i}@example.com`,
                  ad_type: "business",
                  total_cost: 1000,
                  impressions: 100,
                }));
                return resolve({ data: rows, error: null });
              }
              return resolve({ data: [], error: null });
            },
          };
          return q;
        },
      };

      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      }));

      const { computeMarketSnapshot } = await import("@/app/api/admin/market-intelligence/snapshot");
      const snap = await computeMarketSnapshot(dbMock);
      expect(snap.degraded).toBe(true);
      expect(snap.degradedReason).toBe("rollup_unavailable_bounded_sample");

      for (const [tbl, lims] of Object.entries(recordedLimits)) {
        for (const lim of lims) {
          expect(lim, `table ${tbl} limit should be <= 250`).toBeLessThanOrEqual(250);
        }
      }
      const totalHydratedEmails = recordedEmailInSizes.reduce((a, b) => a + b, 0);
      expect(totalHydratedEmails).toBeLessThanOrEqual(50);
    });
  });

  describe("4. Timeseries impressionMetrics pushes ad_type filter into SQL", () => {
    it("filters addsactive and completed_ads by ad_type and is_admin_post in SQL", async () => {
      const filtersApplied: Array<{ table: string; op: string; col: string; val: unknown }> = [];
      const dbMock = {
        from: (table: string) => {
          const q: any = {
            select: () => q,
            eq: (col: string, val: unknown) => {
              filtersApplied.push({ table, op: "eq", col, val });
              return q;
            },
            in: (col: string, val: unknown) => {
              filtersApplied.push({ table, op: "in", col, val });
              return q;
            },
            gte: () => q,
            order: () => q,
            limit: async () => ({ data: [], error: null }),
          };
          return q;
        },
      };

      const { populateImpressionAndAttentionMetrics } = await import(
        "@/app/api/admin/timeseries/impressionMetrics"
      );

      await populateImpressionAndAttentionMetrics({
        dbClient: dbMock,
        metric: "category_attention_worth",
        entityId: null,
        entityLower: "creators_and_artist",
        spec: { bucketCount: 5, bucketMs: 86_400_000, startMs: Date.now() - 5 * 86_400_000, labels: [] } as any,
        windowStartIso: new Date(Date.now() - 5 * 86_400_000).toISOString(),
        values: [0, 0, 0, 0, 0],
        counts: [0, 0, 0, 0, 0],
        trackEntityActivity: () => {},
      });

      expect(
        filtersApplied.some(
          (f) =>
            f.table === "addsactive" &&
            f.col === "ad_type" &&
            f.op === "in" &&
            Array.isArray(f.val) &&
            f.val.includes("creators_and_artist") &&
            f.val.includes("creator")
        )
      ).toBe(true);
      expect(
        filtersApplied.some((f) => f.table === "completed_ads" && f.col === "ad_type" && f.op === "in")
      ).toBe(true);
      expect(
        filtersApplied.some((f) => f.table === "addsactive" && f.col === "is_admin_post" && f.val === false)
      ).toBe(true);
    });
  });

  describe("5. Traffic rollup service bounds Redis fan-out, uses HSCAN & SQL geo aggregation", () => {
    it("reads only today from Redis when DB covers yesterday and uses get_traffic_geo_aggregated_atomic", async () => {
      const hscanKeys: string[] = [];
      const hgetallKeys: string[] = [];
      const rpcCalls: string[] = [];
      const today = new Date().toISOString().slice(0, 10);
      const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

      const fakeRedis: any = {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        hgetall: vi.fn(async (k: string) => {
          hgetallKeys.push(k);
          if (k === `traffic:daily:${today}`) return { pv: "20", web: "15", ios: "5", android: "0" };
          return {};
        }),
        pfcount: vi.fn(async () => 12),
        hscan: vi.fn(async (k: string) => {
          hscanKeys.push(k);
          if (k === `traffic:geo:country:${today}`) return ["0", ["NG", "18"]];
          if (k === `traffic:geo:city:${today}`) return ["0", ["NG|Lagos", "10"]];
          return ["0", []];
        }),
      };

      const dbMock = {
        rpc: vi.fn(async (name: string, args?: Record<string, any>) => {
          rpcCalls.push(name);
          if (name === "get_traffic_geo_aggregated_atomic") {
            const currentMonthStart = `${today.slice(0, 7)}-01`;
            if (args?.p_start_date && args.p_start_date < currentMonthStart) {
              return { data: { countries: [], cities: [] }, error: null };
            }
            return {
              data: {
                countries: [{ country_code: "NG", visits: 100 }, { country_code: "US", visits: 25 }],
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
            gte: (c: string, v: any) => {
              filters[`gte_${c}`] = v;
              return q;
            },
            lte: (c: string, v: any) => {
              filters[`lte_${c}`] = v;
              return q;
            },
            lt: (c: string, v: any) => {
              filters[`lt_${c}`] = v;
              return q;
            },
            eq: (c: string, v: any) => {
              filters[`eq_${c}`] = v;
              return q;
            },
            neq: (c: string, v: any) => {
              filters[`neq_${c}`] = v;
              return q;
            },
            order: () => q,
            limit: async () => {
              if (table === "traffic_daily_totals") {
                return {
                  data: [
                    { day_date: yesterday, page_views: 50, unique_visitors_est: 30, web_views: 40, ios_views: 10, android_views: 0 },
                  ],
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
      const res = await getAdminTrafficAnalytics(90);

      expect(res.success).toBe(true);
      expect(res.degraded).toBeUndefined();
      expect(rpcCalls).toContain("get_traffic_geo_aggregated_atomic");
      // Never runs HGETALL on city/country geo hashes and never fans out across 40 days
      expect(hgetallKeys.some((k) => k.startsWith("traffic:geo:"))).toBe(false);
      expect(hscanKeys.length).toBeLessThanOrEqual(2);
      expect(res.countries[0].countryCode).toBe("NG");
      expect(res.countries[0].visits).toBe(118); // 100 (DB prior days) + 18 (Redis uncovered today)
      expect(res.cities[0].city).toBe("Lagos");
      expect(res.cities[0].visits).toBe(90); // 80 (DB prior days) + 10 (Redis uncovered today)
      expect(res.totals.pageViews).toBe(70); // 50 (DB yesterday) + 20 (Redis today)
    });
  });

  describe("6. Campaign cache epoch bump replaces SCAN wipes", () => {
    it("invalidateAdminCampaignCache calls INCR admin:campaigns:version instead of scanDeletePattern", async () => {
      const incrSpy = vi.fn(() => pipe);
      const delSpy = vi.fn(() => pipe);
      const zremSpy = vi.fn(() => pipe);
      const pipe: any = { incr: incrSpy, del: delSpy, zrem: zremSpy, exec: vi.fn(async () => []) };
      const scanDeleteSpy = vi.fn(async () => 0);

      vi.doMock("@/lib/redis", () => ({
        default: { pipeline: () => pipe, incr: vi.fn(async () => 2), get: vi.fn(async () => "2") },
        isRedisReady: () => true,
        scanDeletePattern: scanDeleteSpy,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: () => ({ insert: async () => ({ error: null }) }) },
      }));

      const { invalidateAdminCampaignCache, ADMIN_CAMPAIGNS_VERSION_KEY } = await import(
        "@/lib/admin/adminCampaignShared"
      );

      await invalidateAdminCampaignCache("admin@paayh.com", "pause_highlight", "hl-1");
      expect(incrSpy).toHaveBeenCalledWith(ADMIN_CAMPAIGNS_VERSION_KEY);
      expect(scanDeleteSpy).not.toHaveBeenCalledWith("admin:campaigns:*");
    });

    it("pause/create/submit routes bump admin:campaigns:version instead of SCAN-wiping it", () => {
      for (const rel of [
        "app/api/campaigns/pause/route.ts",
        "app/api/highlights/pause/route.ts",
        "app/api/campaigns/create/route.ts",
        "app/api/campaigns/submit/route.ts",
      ]) {
        const src = readRepoFile(rel);
        expect(src, `${rel} must not SCAN-delete admin:campaigns:*`).not.toContain(
          'scanDeletePattern("admin:campaigns:*")'
        );
        expect(src, `${rel} must bump admin:campaigns:version`).toContain(
          'incr("admin:campaigns:version")'
        );
      }
    });

    it("does not fall back to scanDeletePattern when pipeline.incr is available even without top-level incr", async () => {
      const incrSpy = vi.fn(() => pipe);
      const delSpy = vi.fn(() => pipe);
      const zremSpy = vi.fn(() => pipe);
      const pipe: any = { incr: incrSpy, del: delSpy, zrem: zremSpy, exec: vi.fn(async () => []) };
      const scanDeleteSpy = vi.fn(async () => 0);

      vi.doMock("@/lib/redis", () => ({
        default: { pipeline: () => pipe, get: vi.fn(async () => "1") }, // no top-level incr
        isRedisReady: () => true,
        scanDeletePattern: scanDeleteSpy,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: () => ({ insert: async () => ({ error: null }) }) },
      }));

      const { invalidateAdminCampaignCache, ADMIN_CAMPAIGNS_VERSION_KEY } = await import(
        "@/lib/admin/adminCampaignShared"
      );

      await invalidateAdminCampaignCache("admin@paayh.com", "pause_highlight", "hl-2");
      expect(incrSpy).toHaveBeenCalledWith(ADMIN_CAMPAIGNS_VERSION_KEY);
      expect(scanDeleteSpy).not.toHaveBeenCalledWith("admin:campaigns:*");
    });
  });

  describe("7. Transactions route UTC date & cursor validation + cron awaited rollup", () => {
    it("GET /api/admin/transactions returns 400 on malformed cursor or cursorId", async () => {
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: vi.fn(() => ({ select: () => ({}) })) },
        supabaseReadOnly: { from: vi.fn(() => ({ select: () => ({}) })) },
      }));

      const { GET } = await import("@/app/api/admin/transactions/route");

      const badTs = await GET(new NextRequest("http://localhost/api/admin/transactions?cursor=not-a-date"));
      expect(badTs.status).toBe(400);

      const badId = await GET(
        new NextRequest("http://localhost/api/admin/transactions?cursor=2026-12-01T00:00:00.000Z|bad-id")
      );
      expect(badId.status).toBe(400);

      const extraPipe = await GET(
        new NextRequest("http://localhost/api/admin/transactions?cursor=2026-12-01T00:00:00.000Z|11111111-1111-4111-8111-111111111111|x")
      );
      expect(extraPipe.status).toBe(400);

      const trailingPipe = await GET(
        new NextRequest("http://localhost/api/admin/transactions?cursor=2026-12-01T00:00:00.000Z|")
      );
      expect(trailingPipe.status).toBe(400);

      const src = readRepoFile("app/api/admin/transactions/route.ts");
      expect(src).toContain("Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() + 1, 0, 0, 0, 0)");
      expect(src).toContain('.lt("created_at", nextDayStart.toISOString())');
      expect(src).not.toContain("end.setUTCHours(23, 59, 59, 999)");
      expect(src).not.toContain("end.setHours(");
    });

    it("GET /api/admin/transactions preserves metricsDegraded and skips caching rollup_pending zeros", async () => {
      const redisSetSpy = vi.fn(async () => "OK");
      const queryBuilder: any = {
        select: () => queryBuilder,
        order: () => queryBuilder,
        range: async () => ({ data: [], count: 0, error: null }),
      };
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: redisSetSpy },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => queryBuilder,
          rpc: vi.fn(async () => ({
            data: {
              totalInflows: 0,
              totalOutflows: 0,
              netPlatformFlow: 0,
              totalSuccessfulCount: 0,
              source: "rollup_pending",
              metricsDegraded: true,
            },
            error: null,
          })),
        },
        supabaseReadOnly: {
          from: () => queryBuilder,
          rpc: vi.fn(async () => ({
            data: {
              totalInflows: 0,
              totalOutflows: 0,
              netPlatformFlow: 0,
              totalSuccessfulCount: 0,
              source: "rollup_pending",
              metricsDegraded: true,
            },
            error: null,
          })),
        },
      }));

      const { GET } = await import("@/app/api/admin/transactions/route");
      const res = await GET(new NextRequest("http://localhost/api/admin/transactions"));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.metrics.metricsDegraded).toBe(true);
      expect(json.metrics.source).toBe("rollup_pending");
      expect(redisSetSpy).not.toHaveBeenCalled();
    });

    it("cron reconcile-ledger awaits refresh_admin_market_rollups and returns rollup_refresh_status", async () => {
      process.env.CRON_SECRET = "test-cron-secret";
      let refreshResolved = false;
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
        if (name === "refresh_admin_market_rollups") {
          await new Promise((r) => setTimeout(r, 25));
          refreshResolved = true;
          return { data: { success: true }, error: null };
        }
        return { data: null, error: null };
      });

      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => "OK"),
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
          headers: { authorization: "Bearer test-cron-secret" },
        })
      );
      expect(res.status).toBe(200);
      expect(refreshResolved).toBe(true);
      const json = await res.json();
      expect(json.rollup_refresh_status).toBe("ok");
    });
  });

  describe("8. Admin UI polling intervals & hidden-tab guards", () => {
    it("enforces sane >=30s polling paused when document is hidden", () => {
      const marketTab = readRepoFile("components/AdminDashboardClient/AdminMarketIntelligenceTab.tsx");
      expect(marketTab).not.toContain(", 3000)");
      expect(marketTab).toContain("30_000");
      expect(marketTab).toContain("document.hidden === true");

      const chartModal = readRepoFile("components/AdminDashboardClient/AdminMetricChartModal.tsx");
      expect(chartModal).not.toContain("? 3000 : 15000");
      expect(chartModal).toContain("30_000 : 60_000");
      expect(chartModal).toContain("document.hidden === true");

      const secSignals = readRepoFile("components/AdminDashboardClient/AdminSecuritySignalsSection.tsx");
      expect(secSignals).toContain("POLL_INTERVAL_MS = 30_000");
      expect(secSignals).toContain("document.hidden === true");
    });
  });

  describe("9. Forward SQL migrations safety & CI lint", () => {
    it("validates transactional rollup migration and standalone CONCURRENTLY index drop migration", () => {
      const mainSqlRaw = readRepoFile(
        "supabase/migrations/20261226180000_admin_scale_rollups_and_rpcs_rec8.sql"
      );
      const mainSql = stripSqlComments(mainSqlRaw);
      expect(mainSql).toContain("admin_master_statement_rollup");
      expect(mainSql).toContain("admin_platform_fee_rollup");
      expect(mainSql).toContain("get_admin_overview_stats");
      expect(mainSql).toContain("get_master_statement_metrics");
      expect(mainSql).toContain("get_admin_platform_fee_summary");
      expect(mainSql).toContain("get_traffic_geo_aggregated_atomic");
      expect(mainSql).toContain("get_admin_campaign_aggregates");
      expect(mainSql).toContain("clicks_product_cta");
      expect(mainSql).toContain("clicks_read_more");
      expect(mainSql).not.toMatch(/\bclicks_product\b/);
      expect(mainSql).toContain("refresh_platform_stats_rollup");
      expect(mainSql).toContain("ENABLE ROW LEVEL SECURITY");
      expect(mainSql).toContain("REVOKE ALL");
      expect(mainSql).toContain("SET search_path = pg_catalog, public");
      expect(mainSql).not.toMatch(/\bILIKE\b/i);
      expect(mainSql).not.toMatch(/ALTER\s+TABLE\s+public\.payments/i);
      expect(mainSqlRaw).toContain("NON-DESTRUCTIVE MONTHLY PARTITIONING RUNBOOK");

      const dropSqlRaw = readRepoFile(
        "supabase/migrations/20261226180100_prune_overlapping_withdrawal_indexes_rec8.sql"
      );
      const dropSql = stripSqlComments(dropSqlRaw);
      expect(dropSql).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_payments_withdrawals_keyset;");
      expect(dropSql).not.toMatch(/\bBEGIN\s*;/i);
      expect(dropSql).not.toMatch(/\bCOMMIT\s*;/i);
      expect(dropSql).not.toMatch(/\bDO\s+\$\$/i);
    });
  });
});
