import crypto from "node:crypto";
import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TEST_SECRET = "step4-test-earn-secret-key-32ch!";

function signHmacSha384(payload: string, secret = TEST_SECRET): string {
  return crypto.createHmac("sha384", secret).update(payload).digest("hex");
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function loadEdgeHelpersModule(upstashPipeline: ReturnType<typeof vi.fn>) {
  const absPath = path.join(
    process.cwd(),
    "supabase/functions/campaigns-action/engagementHelpers.ts",
  );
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
    if (specifier === "../_shared/atwEngine.ts") return { computeAtwTierDetails: () => ({}) };
    if (specifier === "../_shared/bufferShards.ts") {
      return {
        getBufferRoutedAndLegacyKeysEdge: (k: string) => [k],
        resolveBufferShardKeyEdge: (k: string) => k,
      };
    }
    if (specifier === "../_shared/categoryPool.ts") {
      return { evictAdFromRedisCategoryPoolsEdge: async () => {} };
    }
    if (specifier === "../_shared/cors.ts") {
      return {
        AFFILIATE_EMAILS: new Set(),
        errorResponse: (msg: string, status = 400) =>
          new Response(JSON.stringify({ error: msg }), { status }),
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status }),
      };
    }
    if (specifier === "../_shared/milestoneNotifications.ts") {
      return { checkAndInsertEdgeMilestoneNotifications: async () => ({}) };
    }
    if (specifier === "../_shared/rateLimit.ts") {
      return { checkEdgeRateLimit: async () => ({ allowed: true }), upstashPipeline };
    }
    if (specifier === "../_shared/replayGuardDb.ts") {
      return {
        dbCheckReplayGuardKeys: async () => ({ ok: false }),
        dbAcquireReplayGuard: async () => ({ ok: false, unavailable: true }),
        dbReleaseReplayGuard: async () => {},
        dbIncrReplayGuard: async () => ({ ok: false }),
      };
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null };
    }
    if (specifier === "../_shared/highlightImpressionToken.ts") {
      return {
        verifyHighlightImpressionTokenEdge: async () => ({ ok: true }),
      };
    }
    throw new Error(`Unexpected import in engagementHelpers.ts: ${specifier}`);
  };

  const denoStub = {
    env: {
      get: (k: string) => {
        if (k === "UPSTASH_REDIS_REST_URL") return "https://fake-upstash.example.com";
        if (k === "UPSTASH_REDIS_REST_TOKEN") return "fake-token";
        if (k === "DENO_ENV") return "test";
        return undefined;
      },
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports as {
    tryBurnSeenFeedProgressWithStatus: (token: string) => Promise<"ok" | "duplicate" | "unavailable">;
  };
}

interface RedisRecord {
  val: string;
  ttlSeconds?: number;
}

function makeRedisStateMock() {
  const store = new Map<string, RedisRecord>();
  const setCalls: Array<{ key: string; val: string; args: unknown[] }> = [];
  const delCalls: string[] = [];
  const evalCalls: Array<{ key: string; owner: string }> = [];

  const mock = {
    store,
    setCalls,
    delCalls,
    evalCalls,
    get: vi.fn(async (k: string) => store.get(k)?.val ?? null),
    exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
    hget: vi.fn(async (k: string, f: string) => store.get(`${k}::${f}`)?.val ?? null),
    hset: vi.fn(async (k: string, f: string, v: string) => {
      store.set(`${k}::${f}`, { val: v });
      return 1;
    }),
    sadd: vi.fn(async () => 1),
    expire: vi.fn(async () => 1),
    del: vi.fn(async (k: string) => {
      delCalls.push(k);
      return store.delete(k) ? 1 : 0;
    }),
    set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
      setCalls.push({ key: k, val: v, args });
      const hasNx = args.includes("NX");
      if (hasNx && store.has(k)) return null;
      const exIdx = args.indexOf("EX");
      const ttlSeconds = exIdx >= 0 ? Number(args[exIdx + 1]) : undefined;
      store.set(k, { val: v, ttlSeconds });
      return "OK";
    }),
    eval: vi.fn(async (_script: string, _numKeys: number, key: string, owner: string) => {
      evalCalls.push({ key, owner });
      const rec = store.get(key);
      if (rec && rec.val === owner) {
        store.delete(key);
        return 1;
      }
      return 0;
    }),
  };
  return mock;
}

function makeSeenReq(adId: string, token: string, servedAt: number) {
  return new NextRequest("http://localhost:3000/api/seen", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ adId, token, servedAt: String(servedAt) }),
  });
}

function makeMonetizeReq(adId: string, token: string, servedAt: number) {
  return new NextRequest("http://localhost:3000/api/monetize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ adId, token, servedAt: String(servedAt) }),
  });
}

describe("Step 4: Seen/Monetize replay window, lock cleanup, post-validation burn & final-viewer earn race", () => {
  const prevEarnSecret = process.env.EARN_TOKEN_SECRET;
  const prevAuth0Secret = process.env.AUTH0_SECRET;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.EARN_TOKEN_SECRET = TEST_SECRET;
    process.env.AUTH0_SECRET = TEST_SECRET;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevEarnSecret === undefined) delete process.env.EARN_TOKEN_SECRET;
    else process.env.EARN_TOKEN_SECRET = prevEarnSecret;
    if (prevAuth0Secret === undefined) delete process.env.AUTH0_SECRET;
    else process.env.AUTH0_SECRET = prevAuth0Secret;
  });

  describe("1. POST /api/seen EX 7500 replay burn, read-only used:feed_token check & try/finally lock release", () => {
    function setupSeenMocks(options: {
      email?: string;
      adRow?: Record<string, unknown>;
      lifetimeViews?: number;
      quotaAllowed?: boolean;
      reserveResult?: { reserved: boolean; exhausted: boolean; fallbackToDbCounter: boolean };
      seenImpl?: () => Promise<number | undefined>;
      progressImpl?: () => Promise<Record<string, unknown>>;
      redis?: ReturnType<typeof makeRedisStateMock>;
    } = {}) {
      const email = options.email ?? "viewer@test.com";
      const redis = options.redis ?? makeRedisStateMock();
      const adRow = options.adRow ?? {
        id: "ad-step4-seen",
        user_email: "owner@test.com",
        cost_per_impression: 25,
        impressions: 100,
        impression_count: 10,
        user_frequency_cap: 1,
        is_admin_post: false,
      };
      const recordCoalescedAdSeen = vi.fn(
        options.seenImpl ?? (async () => 11),
      );
      const recordUserClickProgress = vi.fn(
        options.progressImpl ??
          (async () => ({
            clicksCount: 100,
            isMonetized: false,
            atwTier: "ATW1",
            isExempt: false,
            attentionWorthScore: 0.1,
            milestoneNotified: false,
            monetizationUnlocked: false,
            atwUpgraded: false,
          })),
      );
      const releaseAdBudgetSlot = vi.fn(async () => {});
      const reserveAdBudgetSlot = vi.fn(
        async () =>
          options.reserveResult ?? {
            reserved: true,
            exhausted: false,
            fallbackToDbCounter: false,
          },
      );
      const evictExhaustedAdCaches = vi.fn(async () => {});

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => "u-viewer"),
      }));
      vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => true }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => ({
          allowed: options.quotaAllowed ?? true,
          limit: 2,
          count: options.quotaAllowed === false ? 2 : 1,
          resetInSeconds: 3600,
        })),
        resolveDailyRetargetMultiplier: vi.fn(() => 1),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        reserveAdBudgetSlot,
        releaseAdBudgetSlot,
        recordCoalescedAdSeen,
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress,
      }));
      vi.doMock("@/lib/earn/claimPostProcess", () => ({ evictExhaustedAdCaches }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchImpressionWebhook: vi.fn(async () => {}),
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
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data:
                      options.lifetimeViews !== undefined
                        ? { view_count: options.lifetimeViews }
                        : null,
                    error: null,
                  }),
                }),
                maybeSingle: async () => ({ data: adRow, error: null }),
              }),
            }),
          })),
        },
      }));

      redis.store.set(`ad:detail:${adRow.id}`, { val: JSON.stringify(adRow) });
      redis.store.set(`user:freq_lifetime:${email}::${adRow.id}`, {
        val: String(options.lifetimeViews ?? 0),
      });

      return {
        redis,
        adId: String(adRow.id),
        email,
        recordCoalescedAdSeen,
        recordUserClickProgress,
        reserveAdBudgetSlot,
        releaseAdBudgetSlot,
        evictExhaustedAdCaches,
      };
    }

    it("burns used:feed_progress:* with EX 7500 (never writes used:feed_token:*), keeping locks intact on committed 200 and enabling Earn+ afterwards", async () => {
      const ctx = setupSeenMocks();
      const { POST } = await import("@/app/api/seen/route");
      const servedAt = Date.now() - 30_000;
      const token = signHmacSha384(`${ctx.adId}:${ctx.email}:${servedAt}`);
      const tokHash = sha256Hex(token);

      const res = await POST(makeSeenReq(ctx.adId, token, servedAt));
      expect(res.status).toBe(200);
      expect((await res.json()).success).toBe(true);

      // Must burn used:feed_progress:* with EX 7500
      const progSet = ctx.redis.setCalls.find((c) => c.key === `used:feed_progress:${tokHash}`);
      expect(progSet).toBeDefined();
      expect(progSet!.args).toContain(7500);
      expect(progSet!.args).toContain("NX");
      expect(ctx.redis.store.get(`used:feed_progress:${tokHash}`)?.ttlSeconds).toBe(7500);

      // Must NEVER write used:feed_token:* (Earn+ needs it for the same feed token)
      expect(ctx.redis.setCalls.some((c) => c.key.startsWith("used:feed_token:"))).toBe(false);
      expect(ctx.redis.store.has(`used:feed_token:${tokHash}`)).toBe(false);

      // Must keep anti-bot dedup/pace locks & burn keys on committed 200
      expect(ctx.redis.delCalls).not.toContain(`lock:click:${ctx.email}:${ctx.adId}:seen`);
      expect(ctx.redis.delCalls).not.toContain(`lock:seen_pace:${ctx.email}`);
      expect(ctx.redis.delCalls).not.toContain(`used:feed_progress:${tokHash}`);

      // Verify /api/earn's verifyEarnHmacAndDwell still accepts this token with progressAlreadyCounted=true
      const { verifyEarnHmacAndDwell } = await import("@/lib/earn/pohHmacChecks");
      const earnViewStartedAt = Date.now() - 25_000;
      const viewToken = signHmacSha384(`view:${ctx.adId}:${ctx.email}:${earnViewStartedAt}:${servedAt}`);
      const earnCheck = await verifyEarnHmacAndDwell(
        {
          adId: ctx.adId,
          type: "earn",
          emailKey: ctx.email,
          rawEmail: ctx.email,
          token,
          servedAt: String(servedAt),
          viewToken,
          viewStartedAt: String(earnViewStartedAt),
          bonusSecondsInput: 0,
        },
        null,
      );
      expect(earnCheck.earlyReturn?.errorResponse).toBeUndefined();
      expect(earnCheck.progressAlreadyCounted).toBe(true);
    });

    it("returns duplicate:true and releases locks when used:feed_token:* is already burned by Earn+/Monetize", async () => {
      const redis = makeRedisStateMock();
      const adId = "ad-tok-already-burned";
      const email = "tokburned@test.com";
      const servedAt = Date.now() - 5_000;
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`);
      const tokHash = sha256Hex(token);
      redis.store.set(`used:feed_token:${tokHash}`, { val: "earn-owner", ttlSeconds: 7500 });

      const ctx = setupSeenMocks({
        email,
        redis,
        adRow: {
          id: adId,
          user_email: "owner@test.com",
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 10,
          user_frequency_cap: 1,
          is_admin_post: false,
        },
      });
      const { POST } = await import("@/app/api/seen/route");

      const res = await POST(makeSeenReq(adId, token, servedAt));
      expect(res.status).toBe(200);
      expect((await res.json()).duplicate).toBe(true);
      expect(ctx.recordCoalescedAdSeen).not.toHaveBeenCalled();
      expect(ctx.recordUserClickProgress).not.toHaveBeenCalled();
      // Locks released, existing used:feed_token untouched
      expect(redis.delCalls).toContain(`lock:click:${email}:${adId}:seen`);
      expect(redis.delCalls).toContain(`lock:seen_pace:${email}`);
      expect(redis.store.get(`used:feed_token:${tokHash}`)?.val).toBe("earn-owner");
    });

    it("releases acquired dedup/pace locks via finally on EVERY early return (cooldown 429, burned progress, isOwner, frequencyCapped, windowCapped, isExhausted, NX duplicate, post-commit error keeps locks)", async () => {
      const cases: Array<{
        name: string;
        setup: (redis: ReturnType<typeof makeRedisStateMock>, email: string, adId: string, token: string) => Parameters<typeof setupSeenMocks>[0];
        expectedStatus: number;
        expectLocksDeleted: boolean;
        expectBurnPreserved?: string;
      }> = [
        {
          name: "cooldown 429",
          setup: (redis, email) => {
            redis.store.set(`user:cooldown:${email}`, {
              val: JSON.stringify({
                cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
                cooldownType: "pacing_15m",
              }),
            });
            return {};
          },
          expectedStatus: 429,
          expectLocksDeleted: true,
        },
        {
          name: "already burned used:feed_progress:*",
          setup: (redis, _email, _adId, token) => {
            redis.store.set(`used:feed_progress:${sha256Hex(token)}`, { val: "other" });
            return {};
          },
          expectedStatus: 200,
          expectLocksDeleted: true,
          expectBurnPreserved: "other",
        },
        {
          name: "isOwner",
          setup: (_redis, email, adId) => ({
            adRow: {
              id: adId,
              user_email: email,
              cost_per_impression: 25,
              impressions: 100,
              impression_count: 10,
              user_frequency_cap: 1,
              is_admin_post: false,
            },
          }),
          expectedStatus: 200,
          expectLocksDeleted: true,
        },
        {
          name: "frequencyCapped",
          setup: () => ({ lifetimeViews: 1 }),
          expectedStatus: 200,
          expectLocksDeleted: true,
        },
        {
          name: "windowCapped",
          setup: () => ({ quotaAllowed: false }),
          expectedStatus: 200,
          expectLocksDeleted: true,
        },
        {
          name: "isExhausted (CAMPAIGN_COMPLETED)",
          setup: () => ({
            reserveResult: { reserved: false, exhausted: true, fallbackToDbCounter: false },
          }),
          expectedStatus: 400,
          expectLocksDeleted: true,
        },
        {
          name: "recordCoalescedAdSeen throws (503 rollback)",
          setup: () => ({
            seenImpl: async () => {
              throw new Error("redis buffer down");
            },
          }),
          expectedStatus: 503,
          expectLocksDeleted: true,
        },
        {
          name: "recordUserClickProgress throws after committed seen write (500 keeps locks & burn)",
          setup: () => ({
            progressImpl: async () => {
              throw new Error("progress write failed");
            },
          }),
          expectedStatus: 500,
          expectLocksDeleted: false,
        },
      ];

      for (let i = 0; i < cases.length; i++) {
        vi.resetModules();
        const c = cases[i];
        const redis = makeRedisStateMock();
        const email = `case${i}@test.com`;
        const adId = `ad-case-${i}`;
        const servedAt = Date.now() - 4_000;
        const token = signHmacSha384(`${adId}:${email}:${servedAt}`);
        const extra = c.setup(redis, email, adId, token);

        setupSeenMocks({
          ...(extra ?? {}),
          email,
          redis,
          adRow: extra?.adRow ?? {
            id: adId,
            user_email: "owner@test.com",
            cost_per_impression: 25,
            impressions: 100,
            impression_count: 10,
            user_frequency_cap: 1,
            is_admin_post: false,
          },
        });
        const { POST } = await import("@/app/api/seen/route");
        const res = await POST(makeSeenReq(adId, token, servedAt));
        expect(res.status, c.name).toBe(c.expectedStatus);

        const lockKey = `lock:click:${email}:${adId}:seen`;
        const paceKey = `lock:seen_pace:${email}`;
        if (c.expectLocksDeleted) {
          expect(redis.delCalls, `${c.name} should delete lockKey`).toContain(lockKey);
          expect(redis.delCalls, `${c.name} should delete paceKey`).toContain(paceKey);
        } else {
          expect(redis.delCalls, `${c.name} must NOT delete lockKey after commit`).not.toContain(lockKey);
          expect(redis.delCalls, `${c.name} must NOT delete paceKey after commit`).not.toContain(paceKey);
          expect(redis.store.has(`used:feed_progress:${sha256Hex(token)}`), `${c.name} must keep burn key`).toBe(true);
        }
        if (c.expectBurnPreserved !== undefined) {
          expect(redis.store.get(`used:feed_progress:${sha256Hex(token)}`)?.val, c.name).toBe(c.expectBurnPreserved);
        }
      }
    });

    it("releases ONLY globalPaceKey (never another request's lockKey) when lockKey is already held in Redis", async () => {
      const redis = makeRedisStateMock();
      const email = "race@test.com";
      const adId = "ad-race-lock";
      const lockKey = `lock:click:${email}:${adId}:seen`;
      const paceKey = `lock:seen_pace:${email}`;
      // Simulate Request A already holding lockKey
      redis.store.set(lockKey, { val: "1", ttlSeconds: 3 });

      setupSeenMocks({
        email,
        redis,
        adRow: {
          id: adId,
          user_email: "owner@test.com",
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 10,
          user_frequency_cap: 1,
          is_admin_post: false,
        },
      });
      const { POST } = await import("@/app/api/seen/route");
      const servedAt = Date.now() - 4_000;
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`);

      const res = await POST(makeSeenReq(adId, token, servedAt));
      expect(res.status).toBe(200);
      expect((await res.json()).duplicate).toBe(true);
      expect(redis.delCalls).not.toContain(lockKey);
      expect(redis.delCalls).toContain(paceKey);
      expect(redis.store.has(lockKey)).toBe(true);
    });

    it("preserves Mutual+ -> /api/seen paid separation with EX 7500 on used:feed_progress_paid:*", async () => {
      const redis = makeRedisStateMock();
      const email = "mutualseen@test.com";
      const adId = "ad-mut-seen";
      const servedAt = Date.now() - 4_000;
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`);
      const tokHash = sha256Hex(token);
      redis.store.set(`used:feed_progress:${tokHash}`, { val: "mut-owner", ttlSeconds: 7500 });
      redis.store.set(`used:feed_progress_mutual:${tokHash}`, { val: "mut-owner", ttlSeconds: 7500 });

      const ctx = setupSeenMocks({
        email,
        redis,
        adRow: {
          id: adId,
          user_email: "owner@test.com",
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 10,
          user_frequency_cap: 1,
          is_admin_post: false,
        },
      });
      const { POST } = await import("@/app/api/seen/route");

      const res = await POST(makeSeenReq(adId, token, servedAt));
      expect(res.status).toBe(200);
      expect(ctx.recordCoalescedAdSeen).toHaveBeenCalledTimes(1);
      expect(ctx.recordUserClickProgress).not.toHaveBeenCalled();
      expect(redis.store.get(`used:feed_progress_paid:${tokHash}`)?.ttlSeconds).toBe(7500);
      expect(redis.store.get(`used:feed_progress_mutual:${tokHash}`)?.val).toBe("mut-owner");
    });

    it("does NOT delete another request's used:feed_progress:* burn key when SET throws in non-prod fallback and recordCoalescedAdSeen fails", async () => {
      const redis = makeRedisStateMock();
      const email = "noclobber@test.com";
      const adId = "ad-noclobber";
      const servedAt = Date.now() - 4_000;
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`);
      const tokHash = sha256Hex(token);
      const burnKey = `used:feed_progress:${tokHash}`;
      const origSet = redis.set.getMockImplementation()!;
      redis.set.mockImplementation(async (k: string, v: string, ...args: unknown[]) => {
        if (k === burnKey) throw new Error("transient redis write error");
        return origSet(k, v, ...args);
      });

      setupSeenMocks({
        email,
        redis,
        adRow: {
          id: adId,
          user_email: "owner@test.com",
          cost_per_impression: 25,
          impressions: 100,
          impression_count: 10,
          user_frequency_cap: 1,
          is_admin_post: false,
        },
        seenImpl: async () => {
          // Simulate another request having committed the burn key meanwhile
          redis.store.set(burnKey, { val: "other-req", ttlSeconds: 7500 });
          throw new Error("impression write failed");
        },
      });
      const { POST } = await import("@/app/api/seen/route");

      const res = await POST(makeSeenReq(adId, token, servedAt));
      expect(res.status).toBe(503);
      expect(redis.delCalls).not.toContain(burnKey);
      expect(redis.store.get(burnKey)?.val).toBe("other-req");
    });
  });

  describe("2. Edge campaigns-action engagementHelpers.ts EX 7500 parity", () => {
    it("Edge earn-payout engagementActions.ts burns EX 7500, checks read-only used:feed_token:*, and releases ONLY acquired locks on early returns", async () => {
      const absPath = path.join(
        process.cwd(),
        "supabase/functions/earn-payout/engagementActions.ts",
      );
      const raw = fs.readFileSync(absPath, "utf8");
      const transpiled = ts.transpileModule(raw, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
        fileName: absPath,
      }).outputText;

      const store = new Map<string, string>();
      const pipeLog: Array<Array<string | number>> = [];
      const burnTtls: number[] = [];
      const upstashPipeline = vi.fn(async (cmds: Array<Array<string | number>>) => {
        pipeLog.push(...cmds);
        return cmds.map((c) => {
          const op = String(c[0]);
          const key = String(c[1] ?? "");
          if (op === "GET") return { result: store.get(key) ?? null };
          if (op === "HGET") return { result: null };
          if (op === "EXISTS") return { result: store.has(key) ? 1 : 0 };
          if (op === "SET") {
            if (c.includes("NX") && store.has(key)) return { result: null };
            store.set(key, String(c[2]));
            return { result: "OK" };
          }
          if (op === "DEL") {
            store.delete(key);
            return { result: 1 };
          }
          if (op === "EVAL") return { result: [1, 1, 28800] };
          return { result: "OK" };
        });
      });

      const customRequire = (specifier: string) => {
        if (specifier === "../_shared/atwEngine.ts") {
          return { computeAtwTierDetails: () => ({ tier: "ATW1", level: 1, isUnlimited: false, holdingCap: 30000 }) };
        }
        if (specifier === "../_shared/bufferShards.ts") {
          return { resolveBufferShardKeyEdge: (k: string) => k };
        }
        if (specifier === "../_shared/cors.ts") {
          return {
            AFFILIATE_EMAILS: new Set(),
            errorResponse: (msg: string, status = 400, extra: Record<string, unknown> = {}) =>
              new Response(JSON.stringify({ success: false, error: msg, ...extra }), { status }),
            jsonResponse: (body: unknown, status = 200) =>
              new Response(JSON.stringify(body), { status }),
          };
        }
        if (specifier === "../_shared/milestoneNotifications.ts") {
          return { checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }) };
        }
        if (specifier === "../_shared/rateLimit.ts") {
          return { isUpstashQuotaCircuitOpen: () => false, upstashPipeline };
        }
        if (specifier === "../_shared/userIdResolver.ts") {
          return { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => null };
        }
        if (specifier === "../_shared/targeting.ts") {
          return { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }) };
        }
        if (specifier === "./claimGuards.ts") {
          return {
            releaseEdgeAdBudgetSlot: async () => {},
            reserveEdgeAdBudgetSlot: async () => ({ reserved: true, exhausted: false }),
          };
        }
        if (specifier === "../_shared/geoDistribution.ts") {
          return {
            extractViewerGeoFromHeadersEdge: () => ({ country: "NG", region: null }),
            buildGeoPipelineCommandsEdge: () => [],
            recordAdGeoFallbackEdge: async () => {},
            compensateGeoPipelineEdge: () => {},
            reconcileGeoTailEdge: () => {},
            scheduleGeoDeltaEdge: () => {},
          };
        }
        if (specifier === "./tokenAndArchive.ts") {
          return {
            acquireEdgeMutualLockAndPace: async () => ({ ok: true }),
            archiveExhaustedAd: async () => {},
            extractFeedTokenParams: (b: Record<string, unknown>) => ({
              token: String(b.token || "tok"),
              servedAtRaw: String(b.servedAt || Date.now()),
            }),
            getEarnSigningCandidateSecrets: () => [TEST_SECRET],
            getEarnSigningSecret: () => TEST_SECRET,
            hashEdgeToken: async (t: string) => sha256Hex(t),
            releaseEdgeMutualLock: async () => {},
            signHmacToken: async () => "sig",
            tryBurnEdgeFeedProgressWithStatus: async (_t: string, ttl: number) => {
              burnTtls.push(ttl);
              return "ok";
            },
            verifyFeedTokenMandatory: async () => null,
            verifyHmacToken: async () => true,
          };
        }
        const sharedFallback = resolveNewEdgeSharedFallback("engagementActions.ts", specifier);
        if (sharedFallback) return sharedFallback;
        throw new Error(`Unexpected import in engagementActions.ts: ${specifier}`);
      };

      const mod = { exports: {} as Record<string, unknown> };
      const fn = new Function("require", "module", "exports", "Deno", transpiled);
      fn(customRequire, mod, mod.exports, {
        env: {
          get: (k: string) => {
            if (k === "UPSTASH_REDIS_REST_URL") return "https://fake-upstash.example.com";
            if (k === "UPSTASH_REDIS_REST_TOKEN") return "fake-token";
            return undefined;
          },
        },
      });
      const handleSeenAction = mod.exports.handleSeenAction as (
        sb: unknown,
        adId: string,
        email: string,
        reqEmail: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const makeSb = (ownerEmail = "owner@test.com") => ({
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () =>
                table === "users"
                  ? { data: { id: "u1", monetization_clicks: 10, monetized: "false", is_blocked: false }, error: null }
                  : table === "addsactive"
                    ? { data: { id: "ad-ep-1", user_email: ownerEmail, is_paused: false, completed_at: null, cost_per_impression: 10, impressions: 100, impression_count: 5 }, error: null }
                    : { data: null, error: null },
              eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }),
            }),
          }),
          update: () => ({
            eq: async () => ({ error: null }),
          }),
        }),
        rpc: async () => ({ data: { new_click_count: 11, monetization_clicks: 11 }, error: null }),
      });

      // A. Healthy seen burns EX 7500 (never 1800) and never writes used:feed_token:*
      const rOk = await handleSeenAction(makeSb(), "ad-ep-1", "v@test.com", "v@test.com", {
        token: "ep-tok-ok",
        servedAt: String(Date.now() - 5_000),
      });
      expect(rOk.status).toBe(200);
      expect(burnTtls).toEqual([7500]);
      expect(pipeLog.some((c) => c[0] === "SET" && String(c[1]).startsWith("used:feed_token:"))).toBe(false);

      // B. Pre-burned used:feed_token:* returns duplicate:true and releases acquired locks
      store.clear();
      pipeLog.length = 0;
      const burnedTok = "ep-tok-burned";
      store.set(`used:feed_token:${sha256Hex(burnedTok)}`, "earn-owner");
      const rDup = await handleSeenAction(makeSb(), "ad-ep-1", "v@test.com", "v@test.com", {
        token: burnedTok,
        servedAt: String(Date.now() - 5_000),
      });
      expect(rDup.status).toBe(200);
      expect((await rDup.json()).duplicate).toBe(true);
      expect(pipeLog.some((c) => c[0] === "DEL" && c[1] === "lock:click:v@test.com:ad-ep-1:seen")).toBe(true);
      expect(pipeLog.some((c) => c[0] === "DEL" && c[1] === "lock:seen_pace:v@test.com")).toBe(true);
      expect(store.get(`used:feed_token:${sha256Hex(burnedTok)}`)).toBe("earn-owner");

      // C. When lockKey is held by another request while paceKey is acquired, release ONLY paceKey
      store.clear();
      pipeLog.length = 0;
      store.set("lock:click:v@test.com:ad-ep-1:seen", "other");
      const rContend = await handleSeenAction(makeSb(), "ad-ep-1", "v@test.com", "v@test.com", {
        token: "ep-tok-contend",
        servedAt: String(Date.now() - 5_000),
      });
      expect(rContend.status).toBe(200);
      expect(store.get("lock:click:v@test.com:ad-ep-1:seen")).toBe("other");
      expect(pipeLog.some((c) => c[0] === "DEL" && c[1] === "lock:seen_pace:v@test.com")).toBe(true);
      expect(pipeLog.some((c) => c[0] === "DEL" && c[1] === "lock:click:v@test.com:ad-ep-1:seen")).toBe(false);

      // D. isOwner releases both locks
      store.clear();
      pipeLog.length = 0;
      const rOwner = await handleSeenAction(makeSb("v@test.com"), "ad-ep-1", "v@test.com", "v@test.com", {
        token: "ep-tok-owner",
        servedAt: String(Date.now() - 5_000),
      });
      expect(rOwner.status).toBe(200);
      expect((await rOwner.json()).isOwner).toBe(true);
      expect(pipeLog.some((c) => c[0] === "DEL" && c[1] === "lock:click:v@test.com:ad-ep-1:seen")).toBe(true);
      expect(pipeLog.some((c) => c[0] === "DEL" && c[1] === "lock:seen_pace:v@test.com")).toBe(true);
    });

    it("Edge campaigns-action engagementSeenClick.ts checks read-only used:feed_token:* and releases ONLY acquired locks on early returns", async () => {
      const absPath = path.join(
        process.cwd(),
        "supabase/functions/campaigns-action/engagementSeenClick.ts",
      );
      const raw = fs.readFileSync(absPath, "utf8");
      const transpiled = ts.transpileModule(raw, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
        fileName: absPath,
      }).outputText;

      const store = new Map<string, string>();
      const pipeLog: Array<Array<string | number>> = [];
      const upstashPipeline = vi.fn(async (cmds: Array<Array<string | number>>) => {
        pipeLog.push(...cmds);
        return cmds.map((c) => {
          const op = String(c[0]);
          const key = String(c[1] ?? "");
          if (op === "GET") return { result: store.get(key) ?? null };
          if (op === "HGET") return { result: null };
          if (op === "EXISTS") return { result: store.has(key) ? 1 : 0 };
          if (op === "SET") {
            if (c.includes("NX") && store.has(key)) return { result: null };
            store.set(key, String(c[2]));
            return { result: "OK" };
          }
          if (op === "DEL") {
            store.delete(key);
            return { result: 1 };
          }
          return { result: "OK" };
        });
      });

      const customRequire = (specifier: string) => {
        if (specifier === "../_shared/bufferShards.ts") return { resolveBufferShardKeyEdge: (k: string) => k };
        if (specifier === "../_shared/adPricing.ts") return { isCtaButtonAllowedForCategoryEdge: () => true };
        if (specifier === "../_shared/cors.ts") {
          return {
            errorResponse: (msg: string, status = 400, extra: Record<string, unknown> = {}) =>
              new Response(JSON.stringify({ success: false, error: msg, ...extra }), { status }),
            jsonResponse: (body: unknown, status = 200) =>
              new Response(JSON.stringify(body), { status }),
          };
        }
        if (specifier === "../_shared/kinematics.ts") return { evaluateKinematics: () => ({ isHuman: true }) };
        if (specifier === "../_shared/rateLimit.ts") {
          return {
            checkEdgeRateLimit: async () => ({ allowed: true }),
            isUpstashQuotaCircuitOpen: () => false,
            releaseEdgeLocalRateLimit: () => {},
            upstashPipeline,
          };
        }
        if (specifier === "../_shared/telemetryReplay.ts") return { buildEdgeTelemetryReplayKeys: async () => ({ primary: "", coarse: "" }) };
        if (specifier === "../_shared/userIdResolver.ts") return { primeUserIdCacheEdge: () => {}, resolveUserIdByEmailEdge: async () => null };
        if (specifier === "../_shared/targeting.ts") return { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1, dailyUserCap: 1 }) };
        if (specifier === "../_shared/eightHourWindowCap.ts") {
          return {
            consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, unavailable: false, limit: 2, count: 1, resetInSeconds: 3600 }),
            resolveDailyRetargetMultiplierEdge: () => 1,
          };
        }
        if (specifier === "../_shared/geoDistribution.ts") {
          return {
            extractViewerGeoFromHeadersEdge: () => ({ country: "NG", region: null }),
            buildGeoPipelineCommandsEdge: () => [],
            recordAdGeoFallbackEdge: async () => {},
            compensateGeoPipelineEdge: () => {},
            reconcileGeoTailEdge: () => {},
            scheduleGeoDeltaEdge: () => {},
          };
        }
        if (specifier === "./engagementHelpers.ts") {
          return {
            applySeenFallbackWrites: async () => 1,
            evictExhaustedAdCachesEdge: async () => {},
            finalizeSeenUserProgress: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
            handleRecordHighlightImpression: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
            releaseCampaignBudgetSlotEdge: async () => {},
            reserveCampaignBudgetSlotEdge: async () => ({ reserved: true, exhausted: false, fallbackToDbCounter: false }),
            tryBufferEdgeUserClickProgress: async () => true,
            tryBurnSeenFeedProgressWithStatus: async () => "ok",
            verifySignedFeedTokenEdge: async () => ({ ok: true, token: "ca-tok-burned", nowMs: Date.now(), tokenScope: "feed" }),
          };
        }
        const sharedFallback = resolveNewEdgeSharedFallback("engagementSeenClick.ts", specifier);
        if (sharedFallback) return sharedFallback;
        throw new Error(`Unexpected import in engagementSeenClick.ts: ${specifier}`);
      };

      const mod = { exports: {} as Record<string, unknown> };
      const fn = new Function("require", "module", "exports", "Deno", transpiled);
      fn(customRequire, mod, mod.exports, {
        env: { get: () => undefined },
      });
      const handleRecordSeen = mod.exports.handleRecordSeen as (
        sb: unknown,
        email: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const tokHash = sha256Hex("ca-tok-burned");
      store.set(`used:feed_token:${tokHash}`, "earn-owner");
      const rDup = await handleRecordSeen({ from: vi.fn(), rpc: vi.fn() }, "v@test.com", { adId: "ad-ca-1" });
      expect(rDup.status).toBe(200);
      expect((await rDup.json()).duplicate).toBe(true);
      expect(pipeLog.some((c) => c[0] === "DEL" && c[1] === "lock:click:v@test.com:ad-ca-1:seen")).toBe(true);
      expect(pipeLog.some((c) => c[0] === "DEL" && c[1] === "lock:seen_pace:v@test.com")).toBe(true);
      expect(store.get(`used:feed_token:${tokHash}`)).toBe("earn-owner");

      // Contention: lockKey held by another request, paceKey acquired by this request
      store.clear();
      pipeLog.length = 0;
      store.set("lock:click:v@test.com:ad-ca-1:seen", "other");
      const rContend = await handleRecordSeen({ from: vi.fn(), rpc: vi.fn() }, "v@test.com", { adId: "ad-ca-1" });
      expect(rContend.status).toBe(200);
      expect(store.get("lock:click:v@test.com:ad-ca-1:seen")).toBe("other");
      expect(pipeLog.some((c) => c[0] === "DEL" && c[1] === "lock:seen_pace:v@test.com")).toBe(true);
      expect(pipeLog.some((c) => c[0] === "DEL" && c[1] === "lock:click:v@test.com:ad-ca-1:seen")).toBe(false);
    });

    it("burns used:feed_progress:* with EX 7500 and does NOT write used:feed_token:*", async () => {
      const upstashPipeline = vi.fn(async (cmds: Array<Array<string | number>>) =>
        cmds.map(() => ({ result: "OK" })),
      );
      const { tryBurnSeenFeedProgressWithStatus } = loadEdgeHelpersModule(upstashPipeline);
      const status = await tryBurnSeenFeedProgressWithStatus("edge-tok-step4");
      expect(status).toBe("ok");
      const cmds = upstashPipeline.mock.calls.flatMap((c) => c[0] as Array<Array<string | number>>);
      expect(cmds).toHaveLength(1);
      expect(cmds[0]).toEqual([
        "SET",
        `used:feed_progress:${sha256Hex("edge-tok-step4")}`,
        "1",
        "EX",
        7500,
        "NX",
      ]);
    });
  });

  describe("3. POST /api/monetize post-validation burn, rollback & recordCoalescedAdSeen failure handling", () => {
    function setupMonetizeMocks(options: {
      email?: string;
      redis?: ReturnType<typeof makeRedisStateMock>;
      adRow?: Record<string, unknown> | null;
      adErr?: { message: string } | null;
      impRow?: Record<string, unknown> | null;
      impErr?: { message: string } | null;
      seenImpl?: () => Promise<number | undefined>;
      progressImpl?: () => Promise<Record<string, unknown>>;
    } = {}) {
      const email = options.email ?? "mon@test.com";
      const redis = options.redis ?? makeRedisStateMock();
      const adRow =
        options.adRow !== undefined
          ? options.adRow
          : {
              id: "ad-mon-1",
              user_email: "owner@test.com",
              user_frequency_cap: 2,
              is_paused: false,
              completed_at: null,
              is_admin_post: false,
              impressions: 100,
              impression_count: 10,
            };
      const recordCoalescedAdSeen = vi.fn(options.seenImpl ?? (async () => 11));
      const recordUserClickProgress = vi.fn(
        options.progressImpl ??
          (async () => ({
            clicksCount: 50,
            prevClicks: 49,
            isMonetized: false,
            prevMonetized: false,
            hasCancelled: false,
            monetizationDisabled: false,
            isExempt: false,
            atwTier: "ATW1",
            prevAtwTier: "ATW1",
            attentionWorthScore: 0.1,
            milestoneNotified: false,
            monetizationUnlocked: false,
            atwUpgraded: false,
            wasReset: false,
          })),
      );

      const dbRead = {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => {
            if (table === "addsactive") {
              return { data: adRow, error: options.adErr ?? null };
            }
            if (table === "ad_impressions") {
              return { data: options.impRow ?? null, error: options.impErr ?? null };
            }
            return {
              data: { monetized: "false", has_cancelled_monetization: false },
              error: null,
            };
          }),
        })),
      };

      vi.doMock("@/lib/redis", () => ({ default: redis, isRedisReady: () => true }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/atwBuffer", () => ({
        getPendingAtwScoreDelta: vi.fn(async () => 0),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({ recordCoalescedAdSeen }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress,
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        primeUserIdCache: vi.fn(),
        resolveUserIdByEmail: vi.fn(async () => "u-mon"),
      }));
      vi.doMock("@/lib/targetingEngine", () => ({
        getEarnTokenSecret: () => TEST_SECRET,
        verifyHmacSignature: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: dbRead,
        supabaseReadOnly: dbRead,
      }));

      return { redis, email, recordCoalescedAdSeen, recordUserClickProgress };
    }

    it("does NOT burn tokens on 404 (!adRow), 400 (isOwner), 400 (FREQUENCY_CAPPED), or 503 (DB error)", async () => {
      const invalidCases = [
        { name: "missing adRow", opts: { adRow: null }, status: 404 },
        {
          name: "paused adRow",
          opts: {
            adRow: {
              id: "ad-mon-1",
              user_email: "owner@test.com",
              user_frequency_cap: 2,
              is_paused: true,
              completed_at: null,
            },
          },
          status: 404,
        },
        {
          name: "isOwner",
          opts: {
            adRow: {
              id: "ad-mon-1",
              user_email: "mon@test.com",
              user_frequency_cap: 2,
              is_paused: false,
              completed_at: null,
            },
          },
          status: 400,
        },
        {
          name: "FREQUENCY_CAPPED",
          opts: { impRow: { id: "i-1", view_count: 2 } },
          status: 400,
        },
        {
          name: "exhausted non-admin ad (impression_count >= impressions)",
          opts: {
            adRow: {
              id: "ad-mon-1",
              user_email: "owner@test.com",
              user_frequency_cap: 1,
              is_paused: false,
              completed_at: null,
              is_admin_post: false,
              impressions: 100,
              impression_count: 100,
            },
          },
          status: 400,
        },
        {
          name: "DB lookup error",
          opts: { adErr: { message: "connection timeout" } },
          status: 503,
        },
      ];

      for (const c of invalidCases) {
        vi.resetModules();
        const ctx = setupMonetizeMocks(c.opts);
        const { POST } = await import("@/app/api/monetize/route");
        const servedAt = Date.now() - 25_000;
        const token = signHmacSha384(`ad-mon-1:${ctx.email}:${servedAt}`);
        const res = await POST(makeMonetizeReq("ad-mon-1", token, servedAt));
        expect(res.status, c.name).toBe(c.status);
        expect(ctx.redis.setCalls, `${c.name} must not burn any token`).toHaveLength(0);
        expect(ctx.recordCoalescedAdSeen, c.name).not.toHaveBeenCalled();
        expect(ctx.recordUserClickProgress, c.name).not.toHaveBeenCalled();
      }
    });

    it("rejects replay after /api/seen (31m later!) with 409 WITHOUT poisoning used:feed_token:* or touching mutual keys", async () => {
      const redis = makeRedisStateMock();
      const servedAt = Date.now() - 31 * 60_000; // 31 minutes ago (past old EX 1800, within 2h)
      const token = signHmacSha384(`ad-mon-1:mon@test.com:${servedAt}`);
      const tokHash = sha256Hex(token);
      redis.store.set(`used:feed_progress:${tokHash}`, { val: "1", ttlSeconds: 7500 });
      redis.store.set(`used:feed_progress_mutual:${tokHash}`, { val: "mut-owner", ttlSeconds: 7500 });

      const ctx = setupMonetizeMocks({ redis });
      const { POST } = await import("@/app/api/monetize/route");

      const res = await POST(makeMonetizeReq("ad-mon-1", token, servedAt));
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("ALREADY_RECORDED");
      expect(redis.setCalls.some((c) => c.key === `used:feed_token:${tokHash}`)).toBe(false);
      expect(redis.store.has(`used:feed_token:${tokHash}`)).toBe(false);
      expect(redis.store.get(`used:feed_progress:${tokHash}`)?.val).toBe("1");
      expect(redis.store.get(`used:feed_progress_mutual:${tokHash}`)?.val).toBe("mut-owner");
      expect(ctx.recordCoalescedAdSeen).not.toHaveBeenCalled();
      expect(ctx.recordUserClickProgress).not.toHaveBeenCalled();
    });

    it("rolls back owned used:feed_progress via owner-checked Lua when used:feed_token is already burned by Earn+", async () => {
      const redis = makeRedisStateMock();
      const servedAt = Date.now() - 25_000;
      const token = signHmacSha384(`ad-mon-1:mon@test.com:${servedAt}`);
      const tokHash = sha256Hex(token);
      redis.store.set(`used:feed_token:${tokHash}`, { val: "earn-owner", ttlSeconds: 7500 });

      const ctx = setupMonetizeMocks({ redis });
      const { POST } = await import("@/app/api/monetize/route");

      const res = await POST(makeMonetizeReq("ad-mon-1", token, servedAt));
      expect(res.status).toBe(409);
      expect(redis.store.has(`used:feed_progress:${tokHash}`)).toBe(false);
      expect(redis.store.get(`used:feed_token:${tokHash}`)?.val).toBe("earn-owner");
      expect(redis.evalCalls.some((e) => e.key === `used:feed_progress:${tokHash}`)).toBe(true);
      expect(ctx.recordCoalescedAdSeen).not.toHaveBeenCalled();
      expect(ctx.recordUserClickProgress).not.toHaveBeenCalled();
    });

    it("rolls back owned burn keys and skips recordUserClickProgress when recordCoalescedAdSeen throws (503), and keeps burn keys if recordUserClickProgress throws post-commit (500)", async () => {
      // Case A: recordCoalescedAdSeen fails -> 503, rollback owned keys, NO progress credit
      const redisA = makeRedisStateMock();
      const ctxA = setupMonetizeMocks({
        redis: redisA,
        seenImpl: async () => {
          throw new Error("impression buffer failed");
        },
      });
      const { POST: PostA } = await import("@/app/api/monetize/route");
      const servedAt = Date.now() - 25_000;
      const tokA = signHmacSha384(`ad-mon-1:mon@test.com:${servedAt}`);
      const hashA = sha256Hex(tokA);

      const resA = await PostA(makeMonetizeReq("ad-mon-1", tokA, servedAt));
      expect(resA.status).toBe(503);
      expect((await resA.json()).code).toBe("SEEN_RECORD_UNAVAILABLE");
      expect(ctxA.recordUserClickProgress).not.toHaveBeenCalled();
      expect(redisA.store.has(`used:feed_progress:${hashA}`)).toBe(false);
      expect(redisA.store.has(`used:feed_token:${hashA}`)).toBe(false);

      // Case B: recordCoalescedAdSeen succeeds, recordUserClickProgress throws -> 500, KEEP burn keys
      vi.resetModules();
      const redisB = makeRedisStateMock();
      setupMonetizeMocks({
        redis: redisB,
        progressImpl: async () => {
          throw new Error("click progress failed");
        },
      });
      const { POST: PostB } = await import("@/app/api/monetize/route");
      const tokB = signHmacSha384(`ad-mon-1:mon@test.com:${servedAt - 1000}`);
      const hashB = sha256Hex(tokB);

      const resB = await PostB(makeMonetizeReq("ad-mon-1", tokB, servedAt - 1000));
      expect(resB.status).toBe(500);
      expect(redisB.store.has(`used:feed_progress:${hashB}`)).toBe(true);
      expect(redisB.store.has(`used:feed_token:${hashB}`)).toBe(true);
    });

    it("serializes concurrent replays cleanly (exactly 1 succeeds, 1 gets 409)", async () => {
      const redis = makeRedisStateMock();
      const ctx = setupMonetizeMocks({ redis });
      const { POST } = await import("@/app/api/monetize/route");
      const servedAt = Date.now() - 25_000;
      const token = signHmacSha384(`ad-mon-1:mon@test.com:${servedAt}`);

      const [r1, r2] = await Promise.all([
        POST(makeMonetizeReq("ad-mon-1", token, servedAt)),
        POST(makeMonetizeReq("ad-mon-1", token, servedAt)),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
      expect(ctx.recordCoalescedAdSeen).toHaveBeenCalledTimes(1);
      expect(ctx.recordUserClickProgress).toHaveBeenCalledTimes(1);
    });
  });

  describe("4. SQL forward migration contract (20261227130000_fix_final_viewer_earn_race_step4.sql — static only, not executed on Postgres)", () => {
    const migName = "20261227130000_fix_final_viewer_earn_race_step4.sql";
    const migPath = path.join(process.cwd(), "supabase/migrations", migName);
    const rawSql = fs.readFileSync(migPath, "utf8");
    const stripped = stripSqlComments(rawSql);

    it("follows Step 3 migration, meets CI security/hygiene rules, and preserves all prior invariants", () => {
      const files = fs
        .readdirSync(path.join(process.cwd(), "supabase/migrations"))
        .filter((f) => f.endsWith(".sql"))
        .sort();
      expect(files.indexOf(migName)).toBeGreaterThan(
        files.indexOf("20261227120000_preserve_monetized_no_in_click_progress_step3.sql"),
      );

      expect(stripped).toContain("BEGIN;");
      expect(stripped).toContain("COMMIT;");
      expect(stripped).toContain("NOTIFY pgrst, 'reload schema';");
      expect(stripped).toContain("SECURITY DEFINER");
      expect(stripped).toContain("SET search_path = pg_catalog, public, pg_temp");
      expect(stripped).toContain("SET statement_timeout = '10s'");
      expect(stripped).toContain("SET lock_timeout = '2s'");
      expect(stripped).not.toMatch(/\bILIKE\b/i);
      expect(stripped).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);
      expect(stripped).toContain(
        "REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) FROM PUBLIC, anon, authenticated;",
      );
      expect(stripped).toContain(
        "GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) TO service_role;",
      );

      // No inner SET LOCAL inside function body
      const fnStart = stripped.indexOf("AS $$");
      const fnEnd = stripped.indexOf("$$;", fnStart);
      const fnBody = stripped.slice(fnStart, fnEnd);
      expect(fnBody).not.toMatch(/SET\s+LOCAL\s+(?:lock_timeout|statement_timeout)/i);

      // Preserved invariants: Rec #5, Rec #11, Rec #15, Rec #28, MAM #3, MAM #10, Step 3
      expect(fnBody).toContain("write_double_entry_ledger_pair");
      expect(fnBody).toContain("public.payments statement table is missing");
      expect(fnBody).toContain("v_attention_share := 0.492 + (v_bonus_seconds::NUMERIC / 20.0) * 0.328;");
      expect(fnBody).toContain("v_monetized_val <> 'no'");
      expect(fnBody).toContain("public.ad_cohort_counters");
      expect(fnBody).toContain("agent_commission_applied");
      expect(fnBody).toContain("credit_affiliate_platform_share_atomic");
      expect(fnBody).toContain("public.user_monetization_daily");
      expect(fnBody).toContain("p_skip_progress_counter");
    });

    it("gates completed_ads fallback strictly on v_skip_progress, 10m window, exact target, ad_impressions seen proof, no double-payout, and zero addsactive mutation", () => {
      expect(stripped).toContain("v_from_completed_ads BOOLEAN := FALSE;");
      expect(stripped).toContain("IF v_skip_progress AND to_regclass('public.completed_ads') IS NOT NULL THEN");
      expect(stripped).toContain("FROM public.completed_ads ca");
      expect(stripped).toContain("v_impressions_count = v_impressions_target");
      expect(stripped).toContain("v_ad_completed_at >= now() - INTERVAL '10 minutes'");
      expect(stripped).toContain("v_ad_completed_at <= now() + INTERVAL '1 minute'");
      expect(stripped).toContain("COALESCE((to_jsonb(ca)->>'is_paused')::boolean, FALSE)");
      expect(stripped).toContain("IF NOT v_from_completed_ads THEN");
      expect(stripped).toContain("'code', 'CAMPAIGN_NOT_FOUND'");

      // Seen proof & no double payout
      expect(stripped).toContain("IF v_from_completed_ads THEN");
      expect(stripped).toContain("NOT v_imp_found");
      expect(stripped).toContain("COALESCE(v_existing_views, 0) <= 0");
      expect(stripped).toContain("v_last_viewed_at < now() - INTERVAL '10 minutes'");
      expect(stripped).toContain("v_has_prior_earn AND COALESCE(v_existing_views, 0) <= v_effective_earned_count");

      // Never UPDATE addsactive when archived; handle mid-flight Phase 1->2 archive race (incl. moderation/admin/CPI checks)
      expect(stripped).toContain("IF NOT v_from_completed_ads AND NOT COALESCE(p_skip_ad_counter, FALSE) THEN");
      expect(stripped).toContain("IF NOT FOUND AND v_skip_progress AND to_regclass('public.completed_ads') IS NOT NULL THEN");
      expect(stripped).toContain("to_jsonb(ca)->>'admin_statement'");
      expect(stripped).toContain("'from_completed_ads', v_from_completed_ads");

      // impressionFlushWorker runs record_user_ad_impressions_batch BEFORE increment_ad_impressions_batch
      // so public.ad_impressions seen proof commits BEFORE archive_completed_ad removes addsactive rows
      const flushWorkerSrc = fs.readFileSync(
        path.join(process.cwd(), "lib/ads/impressionFlushWorker.ts"),
        "utf8",
      );
      const userImpBatchIdx = flushWorkerSrc.indexOf('"record_user_ad_impressions_batch"');
      const adImpBatchIdx = flushWorkerSrc.indexOf('"increment_ad_impressions_batch"');
      expect(userImpBatchIdx).toBeGreaterThan(0);
      expect(adImpBatchIdx).toBeGreaterThan(userImpBatchIdx);

      // claimProcessor handles CAMPAIGN_COMPLETED, CAMPAIGN_NOT_FOUND & is_exhausted cleanly
      const claimProcSrc = fs.readFileSync(
        path.join(process.cwd(), "lib/earn/claimProcessor.ts"),
        "utf8",
      );
      expect(claimProcSrc).toContain('"CAMPAIGN_COMPLETED"');
      expect(claimProcSrc).toContain('"CAMPAIGN_NOT_FOUND"');
      expect(claimProcSrc).toContain("atomicResult.is_exhausted || atomicResult.completed");
    });
  });
});
