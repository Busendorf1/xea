import fs from "node:fs";
import path from "node:path";
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const ROOT = process.cwd();
const MOBILE_ROOT = "C:\\Users\\USER\\Desktop\\xea-mobile";

function mountTestHook<TProps, TResult>(
  hookFn: (props: TProps) => TResult,
  initialProps: TProps
) {
  const internals = (React as any)
    .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots: any[] = [];
  const pendingEffects: Array<() => void> = [];
  let props = initialProps;
  let result!: TResult;

  const makeDispatcher = () => {
    let idx = 0;
    return {
      useState: (init: any) => {
        const i = idx++;
        if (!(i in slots)) slots[i] = typeof init === "function" ? init() : init;
        return [
          slots[i],
          (upd: any) => {
            slots[i] = typeof upd === "function" ? upd(slots[i]) : upd;
          },
        ];
      },
      useReducer: (reducer: any, init: any, initArg: any) => {
        const i = idx++;
        if (!(i in slots)) slots[i] = initArg !== undefined ? initArg(init) : init;
        return [
          slots[i],
          (action: any) => {
            slots[i] = reducer(slots[i], action);
          },
        ];
      },
      useRef: (init: any) => {
        const i = idx++;
        if (!(i in slots)) slots[i] = { current: init };
        return slots[i];
      },
      useEffect: (fn: () => any, deps?: any[]) => {
        const i = idx++;
        const prev = slots[i];
        const changed =
          !prev ||
          !deps ||
          !prev.deps ||
          deps.length !== prev.deps.length ||
          deps.some((d: any, k: number) => !Object.is(d, prev.deps[k]));
        if (changed) {
          pendingEffects.push(() => {
            prev?.cleanup?.();
            const cleanup = fn();
            slots[i] = {
              deps,
              cleanup: typeof cleanup === "function" ? cleanup : undefined,
              isEffect: true,
            };
          });
        }
      },
      useLayoutEffect: () => {},
      useInsertionEffect: () => {},
      useMemo: (fn: () => any, deps?: any[]) => {
        const i = idx++;
        const prev = slots[i];
        const changed =
          !prev ||
          !deps ||
          !prev.deps ||
          deps.length !== prev.deps.length ||
          deps.some((d: any, k: number) => !Object.is(d, prev.deps[k]));
        if (changed) slots[i] = { val: fn(), deps };
        return slots[i].val;
      },
      useCallback: (fn: any, deps?: any[]) => {
        const i = idx++;
        const prev = slots[i];
        const changed =
          !prev ||
          !deps ||
          !prev.deps ||
          deps.length !== prev.deps.length ||
          deps.some((d: any, k: number) => !Object.is(d, prev.deps[k]));
        if (changed) slots[i] = { fn, deps };
        return slots[i].fn;
      },
    };
  };

  const render = (nextProps?: TProps) => {
    if (nextProps !== undefined) props = nextProps;
    const prevDispatcher = internals.H;
    internals.H = makeDispatcher();
    try {
      result = hookFn(props);
    } finally {
      internals.H = prevDispatcher;
    }
    while (pendingEffects.length > 0) {
      pendingEffects.shift()!();
    }
    return result;
  };

  const unmount = () => {
    for (const s of slots) {
      if (s?.isEffect && typeof s.cleanup === "function") {
        s.cleanup();
      }
    }
  };

  render();
  return {
    get current() {
      return result;
    },
    rerender: render,
    unmount,
  };
}

describe("Recommendation #10 (P1 #2): Eliminate My Ads cache-HIT storm, forced polling, viral invalidation, and dead campaigns_realtime", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  describe("1. GET /api/campaigns V3 cache HIT — ZERO ClickHouse FINAL / Postgres / restriction DB calls", () => {
    it("caches V3 snapshot on MISS, then on HIT skips ClickHouse FINAL, ad_daily_stats/RPC, ad_bookmarks COUNT(*), and getBookmarkRestrictionStatus while still overlaying live Redis deltas and returning 304", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-25T10:00:01.000Z"));
      vi.stubEnv("EARN_TOKEN_SECRET", "test-secret-for-send-token-rec10");

      const redisHashes = new Map<string, Map<string, string>>();
      const getHash = (key: string) => {
        let h = redisHashes.get(key);
        if (!h) {
          h = new Map<string, string>();
          redisHashes.set(key, h);
        }
        return h;
      };

      const mockRedis = {
        status: "ready",
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
        hmget: vi.fn(async (key: string, ...fields: string[]) => {
          const h = redisHashes.get(key);
          return fields.map((f) => h?.get(f) ?? null);
        }),
        pipeline: vi.fn(() => {
          const ops: Array<() => unknown> = [];
          const pipe: any = {
            hmget(key: string, ...fields: string[]) {
              ops.push(() => {
                const h = redisHashes.get(key);
                return fields.map((f) => h?.get(f) ?? null);
              });
              return pipe;
            },
            exec: vi.fn(async () => ops.map((fn) => [null, fn()])),
          };
          return pipe;
        }),
      };

      const cachedStore = new Map<string, any>();
      const adId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const hlId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const yesterdayUtc = "2026-12-24";

      const chSpy = vi.fn(async () => ({ [adId]: 25 }));
      const restrictionSpy = vi.fn(async () => ({
        restricted: false,
        permanent: false,
        restrictedUntil: null,
        reason: null,
      }));
      const rpcSpy = vi.fn(async (fn: string) => {
        if (fn === "get_campaign_daily_stats_buckets") {
          return {
            data: [
              {
                ad_id: adId,
                day: yesterdayUtc,
                views: 10,
                mutual_views: 1,
                clicks: 2,
                clicks_share: 0,
              },
            ],
            error: null,
          };
        }
        if (fn === "get_campaign_moderation_counts") {
          return { data: { reportsMap: {}, dismissalsMap: {} }, error: null };
        }
        return { data: null, error: null };
      });
      const fromSpy = vi.fn((table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          is: vi.fn(() => chain),
          in: vi.fn(() => chain),
          gte: vi.fn(() => chain),
          order: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          then: (resolve: (val: any) => void) => {
            if (table === "addsactive") {
              return resolve({
                data: [
                  {
                    id: adId,
                    user_email: "adv@paayh.com",
                    impressions: 500,
                    impression_count: 20,
                    daily_impression_count: 5,
                    last_reset_date: "2026-12-25",
                    clicks_whatsapp: 1,
                    total_cost: 1000,
                    bookmark_count: 3,
                    fraud_intercepted_count: 1,
                  },
                ],
                error: null,
              });
            }
            if (table === "newsactive") {
              return resolve({
                data: [{ id: hlId, user_email: "adv@paayh.com", impression_count: 4 }],
                error: null,
              });
            }
            if (table === "blocked_advertisers") {
              return resolve({ count: 0, error: null });
            }
            if (table === "ad_bookmarks") {
              return resolve({ count: 99, error: null });
            }
            return resolve({ data: [], error: null });
          },
        };
        return chain;
      });

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        getCampaignDeliveryCounts: chSpy,
      }));
      vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
        getBookmarkRestrictionStatus: restrictionSpy,
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com"),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/services/cleanupService", () => ({
        cleanupExpiredApprovedCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/services/cronOrchestrator", () => ({
        triggerSelfHealingJobsIfDue: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedUserCampaigns: vi.fn(async (email: string) => cachedStore.get(email) ?? null),
        setCachedUserCampaigns: vi.fn(async (email: string, val: any) => {
          cachedStore.set(email, val);
        }),
        invalidateCachedUserCampaigns: vi.fn(async (email: string) => {
          cachedStore.delete(email);
        }),
        evictAdFromL1FeedCaches: vi.fn(),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: fromSpy },
        supabaseReadOnly: { rpc: rpcSpy, from: fromSpy },
      }));

      const { GET } = await import("@/app/api/campaigns/route");

      // 1. MISS populates V3 snapshot cache
      const missRes = await GET(new NextRequest("http://localhost:3000/api/campaigns"));
      expect(missRes.status).toBe(200);
      expect(missRes.headers.get("x-cache")).toBe("MISS");
      const missJson = await missRes.json();
      expect(missJson.adsActive[0].bookmark_send_token).toMatch(/^v2\./);
      expect(cachedStore.get("adv@paayh.com")?.__rawCampaignCacheV3).toBe(true);
      expect(chSpy).toHaveBeenCalledTimes(1);
      expect(restrictionSpy).toHaveBeenCalledTimes(1);
      expect(rpcSpy).toHaveBeenCalledWith("get_campaign_daily_stats_buckets", expect.any(Object));
      const etag1 = missRes.headers.get("etag");
      expect(etag1).toMatch(/^W\/"[a-f0-9]+"$/);

      // Clear spies before HIT checks
      chSpy.mockClear();
      restrictionSpy.mockClear();
      rpcSpy.mockClear();
      fromSpy.mockClear();

      // 2. Advance 2 seconds (bookmark_send_token expSec changes!) — HIT MUST return 304 and do ZERO DB/ClickHouse/restriction calls
      vi.setSystemTime(new Date("2026-12-25T10:00:03.000Z"));
      const hit304Res = await GET(
        new NextRequest("http://localhost:3000/api/campaigns", {
          headers: { "if-none-match": etag1! },
        })
      );
      expect(hit304Res.status).toBe(304);
      expect(hit304Res.headers.get("x-cache")).toBe("HIT");
      expect(chSpy).not.toHaveBeenCalled();
      expect(restrictionSpy).not.toHaveBeenCalled();
      expect(rpcSpy).not.toHaveBeenCalled();
      expect(fromSpy).not.toHaveBeenCalled();

      // 3. Add live unflushed Redis deltas — HIT MUST reflect them immediately with ZERO DB/ClickHouse/restriction calls
      getHash("buffer:{ad_impressions}").set(adId, "7");
      getHash("buffer:{clicks_whatsapp}").set(adId, "2");
      getHash("buffer:{ad_bookmark_deltas}").set(adId, "4");
      getHash("fraud:{intercepted}:buffer:v1").set(adId, "3");
      getHash("buffer:{highlight_impressions}").set(hlId, "5");

      const hitLiveRes = await GET(
        new NextRequest("http://localhost:3000/api/campaigns", {
          headers: { "if-none-match": etag1! },
        })
      );
      expect(hitLiveRes.status).toBe(200);
      expect(hitLiveRes.headers.get("x-cache")).toBe("HIT");
      expect(chSpy).not.toHaveBeenCalled();
      expect(restrictionSpy).not.toHaveBeenCalled();
      expect(rpcSpy).not.toHaveBeenCalled();
      expect(fromSpy).not.toHaveBeenCalled();

      const liveJson = await hitLiveRes.json();
      expect(liveJson.adsActive[0].impression_count).toBe(27);
      expect(liveJson.adsActive[0].clicks_whatsapp).toBe(3);
      expect(liveJson.adsActive[0].total_clicks).toBe(3);
      expect(liveJson.adsActive[0].bookmark_count).toBe(7); // 3 base + 4 Redis delta
      expect(liveJson.adsActive[0].fraud_intercepted_count).toBe(4);
      expect(liveJson.highlightsActive[0].impression_count).toBe(9);
      const yestPoint = liveJson.analyticsSeries.find((p: any) => p.date === yesterdayUtc);
      const todayPoint = liveJson.analyticsSeries.find((p: any) => p.date === "2026-12-25");
      expect(yestPoint).toEqual({ date: yesterdayUtc, views: 11, clicks: 2, ctr: 18.18 });
      expect(todayPoint.views).toBe(12); // 5 daily_impression_count + 7 pending delta
      expect(todayPoint.clicks).toBe(2); // 2 pending clicks
      expect(liveJson.analyticsSummary.totalViews).toBe(27); // max(27, cached chViews=25)
      expect(liveJson.analyticsSummary.totalClicks).toBe(3);
      const etag2 = hitLiveRes.headers.get("etag");
      expect(etag2).not.toBe(etag1);

      // 4. Multi-value comma-separated If-None-Match also returns 304 on HIT
      const multiEtagRes = await GET(
        new NextRequest("http://localhost:3000/api/campaigns", {
          headers: { "if-none-match": `W/"0000000000000000", ${etag2}` },
        })
      );
      expect(multiEtagRes.status).toBe(304);
      expect(multiEtagRes.headers.get("x-cache")).toBe("HIT");

      // 5. After 6 minutes (>5m token bucket) with unchanged metrics, ETag rotates so client refreshes send token
      vi.setSystemTime(new Date("2026-12-25T10:06:03.000Z"));
      const rotatedRes = await GET(
        new NextRequest("http://localhost:3000/api/campaigns", {
          headers: { "if-none-match": etag2! },
        })
      );
      expect(rotatedRes.status).toBe(200);
      expect(rotatedRes.headers.get("etag")).not.toBe(etag2);
      expect(chSpy).not.toHaveBeenCalled();
      expect(fromSpy).not.toHaveBeenCalled();

      // 6. Verify single-fetch Redis delta snapshot (no 3x duplicate HMGET for queue + active + analytics)
      mockRedis.hmget.mockClear();
      const singleFetchRes = await GET(new NextRequest("http://localhost:3000/api/campaigns"));
      expect(singleFetchRes.status).toBe(200);
      const hmgetKeys = mockRedis.hmget.mock.calls.map((c: any[]) => c[0]);
      // Each non-pipelined delta hash should be read at most ONCE per request
      expect(hmgetKeys.filter((k: string) => k === "buffer:{ad_impressions}").length).toBe(1);
      expect(hmgetKeys.filter((k: string) => k === "buffer:{ad_mutual_impressions}").length).toBe(1);
      expect(hmgetKeys.filter((k: string) => k === "buffer:{ad_bookmark_deltas}").length).toBe(1);
      expect(hmgetKeys.filter((k: string) => k === "fraud:{intercepted}:buffer:v1").length).toBe(1);
    });

    it("caps cold-load ad_bookmarks COUNT(*) fallback at 10 total across adsActive + adsQueue", async () => {
      let bookmarkQueryCount = 0;
      const fromSpy = vi.fn((table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          is: vi.fn(() => chain),
          in: vi.fn(() => chain),
          gte: vi.fn(() => chain),
          order: vi.fn(() => chain),
          limit: vi.fn(() => chain),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          then: (resolve: (val: any) => void) => {
            if (table === "adds") {
              return resolve({
                data: Array.from({ length: 8 }, (_, i) => ({
                  id: `10000000-0000-4000-8000-00000000000${i}`,
                  user_email: "adv@paayh.com",
                  impressions: 100,
                  impression_count: 1,
                })),
                error: null,
              });
            }
            if (table === "addsactive") {
              return resolve({
                data: Array.from({ length: 8 }, (_, i) => ({
                  id: `20000000-0000-4000-8000-00000000000${i}`,
                  user_email: "adv@paayh.com",
                  impressions: 100,
                  impression_count: 2,
                })),
                error: null,
              });
            }
            if (table === "ad_bookmarks") {
              bookmarkQueryCount += 1;
              return resolve({ count: 1, error: null });
            }
            if (table === "blocked_advertisers") {
              return resolve({ count: 0, error: null });
            }
            return resolve({ data: [], error: null });
          },
        };
        return chain;
      });

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          hmget: vi.fn(async (_k: string, ...ids: string[]) => ids.map(() => null)),
        },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        getCampaignDeliveryCounts: vi.fn(async () => ({})),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
        getBookmarkRestrictionStatus: vi.fn(async () => ({
          restricted: false,
          permanent: false,
          restrictedUntil: null,
          reason: null,
        })),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com"),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/services/cleanupService", () => ({
        cleanupExpiredApprovedCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/services/cronOrchestrator", () => ({
        triggerSelfHealingJobsIfDue: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedUserCampaigns: vi.fn(async () => null),
        setCachedUserCampaigns: vi.fn(async () => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        evictAdFromL1FeedCaches: vi.fn(),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(async () => ({ data: [], error: null })), from: fromSpy },
        supabaseReadOnly: { rpc: vi.fn(async () => ({ data: [], error: null })), from: fromSpy },
      }));

      const { resetBookmarkGuardsForTest } = await import("@/lib/bookmarks/bookmarkCostGuard");
      resetBookmarkGuardsForTest();
      const { GET } = await import("@/app/api/campaigns/route");
      const res = await GET(new NextRequest("http://localhost:3000/api/campaigns"));
      expect(res.status).toBe(200);
      expect(bookmarkQueryCount).toBe(10); // Strictly 10 total across active + queue, NOT 16/20
    });

    it("handles midnight UTC rollover cleanly on a cached V3 snapshot", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-25T23:59:55.000Z"));
      const adId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const redisHashes = new Map<string, Map<string, string>>();
      const cachedStore = new Map<string, any>();

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          hmget: vi.fn(async (key: string, ...fields: string[]) => {
            const h = redisHashes.get(key);
            return fields.map((f) => h?.get(f) ?? null);
          }),
        },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        getCampaignDeliveryCounts: vi.fn(async () => ({})),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
        getBookmarkRestrictionStatus: vi.fn(async () => ({
          restricted: false,
          permanent: false,
          restrictedUntil: null,
          reason: null,
        })),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com"),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/services/cleanupService", () => ({
        cleanupExpiredApprovedCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/services/cronOrchestrator", () => ({
        triggerSelfHealingJobsIfDue: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedUserCampaigns: vi.fn(async (e: string) => cachedStore.get(e) ?? null),
        setCachedUserCampaigns: vi.fn(async (e: string, v: any) => {
          cachedStore.set(e, v);
        }),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        evictAdFromL1FeedCaches: vi.fn(),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(async () => ({ data: [], error: null })), from: vi.fn() },
        supabaseReadOnly: { rpc: vi.fn(async () => ({ data: [], error: null })), from: vi.fn() },
      }));

      // Seed V3 snapshot captured at 2026-12-25T23:59:55Z
      cachedStore.set("adv@paayh.com", {
        __rawCampaignCacheV3: true,
        base: {
          adsQueue: [],
          adsActive: [
            {
              id: adId,
              user_email: "adv@paayh.com",
              impressions: 500,
              impression_count: 50,
              daily_impression_count: 50,
              last_reset_date: "2026-12-25",
              bookmark_count: 1,
            },
          ],
          highlightsQueue: [],
          highlightsActive: [],
          ratedAdIds: [],
          reportsMap: {},
          dismissalsMap: {},
          advertiserBlockCount: 0,
          adIds: [adId],
        },
        snapshot: {
          analytics: {
            dates: ["2026-12-25"],
            windowStartDate: "2026-12-12",
            clickhouseDeliveryCounts: {},
            dailyRows: [{ ad_id: adId, date: "2026-12-25", paidViews: 50, mutualViews: 0, clicks: 0 }],
          },
          bookmarkCounts: { [adId]: 1 },
          bookmarkRestriction: null,
        },
      });

      // Advance across UTC midnight with 2 new live impressions
      vi.setSystemTime(new Date("2026-12-26T00:00:05.000Z"));
      redisHashes.set("buffer:{ad_impressions}", new Map([[adId, "2"]]));

      const { GET } = await import("@/app/api/campaigns/route");
      const res = await GET(new NextRequest("http://localhost:3000/api/campaigns"));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-cache")).toBe("HIT");
      const json = await res.json();
      expect(json.adsActive[0].daily_impression_count).toBe(2);
      expect(json.adsActive[0].last_reset_date).toBe("2026-12-26");
      expect(json.analyticsSeries.find((p: any) => p.date === "2026-12-25")?.views).toBe(50);
      expect(json.analyticsSeries.find((p: any) => p.date === "2026-12-26")?.views).toBe(2);
    });

    it("overlayCampaignBookmarkCounts skips DB on skipDbFallback=true and caps cold-load fallback at 10 queries", async () => {
      const fromSpy = vi.fn(() => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(async () => ({ count: 2, error: null })),
        };
        return chain;
      });
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          hmget: vi.fn(async (_k: string, ...ids: string[]) => ids.map((id) => (id === "ad-1" ? "3" : null))),
        },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: fromSpy },
        supabaseReadOnly: { from: fromSpy },
      }));

      const { overlayCampaignBookmarkCounts } = await import("@/lib/bookmarks/bookmarkCampaignActions");
      const { resetBookmarkGuardsForTest } = await import("@/lib/bookmarks/bookmarkCostGuard");
      resetBookmarkGuardsForTest();

      const adsMissing = Array.from({ length: 25 }, (_, i) => ({ id: `ad-${i + 1}` }));

      // skipDbFallback=true -> ZERO DB calls, uses baseCounts + Redis delta
      const hitOut = await overlayCampaignBookmarkCounts(adsMissing, {
        skipDbFallback: true,
        baseCounts: { "ad-1": 5 },
      });
      expect(fromSpy).not.toHaveBeenCalled();
      expect(hitOut[0].bookmark_count).toBe(8); // 5 base + 3 Redis delta
      expect(hitOut[1].bookmark_count).toBe(0);

      // Cold load without baseCounts -> capped at 10 queries (not 25 or 50)
      await overlayCampaignBookmarkCounts(adsMissing);
      expect(fromSpy).toHaveBeenCalledTimes(10);
    });
  });

  describe("2. coalescer.ts — zero owner cache invalidation on viral views/clicks, immediate invalidation on exhaustion", () => {
    it("does not invalidate owner campaigns cache on ordinary Redis or RPC views/clicks, but invalidates immediately on campaign exhaustion", async () => {
      const invalidateSpy = vi.fn(async () => {});
      const mockRedis = {
        status: "ready",
        pipeline: vi.fn(() => {
          const pipe: any = {
            hincrby: () => pipe,
            hset: () => pipe,
            sadd: () => pipe,
            expire: () => pipe,
            exec: vi.fn(async () => [[null, 1]]),
          };
          return pipe;
        }),
        hincrby: vi.fn(async () => 1),
        del: vi.fn(async () => 1),
      };
      let redisReady = true;
      let exhaustedResponse = false;

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => redisReady,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: invalidateSpy,
        evictAdFromL1FeedCaches: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string) => {
            if (fn === "increment_ad_impressions_bulk") {
              return {
                data: [{ new_impression_count: 100, is_exhausted: exhaustedResponse }],
                error: null,
              };
            }
            if (fn === "increment_ad_mutual_impressions_bulk") {
              return { data: [{ new_mutual_impression_count: 5 }], error: null };
            }
            if (fn === "increment_ad_clicks_bulk") {
              return { data: null, error: null };
            }
            return { data: null, error: null };
          }),
          from: vi.fn(() => {
            const chain: any = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            };
            return chain;
          }),
        },
        supabaseReadOnly: {},
      }));

      const { recordCoalescedAdSeen, recordCoalescedAdClick } = await import(
        "@/lib/impressions/coalescer"
      );

      // 1. Redis-ready ordinary paid view, mutual view, and click -> ZERO invalidations
      await recordCoalescedAdSeen("ad-viral-1", "viewer1@paayh.com", {
        userCap: 5,
        isPlatformPost: false,
        adOwnerEmail: "owner@paayh.com",
        dbImpressionCount: 10,
      });
      await recordCoalescedAdSeen("ad-viral-1", "viewer2@paayh.com", {
        userCap: 5,
        isPlatformPost: false,
        isMutualView: true,
        adOwnerEmail: "owner@paayh.com",
        dbMutualImpressionCount: 1,
        dbMutualTargetCount: 10,
      });
      await recordCoalescedAdClick("ad-viral-1", "whatsapp", "owner@paayh.com");
      expect(invalidateSpy).not.toHaveBeenCalled();

      // 2. Redis-offline fallback non-exhausted RPC view -> ZERO invalidations
      vi.stubEnv("VERCEL", "1");
      redisReady = false;
      exhaustedResponse = false;
      await recordCoalescedAdSeen("ad-viral-2", "viewer3@paayh.com", {
        userCap: 5,
        isPlatformPost: false,
        adOwnerEmail: "owner@paayh.com",
        dbImpressionCount: 50,
      });
      expect(invalidateSpy).not.toHaveBeenCalled();

      // 3. Redis-offline fallback EXHAUSTED RPC view -> invalidates owner cache immediately!
      exhaustedResponse = true;
      await recordCoalescedAdSeen("ad-viral-3", "viewer4@paayh.com", {
        userCap: 5,
        isPlatformPost: false,
        adOwnerEmail: "owner@paayh.com",
        dbImpressionCount: 99,
      });
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(invalidateSpy).toHaveBeenCalledWith("owner@paayh.com");

      // 4. Redis-offline fallback EXHAUSTED RPC view WITHOUT adOwnerEmail resolves owner via DB and invalidates!
      invalidateSpy.mockClear();
      vi.resetModules();
      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: invalidateSpy,
        evictAdFromL1FeedCaches: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({
            data: [{ new_impression_count: 100, is_exhausted: true }],
            error: null,
          })),
          from: vi.fn((table: string) => {
            const chain: any = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn(async () =>
                table === "addsactive"
                  ? { data: { user_email: "resolved-owner@paayh.com" }, error: null }
                  : { data: null, error: null }
              ),
            };
            return chain;
          }),
        },
        supabaseReadOnly: {},
      }));
      const { recordCoalescedAdSeen: recordNoOwner } = await import("@/lib/impressions/coalescer");
      await recordNoOwner("ad-viral-4", "viewer5@paayh.com", {
        userCap: 5,
        isPlatformPost: false,
        dbImpressionCount: 99,
      });
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(invalidateSpy).toHaveBeenCalledWith("resolved-owner@paayh.com");
    });
  });

  describe("3. fetchUserCampaignsShared revalidate mode & ETag 304 behavior", () => {
    it("sends /api/campaigns (NO ?refresh=true) with If-None-Match on revalidate=true and returns same object ref on 304", async () => {
      const fetchCalls: Array<{ url: string; headers: Record<string, string> }> = [];
      const payload = {
        adsQueue: [],
        adsActive: [{ id: "ad-r1", impression_count: 10 }],
        reportsMap: {},
        dismissalsMap: {},
        advertiserBlockCount: 0,
      };
      let nextStatus = 200;

      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          const headers = (init?.headers || {}) as Record<string, string>;
          fetchCalls.push({ url: String(url), headers });
          if (nextStatus === 304) {
            return new Response(null, { status: 304, headers: { ETag: 'W/"abc123"' } });
          }
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "Content-Type": "application/json", ETag: 'W/"abc123"' },
          });
        })
      );

      const { fetchUserCampaignsShared, clearUserCampaignsCache } = await import(
        "@/lib/campaignsClient"
      );
      clearUserCampaignsCache("poll@paayh.com");

      // Initial fetch populates cache + ETag
      const first = await fetchUserCampaignsShared("poll@paayh.com", false);
      expect(fetchCalls[0].url).toBe("/api/campaigns");

      // Revalidate within 30s STILL hits server (no ?refresh=true!) with If-None-Match
      nextStatus = 304;
      const second = await fetchUserCampaignsShared("poll@paayh.com", false, { revalidate: true });
      expect(fetchCalls[1].url).toBe("/api/campaigns");
      expect(fetchCalls[1].headers["If-None-Match"]).toBe('W/"abc123"');
      expect(second).toBe(first); // Exact same object ref -> zero React re-renders

      // Manual bypassCache=true still sends ?refresh=true without If-None-Match
      nextStatus = 200;
      await fetchUserCampaignsShared("poll@paayh.com", true);
      expect(fetchCalls[2].url).toBe("/api/campaigns?refresh=true");
      expect(fetchCalls[2].headers["If-None-Match"]).toBeUndefined();
    });
  });

  describe("4. Hook runtime behavior (useMyAdsDashboard & useMyAdsDerivedAndRealtime)", () => {
    it("useMyAdsDashboard polls with revalidate=true (no refresh=true), honors 304, and never lets silent polls supersede an in-flight manual Refresh", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-25T12:00:00.000Z"));

      const listeners = new Map<string, Set<() => void>>();
      const addListener = (target: Map<string, Set<() => void>>, ev: string, fn: () => void) => {
        if (!target.has(ev)) target.set(ev, new Set());
        target.get(ev)!.add(fn);
      };
      const removeListener = (target: Map<string, Set<() => void>>, ev: string, fn: () => void) => {
        target.get(ev)?.delete(fn);
      };
      const docListeners = new Map<string, Set<() => void>>();

      vi.stubGlobal("window", {
        location: { search: "", origin: "http://localhost:3000" },
        addEventListener: (ev: string, fn: () => void) => addListener(listeners, ev, fn),
        removeEventListener: (ev: string, fn: () => void) => removeListener(listeners, ev, fn),
        dispatchEvent: vi.fn(),
      });
      vi.stubGlobal("document", {
        visibilityState: "visible",
        addEventListener: (ev: string, fn: () => void) => addListener(docListeners, ev, fn),
        removeEventListener: (ev: string, fn: () => void) => removeListener(docListeners, ev, fn),
      });
      vi.stubGlobal("sessionStorage", {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      });
      vi.stubGlobal("localStorage", {
        getItem: vi.fn(() => null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      });
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));

      const sharedPayload = {
        adsQueue: [],
        adsActive: [{ id: "ad-h1", impression_count: 15, total_cost: 500 }],
        reportsMap: {},
        dismissalsMap: {},
        advertiserBlockCount: 0,
      };
      let resolveManual!: (v: any) => void;
      const fetchSharedSpy = vi.fn(
        async (_email: string, bypassCache?: boolean, _options?: { revalidate?: boolean }) => {
          if (bypassCache) {
            return new Promise((resolve) => {
              resolveManual = resolve;
            });
          }
          return sharedPayload;
        }
      );

      vi.doMock("@/lib/campaignsClient", () => ({
        fetchUserCampaignsShared: fetchSharedSpy,
        clearUserCampaignsCache: vi.fn(),
        readUserCampaignsSyncCache: vi.fn(() => sharedPayload),
        mergeMonotonicAdMetrics: vi.fn((_prev: any, next: any) => next),
      }));

      const { useMyAdsDashboard } = await import("@/components/MyAds/useMyAdsDashboard");
      const hook = mountTestHook(useMyAdsDashboard, {
        user: { email: "dash@paayh.com" },
      } as any);
      await Promise.resolve();
      await Promise.resolve();
      hook.rerender();

      expect(fetchSharedSpy).toHaveBeenCalledTimes(1);
      fetchSharedSpy.mockClear();

      const activeAdsRefBefore304 = hook.current.activeAds;
      // 1. 30s auto-refresh interval -> bypassCache=false, { revalidate: true }
      await vi.advanceTimersByTimeAsync(30_000);
      hook.rerender();
      expect(fetchSharedSpy).toHaveBeenCalledWith("dash@paayh.com", false, { revalidate: true });
      // Same cached object ref (304) must NOT replace activeAds array ref
      expect(hook.current.activeAds).toBe(activeAdsRefBefore304);
      fetchSharedSpy.mockClear();

      // 2. window focus after >5s -> bypassCache=false, { revalidate: true }
      await vi.advanceTimersByTimeAsync(6_000);
      listeners.get("focus")?.forEach((fn) => fn());
      await Promise.resolve();
      expect(fetchSharedSpy).toHaveBeenCalledWith("dash@paayh.com", false, { revalidate: true });
      fetchSharedSpy.mockClear();

      // 3. visibilitychange after >5s -> bypassCache=false, { revalidate: true }
      await vi.advanceTimersByTimeAsync(6_000);
      docListeners.get("visibilitychange")?.forEach((fn) => fn());
      await Promise.resolve();
      expect(fetchSharedSpy).toHaveBeenCalledWith("dash@paayh.com", false, { revalidate: true });
      fetchSharedSpy.mockClear();

      // 4. Manual Refresh in-flight must NOT be superseded by silent poll (refreshing clears cleanly!)
      const manualPromise = hook.current.fetchAds(true, false);
      hook.rerender();
      expect(hook.current.refreshing).toBe(true);
      await vi.advanceTimersByTimeAsync(30_000);
      // Silent poll skipped while manual refresh is active
      expect(fetchSharedSpy).toHaveBeenCalledTimes(1);
      expect(fetchSharedSpy).toHaveBeenCalledWith("dash@paayh.com", true);

      resolveManual({ ...sharedPayload, adsActive: [{ id: "ad-h1", impression_count: 20, total_cost: 500 }] });
      await manualPromise;
      hook.rerender();
      expect(hook.current.refreshing).toBe(false);
      expect(hook.current.activeAds[0].impression_count).toBe(20);

      hook.unmount();
    });

    it("useMyAdsDerivedAndRealtime honors downward server corrections (including 0) and falls back on null fields", async () => {
      const { useMyAdsDerivedAndRealtime } = await import(
        "@/components/MyAds/useMyAdsDerivedAndRealtime"
      );

      const baseAds = [
        {
          id: "ad-d1",
          impression_count: 100,
          clicks_whatsapp: 10,
          total_cost: 5000,
          fraud_intercepted_count: 7,
        },
      ] as any[];

      // Downward server correction (e.g. completed/edited/admin-adjusted) MUST be honored
      const correctedHook = mountTestHook(useMyAdsDerivedAndRealtime, {
        userEmail: undefined,
        reviewAds: [],
        activeAds: baseAds,
        setReviewAds: vi.fn(),
        setActiveTab: vi.fn(),
        setNoticeModal: vi.fn(),
        setUserWalletBalance: vi.fn(),
        setUserCountry: vi.fn(),
        searchQuery: "",
        sortBy: "newest",
        activeTab: "all",
        timeNow: Date.now(),
        apiAnalyticsSeries: null,
        apiAnalyticsSummary: {
          totalSpend: 0,
          totalViews: 40,
          totalClicks: 2,
          avgCtr: 5,
          effectiveCpc: 0,
          effectiveCpv: 0,
          totalFraudIntercepted: 1,
        },
        fetchAds: vi.fn(async () => {}),
      });
      expect(correctedHook.current.analyticsSummary.totalSpend).toBe(0);
      expect(correctedHook.current.analyticsSummary.totalViews).toBe(40);
      expect(correctedHook.current.analyticsSummary.totalClicks).toBe(2);
      expect(correctedHook.current.totalFraudIntercepted).toBe(1);
      correctedHook.unmount();

      // Null/missing API summary fields must fall back to derived counts (never coerce null -> 0)
      const nullFallbackHook = mountTestHook(useMyAdsDerivedAndRealtime, {
        userEmail: undefined,
        reviewAds: [],
        activeAds: baseAds,
        setReviewAds: vi.fn(),
        setActiveTab: vi.fn(),
        setNoticeModal: vi.fn(),
        setUserWalletBalance: vi.fn(),
        setUserCountry: vi.fn(),
        searchQuery: "",
        sortBy: "newest",
        activeTab: "all",
        timeNow: Date.now(),
        apiAnalyticsSeries: null,
        apiAnalyticsSummary: {
          totalSpend: null as any,
          totalViews: null as any,
          totalClicks: null as any,
          avgCtr: null as any,
          effectiveCpc: null as any,
          effectiveCpv: null as any,
          totalFraudIntercepted: null as any,
        },
        fetchAds: vi.fn(async () => {}),
      });
      expect(nullFallbackHook.current.analyticsSummary.totalSpend).toBe(5000);
      expect(nullFallbackHook.current.analyticsSummary.totalViews).toBe(100);
      expect(nullFallbackHook.current.analyticsSummary.totalClicks).toBe(10);
      expect(nullFallbackHook.current.totalFraudIntercepted).toBe(7);
      nullFallbackHook.unmount();
    });
  });

  describe("5. Source & cross-repo guardrails — no forced background refresh, no dead campaigns_realtime, no stale Math.max masking", () => {
    it("verifies Web useMyAdsDashboard, useMyAdsDerivedAndRealtime, coalescer, and Mobile campaigns.tsx", () => {
      const dashSrc = fs.readFileSync(
        path.join(ROOT, "components/MyAds/useMyAdsDashboard.ts"),
        "utf8"
      );
      // Background auto-refresh, focus, and visibilitychange must revalidate without refresh=true
      expect(dashSrc).toContain("void fetchAds(false, true, { revalidate: true });");
      expect(dashSrc).not.toContain("void fetchAds(true, true);");
      expect(dashSrc).toContain("lastAppliedCampaignsDataRef");

      const derivedSrc = fs.readFileSync(
        path.join(ROOT, "components/MyAds/useMyAdsDerivedAndRealtime.ts"),
        "utf8"
      );
      expect(derivedSrc).not.toContain("campaigns_realtime");
      expect(derivedSrc).not.toContain('import supabase from "@/lib/utils/db"');
      expect(derivedSrc).not.toContain("Math.max(Number(apiAnalyticsSummary.totalSpend");
      expect(derivedSrc).not.toContain("Math.max(Number(apiAnalyticsSummary.totalViews");
      expect(derivedSrc).not.toContain("Math.max(Number(apiAnalyticsSummary.totalClicks");
      expect(derivedSrc).not.toContain("Math.max(\n        Number(apiAnalyticsSummary.totalFraudIntercepted");

      const coalescerSrc = fs.readFileSync(
        path.join(ROOT, "lib/impressions/coalescer.ts"),
        "utf8"
      );
      expect(coalescerSrc).not.toContain("invalidateOwnerCampaignsThrottled");
      expect(coalescerSrc).toContain("invalidateCachedUserCampaigns(exhaustedOwner)");

      if (fs.existsSync(path.join(MOBILE_ROOT, "app/(tabs)/campaigns.tsx"))) {
        const mobileCampaignsSrc = fs.readFileSync(
          path.join(MOBILE_ROOT, "app/(tabs)/campaigns.tsx"),
          "utf8"
        );
        expect(mobileCampaignsSrc).not.toContain("campaigns_realtime");
        expect(mobileCampaignsSrc).not.toContain("shouldForce = !hasHydratedCampaignsRef.current");
      }
    });
  });
});
