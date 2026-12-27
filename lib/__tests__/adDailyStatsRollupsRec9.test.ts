import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi, beforeAll, beforeEach } from "vitest";
import {
  buildCampaignAnalyticsPayload,
  computeAdSpendMetrics,
  getTotalAdClicks,
} from "@/lib/ads/campaignAnalytics";

let buildEdgeCampaignAnalyticsPayload: typeof buildCampaignAnalyticsPayload;
let computeAdSpendMetricsEdge: typeof computeAdSpendMetrics;
let getTotalAdClicksEdge: typeof getTotalAdClicks;

beforeAll(async () => {
  const analyticsPath = "../../supabase/functions/campaigns-action/" + "analytics";
  const mod: any = await import(/* @vite-ignore */ analyticsPath);
  buildEdgeCampaignAnalyticsPayload = mod.buildEdgeCampaignAnalyticsPayload;
  computeAdSpendMetricsEdge = mod.computeAdSpendMetricsEdge;
  getTotalAdClicksEdge = mod.getTotalAdClicksEdge;
});

const ROOT = process.cwd();
const readRepoFile = (relPath: string) => fs.readFileSync(path.join(ROOT, relPath), "utf8");

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractFunctionBlock(sql: string, fnName: string): string {
  const re = new RegExp(
    `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fnName}\\s*\\([\\s\\S]*?\\$\\$;`,
    "i"
  );
  const match = sql.match(re);
  if (!match) {
    throw new Error(`Function public.${fnName} not found in migration`);
  }
  return match[0];
}

function utcDateOffset(daysAgo: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo))
    .toISOString()
    .slice(0, 10);
}

describe("Recommendation #9 (P1 #1): Real (ad_id, stat_date) daily view & click rollups", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("1. Web & Edge analytics parity — zero fabricated click distribution", () => {
    it("shows 0 clicks on Day 1 and 50 clicks on Day 2 when views are 100/100 and real clicks occurred only on Day 2 (NOT 25/25)", async () => {
      const day1 = utcDateOffset(2);
      const day2 = utcDateOffset(1);
      const adId = "11111111-1111-4111-8111-111111111111";

      const rpcMock = vi.fn(async (fnName: string) => {
        expect(fnName).toBe("get_campaign_daily_stats_buckets");
        return {
          data: [
            { ad_id: adId, day: day1, views: 100, mutual_views: 0, clicks: 0, clicks_share: 0 },
            { ad_id: adId, day: day2, views: 100, mutual_views: 0, clicks: 50, clicks_share: 5 },
          ],
          error: null,
        };
      });

      const adRow = {
        id: adId,
        impression_count: 200,
        daily_impression_count: 0,
        last_reset_date: day2,
        clicks_website: 45,
        clicks_share: 5,
        total_cost: 1000,
        boosted_amount: 500,
      };

      const [webRes, edgeRes] = await Promise.all([
        buildCampaignAnalyticsPayload({
          supabase: { rpc: rpcMock },
          adIds: [adId],
          adsActive: [adRow],
          adsQueue: [],
        }),
        buildEdgeCampaignAnalyticsPayload({
          supabase: { rpc: rpcMock },
          adIds: [adId],
          adsActive: [adRow],
          adsQueue: [],
        }),
      ]);

      for (const res of [webRes, edgeRes]) {
        expect(res.analyticsSeries).toHaveLength(14);
        expect(res.adAnalyticsMap[adId]).toHaveLength(14);

        const overviewD1 = res.analyticsSeries.find((p) => p.date === day1);
        const overviewD2 = res.analyticsSeries.find((p) => p.date === day2);
        const perAdD1 = res.adAnalyticsMap[adId].find((p) => p.date === day1);
        const perAdD2 = res.adAnalyticsMap[adId].find((p) => p.date === day2);

        expect(overviewD1).toEqual({ date: day1, views: 100, clicks: 0, ctr: 0 });
        expect(overviewD2).toEqual({ date: day2, views: 100, clicks: 50, ctr: 50 });
        expect(perAdD1).toEqual(overviewD1);
        expect(perAdD2).toEqual(overviewD2);

        // Preserve Rec #1 spend invariant: total_cost (1000) + boosted_amount (500) = 1500
        expect(res.analyticsSummary).toEqual({
          totalSpend: 1500,
          totalViews: 200,
          totalClicks: 50,
          avgCtr: 25,
          effectiveCpc: 30,
          effectiveCpv: 7.5,
        });
      }

      expect(getTotalAdClicks(adRow)).toBe(50);
      expect(getTotalAdClicksEdge(adRow)).toBe(50);
      expect(computeAdSpendMetrics(adRow).total_spend).toBe(1500);
      expect(computeAdSpendMetricsEdge(adRow).total_spend).toBe(1500);
    });

    it("merges live unflushed view, mutual view, and click deltas strictly into todayUtc without touching prior days", async () => {
      const yesterday = utcDateOffset(1);
      const todayUtc = utcDateOffset(0);
      const adId = "22222222-2222-4222-8222-222222222222";

      const supabaseMock = {
        rpc: vi.fn(async () => ({
          data: [
            { ad_id: adId, day: yesterday, views: 80, mutual_views: 10, clicks: 12, clicks_share: 2 },
            { ad_id: adId, day: todayUtc, views: 20, mutual_views: 4, clicks: 3, clicks_share: 1 },
          ],
          error: null,
        })),
      };

      // Case A: Already overlaid by overlayPendingCampaignMetrics (_pendingMetricsOverlaid = true)
      const overlaidRes = await buildCampaignAnalyticsPayload({
        supabase: supabaseMock,
        adIds: [adId],
        adsActive: [
          {
            id: adId,
            impression_count: 105, // 80 + 20 + 5 pending
            mutual_impression_count: 16, // 10 + 4 + 2 pending
            daily_impression_count: 25, // 20 flushed + 5 pending
            last_reset_date: todayUtc,
            clicks_website: 14,
            clicks_share: 3,
            total_cost: 2000,
            _pendingMetricsOverlaid: true,
          },
        ],
        adsQueue: [],
        pendingImpressionDeltas: { [adId]: 5 },
        pendingMutualImpressionDeltas: { [adId]: 2 },
        pendingClickDeltas: { [adId]: { website: 2, share: 1 } },
      });

      const ovYesterday = overlaidRes.analyticsSeries.find((p) => p.date === yesterday);
      const ovToday = overlaidRes.analyticsSeries.find((p) => p.date === todayUtc);
      expect(ovYesterday).toEqual({ date: yesterday, views: 90, clicks: 12, ctr: 13.33 });
      // Today views = (20 + 4) flushed + 5 pending paid + 2 pending mutual = 31
      // Today clicks = 3 flushed + 2 website + 1 share = 6
      expect(ovToday).toEqual({ date: todayUtc, views: 31, clicks: 6, ctr: 19.35 });

      // Case B: Un-overlaid raw DB row
      const rawRes = await buildCampaignAnalyticsPayload({
        supabase: supabaseMock,
        adIds: [adId],
        adsActive: [
          {
            id: adId,
            impression_count: 100,
            mutual_impression_count: 14,
            daily_impression_count: 20,
            last_reset_date: todayUtc,
            clicks_website: 12,
            clicks_share: 2,
            total_cost: 2000,
          },
        ],
        adsQueue: [],
        pendingImpressionDeltas: { [adId]: 5 },
        pendingMutualImpressionDeltas: { [adId]: 2 },
        pendingClickDeltas: { [adId]: { website: 2, share: 1 } },
      });

      expect(rawRes.analyticsSeries.find((p) => p.date === yesterday)).toEqual(ovYesterday);
      expect(rawRes.analyticsSeries.find((p) => p.date === todayUtc)).toEqual(ovToday);
    });

    it("does NOT fabricate historical curves or smear lifetime clicks for pre-migration campaigns with zero ad_daily_stats rows", async () => {
      const threeDaysAgo = utcDateOffset(3);
      const todayUtc = utcDateOffset(0);
      const adId = "33333333-3333-4333-8333-333333333333";

      const fromSpy = vi.fn(() => ({
        select: () => ({
          in: () => ({
            gte: () => ({
              limit: async () => ({ data: [], error: null }),
            }),
          }),
        }),
      }));
      const supabaseMock = {
        rpc: vi.fn(async () => ({ data: null, error: { message: "function does not exist" } })),
        from: fromSpy,
      };

      const legacyAd = {
        id: adId,
        impression_count: 500,
        daily_impression_count: 40,
        last_reset_date: threeDaysAgo,
        clicks_website: 80,
        clicks_phone: 20,
        total_cost: 5000,
        boosted_amount: 1000,
      };

      const [webRes, edgeRes] = await Promise.all([
        buildCampaignAnalyticsPayload({
          supabase: supabaseMock,
          adIds: [adId],
          adsActive: [legacyAd],
          adsQueue: [],
        }),
        buildEdgeCampaignAnalyticsPayload({
          supabase: supabaseMock,
          adIds: [adId],
          adsActive: [legacyAd],
          adsQueue: [],
        }),
      ]);

      // Fallback must query ad_daily_stats, NEVER legacy ad_impressions
      expect(fromSpy).toHaveBeenCalledWith("ad_daily_stats");
      expect(fromSpy).not.toHaveBeenCalledWith("ad_impressions");

      for (const res of [webRes, edgeRes]) {
        expect(res.analyticsSeries).toHaveLength(14);
        for (const pt of res.analyticsSeries) {
          expect(pt.views).toBe(0);
          expect(pt.clicks).toBe(0);
          expect(pt.ctr).toBe(0);
        }
        // Honest summary totals from lifetime campaign columns
        expect(res.analyticsSummary).toEqual({
          totalSpend: 6000,
          totalViews: 500,
          totalClicks: 100,
          avgCtr: 20,
          effectiveCpc: 60,
          effectiveCpv: 12,
        });
        expect(res.adAnalyticsMap[adId].find((p) => p.date === todayUtc)).toEqual({
          date: todayUtc,
          views: 0,
          clicks: 0,
          ctr: 0,
        });
      }
    });

    it("does NOT dump unrecorded lifetime clicks onto todayUtc even when the ad has views today", async () => {
      const todayUtc = utcDateOffset(0);
      const adId = "44444444-4444-4444-8444-444444444444";

      const supabaseMock = {
        rpc: vi.fn(async () => ({ data: [], error: null })),
      };

      const adRow = {
        id: adId,
        impression_count: 100,
        daily_impression_count: 15,
        last_reset_date: todayUtc,
        clicks_phone: 25,
        total_cost: 1000,
      };

      const webRes = await buildCampaignAnalyticsPayload({
        supabase: supabaseMock,
        adIds: [adId],
        adsActive: [adRow],
        adsQueue: [],
        pendingClickDeltas: { [adId]: { phone: 2 } },
      });

      const todayPt = webRes.analyticsSeries.find((p) => p.date === todayUtc);
      expect(todayPt).toEqual({ date: todayUtc, views: 15, clicks: 2, ctr: 13.33 });
      expect(webRes.analyticsSummary.totalClicks).toBe(25);
    });

    it("never reads ad_impressions or references allocateClicksToBuckets in Web or Edge analytics", () => {
      const webSrc = readRepoFile("lib/ads/campaignAnalytics.ts");
      const edgeSrc = readRepoFile("supabase/functions/campaigns-action/analytics.ts");

      for (const src of [webSrc, edgeSrc]) {
        expect(src).not.toContain("allocateClicksToBuckets");
        expect(src).not.toContain('from("ad_impressions")');
        expect(src).not.toContain("get_campaign_daily_impression_buckets");
        expect(src).toContain("get_campaign_daily_stats_buckets");
        expect(src).toContain('from("ad_daily_stats")');
      }
    });

    it("sums multi-campaign series identically between analyticsSeries and adAnalyticsMap and deduplicates mirrored ads", async () => {
      const day1 = utcDateOffset(2);
      const todayUtc = utcDateOffset(0);
      const adA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const adB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

      const supabaseMock = {
        rpc: vi.fn(async () => ({
          data: [
            { ad_id: adA, day: day1, views: 40, mutual_views: 10, clicks: 5, clicks_share: 1 },
            { ad_id: adB, day: day1, views: 60, mutual_views: 0, clicks: 15, clicks_share: 0 },
          ],
          error: null,
        })),
      };

      const res = await buildCampaignAnalyticsPayload({
        supabase: supabaseMock,
        adIds: [adA, adB],
        adsActive: [
          { id: adA, impression_count: 40, mutual_impression_count: 10, clicks_website: 5, total_cost: 500 },
          { id: adB, impression_count: 60, clicks_phone: 15, total_cost: 1000, is_admin_post: true },
        ],
        // Mirrored duplicate of adA in adsQueue must be ignored
        adsQueue: [
          { id: adA, impression_count: 40, mutual_impression_count: 10, clicks_website: 5, total_cost: 500 },
        ],
      });

      expect(res.analyticsSeries.find((p) => p.date === day1)).toEqual({
        date: day1,
        views: 110,
        clicks: 20,
        ctr: 18.18,
      });
      expect(res.analyticsSummary.totalSpend).toBe(500);
      expect(res.analyticsSummary.totalViews).toBe(110);
      expect(res.analyticsSummary.totalClicks).toBe(20);
      expect(res.adAnalyticsMap[adA].find((p) => p.date === todayUtc)?.views).toBe(0);
    });

    it("chunks RPC and direct ad_daily_stats fallback reads at <= 50 ad IDs to stay under PostgREST 1,000-row cap", async () => {
      const adIds = Array.from({ length: 120 }, (_, i) => `ad-${String(i).padStart(3, "0")}`);
      const rpcChunkSizes: number[] = [];
      const tableChunkSizes: number[] = [];

      const rpcOkMock = {
        rpc: vi.fn(async (_fnName: string, args: { p_ad_ids: string[] }) => {
          rpcChunkSizes.push(args.p_ad_ids.length);
          return { data: [], error: null };
        }),
      };

      await buildCampaignAnalyticsPayload({
        supabase: rpcOkMock,
        adIds,
        adsActive: [],
        adsQueue: [],
      });
      expect(rpcChunkSizes).toEqual([50, 50, 20]);

      rpcChunkSizes.length = 0;
      await buildEdgeCampaignAnalyticsPayload({
        supabase: rpcOkMock,
        adIds,
        adsActive: [],
        adsQueue: [],
      });
      expect(rpcChunkSizes).toEqual([50, 50, 20]);

      const fallbackMock = {
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc unavailable" } })),
        from: vi.fn(() => ({
          select: () => ({
            in: (_col: string, chunk: string[]) => {
              tableChunkSizes.push(chunk.length);
              return {
                gte: () => ({
                  limit: async () => ({ data: [], error: null }),
                }),
              };
            },
          }),
        })),
      };

      await buildCampaignAnalyticsPayload({
        supabase: fallbackMock,
        adIds,
        adsActive: [],
        adsQueue: [],
      });
      expect(tableChunkSizes).toEqual([50, 50, 20]);

      tableChunkSizes.length = 0;
      await buildEdgeCampaignAnalyticsPayload({
        supabase: fallbackMock,
        adIds,
        adsActive: [],
        adsQueue: [],
      });
      expect(tableChunkSizes).toEqual([50, 50, 20]);
    });

    it("does NOT drop mutual_views on todayUtc when daily_impression_count exceeds ad_daily_stats.views, and caps stale mutual pending deltas", async () => {
      const todayUtc = utcDateOffset(0);
      const adId = "55555555-5555-4555-8555-555555555555";

      const supabaseMock = {
        rpc: vi.fn(async () => ({
          data: [
            { ad_id: ` ${adId} `, day: todayUtc, views: 0, mutual_views: 2, clicks: 1, clicks_share: 0 },
          ],
          error: null,
        })),
      };

      const adRow = {
        id: ` ${adId} `,
        impression_count: 20,
        daily_impression_count: 20,
        last_reset_date: todayUtc,
        mutual_impression_count: 2,
        mutual_targets: ["m1@example.com", "m2@example.com"],
        user_email: "owner@example.com",
        clicks_website: 1,
        total_cost: 1000,
      };

      const [webRes, edgeRes] = await Promise.all([
        buildCampaignAnalyticsPayload({
          supabase: supabaseMock,
          adIds: [adId],
          adsActive: [adRow],
          adsQueue: [],
          pendingImpressionDeltas: { [adId]: 5 },
          // Stale/duplicate pending mutual delta must NOT exceed mutual_targets cap (2)
          pendingMutualImpressionDeltas: { [adId]: 3 },
        }),
        buildEdgeCampaignAnalyticsPayload({
          supabase: supabaseMock,
          adIds: [adId],
          adsActive: [{ ...adRow, impression_count: undefined, seen: 20 }],
          adsQueue: [],
        }),
      ]);

      // Web: paid = max(0+5, 20+5) = 25, mutual = 2 + min(3, 2-2) = 2 => total 27 (NOT 25 and NOT 30)
      expect(webRes.adAnalyticsMap[adId].find((p) => p.date === todayUtc)).toEqual({
        date: todayUtc,
        views: 27,
        clicks: 1,
        ctr: 3.7,
      });
      // Edge: paid = max(0, 20) = 20, mutual = 2 => total 22 (NOT 20), and totalViews uses seen fallback parity
      expect(edgeRes.adAnalyticsMap[adId].find((p) => p.date === todayUtc)).toEqual({
        date: todayUtc,
        views: 22,
        clicks: 1,
        ctr: 4.55,
      });
      expect(edgeRes.analyticsSummary.totalViews).toBe(22);
    });
  });

  describe("2. SQL migration 20261225070000_ad_daily_stats_rollups_rec9.sql invariants", () => {
    const rawSql = readRepoFile("supabase/migrations/20261225070000_ad_daily_stats_rollups_rec9.sql");
    const sql = stripSqlComments(rawSql);

    it("creates public.ad_daily_stats with (ad_id, stat_date) PK (no redundant non-CONCURRENTLY DESC index), RLS, and service_role-only grants", () => {
      expect(sql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.ad_daily_stats/i);
      expect(sql).toMatch(/PRIMARY\s+KEY\s*\(\s*ad_id\s*,\s*stat_date\s*\)/i);
      expect(sql).toMatch(/views\s+BIGINT\s+NOT\s+NULL\s+DEFAULT\s+0/i);
      expect(sql).toMatch(/mutual_views\s+BIGINT\s+NOT\s+NULL\s+DEFAULT\s+0/i);
      expect(sql).toMatch(/clicks\s+BIGINT\s+NOT\s+NULL\s+DEFAULT\s+0/i);
      expect(sql).toMatch(/clicks_share\s+BIGINT\s+NOT\s+NULL\s+DEFAULT\s+0/i);
      // PK (ad_id, stat_date) supports backwards B-tree scans natively; Rec #22 removed the redundant non-CONCURRENTLY CREATE INDEX.
      expect(sql).not.toMatch(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY)/i);
      expect(sql).not.toMatch(/idx_ad_daily_stats_ad_date_desc/i);
      expect(sql).toMatch(/ALTER\s+TABLE\s+public\.ad_daily_stats\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY/i);
      expect(sql).toMatch(/REVOKE\s+ALL\s+ON\s+TABLE\s+public\.ad_daily_stats\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i);
      expect(sql).toMatch(/GRANT\s+SELECT,\s*INSERT,\s*UPDATE,\s*DELETE\s+ON\s+TABLE\s+public\.ad_daily_stats\s+TO\s+service_role/i);
    });

    it("preserves ALL Rec #27 invariants in increment_ad_impressions_batch and updates ad_daily_stats.views", () => {
      const fn = extractFunctionBlock(sql, "increment_ad_impressions_batch");
      expect(fn).not.toMatch(/CREATE\s+(?:TEMP|TEMPORARY)\s+TABLE/i);
      expect(fn).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(fn).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
      expect(fn).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(fn).toMatch(/INSERT\s+INTO\s+public\.ad_daily_stats\s*\(\s*ad_id,\s*stat_date,\s*views/i);
      expect(fn).toMatch(/ON\s+CONFLICT\s*\(\s*ad_id,\s*stat_date\s*\)\s*DO\s+UPDATE/i);
      expect(fn).toContain("PERFORM public.archive_completed_ad(v_exhausted_id)");

      const firstUpdate = fn.search(/\bUPDATE\s+public\./i);
      const lockPrefix = fn.slice(0, firstUpdate);
      const pActive = lockPrefix.indexOf("public.addsactive");
      const pAdds = lockPrefix.indexOf("public.adds ");
      const pComp = lockPrefix.indexOf("public.completed_ads");
      expect(pActive).toBeGreaterThan(-1);
      expect(pAdds).toBeGreaterThan(pActive);
      expect(pComp).toBeGreaterThan(pAdds);

      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.increment_ad_impressions_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.increment_ad_impressions_batch(UUID[], INT[]) TO service_role;"
      );
    });

    it("preserves ALL Rec #27 & Rec #6 invariants in increment_ad_clicks_batch (clicks_share!) and updates ad_daily_stats", () => {
      const fn = extractFunctionBlock(sql, "increment_ad_clicks_batch");
      expect(fn).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(fn).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
      expect(fn).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(fn).toMatch(/WHEN\s+'share'\s+THEN\s+'share'/i);
      expect(fn).not.toMatch(/WHEN\s+'share'\s+THEN\s+'website'/i);
      expect(fn).toContain("clicks_share = COALESCE(t.clicks_share, 0) + agg.d_share");
      expect(fn).toMatch(/INSERT\s+INTO\s+public\.ad_daily_stats\s*\(\s*ad_id,\s*stat_date,\s*clicks,\s*clicks_share/i);
      expect(fn).toContain("agg.d_share");

      const firstUpdate = fn.search(/\bUPDATE\s+public\./i);
      const lockPrefix = fn.slice(0, firstUpdate);
      const pActive = lockPrefix.indexOf("public.addsactive");
      const pAdds = lockPrefix.indexOf("public.adds ");
      const pComp = lockPrefix.indexOf("public.completed_ads");
      expect(pActive).toBeGreaterThan(-1);
      expect(pAdds).toBeGreaterThan(pActive);
      expect(pComp).toBeGreaterThan(pAdds);

      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.increment_ad_clicks_batch(UUID[], TEXT[], INT[]) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.increment_ad_clicks_batch(UUID[], TEXT[], INT[]) TO service_role;"
      );
    });

    it("preserves Rec #27 & mutual cap invariants in increment_ad_mutual_impressions_batch and tracks mutual_views", () => {
      const fn = extractFunctionBlock(sql, "increment_ad_mutual_impressions_batch");
      expect(fn).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(fn).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
      expect(fn).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(fn).toMatch(/INSERT\s+INTO\s+public\.ad_daily_stats\s*\(\s*ad_id,\s*stat_date,\s*mutual_views/i);
      expect(fn).toContain("applied_delta");
      expect(fn).not.toMatch(/\bimpression_count\s*=/i);
      expect(fn).not.toMatch(/\bcompleted_at\s*=/i);
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.increment_ad_mutual_impressions_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.increment_ad_mutual_impressions_batch(UUID[], INT[]) TO service_role;"
      );
    });

    it("hardens bulk fallback RPCs (impressions, mutual_impressions, clicks) and keeps Rec #6 share mapping", () => {
      const clickBulk = extractFunctionBlock(sql, "increment_ad_clicks_bulk");
      expect(clickBulk).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(clickBulk).toMatch(/WHEN\s+v_raw\s*=\s*'share'\s+THEN\s+'clicks_share'/i);
      expect(clickBulk).toMatch(/INSERT\s+INTO\s+public\.ad_daily_stats/i);

      const impBulk = extractFunctionBlock(sql, "increment_ad_impressions_bulk");
      expect(impBulk).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(impBulk).toMatch(/INSERT\s+INTO\s+public\.ad_daily_stats/i);

      const mutBulk = extractFunctionBlock(sql, "increment_ad_mutual_impressions_bulk");
      expect(mutBulk).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(mutBulk).toMatch(/INSERT\s+INTO\s+public\.ad_daily_stats/i);
    });

    it("records poll votes in public.ad_daily_stats.clicks ONCE per ad in increment_ad_poll_votes_batch and vote_ad_poll_atomic (preserving Rec #27)", () => {
      const pollBatch = extractFunctionBlock(sql, "increment_ad_poll_votes_batch");
      expect(pollBatch).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(pollBatch).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
      expect(pollBatch).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(pollBatch).toContain(
        "v_tables TEXT[] := ARRAY['addsactive', 'adds', 'completed_ads', 'addscompleted'];"
      );
      expect(pollBatch).toMatch(/GROUP\s+BY\s+a_id/i);
      expect(pollBatch).toMatch(/ORDER\s+BY\s+a_id\s+ASC/i);
      expect(pollBatch).toMatch(/FOR\s+UPDATE/i);
      expect(pollBatch).toMatch(/INSERT\s+INTO\s+public\.ad_daily_stats\s*\(\s*ad_id,\s*stat_date,\s*clicks,\s*updated_at\s*\)/i);
      expect(pollBatch).toMatch(/ORDER\s+BY\s+u\.a_id\s+ASC/i);
      // Must accumulate v_daily_deltas inside NOT (v_rec.a_id = ANY(v_updated_ids)) and upsert AFTER the table loop
      const endLoopIdx = pollBatch.lastIndexOf("END LOOP;");
      const upsertIdx = pollBatch.indexOf("INSERT INTO public.ad_daily_stats");
      expect(upsertIdx).toBeGreaterThan(endLoopIdx);
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.increment_ad_poll_votes_batch(UUID[], INT[], INT[]) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.increment_ad_poll_votes_batch(UUID[], INT[], INT[]) TO service_role;"
      );

      const pollAtomic = extractFunctionBlock(sql, "vote_ad_poll_atomic");
      expect(pollAtomic).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
      expect(pollAtomic).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
      expect(pollAtomic).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
      expect(pollAtomic).toMatch(/IF\s+NOT\s+COALESCE\(p_skip_ad_counter,\s*FALSE\)\s+THEN/i);
      expect(pollAtomic).toMatch(/IF\s+v_updated\s+THEN/i);
      expect(pollAtomic).toMatch(/INSERT\s+INTO\s+public\.ad_daily_stats\s*\(\s*ad_id,\s*stat_date,\s*clicks,\s*updated_at\s*\)/i);
      const atomicSkipIdx = pollAtomic.search(/IF\s+NOT\s+COALESCE\(p_skip_ad_counter,\s*FALSE\)\s+THEN/i);
      const atomicUpsertIdx = pollAtomic.indexOf("INSERT INTO public.ad_daily_stats");
      expect(atomicUpsertIdx).toBeGreaterThan(atomicSkipIdx);
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.vote_ad_poll_atomic(UUID, TEXT, SMALLINT, BOOLEAN) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.vote_ad_poll_atomic(UUID, TEXT, SMALLINT, BOOLEAN) TO service_role;"
      );
    });

    it("hardens get_campaign_daily_stats_buckets & get_campaign_daily_impression_buckets and removes ad_impressions.last_viewed_at", () => {
      for (const fnName of [
        "get_campaign_daily_stats_buckets",
        "get_campaign_daily_impression_buckets",
      ]) {
        const fn = extractFunctionBlock(sql, fnName);
        expect(fn).toMatch(/SECURITY\s+DEFINER/i);
        expect(fn).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
        expect(fn).toMatch(/SET\s+statement_timeout\s*=\s*'10s'/i);
        expect(fn).toMatch(/SET\s+lock_timeout\s*=\s*'2s'/i);
        expect(fn).toMatch(/FROM\s+public\.ad_daily_stats/i);
        expect(fn).not.toMatch(/ad_impressions/i);
        expect(fn).not.toMatch(/last_viewed_at/i);
        expect(sql).toContain(
          `REVOKE ALL ON FUNCTION public.${fnName}(UUID[], TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;`
        );
        expect(sql).toContain(
          `GRANT EXECUTE ON FUNCTION public.${fnName}(UUID[], TIMESTAMPTZ) TO service_role;`
        );
      }
    });
  });

  describe("3. ClickHouse daily rollup blueprint (004_ad_daily_stats_mv.sql)", () => {
    const chSql = stripSqlComments(readRepoFile("scripts/clickhouse/004_ad_daily_stats_mv.sql"));

    it("defines SummingMergeTree ad_daily_stats keyed by (ad_id, event_date) and MVs filtering views vs clicks cleanly", () => {
      expect(chSql).toMatch(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+default\.ad_daily_stats/i);
      expect(chSql).toMatch(/ENGINE\s*=\s*SummingMergeTree\s*\(\s*\(views,\s*mutual_views,\s*clicks,\s*clicks_share\)\s*\)/i);
      expect(chSql).toMatch(/ORDER\s+BY\s*\(\s*ad_id,\s*event_date\s*\)/i);
      expect(chSql).toMatch(/CREATE\s+MATERIALIZED\s+VIEW\s+IF\s+NOT\s+EXISTS\s+default\.ad_daily_stats_impressions_mv/i);
      expect(chSql).toMatch(/CREATE\s+MATERIALIZED\s+VIEW\s+IF\s+NOT\s+EXISTS\s+default\.ad_daily_stats_clicks_mv/i);
      // Must exclude CTA clicks and 'mutual' follow actions from impressions MV
      expect(chSql).toMatch(/WHERE\s+lower\(interaction_type\)\s+IN\s*\(\s*'view'/i);
      expect(chSql).toMatch(/lower\(click_type\)\s*=\s*'share'/i);
      expect(chSql).toMatch(/FROM\s+default\.ad_cta_clicks/i);
    });
  });
});
