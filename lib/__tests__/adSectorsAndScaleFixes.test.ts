import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { computeActiveAdSectorFallback } from "@/lib/admin/adminAdSectors";

describe("Active Bidded & Boosted Ad Sectors + Scale Tradeoff Fixes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("migration defines traffic_geo_monthly, partial indexes, and service_role sector RPC", () => {
    const sql = fs.readFileSync(
      path.join(
        process.cwd(),
        "supabase/migrations/20261223020000_traffic_geo_monthly_and_ad_sector_metrics.sql"
      ),
      "utf8"
    );
    expect(sql).toContain("public.traffic_geo_monthly");
    expect(sql).toContain("refresh_traffic_geo_monthly_atomic");
    expect(sql).toContain("idx_addsactive_active_bidded_sector");
    expect(sql).toContain("idx_addsactive_active_boosted_sector");
    expect(sql).toContain("idx_newsactive_active_bid_boost_sector");
    expect(sql).toContain("get_active_bid_boost_sector_summary_atomic");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("REVOKE ALL");
  });

  it("computes bidded vs boosted active counts, amounts, fees (18/16.2/1.8 + 100% HL), and filters without double-counting", () => {
    const activeAds = [
      // Both bidded (base 10000) and boosted (2000) => total 12000, consumed = 6000 (50%)
      {
        id: "ad-both",
        user_email: "alice@paayh.com",
        is_admin_post: false,
        completed_at: null,
        is_bidded: true,
        bid_price: 50,
        total_cost: 10000,
        boosted_amount: 2000,
        cost_per_impression: 10,
        impressions: 1200,
        impression_count: 600,
      },
      // Boosted only (base 5000 ignored from bidded sector; boosted = 3000)
      {
        id: "ad-boost",
        user_email: "bob@paayh.com",
        is_admin_post: false,
        completed_at: null,
        is_bidded: false,
        bid_price: 0,
        total_cost: 5000,
        boosted_amount: 3000,
        cost_per_impression: 10,
        impressions: 800,
        impression_count: 0,
      },
      // Bidded only (base 4000, boosted 0)
      {
        id: "ad-bid",
        user_email: "carol@paayh.com",
        is_admin_post: false,
        completed_at: null,
        is_bidded: true,
        bid_price: 40,
        total_cost: 4000,
        boosted_amount: 0,
        cost_per_impression: 20,
        impressions: 200,
        impression_count: 50,
      },
      // Excluded: completed
      {
        id: "ad-done",
        user_email: "done@paayh.com",
        is_admin_post: false,
        completed_at: "2026-12-20T00:00:00Z",
        is_bidded: true,
        bid_price: 99,
        total_cost: 99000,
        boosted_amount: 5000,
      },
      // Excluded: admin post
      {
        id: "ad-admin",
        user_email: "admin@paayh.com",
        is_admin_post: true,
        completed_at: null,
        is_bidded: true,
        bid_price: 99,
        total_cost: 99000,
        boosted_amount: 5000,
      },
    ];

    const activeHighlights = [
      {
        id: "hl-1",
        user_email: "alice@paayh.com",
        is_admin_post: false,
        is_bidded: true,
        bid_price: 1000,
        total_cost: 2000,
        boosted_amount: 500,
        campaign_days: 2,
      },
    ];

    const all = computeActiveAdSectorFallback(activeAds, activeHighlights, "all", 1, 25);
    expect(all.biddedAds.activeCount).toBe(2);
    expect(all.biddedAds.activeAmount).toBe(14000); // 10000 + 4000
    expect(all.biddedAds.uniqueAccountsCount).toBe(2);
    expect(all.biddedAds.committedFeesGross18).toBe(2520);
    expect(all.biddedAds.committedFeesNet16_2).toBe(2268);
    expect(all.biddedAds.committedFeesAffiliate1_8).toBe(252);
    // Consumed: ad-both 50% of 10000 = 5000, ad-bid 50*20 = 1000 => 6000
    expect(all.biddedAds.consumedAmount).toBe(6000);
    expect(all.biddedAds.consumedFeesGross18).toBe(1080);

    expect(all.boostedAds.activeCount).toBe(2);
    expect(all.boostedAds.activeAmount).toBe(5000); // 2000 + 3000
    expect(all.boostedAds.uniqueAccountsCount).toBe(2);
    expect(all.boostedAds.committedFeesGross18).toBe(900);
    expect(all.boostedAds.committedFeesNet16_2).toBe(810);
    expect(all.boostedAds.committedFeesAffiliate1_8).toBe(90);
    // Consumed: ad-both 50% of 2000 = 1000
    expect(all.boostedAds.consumedAmount).toBe(1000);
    expect(all.boostedAds.consumedFeesGross18).toBe(180);

    expect(all.combined.overlapAdsCount).toBe(1);
    expect(all.combined.combinedAdAmount).toBe(19000); // 14000 + 5000 (no double count!)
    expect(all.combined.uniqueAccountsCombined).toBe(3); // alice, bob, carol
    expect(all.highlights.platformRevenue100).toBe(2500);
    expect(all.combined.totalPlatformRevenueIncludingHighlights).toBe(19000 * 0.18 + 2500);

    const bothOnly = computeActiveAdSectorFallback(activeAds, activeHighlights, "both", 1, 25);
    expect(bothOnly.accountsTotal).toBe(1);
    expect(bothOnly.accounts[0].userEmail).toBe("alice@paayh.com");
    expect(bothOnly.accounts[0].sectorTag).toBe("both");
  });

  it("GET /api/admin/ad-sectors serves Redis cache with zero DB round trips", async () => {
    const rpcSpy = vi.fn();
    const fromSpy = vi.fn();
    const cached = {
      success: true,
      mode: "rpc",
      generatedAt: new Date().toISOString(),
      sector: "all",
      page: 1,
      limit: 25,
      hasMore: false,
      biddedAds: { activeCount: 5, activeAmount: 50000 },
      boostedAds: { activeCount: 3, activeAmount: 15000 },
      highlights: { platformRevenue100: 4000 },
      combined: { uniqueAccountsCombined: 6 },
      accountsTotal: 6,
      accounts: [],
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => JSON.stringify(cached)), set: vi.fn(async () => "OK") },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy, from: fromSpy },
      supabaseReadOnly: { rpc: rpcSpy, from: fromSpy },
    }));

    const { GET } = await import("@/app/api/admin/ad-sectors/route");
    const res = await GET(new NextRequest("https://paayh.com/api/admin/ad-sectors?sector=all"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.cached).toBe(true);
    expect(json.biddedAds.activeCount).toBe(5);
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(fromSpy).not.toHaveBeenCalled();
  });

  it("getOnlineUserCounts reads activeLast24hDb from Redis HyperLogLog without hitting Postgres users table", async () => {
    const pfcountMock = vi.fn(async (key: string) => (key.endsWith(new Date().toISOString().slice(0, 10)) ? 1200 : 800));
    const dbFromSpy = vi.fn();

    vi.doMock("@/lib/redis", () => {
      const conn = {
        pfcount: pfcountMock,
        zremrangebyscore: vi.fn(async () => 0),
        zcount: vi.fn(async () => 42),
        expire: vi.fn(async () => 1),
        zadd: vi.fn(async () => 1),
      };
      return {
        default: conn,
        redisConnection: conn,
        isRedisReady: () => true,
        ensureRedisConnected: async () => true,
      };
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: dbFromSpy },
      supabaseReadOnly: { from: dbFromSpy },
    }));

    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";

    const { getOnlineUserCounts, resetInMemorySecurityTelemetryForTests } = await import(
      "@/lib/security/securitySignals"
    );
    resetInMemorySecurityTelemetryForTests();
    const counts = await getOnlineUserCounts({ fresh: true });
    expect(pfcountMock).toHaveBeenCalledTimes(2);
    expect(counts.activeLast24hDb).toBeGreaterThanOrEqual(1200);
    expect(counts.activeLast24hDb).toBeLessThanOrEqual(2000);
    expect(dbFromSpy).not.toHaveBeenCalled();
  });

  it("sessionHistoryService skips correlation queries when tab='sessions' has 0 sessions", async () => {
    const queriedTables: string[] = [];
    const makeEmptyChain = () => {
      const q: any = {
        select: () => q,
        eq: () => q,
        lt: () => q,
        gte: () => q,
        in: () => q,
        ilike: () => q,
        order: () => q,
        limit: async () => ({ data: [], error: null }),
      };
      return q;
    };

    const mockDb = {
      from: (table: string) => {
        queriedTables.push(table);
        return makeEmptyChain();
      },
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("@/lib/analytics/clientAnalyticsCacheAndDb", async () => {
      const actual = await vi.importActual<typeof import("@/lib/analytics/clientAnalyticsCacheAndDb")>(
        "@/lib/analytics/clientAnalyticsCacheAndDb"
      );
      return {
        ...actual,
        withCoalescedCache: vi.fn(async (_l1: string, _rk: string, fn: () => Promise<unknown>) => fn()),
      };
    });

    const { getUserSessionHistory } = await import("@/lib/security/sessionHistoryService");
    const res = await getUserSessionHistory("newuser@paayh.com", null, {
      tab: "sessions",
      limit: 20,
      skipCache: true,
    });
    expect(res.success).toBe(true);
    expect(res.sessions).toEqual([]);
    expect(queriedTables).toEqual(["user_sessions", "users"]);
  });

  it("trafficRollupService flushes monthly geo rollups and reads traffic_geo_monthly for 90D without double-counting", async () => {
    const rpcMock = vi.fn(async () => ({ error: null, data: { success: true } }));
    const queriedTables: string[] = [];

    const makeBuilder = (table: string) => {
      const filters: Record<string, any> = {};
      const applyCityFilter = (rows: Array<Record<string, any>>) =>
        rows.filter((r) => {
          if (filters.eq_city !== undefined && String(r.city || "") !== filters.eq_city) return false;
          if (filters.neq_city !== undefined && String(r.city || "") === filters.neq_city) return false;
          return true;
        });

      const b: any = {
        select: () => b,
        gte: (c: string, v: any) => {
          filters[`gte_${c}`] = v;
          return b;
        },
        lte: (c: string, v: any) => {
          filters[`lte_${c}`] = v;
          return b;
        },
        lt: (c: string, v: any) => {
          filters[`lt_${c}`] = v;
          return b;
        },
        eq: (c: string, v: any) => {
          filters[`eq_${c}`] = v;
          return b;
        },
        neq: (c: string, v: any) => {
          filters[`neq_${c}`] = v;
          return b;
        },
        order: () => b,
        limit: async () => {
          if (table === "traffic_geo_monthly") {
            return {
              data: applyCityFilter([
                { month_start: "2026-11-01", country_code: "NG", city: "Lagos", visits: 500 },
              ]),
              error: null,
            };
          }
          if (table === "traffic_geo_daily") {
            return {
              data: applyCityFilter([
                {
                  day_date: new Date().toISOString().slice(0, 10),
                  country_code: "NG",
                  city: "Lagos",
                  visits: 40,
                },
              ]),
              error: null,
            };
          }
          return { data: [], error: null };
        },
      };
      return b;
    };

    const mockDb = {
      rpc: rpcMock,
      from: (table: string) => {
        queriedTables.push(table);
        return makeBuilder(table);
      },
    };

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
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
              const today = new Date().toISOString().slice(0, 10);
              return ops.map((k) => {
                if (!k.endsWith(today)) return [null, k.includes(":uv:") ? 0 : {}];
                if (k.includes(":daily:")) return [null, { pv: "10", web: "10", ios: "0", android: "0" }];
                if (k.includes(":country:")) return [null, { NG: "10" }];
                if (k.includes(":city:")) return [null, { "NG|Lagos": "10" }];
                return [null, 5];
              });
            },
          };
        },
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));

    const { flushTrafficRollupsToDB, getAdminTrafficAnalytics } = await import(
      "@/lib/analytics/trafficRollupService"
    );
    await flushTrafficRollupsToDB(2);
    expect(rpcMock).toHaveBeenCalledWith(
      "upsert_traffic_rollups_batch_atomic",
      expect.any(Object)
    );
    expect(rpcMock).toHaveBeenCalledWith(
      "refresh_traffic_geo_monthly_atomic",
      expect.objectContaining({ p_month_start: expect.stringMatching(/^\d{4}-\d{2}-01$/) })
    );

    const report = await getAdminTrafficAnalytics(90, { fresh: true });
    expect(queriedTables).toContain("traffic_geo_monthly");
    const lagos = report.cities.find((c) => c.city === "Lagos");
    expect(lagos?.visits).toBe(540); // 500 prior month + 40 current month (Redis 10 <= DB 40, no double count!)
  });

  it("BidBoostSectorsSection uses Geist typography and zero inline style objects", () => {
    const tsx = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/market/BidBoostSectorsSection.tsx"),
      "utf8"
    );
    const css = fs.readFileSync(
      path.join(
        process.cwd(),
        "components/AdminDashboardClient/market/BidBoostSectorsSection.module.css"
      ),
      "utf8"
    );
    expect(tsx).not.toContain("style={{");
    expect(css).toContain("--font-geist-sans");
  });
});
