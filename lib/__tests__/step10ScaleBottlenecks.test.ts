import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeBufferShardIndex,
  getBufferRoutedAndLegacyKeys,
  resolveBufferShardKey,
} from "@/lib/redis/clusterKeys";
import {
  computeBufferShardIndexEdge,
  resolveBufferShardKeyEdge,
} from "../../supabase/functions/_shared/bufferShards";
import {
  CompactBloomFilter,
  buildSeenBloomFilterKey,
  isSeenBloomFilterEnabled,
  mightHaveSeenAdWithBloomFallback,
} from "@/lib/feed/seenBloomFilter";

const REPO_ROOT = path.resolve(__dirname, "../..");

function readRepoFile(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function stripSqlComments(rawSql: string): string {
  return rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("Step 10: Eliminate 500M+ Scale Bottlenecks", () => {
  const origShards = process.env.REDIS_BUFFER_SHARDS;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    delete process.env.REDIS_BUFFER_SHARDS;
    delete process.env.USE_SEEN_BLOOM_FILTER;
  });

  afterEach(() => {
    if (origShards === undefined) {
      delete process.env.REDIS_BUFFER_SHARDS;
    } else {
      process.env.REDIS_BUFFER_SHARDS = origShards;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe("1. GET /api/admin/stats degradation & unambiguous fields", () => {
    it("marks metricsDegraded: true and truncated: true (never caches) when falling back to .limit(1000) JS scan", async () => {
      const redisSetSpy = vi.fn(async () => "OK");
      const thousandRows = Array.from({ length: 1000 }, (_, i) => ({
        id: `ad-${i}`,
        impression_count: 5,
        total_cost: 100,
        boosted_amount: 0,
        is_admin_post: false,
        clicks_website: 1,
      }));
      const dbMock = {
        rpc: vi.fn(async (name: string) => {
          if (name === "get_admin_overview_stats") {
            return {
              data: {
                totalUsers: 50,
                totalClicks: 99999,
                source: "rollup",
              },
              error: null,
            };
          }
          // get_admin_campaign_aggregates fails -> triggers JS .limit(1000) fallback
          return { data: null, error: { message: "timeout" } };
        }),
        from: (table: string) => {
          const b: any = {
            select: () => b,
            limit: async () => ({
              data: table === "addsactive" ? thousandRows : [],
              error: null,
            }),
          };
          return b;
        },
      };

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: redisSetSpy,
          hscan: vi.fn(async () => ["0", []]),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: dbMock, supabaseReadOnly: dbMock }));
      vi.doMock("@/lib/payment/platformFeeService", () => ({
        getPaayhPlatformFeeSummary: vi.fn(async () => null),
      }));

      const { GET } = await import("@/app/api/admin/stats/route");
      const res = await GET(new NextRequest("http://localhost/api/admin/stats"));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.metricsDegraded).toBe(true);
      expect(json.truncated).toBe(true);
      expect(json.metricsSource).toBe("bounded_fallback");
      expect(json.legacyActiveImpressionsAndMutuals).toBe(99999);
      expect(json.totalViews).toBe(5000);
      expect(json.totalCtaClicks).toBe(1000);
      expect(json.totalClicks).toBe(1000);
      // MUST NOT cache degraded overview snapshot in Redis
      expect(redisSetSpy).not.toHaveBeenCalledWith(
        "admin:overview:stats:v2",
        expect.anything(),
        expect.anything(),
        expect.anything()
      );
    });
  });

  describe("2. Timeseries campaignMetrics & impressionMetrics (ClickHouse-first, created_at bucketing, 20s base, truncation)", () => {
    it("buckets completed_ads spend by created_at (zero bucket-jump to completed_at), includes paid news, and uses ClickHouse for advertiser_views", async () => {
      const createdAt = "2026-12-10T10:00:00.000Z";
      const completedAt = "2026-12-20T10:00:00.000Z";
      const queryFilters: Array<{ table: string; tsCol?: string }> = [];
      const chSpy = vi.fn(async () => [
        { ad_id: "ad-c1", event_date: "2026-12-12", views: 42, mutual_views: 3, earns: 10 },
      ]);

      vi.doMock("@/lib/clickhouse", () => ({
        getAdDailyStatsSeriesFromClickHouse: chSpy,
        getPlatformDailyImpressionSeriesFromClickHouse: vi.fn(async () => null),
      }));

      const dbMock = {
        from: (table: string) => {
          const entry: { table: string; tsCol?: string } = { table };
          queryFilters.push(entry);
          const q: any = {
            select: () => q,
            eq: () => q,
            gte: (col: string) => {
              entry.tsCol = col;
              return q;
            },
            order: (col: string) => {
              entry.tsCol = col;
              return q;
            },
            limit: async () => {
              if (table === "completed_ads") {
                return {
                  data: [
                    {
                      id: "ad-c1",
                      user_email: "adv@paayh.com",
                      ad_type: "business",
                      is_admin_post: false,
                      total_cost: 5000,
                      boosted_amount: 0,
                      impressions: 100,
                      impression_count: 50,
                      created_at: createdAt,
                      completed_at: completedAt,
                    },
                  ],
                  error: null,
                };
              }
              if (table === "news") {
                return {
                  data: [
                    {
                      id: "hl-paid-1",
                      user_email: "adv@paayh.com",
                      is_admin_post: false,
                      total_cost: 1500,
                      created_at: createdAt,
                    },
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

      const { buildEmptyTimeBuckets, findBucketIndexForTimestamp } = await import(
        "@/lib/admin/adminTimeseriesDefs"
      );
      const { populateCampaignSpendAndHighlightMetrics } = await import(
        "@/app/api/admin/timeseries/campaignMetrics"
      );

      const nowMs = Date.parse("2026-12-27T12:00:00.000Z");
      const spec = buildEmptyTimeBuckets("days", nowMs);
      const windowStartIso = new Date(spec.windowStartMs).toISOString();
      const values = new Array<number>(spec.bucketCount).fill(0);
      const counts = new Array<number>(spec.bucketCount).fill(0);

      await populateCampaignSpendAndHighlightMetrics({
        dbClient: dbMock,
        metric: "gdp",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso,
        values,
        counts,
        trackEntityActivity: () => {},
      });

      const createdIdx = findBucketIndexForTimestamp(spec, createdAt);
      const completedIdx = findBucketIndexForTimestamp(spec, completedAt);
      expect(values[createdIdx]).toBe(6500); // 5000 completed ad + 1500 paid news
      expect(values[completedIdx]).toBe(0); // NEVER jumped to completed_at!
      expect(queryFilters.find((f) => f.table === "completed_ads")?.tsCol).toBe("created_at");

      // advertiser_views prefers ClickHouse and skips Postgres ad_impressions completely
      const viewValues = new Array<number>(spec.bucketCount).fill(0);
      const viewCounts = new Array<number>(spec.bucketCount).fill(0);
      await populateCampaignSpendAndHighlightMetrics({
        dbClient: dbMock,
        metric: "advertiser_views",
        entityId: "adv@paayh.com",
        entityLower: "adv@paayh.com",
        spec,
        windowStartIso,
        values: viewValues,
        counts: viewCounts,
        trackEntityActivity: () => {},
      });
      expect(chSpy).toHaveBeenCalledTimes(1);
      expect(viewValues[findBucketIndexForTimestamp(spec, "2026-12-12T00:00:00.000Z")]).toBe(45);
      expect(queryFilters.some((f) => f.table === "ad_impressions")).toBe(false);
    });

    it("impressionMetrics uses ClickHouse daily views, user_monetization_daily, 20s base fallback, and flags truncation at 1000 rows", async () => {
      const chPlatformSpy = vi.fn(async () => [
        { event_date: "2026-12-20", views: 12000, mutual_views: 500, earns: 4000 },
      ]);
      vi.doMock("@/lib/clickhouse", () => ({
        getPlatformDailyImpressionSeriesFromClickHouse: chPlatformSpy,
      }));

      const dbQueried: string[] = [];
      const cappedRows = Array.from({ length: 1000 }, (_, i) => ({
        ad_id: `ad-${i}`,
        user_email: `u${i}@paayh.com`,
        view_count: 1,
        total_focus_seconds: 0,
        total_earned: 82,
        platform_retained_revenue: 0,
        last_viewed_at: "2026-12-25T10:00:00.000Z",
      }));
      const dbMock = {
        from: (table: string) => {
          dbQueried.push(table);
          const q: any = {
            select: () => q,
            eq: () => q,
            gte: () => q,
            order: () => q,
            limit: async () => {
              if (table === "user_monetization_daily") {
                return {
                  data: [
                    {
                      user_email: "earner@paayh.com",
                      day_date: "2026-12-21",
                      clicks_count: 77,
                      time_spent_seconds: 1540,
                      amount_earned_ngn: 300,
                    },
                  ],
                  error: null,
                };
              }
              if (table === "ad_impressions") return { data: cappedRows, error: null };
              return { data: [], error: null };
            },
          };
          return q;
        },
      };

      const { buildEmptyTimeBuckets, findBucketIndexForTimestamp } = await import(
        "@/lib/admin/adminTimeseriesDefs"
      );
      const { populateImpressionAndAttentionMetrics } = await import(
        "@/app/api/admin/timeseries/impressionMetrics"
      );
      const nowMs = Date.parse("2026-12-27T12:00:00.000Z");
      const spec = buildEmptyTimeBuckets("days", nowMs);
      const windowStartIso = new Date(spec.windowStartMs).toISOString();

      // A. Global views -> ClickHouse fast path
      const v1 = new Array<number>(spec.bucketCount).fill(0);
      await populateImpressionAndAttentionMetrics({
        dbClient: dbMock,
        metric: "views",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso,
        values: v1,
        counts: new Array<number>(spec.bucketCount).fill(0),
        trackEntityActivity: () => {},
      });
      expect(chPlatformSpy).toHaveBeenCalledTimes(1);
      expect(v1[findBucketIndexForTimestamp(spec, "2026-12-20T00:00:00.000Z")]).toBe(12500);
      expect(dbQueried).toHaveLength(0);

      // B. Single-user views -> user_monetization_daily rollup fast path
      const v2 = new Array<number>(spec.bucketCount).fill(0);
      await populateImpressionAndAttentionMetrics({
        dbClient: dbMock,
        metric: "user_views_single",
        entityId: "earner@paayh.com",
        entityLower: "earner@paayh.com",
        spec,
        windowStartIso,
        values: v2,
        counts: new Array<number>(spec.bucketCount).fill(0),
        trackEntityActivity: () => {},
      });
      expect(v2[findBucketIndexForTimestamp(spec, "2026-12-21T00:00:00.000Z")]).toBe(77);
      expect(dbQueried).toEqual(["user_monetization_daily"]);

      // C. Attention worth fallback uses 20s base (100 / 20 * 60 = 300) and calls markTruncated at 1000 rows
      const markTruncated = vi.fn();
      const v3 = new Array<number>(spec.bucketCount).fill(0);
      await populateImpressionAndAttentionMetrics({
        dbClient: dbMock,
        metric: "attention_worth_60s",
        entityId: null,
        entityLower: null,
        spec,
        windowStartIso,
        values: v3,
        counts: new Array<number>(spec.bucketCount).fill(0),
        trackEntityActivity: () => {},
        markTruncated,
      });
      expect(markTruncated).toHaveBeenCalledTimes(1);
      // earned=82 -> worth = 82 / 0.82 = 100; base focus = 20s -> rate per 60s = 300
      expect(v3[findBucketIndexForTimestamp(spec, "2026-12-25T10:00:00.000Z")]).toBeCloseTo(300, 1);
    });
  });

  describe("3. trafficRollupService truncation detection & true global denominator", () => {
    it("sets truncated: true & degraded: true when HSCAN stops early, refuses cache, and divides city sharePct by global total", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
      const today = "2026-12-27";
      const redisSetSpy = vi.fn(async () => "OK");

      const fakeRedis: any = {
        get: vi.fn(async () => null),
        set: redisSetSpy,
        hgetall: vi.fn(async (k: string) =>
          k === `traffic:daily:${today}` ? { pv: "1000", web: "1000", ios: "0", android: "0" } : {}
        ),
        pfcount: vi.fn(async () => 500),
        hscan: vi.fn(async (k: string, cursor: string) => {
          if (k === `traffic:geo:country:${today}`) return ["0", ["NG", "1000"]];
          if (k === `traffic:geo:city:${today}`) {
            // Never returns cursor "0" -> hits TRAFFIC_HSCAN_MAX_ITERATIONS and truncates!
            const nextCursor = String(Number(cursor) + 1);
            return [nextCursor, cursor === "0" ? ["NG|Lagos", "100"] : []];
          }
          return ["0", []];
        }),
      };

      const dbMock = {
        rpc: vi.fn(async () => ({
          data: { countries: [], cities: [] },
          error: null,
        })),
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

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: dbMock, supabaseReadOnly: dbMock }));
      vi.doMock("@/lib/clickhouse", () => ({
        getTrafficGeoRollupsFromClickHouse: vi.fn(async () => null),
      }));

      const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
      const res = await getAdminTrafficAnalytics(30, { fresh: true });
      expect(res.truncated).toBe(true);
      expect(res.degraded).toBe(true);
      // Lagos has 100 visits; true denominator is 1000 (NOT truncated slice sum 100 -> 100%!)
      expect(res.cities[0]).toEqual({
        countryCode: "NG",
        city: "Lagos",
        visits: 100,
        sharePct: 10,
      });
      expect(redisSetSpy).not.toHaveBeenCalled();
    });

    it("uses ClickHouse true global denominators when available", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));

      vi.doMock("@/lib/clickhouse", () => ({
        getTrafficGeoRollupsFromClickHouse: vi.fn(async () => ({
          countries: [{ country_code: "NG", visits: 200 }],
          cities: [{ country_code: "NG", city: "Lagos", visits: 100 }],
          totalCountryVisits: 1000,
          totalCityVisits: 500,
        })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => false,
      }));
      const dbMock = {
        rpc: vi.fn(),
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
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: dbMock, supabaseReadOnly: dbMock }));

      const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
      const res = await getAdminTrafficAnalytics(30, { fresh: true });
      expect(res.truncated).toBeUndefined();
      expect(res.degraded).toBeUndefined();
      expect(res.countries[0].sharePct).toBe(20); // 200 / 1000
      expect(res.cities[0].sharePct).toBe(20); // 100 / 500
    });
  });

  describe("4. Warm feed sentinel & 60d TTL consistency", () => {
    it("skips ad_impressions DB query when redisSeenHydrated is true and sets 60d sentinel on complete cold preload", async () => {
      const fromSpy = vi.fn(() => {
        const q: any = {
          select: () => q,
          eq: () => q,
          in: () => q,
          order: () => q,
          limit: async () => ({
            data: [{ ad_id: "ad-1", view_count: 1, today_view_count: 1, last_viewed_at: "2026-12-27T00:00:00Z" }],
            error: null,
          }),
        };
        return q;
      });
      const pipeOps: Array<unknown[]> = [];
      const fakeRedis: any = {
        pipeline: () => {
          const p: any = {
            hset: (...a: unknown[]) => { pipeOps.push(["hset", ...a]); return p; },
            expire: (...a: unknown[]) => { pipeOps.push(["expire", ...a]); return p; },
            set: (...a: unknown[]) => { pipeOps.push(["set", ...a]); return p; },
            exec: async () => [],
          };
          return p;
        },
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({ supabaseReadOnly: { from: fromSpy } }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => "u-uuid-1") }));
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));

      const { createImpressionDbVerifier } = await import("@/app/api/feed/feedCandidateResolver");

      // Warm user: skips DB completely
      const warmVerifier = createImpressionDbVerifier({
        emailKey: "warm@paayh.com",
        todayDate: "2026-12-27",
        lastViewedHashKey: "user:last_viewed:warm@paayh.com",
        lifetimeFreqMap: { "ad-1": "1" },
        userImpressionMap: new Map([["ad-1", { view_count: 1, today_view_count: 1, last_viewed_at: "2026-12-27T00:00:00Z" }]]),
        redisSeenHydrated: true,
      });
      await warmVerifier.verifyCandidateImpressionsFromDb(["ad-1", "ad-2"]);
      expect(fromSpy).not.toHaveBeenCalled();

      // Cold user (<1000 rows): sets seen:hydrated sentinel & 60d TTLs
      const coldVerifier = createImpressionDbVerifier({
        emailKey: "cold@paayh.com",
        todayDate: "2026-12-27",
        lastViewedHashKey: "user:last_viewed:cold@paayh.com",
        lifetimeFreqMap: {},
        userImpressionMap: new Map(),
        redisSeenHydrated: false,
      });
      await coldVerifier.preloadInitialUserImpressionsIfEmpty(false, true);
      expect(fromSpy).toHaveBeenCalledTimes(1);
      expect(pipeOps).toContainEqual(["set", "seen:hydrated:cold@paayh.com", "1", "EX", 86400 * 60]);
      expect(pipeOps).toContainEqual(["expire", "user:freq_lifetime:cold@paayh.com", 86400 * 60]);
      expect(pipeOps).toContainEqual(["expire", "user:last_viewed:cold@paayh.com", 86400 * 60]);
    });
  });

  describe("5. Deterministic buffer shard routing (read/write mathematical parity)", () => {
    it("matches Node and Edge FNV-1a shard routing identically across IDs and shard counts", () => {
      const sampleIds = Array.from({ length: 50 }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`);
      for (const shards of [1, 4, 16, 32]) {
        for (const id of sampleIds) {
          expect(computeBufferShardIndex(id, shards)).toBe(computeBufferShardIndexEdge(id, shards));
          expect(resolveBufferShardKey("buffer:{ad_impressions}", id, shards)).toBe(
            resolveBufferShardKeyEdge("buffer:{ad_impressions}", id, shards)
          );
          expect(resolveBufferShardKey("buffer:{highlight_impressions}", id, shards)).toBe(
            resolveBufferShardKeyEdge("buffer:{highlight_impressions}", id, shards)
          );
        }
      }
    });

    it("queries only legacy + exact shard (2 HMGET max per buffer vs 17 broadcast) at REDIS_BUFFER_SHARDS=16 with zero missed deltas", async () => {
      process.env.REDIS_BUFFER_SHARDS = "16";
      const adId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const hlId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

      const hashes = new Map<string, Map<string, string>>();
      const setHash = (key: string, field: string, val: string) => {
        if (!hashes.has(key)) hashes.set(key, new Map());
        hashes.get(key)!.set(field, val);
      };

      const impShardKey = resolveBufferShardKey("buffer:{ad_impressions}", adId);
      const clickShardKey = resolveBufferShardKey("buffer:{clicks_website}", adId);
      const hlShardKey = resolveBufferShardKey("buffer:{highlight_impressions}", hlId);
      // Put counts in BOTH legacy and routed shard to verify summing + zero loss
      setHash("buffer:{ad_impressions}", adId, "3");
      setHash(impShardKey, adId, "7");
      setHash("buffer:{clicks_website}", adId, "2");
      setHash(clickShardKey, adId, "4");
      setHash("buffer:{highlight_impressions}", hlId, "5");
      setHash(hlShardKey, hlId, "8");

      const hmgetKeys: string[] = [];
      const fakeRedis: any = {
        status: "ready",
        hmget: vi.fn(async (key: string, ...fields: string[]) => {
          hmgetKeys.push(key);
          const h = hashes.get(key);
          return fields.map((f) => h?.get(f) ?? null);
        }),
        pipeline: () => {
          const ops: Array<{ key: string; fields: string[] }> = [];
          const p: any = {
            hmget: (key: string, ...fields: string[]) => {
              hmgetKeys.push(key);
              ops.push({ key, fields });
              return p;
            },
            exec: async () => ops.map(({ key, fields }) => [null, fields.map((f) => hashes.get(key)?.get(f) ?? null)]),
          };
          return p;
        },
      };

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: vi.fn(), from: vi.fn() } }));

      const { getPendingHighlightImpressionDeltas } = await import("@/lib/impressions/highlightBuffer");
      const { getPendingImpressionDeltas, getGlobalPendingMetricsTotals } = await import(
        "@/lib/impressions/metricsOverlay"
      );

      // Highlight lookup: 2 keys max
      hmgetKeys.length = 0;
      const hlRes = await getPendingHighlightImpressionDeltas([hlId]);
      expect(hlRes[hlId]).toBe(13);
      expect(hmgetKeys).toHaveLength(2);
      expect(new Set(hmgetKeys)).toEqual(new Set(getBufferRoutedAndLegacyKeys("buffer:{highlight_impressions}", hlId)));

      // Ad impression lookup: 2 keys max
      hmgetKeys.length = 0;
      const impRes = await getPendingImpressionDeltas([adId], { includeL1: false });
      expect(impRes[adId]).toBe(10);
      expect(hmgetKeys).toHaveLength(2);

      // Targeted global totals: 13 buffers (imp + 11 clicks + hl) * 2 = 26 HMGET calls max (NOT 13 * 17 = 221!)
      hmgetKeys.length = 0;
      const totals = await getGlobalPendingMetricsTotals({ adIds: [adId], highlightIds: [hlId] });
      expect(totals.pendingImpressions).toBe(10);
      expect(totals.pendingClicksByType.website).toBe(6);
      expect(totals.pendingHighlightImpressions).toBe(13);
      expect(hmgetKeys).toHaveLength(26);
    });
  });

  describe("6. Sharded bookmarkBuffers with rolling-deploy legacy drain", () => {
    it("writes to deterministic shard and drains BOTH legacy unsharded and all s0..s3 shards", async () => {
      process.env.REDIS_BUFFER_SHARDS = "4";
      const ad1 = "bm-ad-alpha";
      const email1 = "reader@paayh.com";
      const hashes = new Map<string, Map<string, string>>();
      const getHash = (k: string) => {
        if (!hashes.has(k)) hashes.set(k, new Map());
        return hashes.get(k)!;
      };
      // Seed legacy unsharded entries (pre-rollout in-flight data)
      getHash("buffer:{ad_bookmark_deltas}").set("legacy-ad", "2");
      getHash("buffer:{bookmark_last_viewed}").set("legacy@paayh.com", "2026-12-27T01:00:00.000Z");

      const appliedDeltas: Array<{ id: string; delta: number }> = [];
      const appliedViews: Array<{ email: string; ts: string }> = [];

      const fakeRedis: any = {
        status: "ready",
        hincrby: vi.fn(async (k: string, f: string, d: number) => {
          const cur = Number(getHash(k).get(f) || 0) + d;
          getHash(k).set(f, String(cur));
          return cur;
        }),
        hset: vi.fn(async (k: string, f: string, v: string) => {
          getHash(k).set(f, v);
          return 1;
        }),
        hget: vi.fn(async (k: string, f: string) => getHash(k).get(f) ?? null),
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async (k: string) => {
          hashes.delete(k);
          return 1;
        }),
        hdel: vi.fn(async (k: string, ...fs: string[]) => {
          const h = hashes.get(k);
          if (h) fs.forEach((f) => h.delete(f));
          return fs.length;
        }),
        srem: vi.fn(async () => 1),
        smembers: vi.fn(async () => []),
        srandmember: vi.fn(async () => []),
        hmget: vi.fn(async (k: string, ...fs: string[]) => fs.map((f) => hashes.get(k)?.get(f) ?? null)),
        pipeline: () => {
          const ops: Array<{ k: string; fs: string[] }> = [];
          const p: any = {
            hmget: (k: string, ...fs: string[]) => { ops.push({ k, fs }); return p; },
            exec: async () => ops.map(({ k, fs }) => [null, fs.map((f) => hashes.get(k)?.get(f) ?? null)]),
          };
          return p;
        },
        eval: vi.fn(async (script: string, _numKeys: number, src: string, dst: string) => {
          if (script.includes("RENAME")) {
            const h = hashes.get(src);
            if (!h || h.size === 0) return [];
            hashes.set(dst, new Map(h));
            hashes.delete(src);
            const pairs: string[] = [];
            for (const [f, v] of h.entries()) pairs.push(f, v);
            return pairs;
          }
          return true;
        }),
      };

      const rpcMock = vi.fn(async (name: string, args: Record<string, any>) => {
        if (name === "apply_ad_bookmark_count_deltas_batch") {
          args.p_ad_ids.forEach((id: string, i: number) =>
            appliedDeltas.push({ id, delta: args.p_deltas[i] })
          );
          return { data: args.p_ad_ids.length, error: null };
        }
        if (name === "flush_bookmark_last_viewed_batch") {
          args.p_emails.forEach((em: string, i: number) =>
            appliedViews.push({ email: em, ts: args.p_viewed_at[i] })
          );
          return { data: args.p_emails.length, error: null };
        }
        return { data: null, error: null };
      });

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcMock } }));
      vi.doMock("@/lib/ads/impressionFlushWorker", () => ({
        recoverOrphanedProcessingKeys: vi.fn(async () => 0),
      }));

      const bm = await import("@/lib/bookmarks/bookmarkBuffers");
      await bm.bufferAdBookmarkCountDelta(ad1, 1);
      await bm.bufferUserBookmarkLastViewed(email1, "2026-12-27T02:00:00.000Z");

      const expectedDeltaShard = resolveBufferShardKey(bm.REDIS_KEY_BOOKMARK_DELTAS, ad1, 4);
      const expectedViewShard = resolveBufferShardKey(bm.REDIS_KEY_BOOKMARK_LAST_VIEWED, email1, 4);
      expect(expectedDeltaShard).not.toBe(bm.REDIS_KEY_BOOKMARK_DELTAS);
      expect(hashes.get(expectedDeltaShard)?.get(ad1)).toBe("1");
      expect(hashes.get(expectedViewShard)?.get(email1)).toBe("2026-12-27T02:00:00.000Z");

      // Read combines legacy + routed shard
      expect((await bm.getPendingBookmarkCountDeltas([ad1, "legacy-ad"]))).toEqual({
        [ad1]: 1,
        "legacy-ad": 2,
      });

      // Flush drains BOTH legacy and all shards
      const flushed = await bm.flushBookmarkStateBuffersToDB();
      expect(flushed.flushedCounts).toBe(2);
      expect(flushed.flushedViews).toBe(2);
      expect(appliedDeltas).toEqual(
        expect.arrayContaining([
          { id: "legacy-ad", delta: 2 },
          { id: ad1, delta: 1 },
        ])
      );
      expect(appliedViews).toEqual(
        expect.arrayContaining([
          { email: "legacy@paayh.com", ts: "2026-12-27T01:00:00.000Z" },
          { email: email1, ts: "2026-12-27T02:00:00.000Z" },
        ])
      );
    });
  });

  describe("7. getDbSessionsRevokedAtMs L1 TTL cache & singleflight", () => {
    it("deduplicates concurrent Redis-outage revocation checks into 1 DB query and clears L1 on local revoke", async () => {
      let queryCount = 0;
      let revokedAtIso: string | null = null;
      let releaseQuery!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseQuery = resolve;
      });

      const dbMock = {
        from: () => {
          const q: any = {
            select: () => q,
            eq: () => q,
            maybeSingle: async () => {
              queryCount += 1;
              if (queryCount === 1) await gate;
              return { data: { sessions_revoked_at: revokedAtIso }, error: null };
            },
          };
          return q;
        },
      };

      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => { throw new Error("redis down"); }) },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: dbMock, supabaseReadOnly: dbMock }));

      const { isSessionRevokedByLogout, revokeUserTokensLocally } = await import("@/lib/authHelper");
      const nowMs = Date.now();
      const pending = Array.from({ length: 8 }, () => isSessionRevokedByLogout("u@paayh.com", nowMs));
      await Promise.resolve();
      releaseQuery();
      const results = await Promise.all(pending);
      expect(results.every((r) => r === false)).toBe(true);
      expect(queryCount).toBe(1);

      // Subsequent call hits 8s L1 cache
      expect(await isSessionRevokedByLogout("u@paayh.com", nowMs)).toBe(false);
      expect(queryCount).toBe(1);

      // Logout clears L1 immediately -> sees new sessions_revoked_at on next call
      revokedAtIso = new Date(nowMs + 5000).toISOString();
      revokeUserTokensLocally("u@paayh.com");
      expect(await isSessionRevokedByLogout("u@paayh.com", nowMs)).toBe(true);
      expect(queryCount).toBe(2);
    });
  });

  describe("8. CompactBloomFilter feature flag & SQL / ClickHouse static invariants", () => {
    it("defaults Bloom pre-filter off (returns true for exactness) and gates on USE_SEEN_BLOOM_FILTER=true", () => {
      const bf = CompactBloomFilter.forCapacity(100, 0.01);
      bf.add("ad-seen-1");
      expect(buildSeenBloomFilterKey(" User@Paayh.com ")).toBe("seen:bloom:user@paayh.com");
      expect(isSeenBloomFilterEnabled({})).toBe(false);
      expect(mightHaveSeenAdWithBloomFallback(bf, "ad-unseen-2", {})).toBe(true);
      expect(mightHaveSeenAdWithBloomFallback(bf, "ad-unseen-2", { USE_SEEN_BLOOM_FILTER: "true" })).toBe(false);
      expect(mightHaveSeenAdWithBloomFallback(bf, "ad-seen-1", { USE_SEEN_BLOOM_FILTER: "true" })).toBe(true);
    });

    it("enforces SQL migration hygiene and non-transactional CONCURRENTLY rules for Step 10 migrations", () => {
      const txSql = readRepoFile("supabase/migrations/20261227190000_incremental_stats_and_downlines_step10.sql");
      const txCode = stripSqlComments(txSql);
      expect(txCode).not.toMatch(/\bILIKE\b/i);
      expect(txCode).not.toMatch(/\bCONCURRENTLY\b/i);
      expect(txCode).toContain("CREATE TABLE IF NOT EXISTS public.deactivated_downline_jobs");
      expect(txCode).toContain("drain_deactivated_downlines_batch");
      expect(txCode).toContain("du.rejoined_at IS NULL");
      expect(txCode).toContain("GRANT EXECUTE ON FUNCTION public.drain_deactivated_downlines_batch(INT, INT) TO service_role;");
      expect(txCode).toContain("GRANT EXECUTE ON FUNCTION public.enqueue_deactivated_downline_job(TEXT, TEXT) TO service_role;");
      expect(txCode).toContain("GRANT EXECUTE ON FUNCTION public.get_admin_campaign_aggregates() TO service_role;");
      expect(txCode).toContain("GRANT EXECUTE ON FUNCTION public.refresh_platform_stats_rollup() TO service_role;");
      expect(txCode).toContain("GRANT EXECUTE ON FUNCTION public.get_admin_overview_stats() TO service_role;");

      const idxSql = readRepoFile("supabase/migrations/20261227190100_trimmed_email_and_cleanup_indexes_step10.sql");
      const idxCode = stripSqlComments(idxSql);
      expect(idxCode).not.toMatch(/\bBEGIN\s*;/i);
      expect(idxCode).not.toMatch(/\bCOMMIT\s*;/i);
      expect(idxCode).not.toMatch(/\bDO\s+\$\$/i);
      expect(idxCode).toContain("idx_payments_lower_trim_user_email");
      expect(idxCode).toContain("idx_ad_bookmarks_lower_trim_user_email");
      expect(idxCode).toContain("idx_ad_cta_clicks_lower_trim_user_email");
      expect(idxCode).toContain("idx_notifications_lower_trim_user_email");
      expect(idxCode).toContain("idx_user_sessions_lower_trim_user_email");
      expect(idxCode).toContain("idx_addsactive_lower_trim_user_email");
      expect(idxCode).toContain("idx_newsactive_interest_trgm");
      expect(idxCode).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_newsactive_interest;");

      const chBlueprint = stripSqlComments(
        readRepoFile("scripts/clickhouse/008_hll_scale_and_gdpr_cdc_blueprint.sql")
      );
      expect(chBlueprint.trim()).toBe(""); // 100% safely commented blueprint DDL
      const chRaw = readRepoFile("scripts/clickhouse/008_hll_scale_and_gdpr_cdc_blueprint.sql");
      expect(chRaw).toContain("uniqStateIf");
      expect(chRaw).toContain("supabase_cdc");
    });

    it("deduplicates overlapping addsactive/completed_ads rows in admin/stats fallback", async () => {
      const dbMock = {
        rpc: vi.fn(async (name: string) =>
          name === "get_admin_overview_stats"
            ? { data: { totalUsers: 5, source: "rollup" }, error: null }
            : { data: null, error: { message: "timeout" } }
        ),
        from: (table: string) => {
          const b: any = {
            select: () => b,
            limit: async () => ({
              data:
                table === "addsactive"
                  ? [{ id: "shared-1", impression_count: 10, total_cost: 500, boosted_amount: 0, is_admin_post: false, clicks_website: 2 }]
                  : table === "completed_ads"
                  ? [
                      { id: "shared-1", impression_count: 10, total_cost: 500, boosted_amount: 0, is_admin_post: false, clicks_website: 2 },
                      { id: "only-comp-2", impression_count: 4, total_cost: 200, boosted_amount: 0, is_admin_post: false, clicks_website: 1 },
                    ]
                  : [],
              error: null,
            }),
          };
          return b;
        },
      };

      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), hscan: vi.fn(async () => ["0", []]) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: dbMock, supabaseReadOnly: dbMock }));
      vi.doMock("@/lib/payment/platformFeeService", () => ({
        getPaayhPlatformFeeSummary: vi.fn(async () => null),
      }));

      const { GET } = await import("@/app/api/admin/stats/route");
      const json = await (await GET(new NextRequest("http://localhost/api/admin/stats"))).json();
      expect(json.totalViews).toBe(14); // 10 + 4 (NOT 24!)
      expect(json.totalCtaClicks).toBe(3); // 2 + 1 (NOT 5!)
      expect(json.totalAdSpend).toBe(700); // 500 + 200 (NOT 1200!)
      expect(json.metricsDegraded).toBe(true);
    });

    it("filters advertiser news queries by payment_status='paid' and degrades on news error", async () => {
      const newsFilters: Array<{ col: string; val: unknown }> = [];
      let newsShouldError = false;
      const dbMock = {
        from: (table: string) => {
          const q: any = {
            select: () => q,
            eq: (col: string, val: unknown) => {
              if (table === "news") newsFilters.push({ col, val });
              return q;
            },
            gte: () => q,
            order: () => q,
            limit: async () =>
              table === "news" && newsShouldError
                ? { data: null, error: { message: "news timeout" } }
                : { data: [], error: null },
          };
          return q;
        },
      };

      const { buildEmptyTimeBuckets } = await import("@/lib/admin/adminTimeseriesDefs");
      const { populateCampaignSpendAndHighlightMetrics } = await import(
        "@/app/api/admin/timeseries/campaignMetrics"
      );
      const spec = buildEmptyTimeBuckets("days", Date.parse("2026-12-27T12:00:00.000Z"));
      const markDegraded = vi.fn();

      newsShouldError = true;
      await populateCampaignSpendAndHighlightMetrics({
        dbClient: dbMock,
        metric: "advertiser_spend",
        entityId: "adv@paayh.com",
        entityLower: "adv@paayh.com",
        spec,
        windowStartIso: new Date(spec.windowStartMs).toISOString(),
        values: new Array<number>(spec.bucketCount).fill(0),
        counts: new Array<number>(spec.bucketCount).fill(0),
        trackEntityActivity: () => {},
        markDegraded,
      });
      expect(newsFilters).toContainEqual({ col: "payment_status", val: "paid" });
      expect(markDegraded).toHaveBeenCalledTimes(1);

      newsFilters.length = 0;
      markDegraded.mockClear();
      await populateCampaignSpendAndHighlightMetrics({
        dbClient: dbMock,
        metric: "advertiser_highlights_count",
        entityId: "adv@paayh.com",
        entityLower: "adv@paayh.com",
        spec,
        windowStartIso: new Date(spec.windowStartMs).toISOString(),
        values: new Array<number>(spec.bucketCount).fill(0),
        counts: new Array<number>(spec.bucketCount).fill(0),
        trackEntityActivity: () => {},
        markDegraded,
      });
      expect(newsFilters).toContainEqual({ col: "payment_status", val: "paid" });
      expect(markDegraded).toHaveBeenCalledTimes(1);
    });

    it("falls through to ad_impressions when user_monetization_daily rows have zero clicks_count", async () => {
      vi.doMock("@/lib/clickhouse", () => ({
        getPlatformDailyImpressionSeriesFromClickHouse: vi.fn(async () => null),
      }));
      const queriedTables: string[] = [];
      const dbMock = {
        from: (table: string) => {
          queriedTables.push(table);
          const q: any = {
            select: () => q,
            eq: () => q,
            gte: () => q,
            order: () => q,
            limit: async () => {
              if (table === "user_monetization_daily") {
                return {
                  data: [{ user_email: "u@paayh.com", day_date: "2026-12-25", clicks_count: 0, time_spent_seconds: 0, amount_earned_ngn: 0 }],
                  error: null,
                };
              }
              if (table === "ad_impressions") {
                return {
                  data: [{ ad_id: "ad-1", user_email: "u@paayh.com", view_count: 9, last_viewed_at: "2026-12-25T12:00:00.000Z" }],
                  error: null,
                };
              }
              return { data: [], error: null };
            },
          };
          return q;
        },
      };
      const { buildEmptyTimeBuckets, findBucketIndexForTimestamp } = await import(
        "@/lib/admin/adminTimeseriesDefs"
      );
      const { populateImpressionAndAttentionMetrics } = await import(
        "@/app/api/admin/timeseries/impressionMetrics"
      );
      const spec = buildEmptyTimeBuckets("days", Date.parse("2026-12-27T12:00:00.000Z"));
      const values = new Array<number>(spec.bucketCount).fill(0);
      await populateImpressionAndAttentionMetrics({
        dbClient: dbMock,
        metric: "user_views_single",
        entityId: "u@paayh.com",
        entityLower: "u@paayh.com",
        spec,
        windowStartIso: new Date(spec.windowStartMs).toISOString(),
        values,
        counts: new Array<number>(spec.bucketCount).fill(0),
        trackEntityActivity: () => {},
      });
      expect(queriedTables).toEqual(["user_monetization_daily", "ad_impressions"]);
      expect(values[findBucketIndexForTimestamp(spec, "2026-12-25T12:00:00.000Z")]).toBe(9);
    });

    it("trafficRollupService marks degraded & skips cache when Redis HSCAN fails on iteration 1 and uses ClickHouse for 90D completed months", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
      const redisSetSpy = vi.fn(async () => "OK");
      const fakeRedis: any = {
        get: vi.fn(async () => null),
        set: redisSetSpy,
        hgetall: vi.fn(async () => ({})),
        pfcount: vi.fn(async () => 0),
        hscan: vi.fn(async () => null),
      };
      const chSpy = vi.fn(async () => ({
        countries: [{ country_code: "NG", visits: 100 }],
        cities: [{ country_code: "NG", city: "Lagos", visits: 40 }],
        totalCountryVisits: 200,
        totalCityVisits: 80,
      }));
      const monthlyQueried: string[] = [];
      const dbMock = {
        rpc: vi.fn(async () => ({ data: { countries: [], cities: [] }, error: null })),
        from: (t: string) => {
          monthlyQueried.push(t);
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

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: dbMock, supabaseReadOnly: dbMock }));
      vi.doMock("@/lib/clickhouse", () => ({ getTrafficGeoRollupsFromClickHouse: chSpy }));

      const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
      const res = await getAdminTrafficAnalytics(90, { fresh: true });
      expect(res.degraded).toBe(true);
      expect(redisSetSpy).not.toHaveBeenCalled();
      expect(monthlyQueried).not.toContain("traffic_geo_monthly");
      expect(chSpy).toHaveBeenCalled();
    });

    it("enforces consistent 60d TTLs on seen:ads / user:freq_lifetime / user:last_viewed across Web & Edge writers and fixed downline drainer SQL", () => {
      const filesToCheck = [
        "lib/earn/redisSync.ts",
        "lib/earn/mutualHandler.ts",
        "app/api/seen/route.ts",
        "supabase/functions/campaigns-action/engagementHelpers.ts",
        "supabase/functions/campaigns-action/engagementSeenClick.ts",
        "supabase/functions/campaigns-action/engagementPollVote.ts",
        "supabase/functions/earn-payout/claimProcessor.ts",
        "supabase/functions/earn-payout/engagementActions.ts",
      ];
      for (const rel of filesToCheck) {
        const src = readRepoFile(rel);
        expect(src, `${rel} must not shrink seen:ads/freq_lifetime/last_viewed to 1d or 30d`).not.toMatch(
          /(seen:ads:|user:freq_lifetime:|user:last_viewed:)[^\n;]*(?:86400\s*\*\s*30|,\s*86400\s*[\)\]])/
        );
      }
      const txCode = stripSqlComments(
        readRepoFile("supabase/migrations/20261227190000_incremental_stats_and_downlines_step10.sql")
      );
      expect(txCode).toContain("v_unlink_code_lower_cnt >= v_batch_size");
      expect(txCode).toContain("batches_processed");
      expect(txCode).toContain("'totalCountryVisits'");
      expect(txCode).toContain("'totalCityVisits'");
      expect(txCode).toContain("attempts = 0");
      for (const rel of [
        "lib/admin/adminUserSecurityActions.ts",
        "lib/cron/databaseCleanupTasks.ts",
        "supabase/functions/user-action/deactivation.ts",
      ]) {
        expect(readRepoFile(rel)).toContain("p_referral_code:");
      }
    });
  });
});
