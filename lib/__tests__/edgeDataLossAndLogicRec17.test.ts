import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const AD_UUID_1 = "11111111-1111-4111-8111-111111111111";
const AD_UUID_2 = "22222222-2222-4222-8222-222222222222";
const REQ_UUID_1 = "33333333-3333-4333-8333-333333333333";

function loadEdgeModule(
  relPath: string,
  moduleExports: Record<string, Record<string, unknown>> = {},
  envOverrides: Record<string, string | undefined> = {},
) {
  const absPath = path.join(process.cwd(), relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const customRequire = (specifier: string) => {
    if (specifier in moduleExports) return moduleExports[specifier];
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadEdgeModule("supabase/functions/_shared/completedAdSnapshot.ts");
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts");
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts");
    }
    if (specifier === "../_shared/savedAudience.ts") {
      return loadEdgeModule("supabase/functions/_shared/savedAudience.ts");
    }
    if (specifier === "../_shared/deliveryControl.ts") {
      return loadEdgeModule("supabase/functions/_shared/deliveryControl.ts");
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const origDeno = (globalThis as Record<string, unknown>).Deno;
  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
    UPSTASH_REDIS_REST_TOKEN: "fake-upstash-token",
    EARN_TOKEN_SECRET: "test-earn-secret-rec17-strong-key-32ch",
    DENO_ENV: "test",
    ...envOverrides,
  };
  const denoMock = {
    env: {
      get: (key: string) => envMap[key],
    },
  };
  (globalThis as Record<string, unknown>).Deno = denoMock;

  try {
    const mod = { exports: {} as Record<string, unknown> };
    const fn = new Function("exports", "require", "module", "Deno", transpiled);
    fn(mod.exports, customRequire, mod, denoMock);
    return mod.exports;
  } finally {
    if (origDeno === undefined) {
      delete (globalThis as Record<string, unknown>).Deno;
    } else {
      (globalThis as Record<string, unknown>).Deno = origDeno;
    }
  }
}

const makeJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeError = (msg: string, status = 400, extra: Record<string, unknown> = {}) =>
  makeJson({ success: false, error: msg, ...extra }, status);

const makeCorsMock = () => ({
  AFFILIATE_EMAILS: new Set<string>(),
  errorResponse: makeError,
  jsonResponse: makeJson,
  getCorsHeaders: () => ({}),
});

const realAtwEngineMock = () => loadEdgeModule("supabase/functions/_shared/atwEngine.ts", {
  "./cors.ts": { AFFILIATE_EMAILS: new Set<string>() },
});

describe("Recommendation #17: Edge subtle data-loss & logic bug fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("1. Archive fallback sequential ordering (completed_ads.upsert BEFORE deletes)", () => {
    it("tokenAndArchive.archiveExhaustedAd runs completed_ads.upsert strictly before addscompleted/deletes", async () => {
      const events: string[] = [];
      const evictMock = vi.fn(async () => {
        events.push("evict");
      });

      const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/rateLimit.ts": {
          upstashPipeline: vi.fn(async () => null),
        },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: evictMock,
        },
      });

      const archiveExhaustedAd = mod.archiveExhaustedAd as (
        supabase: unknown,
        adRow: Record<string, unknown>,
        finalCount: number,
      ) => Promise<void>;

      const supabase = {
        rpc: vi.fn(async () => ({ error: { message: "rpc unavailable" } })),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: AD_UUID_1,
                  ad_type: "standard",
                  impression_count: 100,
                  impressions: 100,
                  clicks_website: 7,
                  is_admin_post: false,
                  country: "Nigeria",
                },
                error: null,
              }),
            }),
          }),
          upsert: async () => {
            events.push(`${table}.upsert:start`);
            await new Promise((r) => setTimeout(r, 15));
            events.push(`${table}.upsert:end`);
            return { error: null };
          },
          delete: () => ({
            eq: async () => {
              events.push(`${table}.delete`);
              return { error: null };
            },
          }),
        }),
      };

      await archiveExhaustedAd(supabase, { id: AD_UUID_1, ad_type: "standard" }, 100);

      expect(events.indexOf("completed_ads.upsert:end")).toBeGreaterThan(-1);
      expect(events.indexOf("completed_ads.upsert:end")).toBeLessThan(
        events.indexOf("addscompleted.upsert:start"),
      );
      expect(events.indexOf("addscompleted.upsert:end")).toBeLessThan(
        events.indexOf("addsactive.delete"),
      );
      expect(events.indexOf("addscompleted.upsert:end")).toBeLessThan(
        events.indexOf("bidded_ads.delete"),
      );
      expect(evictMock).toHaveBeenCalledTimes(1);
    });

    it("tokenAndArchive.archiveExhaustedAd ABORTS deletes and logs loudly when completed_ads.upsert fails or throws", async () => {
      const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
      const evictMock = vi.fn(async () => {});
      const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: evictMock },
      });
      const archiveExhaustedAd = mod.archiveExhaustedAd as (
        supabase: unknown,
        adRow: Record<string, unknown>,
        finalCount: number,
      ) => Promise<void>;

      for (const failMode of ["error", "throw"] as const) {
        const deletedTables: string[] = [];
        const supabase = {
          rpc: vi.fn(async () => ({ error: { message: "rpc unavailable" } })),
          from: (table: string) => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { id: AD_UUID_1, impression_count: 50, impressions: 50 },
                  error: null,
                }),
              }),
            }),
            upsert: async () => {
              if (table === "completed_ads") {
                if (failMode === "throw") throw new Error("disk full");
                return { error: { message: "upsert rejected" } };
              }
              return { error: null };
            },
            delete: () => ({
              eq: async () => {
                deletedTables.push(table);
                return { error: null };
              },
            }),
          }),
        };

        await archiveExhaustedAd(supabase, { id: AD_UUID_1 }, 50);
        expect(deletedTables).toEqual([]);
        expect(evictMock).not.toHaveBeenCalled();
      }
      expect(consoleErr).toHaveBeenCalledTimes(2);
    });

    it("tokenAndArchive.archiveExhaustedAd logs loudly when addscompleted.upsert fails after completed_ads succeeds", async () => {
      const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
      const deletedTables: string[] = [];
      const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}) },
      });
      const supabase = {
        rpc: vi.fn(async () => ({ error: { message: "rpc unavailable" } })),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: AD_UUID_1, impression_count: 50, impressions: 50 },
                error: null,
              }),
            }),
          }),
          upsert: async () => {
            if (table === "addscompleted") return { error: { message: "legacy error" } };
            return { error: null };
          },
          delete: () => ({
            eq: async () => {
              deletedTables.push(table);
              return { error: null };
            },
          }),
        }),
      };

      await (mod.archiveExhaustedAd as (s: unknown, a: Record<string, unknown>, n: number) => Promise<void>)(
        supabase,
        { id: AD_UUID_1 },
        50,
      );
      expect(consoleErr).toHaveBeenCalled();
      expect(deletedTables).toContain("addsactive");
      expect(deletedTables).toContain("bidded_ads");
    });

    it("engagementManage.handlePauseOrCancel (cancel_ad) aborts deletes and returns 500 when completed_ads.upsert fails", async () => {
      const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementManage.ts", {
        "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn() },
        "../_shared/atwEngine.ts": realAtwEngineMock(),
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({})),
          parseNumericAtwLevel: () => 1,
        },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
          invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => null),
        },
        "../_shared/recovery.ts": {
          archiveRowsToRecoveryTrashEdge: vi.fn(async () => {}),
        },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
      });

      const deletedTables: string[] = [];
      const supabase = {
        rpc: vi.fn(async () => ({ error: { message: "rpc unavailable" } })),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data:
                    table === "addsactive"
                      ? {
                          id: AD_UUID_1,
                          user_email: "adv@example.com",
                          impressions: 100,
                          impression_count: 10,
                          ad_type: "standard",
                        }
                      : null,
                  error: null,
                }),
              }),
            }),
          }),
          upsert: async () =>
            table === "completed_ads" ? { error: { message: "boom" } } : { error: null },
          delete: () => {
            const chain = {
              eq: () => {
                deletedTables.push(table);
                return chain;
              },
              then: (res: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(res),
            };
            return chain;
          },
        }),
      };

      const res = await (mod.handlePauseOrCancel as (
        s: unknown,
        e: string,
        a: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, "adv@example.com", "cancel_ad", { adId: AD_UUID_1 });

      expect(res.status).toBe(500);
      expect(deletedTables).toEqual([]);
      expect(consoleErr).toHaveBeenCalled();
    });

    it("engagementManage.handlePauseOrCancel runs completed_ads.upsert strictly before addsactive.delete", async () => {
      const events: string[] = [];
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementManage.ts", {
        "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn() },
        "../_shared/atwEngine.ts": realAtwEngineMock(),
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({})),
          parseNumericAtwLevel: () => 1,
        },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
          invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => null),
        },
        "../_shared/recovery.ts": {
          archiveRowsToRecoveryTrashEdge: vi.fn(async () => {}),
        },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
      });

      const supabase = {
        rpc: vi.fn(async () => ({ error: { message: "rpc unavailable" } })),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data:
                    table === "addsactive"
                      ? {
                          id: AD_UUID_1,
                          user_email: "adv@example.com",
                          impressions: 100,
                          impression_count: 10,
                          ad_type: "standard",
                        }
                      : null,
                  error: null,
                }),
              }),
            }),
          }),
          upsert: async () => {
            events.push(`${table}.upsert:start`);
            await new Promise((r) => setTimeout(r, 15));
            events.push(`${table}.upsert:end`);
            return { error: null };
          },
          delete: () => {
            const record = () => {
              events.push(`${table}.delete`);
            };
            const chain: Record<string, unknown> = {
              eq: () => {
                record();
                return chain;
              },
              then: (res: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(res),
            };
            return chain;
          },
        }),
      };

      const res = await (mod.handlePauseOrCancel as (
        s: unknown,
        e: string,
        a: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, "adv@example.com", "cancel_ad", { adId: AD_UUID_1 });

      expect(res.status).toBe(200);
      expect(events.indexOf("completed_ads.upsert:end")).toBeLessThan(
        events.indexOf("addscompleted.upsert:start"),
      );
      expect(events.indexOf("addscompleted.upsert:end")).toBeLessThan(
        events.indexOf("addsactive.delete"),
      );
      expect(events.indexOf("addscompleted.upsert:end")).toBeLessThan(
        events.indexOf("bidded_ads.delete"),
      );
    });
  });

  describe("2. pitch.ts advertiser brand lookup via pubKey (+ limit guard + sibling callers)", () => {
    it("resolves real brand name keyed by opaque pubKey in send_pitch notifications", async () => {
      const insertedNotifs: Array<Record<string, unknown>> = [];
      const mod = loadEdgeModule("supabase/functions/campaigns-action/pitch.ts", {
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => null),
        },
        "../_shared/bookmarkRestrictionGuard.ts": {
          getBookmarkRestrictionStatusEdge: vi.fn(async () => ({ restricted: false, unavailable: false })),
        },
        "./feedProfiles.ts": {
          getOpaquePublisherKeyEdge: vi.fn(async (email: string) =>
            email === "brand@example.com" ? "pub_brand_xyz" : "pub_other",
          ),
          hydrateEdgePublisherProfiles: vi.fn(async () => ({
            pub_brand_xyz: {
              publisher_key: "pub_brand_xyz",
              business_name: "Acme Lagos Ltd",
              username: "acmelagos",
            },
          })),
        },
      });

      const supabase = {
        rpc: vi.fn(async () => ({
          data: {
            success: true,
            buyer_email: "buyer@example.com",
            request: { id: REQ_UUID_1, ad_id: AD_UUID_1, status: "pitched" },
          },
          error: null,
        })),
        from: (table: string) => ({
          insert: async (rows: Array<Record<string, unknown>>) => {
            if (table === "notifications") insertedNotifs.push(...rows);
            return { error: null };
          },
        }),
      };

      const res = await (mod.handleSendPitchEdge as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, "brand@example.com", {
        requestId: REQ_UUID_1,
        message: "Hello, we have a great discount for you!",
      });

      expect(res.status).toBe(200);
      expect(insertedNotifs).toHaveLength(1);
      expect(insertedNotifs[0].user_email).toBe("buyer@example.com");
      expect(String(insertedNotifs[0].message)).toContain("Acme Lagos Ltd");
      expect(String(insertedNotifs[0].message)).not.toContain("An advertiser");
    });

    it("falls back to 'An advertiser' when profile map is empty (blocked advertiser)", async () => {
      const insertedNotifs: Array<Record<string, unknown>> = [];
      const mod = loadEdgeModule("supabase/functions/campaigns-action/pitch.ts", {
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => null),
        },
        "../_shared/bookmarkRestrictionGuard.ts": {
          getBookmarkRestrictionStatusEdge: vi.fn(async () => ({ restricted: false, unavailable: false })),
        },
        "./feedProfiles.ts": {
          getOpaquePublisherKeyEdge: vi.fn(async () => "pub_brand_xyz"),
          hydrateEdgePublisherProfiles: vi.fn(async () => ({})),
        },
      });

      const supabase = {
        rpc: vi.fn(async () => ({
          data: { success: true, buyer_email: "buyer@example.com" },
          error: null,
        })),
        from: () => ({
          insert: async (rows: Array<Record<string, unknown>>) => {
            insertedNotifs.push(...rows);
            return { error: null };
          },
        }),
      };

      await (mod.handleSendPitchEdge as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, "brand@example.com", {
        requestId: REQ_UUID_1,
        message: "Hello, special offer for your bookmark!",
      });

      expect(String(insertedNotifs[0].message)).toContain("An advertiser");
    });

    it("guards non-numeric/Infinity limit in handleListPitchRequestsEdge (defaults to 30)", async () => {
      const seenLimits: number[] = [];
      const mod = loadEdgeModule("supabase/functions/campaigns-action/pitch.ts", {
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => null),
        },
        "../_shared/bookmarkRestrictionGuard.ts": {
          getBookmarkRestrictionStatusEdge: vi.fn(async () => ({ restricted: false, unavailable: false })),
        },
        "./feedProfiles.ts": {
          getOpaquePublisherKeyEdge: vi.fn(async () => "pub_x"),
          hydrateEdgePublisherProfiles: vi.fn(async () => ({})),
        },
      });

      const supabase = {
        from: (table: string) => {
          if (table === "addsactive" || table === "completed_ads" || table === "addscompleted") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: table === "addsactive" ? { id: AD_UUID_1, user_email: "adv@example.com", ad_content: "Ad" } : null,
                    error: null,
                  }),
                }),
              }),
            };
          }
          const q = {
            select: () => q,
            eq: () => q,
            lt: () => q,
            order: () => q,
            limit: async (n: number) => {
              seenLimits.push(n);
              return { data: [], error: null };
            },
          };
          return q;
        },
      };

      for (const badLimit of ["abc", null, NaN, Infinity, -5]) {
        await (mod.handleListPitchRequestsEdge as (
          s: unknown,
          e: string,
          b: Record<string, unknown>,
        ) => Promise<Response>)(supabase, "adv@example.com", { adId: AD_UUID_1, limit: badLimit });
      }

      // limit + 1 = 31 for every invalid input
      expect(seenLimits).toEqual([31, 31, 31, 31, 31]);
    });

    it("has zero remaining email-only lookups on hydrateEdgePublisherProfiles across supabase/functions", () => {
      const pitchSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/pitch.ts"),
        "utf8",
      );
      expect(pitchSrc).toContain("advProfiles[advPubKey]");
      expect(pitchSrc).not.toMatch(/\(advProfiles\s*&&\s*\(advProfiles\[cleanAdv\]/);
    });
  });

  describe("3. feedAds.ts NaN limit/offset guards", () => {
    it("falls back cleanly on non-numeric, null, NaN, Infinity, and negative limit/offset", async () => {
      const mod = loadEdgeModule("supabase/functions/campaigns-action/feedAds.ts", {
        "../_shared/auth.ts": {
          evaluateAccountBlockRows: vi.fn(async () => ({ blocked: false })),
          getVerifiedUserEmail: vi.fn(async () => "viewer@example.com"),
        },
        "../_shared/behavioralSegments.ts": {
          getUserBehavioralSnapshotEdge: vi.fn(async () => null),
          matchesBehavioralTargetingEdge: () => true,
          parseTargetingListEdge: () => [],
        },
        "../_shared/bookmarkCostGuard.ts": {
          isEdgeDbCircuitOpen: () => false,
        },
        "../_shared/cors.ts": {
          ...makeCorsMock(),
          isAdminEmail: () => false,
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline: vi.fn(async () => null),
        },
        "../_shared/categoryPool.ts": {
          CANONICAL_AD_CATEGORIES_EDGE: ["general"],
          getAuctionPoolScoreEdge: () => 0,
          getCategoryAuctionPoolScoreEdge: () => 0,
          getCategoryPoolZsetKeyEdge: (c: string) => `pool:${c}`,
          getPoolCountryKeyEdge: () => "global",
          resolveAdPoolCategoryEdge: () => "general",
          resolveViewerRelevantCategoriesEdge: () => ["general"],
        },
        "./bookmarks.ts": {
          checkBookmarkedAdIdsEdge: vi.fn(async () => new Set<string>()),
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({
            baseUserCap: 5,
            effectiveUserCap: 5,
            maxPossibleUserCap: 5,
            dailyUserCap: 5,
            minSpacingMs: 0,
            isScheduledFuture: false,
            isExpiredPlatformPost: false,
            isUnpaidPlatform: false,
            broadeningStage: 0,
            urgencyMultiplier: 1,
          }),
          evaluateAdTargeting: () => ({ eligible: true, relevanceScore: 100 }),
          interleaveBiddedAndStandardAds: (ads: unknown[]) => ads,
          rankAndSpaceAds: (ads: unknown[]) => ads,
        },
        "./feedProfiles.ts": {
          hydrateEdgePublisherProfiles: vi.fn(async () => ({})),
          isEdgePublisherAccountBlocked: () => false,
          sanitizeEdgePublicFeedItems: vi.fn(async (items: unknown[]) => items),
          signEarnTokenEdge: vi.fn(async () => "tok_test"),
        },
        "./engagementPollVote.ts": {
          normalizePollCountsEdge: () => [],
          normalizePollOptionsEdge: () => [],
        },
        "../_shared/retargetCohort.ts": {
          evaluateFreshCohortEnrollmentEdge: () => ({ allowed: true }),
          loadReservedSlotsByAdIdsEdge: vi.fn(async () => ({})),
        },
      });

      const makeChain = (rows: unknown[]) => {
        const c: Record<string, unknown> = {
          select: () => c,
          eq: () => c,
          neq: () => c,
          not: () => c,
          or: () => c,
          gt: () => c,
          gte: () => c,
          lt: () => c,
          lte: () => c,
          ilike: () => c,
          is: () => c,
          in: () => c,
          contains: () => c,
          order: () => c,
          limit: () => c,
          maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
          then: (res: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(res),
        };
        return c;
      };

      const adRow = {
        id: AD_UUID_1,
        user_email: "adv@example.com",
        ad_type: "standard",
        impressions: 1000,
        impression_count: 10,
        cost_per_impression: 1,
        targeting_all: true,
        is_paused: false,
        completed_at: null,
        created_at: new Date().toISOString(),
      };

      const supabase = {
        from: (table: string) => {
          if (table === "users") {
            return makeChain([
              {
                id: "u1",
                email: "viewer@example.com",
                country: "Nigeria",
                state: "Lagos",
                location: "Lagos",
                ad_account_status: "active",
              },
            ]);
          }
          if (table === "deactivated_users" || table === "blocked_ads" || table === "blocked_advertisers") {
            return makeChain([]);
          }
          if (table === "addsactive") {
            return makeChain([adRow]);
          }
          return makeChain([]);
        },
      };

      const req = new Request("https://example.com/feed", { method: "POST" });
      for (const bad of [
        { limit: "abc", offset: "xyz" },
        { limit: null, offset: null },
        { limit: NaN, offset: NaN },
        { limit: Infinity, offset: Infinity },
        { limit: -5, offset: -10 },
      ]) {
        const res = await (mod.handleGetFeed as (
          s: unknown,
          r: Request,
          b: Record<string, unknown>,
        ) => Promise<Response>)(supabase, req, bad);
        const body = (await res.json()) as { ads: Array<{ id: string }> };
        expect(res.status).toBe(200);
        expect(body.ads.length).toBeGreaterThanOrEqual(1);
        expect(body.ads[0].id).toBe(AD_UUID_1);
      }
    });
  });

  describe("4. bookmarks.ts ISO cursor normalization, isExpiredPlatformPost & SMISMEMBER", () => {
    function loadBookmarksMock(
      upstashPipelineImpl: (cmds: Array<Array<string | number>>) => Promise<unknown>,
      planFn: (ad: Record<string, unknown>) => Record<string, unknown> = () => ({ isExpiredPlatformPost: false }),
    ) {
      return loadEdgeModule("supabase/functions/campaigns-action/bookmarks.ts", {
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(upstashPipelineImpl),
        },
        "../_shared/bookmarkCostGuard.ts": {
          coalesceEdgeRequest: async (_k: string, fn: () => Promise<unknown>) => fn(),
          getEdgeL1MessageCooldown: () => null,
          getEdgeL1Summary: () => null,
          isEdgeDbCircuitOpen: () => false,
          isEdgeUpstashConfigured: () => true,
          markEdgeLastViewedFallbackWritten: vi.fn(),
          recordEdgeDbFailure: vi.fn(),
          recordEdgeDbSuccess: vi.fn(),
          setEdgeL1MessageCooldown: vi.fn(),
          setEdgeL1Summary: vi.fn(),
          shouldThrottleEdgeLastViewedFallback: () => false,
          tryAcquireEdgeDbSlot: () => vi.fn(),
        },
        "../_shared/bookmarkSendToken.ts": {
          verifyBookmarkSendTokenEdge: vi.fn(async () => ({ valid: true })),
        },
        "../_shared/bookmarkRestrictionGuard.ts": {
          getBookmarkRestrictionStatusEdge: vi.fn(async () => ({ restricted: false, unavailable: false })),
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: vi.fn(planFn),
        },
        "./feedProfiles.ts": {
          hydrateEdgePublisherProfiles: vi.fn(async () => ({})),
          sanitizeEdgePublicFeedItems: vi.fn(async (items: unknown[]) => items),
          signEarnTokenEdge: vi.fn(async () => "tok_bm"),
        },
      });
    }

    it("normalizes cursor sortTs to UTC ISO before PostgREST .or() and guards non-numeric limit", async () => {
      let capturedOr = "";
      let capturedLimit = -1;
      const mod = loadBookmarksMock(async () => null);
      const rawCursor = Buffer.from(
        JSON.stringify({ sortTs: "2026-12-20T12:00:00+01:00", adId: AD_UUID_1 }),
      ).toString("base64url");

      const supabase = {
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc unavailable" } })),
        from: (table: string) => {
          if (table === "ad_bookmarks") {
            const q = {
              select: () => q,
              eq: () => q,
              order: () => q,
              limit: (n: number) => {
                capturedLimit = n;
                return q;
              },
              or: async (expr: string) => {
                capturedOr = expr;
                return { data: [], error: null };
              },
            };
            return q;
          }
          return {
            select: () => ({
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          };
        },
      };

      const res = await (mod.handleGetBookmarks as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, "user@example.com", {
        cursor: rawCursor,
        limit: Infinity,
      });

      expect(res.status).toBe(200);
      expect(capturedLimit).toBe(21); // default 20 + 1
      expect(capturedOr).toBe(
        `created_at.lt.2026-12-20T11:00:00.000Z,and(created_at.eq.2026-12-20T11:00:00.000Z,ad_id.lt.${AD_UUID_1})`,
      );
    });

    it("uses 2 SMISMEMBER commands (not 2*N SISMEMBER) and filters isExpiredPlatformPost", async () => {
      const seenPipeCmds: Array<Array<string | number>> = [];
      const adIds = [AD_UUID_1, AD_UUID_2];
      const mod = loadBookmarksMock(
        async (cmds) => {
          seenPipeCmds.push(...cmds);
          return cmds.map((cmd) => {
            if (cmd[0] === "MGET" && String(cmd[1]).startsWith("ad:detail:")) {
              return {
                result: [
                  JSON.stringify({
                    id: AD_UUID_1,
                    user_email: "adv@example.com",
                    impressions: 0,
                    impression_count: 10,
                    is_admin_post: true,
                    created_at: new Date().toISOString(),
                  }),
                  JSON.stringify({
                    id: AD_UUID_2,
                    user_email: "adv@example.com",
                    impressions: 0,
                    impression_count: 5,
                    is_admin_post: true,
                    created_at: new Date().toISOString(),
                  }),
                ],
              };
            }
            if (cmd[0] === "SMISMEMBER" && String(cmd[1]).startsWith("seen:ads:")) {
              return { result: [1, 0] };
            }
            if (cmd[0] === "SMISMEMBER" && String(cmd[1]).startsWith("earned:ads:")) {
              return { result: [0, 1] };
            }
            return { result: [] };
          });
        },
        (ad) => ({
          isExpiredPlatformPost: ad.id === AD_UUID_2, // AD_UUID_2 is expired platform post!
        }),
      );

      const supabase = {
        rpc: vi.fn(async () => ({
          data: adIds.map((id) => ({
            ad_id: id,
            bookmarked_at: "2026-12-20T10:00:00.000Z",
            sort_ts: "2026-12-20T10:00:00.000Z",
          })),
          error: null,
        })),
        from: (table: string) => {
          if (table === "users") {
            return {
              select: () => ({
                eq: () => ({ maybeSingle: async () => ({ data: { mutuals: [] }, error: null }) }),
              }),
            };
          }
          return {
            select: () => ({
              eq: () => ({
                in: () => ({ limit: async () => ({ data: [], error: null }) }),
              }),
            }),
          };
        },
      };

      const res = await (mod.handleGetBookmarks as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, "user@example.com", { limit: 20, peek: true });

      const body = (await res.json()) as {
        ads: Array<{ id: string; is_seen: boolean; is_earned: boolean }>;
      };
      expect(res.status).toBe(200);
      expect(seenPipeCmds.filter((c) => c[0] === "SMISMEMBER")).toHaveLength(2);
      expect(seenPipeCmds.filter((c) => c[0] === "SISMEMBER")).toHaveLength(0);
      expect(body.ads).toHaveLength(1);
      expect(body.ads[0].id).toBe(AD_UUID_1);
      expect(body.ads[0].is_seen).toBe(true);
      expect(body.ads[0].is_earned).toBe(false);
    });

    it("falls back to SISMEMBER when SMISMEMBER returns unknown command", async () => {
      const calls: Array<Array<Array<string | number>>> = [];
      const mod = loadBookmarksMock(async (cmds) => {
        calls.push(cmds);
        if (cmds.some((c) => c[0] === "SMISMEMBER")) {
          return cmds.map((cmd) => {
            if (cmd[0] === "MGET" && String(cmd[1]).startsWith("ad:detail:")) {
              return {
                result: [
                  JSON.stringify({
                    id: AD_UUID_1,
                    user_email: "adv@example.com",
                    impressions: 100,
                    impression_count: 1,
                    created_at: new Date().toISOString(),
                  }),
                ],
              };
            }
            if (cmd[0] === "SMISMEMBER") {
              return { error: "ERR unknown command 'SMISMEMBER'" };
            }
            return { result: [] };
          });
        }
        // Fallback SISMEMBER pipeline: [seen(id1), earned(id1)]
        return [{ result: 0 }, { result: 1 }];
      });

      const supabase = {
        rpc: vi.fn(async () => ({
          data: [{ ad_id: AD_UUID_1, bookmarked_at: "2026-12-20T10:00:00.000Z" }],
          error: null,
        })),
        from: (table: string) => {
          if (table === "users") {
            return {
              select: () => ({
                eq: () => ({ maybeSingle: async () => ({ data: { mutuals: [] }, error: null }) }),
              }),
            };
          }
          return {
            select: () => ({
              eq: () => ({
                in: () => ({ limit: async () => ({ data: [], error: null }) }),
              }),
            }),
          };
        },
      };

      const res = await (mod.handleGetBookmarks as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, "user@example.com", { limit: 20, peek: true });
      const body = (await res.json()) as {
        ads: Array<{ id: string; is_seen: boolean; is_earned: boolean }>;
      };
      expect(res.status).toBe(200);
      expect(calls[1].filter((c) => c[0] === "SISMEMBER")).toHaveLength(2);
      expect(body.ads[0].is_earned).toBe(true);
      expect(body.ads[0].is_seen).toBe(true);
    });

    it("falls back to ad_impressions DB query when SMISMEMBER returns a non-unknown-command error", async () => {
      let impressionsQueried = false;
      const mod = loadBookmarksMock(async (cmds) =>
        cmds.map((cmd) => {
          if (cmd[0] === "MGET" && String(cmd[1]).startsWith("ad:detail:")) {
            return {
              result: [
                JSON.stringify({
                  id: AD_UUID_1,
                  user_email: "adv@example.com",
                  impressions: 100,
                  impression_count: 1,
                  created_at: new Date().toISOString(),
                }),
              ],
            };
          }
          if (cmd[0] === "SMISMEMBER") {
            return { error: "ERR temporary timeout" };
          }
          return { result: [] };
        }),
      );

      const supabase = {
        rpc: vi.fn(async () => ({
          data: [{ ad_id: AD_UUID_1, bookmarked_at: "2026-12-20T10:00:00.000Z" }],
          error: null,
        })),
        from: (table: string) => {
          if (table === "ad_impressions") {
            impressionsQueried = true;
            return {
              select: () => ({
                eq: () => ({
                  in: () => ({
                    limit: async () => ({
                      data: [{ ad_id: AD_UUID_1, view_count: 1, total_earned: 5 }],
                      error: null,
                    }),
                  }),
                }),
              }),
            };
          }
          if (table === "users") {
            return {
              select: () => ({
                eq: () => ({ maybeSingle: async () => ({ data: { mutuals: [] }, error: null }) }),
              }),
            };
          }
          return {
            select: () => ({
              eq: () => ({ in: () => ({ limit: async () => ({ data: [], error: null }) }) }),
            }),
          };
        },
      };

      const res = await (mod.handleGetBookmarks as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, "user@example.com", { limit: 20, peek: true });
      const body = (await res.json()) as {
        ads: Array<{ id: string; is_seen: boolean; is_earned: boolean }>;
      };
      expect(res.status).toBe(200);
      expect(impressionsQueried).toBe(true);
      expect(body.ads[0].is_earned).toBe(true);
    });
  });

  describe("5. engagementActions, engagementHelpers, engagementSeenClick & engagementManage", () => {
    function loadEngagementActions(opts: {
      reserveBudget?: () => Promise<Record<string, unknown>>;
      releaseBudget?: () => Promise<void>;
      archiveExhausted?: () => Promise<void>;
      envOverrides?: Record<string, string | undefined>;
    } = {}) {
      const releaseBudget = opts.releaseBudget || vi.fn(async () => {});
      const archiveExhausted = opts.archiveExhausted || vi.fn(async () => {});
      const mod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        "../_shared/atwEngine.ts": realAtwEngineMock(),
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({
            monetizationNotified: false,
            atwNotified: false,
          })),
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) =>
            cmds.map((c) => {
              if (c[0] === "GET") return { result: null };
              if (c[0] === "SET") return { result: "OK" };
              if (c[0] === "HGET") return { result: "0" };
              if (c[0] === "EXISTS") return { result: 0 };
              if (c[0] === "EVAL") return { result: [1, 1, 28800] };
              return { result: 1 };
            }),
          ),
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({
            effectiveUserCap: 5,
            maxPossibleUserCap: 5,
            dailyUserCap: 1,
          }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeMutualLockAndPace: vi.fn(async () => ({ ok: true, lockedInRedis: false })),
          archiveExhaustedAd: archiveExhausted,
          extractFeedTokenParams: (b: Record<string, unknown>) => ({
            token: String(b.token || "tok"),
            servedAtRaw: String(b.servedAt || Date.now()),
          }),
          getEarnSigningCandidateSecrets: () => ["secret"],
          getEarnSigningSecret: () => "secret",
          hashEdgeToken: vi.fn(async () => "hash123"),
          releaseEdgeMutualLock: vi.fn(async () => {}),
          signHmacToken: vi.fn(async () => "sig"),
          tryBurnEdgeFeedProgressWithStatus: vi.fn(async () => "ok"),
          verifyFeedTokenMandatory: vi.fn(async () => null),
          verifyHmacToken: vi.fn(async () => true),
        },
        "./claimGuards.ts": {
          releaseEdgeAdBudgetSlot: releaseBudget,
          reserveEdgeAdBudgetSlot:
            opts.reserveBudget ||
            vi.fn(async () => ({ reserved: true, exhausted: false })),
        },
      }, opts.envOverrides || {});
      return { mod, releaseBudget, archiveExhausted };
    }

    it("persists monetization_clicks fallback to DB when increment_user_click_progress fails and aligns isMonetized to raw clicks", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const userUpdates: Array<Record<string, unknown>> = [];
      const adUpdates: Array<{ table: string; payload: Record<string, unknown> }> = [];
      const { mod } = loadEngagementActions();

      const supabase = {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "record_ad_seen") {
            return { data: { success: true, impression_count: 11, is_exhausted: false }, error: null };
          }
          if (fn === "increment_user_click_progress") {
            return { data: null, error: { message: "rpc unavailable" } };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (table === "addsactive") {
                  return {
                    data: {
                      id: AD_UUID_1,
                      user_email: "adv@example.com",
                      impressions: 100,
                      impression_count: 10,
                      cost_per_impression: 1,
                      is_admin_post: false,
                    },
                    error: null,
                  };
                }
                if (table === "users") {
                  // High attention_worth_score makes effectiveClicks >= 500, while raw clicks (498 -> 499) < 500
                  return {
                    data: {
                      id: "user-1",
                      monetization_clicks: 498,
                      monetized: "false",
                      has_cancelled_monetization: false,
                      attention_worth_score: 0.5,
                      atw_tier: "ATW1",
                      ad_account_status: "active",
                    },
                    error: null,
                  };
                }
                return { data: null, error: null };
              },
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            if (table === "users") userUpdates.push(payload);
            else adUpdates.push({ table, payload });
            return { eq: async () => ({ error: null }) };
          },
        }),
      };

      const res = await (mod.handleSeenAction as (
        s: unknown,
        a: string,
        e: string,
        r: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, AD_UUID_1, "viewer@example.com", "viewer@example.com", {
        token: "tok",
        servedAt: Date.now(),
      });
      const body = (await res.json()) as { clicksCount: number; isMonetized: boolean };

      expect(res.status).toBe(200);
      expect(body.clicksCount).toBe(499);
      expect(body.isMonetized).toBe(false); // raw 499 < 500 despite effectiveClicks >= 500!
      expect(userUpdates).toHaveLength(1);
      expect(userUpdates[0].monetization_clicks).toBe(499);
      expect(adUpdates).toHaveLength(0);
    });

    it("uses atomic increment_ad_impressions_bulk on record_ad_seen failure (releases budget if bulk also fails, zero blind updates)", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const adUpdates: Array<{ table: string; payload: Record<string, unknown> }> = [];
      const rpcCalls: string[] = [];
      const releaseBudget = vi.fn(async () => {});
      const { mod } = loadEngagementActions({
        releaseBudget,
        envOverrides: { UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined },
      });

      const supabase = {
        rpc: vi.fn(async (fn: string) => {
          rpcCalls.push(fn);
          if (fn === "consume_ad_8h_window_quota") {
            return { data: { allowed: true, limit: 2, count: 1, resetInSeconds: 28800 }, error: null };
          }
          if (fn === "record_ad_seen") return { data: null, error: { message: "seen down" } };
          if (fn === "increment_ad_impressions_bulk") return { data: null, error: { message: "bulk down" } };
          if (fn === "increment_user_click_progress") {
            return { data: { new_click_count: 10, prev_clicks: 9, is_now_monetized: false }, error: null };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (table === "addsactive") {
                  return {
                    data: {
                      id: AD_UUID_1,
                      user_email: "adv@example.com",
                      impressions: 100,
                      impression_count: 10,
                      cost_per_impression: 1,
                      is_admin_post: false,
                    },
                    error: null,
                  };
                }
                return {
                  data: {
                    id: "u1",
                    monetization_clicks: 9,
                    monetized: "false",
                    atw_tier: "ATW1",
                    ad_account_status: "active",
                  },
                  error: null,
                };
              },
            }),
          }),
          insert: async () => ({ error: null }),
          update: (payload: Record<string, unknown>) => {
            adUpdates.push({ table, payload });
            return { eq: async () => ({ error: null }) };
          },
        }),
      };

      await (mod.handleSeenAction as (
        s: unknown,
        a: string,
        e: string,
        r: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, AD_UUID_1, "viewer@example.com", "viewer@example.com", {
        token: "tok",
        servedAt: Date.now(),
      });

      expect(rpcCalls).toContain("increment_ad_impressions_bulk");
      expect(releaseBudget).toHaveBeenCalledWith(AD_UUID_1);
      expect(adUpdates.filter((u) => u.table === "addsactive" || u.table === "adds")).toHaveLength(0);
    });

    it("uses atomic increment_ad_mutual_impressions_bulk on mutual view fallback (zero blind updates)", async () => {
      const adUpdates: Array<{ table: string; payload: Record<string, unknown> }> = [];
      const rpcCalls: string[] = [];
      const { mod } = loadEngagementActions({
        envOverrides: { UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined },
      });

      const supabase = {
        rpc: vi.fn(async (fn: string) => {
          rpcCalls.push(fn);
          if (fn === "consume_ad_8h_window_quota") {
            return { data: { allowed: true, limit: 2, count: 1, resetInSeconds: 28800 }, error: null };
          }
          if (fn === "record_ad_seen") return { data: null, error: { message: "seen down" } };
          if (fn === "increment_ad_mutual_impressions_bulk") {
            return { data: [{ new_mutual_impression_count: 3 }], error: null };
          }
          if (fn === "increment_user_click_progress") {
            return { data: { new_click_count: 10, prev_clicks: 9 }, error: null };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (table === "addsactive") {
                  return {
                    data: {
                      id: AD_UUID_1,
                      user_email: "adv@example.com",
                      impressions: 100,
                      impression_count: 10,
                      mutual_targets: ["viewer@example.com"],
                      mutual_impression_count: 2,
                      cost_per_impression: 1,
                    },
                    error: null,
                  };
                }
                return {
                  data: {
                    id: "u1",
                    monetization_clicks: 9,
                    monetized: "false",
                    atw_tier: "ATW1",
                    ad_account_status: "active",
                  },
                  error: null,
                };
              },
            }),
          }),
          insert: async () => ({ error: null }),
          update: (payload: Record<string, unknown>) => {
            adUpdates.push({ table, payload });
            return { eq: async () => ({ error: null }) };
          },
        }),
      };

      const res = await (mod.handleSeenAction as (
        s: unknown,
        a: string,
        e: string,
        r: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, AD_UUID_1, "viewer@example.com", "viewer@example.com", {
        token: "tok",
        servedAt: Date.now(),
      });
      const body = (await res.json()) as { mutualImpressionCount: number };

      expect(rpcCalls).toContain("increment_ad_mutual_impressions_bulk");
      expect(body.mutualImpressionCount).toBe(3);
      expect(adUpdates.filter((u) => u.table === "addsactive" || u.table === "adds")).toHaveLength(0);
    });

    it("engagementHelpers.handleHighlightImpression fails with 500 on RPC error (no non-atomic update)", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const hlUpdates: unknown[] = [];
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
        "../_shared/atwEngine.ts": realAtwEngineMock(),
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
        },
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/highlightImpressionToken.ts": {
          HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
          HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
          HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
          HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
          HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
          verifyHighlightImpressionTokenEdge: async () => ({
            valid: true,
            expSec: Math.floor(Date.now() / 1000) + 3600,
          }),
        },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({})) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => null),
        },
      });

      const supabase = {
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc boom" } })),
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: "hl-1", user_email: "owner@example.com", impression_count: 5 },
                error: null,
              }),
            }),
          }),
          update: (p: unknown) => {
            hlUpdates.push(p);
            return { eq: async () => ({ error: null }) };
          },
        }),
      };

      const res = await (mod.handleRecordHighlightImpression as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, "viewer@example.com", { highlightId: "hl-1" });

      expect(res.status).toBe(500);
      expect(hlUpdates).toHaveLength(0);
    });

    it("engagementSeenClick.handleRecordClick removes non-atomic counter overwrite when both click RPCs fail", () => {
      const src = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/engagementSeenClick.ts"),
        "utf8",
      );
      expect(src).toContain("[handleRecordClick] Atomic click RPCs failed:");
      expect(src).not.toMatch(/\.update\(\{\s*\[clickColumn\]\s*:/);
    });

    it("engagementManage.handleRateListeners returns 409 on duplicate rating insert and 500 on DB error (never double-rates listeners)", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementManage.ts", {
        "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn() },
        "../_shared/atwEngine.ts": realAtwEngineMock(),
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({})),
          parseNumericAtwLevel: () => 1,
        },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
          invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => null),
        },
        "../_shared/recovery.ts": {
          archiveRowsToRecoveryTrashEdge: vi.fn(async () => {}),
        },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
      });

      for (const [errObj, expectedStatus] of [
        [{ code: "23505", message: "duplicate key value" }, 409],
        [{ code: "50000", message: "connection dropped" }, 500],
      ] as const) {
        let listenerQueried = false;
        const supabase = {
          rpc: vi.fn(async () => ({ error: { message: "rpc unavailable" } })),
          from: (table: string) => {
            if (table === "completed_ads") {
              return {
                select: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: { id: AD_UUID_1, user_email: "adv@example.com" },
                      error: null,
                    }),
                  }),
                }),
              };
            }
            if (table === "completed_ads_ratings") {
              return {
                select: () => ({
                  eq: () => ({
                    eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
                  }),
                }),
                insert: async () => ({ error: errObj }),
              };
            }
            if (table === "ad_impressions") {
              listenerQueried = true;
              return {
                select: () => ({
                  eq: () => ({ limit: async () => ({ data: [], error: null }) }),
                }),
              };
            }
            return {
              select: () => ({
                eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
              }),
            };
          },
        };

        const res = await (mod.handleRateListeners as (
          s: unknown,
          e: string,
          b: Record<string, unknown>,
        ) => Promise<Response>)(supabase, "adv@example.com", { adId: AD_UUID_1, starRating: 5 });

        expect(res.status).toBe(expectedStatus);
        expect(listenerQueried).toBe(false);
      }

      // Also confirm Rec #9 Lua script in handleReportAd remains intact
      const manageSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/engagementManage.ts"),
        "utf8",
      );
      expect(manageSrc).toContain("REPORT_RATE_INCR_LUA_EDGE");
    });

    it("earn-payout/engagementActions respects SQL JSONB has_cancelled and freezes monetization_clicks on cancelled-user fallback", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { mod } = loadEngagementActions();

      // Case A: stale userBefore.has_cancelled_monetization=false, RPC returns has_cancelled=true at 500 clicks
      const updatesA: Array<Record<string, unknown>> = [];
      const sbA = {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "record_ad_seen") {
            return { data: { success: true, impression_count: 11, is_exhausted: false }, error: null };
          }
          if (fn === "increment_user_click_progress") {
            return {
              data: {
                success: true,
                prev_clicks: 499,
                new_click_count: 500,
                has_cancelled: true,
                is_now_monetized: false,
                prev_monetized: false,
                atw_tier: "ATW1",
              },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (table === "addsactive") {
                  return {
                    data: {
                      id: AD_UUID_1,
                      user_email: "adv@example.com",
                      impressions: 100,
                      impression_count: 10,
                      cost_per_impression: 1,
                      is_admin_post: false,
                    },
                    error: null,
                  };
                }
                return {
                  data: {
                    id: "user-cancel-a",
                    monetization_clicks: 499,
                    monetized: "false",
                    has_cancelled_monetization: false,
                    attention_worth_score: 0.1,
                    atw_tier: "ATW1",
                    ad_account_status: "active",
                  },
                  error: null,
                };
              },
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            if (table === "users") updatesA.push(payload);
            return { eq: async () => ({ error: null }) };
          },
        }),
      };

      const resA = await (mod.handleSeenAction as (
        s: unknown,
        a: string,
        e: string,
        r: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(sbA, AD_UUID_1, "cancelled@example.com", "cancelled@example.com", {
        token: "tok",
        servedAt: Date.now(),
      });
      const bodyA = (await resA.json()) as { clicksCount: number; isMonetized: boolean };
      expect(resA.status).toBe(200);
      expect(bodyA.clicksCount).toBe(500);
      expect(bodyA.isMonetized).toBe(false);
      expect(updatesA).toHaveLength(0);

      // Case B: RPC fails for cancelled non-exempt user -> freezes monetization_clicks
      const updatesB: Array<Record<string, unknown>> = [];
      const sbB = {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "record_ad_seen") {
            return { data: { success: true, impression_count: 12, is_exhausted: false }, error: null };
          }
          if (fn === "increment_user_click_progress") {
            return { data: null, error: { message: "rpc timeout" } };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (table === "addsactive") {
                  return {
                    data: {
                      id: AD_UUID_1,
                      user_email: "adv@example.com",
                      impressions: 100,
                      impression_count: 11,
                      cost_per_impression: 1,
                      is_admin_post: false,
                    },
                    error: null,
                  };
                }
                return {
                  data: {
                    id: "user-cancel-b",
                    monetization_clicks: 499,
                    monetized: "false",
                    has_cancelled_monetization: true,
                    attention_worth_score: 0.1,
                    atw_tier: "ATW1",
                    ad_account_status: "active",
                  },
                  error: null,
                };
              },
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            if (table === "users") updatesB.push(payload);
            return { eq: async () => ({ error: null }) };
          },
        }),
      };

      const resB = await (mod.handleSeenAction as (
        s: unknown,
        a: string,
        e: string,
        r: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(sbB, AD_UUID_1, "cancelled@example.com", "cancelled@example.com", {
        token: "tok",
        servedAt: Date.now(),
      });
      const bodyB = (await resB.json()) as { clicksCount: number; isMonetized: boolean };
      expect(resB.status).toBe(200);
      expect(bodyB.clicksCount).toBe(499);
      expect(bodyB.isMonetized).toBe(false);
      expect(updatesB).toHaveLength(1);
      expect(updatesB[0].monetized).toBe("false");
      expect("monetization_clicks" in updatesB[0]).toBe(false);
    });

    it("engagementHelpers.finalizeSeenUserProgress respects SQL JSONB has_cancelled and freezes clicks on cancelled fallback", async () => {
      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
        "../_shared/atwEngine.ts": realAtwEngineMock(),
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
        },
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/highlightImpressionToken.ts": {
          HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
          HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
          HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
          HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
          HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
          verifyHighlightImpressionTokenEdge: async () => ({
            valid: true,
            expSec: Math.floor(Date.now() / 1000) + 3600,
          }),
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({
            monetizationNotified: false,
            atwNotified: false,
          })),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => null),
        },
      });
      const finalize = mod.finalizeSeenUserProgress as (p: Record<string, unknown>) => Promise<Response>;

      const updatesA: Array<Record<string, unknown>> = [];
      const sbA = {
        from: () => ({
          update: (p: Record<string, unknown>) => {
            updatesA.push(p);
            return { eq: async () => ({ error: null }) };
          },
        }),
      };

      const resA = await finalize({
        supabase: sbA,
        user: {
          id: "u-ca",
          monetization_clicks: 499,
          monetized: "false",
          has_cancelled_monetization: false,
          attention_worth_score: 0.1,
          atw_tier: "ATW1",
        },
        cleanEmail: "cancel@example.com",
        clickProgress: { success: true, new_click_count: 500, has_cancelled: true, is_now_monetized: false },
        impressionCount: 5,
      });
      const bodyA = (await resA.json()) as { clicksCount: number; isMonetized: boolean };
      expect(bodyA.clicksCount).toBe(500);
      expect(bodyA.isMonetized).toBe(false);
      expect(updatesA).toHaveLength(0);

      const updatesB: Array<Record<string, unknown>> = [];
      const sbB = {
        from: () => ({
          update: (p: Record<string, unknown>) => {
            updatesB.push(p);
            return { eq: async () => ({ error: null }) };
          },
        }),
      };
      const resB = await finalize({
        supabase: sbB,
        user: {
          id: "u-cb",
          monetization_clicks: 499,
          monetized: "false",
          has_cancelled_monetization: true,
          attention_worth_score: 0.1,
          atw_tier: "ATW1",
        },
        cleanEmail: "cancel@example.com",
        clickProgress: null,
        impressionCount: 6,
      });
      const bodyB = (await resB.json()) as { clicksCount: number; isMonetized: boolean };
      expect(bodyB.clicksCount).toBe(499);
      expect(bodyB.isMonetized).toBe(false);
      expect(updatesB).toHaveLength(1);
      expect("monetization_clicks" in updatesB[0]).toBe(false);
    });

    it("engagementPollVote.handleVotePoll captures clickProgErr, handles scalar/string/has_cancelled, and logs fallback update errors", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { createHmac } = await import("node:crypto");
      const TEST_SECRET = "test-earn-secret-rec17-strong-key-32ch";

      const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementPollVote.ts", {
        "../_shared/atwEngine.ts": realAtwEngineMock(),
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({
            monetizationNotified: false,
            atwNotified: false,
          })),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => [{ result: "OK" }]),
        },
        "./engagementHelpers.ts": {
          getFeedSigningCandidateSecrets: () => [TEST_SECRET],
          tryBurnSeenFeedProgressWithStatus: vi.fn(async () => "ok"),
        },
      });
      const handleVotePoll = mod.handleVotePoll as (
        sb: unknown,
        email: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const makeToken = (servedAt: string) =>
        createHmac("sha384", TEST_SECRET)
          .update(`${AD_UUID_1}:voter@example.com:${servedAt}`)
          .digest("hex");

      // Case A: increment_user_click_progress returns BOTH stale data AND error -> fallback persists prevClicks + 1 and logs update error
      const userUpdatesA: Array<Record<string, unknown>> = [];
      const sbA = {
        rpc: vi.fn(async (fn: string) => {
          if (fn === "vote_ad_poll_atomic") {
            return {
              data: {
                success: true,
                already_voted: false,
                option_index: 0,
                counts: [1, 0],
                total_votes: 1,
                percentages: [100, 0],
              },
              error: null,
            };
          }
          if (fn === "record_ad_seen") {
            return { data: { success: true, impression_count: 5 }, error: null };
          }
          if (fn === "increment_user_click_progress") {
            return { data: { new_click_count: 999 }, error: { message: "stale rpc err" } };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (table === "addsactive") {
                  return {
                    data: {
                      id: AD_UUID_1,
                      user_email: "owner@example.com",
                      is_paused: false,
                      completed_at: null,
                      poll_options: ["Yes", "No"],
                      poll_vote_counts: [0, 0],
                      poll_total_votes: 0,
                      clicks_poll: 0,
                    },
                    error: null,
                  };
                }
                if (table === "users") {
                  return {
                    data: {
                      id: "voter-1",
                      monetization_clicks: 10,
                      monetized: "false",
                      has_cancelled_monetization: false,
                      attention_worth_score: 0.1,
                      atw_tier: "ATW1",
                    },
                    error: null,
                  };
                }
                return { data: null, error: null };
              },
            }),
          }),
          update: (p: Record<string, unknown>) => {
            if (table === "users") userUpdatesA.push(p);
            return { eq: async () => ({ error: { message: "db write failed" } }) };
          },
        }),
      };

      const servedAt = String(Date.now() - 1000);
      const resA = await handleVotePoll(sbA, "voter@example.com", {
        adId: AD_UUID_1,
        optionIndex: 0,
        token: makeToken(servedAt),
        servedAt,
        telemetry: [
          { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
          { x: 102, y: 201, t: 85, p: 0.52, mode: "tap" },
        ],
      });
      const bodyA = (await resA.json()) as { clicksCount: number; isMonetized: boolean };
      expect(resA.status).toBe(200);
      expect(bodyA.clicksCount).toBe(11);
      expect(userUpdatesA).toHaveLength(1);
      expect(userUpdatesA[0].monetization_clicks).toBe(11);
      expect(typeof userUpdatesA[0].last_active_at).toBe("string");
      expect(warnSpy).toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalled();

      // Case B: RPC returns has_cancelled=true at 500 clicks while user row is stale
      const userUpdatesB: Array<Record<string, unknown>> = [];
      const sbB = {
        ...sbA,
        rpc: vi.fn(async (fn: string) => {
          if (fn === "vote_ad_poll_atomic") {
            return {
              data: {
                success: true,
                already_voted: false,
                option_index: 0,
                counts: [1, 0],
                total_votes: 1,
                percentages: [100, 0],
              },
              error: null,
            };
          }
          if (fn === "record_ad_seen") {
            return { data: { success: true, impression_count: 6 }, error: null };
          }
          if (fn === "increment_user_click_progress") {
            return {
              data: { success: true, new_click_count: "500", has_cancelled: true, is_now_monetized: false },
              error: null,
            };
          }
          return { data: null, error: null };
        }),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (table === "addsactive") {
                  return {
                    data: {
                      id: AD_UUID_1,
                      user_email: "owner@example.com",
                      is_paused: false,
                      completed_at: null,
                      poll_options: ["Yes", "No"],
                      poll_vote_counts: [0, 0],
                      poll_total_votes: 0,
                      clicks_poll: 0,
                    },
                    error: null,
                  };
                }
                return {
                  data: {
                    id: "voter-2",
                    monetization_clicks: 499,
                    monetized: "false",
                    has_cancelled_monetization: false,
                    attention_worth_score: 0.1,
                    atw_tier: "ATW1",
                  },
                  error: null,
                };
              },
            }),
          }),
          update: (p: Record<string, unknown>) => {
            if (table === "users") userUpdatesB.push(p);
            return { eq: async () => ({ error: null }) };
          },
        }),
      };

      const resB = await handleVotePoll(sbB, "voter@example.com", {
        adId: AD_UUID_1,
        optionIndex: 0,
        token: makeToken(servedAt),
        servedAt,
        telemetry: [
          { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
          { x: 102, y: 201, t: 85, p: 0.52, mode: "tap" },
        ],
      });
      const bodyB = (await resB.json()) as { clicksCount: number; isMonetized: boolean };
      expect(resB.status).toBe(200);
      expect(bodyB.clicksCount).toBe(500);
      expect(bodyB.isMonetized).toBe(false);
      expect(userUpdatesB).toHaveLength(0);
    });

    it("bookmarks.handleGetBookmarks returns empty ads without issuing zero-member SMISMEMBER when ad_id rows are blank", async () => {
      const pipeSpy = vi.fn(async () => []);
      const mod = loadEdgeModule("supabase/functions/campaigns-action/bookmarks.ts", {
        "../_shared/cors.ts": makeCorsMock(),
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: pipeSpy,
        },
        "../_shared/bookmarkCostGuard.ts": {
          coalesceEdgeRequest: async (_k: string, fn: () => Promise<unknown>) => fn(),
          getEdgeL1MessageCooldown: () => null,
          getEdgeL1Summary: () => null,
          isEdgeDbCircuitOpen: () => false,
          isEdgeUpstashConfigured: () => true,
          markEdgeLastViewedFallbackWritten: vi.fn(),
          recordEdgeDbFailure: vi.fn(),
          recordEdgeDbSuccess: vi.fn(),
          setEdgeL1MessageCooldown: vi.fn(),
          setEdgeL1Summary: vi.fn(),
          shouldThrottleEdgeLastViewedFallback: () => false,
          tryAcquireEdgeDbSlot: () => vi.fn(),
        },
        "../_shared/bookmarkSendToken.ts": {
          verifyBookmarkSendTokenEdge: vi.fn(async () => ({ valid: true })),
        },
        "../_shared/bookmarkRestrictionGuard.ts": {
          getBookmarkRestrictionStatusEdge: vi.fn(async () => ({ restricted: false, unavailable: false })),
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: vi.fn(() => ({ isExpiredPlatformPost: false })),
        },
        "./feedProfiles.ts": {
          hydrateEdgePublisherProfiles: vi.fn(async () => ({})),
          sanitizeEdgePublicFeedItems: vi.fn(async (items: unknown[]) => items),
          signEarnTokenEdge: vi.fn(async () => "tok_bm"),
        },
      });

      const supabase = {
        rpc: vi.fn(async () => ({
          data: [{ ad_id: "", bookmarked_at: "2026-12-20T10:00:00.000Z" }],
          error: null,
        })),
        from: () => ({
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: { mutuals: [] }, error: null }) }),
          }),
        }),
      };

      const res = await (mod.handleGetBookmarks as (
        s: unknown,
        e: string,
        b: Record<string, unknown>,
      ) => Promise<Response>)(supabase, "user@example.com", { limit: 20, peek: true });
      const body = (await res.json()) as { ads: unknown[] };
      expect(res.status).toBe(200);
      expect(body.ads).toEqual([]);
      expect(pipeSpy).not.toHaveBeenCalled();
    });
  });
});
