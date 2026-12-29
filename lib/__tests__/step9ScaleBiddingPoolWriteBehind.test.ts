import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    if (specifier === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts");
    }
    if (specifier === "../_shared/atwEngine.ts") {
      return loadEdgeModule("supabase/functions/_shared/atwEngine.ts", {
        "./cors.ts": { AFFILIATE_EMAILS: new Set<string>() },
      });
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return {
        resolveUserIdByEmailEdge: async () => null,
        primeUserIdCacheEdge: () => {},
        evictUserIdCacheEdge: async () => {},
      };
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts");
    }
    if (specifier === "../_shared/highlightImpressionToken.ts") {
      return {
        HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
        HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 60,
        HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
        HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 60,
        HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 15,
        verifyHighlightImpressionTokenEdge: async () => ({ valid: true }),
      };
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const origDeno = (globalThis as Record<string, unknown>).Deno;
  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
    UPSTASH_REDIS_REST_TOKEN: "fake-upstash-token",
    EARN_TOKEN_SECRET: "test-earn-secret-step9-strong-key-32ch",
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

describe("Step 9 — 500M+ Scale, Bidding, Pool Targeting & Write-Behind Efficiency", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("1. Edge write-behind click progress (tryBufferEdgeUserClickProgress + handleRecordClick)", () => {
    it("buffers click progress in Redis and skips both users.select and increment_user_click_progress on warm cache", async () => {
      const store = new Map<string, string>();
      const hashes = new Map<string, Map<string, number>>();
      const email = "warm@paayh.com";
      store.set(`user:live_clicks:v2:${email}`, "42");
      store.set(
        `user:profile:${email}`,
        JSON.stringify({
          id: "u-warm-1",
          email,
          monetized: "false",
          has_cancelled_monetization: false,
          atw_tier: "ATW1",
          attention_worth_score: 0,
          is_affiliate: false,
          is_career: false,
          last_active_at: new Date().toISOString(),
        }),
      );
      store.set(`user:progress_epoch:${email}`, "1");

      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map((cmd) => {
          const op = String(cmd[0]).toUpperCase();
          if (op === "GET") return { result: store.get(String(cmd[1])) ?? null };
          if (op === "SET") {
            store.set(String(cmd[1]), String(cmd[2]));
            return { result: "OK" };
          }
          if (op === "DEL") {
            store.delete(String(cmd[1]));
            return { result: 1 };
          }
          if (op === "INCRBY") {
            const k = String(cmd[1]);
            const next = (Number(store.get(k) || 0) || 0) + Number(cmd[2]);
            store.set(k, String(next));
            return { result: next };
          }
          if (op === "HINCRBY") {
            const k = String(cmd[1]);
            const f = String(cmd[2]);
            const map = hashes.get(k) || new Map<string, number>();
            const next = (map.get(f) || 0) + Number(cmd[3]);
            map.set(f, next);
            hashes.set(k, map);
            return { result: next };
          }
          if (op === "EVAL") return { result: [1, 9] };
          return { result: "OK" };
        }),
      );

      const helpers = loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set<string>(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({
            monetizationNotified: false,
            atwNotified: false,
          }),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true }),
          upstashPipeline: pipe,
        },
      });

      const clickMod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
        "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
        "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true }),
          isUpstashQuotaCircuitOpen: () => false,
          releaseEdgeLocalRateLimit: () => {},
          upstashPipeline: pipe,
        },
        "../_shared/targeting.ts": {
          computeCampaignBroadeningPlanEdge: () => ({
            effectiveUserCap: 1,
            maxPossibleUserCap: 1,
            isUnpaidPlatform: false,
          }),
        },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: async () => ({
            allowed: true,
            count: 1,
            limit: 2,
            resetInSeconds: 28800,
          }),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "./engagementHelpers.ts": {
          applySeenFallbackWrites: async () => 10,
          evictExhaustedAdCachesEdge: async () => {},
          finalizeSeenUserProgress: vi.fn(async () => {
            throw new Error("should not call finalizeSeenUserProgress on warm buffered hit");
          }),
          handleRecordHighlightImpression: async () => makeJson({ success: true }),
          releaseCampaignBudgetSlotEdge: async () => {},
          reserveCampaignBudgetSlotEdge: async () => ({
            reserved: true,
            exhausted: false,
            fallbackToDbCounter: false,
          }),
          tryBufferEdgeUserClickProgress: helpers.tryBufferEdgeUserClickProgress,
          tryBurnSeenFeedProgressWithStatus: async () => "ok",
          verifySignedFeedTokenEdge: async (p: { body: Record<string, unknown> }) => ({
            ok: true,
            token: String(p.body.token || "tok"),
            nowMs: Date.now(),
            tokenScope: "feed",
          }),
        },
      });

      const usersQueries: string[] = [];
      const rpcCalls: string[] = [];
      const sb = {
        from: (table: string) => {
          const chain: Record<string, unknown> = {};
          chain.select = (cols: string) => {
            if (table === "users") usersQueries.push(cols);
            return chain;
          };
          chain.eq = () => chain;
          chain.maybeSingle = async () => {
            if (table === "addsactive") {
              return {
                data: {
                  id: "ad-warm-1",
                  ad_type: "business",
                  user_email: "adv@paayh.com",
                  is_paused: false,
                  completed_at: null,
                  user_frequency_cap: 1,
                  impressions: 100,
                  impression_count: 9,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          };
          return chain;
        },
        rpc: vi.fn(async (fn: string) => {
          rpcCalls.push(fn);
          return { data: null, error: null };
        }),
      };

      const res = await (
        clickMod.handleRecordClick as (s: unknown, e: string, b: Record<string, unknown>) => Promise<Response>
      )(sb, email, {
        adId: "ad-warm-1",
        clickType: "website",
        token: "tok-warm",
        servedAt: Date.now() - 1000,
        telemetry: [
          { x: 100, y: 200, t: 0, mode: "tap" },
          { x: 101, y: 201, t: 35, mode: "tap" },
          { x: 100, y: 200, t: 82, mode: "tap" },
        ],
      });

      const json = await res.json();
      expect(res.status).toBe(200);
      expect(json.clicksCount).toBe(43);
      expect(json.impressionCount).toBe(10);
      expect(json.atwTier).toBe("ATW1");
      expect(usersQueries).toHaveLength(0);
      expect(rpcCalls).not.toContain("increment_user_click_progress");
      expect(hashes.get("buffer:{user_click_progress}")?.get(email)).toBe(1);
      expect(store.get(`user:live_clicks:v2:${email}`)).toBe("43");
    });

    it("escalates to null on milestone crossing (499 -> 500) and >=30d inactivity, and freezes cancelled users", async () => {
      const makeHelpers = (store: Map<string, string>) => {
        const pipe = vi.fn(async (cmds: Array<Array<string | number>>) =>
          cmds.map((cmd) => {
            const op = String(cmd[0]).toUpperCase();
            if (op === "GET") return { result: store.get(String(cmd[1])) ?? null };
            if (op === "HINCRBY") return { result: 1 };
            if (op === "INCRBY") return { result: 101 };
            return { result: "OK" };
          }),
        );
        const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
          "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
          "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set<string>(), errorResponse: makeError, jsonResponse: makeJson },
          "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: async () => ({}) },
          "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }), upstashPipeline: pipe },
        });
        return { fn: mod.tryBufferEdgeUserClickProgress as (p: Record<string, unknown>) => Promise<Response | null>, pipe };
      };

      // Case A: 499 -> 500 unlock escalation
      const sA = new Map<string, string>([
        ["user:live_clicks:v2:m@paayh.com", "499"],
        [
          "user:profile:m@paayh.com",
          JSON.stringify({
            id: "u1",
            email: "m@paayh.com",
            monetized: "false",
            has_cancelled_monetization: false,
            is_affiliate: false,
            is_career: false,
            atw_tier: "ATW1",
          }),
        ],
        ["user:progress_epoch:m@paayh.com", "0"],
      ]);
      expect(await makeHelpers(sA).fn({ cleanEmail: "m@paayh.com", impressionCount: 5 })).toBeNull();

      // Case B: >=30d inactive escalation
      const sB = new Map<string, string>([
        ["user:live_clicks:v2:old@paayh.com", "50"],
        [
          "user:profile:old@paayh.com",
          JSON.stringify({
            id: "u2",
            email: "old@paayh.com",
            monetized: "false",
            has_cancelled_monetization: false,
            is_affiliate: false,
            is_career: false,
            last_active_at: new Date(Date.now() - 35 * 86_400_000).toISOString(),
          }),
        ],
        ["user:progress_epoch:old@paayh.com", "0"],
      ]);
      expect(await makeHelpers(sB).fn({ cleanEmail: "old@paayh.com", impressionCount: 5 })).toBeNull();

      // Case C: cancelled non-exempt user does not buffer HINCRBY/INCRBY
      const sC = new Map<string, string>([
        ["user:live_clicks:v2:can@paayh.com", "100"],
        [
          "user:profile:can@paayh.com",
          JSON.stringify({
            id: "u3",
            email: "can@paayh.com",
            monetized: "false",
            has_cancelled_monetization: true,
            is_affiliate: false,
            is_career: false,
          }),
        ],
        ["user:progress_epoch:can@paayh.com", "0"],
      ]);
      const hC = makeHelpers(sC);
      const resC = await hC.fn({ cleanEmail: "can@paayh.com", impressionCount: 5 });
      expect(resC?.status).toBe(200);
      const jsonC = await resC!.json();
      expect(jsonC.clicksCount).toBe(100);
      expect(jsonC.isMonetized).toBe(false);
      const writeCmds = hC.pipe.mock.calls.flatMap((call) => call[0] as Array<Array<string | number>>);
      expect(writeCmds.some((c) => c[0] === "HINCRBY" && String(c[1]).includes("user_click_progress"))).toBe(false);
      expect(writeCmds.some((c) => c[0] === "INCRBY")).toBe(false);

      // Case D: partial cached profile missing monetization flags escalates to sync Postgres
      const sD = new Map<string, string>([
        ["user:live_clicks:v2:partial@paayh.com", "25"],
        ["user:profile:partial@paayh.com", JSON.stringify({ id: "u4", email: "partial@paayh.com", balance: 500 })],
        ["user:progress_epoch:partial@paayh.com", "0"],
      ]);
      expect(await makeHelpers(sD).fn({ cleanEmail: "partial@paayh.com", impressionCount: 5 })).toBeNull();
    });
  });

  describe("2. Web click & pollVoteHelpers use mode: 'buffered'", () => {
    it("passes mode: 'buffered' to recordUserClickProgress in both click route and pollVoteHelpers", () => {
      const clickSrc = fs.readFileSync(path.join(process.cwd(), "app/api/campaigns/click/route.ts"), "utf8");
      const pollSrc = fs.readFileSync(
        path.join(process.cwd(), "app/api/campaigns/poll/vote/pollVoteHelpers.ts"),
        "utf8",
      );
      expect(clickSrc).toMatch(/recordUserClickProgress\(\{[\s\S]*?mode:\s*"buffered"[\s\S]*?\}\)/);
      expect(pollSrc).toMatch(/recordUserClickProgress\(\{[\s\S]*?mode:\s*"buffered"[\s\S]*?\}\)/);
    });
  });

  describe("3. flush-impressions lock TTL (120s) & structured shard error logging", () => {
    it("acquires PX 120000 lock, logs shard errors as structured JSON, and reports failedJobs without aborting siblings", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const setMock = vi.fn(async () => "OK");
      const evalMock = vi.fn(async () => 1);
      const prevSecret = process.env.CRON_SECRET;
      process.env.CRON_SECRET = "test-cron-secret-step9";

      try {
        vi.doMock("@/lib/redis", () => ({
          default: { status: "ready", set: setMock, eval: evalMock },
          isRedisReady: () => true,
        }));
        vi.doMock("@/lib/impressionBuffer", () => ({
          flushImpressionBuffersToDB: vi.fn(async () => ({
            flushedImpressions: 5,
            flushedClicks: 2,
            flushedUserAdImpressions: 3,
            flushedUserClickProgress: 4,
          })),
        }));
        vi.doMock("@/lib/atwBuffer", () => ({
          flushAtwScoreBufferToDB: vi.fn(async () => {
            throw new Error("atw shard boom");
          }),
        }));
        vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
          flushMarketTelemetryBuffersToDB: vi.fn(async () => ({
            flushedCtaClicks: 1,
            flushedImpressions: 2,
          })),
        }));
        vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
          flushBookmarkBuffersToDB: vi.fn(async () => ({
            flushedMessages: 0,
            flushedCounts: 0,
            flushedViews: 0,
            cleanedBookmarkRows: 0,
          })),
        }));
        vi.doMock("@/lib/analytics/trafficRollupService", () => ({
          flushTrafficRollupsToDB: vi.fn(async () => ({
            flushedDays: 1,
            flushedGeoRows: 2,
          })),
        }));
        vi.doMock("@/lib/utils/dbAdmin", () => ({
          default: {
            rpc: vi.fn(async (name: string) =>
              name === "flush_affiliate_yield_shards_atomic"
                ? { error: { code: "57014", message: "statement timeout" } }
                : { error: null },
            ),
          },
        }));

        const { GET } = await import("../../app/api/cron/flush-impressions/route");
        const res = await GET(
          new NextRequest("http://localhost/api/cron/flush-impressions", {
            headers: { authorization: "Bearer test-cron-secret-step9" },
          }),
        );
        const json = await res.json();
        expect(res.status).toBe(500);
        expect(setMock).toHaveBeenCalledWith("lock:flush:impressions:ad_impressions", expect.any(String), "PX", 30_000, "NX");
        expect(setMock).toHaveBeenCalledWith("lock:flush:impressions:atw_scores", expect.any(String), "PX", 30_000, "NX");
        expect(setMock).toHaveBeenCalledWith("lock:flush:impressions:yield_shards", expect.any(String), "PX", 30_000, "NX");
        expect(json.flushedImpressions).toBe(5);
        expect(json.flushedTrafficDays).toBe(1);
        expect(json.failedJobs).toEqual(expect.arrayContaining(["atw_score_buffer", "affiliate_yield_shards"]));

        const loggedPayloads = errSpy.mock.calls.map((c) => {
          try {
            return JSON.parse(String(c[0]));
          } catch {
            return null;
          }
        }).filter(Boolean);
        expect(loggedPayloads.some((p) => p.event === "flush_impressions_shard_error" && p.job === "atw_score_buffer")).toBe(true);
        expect(loggedPayloads.some((p) => p.event === "flush_impressions_shard_error" && p.job === "affiliate_yield_shards")).toBe(true);
      } finally {
        process.env.CRON_SECRET = prevSecret;
      }
    });
  });

  describe("4. bookmarkService explicit column projection (no SELECT *)", () => {
    it("uses explicit column projection on addsactive and never writes SELECT *", () => {
      const src = fs.readFileSync(path.join(process.cwd(), "lib/bookmarks/bookmarkService.ts"), "utf8");
      expect(src).not.toMatch(/\.from\("addsactive"\)\s*\.select\("\*"\)/);
      expect(src).toContain("BOOKMARK_AD_SELECT_FIELDS");
      expect(src).toContain("admin_statement");
      expect(src).toContain("bookmark_count");
      expect(src).toContain("last_bookmark_message");
      expect(src).toContain("last_bookmark_message_at");
    });
  });

  describe("5. Stage 0 psychographic targeting strictness", () => {
    it("rankAndFilterTargetedAds never relaxes psychographics on Stage 0 campaigns even when < 15 strict matches", async () => {
      const { rankAndFilterTargetedAds } = await import("../targeting/ranker");
      const viewer = {
        email: "viewer@example.com",
        country: "Nigeria",
        state: "Lagos",
        gender: "Female",
        age: 28,
        interest: ["Fashion"],
      };
      const stage0Mismatch = {
        id: "ad-stage0-mismatch",
        user_email: "adv@example.com",
        country: "Nigeria",
        interest: ["Crypto"],
        impressions: 1000,
        impression_count: 10,
        broadening_stage: 0,
        created_at: new Date().toISOString(),
        campaign_days: 7,
      };
      const stage1Broadened = {
        id: "ad-stage1-broadened",
        user_email: "adv2@example.com",
        country: "Nigeria",
        interest: ["Crypto"],
        impressions: 1000,
        impression_count: 10,
        broadening_stage: 1,
        created_at: new Date(Date.now() - 6 * 86_400_000).toISOString(),
        campaign_days: 7,
      };

      const ranked = rankAndFilterTargetedAds([stage0Mismatch, stage1Broadened], viewer, {
        minResults: 15,
        allowNearestFallback: false,
      });
      expect(ranked.map((a) => a.id)).toEqual(["ad-stage1-broadened"]);
    });

    it("feedCandidateResolver and Edge feedAds no longer pass allowRolloverPsychographics: true on Stage 0", () => {
      const resolverSrc = fs.readFileSync(
        path.join(process.cwd(), "app/api/feed/feedCandidateResolver.ts"),
        "utf8",
      );
      expect(resolverSrc).not.toMatch(/broadeningStage:\s*0[\s\S]{0,80}allowRolloverPsychographics:\s*true|allowRolloverPsychographics:\s*true[\s\S]{0,80}broadeningStage:\s*0/);

      const edgeFeedSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/feedAds.ts"),
        "utf8",
      );
      expect(edgeFeedSrc).toContain("allowRolloverPsychographics: plan.broadeningStage >= 1");
      expect(edgeFeedSrc).not.toContain("relaxedGeoDemoFresh");
      expect(edgeFeedSrc).not.toMatch(/broadeningStage:\s*0[\s\S]{0,80}allowRolloverPsychographics:\s*true|allowRolloverPsychographics:\s*true[\s\S]{0,80}broadeningStage:\s*0/);

      const rankerSrc = fs.readFileSync(
        path.join(process.cwd(), "lib/targeting/ranker.ts"),
        "utf8",
      );
      expect(rankerSrc).not.toContain("const relaxedEval = evaluateAdTargeting");
    });
  });

  describe("6. Highlights highestBid currency + JSON/CSV interest & localized details floor", () => {
    it("parses JSON-array/CSV interests accurately and isolates NGN vs USD bids", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/highlights/highlightLifecycle", async () => {
        const actual = await vi.importActual<typeof import("../highlights/highlightLifecycle")>(
          "../highlights/highlightLifecycle",
        );
        return { ...actual, isHighlightCurrentlyActive: () => true };
      });
      const rows = [
        { bid_price: 999999, interest: "Tech", country: "United States" },
        { bid_price: 9000, interest: "Biotech", country: "Nigeria" },
        { bid_price: 4200, interest: '["Tech","Finance"]', country: "Nigeria" },
        { bid_price: 3800, interest: "Sports, Tech", country: "Nigeria" },
      ];
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {},
        supabaseReadOnly: {
          from: () => {
            const chain: Record<string, unknown> = {};
            chain.select = () => chain;
            chain.eq = () => chain;
            chain.ilike = () => chain;
            chain.in = () => chain;
            chain.or = () => chain;
            chain.order = () => chain;
            chain.limit = async () => ({ data: rows, error: null });
            return chain;
          },
        },
      }));

      const { handleHighestBidQuery } = await import("../../app/api/highlights/highlightsPool");
      const ngRes = await handleHighestBidQuery("Tech", "status", "Nigeria");
      const ngJson = await ngRes.json();
      expect(ngJson.highestBid).toBe(4200);
      expect(ngJson.currency).toBe("NGN");

      const usRes = await handleHighestBidQuery("Tech", "status", "United States");
      const usJson = await usRes.json();
      expect(usJson.highestBid).toBe(999999);
      expect(usJson.currency).toBe("USD");
    });

    it("pre-filters country/currency in SQL and scans up to 200 rows before LIMIT so cross-currency bids never starve NGN/USD", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/highlights/highlightLifecycle", async () => {
        const actual = await vi.importActual<typeof import("../highlights/highlightLifecycle")>(
          "../highlights/highlightLifecycle",
        );
        return { ...actual, isHighlightCurrentlyActive: () => true };
      });
      const callLog: Array<{ op: string; args: unknown[] }> = [];
      let capturedLimit = 0;
      const rows = [
        ...Array.from({ length: 60 }, (_, idx) => ({
          bid_price: 500000 + idx,
          interest: "Tech",
          country: "United States",
        })),
        { bid_price: 45000, interest: "Tech", country: "Nigeria" },
      ];
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {},
        supabaseReadOnly: {
          from: () => {
            let filterMode: "ngn" | "usd" | null = null;
            const chain: Record<string, unknown> = {};
            chain.select = () => chain;
            chain.eq = (...args: unknown[]) => {
              callLog.push({ op: "eq", args });
              return chain;
            };
            chain.neq = (...args: unknown[]) => {
              callLog.push({ op: "neq", args });
              return chain;
            };
            chain.not = (...args: unknown[]) => {
              callLog.push({ op: "not", args });
              if (args[0] === "country" && args[1] === "in") filterMode = "usd";
              return chain;
            };
            chain.ilike = (...args: unknown[]) => {
              callLog.push({ op: "ilike", args });
              return chain;
            };
            chain.in = () => chain;
            chain.or = (...args: unknown[]) => {
              callLog.push({ op: "or", args });
              if (String(args[0]).includes("country.is.null")) filterMode = "ngn";
              return chain;
            };
            chain.order = () => chain;
            chain.limit = async (n: number) => {
              capturedLimit = n;
              const filtered =
                filterMode === "ngn"
                  ? rows.filter((r) => r.country === "Nigeria")
                  : filterMode === "usd"
                    ? rows.filter((r) => r.country === "United States")
                    : rows;
              const sorted = [...filtered].sort((a, b) => b.bid_price - a.bid_price);
              return { data: sorted.slice(0, n), error: null };
            };
            return chain;
          },
        },
      }));

      const { handleHighestBidQuery } = await import("../../app/api/highlights/highlightsPool");
      const ngRes = await handleHighestBidQuery("Tech", "feed", "Nigeria");
      const ngJson = await ngRes.json();
      expect(capturedLimit).toBe(200);
      expect(ngJson.highestBid).toBe(45000);
      expect(callLog.some((c) => c.op === "or" && String(c.args[0]).includes("country.is.null"))).toBe(true);

      const usRes = await handleHighestBidQuery("Tech", "feed", "United States");
      const usJson = await usRes.json();
      expect(usJson.highestBid).toBe(500059);
      expect(callLog.some((c) => c.op === "not" && c.args[0] === "country")).toBe(true);
    });

    it("highlightsMatcher applies minPool=20 per surface so 25 strict status highlights never starve feed fallbacks", async () => {
      const { matchAndFormatSharedHighlights } = await import("../../app/api/highlights/highlightsMatcher");
      const nowIso = new Date().toISOString();
      const rawHighlights = [
        ...Array.from({ length: 25 }, (_, i) => ({
          id: `st-${i}`,
          highlight_type: "status",
          country: "Nigeria",
          interest: ["Tech"],
          created_at: nowIso,
          campaign_days: 3,
          is_bidded: true,
          bid_price: 5000,
        })),
        {
          id: "fd-fallback-1",
          highlight_type: "feed",
          country: "Ghana",
          interest: ["Cooking"],
          created_at: nowIso,
          campaign_days: 3,
          is_bidded: true,
          bid_price: 30000,
        },
      ];
      const matched = matchAndFormatSharedHighlights({
        rawHighlights,
        interests: ["Tech"],
        resolvedCountry: "Nigeria",
        resolvedState: "Lagos",
        resolvedCity: "Lagos",
        limit: 10,
      });
      expect(matched.some((h: { id: string }) => h.id === "fd-fallback-1")).toBe(true);
    });

    it("poolLoader widens bounded slice limits while staying within MAX_POOL_ZSET_MEMBERS (400)", () => {
      const poolSrc = fs.readFileSync(path.join(process.cwd(), "lib/feed/poolLoader.ts"), "utf8");
      const fnStart = poolSrc.indexOf("function getSliceLimitsForCategory");
      expect(fnStart).toBeGreaterThan(-1);
      const fnSlice = poolSrc.slice(fnStart, fnStart + 800);
      const matches = [...fnSlice.matchAll(/return\s*\{\s*main:\s*(\d+),\s*standard:\s*(\d+),\s*rollover:\s*(\d+)\s*\};/g)];
      expect(matches.length).toBeGreaterThanOrEqual(4);
      const defaultMatch = matches[matches.length - 1];
      const main = Number(defaultMatch[1]);
      const standard = Number(defaultMatch[2]);
      const rollover = Number(defaultMatch[3]);
      expect(main).toBeGreaterThan(80);
      expect(main + standard + rollover).toBeLessThanOrEqual(400);
    });

    it("GET /api/highlights/details uses localized canonical NGN floor for USD-country highlights", async () => {
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "owner@paayh.com"),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingHighlightMetrics: async (list: unknown[]) => list,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: (table: string) => {
            const chain: Record<string, unknown> = {};
            chain.select = () => chain;
            chain.eq = () => chain;
            chain.maybeSingle = async () =>
              table === "newsactive"
                ? {
                    data: {
                      id: "hl-us-1",
                      user_email: "owner@paayh.com",
                      country: "United States",
                      highlight_type: "feed",
                      campaign_days: 2,
                      is_bidded: false,
                      total_cost: 0,
                      boosted_amount: 0,
                      is_admin_post: false,
                    },
                    error: null,
                  }
                : table === "users"
                  ? { data: { country: "United States" }, error: null }
                  : { data: null, error: null };
            return chain;
          },
        },
      }));

      const { GET } = await import("../../app/api/highlights/details/route");
      const res = await GET(new NextRequest("http://localhost/api/highlights/details?id=hl-us-1"));
      const json = await res.json();
      expect(res.status).toBe(200);
      // $75/day * 1500 = ₦112,500/day * 2 days = ₦225,000
      expect(json.originalTotalCost).toBe(225000);
    });
  });

  describe("7. Non-transactional newsactive SQL migration", () => {
    it("omits BEGIN/COMMIT, uses CONCURRENTLY, and keeps superset & exact-case indexes", () => {
      const sql = fs.readFileSync(
        path.join(process.cwd(), "supabase/migrations/20261227000000_newsactive_country_pool_index_and_dedup.sql"),
        "utf8",
      );
      expect(sql).not.toMatch(/^\s*BEGIN\s*;/im);
      expect(sql).not.toMatch(/^\s*COMMIT\s*;/im);
      expect(sql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_newsactive_country_type_bidded_bid");
      expect(sql).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_newsactive_lower_email;");
      expect(sql).toContain("DROP INDEX CONCURRENTLY IF EXISTS public.idx_newsactive_lower_user_email;");
      expect(sql).not.toMatch(/DROP INDEX[^\n]*idx_newsactive_lower_user_created/i);
      expect(sql).not.toMatch(/DROP INDEX[^\n]*idx_newsactive_user_email_created/i);
    });
  });
});
