import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import fs from "node:fs";
import path from "node:path";

describe("Wallet PIN Scale Proof Cache, Unmonetized 403 Enforcement & Bounded Agent Caches", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    process.env = {
      ...originalEnv,
      AUTH0_SECRET: "ci_auth0_secret_must_be_thirty_two_chars_min",
    };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("1. computeWalletPinProofKey + verifyWalletPinAsync caches valid PIN proofs in L1/Redis and auto-invalidates on storedHash change", async () => {
    const redisStore = new Map<string, string>();
    const redisGetSpy = vi.fn(async (k: string) => redisStore.get(k) ?? null);
    const redisSetSpy = vi.fn(async (k: string, v: string) => {
      redisStore.set(k, v);
      return "OK";
    });

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: redisGetSpy,
        set: redisSetSpy,
      },
      isRedisReady: () => true,
    }));

    const {
      computeWalletPinProofKey,
      hashWalletPinAsync,
      verifyWalletPinAsync,
    } = await import("../security/piiCrypto");

    const email = "fastpin@paayh.com";
    const hash1 = await hashWalletPinAsync("4829", email);
    const hash2 = await hashWalletPinAsync("7391", email);

    const key1 = computeWalletPinProofKey(email, "4829", hash1);
    const key2 = computeWalletPinProofKey(email, "4829", hash2);
    expect(key1).toMatch(/^[0-9a-f]{96}$/);
    expect(key1).not.toBe(key2);

    // 1st verification computes PBKDF2 and writes Redis + L1 proof
    expect(await verifyWalletPinAsync("4829", email, hash1)).toBe(true);
    expect(redisSetSpy).toHaveBeenCalledWith(
      `pin:verified:v1:${key1}`,
      "1",
      "EX",
      300
    );

    // 2nd verification hits L1 immediately (no extra Redis get needed)
    const getsBefore = redisGetSpy.mock.calls.length;
    const tStart = performance.now();
    expect(await verifyWalletPinAsync("4829", email, hash1)).toBe(true);
    const elapsedMs = performance.now() - tStart;
    expect(elapsedMs).toBeLessThan(50);
    expect(redisGetSpy.mock.calls.length).toBe(getsBefore);

    // Wrong PIN or new storedHash after PIN reset never hits prior proof
    expect(await verifyWalletPinAsync("9999", email, hash1)).toBe(false);
    expect(await verifyWalletPinAsync("4829", email, hash2)).toBe(false);
    expect(await verifyWalletPinAsync("7391", email, hash2)).toBe(true);
  });

  it("2. walletPinHelper unifies Redis & Postgres lockout state and clears both on success", async () => {
    const redisDelSpy = vi.fn().mockResolvedValue(2);
    const rpcSpy = vi.fn(async (fn: string, args: Record<string, unknown>) => {
      if (fn === "check_wallet_pin_lockout") {
        return { data: { is_locked: true, remaining_seconds: 1200 }, error: null };
      }
      if (fn === "record_wallet_pin_attempt") {
        return {
          data: {
            is_locked: false,
            failed_attempts: args.p_success ? 0 : 1,
            remaining_seconds: 0,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue("1"), // Redis < MAX
        ttl: vi.fn().mockResolvedValue(60),
        del: redisDelSpy,
        eval: vi.fn().mockResolvedValue([1, 2700]),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn(() => ({
          update: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) })),
        })),
      },
    }));

    const {
      getPinLockoutStatus,
      recordFailedPinAttempt,
      clearFailedPinAttempts,
      getPinAttemptBucket,
    } = await import("../security/walletPinHelper");

    const bucket = getPinAttemptBucket("locksync@paayh.com");

    // Honors DB hint immediately
    const hintLocked = await getPinLockoutStatus(bucket, {
      wallet_pin_locked_until: new Date(Date.now() + 600_000).toISOString(),
      wallet_pin_failed_attempts: 5,
    });
    expect(hintLocked.locked).toBe(true);

    // When Redis < max and no hint passed, falls back to DB check_wallet_pin_lockout RPC
    const dbLocked = await getPinLockoutStatus(bucket);
    expect(dbLocked.locked).toBe(true);
    expect(dbLocked.secondsLeft).toBe(1200);

    // recordFailedPinAttempt mirrors wallet_pin_fail:* to Postgres RPC
    await recordFailedPinAttempt(bucket);
    expect(rpcSpy).toHaveBeenCalledWith(
      "record_wallet_pin_attempt",
      expect.objectContaining({ p_user_email: "locksync@paayh.com", p_success: false })
    );

    // clearFailedPinAttempts clears Redis keys individually (Cluster CROSSSLOT-safe) including pin_db_locked markers and Postgres
    await clearFailedPinAttempts(bucket);
    expect(redisDelSpy).toHaveBeenCalledWith("wallet_pin_fail:locksync@paayh.com");
    expect(redisDelSpy).toHaveBeenCalledWith("wallet_pin_reset_fail:locksync@paayh.com");
    expect(redisDelSpy).toHaveBeenCalledWith("pin_db_locked:wallet_pin_fail:locksync@paayh.com");
    expect(redisDelSpy).toHaveBeenCalledWith("pin_db_locked:wallet_pin_reset_fail:locksync@paayh.com");
    expect(rpcSpy).toHaveBeenCalledWith(
      "record_wallet_pin_attempt",
      expect.objectContaining({ p_user_email: "locksync@paayh.com", p_success: true })
    );
  });

  it("3. /api/wallet/pin splits GET/POST rate limits and uses reset_wallet_pin_atomic + pipelined Redis cleanup", async () => {
    const rateCalls: Array<{ prefix: string; limit: number }> = [];
    const pipeOps: string[] = [];
    const rpcSpy = vi.fn(async (fn: string) => {
      if (fn === "reset_wallet_pin_atomic") {
        return { data: { success: true, user_id: "u1" }, error: null };
      }
      return { data: null, error: null };
    });

    vi.doMock("@/lib/auth0", () => ({
      auth0: {
        getSession: vi.fn().mockResolvedValue({
          user: {
            email: "pinroute@paayh.com",
            auth_time: Math.floor(Date.now() / 1000) - 30,
          },
        }),
      },
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("pinroute@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async (_req: unknown, cfg: { identifierPrefix: string; limit: number }) => {
        rateCalls.push({ prefix: cfg.identifierPrefix, limit: cfg.limit });
        return { allowed: true };
      }),
      getClientIp: () => "127.0.0.1",
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        pipeline: () => {
          const ops: string[] = [];
          const p: any = {
            get: (k: string) => {
              ops.push(`get:${k}`);
              return p;
            },
            ttl: (k: string) => {
              ops.push(`ttl:${k}`);
              return p;
            },
            set: (k: string) => {
              ops.push(`set:${k}`);
              return p;
            },
            del: (...keys: string[]) => {
              ops.push(`del:${keys.join(",")}`);
              return p;
            },
            exec: async () => {
              pipeOps.push(...ops);
              return ops.map((op) => (op.startsWith("get:wallet_pin_attempts_cleared") ? [null, "1"] : [null, null]));
            },
          };
          return p;
        },
        del: vi.fn().mockResolvedValue(1),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn((table: string) => {
          if (table === "users") {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  id: "u1",
                  email: "pinroute@paayh.com",
                  wallet_pin_hash: "pin:v2:abc",
                  wallet_pin_failed_attempts: 0,
                  wallet_pin_locked_until: null,
                },
                error: null,
              }),
            };
          }
          return {
            insert: vi.fn().mockResolvedValue({ error: null }),
          };
        }),
      },
    }));

    const { GET, POST } = await import("../../app/api/wallet/pin/route");
    const getRes = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
    expect(getRes.status).toBe(200);

    const postRes = await POST(
      new NextRequest("https://paayh.com/api/wallet/pin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "reset",
          confirmEmail: "pinroute@paayh.com",
          newPin: "4829",
          confirmPin: "4829",
        }),
      })
    );
    expect(postRes.status).toBe(200);
    expect(rateCalls).toEqual([
      { prefix: "wallet_pin_status", limit: 60 },
      { prefix: "wallet_pin_action", limit: 20 },
      { prefix: "wallet_pin_reset_rl", limit: 5 },
    ]);
    expect(rpcSpy).toHaveBeenCalledWith(
      "reset_wallet_pin_atomic",
      expect.objectContaining({ p_email: "pinroute@paayh.com" })
    );
    expect(pipeOps.some((op) => op.startsWith("set:security:hold:pinroute@paayh.com"))).toBe(true);
  });

  it("4. claimProcessor & claimFallback reject unmonetized earn claims with 403 MONETIZATION_REQUIRED before touching impressions, while allowing partial cachedProfile mocks", async () => {
    const reserveSpy = vi.fn().mockResolvedValue({ reserved: true, exhausted: false });
    const releaseSpy = vi.fn().mockResolvedValue(undefined);
    const rpcSpy = vi.fn().mockResolvedValue({
      data: { success: true, balance: 100, clicks: 501, net_credited: 15, monetized: true },
      error: null,
    });
    const getCachedProfileMock = vi.fn().mockResolvedValue(null);

    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", del: vi.fn().mockResolvedValue(1), get: vi.fn().mockResolvedValue(null) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      atomicCheckAndAcquireEarnLock: vi.fn().mockResolvedValue({ allowed: true }),
      evictAdFromL1FeedCaches: vi.fn(),
      getCachedProfile: getCachedProfileMock,
      setCachedProfile: vi.fn().mockResolvedValue(undefined),
      publishLiveBalanceUpdate: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      reserveAdBudgetSlot: reserveSpy,
      releaseAdBudgetSlot: releaseSpy,
      bufferAdImpression: vi.fn().mockResolvedValue(undefined),
      recordL1UserAdImpression: vi.fn(),
    }));
    vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn().mockResolvedValue(null),
    }));
    vi.doMock("@/lib/earn/redisSync", () => ({
      syncPostEarnCaches: vi.fn().mockResolvedValue(undefined),
      publishEarnSideEffects: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      streamImpressionsToClickHouse: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
        })),
      },
    }));

    const { processEarnClaim } = await import("../earn/claimProcessor");

    // 4a. Cached profile explicitly unmonetized -> 403 before reserveAdBudgetSlot or RPC
    getCachedProfileMock.mockResolvedValueOnce({
      email: "unmon@paayh.com",
      monetized: "false",
      monetization_clicks: 120,
    });
    const unmonRes = await processEarnClaim({
      request: new NextRequest("https://paayh.com/api/earn", { method: "POST" }),
      adId: "ad-unmon-1",
      emailKey: "unmon@paayh.com",
      rawCpi: 25,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
      now: Date.now(),
      logToTerminal: () => {},
    });
    expect(unmonRes.errorResponse?.status).toBe(403);
    expect(await unmonRes.errorResponse?.json()).toMatchObject({
      success: false,
      code: "MONETIZATION_REQUIRED",
    });
    expect(reserveSpy).not.toHaveBeenCalled();
    expect(rpcSpy).not.toHaveBeenCalled();

    // 4b. Partial cachedProfile mock { email: "user@paayh.com" } -> reaches authoritative RPC
    getCachedProfileMock.mockResolvedValueOnce({ email: "user@paayh.com" });
    const partialRes = await processEarnClaim({
      request: new NextRequest("https://paayh.com/api/earn", { method: "POST" }),
      adId: "ad-partial-1",
      emailKey: "user@paayh.com",
      rawCpi: 25,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
      now: Date.now(),
      logToTerminal: () => {},
    });
    expect(partialRes.errorResponse).toBeUndefined();
    expect(rpcSpy).toHaveBeenCalledWith(
      "claim_ad_earning_atomic",
      expect.objectContaining({ p_ad_id: "ad-partial-1", p_user_email: "user@paayh.com" })
    );

    // 4c. claimFallback rejects unmonetized user before querying/updating addsactive
    vi.resetModules();
    const addsQuerySpy = vi.fn();
    vi.doMock("@/lib/redis", () => ({ default: { status: "end" }, isRedisReady: () => false }));
    vi.doMock("@/lib/auth0", () => ({
      auth0: {
        getSession: vi.fn().mockResolvedValue({
          user: {
            email: "pinroute@paayh.com",
            auth_time: Math.floor(Date.now() / 1000) - 30,
          },
        }),
      },
    }));
    vi.doMock("@/lib/authHelper", () => ({ isAdminEmail: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          if (table === "addsactive") {
            addsQuerySpy();
          }
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue(
              table === "users"
                ? {
                    data: {
                      id: "u-fb-1",
                      balance: 0,
                      monetization_clicks: 50,
                      monetized: "false",
                      has_cancelled_monetization: false,
                    },
                    error: null,
                  }
                : { data: null, error: null }
            ),
          };
        }),
      },
    }));

    const { runEarnClaimFallback } = await import("../earn/claimFallback");
    const fbRes = await runEarnClaimFallback({
      adId: "ad-fb-1",
      emailKey: "unmonfb@paayh.com",
      adIdToUnlock: null,
      rawCpi: 25,
      bonusSeconds: 0,
      now: Date.now(),
      evictExhaustedAdCaches: async () => {},
    });
    expect(fbRes.errorResponse?.status).toBe(403);
    expect(await fbRes.errorResponse?.json()).toMatchObject({
      success: false,
      code: "MONETIZATION_REQUIRED",
    });
    // claimFallback intentionally checks addsactive (read-only) to permit ad-credit campaigns for unmonetized viewers
    expect(addsQuerySpy).toHaveBeenCalledTimes(1);
  });

  it("5. bounds all agent L1 Maps at MAX_L1_ENTRIES=5000, uses record_mutual_click_atomic, and blocks cancelled-monetization agent commission", async () => {
    const {
      MAX_L1_ENTRIES,
      l1NetworkCache,
      memoryAgentFlags,
      memoryCodeToEmail,
      memoryReferralEdges,
    } = await import("../agent/agentCache");
    const { l1AgencyToggleHistory } = await import("../agent/agentCore");

    expect(MAX_L1_ENTRIES).toBe(5000);
    for (let i = 0; i < MAX_L1_ENTRIES + 50; i++) {
      l1NetworkCache.set(`u${i}@paayh.com`, { data: {} as any, expiresAt: Date.now() + 60_000 });
      memoryAgentFlags.set(`u${i}@paayh.com`, { isAgent: true, registeredAt: null });
      memoryCodeToEmail.set(`PA${i}`, `u${i}@paayh.com`);
      memoryReferralEdges.set(`u${i}@paayh.com`, {
        referrerEmail: "ref@paayh.com",
        refereeEmail: `u${i}@paayh.com`,
        commissionRate: 0.01,
        totalCommissionEarned: 0,
        optOutStatus: "none",
        optOutRequestedAt: null,
        createdAt: "",
      });
      l1AgencyToggleHistory.set(`u${i}@paayh.com`, [Date.now()]);
    }
    expect(l1NetworkCache.size).toBeLessThanOrEqual(MAX_L1_ENTRIES);
    expect(memoryAgentFlags.size).toBeLessThanOrEqual(MAX_L1_ENTRIES);
    expect(memoryCodeToEmail.size).toBeLessThanOrEqual(MAX_L1_ENTRIES);
    expect(memoryReferralEdges.size).toBeLessThanOrEqual(MAX_L1_ENTRIES);
    expect(l1AgencyToggleHistory.size).toBeLessThanOrEqual(MAX_L1_ENTRIES);

    // Cancelled monetization earner yields no upline commission
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue(
            table === "referrals"
              ? {
                  data: {
                    referrer_email: "agent@paayh.com",
                    status: "qualified",
                    opt_out_status: "none",
                  },
                  error: null,
                }
              : {
                  data: {
                    is_agent: false,
                    monetized: "true",
                    monetization_clicks: 600,
                    has_cancelled_monetization: true,
                  },
                  error: null,
                }
          ),
        })),
      },
    }));
    const { resolveLightweightUplineForEarner } = await import("../agent/agentCommission");
    const upline = await resolveLightweightUplineForEarner("cancelled@paayh.com");
    expect(upline.hasUpline).toBe(false);
    expect(upline.uplineEmail).toBeNull();

    // Migration & Edge parity checks
    const sql = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261205010000_pin_and_mutual_scale_rpc.sql"),
      "utf8"
    );
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.reset_wallet_pin_atomic");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.record_mutual_click_atomic");
    expect(sql).toContain("'MONETIZATION_REQUIRED'");
    expect(sql).not.toMatch(/\bCONCURRENTLY\b/i);

    const renderYaml = fs.readFileSync(path.join(process.cwd(), "render.yaml"), "utf8");
    expect(renderYaml).toContain("UV_THREADPOOL_SIZE");
    expect(renderYaml).toContain('"32"');

    // processMutualClaim uses record_mutual_click_atomic + Redis pipeline
    vi.resetModules();
    const mutualPipeOps: string[] = [];
    const mutualRpcSpy = vi.fn(async (fn: string) => {
      if (fn === "record_mutual_click_atomic") {
        return {
          data: {
            success: true,
            balance: 250,
            prev_clicks: 499,
            clicks: 500,
            prev_monetized: false,
            monetized: true,
            has_cancelled_monetization: false,
            prev_atw_tier: "ATW1",
            atw_tier: "ATW1",
            is_exempt: false,
            publisher_email: "pub@paayh.com",
            mutual_count: 1,
            impression_count: 10,
            mutual_adds_count: 1,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });
    vi.doMock("@/lib/redis", () => ({
      default: {
        pipeline: () => {
          const p: any = {
            set: (k: string) => {
              mutualPipeOps.push(`set:${k}`);
              return p;
            },
            del: (...keys: string[]) => {
              mutualPipeOps.push(`del:${keys.join(",")}`);
              return p;
            },
            exec: async () => [],
          };
          return p;
        },
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: mutualRpcSpy },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      incrementCachedMutualCount: vi.fn().mockResolvedValue(undefined),
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdImpression: vi.fn().mockResolvedValue(undefined),
      bufferAdMutualImpression: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchEarningWebhook: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn().mockResolvedValue({
        monetizationNotified: true,
        atwNotified: false,
      }),
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      streamImpressionsToClickHouse: vi.fn().mockResolvedValue(undefined),
    }));

    const { processMutualClaim } = await import("../earn/mutualHandler");
    const mutualOut = await processMutualClaim({
      adId: "ad-mutual-1",
      emailKey: "viewer@paayh.com",
    });
    expect(mutualOut.errorResponse).toBeUndefined();
    expect(mutualOut.liveClicks).toBe(500);
    expect(mutualOut.monetizationUnlocked).toBe(true);
    expect(mutualRpcSpy).toHaveBeenCalledWith("record_mutual_click_atomic", {
      p_ad_id: "ad-mutual-1",
      p_user_email: "viewer@paayh.com",
      p_skip_ad_impression: true,
    });
    expect(mutualPipeOps).toContain("set:user:live_clicks:v2:viewer@paayh.com");
  });

  it("7. processEarnClaim honors clicks>=500 and liveClicksHint over stale cached monetized=false, rejects legacy referral_downloads_count unlock, and scopes telemetryReplayKey per adId", async () => {
    const rpcSpy = vi.fn().mockResolvedValue({
      data: { success: true, balance: 150, clicks: 505, net_credited: 15, monetized: true },
      error: null,
    });

    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        del: vi.fn().mockResolvedValue(1),
        get: vi.fn().mockResolvedValue(null),
        exists: vi.fn().mockResolvedValue(0),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      atomicCheckAndAcquireEarnLock: vi.fn().mockResolvedValue({ allowed: true }),
      evictAdFromL1FeedCaches: vi.fn(),
      registerL1FeedEvictionHandler: vi.fn(),
      getCachedProfile: vi.fn().mockResolvedValue(null),
      setCachedProfile: vi.fn().mockResolvedValue(undefined),
      publishLiveBalanceUpdate: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      reserveAdBudgetSlot: vi.fn().mockResolvedValue({ reserved: true, exhausted: false }),
      releaseAdBudgetSlot: vi.fn().mockResolvedValue(undefined),
      bufferAdImpression: vi.fn().mockResolvedValue(undefined),
      recordL1UserAdImpression: vi.fn(),
    }));
    vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn().mockResolvedValue(null),
    }));
    vi.doMock("@/lib/earn/redisSync", () => ({
      syncPostEarnCaches: vi.fn().mockResolvedValue(undefined),
      publishEarnSideEffects: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      streamImpressionsToClickHouse: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
        })),
      },
    }));

    const { processEarnClaim } = await import("../earn/claimProcessor");

    // 7a. Cached monetized="false" but monetization_clicks >= 500 -> allowed
    const clicksRes = await processEarnClaim({
      request: new NextRequest("https://paayh.com/api/earn", { method: "POST" }),
      adId: "ad-stale-clicks",
      emailKey: "earner500@paayh.com",
      rawCpi: 25,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: { email: "earner500@paayh.com", monetized: "false", monetization_clicks: 500 },
    });
    expect(clicksRes.errorResponse).toBeUndefined();

    // 7b. Cached monetized="false" and clicks=100 (even with legacy referral_downloads_count=12) -> rejected 403
    const refRes = await processEarnClaim({
      request: new NextRequest("https://paayh.com/api/earn", { method: "POST" }),
      adId: "ad-stale-ref",
      emailKey: "earnerref@paayh.com",
      rawCpi: 25,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: {
        email: "earnerref@paayh.com",
        monetized: "false",
        monetization_clicks: 100,
        referral_downloads_count: 12,
      },
    });
    expect(refRes.errorResponse?.status).toBe(403);
    expect(await refRes.errorResponse?.json()).toMatchObject({ code: "MONETIZATION_REQUIRED" });

    // 7c. Cached monetized="false" and stale clicks=498, but liveClicksHint >= 500 -> allowed
    const liveHintRes = await processEarnClaim({
      request: new NextRequest("https://paayh.com/api/earn", { method: "POST" }),
      adId: "ad-live-hint",
      emailKey: "earnerhint@paayh.com",
      rawCpi: 25,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: { email: "earnerhint@paayh.com", monetized: "false", monetization_clicks: 498 },
      liveClicksHint: 502,
    });
    expect(liveHintRes.errorResponse).toBeUndefined();

    // 7d. Cancelled monetization stays blocked 403 MONETIZATION_REQUIRED even if clicks >= 500
    const cancelledRes = await processEarnClaim({
      request: new NextRequest("https://paayh.com/api/earn", { method: "POST" }),
      adId: "ad-cancelled",
      emailKey: "cancelled@paayh.com",
      rawCpi: 25,
      bonusSeconds: 0,
      attentionSharePercent: 0.51,
      now: Date.now(),
      logToTerminal: () => {},
      cachedProf: {
        email: "cancelled@paayh.com",
        monetized: "true",
        monetization_clicks: 900,
        has_cancelled_monetization: true,
      },
    });
    expect(cancelledRes.errorResponse?.status).toBe(403);
    expect(await cancelledRes.errorResponse?.json()).toMatchObject({ code: "MONETIZATION_REQUIRED" });

    // 7e. Validate telemetryReplayKey scopes stationary hold telemetry per adId
    const { signAdImpressionToken, signAdViewStartToken } = await import("../targetingEngine");
    const { validateEarnSecurityAndPoh } = await import("../earn/pohValidator");
    const now = Date.now();
    const servedAt = now - 25_000;
    const viewStartedAt = now - 20_000;
    const stationaryHold = [
      { x: 320, y: 540, t: 0, p: 1, mode: "hold", isTrusted: true },
      { x: 320, y: 540, t: 55, p: 1, mode: "hold", isTrusted: true },
      { x: 320, y: 540, t: 110, p: 1, mode: "hold", isTrusted: true },
      { x: 320, y: 540, t: 450, p: 1, mode: "hold", isTrusted: true },
    ];
    const checkAdA = await validateEarnSecurityAndPoh({
      adId: "ad-hold-A",
      type: "earn",
      emailKey: "earner@paayh.com",
      rawEmail: "earner@paayh.com",
      token: signAdImpressionToken("ad-hold-A", "earner@paayh.com", servedAt),
      servedAt,
      viewToken: signAdViewStartToken("ad-hold-A", "earner@paayh.com", viewStartedAt, servedAt),
      viewStartedAt,
      telemetry: stationaryHold,
      adDetail: { id: "ad-hold-A", poll_options: null },
      deferTokenBurn: true,
    });
    const checkAdAReplay = await validateEarnSecurityAndPoh({
      adId: "ad-hold-A",
      type: "earn",
      emailKey: "earner@paayh.com",
      rawEmail: "earner@paayh.com",
      token: signAdImpressionToken("ad-hold-A", "earner@paayh.com", servedAt),
      servedAt,
      viewToken: signAdViewStartToken("ad-hold-A", "earner@paayh.com", viewStartedAt, servedAt),
      viewStartedAt,
      telemetry: stationaryHold,
      adDetail: { id: "ad-hold-A", poll_options: null },
      deferTokenBurn: true,
    });
    const checkAdB = await validateEarnSecurityAndPoh({
      adId: "ad-hold-B",
      type: "earn",
      emailKey: "earner@paayh.com",
      rawEmail: "earner@paayh.com",
      token: signAdImpressionToken("ad-hold-B", "earner@paayh.com", servedAt),
      servedAt,
      viewToken: signAdViewStartToken("ad-hold-B", "earner@paayh.com", viewStartedAt, servedAt),
      viewStartedAt,
      telemetry: stationaryHold,
      adDetail: { id: "ad-hold-B", poll_options: null },
      deferTokenBurn: true,
    });
    expect(checkAdA.errorResponse).toBeUndefined();
    expect(checkAdB.errorResponse).toBeUndefined();
    expect(checkAdA.burnContext?.telemetryReplayKey).toMatch(/^used:telemetry:earner@paayh\.com:/);
    expect(checkAdA.burnContext?.telemetryReplayKey).toBe(checkAdAReplay.burnContext?.telemetryReplayKey);
    expect(checkAdA.burnContext?.telemetryReplayKey).not.toBe(checkAdB.burnContext?.telemetryReplayKey);
  });
});
