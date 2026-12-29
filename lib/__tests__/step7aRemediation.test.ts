import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTelemetryReplayKeySet } from "../earn/pohValidator";
import { getHighlightResultCacheKey } from "../highlights/highlightLifecycle";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function loadEdgeModule(
  relPath: string,
  mocks: {
    env?: Record<string, string | undefined>;
    moduleExports?: Record<string, unknown>;
  } = {}
): Record<string, unknown> {
  const absPath = path.join(REPO_ROOT, relPath);
  const src = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const envMap = mocks.env || {};
  const customRequire = (specifier: string) => {
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };
  const denoStub = {
    env: {
      get: (k: string) => envMap[k],
    },
  };
  (globalThis as Record<string, unknown>).Deno = denoStub;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

const makeJsonReq = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const VALID_AD_ID = "11111111-1111-4111-8111-111111111111";
const VALID_HL_ID = "22222222-2222-4222-8222-222222222222";
const VALID_HL_ID_2 = "33333333-3333-4333-8333-333333333333";

describe("Step 7A remediation suite", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const mod of [
      "@/lib/authHelper",
      "@/lib/edgeRateLimit",
      "@/lib/redis",
      "@/lib/utils/cache",
      "@/lib/utils/dbAdmin",
      "@/lib/impressionBuffer",
      "@/lib/targeting/behavioralSegments",
      "../../app/api/highlights/highlightsPool",
      "../../app/api/highlights/highlightsMatcher",
      "../../lib/feed/publisherProfiles",
      "@/lib/highlights/highlightImpressionToken",
      "@/lib/ads/retargetCohort",
      "@/lib/clickhouse",
      "@/lib/monetization/recordUserClickProgress",
      "@/lib/ads/eightHourWindowCap",
    ]) {
      vi.doUnmock(mod);
    }
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
  });

  describe("1. Highlights & Feed privacy, moderation & DoS", () => {
    it("GET /api/highlights filters blocked:ads/blocked:advertisers, caps limit<=50, respects monetized='no', and narrows shard/cache by surface", async () => {
      const poolCalls: Array<{ country?: string | null; highlightType?: string }> = [];
      const getCacheCalls: unknown[][] = [];
      const setCacheCalls: unknown[][] = [];
      const seenIsMonetized: boolean[] = [];

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
        isRateLimitExceeded: vi.fn(async () => false),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          hgetall: vi.fn(async () => ({})),
          smembers: vi.fn(async (k: string) => {
            if (k === "blocked:ads:viewer@paayh.com") return [VALID_HL_ID];
            if (k === "blocked:advertisers:viewer@paayh.com") return ["blocked@adv.com"];
            return [];
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn(async () => ({
          email: "viewer@paayh.com",
          country: "Nigeria",
          interest: ["Tech"],
          monetized: "no",
          monetization_clicks: 900,
          is_career: true,
        })),
        getCachedHighlights: vi.fn(async (...args: unknown[]) => {
          getCacheCalls.push(args);
          return null;
        }),
        setCachedHighlights: vi.fn(async (...args: unknown[]) => {
          setCacheCalls.push(args);
        }),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingHighlightMetrics: vi.fn(async (rows: unknown[]) => rows),
      }));
      vi.doMock("@/lib/targeting/behavioralSegments", () => ({
        getUserBehavioralSnapshot: vi.fn(async () => ({})),
        matchesBehavioralTargeting: vi.fn((p: { isMonetized: boolean }) => {
          seenIsMonetized.push(p.isMonetized);
          return !p.isMonetized;
        }),
      }));
      vi.doMock("../../app/api/highlights/highlightsPool", () => ({
        handleHighestBidQuery: vi.fn(),
        hydrateHighlightProfiles: vi.fn(async () => ({})),
        loadActiveHighlightsPoolWithStatus: vi.fn(async (opts: any) => {
          poolCalls.push(opts);
          return { rows: [], failed: false, partialFailure: false };
        }),
      }));
      vi.doMock("../../app/api/highlights/highlightsMatcher", () => ({
        matchAndFormatSharedHighlights: vi.fn(() => [
          { id: VALID_HL_ID, user_email: "ok1@adv.com", highlight_type: "feed", created_at: new Date().toISOString() },
          { id: VALID_HL_ID_2, user_email: "blocked@adv.com", highlight_type: "feed", created_at: new Date().toISOString() },
          ...Array.from({ length: 60 }, (_, idx) => ({
            id: `44444444-4444-4444-8444-${String(idx).padStart(12, "0")}`,
            user_email: "visible@adv.com",
            highlight_type: "feed",
            created_at: new Date().toISOString(),
            target_behavior_segments: ["monetized_users"],
          })),
        ]),
      }));
      vi.doMock("../../lib/feed/publisherProfiles", () => ({
        isPublisherAccountBlocked: () => false,
        sanitizePublicFeedItems: (items: unknown[], profiles: Record<string, unknown>) => ({ items, profiles }),
      }));
      vi.doMock("@/lib/highlights/highlightImpressionToken", () => ({
        signHighlightImpressionToken: (id: string) => `tok-${id}`,
      }));

      const { GET } = await import("../../app/api/highlights/route");
      const res = await GET(new NextRequest("http://localhost/api/highlights?type=feed&limit=500&offset=999"));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(poolCalls[0]?.highlightType).toBe("feed");
      expect(getCacheCalls[0]?.[4]).toBe("feed");
      expect(setCacheCalls[0]?.[5]).toBe("feed");
      expect(seenIsMonetized.length).toBeGreaterThan(0);
      expect(seenIsMonetized.every((v) => v === false)).toBe(true);
      // Offset clamped to 500 -> empty slice (not out-of-range crash); verify unblocked limit cap directly:
      expect(Array.isArray(json.highlights)).toBe(true);

      const res2 = await GET(new NextRequest("http://localhost/api/highlights?type=feed&limit=500"));
      const json2 = await res2.json();
      expect(json2.highlights).toHaveLength(50);
      expect(json2.highlights.some((h: any) => h.id === VALID_HL_ID)).toBe(false);
      expect(json2.highlights.some((h: any) => h.id === VALID_HL_ID_2)).toBe(false);
    });

    it("handleHighestBidQuery rejects random interests (no Redis write/DB hit) and uses word-boundary imatch; highlightsCache rejects arbitrary tokens", async () => {
      const redisSet = vi.fn(async () => "OK");
      const redisGet = vi.fn(async () => null);
      const orCalls: string[] = [];
      let dbQueried = false;

      vi.doMock("@/lib/redis", () => ({
        default: { get: redisGet, set: redisSet },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn(() => {
            dbQueried = true;
            const c: any = {
              select: () => c,
              eq: () => c,
              neq: () => c,
              not: () => c,
              or: (expr: string) => {
                orCalls.push(expr);
                return c;
              },
              order: () => c,
              limit: async () => ({
                data: [
                  { bid_price: 999999, interest: "Fintech", country: "Nigeria", created_at: new Date().toISOString() },
                  { bid_price: 35000, interest: "Tech", country: "Nigeria", created_at: new Date().toISOString() },
                ],
                error: null,
              }),
            };
            return c;
          }),
        },
      }));

      const { handleHighestBidQuery } = await import("../../app/api/highlights/highlightsPool");
      const badRes = await handleHighestBidQuery("random_attack_key_123", "feed", "Nigeria");
      expect(badRes.status).toBe(400);
      expect(redisSet).not.toHaveBeenCalled();
      expect(dbQueried).toBe(false);

      const goodRes = await handleHighestBidQuery("Tech", "feed", "Nigeria");
      expect(goodRes.status).toBe(200);
      const goodJson = await goodRes.json();
      expect(goodJson.highestBid).toBe(35000);
      expect(orCalls.some((e) => e.includes('interest.imatch."\\\\ytech\\\\y"'))).toBe(true);

      const { getCachedHighlights, setCachedHighlights } = await import("../utils/cache/highlightsCache");
      redisSet.mockClear();
      redisGet.mockClear();
      await setCachedHighlights(["random_unlisted_interest_xyz"], [{ id: "1" }], "Nigeria", "Lagos", "Ikeja", "feed");
      expect(await getCachedHighlights(["random_unlisted_interest_xyz"], "Nigeria", "Lagos", "Ikeja", "feed")).toBeNull();
      expect(redisSet).not.toHaveBeenCalled();
      expect(redisGet).not.toHaveBeenCalled();

      const keyFeed = getHighlightResultCacheKey("1", "Nigeria", "Lagos", "Ikeja", ["Tech"], "feed");
      const keyStatus = getHighlightResultCacheKey("1", "Nigeria", "Lagos", "Ikeja", ["Tech"], "status");
      expect(keyFeed).not.toBe(keyStatus);
      const hugeKey = getHighlightResultCacheKey(
        "1",
        "Nigeria",
        "Lagos",
        "Ikeja",
        Array.from({ length: 40 }, (_, i) => `interest_${i}_${"x".repeat(30)}`),
        "feed"
      );
      expect(hugeKey.length).toBeLessThan(260);
    });

    it("sharedAdResolver rejects non-UUIDs with zero DB/Redis pollution and filters viewer blocked sets without poisoning ad:unavailable:*", async () => {
      const redisSet = vi.fn(async () => "OK");
      let dbCalls = 0;
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) =>
            k === `ad:detail:${VALID_AD_ID}`
              ? JSON.stringify({
                  id: VALID_AD_ID,
                  user_email: "blocked@adv.com",
                  completed_at: null,
                  is_paused: false,
                  cost_per_impression: 10,
                  impressions: 100,
                  impression_count: 1,
                })
              : null
          ),
          set: redisSet,
          smembers: vi.fn(async (k: string) =>
            k === "blocked:advertisers:viewer@paayh.com" ? ["blocked@adv.com"] : []
          ),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn(() => {
            dbCalls += 1;
            return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
          }),
        },
      }));

      const { resolveSharedAdForFeed } = await import("../feed/sharedAdResolver");
      const bad = await resolveSharedAdForFeed({
        sharedAdId: "not-a-uuid",
        offset: 0,
        pageAds: [],
        profilesMap: {},
        viewerEmail: "viewer@paayh.com",
      });
      expect(bad.sharedAdUnavailable).toBe(true);
      expect(dbCalls).toBe(0);
      expect(redisSet).not.toHaveBeenCalled();

      const blocked = await resolveSharedAdForFeed({
        sharedAdId: VALID_AD_ID,
        offset: 0,
        pageAds: [],
        profilesMap: {},
        viewerEmail: "viewer@paayh.com",
      });
      expect(blocked.sharedAdUnavailable).toBe(true);
      expect(blocked.pageAds).toEqual([]);
      expect(redisSet).not.toHaveBeenCalledWith(`ad:unavailable:${VALID_AD_ID}`, expect.anything(), expect.anything(), expect.anything());
    });

    it("resolveCachedFeedSlice filters rejoined-aware deactivated owners, fails safely on DB error, and includes pendingImpDeltas in daily cap", async () => {
      const todayDate = new Date().toISOString().slice(0, 10);
      const cachedAdRejoined = {
        id: "ad-rejoined",
        user_email: "rejoined@adv.com",
        ad_type: "general",
        is_admin_post: false,
        completed_at: null,
        is_paused: false,
        impressions: 100,
        impression_count: 10,
        daily_impression_cap: 10,
        daily_impression_count: 9,
        last_reset_date: todayDate,
        rollover_balance: 0,
        targeting_all: true,
        user_frequency_cap: 1,
      };
      const cachedAdActive = {
        ...cachedAdRejoined,
        id: "ad-active",
        user_email: "active@adv.com",
        daily_impression_count: 5,
      };
      const cachedAdDeact = {
        ...cachedAdRejoined,
        id: "ad-deact",
        user_email: "deact@adv.com",
        daily_impression_count: 1,
      };

      vi.doMock("@/lib/redis", () => ({
        default: {
          mget: vi.fn(async (keys: string[]) => {
            if (keys.some((k) => k.startsWith("deactivated:"))) {
              return keys.map(() => null);
            }
            return keys.map((k) => {
              if (k === "ad:detail:ad-rejoined") return JSON.stringify(cachedAdRejoined);
              if (k === "ad:detail:ad-active") return JSON.stringify(cachedAdActive);
              if (k === "ad:detail:ad-deact") return JSON.stringify(cachedAdDeact);
              return null;
            });
          }),
          pipeline: () => ({ expire: () => {}, exec: async () => [] }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        getPendingImpressionDeltas: vi.fn(async () => ({ "ad-rejoined": 1 })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn((table: string) => ({
            select: () => ({
              in: async () => {
                if (table === "deactivated_users") {
                  return {
                    data: [
                      { email: "rejoined@adv.com", reason: "user_deactivated", rejoined_at: "2026-12-20T00:00:00Z" },
                      { email: "deact@adv.com", reason: "user_deactivated", rejoined_at: null },
                    ],
                    error: null,
                  };
                }
                return { data: [], error: null };
              },
            }),
          })),
        },
      }));
      vi.doMock("@/lib/ads/retargetCohort", () => ({
        evaluateFreshCohortEnrollment: () => ({ allowed: true }),
        loadReservedSlotsByAdIds: async () => ({}),
      }));
      const { clearBlockedPublisherCache } = await import("../ads/publisherBlockStatus");
      clearBlockedPublisherCache();

      const { resolveCachedFeedSlice } = await import("../../app/api/feed/feedCandidateResolver");
      const out = await resolveCachedFeedSlice({
        cachedAdIdsStr: JSON.stringify(["ad-rejoined", "ad-active", "ad-deact"]),
        cachedProfilesStr: JSON.stringify({}),
        offset: 0,
        limit: 10,
        nowMs: Date.now(),
        todayDate,
        emailKey: "viewer@paayh.com",
        viewerProfile: { email: "viewer@paayh.com", country: "Nigeria" } as any,
        seenAdIdsSet: new Set(),
        blockedAdIdsSet: new Set(),
        blockedAdvertisersSet: new Set(),
        userImpressionMap: new Map(),
        todayPacingMap: {},
        todayFreqMap: {},
        filterBehavioralAds: async (ads) => ads,
        verifyCandidateImpressionsFromDb: async () => {},
      });
      // ad-rejoined hits daily cap (9 + pending 1 >= 10), ad-deact is actively deactivated -> ONLY ad-active served!
      expect(out.pageAds.map((a) => a.id)).toEqual(["ad-active"]);
      // Check feed/route.ts selects monetization_clicks & has_cancelled_monetization & resolver uses 60d TTL
      const feedRouteSrc = readRepoFile("app/api/feed/route.ts");
      expect(feedRouteSrc).toContain("monetization_clicks, has_cancelled_monetization");
      const resolverSrc = readRepoFile("app/api/feed/feedCandidateResolver.ts");
      expect(resolverSrc).toContain("pipeline.expire(seenAdsSetKey, 86400 * 60);");
      expect(resolverSrc).not.toContain("pipeline.expire(seenAdsSetKey, 86400 * 30);");
    });
  });

  describe("2. Clicks, 8h cap, Highlight Impressions & Edge engagementSeenClick", () => {
    it("eightHourWindowCap fails closed ({ allowed:false, unavailable:true }) when Redis & RPC fail", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: { eval: vi.fn(async () => { throw new Error("redis down"); }) },
        isRedisReady: () => true,
      }));
      const { consumeEightHourWindowQuota } = await import("../ads/eightHourWindowCap");
      const res = await consumeEightHourWindowQuota({
        adId: VALID_AD_ID,
        userEmail: "u@paayh.com",
        channel: "whatsapp",
        supabaseAdmin: { rpc: vi.fn(async () => ({ data: null, error: { message: "rpc down" } })) },
      });
      expect(res.allowed).toBe(false);
      expect(res.unavailable).toBe(true);
    });

    it("POST /api/highlights/impression fails closed 503 on Redis Lua error and hides highlights from deactivated owners", async () => {
      vi.stubEnv("EARN_TOKEN_SECRET", "test-step7a-secret-32-chars-minimum!!");
      const { signHighlightImpressionToken } = await import("../highlights/highlightImpressionToken");
      const token = signHighlightImpressionToken(VALID_HL_ID, "viewer@paayh.com");

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
          mget: vi.fn(async () => [null, null]),
          eval: vi.fn(async () => {
            throw new Error("lua error");
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        bufferHighlightImpression: vi.fn(async () => {}),
        getPendingHighlightImpressionDeltas: vi.fn(async () => ({})),
      }));
      let deactActive = false;
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn((table: string) => {
            const c: any = {
              select: () => c,
              eq: () => c,
              in: () => c,
              limit: () => c,
              maybeSingle: async () => {
                if (table === "newsactive") {
                  return {
                    data: {
                      id: VALID_HL_ID,
                      user_email: "owner@adv.com",
                      impression_count: 5,
                      is_paused: false,
                      created_at: new Date().toISOString(),
                      campaign_days: 7,
                    },
                    error: null,
                  };
                }
                if (table === "deactivated_users") {
                  return {
                    data: deactActive ? { email: "owner@adv.com", reason: "user_deactivated", rejoined_at: null } : null,
                    error: null,
                  };
                }
                return { data: { email: "owner@adv.com", ad_account_status: "active" }, error: null };
              },
            };
            return c;
          }),
        },
      }));
      const { clearBlockedPublisherCache } = await import("../ads/publisherBlockStatus");
      clearBlockedPublisherCache();

      const { POST } = await import("../../app/api/highlights/impression/route");
      const luaErrRes = await POST(
        makeJsonReq("http://localhost/api/highlights/impression", {
          highlightId: VALID_HL_ID,
          impressionToken: token,
        })
      );
      expect(luaErrRes.status).toBe(503);
      expect((await luaErrRes.json()).code).toBe("QUOTA_GUARD_UNAVAILABLE");

      // Deactivated owner highlight returns 404 even when newsactive.is_paused=false
      deactActive = true;
      vi.resetModules();
      clearBlockedPublisherCache();
      const { POST: POST2 } = await import("../../app/api/highlights/impression/route");
      const { evictAdFromL1FeedCaches } = await import("../utils/cache/evictionRegistry");
      evictAdFromL1FeedCaches();
      const deactRes = await POST2(
        makeJsonReq("http://localhost/api/highlights/impression", {
          highlightId: VALID_HL_ID,
          impressionToken: token,
        })
      );
      expect(deactRes.status).toBe(404);
    });

    it("POST /api/campaigns/click emits ClickHouse view event on CTA-first click, uses EX 7500, includes allow_bookmark, and returns 503 on quota unavailable", async () => {
      vi.stubEnv("EARN_TOKEN_SECRET", "click-step7a-secret-32-chars-minimum");
      const clickHouseBatches: Array<Array<Record<string, unknown>>> = [];
      const setCalls: unknown[][] = [];
      const completedSelects: string[] = [];
      let quotaRes: Record<string, unknown> = {
        allowed: true,
        count: 1,
        limit: 2,
        resetInSeconds: 28800,
      };

      const { signAdImpressionToken } = await import("../targetingEngine");
      const servedAt = Date.now() - 2_000;
      const token = signAdImpressionToken(VALID_AD_ID, "viewer@paayh.com", servedAt);

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async (...args: unknown[]) => {
            setCalls.push(args);
            return "OK";
          }),
          exists: vi.fn(async () => 0),
          hget: vi.fn(async () => "0"),
          del: vi.fn(async () => 1),
          eval: vi.fn(async () => 1),
          pipeline: () => {
            const cmds: unknown[][] = [];
            const p: any = {
              set: (...args: unknown[]) => {
                setCalls.push(args);
                cmds.push(args);
                return p;
              },
              exec: async () => cmds.map(() => [null, "OK"]),
            };
            return p;
          },
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: vi.fn(async (rows: Array<Record<string, unknown>>) => {
          clickHouseBatches.push(rows);
        }),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: vi.fn(async () => {}),
        recordCoalescedAdSeen: vi.fn(async () => 12),
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: true, exhausted: false })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({ clicksCount: 5, isMonetized: false })),
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => quotaRes),
        resolveDailyRetargetMultiplier: () => 1,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: (cols: string) => {
              if (table === "completed_ads") completedSelects.push(cols);
              return {
                eq: () => ({
                  maybeSingle: async () =>
                    table === "completed_ads"
                      ? {
                          data: {
                            id: VALID_AD_ID,
                            ad_type: "business",
                            user_email: "owner@adv.com",
                            completed_at: new Date().toISOString(),
                            allow_bookmark: true,
                          },
                          error: null,
                        }
                      : { data: null, error: null },
                }),
              };
            },
          })),
        },
      }));

      const { POST } = await import("../../app/api/campaigns/click/route");
      const telemetry = [
        { x: 100, y: 200, t: 0, mode: "tap" },
        { x: 105, y: 204, t: 45, mode: "tap" },
        { x: 109, y: 208, t: 92, mode: "tap" },
      ];

      // Seed active ad in L1 so CTA-first seen path runs
      const { l1AdDetailsCache } = await import("../feed/feedCaches");
      l1AdDetailsCache.set(VALID_AD_ID, {
        ad: {
          id: VALID_AD_ID,
          ad_type: "business",
          user_email: "owner@adv.com",
          is_paused: false,
          completed_at: null,
          cost_per_impression: 10,
          impressions: 100,
          impression_count: 11,
          user_frequency_cap: 1,
        } as any,
        expiresAt: Date.now() + 60_000,
      });

      const okRes = await POST(
        makeJsonReq("http://localhost/api/campaigns/click", {
          adId: VALID_AD_ID,
          clickType: "whatsapp",
          token,
          servedAt,
          telemetry,
        })
      );
      expect(okRes.status).toBe(200);
      expect(setCalls.some((c) => String(c[0]).startsWith("used:feed_progress:") && c[3] === 7500)).toBe(true);
      const emitted = clickHouseBatches.flat();
      expect(emitted.some((e) => e.interaction_type === "whatsapp")).toBe(true);
      const emittedView = emitted.find((e) => e.interaction_type === "view");
      expect(emittedView).toBeDefined();
      expect(emittedView?.cost_per_impression).toBe(10);

      // Quota unavailable -> 503 + completed_ads SELECT includes allow_bookmark
      quotaRes = { allowed: false, unavailable: true, count: 0, limit: 2, resetInSeconds: 28800 };
      l1AdDetailsCache.delete(VALID_AD_ID);
      const res503 = await POST(
        makeJsonReq("http://localhost/api/campaigns/click", {
          adId: VALID_AD_ID,
          clickType: "website",
          token,
          servedAt,
          telemetry: [
            { x: 200, y: 300, t: 0, mode: "tap" },
            { x: 202, y: 301, t: 47, mode: "tap" },
            { x: 201, y: 299, t: 98, mode: "tap" },
          ],
        })
      );
      expect(res503.status).toBe(503);
      expect((await res503.json()).code).toBe("QUOTA_GUARD_UNAVAILABLE");
      expect(completedSelects.some((c) => c.includes("allow_bookmark"))).toBe(true);
      expect(readRepoFile("app/api/campaigns/poll/vote/pollVoteHelpers.ts")).toContain('"EX", 7500, "NX"');
    });

    it("Edge engagementSeenClick uses buffered progress on Redis write-behind, stops parallel seen+progress, and returns 503 on DB click RPC failure", async () => {
      const rpcOrder: string[] = [];
      const tryBufferSpy = vi.fn(async () => new Response(JSON.stringify({ success: true, buffered: true }), { status: 200 }));
      const makeEdgeMods = (opts: { redisConfigured: boolean; pipeOk?: boolean }) => ({
        env: opts.redisConfigured
          ? { UPSTASH_REDIS_REST_URL: "https://fake", UPSTASH_REDIS_REST_TOKEN: "tok" }
          : { DENO_ENV: "test" },
        moduleExports: {
          "../_shared/bufferShards.ts": { resolveBufferShardKeyEdge: (k: string) => k },
          "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
          "../_shared/cors.ts": {
            errorResponse: (error: string, status: number, extra = {}) =>
              new Response(JSON.stringify({ error, ...extra }), { status }),
            jsonResponse: (body: unknown, status = 200) =>
              new Response(JSON.stringify(body), { status }),
          },
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
            isUpstashQuotaCircuitOpen: () => false,
            releaseEdgeLocalRateLimit: vi.fn(),
            upstashPipeline: vi.fn(async (cmds: unknown[][]) => {
              if (!opts.pipeOk) return cmds.map(() => ({ error: "down" }));
              if (cmds[0]?.[0] === "GET" && String(cmds[0][1]).startsWith("user:cooldown:")) {
                return [{ result: null }, { result: "OK" }, { result: "OK" }, { result: null }, { result: 0 }, { result: 0 }];
              }
              return cmds.map(() => ({ result: "OK" }));
            }),
          },
          "../_shared/telemetryReplay.ts": {
            buildEdgeTelemetryReplayKeys: async () => ({
              primary: "used:telemetry:u:p",
              coarse: "used:telemetry:u:c",
              extraKeys: ["used:telemetry:global:p"],
            }),
          },
          "../_shared/userIdResolver.ts": {
            primeUserIdCacheEdge: () => {},
            resolveUserIdByEmailEdge: async () => null,
          },
          "../_shared/targeting.ts": {
            computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }),
          },
          "../_shared/eightHourWindowCap.ts": {
            consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, unavailable: false, limit: 2, count: 1, resetInSeconds: 28800 }),
            resolveDailyRetargetMultiplierEdge: () => 1,
          },
          "./engagementHelpers.ts": {
            applySeenFallbackWrites: vi.fn(async () => undefined),
            evictExhaustedAdCachesEdge: vi.fn(async () => {}),
            finalizeSeenUserProgress: vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })),
            handleRecordHighlightImpression: vi.fn(),
            releaseCampaignBudgetSlotEdge: vi.fn(async () => {}),
            reserveCampaignBudgetSlotEdge: vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false })),
            tryBufferEdgeUserClickProgress: tryBufferSpy,
            tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "ok"),
            verifySignedFeedTokenEdge: vi.fn(async () => ({ ok: true, token: "tok-1", nowMs: Date.now(), tokenScope: "feed" })),
          },
        },
      });

      // 1. Redis write-behind hit calls tryBufferEdgeUserClickProgress (zero sync increment_user_click_progress)
      const modWb = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", makeEdgeMods({ redisConfigured: true, pipeOk: true }));
      const sbWb = {
        from: (t: string) => ({
          select: () => ({
            eq: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
              maybeSingle: async () =>
                t === "users"
                  ? { data: { id: "u1", ad_account_status: "active" }, error: null }
                  : { data: { id: VALID_AD_ID, user_email: "owner@adv.com", ad_type: "business", impressions: 100, impression_count: 1 }, error: null },
            }),
          }),
        }),
        rpc: vi.fn(async (fn: string) => {
          rpcOrder.push(fn);
          return { data: null, error: null };
        }),
      };
      const wbRes = await (modWb.handleRecordSeen as any)(sbWb, "u@paayh.com", { adId: VALID_AD_ID });
      expect(wbRes.status).toBe(200);
      expect(tryBufferSpy).toHaveBeenCalledTimes(1);
      expect(rpcOrder).not.toContain("increment_user_click_progress");

      // 2. DB click fallback fails with 503 when bulk+single fail (never 200)
      const modFb = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", makeEdgeMods({ redisConfigured: false, pipeOk: false }));
      const sbClickErr = {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: VALID_AD_ID, user_email: "owner@adv.com", ad_type: "business", is_paused: false, completed_at: null, impressions: 100, impression_count: 1 },
                error: null,
              }),
            }),
          }),
        }),
        rpc: vi.fn(async () => ({ data: null, error: { message: "db error" } })),
      };
      const clickFailRes = await (modFb.handleRecordClick as any)(sbClickErr, "u@paayh.com", {
        adId: VALID_AD_ID,
        clickType: "whatsapp",
        telemetry: [
          { x: 1, y: 2, t: 0 },
          { x: 5, y: 6, t: 40 },
          { x: 9, y: 10, t: 80 },
        ],
      });
      expect(clickFailRes.status).toBe(503);
      expect((await clickFailRes.json()).code).toBe("CLICK_RECORD_UNAVAILABLE");

      // 3. DB click fallback fails with 503 when record_ad_cta_click_atomic fails even if bulk succeeded
      const sbCtaErr = {
        ...sbClickErr,
        rpc: vi.fn(async (fn: string) =>
          fn === "record_ad_cta_click_atomic"
            ? { data: null, error: { message: "cta fail" } }
            : { data: true, error: null }
        ),
      };
      const ctaFailRes = await (modFb.handleRecordClick as any)(sbCtaErr, "u@paayh.com", {
        adId: VALID_AD_ID,
        clickType: "whatsapp",
        telemetry: [
          { x: 1, y: 2, t: 0 },
          { x: 5, y: 6, t: 40 },
          { x: 9, y: 10, t: 80 },
        ],
      });
      expect(ctaFailRes.status).toBe(503);
      expect((await ctaFailRes.json()).code).toBe("CLICK_TELEMETRY_UNAVAILABLE");
    });
  });

  describe("3. PoH Telemetry Replay unification", () => {
    it("Edge _shared/telemetryReplay.ts matches Web buildTelemetryReplayKeySet byte-for-byte including global & r1 resampled keys", async () => {
      const edgeMod = loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts");
      const buildEdge = edgeMod.buildEdgeTelemetryReplayKeys as (
        e: string,
        a: string,
        v: unknown
      ) => Promise<{ primary: string; coarse: string; extraKeys: string[] }>;

      const swipe = [
        { x: 100, y: 200, t: 0, p: 0.4, mode: "swipe" },
        { x: 112, y: 208, t: 40, p: 0.5, mode: "swipe" },
        { x: 128, y: 220, t: 85, p: 0.6, mode: "swipe" },
        { x: 145, y: 235, t: 130, p: 0.55, mode: "swipe" },
        { x: 162, y: 248, t: 175, p: 0.5, mode: "swipe" },
        { x: 185, y: 266, t: 230, p: 0.45, mode: "swipe" },
      ];
      const webKeys = buildTelemetryReplayKeySet("user@paayh.com", VALID_AD_ID, swipe);
      const edgeKeys = await buildEdge("user@paayh.com", VALID_AD_ID, swipe);
      expect(edgeKeys).toEqual(webKeys);
      expect(edgeKeys.extraKeys.some((k) => k.startsWith("used:telemetry:global:"))).toBe(true);

      const tokenAndArchiveSrc = readRepoFile("supabase/functions/earn-payout/tokenAndArchive.ts");
      expect(tokenAndArchiveSrc).toContain('from "../_shared/telemetryReplay.ts"');
      expect(tokenAndArchiveSrc).not.toContain("async function buildEdgeTelemetryReplayKeys(");
    });
  });

  describe("4. Report, Admin Reports, Inquiry Outcome & Step 7 SQL migration", () => {
    it("POST /api/campaigns/report rejects malformed JSON (400), fake dont_show ad (404), rolls back counter on blocked_ads error, and uses atomic Lua", async () => {
      const luaScripts: string[] = [];
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "reporter@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          sadd: vi.fn(async () => 1),
          expire: vi.fn(async () => 1),
          del: vi.fn(async () => 1),
          eval: vi.fn(async (script: string) => {
            luaScripts.push(script);
            return [1, 1];
          }),
        },
        isRedisReady: () => true,
      }));
      let adPresent = false;
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: null, error: { code: "42883", message: "function does not exist" } })),
          from: vi.fn((table: string) => ({
            select: () => ({
              eq: () => ({
                eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
            insert: async () => ({ error: null }),
            upsert: async () =>
              table === "blocked_ads"
                ? { error: { message: "blocked_ads write failed" } }
                : { error: null },
          })),
        },
        supabaseReadOnly: {
          from: vi.fn((table: string) => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () =>
                  adPresent && table === "addsactive"
                    ? { data: { id: VALID_AD_ID, user_email: "owner@adv.com" }, error: null }
                    : { data: null, error: null },
              }),
            }),
          })),
        },
      }));

      const { POST } = await import("../../app/api/campaigns/report/route");
      const badJsonRes = await POST(
        new NextRequest("http://localhost/api/campaigns/report", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-json",
        })
      );
      expect(badJsonRes.status).toBe(400);

      const fakeDontShow = await POST(
        makeJsonReq("http://localhost/api/campaigns/report", { adId: VALID_AD_ID, reportType: "dont_show" })
      );
      expect(fakeDontShow.status).toBe(404);

      adPresent = true;
      const upsertErrRes = await POST(
        makeJsonReq("http://localhost/api/campaigns/report", { adId: VALID_AD_ID, reportType: "ad" })
      );
      expect(upsertErrRes.status).toBe(500);
      expect(luaScripts.length).toBeGreaterThanOrEqual(2);
      expect(luaScripts.some((s) => s.includes("redis.call('DEL', KEYS[1])"))).toBe(true);
    });

    it("POST /api/campaigns/inquiry-outcome & Edge handleInquiryOutcome invalidate ad:detail + campaign caches and map NO_INTERACTION->403, BUSY->503", async () => {
      const delKeys: string[] = [];
      const invCampaigns = vi.fn(async () => {});
      let rpcOutcome: { data: unknown; error: unknown } = {
        data: { success: true, outcome: "bought_booked", changed: true, advertiser_email: "adv@paayh.com" },
        error: null,
      };
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { del: vi.fn(async (k: string) => { delKeys.push(k); return 1; }) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(),
        invalidateCachedUserCampaigns: invCampaigns,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(async () => rpcOutcome) },
        supabaseReadOnly: { from: vi.fn() },
      }));

      const { POST } = await import("../../app/api/campaigns/inquiry-outcome/route");
      const okRes = await POST(
        makeJsonReq("http://localhost/api/campaigns/inquiry-outcome", {
          adId: VALID_AD_ID,
          channel: "whatsapp",
          outcome: "bought_booked",
        })
      );
      expect(okRes.status).toBe(200);
      const okJson = await okRes.json();
      expect(okJson.advertiser_email).toBeUndefined();
      expect(delKeys).toContain(`ad:detail:${VALID_AD_ID}`);
      expect(invCampaigns).toHaveBeenCalledWith("adv@paayh.com");

      rpcOutcome = { data: { success: false, code: "NO_INTERACTION", error: "no interaction" }, error: null };
      expect(
        (await POST(makeJsonReq("http://localhost/api/campaigns/inquiry-outcome", { adId: VALID_AD_ID, channel: "whatsapp", outcome: "talking" }))).status
      ).toBe(403);

      rpcOutcome = { data: null, error: { code: "55P03", message: "lock_not_available" } };
      expect(
        (await POST(makeJsonReq("http://localhost/api/campaigns/inquiry-outcome", { adId: VALID_AD_ID, channel: "whatsapp", outcome: "talking" }))).status
      ).toBe(503);

      const edgeIndexSrc = readRepoFile("supabase/functions/campaigns-action/index.ts");
      expect(edgeIndexSrc).toContain('"inquiry_outcome"');
      expect(edgeIndexSrc).toContain("handleInquiryOutcome");
    });

    it("SQL migration 20261227160000 hardens report, pitch, inquiry-outcome, and archive_completed_ad without body SET LOCAL", () => {
      const sql = readRepoFile("supabase/migrations/20261227160000_harden_report_pitch_and_inquiry_step7.sql");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.submit_ad_report_atomic(");
      expect(sql).toContain("pg_advisory_xact_lock(hashtextextended('ad_report:' || v_reporter, 0))");
      expect(sql).toContain("'AD_NOT_FOUND'");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.request_ad_pitch_atomic(");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.send_ad_pitch_atomic(");
      expect(sql).toContain("UPDATE public.completed_ads\n      SET pending_pitch_count");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.record_ad_inquiry_outcome_atomic(");
      expect(sql).toContain("'NO_INTERACTION'");
      expect(sql).toContain("public.ad_impressions");
      expect(sql).toContain("public.ad_cta_clicks");
      expect(sql).toContain("public.ad_bookmarks");
      expect(sql).toContain("WHEN lock_not_available THEN");
      expect(sql).toContain("FROM public.ad_inquiry_outcomes");
      expect(sql).toContain("COALESCE(EXCLUDED.%I, 0)");
      expect(sql).not.toContain(".ilike(");
      expect(sql).not.toContain(".ilike.");
      // Ensure NO SET LOCAL appears inside any function body (after AS $$)
      const fnBodies = sql.split("AS $$").slice(1).map((part) => part.split("$$;")[0]);
      expect(fnBodies).toHaveLength(5);
      for (const body of fnBodies) {
        expect(body).not.toMatch(/\bSET\s+LOCAL\b/i);
      }
      expect(sql).toContain("SET search_path = public, pg_temp");
    });

    it("admin/reports GET bounds Redis keys and POST deactivate_ad/block_advertiser pause highlights, delete ad:budget_rem, and paginate past 500", () => {
      const src = readRepoFile("app/api/admin/reports/route.ts");
      expect(src).toContain("const cacheable = page <= 20 && (!searchLower || isStatusKeywordSearch);");
      expect(src).toContain("await invalidateAllHighlights()");
      expect(src).toContain("ad:budget_rem:");
      expect(src).toContain("newsactive");
      expect(src).toContain("admin_statement: adminStatement");
      expect(src).toContain("const PAGE_BATCH = 500;");
      expect(src).toContain(".range(batchIdx * PAGE_BATCH");
      expect(src).toContain("country: adMeta?.country ?? null");
      expect(src).toContain("userHighlightIds");
      expect(src).toContain("hl:meta:${hlId}");
    });

    it("poolLoader L2 ZSET fast path does NOT ZREM healthy ads on transient deactivated_users error", async () => {
      const zremSpy = vi.fn(async () => 1);
      const activeAd = {
        id: VALID_AD_ID,
        user_email: "healthy@adv.com",
        ad_type: "general",
        is_admin_post: false,
        completed_at: null,
        is_paused: false,
        impressions: 100,
        impression_count: 1,
        cost_per_impression: 10,
      };
      vi.doMock("@/lib/redis", () => ({
        default: {
          zrevrange: vi.fn(async (key: string) =>
            key === "pool:cat:zset:nigeria:general" ? [VALID_AD_ID] : []
          ),
          mget: vi.fn(async (first: string) =>
            first.startsWith("ad:detail:") ? [JSON.stringify(activeAd)] : [null, null]
          ),
          smismember: vi.fn(async () => [0]),
          zrem: zremSpy,
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn((table: string) => ({
            select: () => ({
              in: async () =>
                table === "deactivated_users"
                  ? { data: null, error: { code: "57014", message: "timeout" } }
                  : { data: [], error: null },
            }),
          })),
        },
      }));
      const { clearBlockedPublisherCache } = await import("../ads/publisherBlockStatus");
      clearBlockedPublisherCache();
      const { l1SharedCampaignsPool } = await import("../feed/feedCaches");
      l1SharedCampaignsPool.clear();
      const { loadSharedActiveAdsForCountry } = await import("../feed/poolLoader");
      const loaded = await loadSharedActiveAdsForCountry("Nigeria", ["general"]);
      expect(loaded).toEqual([]);
      expect(zremSpy).not.toHaveBeenCalled();
    });

    it("highlights/impression rejects warm hl:meta hit when owner is deactivated/banned via Redis flag", async () => {
      vi.stubEnv("EARN_TOKEN_SECRET", "test-step7a-secret-32-chars-minimum!!");
      const { signHighlightImpressionToken } = await import("../highlights/highlightImpressionToken");
      const token = signHighlightImpressionToken(VALID_HL_ID, "viewer@paayh.com");
      const delSpy = vi.fn(async () => 1);
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) =>
            k === `hl:meta:${VALID_HL_ID}`
              ? JSON.stringify({ exists: true, ownerEmail: "banned@adv.com", impressionCount: 3 })
              : null
          ),
          set: vi.fn(async () => "OK"),
          del: delSpy,
          mget: vi.fn(async () => [null, "1"]),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: { from: vi.fn() },
      }));
      const { evictAdFromL1FeedCaches } = await import("../utils/cache/evictionRegistry");
      evictAdFromL1FeedCaches();
      const { POST } = await import("../../app/api/highlights/impression/route");
      const res = await POST(
        makeJsonReq("http://localhost/api/highlights/impression", {
          highlightId: VALID_HL_ID,
          impressionToken: token,
        })
      );
      expect(res.status).toBe(404);
      expect(delSpy).toHaveBeenCalledWith(`hl:meta:${VALID_HL_ID}`);
    });

    it("sharedAdResolver fails safely on transient deactivated_users error without writing ad:unavailable:*", async () => {
      const redisSet = vi.fn(async () => "OK");
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) =>
            k === `ad:detail:${VALID_AD_ID}`
              ? JSON.stringify({
                  id: VALID_AD_ID,
                  user_email: "maybe@adv.com",
                  completed_at: null,
                  is_paused: false,
                  cost_per_impression: 10,
                  impressions: 100,
                  impression_count: 1,
                })
              : null
          ),
          set: redisSet,
          smembers: vi.fn(async () => []),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn(() => {
            const c: any = {
              select: () => c,
              eq: () => c,
              in: () => c,
              limit: () => c,
              maybeSingle: async () => ({ data: null, error: { code: "57014", message: "timeout" } }),
            };
            return c;
          }),
        },
      }));
      const { clearBlockedPublisherCache } = await import("../ads/publisherBlockStatus");
      clearBlockedPublisherCache();
      const { l1AdDetailsCache, l1PublisherProfilesCache } = await import("../feed/feedCaches");
      l1AdDetailsCache.delete(VALID_AD_ID);
      l1PublisherProfilesCache.delete("maybe@adv.com");
      const { resolveSharedAdForFeed } = await import("../feed/sharedAdResolver");
      const res = await resolveSharedAdForFeed({
        sharedAdId: VALID_AD_ID,
        offset: 0,
        pageAds: [],
        profilesMap: {},
        viewerEmail: "viewer@paayh.com",
      });
      expect(res.sharedAdUnavailable).toBe(true);
      expect(res.pageAds).toEqual([]);
      expect(redisSet).not.toHaveBeenCalledWith(`ad:unavailable:${VALID_AD_ID}`, expect.anything(), expect.anything(), expect.anything());
    });

    it("SQL migration prefers authoritative v_resolved_adv and locks addsactive before reading ad_inquiry_outcomes", () => {
      const sql = readRepoFile("supabase/migrations/20261227160000_harden_report_pitch_and_inquiry_step7.sql");
      expect(sql).toContain("IF v_resolved_adv IS NOT NULL THEN\n    v_advertiser := v_resolved_adv;\n  END IF;");
      const lockIdx = sql.indexOf("PERFORM 1 FROM public.addsactive WHERE id = p_ad_id FOR UPDATE;");
      const inqIdx = sql.indexOf("FROM public.ad_inquiry_outcomes\n        WHERE ad_id = p_ad_id;");
      expect(lockIdx).toBeGreaterThan(-1);
      expect(inqIdx).toBeGreaterThan(lockIdx);
    });
  });

  it("unused import guard", () => {
    expect(typeof crypto.createHash).toBe("function");
  });
});
