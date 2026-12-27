import crypto from "crypto";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveClickHouseCountry,
  resolveClickHouseDeviceType,
} from "@/lib/utils/deviceType";

const REPO_ROOT = process.cwd();
const TEST_SECRET = "test-step6-analytics-parity-secret-2026";

function signHmac(payload: string): string {
  return crypto.createHmac("sha256", TEST_SECRET).update(payload).digest("hex");
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

describe("Step 6 (P1 #6): Analytics accuracy, ad_daily_stats_dedup readers, route telemetry, Edge param_* & x-client-platform", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/admin/marketTelemetryBuffer");
    vi.doUnmock("@/lib/clickhouse");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/ads/impressionFlushWorker");
    vi.stubEnv("CLICKHOUSE_HOST", "https://ch.test.local");
    vi.stubEnv("CLICKHOUSE_PASSWORD", "secret");
    vi.stubEnv("CLICKHOUSE_DATABASE", "default");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("1. resolveClickHouseDeviceType & resolveClickHouseCountry", () => {
    it("prioritizes x-client-platform over user-agent and falls back safely", () => {
      expect(
        resolveClickHouseDeviceType(
          new Headers({ "x-client-platform": "ios", "user-agent": "Mozilla/5.0 Windows" })
        )
      ).toBe("mobile_ios");
      expect(
        resolveClickHouseDeviceType(
          new Headers({ "x-client-platform": "ANDROID", "user-agent": "curl/8.0" })
        )
      ).toBe("mobile_android");
      expect(
        resolveClickHouseDeviceType(
          new Headers({ "x-client-platform": "web", "user-agent": "Mozilla/5.0 iPhone" })
        )
      ).toBe("mobile");
      expect(
        resolveClickHouseDeviceType(new Headers({ "x-client-platform": "web" }))
      ).toBe("desktop");
      expect(
        resolveClickHouseDeviceType(new Headers({ "user-agent": "Mozilla/5.0 Android 14" }))
      ).toBe("mobile");
      expect(
        resolveClickHouseDeviceType(new Headers({ "user-agent": "Mozilla/5.0 Macintosh" }))
      ).toBe("desktop");
      expect(resolveClickHouseDeviceType(new Headers())).toBe("unknown");
      expect(resolveClickHouseDeviceType(null)).toBe("unknown");
    });

    it("resolves country headers cleanly and defaults to XX (never Global or NG)", () => {
      expect(
        resolveClickHouseCountry(
          new Headers({ "x-vercel-ip-country": "ng", "cf-ipcountry": "US" })
        )
      ).toBe("NG");
      expect(resolveClickHouseCountry(new Headers({ "cf-ipcountry": "gb" }))).toBe("GB");
      expect(
        resolveClickHouseCountry(new Headers({ "x-vercel-ip-country": "u%73" }))
      ).toBe("US");
      expect(resolveClickHouseCountry(new Headers({ "cf-ipcountry": "!!!" }))).toBe("XX");
      expect(resolveClickHouseCountry(new Headers())).toBe("XX");
      expect(resolveClickHouseCountry(null)).toBe("XX");
    });
  });

  describe("2. Web & Edge delivery readers (ad_daily_stats_dedup + UNKNOWN_TABLE fallback + bound param_*)", () => {
    it("getCampaignDeliveryCounts queries ad_daily_stats_dedup and falls back ONLY to ad_daily_stats on UNKNOWN_TABLE", async () => {
      const queries: Array<{ query: string; query_params?: Record<string, unknown> }> = [];
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const dedupMissing = true;

      vi.doMock("@/lib/redis", () => ({
        default: { status: "ready" },
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => true,
      }));
      vi.doMock("@clickhouse/client", () => ({
        ClickHouseLogLevel: { OFF: "OFF" },
        createClient: () => ({
          query: vi.fn(async (args: { query: string; query_params?: Record<string, unknown> }) => {
            queries.push(args);
            if (dedupMissing && args.query.includes("ad_daily_stats_dedup")) {
              const err: Error & { type?: string; code?: string } = new Error(
                "Table default.ad_daily_stats_dedup doesn't exist"
              );
              err.type = "UNKNOWN_TABLE";
              err.code = "60";
              throw err;
            }
            if (args.query.includes("FROM default.ad_daily_stats\n")) {
              return { json: async () => [{ ad_id: "ad-legacy", total_delivered: "21" }] };
            }
            return { json: async () => [{ ad_id: "ad-dedup", total_delivered: "19" }] };
          }),
        }),
      }));

      const ch = await import("@/lib/clickhouse");
      expect(await ch.getCampaignDeliveryCounts(["ad-legacy"])).toEqual({ "ad-legacy": 21 });
      expect(queries).toHaveLength(2);
      expect(queries[0].query).toContain("default.ad_daily_stats_dedup");
      expect(queries[0].query).toContain(
        "uniqExactMerge(views_state) + uniqExactMerge(mutual_views_state)"
      );
      expect(queries[0].query).not.toMatch(/uniqExactMerge\s*\([^)]*\+/i);
      expect(queries[1].query).toContain("default.ad_daily_stats");
      expect(queries[1].query).toContain("sum(views + mutual_views)");
      expect(queries[1].query).not.toMatch(/\bFINAL\b/i);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("clickhouse_dedup_rollup_table_missing"));

      // Subsequent call during cooldown goes straight to ad_daily_stats (1 query)
      expect(await ch.getCampaignDeliveryCounts(["ad-legacy"])).toEqual({ "ad-legacy": 21 });
      expect(queries).toHaveLength(3);
      expect(queries[2].query).toContain("FROM default.ad_daily_stats\n");
    });

    it("Edge fetchEdgeClickHouseDeliveryCounts uses bound param_adIds, 5000ms timeout, chunks >100 IDs, and falls back ONLY on UNKNOWN_TABLE (code 60)", async () => {
      const origDeno = (globalThis as any).Deno;
      const origFetch = globalThis.fetch;
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      (globalThis as any).Deno = {
        env: {
          get: (k: string) =>
            k === "CLICKHOUSE_HOST"
              ? "https://ch.example.com/"
              : k === "CLICKHOUSE_PASSWORD"
              ? "secret"
              : k === "CLICKHOUSE_DATABASE"
              ? "default"
              : "",
        },
      };

      try {
        const calls: Array<{ url: string; body: string }> = [];
        globalThis.fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
          calls.push({ url: String(input), body: String(init?.body || "") });
          return new Response(
            JSON.stringify({ ad_id: "id'1\\x", total_delivered: "17" }),
            { status: 200 }
          );
        }) as any;

        const analyticsPath = "../../supabase/functions/campaigns-action/" + "analytics";
        const { fetchEdgeClickHouseDeliveryCounts }: any = await import(
          /* @vite-ignore */ analyticsPath
        );
        const trickyId = "id'1\\x";
        const out = await fetchEdgeClickHouseDeliveryCounts([trickyId]);
        expect(out).toEqual({ [trickyId]: 17 });
        expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 5000);
        expect(calls).toHaveLength(1);
        expect(calls[0].body).toContain(
          "uniqExactMerge(views_state) + uniqExactMerge(mutual_views_state)"
        );
        expect(calls[0].body).not.toMatch(/uniqExactMerge\s*\([^)]*\+/i);
        expect(calls[0].body).toContain("WHERE ad_id IN ({adIds:Array(String)})");
        expect(calls[0].body).not.toContain("id'1");
        const parsedUrl = new URL(calls[0].url);
        expect(parsedUrl.searchParams.get("param_adIds")).toBe("['id\\'1\\\\x']");

        // UNKNOWN_TABLE (code 60) falls back to ad_daily_stats with bound params
        vi.resetModules();
        const fbCalls: Array<{ url: string; body: string }> = [];
        globalThis.fetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
          const body = String(init?.body || "");
          fbCalls.push({ url: String(input), body });
          if (body.includes("ad_daily_stats_dedup")) {
            return new Response("Code: 60. DB::Exception: Table default.ad_daily_stats_dedup doesn't exist. (UNKNOWN_TABLE)", {
              status: 404,
              headers: { "x-clickhouse-exception-code": "60" },
            });
          }
          return new Response(JSON.stringify({ ad_id: "ad-fb", total_delivered: "9" }), {
            status: 200,
          });
        }) as any;

        const analyticsPathFb = "../../supabase/functions/campaigns-action/" + "analytics";
        const modFb: any = await import(/* @vite-ignore */ analyticsPathFb);
        expect(await modFb.fetchEdgeClickHouseDeliveryCounts(["ad-fb"])).toEqual({ "ad-fb": 9 });
        expect(fbCalls).toHaveLength(2);
        expect(fbCalls[0].body).toContain("ad_daily_stats_dedup");
        expect(fbCalls[1].body).toContain("default.ad_daily_stats ");
        expect(fbCalls[1].body).toContain("WHERE ad_id IN ({adIds:Array(String)})");

        // Second call during cooldown goes straight to ad_daily_stats
        expect(await modFb.fetchEdgeClickHouseDeliveryCounts(["ad-fb"])).toEqual({ "ad-fb": 9 });
        expect(fbCalls).toHaveLength(3);
        expect(fbCalls[2].body).toContain("default.ad_daily_stats ");

        // UNKNOWN_DATABASE (code 81) must NOT fall back to ad_daily_stats
        vi.resetModules();
        const dbErrCalls: string[] = [];
        globalThis.fetch = vi.fn(async (_input: string | URL, init?: RequestInit) => {
          const body = String(init?.body || "");
          dbErrCalls.push(body);
          return new Response("Code: 81. Database default does not exist", {
            status: 404,
            headers: { "x-clickhouse-exception-code": "81" },
          });
        }) as any;
        const analyticsPathDbErr = "../../supabase/functions/campaigns-action/" + "analytics";
        const modDbErr: any = await import(/* @vite-ignore */ analyticsPathDbErr);
        expect(await modDbErr.fetchEdgeClickHouseDeliveryCounts(["ad-x"])).toEqual({});
        expect(dbErrCalls).toHaveLength(1);

        // Chunks >100 unique IDs into multiple bounded requests
        vi.resetModules();
        const chunkCalls: string[] = [];
        globalThis.fetch = vi.fn(async (input: string | URL) => {
          chunkCalls.push(String(input));
          return new Response("", { status: 200 });
        }) as any;
        const analyticsPathChunk = "../../supabase/functions/campaigns-action/" + "analytics";
        const modChunk: any = await import(/* @vite-ignore */ analyticsPathChunk);
        const ids125 = Array.from({ length: 125 }, (_, i) => `ad-${i}`);
        await modChunk.fetchEdgeClickHouseDeliveryCounts(ids125);
        expect(chunkCalls).toHaveLength(2);
      } finally {
        globalThis.fetch = origFetch;
        if (origDeno === undefined) delete (globalThis as any).Deno;
        else (globalThis as any).Deno = origDeno;
      }
    });
  });

  describe("3. Route telemetry consistency (seen, claimProcessor fallback, mutualHandler, click, poll)", () => {
    it("/api/seen emits mutual_view + cpi=0 for mutual targets, honors x-client-platform, and defaults country to XX", async () => {
      const adId = "11111111-1111-4111-8111-111111111201";
      const email = "mutual-viewer@test.com";
      const servedAt = Date.now() - 5_000;
      const token = signHmac(`${adId}:${email}:${servedAt}`);
      const tokenHash = sha256(token);
      const chEvents: any[] = [];

      const adRow = {
        id: adId,
        user_email: "owner@test.com",
        cost_per_impression: 25,
        impressions: 1000,
        impression_count: 10,
        mutual_impression_count: 0,
        user_frequency_cap: 1,
        campaign_days: 1,
        is_admin_post: false,
        mutual_targets: [email],
      };

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => (k.startsWith("ad:detail:") ? JSON.stringify(adRow) : null)),
          exists: vi.fn(async () => 0),
          hget: vi.fn(async () => "0"),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
          hset: vi.fn(async () => 1),
          sadd: vi.fn(async () => 1),
          expire: vi.fn(async () => 1),
          eval: vi.fn(async () => [1, 50]),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", async () => {
        const actual = await vi.importActual<typeof import("@/lib/ads/eightHourWindowCap")>(
          "@/lib/ads/eightHourWindowCap"
        );
        return {
          ...actual,
          consumeEightHourWindowQuota: vi.fn(async () => ({
            allowed: true,
            limit: 6,
            count: 1,
            resetInSeconds: 3600,
          })),
        };
      });
      vi.doMock("@/lib/impressionBuffer", () => ({
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: false })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
        recordCoalescedAdSeen: vi.fn(async () => 1),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({
          clicksCount: 10,
          isMonetized: false,
          atwTier: "ATW1",
          isExempt: false,
          milestoneNotified: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
        })),
      }));
      vi.doMock("@/lib/earn/claimPostProcess", () => ({ evictExhaustedAdCaches: vi.fn(async () => {}) }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: vi.fn(async (events: any[]) => {
          chEvents.push(...events);
          return true;
        }),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        bufferAdImpressionTelemetry: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/admin/timeseriesBuffer", () => ({
        recordLiveTimeseriesTick: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      vi.doMock("@/lib/targetingEngine", async () => {
        const actual = await vi.importActual<typeof import("@/lib/targetingEngine")>(
          "@/lib/targetingEngine"
        );
        return { ...actual, getEarnTokenCandidateSecrets: () => [TEST_SECRET] };
      });
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: () => ({
              eq: () => ({
                eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
                maybeSingle: async () => ({ data: adRow, error: null }),
                limit: async () => ({ data: [], error: null }),
              }),
            }),
          })),
        },
      }));

      const { POST } = await import("@/app/api/seen/route");
      const res = await POST(
        new NextRequest("http://localhost:3000/api/seen", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-client-platform": "ios",
          },
          body: JSON.stringify({ adId, token, servedAt }),
        })
      );
      expect(res.status).toBe(200);
      expect(chEvents).toHaveLength(1);
      expect(chEvents[0]).toMatchObject({
        event_id: `mutual_view_${adId}_${tokenHash.slice(0, 32)}`,
        interaction_type: "mutual_view",
        cost_per_impression: 0,
        device_type: "mobile_ios",
        country: "XX",
      });
    });

    it("claimProcessor runEarnClaimFallback path emits ClickHouse earn_claim (cpi=0) or view (cpi=rawCpi) with deterministic event_id, device_type, and country XX", async () => {
      const runCase = async (opts: {
        progressAlreadyCounted: boolean;
        headers: Record<string, string>;
      }) => {
        vi.resetModules();
        const chEvents: any[] = [];
        const adId = "11111111-1111-4111-8111-111111111202";
        const tokenHash = sha256(`tok-${opts.progressAlreadyCounted}`);

        vi.doMock("@/lib/earn/claimFallback", () => ({
          runEarnClaimFallback: vi.fn(async () => ({
            rawCpi: 30,
            earnedRateNumber: 15,
            updatedBalance: 115,
            liveClicks: 510,
            atomicViews: 1,
            atomicCap: 3,
            maxCap: 3,
            attentionWorthScore: 0.4,
            isEarnerNowMonetized: true,
            milestoneNotified: false,
            monetizationUnlocked: false,
            atwUpgraded: false,
            transactionReference: "tx-fb-1",
            earningMetadata: null,
          })),
        }));
        vi.doMock("@/lib/earn/claimPostProcess", async () => {
          const actual = await vi.importActual<typeof import("@/lib/earn/claimPostProcess")>(
            "@/lib/earn/claimPostProcess"
          );
          return {
            ...actual,
            checkPreEarnMonetizationGate: vi.fn(async () => ({
              cachedProfPre: { monetized: "true", monetization_clicks: 510, mutuals: [] },
              errorOutput: undefined,
            })),
            checkRetargetCooldownGate: vi.fn(async () => null),
            evictExhaustedAdCaches: vi.fn(async () => {}),
            notifyAtomicEarnMilestones: vi.fn(async () => null),
            recordEarningLedgerSealWeb: vi.fn(async () => {}),
            syncClaimLedgerRow: vi.fn(async () => {}),
          };
        });
        vi.doMock("@/lib/earn/redisSync", () => ({
          syncPostEarnCaches: vi.fn(async () => {}),
          publishEarnSideEffects: vi.fn(async () => {}),
        }));
        vi.doMock("@/lib/redis", () => ({
          default: {
            get: vi.fn(async () => null),
            set: vi.fn(async () => "OK"),
            del: vi.fn(async () => 1),
            sadd: vi.fn(async () => 1),
          },
          isRedisReady: () => true,
        }));
        vi.doMock("@/lib/utils/dbAdmin", () => ({
          default: {
            rpc: vi.fn(async () => ({
              data: null,
              error: { code: "42883", message: "function claim_ad_earning_atomic does not exist" },
            })),
            from: vi.fn(() => ({
              select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { mutuals: [] }, error: null }) }) }),
            })),
          },
        }));
        vi.doMock("@/lib/utils/cache", () => ({
          atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
          getCachedProfile: vi.fn(async () => ({ monetized: "true", monetization_clicks: 510, mutuals: [] })),
        }));
        vi.doMock("@/lib/impressionBuffer", () => ({
          reserveAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: false })),
          releaseAdBudgetSlot: vi.fn(async () => {}),
          bufferAdImpression: vi.fn(async () => {}),
          recordL1UserAdImpression: vi.fn(),
        }));
        vi.doMock("@/lib/clickhouse", () => ({
          streamImpressionsToClickHouse: vi.fn(async (events: any[]) => {
            chEvents.push(...events);
            return true;
          }),
        }));
        vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
          bufferAdImpressionTelemetry: vi.fn(async () => {}),
        }));

        const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
        const out = await processEarnClaim({
          request: new NextRequest("http://localhost:3000/api/earn", {
            method: "POST",
            headers: opts.headers,
          }),
          adId,
          emailKey: "earner@test.com",
          rawCpi: 30,
          bonusSeconds: 5,
          attentionSharePercent: 0.574,
          now: Date.now(),
          logToTerminal: () => {},
          cachedProf: { monetized: "true", monetization_clicks: 510, mutuals: [] },
          adDetail: { id: adId, user_email: "owner@test.com", user_frequency_cap: 3, campaign_days: 1 },
          progressAlreadyCounted: opts.progressAlreadyCounted,
          tokenHash,
        });
        expect(out.errorResponse).toBeUndefined();
        return { chEvents, adId, tokenHash };
      };

      const earnOnly = await runCase({
        progressAlreadyCounted: true,
        headers: { "x-client-platform": "android" },
      });
      expect(earnOnly.chEvents).toHaveLength(1);
      expect(earnOnly.chEvents[0]).toMatchObject({
        event_id: `earn_${earnOnly.adId}_${earnOnly.tokenHash.slice(0, 32)}`,
        interaction_type: "earn_claim",
        cost_per_impression: 0,
        device_type: "mobile_android",
        country: "XX",
      });

      const viewCase = await runCase({
        progressAlreadyCounted: false,
        headers: { "x-client-platform": "ios", "cf-ipcountry": "GH" },
      });
      expect(viewCase.chEvents).toHaveLength(1);
      expect(viewCase.chEvents[0]).toMatchObject({
        event_id: `view_${viewCase.adId}_${viewCase.tokenHash.slice(0, 32)}`,
        interaction_type: "view",
        cost_per_impression: 30,
        device_type: "mobile_ios",
        country: "GH",
      });
    });

    it("mutualHandler passes resolved device_type & country (defaulting to XX) on BOTH primary RPC and 42883 fallback paths, and earn route forwards request", async () => {
      const earnRouteSrc = fs.readFileSync(path.join(REPO_ROOT, "app/api/earn/route.ts"), "utf8");
      expect(earnRouteSrc).toMatch(/processMutualClaim\(\{\s*request,/);

      const chEvents: any[] = [];
      vi.doMock("@/lib/redis", () => ({
        default: { pipeline: () => null },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({
            data: {
              success: true,
              balance: 10,
              prev_clicks: 1,
              clicks: 2,
              monetized: false,
              publisher_email: "pub@test.com",
              mutual_count: 1,
            },
            error: null,
          })),
        },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        incrementCachedMutualCount: vi.fn(async () => 1),
        invalidateCachedProfile: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        bufferAdMutualImpression: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: vi.fn(async (events: any[]) => {
          chEvents.push(...events);
          return true;
        }),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchEarningWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
      }));

      const { processMutualClaim } = await import("@/lib/earn/mutualHandler");
      await processMutualClaim({
        request: new NextRequest("http://localhost:3000/api/earn", {
          method: "POST",
          headers: { "x-client-platform": "android", "x-vercel-ip-country": "KE" },
        }),
        adId: "ad-mut-1",
        emailKey: "v@test.com",
        adDetail: { mutual_targets: ["v@test.com"] },
        tokenHash: "abcd1234abcd1234abcd1234abcd1234abcd",
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(chEvents[0]).toMatchObject({
        interaction_type: "mutual_view",
        device_type: "mobile_android",
        country: "KE",
      });

      // Fallback without request defaults to unknown & XX (never NG)
      chEvents.length = 0;
      await processMutualClaim({
        adId: "ad-mut-2",
        emailKey: "v@test.com",
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(chEvents[0]).toMatchObject({
        device_type: "unknown",
        country: "XX",
      });
    });

    it("click/route.ts and pollVoteHelpers.ts use shared resolveClickHouseDeviceType/Country and emit deterministic event_ids", () => {
      const clickSrc = fs.readFileSync(path.join(REPO_ROOT, "app/api/campaigns/click/route.ts"), "utf8");
      expect(clickSrc).toContain("resolveClickHouseDeviceType(request)");
      expect(clickSrc).toContain("resolveClickHouseCountry(request)");
      expect(clickSrc).not.toContain('"Global"');
      expect(clickSrc).toContain("click_${adId}_${canonicalClickType}_${tokenHash.slice(0, 32)}");

      const pollSrc = fs.readFileSync(
        path.join(REPO_ROOT, "app/api/campaigns/poll/vote/pollVoteHelpers.ts"),
        "utf8"
      );
      expect(pollSrc).toContain("resolveClickHouseDeviceType(request)");
      expect(pollSrc).toContain("resolveClickHouseCountry(request)");
      expect(pollSrc).not.toContain('"Global"');
      expect(pollSrc).toContain("poll_${adId}_${pollTokenHash.slice(0, 32)}");
    });
  });

  describe("4. marketTelemetryBuffer CTA click ClickHouse ordering, deterministic event_id, and Redis-down fallback", () => {
    it("emits deterministic batch-scoped event_id strictly AFTER hdelFields succeeds and suppresses emit on failed hdelFields (primary + missing-RPC fallback)", async () => {
      const adId = "11111111-1111-4111-8111-111111111299";
      const runFlush = async (opts: { hdelFail: boolean; missingRpc?: boolean }) => {
        vi.resetModules();
        const opOrder: string[] = [];
        const emittedEvents: any[] = [];
        let procKeySeen = "";

        const mockRedis = {
          status: "ready",
          eval: vi.fn(async (script: string, _numKeys: number, ...args: any[]) => {
            if (script.includes("RENAME")) {
              const key = String(args[0]);
              if (key.includes("admin_ad_cta_clicks")) {
                procKeySeen = String(args[1]);
                return [`${adId}|buyer@paayh.com|whatsapp`, "3"];
              }
              return [];
            }
            return [];
          }),
          hdel: vi.fn(async () => {
            opOrder.push("hdel");
            if (opts.hdelFail) throw new Error("redis hdel failed");
            return 1;
          }),
          del: vi.fn(async () => 1),
          srem: vi.fn(async () => 1),
          sscan: vi.fn(async () => ["0", []]),
        };

        vi.doMock("@/lib/redis", () => ({
          default: mockRedis,
          isRedisReady: () => true,
          isRedisDegradedOrCooldown: () => false,
        }));
        vi.doMock("@/lib/ads/impressionFlushWorker", () => ({
          recoverOrphanedProcessingKeys: vi.fn(async () => 0),
        }));
        vi.doMock("@/lib/utils/dbAdmin", () => ({
          default: {
            rpc: vi.fn(async (fn: string) => {
              if (opts.missingRpc && fn === "flush_ad_cta_clicks_batch") {
                return { error: { code: "42883", message: "function does not exist" } };
              }
              return { data: 1, error: null };
            }),
          },
        }));
        vi.doMock("@/lib/clickhouse", () => ({
          streamCtaClicksToClickHouse: vi.fn(async (events: any[]) => {
            opOrder.push("clickhouse");
            emittedEvents.push(...events);
            return true;
          }),
        }));

        const { flushMarketTelemetryBuffersToDB } = await import(
          "@/lib/admin/marketTelemetryBuffer"
        );
        await flushMarketTelemetryBuffersToDB();
        await new Promise((r) => setTimeout(r, 20));
        return { opOrder, emittedEvents, procKeySeen };
      };

      const ok = await runFlush({ hdelFail: false });
      expect(ok.opOrder).toEqual(["hdel", "clickhouse"]);
      expect(ok.emittedEvents).toHaveLength(1);
      expect(ok.emittedEvents[0]).toMatchObject({
        ad_id: adId,
        user_email: "buyer@paayh.com",
        click_type: "whatsapp",
        click_delta: 3,
      });
      const expectedEventId = `cta_${sha256(`${ok.procKeySeen}|${adId}|buyer@paayh.com|whatsapp|3`).slice(0, 32)}`;
      expect(ok.emittedEvents[0].event_id).toBe(expectedEventId);

      // Failed hdelFields on primary branch must NOT emit to ClickHouse
      const hdelFailPrimary = await runFlush({ hdelFail: true });
      expect(hdelFailPrimary.emittedEvents).toHaveLength(0);

      // Missing RPC fallback emits after hdelFields when hdel succeeds, suppresses when hdel fails
      const fbOk = await runFlush({ hdelFail: false, missingRpc: true });
      expect(fbOk.opOrder).toEqual(["hdel", "clickhouse"]);
      expect(fbOk.emittedEvents).toHaveLength(1);
      expect(fbOk.emittedEvents[0].event_id).toMatch(/^cta_[0-9a-f]{32}$/);

      const fbHdelFail = await runFlush({ hdelFail: true, missingRpc: true });
      expect(fbHdelFail.emittedEvents).toHaveLength(0);
    });

    it("emits deterministic streamCtaClicksToClickHouse on Redis-down Postgres RPC fallback ONLY when RPC succeeds", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-27T07:00:00.250Z"));
      const adId = "11111111-1111-4111-8111-111111111300";
      const emitted: any[] = [];
      let shouldFailRpc = false;

      vi.doMock("@/lib/redis", () => ({
        default: null,
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => (shouldFailRpc ? { error: new Error("db err") } : { error: null })),
        },
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamCtaClicksToClickHouse: vi.fn(async (events: any[]) => {
          emitted.push(...events);
          return true;
        }),
      }));

      const { bufferAdCtaClick } = await import("@/lib/admin/marketTelemetryBuffer");
      await bufferAdCtaClick(adId, "u@paayh.com", "website");
      await bufferAdCtaClick(adId, "u@paayh.com", "website");
      await vi.runAllTimersAsync();

      expect(emitted).toHaveLength(2);
      expect(emitted[0].event_id).toBe(emitted[1].event_id);
      expect(emitted[0]).toMatchObject({
        ad_id: adId,
        user_email: "u@paayh.com",
        click_type: "website",
        click_delta: 1,
      });

      // Separate second yields a distinct event_id (legitimate later click)
      vi.setSystemTime(new Date("2026-12-27T07:00:01.250Z"));
      await bufferAdCtaClick(adId, "u@paayh.com", "website");
      await vi.runAllTimersAsync();
      expect(emitted).toHaveLength(3);
      expect(emitted[2].event_id).not.toBe(emitted[0].event_id);

      // Failed RPC must NOT emit to ClickHouse
      shouldFailRpc = true;
      await bufferAdCtaClick(adId, "u@paayh.com", "website");
      await vi.runAllTimersAsync();
      expect(emitted).toHaveLength(3);
    });
  });

  describe("5. Analytics parity preserves Math.max(paidViews + mutualViews, chViews)", () => {
    it("preserves Math.max parity in Web campaignAnalytics.ts and Edge analytics.ts", () => {
      const webSrc = fs.readFileSync(path.join(REPO_ROOT, "lib/ads/campaignAnalytics.ts"), "utf8");
      const edgeSrc = fs.readFileSync(
        path.join(REPO_ROOT, "supabase/functions/campaigns-action/analytics.ts"),
        "utf8"
      );
      expect(webSrc).toContain("Math.max(paidViews + mutualViews, chViews)");
      expect(edgeSrc).toContain("Math.max(effectivePaid + effectiveMutual, chViews)");
    });
  });
});
