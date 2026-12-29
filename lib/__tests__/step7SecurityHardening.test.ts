import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildResampledTelemetrySignature,
  buildTelemetryReplayKeySet,
} from "@/lib/earn/pohValidator";

const TEST_SECRET = "step7-strong-test-earn-secret-32chars!!";

const VALID_TAP_TELEMETRY = [
  { x: 100, y: 200, t: 0, mode: "tap" },
  { x: 102, y: 201, t: 42, mode: "tap" },
  { x: 101, y: 203, t: 95, mode: "tap" },
];

const VALID_SWIPE_10 = Array.from({ length: 10 }, (_, i) => ({
  x: 40 + i * 22,
  y: 120 + (i % 2 === 0 ? 0 : 6) + Math.round(Math.sin(i) * 4),
  t: i * 38,
  p: 0.45 + (i % 3) * 0.06,
  mode: "swipe" as const,
}));

function signSha256(payload: string, secret = TEST_SECRET): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function signSha384(payload: string, secret = TEST_SECRET): string {
  return crypto.createHmac("sha384", secret).update(payload).digest("hex");
}

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {}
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

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    UPSTASH_REDIS_REST_URL: "https://fake-upstash.example.com",
    UPSTASH_REDIS_REST_TOKEN: "fake-upstash-token",
    EARN_TOKEN_SECRET: TEST_SECRET,
    DENO_ENV: "test",
    ...(mocks.env || {}),
  };

  const denoStub = {
    env: { get: (key: string) => envMap[key] },
  };

  const customRequire = (specifier: string) => {
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/bufferShards.ts" || specifier === "./bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts");
    }
    if (specifier === "../_shared/geoDistribution.ts") {
      return loadEdgeModule("supabase/functions/_shared/geoDistribution.ts", {
        env: mocks.env,
        moduleExports: {
          "./bufferShards.ts": loadEdgeModule("supabase/functions/_shared/bufferShards.ts"),
          "./rateLimit.ts": mocks.moduleExports?.["../_shared/rateLimit.ts"] || { upstashPipeline: async () => [] },
        },
      });
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("exports", "require", "module", "Deno", transpiled);
  fn(mod.exports, customRequire, mod, denoStub);
  return mod.exports;
}

describe("Step 7 Security Hardening", () => {
  const origEarnSecret = process.env.EARN_TOKEN_SECRET;
  const origBmSecret = process.env.BOOKMARK_SEND_TOKEN_SECRET;
  const origAuth0 = process.env.AUTH0_SECRET;
  const origNextAuth = process.env.NEXTAUTH_SECRET;
  const origNodeEnv = process.env.NODE_ENV;
  const origVitest = process.env.VITEST;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.EARN_TOKEN_SECRET = TEST_SECRET;
    delete process.env.BOOKMARK_SEND_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    delete process.env.NEXTAUTH_SECRET;
  });

  afterEach(() => {
    if (origEarnSecret === undefined) delete process.env.EARN_TOKEN_SECRET;
    else process.env.EARN_TOKEN_SECRET = origEarnSecret;
    if (origBmSecret === undefined) delete process.env.BOOKMARK_SEND_TOKEN_SECRET;
    else process.env.BOOKMARK_SEND_TOKEN_SECRET = origBmSecret;
    if (origAuth0 === undefined) delete process.env.AUTH0_SECRET;
    else process.env.AUTH0_SECRET = origAuth0;
    if (origNextAuth === undefined) delete process.env.NEXTAUTH_SECRET;
    else process.env.NEXTAUTH_SECRET = origNextAuth;
    (process.env as Record<string, string | undefined>).NODE_ENV = origNodeEnv;
    if (origVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = origVitest;
    vi.useRealTimers();
  });

  describe("1. Web /api/campaigns/click telemetry replay, lock release & impErr fail-closed", () => {
    function setupClickMocks(opts: {
      ad: Record<string, unknown>;
      email?: string;
      setImpl?: (key: string) => Promise<string | null>;
      impErr?: { message: string } | null;
      dbViewCount?: number;
      windowAllowed?: boolean;
    }) {
      const email = opts.email || "clicker@paayh.com";
      const adId = String(opts.ad.id);
      const deletedKeys: string[] = [];
      const evalReleased: string[] = [];
      const redisSet = vi.fn(async (key: string) => {
        if (opts.setImpl) return opts.setImpl(key);
        return "OK";
      });
      const redisDel = vi.fn(async (key: string) => {
        deletedKeys.push(key);
        return 1;
      });
      const redisEval = vi.fn(async (_lua: string, _numKeys: number, key: string) => {
        if (String(key).startsWith("used:telemetry:")) {
          evalReleased.push(String(key));
          return 1;
        }
        return [opts.windowAllowed === false ? 0 : 1, 1, 28800];
      });
      const recordCoalescedAdSeen = vi.fn(async () => 11);
      const recordUserClickProgress = vi.fn(async () => ({
        clicksCount: 11,
        isMonetized: false,
        atwTier: "ATW1",
        attentionWorthScore: 0.1,
        isExempt: false,
        monetizationUnlocked: false,
        atwUpgraded: false,
        milestoneNotified: false,
      }));
      const reserveAdBudgetSlot = vi.fn(async () => ({
        reserved: true,
        exhausted: false,
        fallbackToDbCounter: false,
      }));
      const recordFraudIntercepted = vi.fn(async () => {});

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => (k === `ad:detail:${adId}` ? JSON.stringify(opts.ad) : null)),
          set: redisSet,
          del: redisDel,
          eval: redisEval,
          exists: vi.fn(async () => 0),
          hget: vi.fn(async () => null),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/feed/feedCaches", () => ({
        l1AdDetailsCache: new Map([[adId, { ad: opts.ad, expiresAt: Date.now() + 60_000 }]]),
        AD_SELECT_FIELDS: "id",
        AD_SELECT_FIELDS_FALLBACK: "id",
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: vi.fn(async () => {}),
        recordCoalescedAdSeen,
        reserveAdBudgetSlot,
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress,
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted,
      }));
      vi.doMock("@/lib/security/kinematicsEvaluator", () => ({
        evaluateKinematics: () => ({ isHuman: true, score: 0 }),
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        bufferAdCtaClick: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchImpressionWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            delete: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => {
              if (table === "ad_impressions") {
                if (opts.impErr) return { data: null, error: opts.impErr };
                return { data: { view_count: opts.dbViewCount ?? 0 }, error: null };
              }
              return { data: null, error: null };
            }),
          })),
          rpc: vi.fn(async () => ({
            data: { allowed: opts.windowAllowed !== false, count: 1, limit: 2, reset_in_seconds: 28800 },
            error: null,
          })),
        },
      }));

      return {
        deletedKeys,
        evalReleased,
        redisSet,
        recordCoalescedAdSeen,
        recordUserClickProgress,
        reserveAdBudgetSlot,
        recordFraudIntercepted,
      };
    }

    it("blocks replayed telemetry with 403 FRAUD_INTERCEPTED and releases the 15s click lock + partial telemetry locks", async () => {
      const adId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const email = "replay@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);
      let telemetryCalls = 0;

      const mocks = setupClickMocks({
        email,
        ad: {
          id: adId,
          ad_type: "business",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          impressions: 100,
          impression_count: 5,
        },
        setImpl: async (k) => {
          if (k.startsWith("used:telemetry:")) {
            telemetryCalls += 1;
            return telemetryCalls === 1 ? "OK" : null;
          }
          return "OK";
        },
      });

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            adId,
            clickType: "website",
            token,
            servedAt,
            telemetry: VALID_TAP_TELEMETRY,
          }),
        })
      );
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("FRAUD_INTERCEPTED");
      expect(mocks.recordFraudIntercepted).toHaveBeenCalledWith(adId);
      expect(mocks.deletedKeys).toContain(`lock:click:${email}:${adId}:website`);
      expect(mocks.evalReleased.length).toBe(1);
    });

    it("fails closed with 503 REPLAY_GUARD_UNAVAILABLE on Redis telemetry SET error and releases locks", async () => {
      const adId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const email = "outage@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);

      const mocks = setupClickMocks({
        email,
        ad: {
          id: adId,
          ad_type: "business",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          impressions: 100,
          impression_count: 5,
        },
        setImpl: async (k) => {
          if (k.startsWith("used:telemetry:")) throw new Error("ECONNRESET");
          return "OK";
        },
      });

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            adId,
            clickType: "website",
            token,
            servedAt,
            telemetry: VALID_TAP_TELEMETRY,
          }),
        })
      );
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(mocks.deletedKeys).toContain(`lock:click:${email}:${adId}:website`);
    });

    it("releases click dedup + telemetry locks on owner click and window-capped early returns", async () => {
      const adId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const email = "owner@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);

      const ownerMocks = setupClickMocks({
        email,
        ad: {
          id: adId,
          ad_type: "business",
          user_email: email,
          is_paused: false,
          completed_at: null,
          impressions: 100,
          impression_count: 5,
        },
      });
      const { POST } = await import("@/app/api/campaigns/click/route");
      const ownerRes = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "website", token, servedAt, telemetry: VALID_TAP_TELEMETRY }),
        })
      );
      expect(ownerRes.status).toBe(200);
      expect((await ownerRes.json()).isOwner).toBe(true);
      expect(ownerMocks.deletedKeys).toContain(`lock:click:${email}:${adId}:website`);
      expect(ownerMocks.evalReleased.length).toBeGreaterThan(0);

      vi.resetModules();
      const adId2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const viewer = "capped@paayh.com";
      const token2 = signSha256(`${adId2}:${viewer}:${servedAt}`);
      const capMocks = setupClickMocks({
        email: viewer,
        windowAllowed: false,
        ad: {
          id: adId2,
          ad_type: "business",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          impressions: 100,
          impression_count: 5,
        },
      });
      const { POST: POST2 } = await import("@/app/api/campaigns/click/route");
      const capRes = await POST2(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: adId2, clickType: "website", token: token2, servedAt, telemetry: VALID_TAP_TELEMETRY }),
        })
      );
      expect(capRes.status).toBe(200);
      expect((await capRes.json()).windowCapped).toBe(true);
      expect(capMocks.deletedKeys).toContain(`lock:click:${viewer}:${adId2}:website`);
      expect(capMocks.evalReleased.length).toBeGreaterThan(0);
    });

    it("does NOT fail open to 0 views when ad_impressions lookup returns impErr", async () => {
      const adId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      const email = "imperr@paayh.com";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:${email}:${servedAt}`);

      const mocks = setupClickMocks({
        email,
        impErr: { message: "db timeout" },
        ad: {
          id: adId,
          ad_type: "business",
          user_email: "owner@paayh.com",
          is_paused: false,
          completed_at: null,
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 5,
          user_frequency_cap: 1,
        },
      });

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, clickType: "website", token, servedAt, telemetry: VALID_TAP_TELEMETRY }),
        })
      );
      expect(res.status).toBe(200);
      expect(mocks.reserveAdBudgetSlot).not.toHaveBeenCalled();
      expect(mocks.recordCoalescedAdSeen).not.toHaveBeenCalled();
      expect(mocks.recordUserClickProgress).not.toHaveBeenCalled();
    });
  });

  describe("2. Poll vote strict PoH telemetry, progress gating & impErr fail-closed", () => {
    it("Web POST /api/campaigns/poll/vote rejects missing and empty telemetry with 403 FRAUD_INTERCEPTED", async () => {
      const fraudSpy = vi.fn(async () => {});
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "v@paayh.com") }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: fraudSpy }));
      vi.doMock("@/lib/redis", () => ({ default: {}, isRedisReady: () => false }));

      const { POST } = await import("@/app/api/campaigns/poll/vote/route");
      const adId = "12121212-1212-4212-8212-121212121212";
      const servedAt = Date.now();
      const token = signSha256(`${adId}:v@paayh.com:${servedAt}`);

      const resMissing = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/poll/vote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, optionIndex: 0, token, servedAt }),
        })
      );
      expect(resMissing.status).toBe(403);
      expect((await resMissing.json()).code).toBe("FRAUD_INTERCEPTED");

      const resEmpty = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/poll/vote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId, optionIndex: 0, token, servedAt, telemetry: [] }),
        })
      );
      expect(resEmpty.status).toBe(403);
      expect((await resEmpty.json()).code).toBe("FRAUD_INTERCEPTED");
      expect(fraudSpy).toHaveBeenCalledTimes(2);
    });

    it("Web pollVoteHelpers skips click progress when recordCoalescedAdSeen throws or impErr occurs, and fails closed on Redis burn throw", async () => {
      const recordSeen = vi.fn(async () => {
        throw new Error("seen db down");
      });
      const recordProgress = vi.fn(async () => ({
        clicksCount: 1,
        isMonetized: false,
        atwTier: "ATW1",
        attentionWorthScore: 0.1,
        isExempt: false,
        monetizationUnlocked: false,
        atwUpgraded: false,
        milestoneNotified: false,
      }));
      let throwOnBurn = false;
      let impErrVal: { message: string } | null = null;

      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async (k: string) => {
            if (throwOnBurn && k.startsWith("used:feed_progress:")) throw new Error("redis down");
            return "OK";
          }),
          del: vi.fn(async () => 1),
          exists: vi.fn(async () => 0),
          hget: vi.fn(async () => null),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdSeen: recordSeen,
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: recordProgress,
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () =>
              impErrVal ? { data: null, error: impErrVal } : { data: { view_count: 0 }, error: null }
            ),
          })),
        },
      }));

      const { processNewPollVoteSideEffects } = await import("@/app/api/campaigns/poll/vote/pollVoteHelpers");
      const req = new NextRequest("http://localhost:3000/api/campaigns/poll/vote", { method: "POST" });
      const targetAd = {
        id: "ad-poll-gate",
        user_email: "owner@paayh.com",
        impressions: 100,
        impression_count: 5,
        cost_per_impression: 25,
        user_frequency_cap: 1,
      };

      // Case 1: recordCoalescedAdSeen throws -> recordUserClickProgress NOT called
      await processNewPollVoteSideEffects({
        request: req,
        body: {},
        adId: "ad-poll-gate",
        emailLower: "u1@paayh.com",
        adOwnerEmail: "owner@paayh.com",
        targetAd,
        token: "tok-1",
        validSignedToken: true,
        isRecentlyCompleted: false,
        now: Date.now(),
      });
      expect(recordSeen).toHaveBeenCalledTimes(1);
      expect(recordProgress).not.toHaveBeenCalled();

      // Case 2: impErr -> recordCoalescedAdSeen & recordUserClickProgress NOT called
      recordSeen.mockClear();
      impErrVal = { message: "db error" };
      await processNewPollVoteSideEffects({
        request: req,
        body: {},
        adId: "ad-poll-gate",
        emailLower: "u2@paayh.com",
        adOwnerEmail: "owner@paayh.com",
        targetAd,
        token: "tok-2",
        validSignedToken: true,
        isRecentlyCompleted: false,
        now: Date.now(),
      });
      expect(recordSeen).not.toHaveBeenCalled();
      expect(recordProgress).not.toHaveBeenCalled();

      // Case 3: Redis burn throw -> progressUnavailable: true
      impErrVal = null;
      throwOnBurn = true;
      const out = await processNewPollVoteSideEffects({
        request: req,
        body: {},
        adId: "ad-poll-gate",
        emailLower: "u3@paayh.com",
        adOwnerEmail: "owner@paayh.com",
        targetAd,
        token: "tok-3",
        validSignedToken: true,
        isRecentlyCompleted: false,
        now: Date.now(),
      });
      expect(out.progressUnavailable).toBe(true);
      expect(recordProgress).not.toHaveBeenCalled();
    });

    it("Edge handleVotePoll rejects missing telemetry (403) and does NOT call increment_user_click_progress when record_ad_seen & fallback fail", async () => {
      const rpc = vi.fn(async (name: string) => {
        if (name === "vote_ad_poll_atomic") {
          return {
            data: { success: true, already_voted: false, option_index: 0, counts: [1, 0], total_votes: 1, percentages: [100, 0] },
            error: null,
          };
        }
        if (name === "record_ad_seen") {
          return { data: null, error: { message: "seen failed" } };
        }
        if (name === "increment_user_click_progress") {
          return { data: [{ new_click_count: 2 }], error: null };
        }
        return { data: null, error: null };
      });

      const makeJson = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      const { handleVotePoll } = loadEdgeModule("supabase/functions/campaigns-action/engagementPollVote.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1" }) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set(),
            errorResponse: (msg: string, s = 400, extra = {}) => makeJson({ success: false, error: msg, ...extra }, s),
            jsonResponse: makeJson,
          },
          "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
          "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: async () => ({}) },
          "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }), upstashPipeline: async () => null },
          "./engagementHelpers.ts": {
            getFeedSigningCandidateSecrets: () => [TEST_SECRET],
            tryBurnSeenFeedProgressWithStatus: async () => "ok",
            applySeenFallbackWrites: async () => undefined,
          },
        },
      }) as { handleVotePoll: (sb: unknown, e: string, b: Record<string, unknown>) => Promise<Response> };

      const sb = {
        rpc,
        from: (table: string) => ({
          select: () => {
            const chain: Record<string, unknown> = {
              eq: () => chain,
              maybeSingle: async () =>
                table === "addsactive"
                  ? {
                      data: {
                        id: "ad-ep1",
                        user_email: "owner@paayh.com",
                        is_paused: false,
                        completed_at: null,
                        impressions: 100,
                        impression_count: 5,
                        poll_options: ["A", "B"],
                        poll_vote_counts: [0, 0],
                        poll_total_votes: 0,
                        clicks_poll: 0,
                      },
                      error: null,
                    }
                  : { data: { id: "u1", monetization_clicks: 1 }, error: null },
            };
            return chain;
          },
        }),
      };

      const noTel = await handleVotePoll(sb, "u@paayh.com", { adId: "ad-ep1", optionIndex: 0 });
      expect(noTel.status).toBe(403);
      expect((await noTel.json()).code).toBe("FRAUD_INTERCEPTED");

      const servedAt = String(Date.now() - 1000);
      const token = signSha384(`ad-ep1:u@paayh.com:${servedAt}`);
      const okRes = await handleVotePoll(sb, "u@paayh.com", {
        adId: "ad-ep1",
        optionIndex: 0,
        token,
        servedAt,
        telemetry: VALID_TAP_TELEMETRY,
      });
      expect(okRes.status).toBe(200);
      expect(rpc.mock.calls.some((c) => c[0] === "record_ad_seen")).toBe(true);
      expect(rpc.mock.calls.some((c) => c[0] === "increment_user_click_progress")).toBe(false);
    });
  });

  describe("3. Cross-account replay & dropped-sample resistance + pohTokenBurn fail-closed", () => {
    it("emits global replay keys for multi-point gestures only and collides on ±1 dropped interior sample", () => {
      const tap2 = [
        { x: 100, y: 200, t: 0, mode: "tap" },
        { x: 101, y: 201, t: 50, mode: "tap" },
      ];
      const tapKeySet = buildTelemetryReplayKeySet("a@paayh.com", "ad-x", tap2);
      expect(tapKeySet.extraKeys).toEqual([]);

      const keysA = buildTelemetryReplayKeySet("a@paayh.com", "ad-x", VALID_SWIPE_10);
      const keysB = buildTelemetryReplayKeySet("b@paayh.com", "ad-x", VALID_SWIPE_10);
      const sharedGlobal = keysA.extraKeys.filter(
        (k) => k.startsWith("used:telemetry:global:") && keysB.extraKeys.includes(k)
      );
      expect(sharedGlobal.length).toBeGreaterThanOrEqual(2);

      // Resampled signature catches dropping 1 interior sample
      const droppedOne = VALID_SWIPE_10.filter((_, i) => i !== 4);
      const resOrig = buildResampledTelemetrySignature("ad-x", VALID_SWIPE_10);
      const resDrop = buildResampledTelemetrySignature("ad-x", droppedOne);
      expect(resOrig).not.toBe("");
      expect(resDrop).toBe(resOrig);
    });

    it("incrementPerAdPohRetry / buildPohFailureResult fails closed (503) in strict prod when Redis is down", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.VITEST;

      vi.doMock("@/lib/redis", () => ({
        default: { eval: vi.fn(), incr: vi.fn(), expire: vi.fn(), del: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));

      const { buildPohFailureResult } = await import("@/lib/earn/pohTokenBurn");
      const failRes = await buildPohFailureResult({
        adId: "ad-retry-down",
        emailKey: "bot@paayh.com",
        reasons: ["bad kinematics"],
        verifiedViewDurationMs: 21000,
      });
      expect(failRes.errorResponse?.status).toBe(503);
      expect((await failRes.errorResponse?.json())?.code).toBe("REPLAY_GUARD_UNAVAILABLE");
    });
  });

  describe("4. Bookmark sendToken SHA-384, secret separation, live re-check, restriction fail-closed & idempotency", () => {
    it("Web & Edge sendToken sign v2 SHA-384, verify legacy v1 SHA-256 fallback, and reject AUTH0_SECRET in strict prod", async () => {
      const { signBookmarkSendToken, verifyBookmarkSendToken } = await import("@/lib/bookmarks/sendToken");
      const adId = "99999999-9999-4999-8999-999999999999";
      const v2Token = signBookmarkSendToken(adId, "adv@paayh.com", 12, 900);
      expect(v2Token).toMatch(/^v2\.\d+\.12\.[0-9a-f]{96}$/);
      expect(verifyBookmarkSendToken(v2Token, adId, "adv@paayh.com").valid).toBe(true);

      // Legacy v1 SHA-256 verify fallback
      const expSec = Math.floor(Date.now() / 1000) + 600;
      const v1Sig = signSha256(`bm_send:v1:${adId}:adv@paayh.com:12:${expSec}`);
      expect(verifyBookmarkSendToken(`v1.${expSec}.12.${v1Sig}`, adId, "adv@paayh.com")).toMatchObject({
        valid: true,
        recipientCount: 12,
      });

      // Edge cross-verification with Web v2 token
      const edgeMod = loadEdgeModule("supabase/functions/_shared/bookmarkSendToken.ts") as {
        signBookmarkSendTokenEdge: (id: string, email: string, count: number) => Promise<string | null>;
        verifyBookmarkSendTokenEdge: (t: unknown, id: string, email: string) => Promise<{ valid: boolean; recipientCount: number }>;
      };
      const edgeV2 = await edgeMod.signBookmarkSendTokenEdge(adId, "adv@paayh.com", 12);
      expect(edgeV2).toMatch(/^v2\.\d+\.12\.[0-9a-f]{96}$/);
      expect(await edgeMod.verifyBookmarkSendTokenEdge(v2Token, adId, "adv@paayh.com")).toMatchObject({
        valid: true,
        recipientCount: 12,
      });
      expect(verifyBookmarkSendToken(edgeV2, adId, "adv@paayh.com").valid).toBe(true);

      // Strict prod refuses to borrow AUTH0_SECRET / NEXTAUTH_SECRET
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.VITEST;
      delete process.env.EARN_TOKEN_SECRET;
      delete process.env.BOOKMARK_SEND_TOKEN_SECRET;
      process.env.AUTH0_SECRET = "auth0-secret-must-not-be-borrowed!!";
      process.env.NEXTAUTH_SECRET = "nextauth-secret-must-not-be-borrowed!!";
      expect(signBookmarkSendToken(adId, "adv@paayh.com", 12, 900)).toBeNull();
    });

    it("Web sendBookmarkSalesMessage rejects paused campaign even with valid sendToken", async () => {
      const adId = "77777777-7777-4777-8777-777777777777";
      const { signBookmarkSendToken } = await import("@/lib/bookmarks/sendToken");
      const token = signBookmarkSendToken(adId, "adv@paayh.com", 50, 900);

      vi.doMock("@/lib/redis", () => ({
        default: { status: "ready", get: vi.fn(), set: vi.fn(async () => "OK"), del: vi.fn(), eval: vi.fn() },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedUserCampaigns: vi.fn(async () => {}) }));
      vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
        getBookmarkRestrictionStatus: vi.fn(async () => ({
          restricted: false,
          permanent: false,
          restrictedUntil: null,
          reason: null,
        })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: vi.fn(), rpc: vi.fn() },
        supabaseReadOnly: {
          from: vi.fn(() => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: adId,
                    user_email: "adv@paayh.com",
                    is_paused: true,
                    completed_at: null,
                    impressions: 100,
                    impression_count: 10,
                    bookmark_count: 50,
                    last_bookmark_message_at: null,
                  },
                  error: null,
                }),
              }),
            }),
          })),
        },
      }));

      const { sendBookmarkSalesMessage } = await import("@/lib/bookmarks/bookmarkCampaignActions");
      const res = await sendBookmarkSalesMessage("adv@paayh.com", adId, "Limited deal today.", token);
      expect(res.success).toBe(false);
      expect(res.code).toBe("CAMPAIGN_EXPIRED");
      expect(res.status).toBe(400);
    });

    it("Web bookmarkRestrictionGuard outer catch fails closed with unavailable: true", async () => {
      vi.doUnmock("@/lib/bookmarks/bookmarkRestrictionGuard");
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: vi.fn(() => {
            throw new Error("DB exploded");
          }),
        },
      }));

      const guard = await import("@/lib/bookmarks/bookmarkRestrictionGuard");
      guard.resetBookmarkRestrictionL1ForTest();
      const status = await guard.getBookmarkRestrictionStatus("u@paayh.com");
      expect(status.restricted).toBe(true);
      expect(status.unavailable).toBe(true);
    });

    it("Web POST /api/campaigns/bookmark-message returns 503 IDEMPOTENCY_UNAVAILABLE when Redis is down in strict prod or errors", async () => {
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com") }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
        sendBookmarkSalesMessage: vi.fn(async () => ({ success: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(async () => { throw new Error("redis down"); }), del: vi.fn(async () => 1) },
        isRedisReady: () => true,
      }));

      const { POST } = await import("@/app/api/campaigns/bookmark-message/route");
      const resErr = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/bookmark-message", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-idempotency-key": "idem-key-12345" },
          body: JSON.stringify({ adId: "ad-1", message: "Hello" }),
        })
      );
      expect(resErr.status).toBe(503);
      expect((await resErr.json()).code).toBe("IDEMPOTENCY_UNAVAILABLE");
      expect(resErr.headers.get("Retry-After")).toBe("15");

      vi.resetModules();
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.VITEST;
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com") }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
        sendBookmarkSalesMessage: vi.fn(async () => ({ success: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(), del: vi.fn() },
        isRedisReady: () => false,
      }));

      const { POST: POST2 } = await import("@/app/api/campaigns/bookmark-message/route");
      const resOffline = await POST2(
        new NextRequest("http://localhost:3000/api/campaigns/bookmark-message", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-idempotency-key": "idem-key-67890" },
          body: JSON.stringify({ adId: "ad-1", message: "Hello" }),
        })
      );
      expect(resOffline.status).toBe(503);
      expect((await resOffline.json()).code).toBe("IDEMPOTENCY_UNAVAILABLE");
    });

    it("Web toggleBookmarkForUser and pitchService return 503 (not 403) when restriction.unavailable is true", async () => {
      const adId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const reqId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
        getBookmarkRestrictionStatus: vi.fn(async () => ({
          restricted: true,
          permanent: false,
          restrictedUntil: null,
          unavailable: true,
          reason: "Bookmark access temporarily unavailable while verifying account status.",
          message: "Bookmark access temporarily unavailable. Please try again in a moment.",
        })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(), from: vi.fn() },
        supabaseReadOnly: { from: vi.fn() },
      }));

      const { toggleBookmarkForUser } = await import("@/lib/bookmarks/bookmarkSummaryAndToggle");
      const bmRes = await toggleBookmarkForUser("u@paayh.com", adId, "add");
      expect(bmRes.success).toBe(false);
      expect(bmRes.status).toBe(503);
      expect(bmRes.code).toBe("SERVICE_UNAVAILABLE");

      const { requestPitchForBuyer, sendPitchForAdvertiser } = await import("@/lib/bookmarks/pitchService");
      const reqPitchRes = await requestPitchForBuyer("u@paayh.com", adId);
      expect(reqPitchRes.success).toBe(false);
      expect(reqPitchRes.status).toBe(503);

      const sendPitchRes = await sendPitchForAdvertiser("adv@paayh.com", reqId, "Special offer for you!");
      expect(sendPitchRes.success).toBe(false);
      expect(sendPitchRes.status).toBe(503);
    });

    it("Web POST /api/campaigns/poll/vote fails closed on idempotency OUTAGE and releases idempotency lock on 503", async () => {
      const adId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const servedAt = String(Date.now());
      const token = signSha256(`${adId}:voter@paayh.com:${servedAt}`);
      const delMock = vi.fn(async () => 1);

      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "voter@paayh.com") }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/targetingEngine", () => ({
        getEarnTokenCandidateSecrets: () => [TEST_SECRET],
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => {
            throw new Error("redis outage");
          }),
          get: vi.fn(async () => null),
          del: delMock,
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/app/api/campaigns/poll/vote/pollVoteHelpers", () => ({
        verifyPollSignedTokenDetailed: () => ({ ok: true }),
        executePollVotePersistence: vi.fn(),
        processNewPollVoteSideEffects: vi.fn(),
        syncPollCountsIntoFeedCaches: vi.fn(),
      }));

      const { POST } = await import("@/app/api/campaigns/poll/vote/route");
      const resOutage = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/poll/vote", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-idempotency-key": "poll-idem-12345" },
          body: JSON.stringify({
            adId,
            optionIndex: 0,
            token,
            servedAt,
            telemetry: VALID_TAP_TELEMETRY,
          }),
        })
      );
      expect(resOutage.status).toBe(503);
      expect((await resOutage.json()).code).toBe("IDEMPOTENCY_UNAVAILABLE");

      // Release idempotency lock when downstream returns progressUnavailable (503)
      vi.resetModules();
      const delMock2 = vi.fn(async () => 1);
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "voter@paayh.com") }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/feed/pollVoteCache", () => ({
        computePollPercentages: () => [100, 0],
        getUserPollVoteL1: () => null,
        normalizePollOptionsArray: (v: unknown) => (Array.isArray(v) ? v : []),
        normalizePollVoteCountsArray: (v: unknown) => (Array.isArray(v) ? v : [0, 0]),
        persistUserPollVoteCache: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/feed/feedCaches", () => ({
        AD_SELECT_FIELDS: "id",
        AD_SELECT_FIELDS_FALLBACK: "id",
        l1AdDetailsCache: new Map([
          [
            adId,
            {
              ad: {
                id: adId,
                user_email: "owner@paayh.com",
                is_paused: false,
                completed_at: null,
                poll_options: ["A", "B"],
                poll_vote_counts: [0, 0],
                poll_total_votes: 0,
                clicks_poll: 0,
              },
              expiresAt: Date.now() + 60_000,
            },
          ],
        ]),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => "OK"),
          get: vi.fn(async () => null),
          del: delMock2,
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/app/api/campaigns/poll/vote/pollVoteHelpers", () => ({
        verifyPollSignedTokenDetailed: () => ({ ok: true }),
        executePollVotePersistence: vi.fn(async () => ({
          alreadyVoted: false,
          resolvedOptionIndex: 0,
          counts: [1, 0],
          totalVotes: 1,
          percentages: [100, 0],
          nextClicksPoll: 1,
        })),
        processNewPollVoteSideEffects: vi.fn(async () => ({
          milestoneNotified: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
          progressUnavailable: true,
        })),
        syncPollCountsIntoFeedCaches: vi.fn(),
      }));

      const { POST: POST2 } = await import("@/app/api/campaigns/poll/vote/route");
      const res503 = await POST2(
        new NextRequest("http://localhost:3000/api/campaigns/poll/vote", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-idempotency-key": "poll-idem-67890" },
          body: JSON.stringify({
            adId,
            optionIndex: 0,
            token,
            servedAt,
            telemetry: VALID_TAP_TELEMETRY,
          }),
        })
      );
      expect(res503.status).toBe(503);
      const body503 = await res503.json();
      expect(body503.code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(body503.voteRecorded).toBe(true);
      expect(delMock2).toHaveBeenCalledWith("idempotency:poll_vote:voter@paayh.com:poll-idem-67890");
    });

    it("Web POST /api/campaigns/click never falls back to L1 progress burn on mid-request Redis disconnect in strict prod", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.VITEST;

      const adId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const servedAt = String(Date.now());
      const token = signSha256(`${adId}:clicker@paayh.com:${servedAt}`);
      const seenSpy = vi.fn(async () => 1);
      const clickProgressSpy = vi.fn(async () => ({
        clicksCount: 1,
        isMonetized: false,
        atwTier: null,
        attentionWorthScore: null,
        isExempt: false,
        monetizationUnlocked: false,
        atwUpgraded: false,
        milestoneNotified: false,
      }));
      let redisReady = true;

      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "clicker@paayh.com") }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => "uid-1") }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({ data: { view_count: 0 }, error: null }),
                }),
              }),
            }),
          })),
        },
        supabaseReadOnly: { from: vi.fn() },
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => {
          // Simulate Redis dropping right before the progressBurnKey step
          redisReady = false;
          return { allowed: true, limit: 2, count: 1, resetInSeconds: 3600 };
        }),
        resolveDailyRetargetMultiplier: () => 1,
      }));
      vi.doMock("@/lib/targetingEngine", () => ({
        computeCampaignBroadeningPlan: () => ({ effectiveUserCap: 5, maxPossibleUserCap: 5 }),
        getEarnTokenCandidateSecrets: () => [TEST_SECRET],
        verifyScopedImpressionToken: () => ({ valid: true, scope: "feed" }),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async () => "OK"),
          get: vi.fn(async () => null),
          del: vi.fn(async () => 1),
          eval: vi.fn(async () => 1),
          exists: vi.fn(async () => 0),
          hget: vi.fn(async () => "0"),
        },
        isRedisReady: () => redisReady,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: vi.fn(async () => {}),
        recordCoalescedAdSeen: seenSpy,
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: true })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: clickProgressSpy,
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/feed/feedCaches", () => ({
        AD_SELECT_FIELDS: "id",
        AD_SELECT_FIELDS_FALLBACK: "id",
        l1AdDetailsCache: new Map([
          [
            adId,
            {
              ad: {
                id: adId,
                ad_type: "product",
                user_email: "owner@paayh.com",
                is_paused: false,
                completed_at: null,
                impressions: 100,
                impression_count: 10,
                cost_per_impression: 1,
                user_frequency_cap: 5,
              },
              expiresAt: Date.now() + 60_000,
            },
          ],
        ]),
      }));

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            adId,
            clickType: "website",
            token,
            servedAt,
            telemetry: VALID_TAP_TELEMETRY,
          }),
        })
      );
      expect(res.status).toBe(200);
      expect(seenSpy).not.toHaveBeenCalled();
      expect(clickProgressSpy).not.toHaveBeenCalled();
    });

    it("Edge bookmarks.ts sendToken fast-path rejects paused, completed, zero-bookmark, and 24h cooldown campaigns", async () => {
      const adId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
      const makeEdgeBookmarks = (dbRow: Record<string, unknown>, pendingDelta = 0) =>
        loadEdgeModule("supabase/functions/campaigns-action/bookmarks.ts", {
          moduleExports: {
            "../_shared/cors.ts": {
              jsonResponse: (d: unknown, s = 200) =>
                new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } }),
              errorResponse: (m: string, s = 400, extra?: Record<string, unknown>) =>
                new Response(JSON.stringify({ error: m, ...(extra || {}) }), {
                  status: s,
                  headers: { "Content-Type": "application/json" },
                }),
            },
            "../_shared/rateLimit.ts": {
              checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
              upstashPipeline: vi.fn(async (cmds: unknown[][]) =>
                cmds.map((c) => {
                  if (c[0] === "HMGET") return { result: [String(pendingDelta)] };
                  return { result: "OK" };
                })
              ),
            },
            "../_shared/bookmarkRestrictionGuard.ts": {
              getBookmarkRestrictionStatusEdge: vi.fn(async () => ({
                restricted: false,
                unavailable: false,
                permanent: false,
              })),
            },
            "../_shared/bookmarkSendToken.ts": {
              verifyBookmarkSendTokenEdge: vi.fn(async () => ({ valid: true, recipientCount: 10 })),
            },
            "../_shared/bookmarkCostGuard.ts": {
              coalesceEdgeRequest: async (_k: string, fn: () => Promise<unknown>) => fn(),
              deleteEdgeL1Summary: vi.fn(),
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
              tryAcquireEdgeDbSlot: () => () => {},
            },
            "./feedProfiles.ts": {
              hydrateEdgePublisherProfiles: vi.fn(async () => ({})),
              sanitizeEdgePublicFeedItems: (items: unknown[]) => items,
              signEarnTokenEdge: vi.fn(async () => "tok"),
            },
            "../_shared/targeting.ts": {
              computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, isExpiredPlatformPost: false }),
            },
          },
        });

      const makeMockSupabase = (row: Record<string, unknown>) => ({
        from: vi.fn(() => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: row, error: null }),
            }),
          }),
        })),
      });

      const baseRow = {
        id: adId,
        user_email: "adv@paayh.com",
        completed_at: null,
        is_paused: false,
        impressions: 100,
        impression_count: 10,
        last_bookmark_message_at: null,
        bookmark_count: 5,
      };

      const pausedMod = makeEdgeBookmarks({ ...baseRow, is_paused: true });
      const resPaused = await (pausedMod.handleSendBookmarkMessage as any)(
        makeMockSupabase({ ...baseRow, is_paused: true }),
        "adv@paayh.com",
        { adId, message: "Flash sale!", sendToken: "v2.fake" }
      );
      expect(resPaused.status).toBe(400);
      expect((await resPaused.json()).code).toBe("CAMPAIGN_EXPIRED");

      const completedMod = makeEdgeBookmarks({ ...baseRow, completed_at: new Date().toISOString() });
      const resCompleted = await (completedMod.handleSendBookmarkMessage as any)(
        makeMockSupabase({ ...baseRow, completed_at: new Date().toISOString() }),
        "adv@paayh.com",
        { adId, message: "Flash sale!", sendToken: "v2.fake" }
      );
      expect(resCompleted.status).toBe(400);
      expect((await resCompleted.json()).code).toBe("CAMPAIGN_EXPIRED");

      const zeroBmMod = makeEdgeBookmarks({ ...baseRow, bookmark_count: 0 }, 0);
      const resZero = await (zeroBmMod.handleSendBookmarkMessage as any)(
        makeMockSupabase({ ...baseRow, bookmark_count: 0 }),
        "adv@paayh.com",
        { adId, message: "Flash sale!", sendToken: "v2.fake" }
      );
      expect(resZero.status).toBe(400);
      expect((await resZero.json()).code).toBe("NO_BOOKMARKS");

      const cdMod = makeEdgeBookmarks({
        ...baseRow,
        last_bookmark_message_at: new Date(Date.now() - 3600_000).toISOString(),
      });
      const resCd = await (cdMod.handleSendBookmarkMessage as any)(
        makeMockSupabase({
          ...baseRow,
          last_bookmark_message_at: new Date(Date.now() - 3600_000).toISOString(),
        }),
        "adv@paayh.com",
        { adId, message: "Flash sale!", sendToken: "v2.fake" }
      );
      expect(resCd.status).toBe(429);
      expect((await resCd.json()).code).toBe("COOLDOWN_24H");
    });
  });
});
