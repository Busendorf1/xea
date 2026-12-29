import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const ROOT = process.cwd();
const readRepoFile = (relPath: string) => fs.readFileSync(path.join(ROOT, relPath), "utf8");

const HUMAN_TELEMETRY = [
  { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
  { x: 102, y: 203, t: 90, p: 0.55, mode: "tap" },
];

function signFeedToken(adId: string, email: string, servedAt: number, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${adId}:${email.toLowerCase().trim()}:${servedAt}`)
    .digest("hex");
}

function makeReq(url: string, body: Record<string, unknown>): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("Recommendation #6 (P0 #6): Stop silent data loss & 'share' -> 'website' corruption", () => {
  const origEnv = { ...process.env };
  const SECRET = "test-secret-rec6-verification-32chars!";

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...origEnv, EARN_TOKEN_SECRET: SECRET };
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  describe("1. /api/campaigns/click fail-closed Redis dedup & l1ClickLocks/l1ProgressBurn ordering", () => {
    function setupClickRouteMocks(opts: {
      adId: string;
      email: string;
      redisSetImpl: (key: string, val: string, ...args: unknown[]) => Promise<string | null>;
      redisDelImpl?: (key: string) => Promise<number>;
      redisExistsImpl?: (key: string) => Promise<number>;
      redisReady?: boolean;
      recordSeenImpl?: () => Promise<number | undefined>;
      recordClickImpl?: (adId: string, ct: string, owner?: string | null) => Promise<void>;
      reserveSlotImpl?: () => Promise<{ reserved: boolean; exhausted: boolean; fallbackToDbCounter: boolean }>;
      releaseSlotImpl?: (adId: string) => Promise<void>;
      recordProgressImpl?: () => Promise<Record<string, unknown>>;
      rpcImpl?: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
    }) {
      const recordSeenSpy = vi.fn(opts.recordSeenImpl ?? (async () => 11));
      const recordClickSpy = vi.fn(opts.recordClickImpl ?? (async () => {}));
      const releaseSlotSpy = vi.fn(opts.releaseSlotImpl ?? (async () => {}));
      const reserveSlotSpy = vi.fn(
        opts.reserveSlotImpl ?? (async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }))
      );
      const recordProgressSpy = vi.fn(
        opts.recordProgressImpl ??
          (async () => ({
            clicksCount: 12,
            isMonetized: false,
            atwTier: "ATW1",
            attentionWorthScore: 1,
            isExempt: false,
            monetizationUnlocked: false,
            atwUpgraded: false,
            milestoneNotified: false,
          }))
      );
      const delSpy = vi.fn(opts.redisDelImpl ?? (async () => 1));
      const setSpy = vi.fn(opts.redisSetImpl);
      const webhookSpy = vi.fn(async () => {});
      const chSpy = vi.fn(async () => {});
      const rpcSpy = vi.fn(
        opts.rpcImpl ?? (async () => ({ data: { allowed: true, count: 1, limit: 2 }, error: null }))
      );

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => opts.email),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          set: setSpy,
          get: vi.fn(async () => null),
          hget: vi.fn(async () => "0"),
          hset: vi.fn(async () => 1),
          hsetnx: vi.fn(async () => 1),
          expire: vi.fn(async () => 1),
          exists: vi.fn(opts.redisExistsImpl ?? (async () => 0)),
          del: delSpy,
        },
        isRedisReady: vi.fn(() => opts.redisReady ?? true),
      }));
      vi.doMock("@/lib/feed/feedCaches", () => ({
        l1AdDetailsCache: new Map([
          [
            opts.adId,
            {
              ad: {
                id: opts.adId,
                ad_type: "business",
                user_email: "owner@paayh.com",
                is_paused: false,
                completed_at: null,
                is_admin_post: false,
                cost_per_impression: 20,
                impressions: 1000,
                impression_count: 10,
                user_frequency_cap: 1,
                campaign_days: 5,
                allow_bookmark: true,
              },
              expiresAt: Date.now() + 60_000,
            },
          ],
        ]),
        AD_SELECT_FIELDS: "id",
        AD_SELECT_FIELDS_FALLBACK: "id",
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            delete: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          })),
          rpc: rpcSpy,
        },
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => ({
          allowed: true,
          count: 1,
          limit: 2,
          resetInSeconds: 28800,
        })),
        resolveDailyRetargetMultiplier: vi.fn(() => 1),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: recordClickSpy,
        recordCoalescedAdSeen: recordSeenSpy,
        reserveAdBudgetSlot: reserveSlotSpy,
        releaseAdBudgetSlot: releaseSlotSpy,
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: recordProgressSpy,
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        bufferAdCtaClick: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchImpressionWebhook: webhookSpy,
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: chSpy,
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/kinematicsEvaluator", () => ({
        evaluateKinematics: vi.fn(() => ({ isHuman: true, score: 1 })),
      }));

      return {
        recordSeenSpy,
        recordClickSpy,
        reserveSlotSpy,
        releaseSlotSpy,
        recordProgressSpy,
        delSpy,
        setSpy,
        webhookSpy,
        chSpy,
        rpcSpy,
      };
    }

    it("returns 503 on Redis SET NX error instead of { duplicate: true } and does NOT poison l1ClickLocks", async () => {
      const adId = "11111111-1111-4111-8111-111111111101";
      const email = "click-user@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);

      let redisDown = true;
      const spies = setupClickRouteMocks({
        adId,
        email,
        redisSetImpl: async (key: string) => {
          if (key.startsWith("lock:click:") && redisDown) {
            throw new Error("ECONNRESET Redis unavailable");
          }
          return "OK";
        },
      });

      const { POST } = await import("@/app/api/campaigns/click/route");

      // First request during Redis outage -> MUST fail closed with 503
      const res1 = await POST(
        makeReq("http://localhost:3000/api/campaigns/click", {
          adId,
          clickType: "website",
          token,
          servedAt,
          telemetry: HUMAN_TELEMETRY,
        })
      );
      expect(res1.status).toBe(503);
      const body1 = await res1.json();
      expect(body1.code).toBe("CLICK_DEDUP_UNAVAILABLE");
      expect(body1.duplicate).toBeUndefined();
      expect(spies.recordClickSpy).not.toHaveBeenCalled();

      // Immediate retry once Redis recovers -> MUST succeed (l1ClickLocks was NOT poisoned!)
      redisDown = false;
      const res2 = await POST(
        makeReq("http://localhost:3000/api/campaigns/click", {
          adId,
          clickType: "website",
          token,
          servedAt,
          telemetry: HUMAN_TELEMETRY,
        })
      );
      expect(res2.status).toBe(200);
      const body2 = await res2.json();
      expect(body2.success).toBe(true);
      expect(body2.duplicate).toBeUndefined();
      expect(spies.recordClickSpy).toHaveBeenCalledWith(adId, "website", "owner@paayh.com", {
        country: "XX",
        region: null,
      });
    });

    it("returns 200 { duplicate: true } when Redis SET NX returns null (genuine duplicate)", async () => {
      const adId = "11111111-1111-4111-8111-111111111102";
      const email = "dup-user@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);

      const spies = setupClickRouteMocks({
        adId,
        email,
        redisSetImpl: async () => null,
      });

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        makeReq("http://localhost:3000/api/campaigns/click", {
          adId,
          clickType: "website",
          token,
          servedAt,
          telemetry: HUMAN_TELEMETRY,
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toEqual({ success: true, duplicate: true });
      expect(spies.recordClickSpy).not.toHaveBeenCalled();
    });

    it("releases budget reservation and does NOT poison l1ProgressBurn when Redis progressBurnKey SET NX throws", async () => {
      const adId = "11111111-1111-4111-8111-111111111103";
      const email = "burn-err@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);

      let burnFails = true;
      const spies = setupClickRouteMocks({
        adId,
        email,
        redisSetImpl: async (key: string) => {
          if (key.startsWith("used:feed_progress:") && burnFails) {
            throw new Error("OOM command not allowed");
          }
          return "OK";
        },
      });

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        makeReq("http://localhost:3000/api/campaigns/click", {
          adId,
          clickType: "website",
          token,
          servedAt,
          telemetry: HUMAN_TELEMETRY,
        })
      );
      expect(res.status).toBe(200);
      expect(spies.reserveSlotSpy).toHaveBeenCalledWith(adId);
      expect(spies.releaseSlotSpy).toHaveBeenCalledWith(adId);
      expect(spies.recordProgressSpy).not.toHaveBeenCalled();
      expect(spies.recordSeenSpy).not.toHaveBeenCalled();

      // Retry with a different clickType after Redis recovers -> l1ProgressBurn was NOT poisoned!
      burnFails = false;
      const res2 = await POST(
        makeReq("http://localhost:3000/api/campaigns/click", {
          adId,
          clickType: "phone",
          token,
          servedAt,
          telemetry: HUMAN_TELEMETRY,
        })
      );
      expect(res2.status).toBe(200);
      expect(spies.recordSeenSpy).toHaveBeenCalledTimes(1);
      expect(spies.recordProgressSpy).toHaveBeenCalledTimes(1);
    });

    it("routes clickType='share' to recordCoalescedAdClick(adId, 'share', owner) instead of skipping or mapping to website", async () => {
      const adId = "11111111-1111-4111-8111-111111111104";
      const email = "share-user@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);

      const spies = setupClickRouteMocks({
        adId,
        email,
        redisSetImpl: async () => "OK",
      });

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        makeReq("http://localhost:3000/api/campaigns/click", {
          adId,
          clickType: "share",
          token,
          servedAt,
          telemetry: HUMAN_TELEMETRY,
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.clickType).toBe("share");
      expect(spies.recordClickSpy).toHaveBeenCalledWith(adId, "share", "owner@paayh.com", {
        country: "XX",
        region: null,
      });
      expect(spies.recordClickSpy).not.toHaveBeenCalledWith(adId, "website", expect.anything());
    });

    it("gates recordUserClickProgress behind recordCoalescedAdSeen in /api/campaigns/click and rolls back on failure", async () => {
      const adId = "11111111-1111-4111-8111-111111111105";
      const email = "seen-fail-click@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);

      const spies = setupClickRouteMocks({
        adId,
        email,
        redisSetImpl: async () => "OK",
        recordSeenImpl: async () => {
          throw new Error("Impression write failed");
        },
      });

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        makeReq("http://localhost:3000/api/campaigns/click", {
          adId,
          clickType: "website",
          token,
          servedAt,
          telemetry: HUMAN_TELEMETRY,
        })
      );
      expect(res.status).toBe(200);
      expect(spies.recordSeenSpy).toHaveBeenCalledTimes(1);
      expect(spies.recordProgressSpy).not.toHaveBeenCalled();
      expect(spies.webhookSpy).not.toHaveBeenCalled();
      expect(spies.releaseSlotSpy).toHaveBeenCalledWith(adId);
      const expectedBurnKey = `used:feed_progress:${crypto.createHash("sha256").update(token).digest("hex")}`;
      expect(spies.delSpy).toHaveBeenCalledWith(expectedBurnKey);
    });

    it.each([
      ["RPC error", async () => ({ data: null, error: { message: "pg down" } })],
      ["malformed payload without boolean allowed", async () => ({ data: { count: 1 }, error: null })],
      ["thrown exception", async () => { throw new Error("socket hang up"); }],
    ])("bookmark unique-click DB fallback fails closed (503) and releases click dedup lock on %s", async (_label, rpcImpl) => {
      const adId = "11111111-1111-4111-8111-111111111106";
      const email = "bm-err@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);

      const spies = setupClickRouteMocks({
        adId,
        email,
        redisSetImpl: async (key: string) => {
          if (key.startsWith("ad:bm_click:")) {
            throw new Error("Redis down for bookmark dedup");
          }
          return "OK";
        },
        rpcImpl,
      });

      const { POST } = await import("@/app/api/campaigns/click/route");
      const res = await POST(
        makeReq("http://localhost:3000/api/campaigns/click", {
          adId,
          clickType: "website",
          source: "bookmark",
          token,
          servedAt,
          telemetry: HUMAN_TELEMETRY,
        })
      );
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.code).toBe("QUOTA_GUARD_UNAVAILABLE");
      expect(spies.delSpy).toHaveBeenCalledWith(`lock:click:${email}:${adId}:website`);
      expect(spies.recordClickSpy).not.toHaveBeenCalled();
    });
  });

  describe("2. /api/seen gates recordUserClickProgress, ClickHouse, webhook & HTTP status on recordCoalescedAdSeen", () => {
    function setupSeenRouteMocks(opts: {
      adId: string;
      email: string;
      redisSetImpl?: (key: string) => Promise<string | null>;
      recordSeenImpl: () => Promise<number | undefined>;
    }) {
      const recordSeenSpy = vi.fn(opts.recordSeenImpl);
      const recordProgressSpy = vi.fn(async () => ({
        clicksCount: 50,
        isMonetized: false,
        atwTier: "ATW1",
        attentionWorthScore: 1,
        isExempt: false,
        monetizationUnlocked: false,
        atwUpgraded: false,
        milestoneNotified: false,
      }));
      const releaseSlotSpy = vi.fn(async () => {});
      const reserveSlotSpy = vi.fn(async () => ({
        reserved: true,
        exhausted: false,
        fallbackToDbCounter: false,
      }));
      const chSpy = vi.fn(async () => {});
      const webhookSpy = vi.fn(async () => {});
      const delSpy = vi.fn(async () => 1);
      const setSpy = vi.fn(opts.redisSetImpl ?? (async () => "OK"));

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => opts.email),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          set: setSpy,
          get: vi.fn(async (key: string) =>
            key.startsWith("ad:detail:")
              ? JSON.stringify({
                  id: opts.adId,
                  user_email: "owner@paayh.com",
                  is_admin_post: false,
                  cost_per_impression: 25,
                  impressions: 1000,
                  impression_count: 10,
                  user_frequency_cap: 1,
                  campaign_days: 5,
                })
              : null
          ),
          hget: vi.fn(async () => "0"),
          hset: vi.fn(async () => 1),
          exists: vi.fn(async () => 0),
          del: delSpy,
          eval: vi.fn(async () => [1, 999]),
        },
        isRedisReady: vi.fn(() => true),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          })),
          rpc: vi.fn(async () => ({ data: { allowed: true, count: 1, limit: 2 }, error: null })),
        },
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => ({
          allowed: true,
          count: 1,
          limit: 2,
          resetInSeconds: 28800,
        })),
        resolveDailyRetargetMultiplier: vi.fn(() => 1),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdSeen: recordSeenSpy,
        reserveAdBudgetSlot: reserveSlotSpy,
        releaseAdBudgetSlot: releaseSlotSpy,
      }));
      vi.doMock("@/lib/earn/claimPostProcess", () => ({
        evictExhaustedAdCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: recordProgressSpy,
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: chSpy,
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchImpressionWebhook: webhookSpy,
      }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        bufferAdImpressionTelemetry: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/admin/timeseriesBuffer", () => ({
        recordLiveTimeseriesTick: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted: vi.fn(async () => {}),
      }));

      return { recordSeenSpy, recordProgressSpy, reserveSlotSpy, releaseSlotSpy, chSpy, webhookSpy, delSpy };
    }

    it("returns 503, skips recordUserClickProgress/ClickHouse/webhook, releases budget + burnKey + locks, and allows immediate retry", async () => {
      const adId = "22222222-2222-4222-8222-222222222201";
      const email = "seen-rollback@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);

      let failSeen = true;
      const spies = setupSeenRouteMocks({
        adId,
        email,
        recordSeenImpl: async () => {
          if (failSeen) throw new Error("Redis pipeline OOM");
          return 11;
        },
      });

      const { POST } = await import("@/app/api/seen/route");

      const res1 = await POST(
        makeReq("http://localhost:3000/api/seen", { adId, token, servedAt })
      );
      expect(res1.status).toBe(503);
      const body1 = await res1.json();
      expect(body1.code).toBe("SEEN_RECORD_UNAVAILABLE");

      // Must NOT commit progress, ClickHouse view, or webhook on failed seen
      expect(spies.recordProgressSpy).not.toHaveBeenCalled();
      expect(spies.chSpy).not.toHaveBeenCalled();
      expect(spies.webhookSpy).not.toHaveBeenCalled();

      // Must release budget slot, progressBurnKey, seen lock & pace lock
      expect(spies.releaseSlotSpy).toHaveBeenCalledWith(adId);
      const expectedBurnKey = `used:feed_progress:${crypto.createHash("sha256").update(token).digest("hex")}`;
      expect(spies.delSpy).toHaveBeenCalledWith(expectedBurnKey);
      expect(spies.delSpy).toHaveBeenCalledWith(`lock:click:${email}:${adId}:seen`);
      expect(spies.delSpy).toHaveBeenCalledWith(`lock:seen_pace:${email}`);

      // Immediate retry succeeds cleanly (L1 locks were cleared!)
      failSeen = false;
      const res2 = await POST(
        makeReq("http://localhost:3000/api/seen", { adId, token, servedAt })
      );
      expect(res2.status).toBe(200);
      const body2 = await res2.json();
      expect(body2.success).toBe(true);
      expect(spies.recordProgressSpy).toHaveBeenCalledTimes(1);
      expect(spies.chSpy).toHaveBeenCalledTimes(1);
    });

    it("fails closed with 503 when Redis dedup/pace lock throws in /api/seen and does NOT poison L1", async () => {
      const adId = "22222222-2222-4222-8222-222222222202";
      const email = "seen-lock-err@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);

      let lockDown = true;
      const spies = setupSeenRouteMocks({
        adId,
        email,
        redisSetImpl: async (key: string) => {
          if (lockDown && key.startsWith("lock:")) {
            throw new Error("Redis ETIMEDOUT");
          }
          return "OK";
        },
        recordSeenImpl: async () => 11,
      });

      const { POST } = await import("@/app/api/seen/route");

      const res1 = await POST(
        makeReq("http://localhost:3000/api/seen", { adId, token, servedAt })
      );
      expect(res1.status).toBe(503);
      expect((await res1.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(spies.recordProgressSpy).not.toHaveBeenCalled();

      lockDown = false;
      const res2 = await POST(
        makeReq("http://localhost:3000/api/seen", { adId, token, servedAt })
      );
      expect(res2.status).toBe(200);
      expect(spies.recordProgressSpy).toHaveBeenCalledTimes(1);
    });

    it("cleans up acquired seen lock in Redis if sibling pace lock SET NX throws", async () => {
      const adId = "22222222-2222-4222-8222-222222222203";
      const email = "seen-partial-lock@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);

      const spies = setupSeenRouteMocks({
        adId,
        email,
        redisSetImpl: async (key: string) => {
          if (key === `lock:seen_pace:${email}`) {
            throw new Error("Redis pace lock failure");
          }
          return "OK";
        },
        recordSeenImpl: async () => 11,
      });

      const { POST } = await import("@/app/api/seen/route");
      const res = await POST(
        makeReq("http://localhost:3000/api/seen", { adId, token, servedAt })
      );
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
      expect(spies.delSpy).toHaveBeenCalledWith(`lock:click:${email}:${adId}:seen`);
      expect(spies.recordProgressSpy).not.toHaveBeenCalled();
    });

    it("releases seen/pace locks and budget slot when progressBurnKey SET NX throws in production", async () => {
      const adId = "22222222-2222-4222-8222-222222222204";
      const email = "seen-burn-err@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);

      const spies = setupSeenRouteMocks({
        adId,
        email,
        redisSetImpl: async (key: string) => {
          if (key.startsWith("used:feed_progress:")) {
            throw new Error("Redis OOM on burn key");
          }
          return "OK";
        },
        recordSeenImpl: async () => 11,
      });

      const prevNodeEnv = process.env.NODE_ENV;
      const prevVitest = process.env.VITEST;
      const prevAuth0Secret = process.env.AUTH0_SECRET;
      const prevSupaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const prevSupaAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      const prevSupaSvc = process.env.SUPABASE_SERVICE_ROLE_KEY;
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete (process.env as Record<string, string | undefined>).VITEST;
      process.env.AUTH0_SECRET = "prod_test_auth0_secret_at_least_32_characters_long";
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://placeholder.supabase.co";
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "prod-test-anon-key";
      process.env.SUPABASE_SERVICE_ROLE_KEY = "prod-test-service-role-key";
      try {
        const { POST } = await import("@/app/api/seen/route");
        const res = await POST(
          makeReq("http://localhost:3000/api/seen", { adId, token, servedAt })
        );
        expect(res.status).toBe(503);
        expect((await res.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
        expect(spies.releaseSlotSpy).toHaveBeenCalledWith(adId);
        expect(spies.delSpy).toHaveBeenCalledWith(`lock:click:${email}:${adId}:seen`);
        expect(spies.delSpy).toHaveBeenCalledWith(`lock:seen_pace:${email}`);
        expect(spies.recordProgressSpy).not.toHaveBeenCalled();
      } finally {
        (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
        if (prevVitest !== undefined) {
          (process.env as Record<string, string | undefined>).VITEST = prevVitest;
        }
        if (prevAuth0Secret !== undefined) process.env.AUTH0_SECRET = prevAuth0Secret;
        else delete process.env.AUTH0_SECRET;
        if (prevSupaUrl !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = prevSupaUrl;
        else delete process.env.NEXT_PUBLIC_SUPABASE_URL;
        if (prevSupaAnon !== undefined) process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevSupaAnon;
        else delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        if (prevSupaSvc !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = prevSupaSvc;
        else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      }
    });
  });

  describe("3. lib/impressions/coalescer.ts throws on real write failure instead of swallowing", () => {
    it("throws when Redis pipeline returns an error element on the impression HINCRBY", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          pipeline: vi.fn(() => {
            const p = {
              hincrby: vi.fn(() => p),
              expire: vi.fn(() => p),
              hset: vi.fn(() => p),
              sadd: vi.fn(() => p),
              exec: vi.fn(async () => [
                [null, 1],
                [new Error("OOM command not allowed"), null],
              ]),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(), from: vi.fn() },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");
      await expect(
        recordCoalescedAdSeen("ad-pipe-err", "u@paayh.com", {
          userCap: 1,
          isPlatformPost: false,
          dbImpressionCount: 5,
        })
      ).rejects.toThrow(/OOM/i);
    });

    it("throws in L1 fallback when both RPC and direct addsactive.update fail", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: null, error: { message: "rpc unavailable" } })),
          from: vi.fn((table: string) => {
            if (table === "addsactive") {
              return {
                select: vi.fn().mockReturnThis(),
                eq: vi.fn().mockReturnThis(),
                maybeSingle: vi.fn(async () => ({
                  data: {
                    impressions: 100,
                    impression_count: 5,
                    daily_impression_count: 2,
                    last_reset_date: "2026-12-25",
                    user_email: "owner@paayh.com",
                  },
                  error: null,
                })),
                update: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    select: vi.fn(() => ({
                      maybeSingle: vi.fn(async () => ({
                        data: null,
                        error: { message: "addsactive update failed" },
                      })),
                    })),
                  })),
                })),
              };
            }
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn(async () => ({ data: null, error: null })),
              insert: vi.fn(async () => ({ error: null })),
            };
          }),
        },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");
      await expect(
        recordCoalescedAdSeen("ad-l1-err", "u@paayh.com", {
          userCap: 1,
          isPlatformPost: false,
          dbImpressionCount: 5,
        })
      ).rejects.toThrow(/addsactive update failed/i);
    });

    it("throws when Redis pipeline exec() returns null (aborted)", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          pipeline: vi.fn(() => {
            const p = {
              hincrby: vi.fn(() => p),
              expire: vi.fn(() => p),
              hset: vi.fn(() => p),
              sadd: vi.fn(() => p),
              exec: vi.fn(async () => null),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(), from: vi.fn() },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");
      await expect(
        recordCoalescedAdSeen("ad-pipe-null", "u@paayh.com", {
          userCap: 1,
          isPlatformPost: false,
          dbImpressionCount: 5,
        })
      ).rejects.toThrow(/returned null/i);
    });

    it("throws in L1 fallback when RPC fails and fallback SELECT returns a DB error", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: null, error: { message: "rpc unavailable" } })),
          from: vi.fn((table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () =>
              table === "addsactive" || table === "adds"
                ? { data: null, error: { message: "pg read timeout" } }
                : { data: null, error: null }
            ),
            insert: vi.fn(async () => ({ error: null })),
          })),
        },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");
      await expect(
        recordCoalescedAdSeen("ad-l1-read-err", "u@paayh.com", {
          userCap: 1,
          isPlatformPost: false,
          dbImpressionCount: 5,
        })
      ).rejects.toThrow(/pg read timeout/i);
    });

    it("bufferAdImpression throws when Redis is offline and fallback SELECT returns a DB error", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: null, error: { message: "rpc unavailable" } })),
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: { message: "fallback select failed" } })),
          })),
        },
      }));

      const { bufferAdImpression } = await import("@/lib/impressions/bufferWrites");
      await expect(bufferAdImpression("ad-buf-read-err", 1)).rejects.toThrow(/fallback select failed/i);
    });
  });

  describe("4. 'share' -> 'clicks_share' across SQL migration, Web, Edge & snapshots", () => {
    it("migration 20261225050000 adds clicks_share and fixes increment_ad_clicks_batch + bulk while preserving Rec #27 & Rec #3 hardening", () => {
      const sql = readRepoFile(
        "supabase/migrations/20261225050000_add_clicks_share_and_fix_batch_rpc_rec6.sql"
      );

      for (const tbl of ["'addsactive'", "'adds'", "'completed_ads'", "'addscompleted'"]) {
        expect(sql).toContain(tbl);
      }
      expect(sql).toContain("ADD COLUMN IF NOT EXISTS clicks_share INTEGER NOT NULL DEFAULT 0");

      // increment_ad_clicks_batch fixed + Rec #27 hardening preserved
      expect(sql).toContain("WHEN 'share' THEN 'share'");
      expect(sql).not.toContain("WHEN 'share' THEN 'website'");
      expect(sql).toContain("FILTER (WHERE canonical_type = 'share'), 0)::INT AS d_share");
      expect(sql).toContain("clicks_share = COALESCE(t.clicks_share, 0) + agg.d_share");
      expect(sql).toContain("SET search_path = public, pg_temp");
      expect(sql).toContain("SET statement_timeout = '10s'");
      expect(sql).toContain("SET lock_timeout = '2s'");
      expect(sql).toContain("ORDER BY t.id ASC");
      expect(sql).toContain("FOR UPDATE OF t");
      expect(sql).toContain(
        "REVOKE ALL ON FUNCTION public.increment_ad_clicks_batch(UUID[], TEXT[], INT[]) FROM PUBLIC, anon, authenticated;"
      );
      expect(sql).toContain(
        "GRANT EXECUTE ON FUNCTION public.increment_ad_clicks_batch(UUID[], TEXT[], INT[]) TO service_role;"
      );

      // increment_ad_clicks_bulk fixed + hardened
      expect(sql).toContain("WHEN v_raw = 'share' THEN 'clicks_share'");
      expect(sql).toContain("WHEN v_raw IN ('website', 'visit_website', 'brand_visit') THEN 'clicks_website'");

      // archive_completed_ad preserves clicks_share monotonically & deletes live row
      expect(sql).toContain("'clicks_share'");
      expect(sql).toContain("DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;");
      expect(sql).toContain("DELETE FROM public.addsactive WHERE id = p_ad_id;");
    });

    it("Web constants, Edge handler, and Web/Edge completedAdSnapshot wire clicks_share cleanly", async () => {
      const { CLICK_TYPE_TO_COLUMN, CLICK_BUFFER_REDIS_KEYS } = await import(
        "@/lib/impressions/constants"
      );
      expect(CLICK_TYPE_TO_COLUMN.share).toBe("clicks_share");
      expect(CLICK_BUFFER_REDIS_KEYS.share).toBe("buffer:{clicks_share}");

      const { buildCompletedAdSnapshot } = await import("@/lib/ads/completedAdSnapshot");
      const snap = buildCompletedAdSnapshot({
        id: "ad-share-snap",
        clicks_website: 3,
        clicks_share: 7,
      });
      expect(snap.clicks_website).toBe(3);
      expect(snap.clicks_share).toBe(7);

      const edgeSnapSrc = readRepoFile("supabase/functions/_shared/completedAdSnapshot.ts");
      expect(edgeSnapSrc).toContain("clicks_share: Number(row.clicks_share ?? 0),");

      const edgeClickSrc = readRepoFile("supabase/functions/campaigns-action/engagementSeenClick.ts");
      expect(edgeClickSrc).toContain('share: "clicks_share",');
      expect(edgeClickSrc).not.toContain("if (!isShareClick)");
      expect(edgeClickSrc).toContain("buffer:{clicks_${canonicalClickType}}");

      // Neither Web nor Edge feed queries select clicks_share (matches other un-selected clicks_* cols)
      const webFeedCaches = readRepoFile("lib/feed/feedCaches.ts");
      const edgeFeedAds = readRepoFile("supabase/functions/campaigns-action/feedAds.ts");
      expect(webFeedCaches).not.toContain("clicks_share");
      expect(edgeFeedAds).not.toContain("clicks_share");
    });

    it("Mobile campaignsMetricsState.ts maps share -> clicks_share without inflating clicks_website", () => {
      const mobileStatePath = "C:\\Users\\USER\\Desktop\\xea-mobile\\lib\\api\\campaignsMetricsState.ts";
      if (!fs.existsSync(mobileStatePath)) return;
      const src = fs.readFileSync(mobileStatePath, "utf8");
      expect(src).toContain('"clicks_share"');
      expect(src).toContain('share: "clicks_share"');
      expect(src).not.toContain('share: "clicks_website"');
    });
  });
});
