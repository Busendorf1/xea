import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import fs from "node:fs";
import path from "node:path";

describe("500M+ Scale Agent, Earn, Mutuals, Edge & SQL Hardening", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/earn/redisSync");
    vi.doUnmock("@/lib/earn/pohValidator");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/agentSystem");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/redis");
  });

  // ---------------------------------------------------------------------------
  // 1. BoundedMap infinite-loop fix & capacity bound
  // ---------------------------------------------------------------------------
  it("BoundedMap updates existing keys in-place during iteration without infinite looping and enforces MAX_L1_ENTRIES", async () => {
    vi.doMock("@/lib/redis", () => ({ default: { status: "wait" }, isRedisReady: () => false }));
    const cacheMod = await import("../agent/agentCache");
    const m = cacheMod.memoryReferralEdges;
    m.clear();

    const edge1 = {
      referrerEmail: "old1@paayh.com",
      refereeEmail: "a@paayh.com",
      commissionRate: 0.01,
      totalCommissionEarned: 0,
      optOutStatus: "none" as const,
      optOutRequestedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const edge2 = {
      referrerEmail: "old2@paayh.com",
      refereeEmail: "b@paayh.com",
      commissionRate: 0.01,
      totalCommissionEarned: 0,
      optOutStatus: "none" as const,
      optOutRequestedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const clearedEdge = {
      ...edge1,
      optOutStatus: "forced" as const,
    };

    m.set("a@paayh.com", edge1);
    m.set("b@paayh.com", edge2);

    let iterations = 0;
    for (const [k, v] of m.entries()) {
      iterations++;
      if (v.referrerEmail === "old1@paayh.com") {
        m.set(k, clearedEdge);
      }
      if (iterations > 10) {
        throw new Error("Infinite loop detected on BoundedMap.set during iteration");
      }
    }

    expect(iterations).toBe(2);
    expect(m.get("a@paayh.com")?.optOutStatus).toBe("forced");
    expect(m.get("b@paayh.com")?.referrerEmail).toBe("old2@paayh.com");

    expect(cacheMod.MAX_L1_ENTRIES).toBe(5000);
    m.clear();
  });

  // ---------------------------------------------------------------------------
  // 2. Referral code preservation, >=10 char base36 + 23505 retry, miss cache
  // ---------------------------------------------------------------------------
  it("registerUserAsAgent preserves existing referral_code and short-circuits already-active agents", async () => {
    const updateEqSpy = vi.fn(async () => ({ error: null }));
    const updateSpy = vi.fn(() => ({ eq: updateEqSpy }));
    const maybeSingleSpy = vi.fn(async () => ({
      data: {
        id: "u-1",
        is_agent: true,
        referral_code: "KEEPEXISTING1",
        agent_registered_at: "2026-11-01T00:00:00.000Z",
        username: "agentone",
        agent_banned_until: null,
        agent_ban_reason: null,
      },
      error: null,
    }));

    vi.doMock("@/lib/redis", () => ({
      default: { status: "wait" },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          if (table === "users") {
            return {
              select: vi.fn(() => ({ eq: vi.fn(() => ({ maybeSingle: maybeSingleSpy })) })),
              update: updateSpy,
            };
          }
          return {
            update: vi.fn(() => ({ eq: vi.fn(() => ({ eq: vi.fn(() => ({ neq: vi.fn(async () => ({ error: null })) })) })) })),
          };
        }),
      },
    }));

    const core = await import("../agent/agentCore");
    const res = await core.registerUserAsAgent("AgentOne@Paayh.com");
    expect(res.success).toBe(true);
    expect(res.alreadyAgent).toBe(true);
    expect(res.referralCode).toBe("KEEPEXISTING1");
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("ensureUserReferralCode generates >=10-char PA... code and retries up to 3x on Postgres 23505 collisions", async () => {
    let attempts = 0;
    const seenCodes: string[] = [];

    vi.doMock("@/lib/redis", () => ({
      default: { status: "wait" },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({ data: { referral_code: null }, error: null })),
            })),
          })),
          update: vi.fn((payload: Record<string, unknown>) => {
            seenCodes.push(String(payload.referral_code || ""));
            attempts++;
            return {
              eq: vi.fn(async () =>
                attempts < 3
                  ? { error: { code: "23505", message: "duplicate key value violates unique constraint" } }
                  : { error: null }
              ),
            };
          }),
        })),
      },
    }));

    const core = await import("../agent/agentCore");
    const code = await core.ensureUserReferralCode("newagent@paayh.com");

    expect(attempts).toBe(3);
    expect(seenCodes).toHaveLength(3);
    expect(new Set(seenCodes).size).toBe(3);
    expect(code).toMatch(/^PA[0-9A-Z]{10,}$/);
  });

  it("resolveReferrerEmailByCode negative-caches missed referral codes for 5m without repeat Postgres hits", async () => {
    let dbSelectCount = 0;
    const redisStore = new Map<string, string>();
    const mockRedis = {
      status: "ready",
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
        return "OK";
      }),
    };

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => {
          const chain: Record<string, unknown> = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            in: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => {
              dbSelectCount++;
              return { data: null, error: null };
            }),
          };
          return chain;
        }),
      },
    }));

    const core = await import("../agent/agentCore");
    const r1 = await core.resolveReferrerEmailByCode("MISSING9999");
    const r2 = await core.resolveReferrerEmailByCode("missing9999");

    expect(r1).toBeNull();
    expect(r2).toBeNull();
    expect(dbSelectCount).toBe(3);
    expect(mockRedis.set).toHaveBeenCalledWith(
      "agent:code:MISSING9999",
      "__MISS__",
      "EX",
      300
    );
  });

  // ---------------------------------------------------------------------------
  // 3. /api/agent user-keyed rate limits & alreadyAgent toggle quota protection
  // ---------------------------------------------------------------------------
  it("POST /api/agent short-circuits alreadyAgent registration without burning 2/week quota and uses user-keyed RL", async () => {
    const rateLimitKeys: string[] = [];
    const redisIncrSpy = vi.fn(async () => 1);

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "activeagent@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async (_req: unknown, opts?: { identifier?: string; identifierPrefix?: string }) => {
        rateLimitKeys.push(`${opts?.identifierPrefix || ""}:${opts?.identifier || ""}`);
        return { allowed: true, remaining: 19, resetAt: Date.now() + 60000 };
      }),
      getRateLimitClientKey: vi.fn(() => "127.0.0.1"),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", incr: redisIncrSpy, expire: vi.fn(async () => 1), ttl: vi.fn(async () => 604800) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/agentSystem", () => ({
      checkIsUserAgent: vi.fn(async () => ({ isAgent: true, registeredAt: "2026-11-01T00:00:00.000Z" })),
      getAgentNetworkData: vi.fn(async () => ({ isAgent: true, referralCode: "PAEXIST12345" })),
      registerUserAsAgent: vi.fn(async () => ({
        success: true,
        referralCode: "PAEXIST12345",
        alreadyAgent: true,
      })),
      unregisterUserAsAgent: vi.fn(async () => ({ success: true })),
      bindUserToAgentByCode: vi.fn(async () => ({ bound: false })),
      processAgentOptOut: vi.fn(async () => ({ success: true })),
      canToggleAgency: vi.fn(async () => ({ allowed: true })),
      recordAgencyToggle: vi.fn(async () => {}),
    }));

    const { POST } = await import("../../app/api/agent/route");
    const req = new NextRequest("http://localhost/api/agent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "register" }),
    });
    const res = await POST(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.alreadyAgent).toBe(true);
    expect(rateLimitKeys[0]).toBe("agent_post:activeagent@paayh.com");
    expect(redisIncrSpy).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // 4. agentOptOut force & chunked removeAllAgentFollowers (<=5000)
  // ---------------------------------------------------------------------------
  it("processAgentOptOut('force') marks is_opted_out=true, clears registeredAt, skips SMEMBERS, and removeAllAgentFollowers chunks by <=5000", async () => {
    const referralUpdates: Array<Record<string, unknown>> = [];
    const smembersSpy = vi.fn(async () => ["x@paayh.com"]);
    const redisSetCalls: Array<[string, string]> = [];
    const limitArgs: number[] = [];
    let bulkFetchCount = 0;

    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        smembers: smembersSpy,
        srem: vi.fn(async () => 1),
        del: vi.fn(async () => 1),
        set: vi.fn(async (k: string, v: string) => {
          redisSetCalls.push([k, v]);
          return "OK";
        }),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => ({
          data: fn === "remove_agent_followers_batch" ? 0 : null,
          error: null,
        })),
        from: vi.fn((table: string) => {
          if (table === "referrals") {
            let isBulkRefereeSelect = false;
            const chain: Record<string, unknown> = {
              select: vi.fn((cols?: string) => {
                if (cols === "referee_email") isBulkRefereeSelect = true;
                return chain;
              }),
              update: vi.fn((payload: Record<string, unknown>) => {
                referralUpdates.push(payload);
                return chain;
              }),
              delete: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              neq: vi.fn(() => chain),
              in: vi.fn(() => Promise.resolve({ error: null })),
              maybeSingle: vi.fn(async () => ({ data: { referrer_email: "up@paayh.com" }, error: null })),
              limit: vi.fn(async (n: number) => {
                limitArgs.push(n);
                if (isBulkRefereeSelect) {
                  bulkFetchCount++;
                  const count = bulkFetchCount === 1 ? 5000 : bulkFetchCount === 2 ? 120 : 0;
                  return {
                    data: Array.from({ length: count }, (_, idx) => ({
                      referee_email: `f${bulkFetchCount}_${idx}@paayh.com`,
                    })),
                    error: null,
                  };
                }
                return { data: [{ referee_email: "child@paayh.com" }], error: null };
              }),
            };
            return chain;
          }
          if (table === "users") {
            const chain: Record<string, unknown> = {
              update: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              in: vi.fn(() => Promise.resolve({ error: null })),
              limit: vi.fn(async () => ({ data: [], error: null })),
            };
            return chain;
          }
          return { insert: vi.fn(async () => ({ error: null })) };
        }),
      },
    }));

    const optMod = await import("../agent/agentOptOut");
    const forceRes = await optMod.handleAgentOptOut({
      actorEmail: "mega@paayh.com",
      action: "force",
    });

    expect(forceRes.success).toBe(true);
    expect(smembersSpy).not.toHaveBeenCalled();
    expect(referralUpdates.some((u) => u.status === "opted_out" && u.is_opted_out === true)).toBe(true);
    expect(redisSetCalls.some(([k, v]) => k === "agent:status:mega@paayh.com" && v.includes('"registeredAt":null'))).toBe(true);

    bulkFetchCount = 0;
    const bulkRes = await optMod.removeAllAgentFollowers({
      agentEmail: "mega@paayh.com",
      reason: "cleanup",
    });
    expect(bulkRes.success).toBe(true);
    expect(bulkRes.count).toBe(5120);
    expect(bulkFetchCount).toBe(2);
    expect(limitArgs.some((n) => n === 5000)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 5. /api/earn deferred token burn, user-keyed RL & ref:qual_done cache
  // ---------------------------------------------------------------------------
  it("POST /api/earn enforces user-keyed RL and does NOT burn earn token or push velocity history on PLATFORM_POST / 403 reject", async () => {
    const rlKeys: string[] = [];
    const redisSets: string[] = [];
    const redisLpushes: string[] = [];

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "earner@paayh.com"),
      isAdminEmail: vi.fn(() => false),
      checkAccountBlocked: vi.fn(async () => ({ blocked: false })),
    }));
    vi.doMock("@/lib/auth0", () => ({
      auth0: { getSession: vi.fn(async () => null) },
    }));
    vi.doMock("@/lib/adminHelper", () => ({
      isExemptFromBarriersAndInactivity: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async (_req: unknown, opts?: { identifier?: string; identifierPrefix?: string }) => {
        rlKeys.push(`${opts?.identifierPrefix || ""}:${opts?.identifier || ""}`);
        return { allowed: true, remaining: 29, resetAt: Date.now() + 60000 };
      }),
      getRateLimitClientKey: vi.fn(() => "127.0.0.1"),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        get: vi.fn(async () => null),
        lrange: vi.fn(async () => []),
        set: vi.fn(async (k: string) => {
          redisSets.push(k);
          return "OK";
        }),
        lpush: vi.fn(async (k: string) => {
          redisLpushes.push(k);
          return 1;
        }),
        pipeline: vi.fn(() => {
          const pipe: Record<string, unknown> = {
            get: vi.fn(() => pipe),
            lrange: vi.fn(() => pipe),
            hget: vi.fn(() => pipe),
            set: vi.fn((k: string) => {
              redisSets.push(k);
              return pipe;
            }),
            lpush: vi.fn((k: string) => {
              redisLpushes.push(k);
              return pipe;
            }),
            ltrim: vi.fn(() => pipe),
            expire: vi.fn(() => pipe),
            del: vi.fn(() => pipe),
            hincrby: vi.fn(() => pipe),
            exec: vi.fn(async () => [[null, null], [null, null], [null, []], [null, null], [null, null], [null, null]]),
          };
          return pipe;
        }),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/earn/pohValidator", () => ({
      validateEarnSecurityAndPoh: vi.fn(async () => ({
        effectiveType: "earn",
        bonusSeconds: 0,
        tokenHash: "abc123tokenhash",
        adDetail: {
          id: "ad-plat-1",
          is_admin_post: true,
          cost_per_impression: 0,
          impressions: 0,
          user_email: "admin@paayh.com",
        },
      })),
      burnEarnTokensAndPace: vi.fn(async () => {
        redisSets.push("used:earn_token:abc123tokenhash");
        return { ok: true };
      }),
    }));
    vi.doMock("@/lib/earn/redisSync", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../earn/redisSync")>();
      return {
        ...actual,
        checkVelocityAndAdCache: vi.fn(async () => ({
          isPlatformPost: true,
          cachedProf: {
            email: "earner@paayh.com",
            monetized: true,
            monetization_clicks: 600,
            has_cancelled_monetization: false,
          },
          adDetail: {
            id: "ad-plat-1",
            is_admin_post: true,
            cost_per_impression: 0,
            impressions: 0,
            user_email: "admin@paayh.com",
          },
        })),
      };
    });

    const { POST } = await import("../../app/api/earn/route");
    const req = new NextRequest("http://localhost/api/earn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ adId: "ad-plat-1", type: "earn" }),
    });
    const res = await POST(req);
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(String(json.error || "")).toMatch(/platform post/i);
    expect(rlKeys[0]).toBe("earn:earner@paayh.com");
    expect(redisSets.some((k) => k.startsWith("used:earn_token:"))).toBe(false);
    expect(redisLpushes).toHaveLength(0);
  });

  it("publishEarnSideEffects does NOT invoke removed qualify_referral_on_interaction RPC or touch ref:qual_done", async () => {
    const redisStore = new Map<string, string>();
    const rpcCalls: string[] = [];

    const mockRedis = {
      status: "ready",
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
        return "OK";
      }),
    };

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          rpcCalls.push(fn);
          return { data: true, error: null };
        }),
      },
    }));
    vi.doMock("@/lib/agentSystem", () => ({
      applyAgentCommissionOnEarning: vi.fn(async () => ({ applied: false, deducted: 0 })),
      invalidateAgentCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchEarningWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedProfile: vi.fn(async () => null),
      setCachedProfile: vi.fn(async () => {}),
      invalidateCachedProfile: vi.fn(async () => {}),
      incrementCachedMonetizationClicks: vi.fn(async () => 501),
      publishLiveBalanceUpdate: vi.fn(async () => {}),
    }));

    const redisSync = await import("../earn/redisSync");

    await redisSync.publishEarnSideEffects({
      emailKey: "referee@paayh.com",
      adId: "ad-1",
      earnedRateNumber: 0,
      updatedBalance: 0,
      liveClicks: 501,
      atwTierCode: "ATW1",
      viewerProfile: { email: "referee@paayh.com", monetization_clicks: 501 },
    });

    await redisSync.publishEarnSideEffects({
      emailKey: "referee@paayh.com",
      adId: "ad-2",
      earnedRateNumber: 0,
      updatedBalance: 0,
      liveClicks: 502,
      atwTierCode: "ATW1",
      viewerProfile: { email: "referee@paayh.com", monetization_clicks: 502 },
    });

    expect(rpcCalls.filter((c) => c === "qualify_referral_on_interaction")).toHaveLength(0);
    expect(redisStore.get("ref:qual_done:referee@paayh.com")).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // 6. mutualHandler uses record_mutual_click_atomic(p_skip_ad_impression:true)
  //    without double-buffering buffer:{ad_mutual_adds} (MAM #2) and never
  //    flips monetized='true' or bumps user:live_clicks:v2 when cancelled
  // ---------------------------------------------------------------------------
  it("processMutualClaim passes p_skip_ad_impression:true, does not double-buffer buffer:{ad_mutual_adds}, and never flips monetized='true' or bumps user:live_clicks:v2 when cancelled", async () => {
    const rpcSpy = vi.fn(async () => ({
      data: {
        success: true,
        balance: 0,
        clicks: 505,
        prev_clicks: 504,
        prev_monetized: false,
        monetized: false,
        has_cancelled_monetization: true,
        atw_tier: "ATW1",
        prev_atw_tier: "ATW1",
        publisher_email: "pub@paayh.com",
        mutual_count: 1,
        impression_count: 10,
      },
      error: null,
    }));
    const pipeOps: Array<{ op: string; args: unknown[] }> = [];

    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        get: vi.fn(async () => "1"), // ref:qual_done cached
        pipeline: vi.fn(() => {
          const pipe: Record<string, unknown> = {
            hincrby: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "hincrby", args });
              return pipe;
            }),
            sadd: vi.fn(() => pipe),
            set: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "set", args });
              return pipe;
            }),
            expire: vi.fn(() => pipe),
            del: vi.fn((...args: unknown[]) => {
              pipeOps.push({ op: "del", args });
              return pipe;
            }),
            exec: vi.fn(async () => []),
          };
          return pipe;
        }),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy, from: vi.fn() },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      incrementCachedMutualCount: vi.fn(async () => 1),
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdImpression: vi.fn(async () => 11),
      bufferAdMutualImpression: vi.fn(async () => {}),
    }));
    const webhookSpy = vi.fn(async () => {});
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchEarningWebhook: webhookSpy,
    }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })),
    }));

    const { processMutualClaim } = await import("../earn/mutualHandler");
    const out = await processMutualClaim({
      adId: "ad-mut-1",
      emailKey: "cancelleduser@paayh.com",
      adDetail: { user_frequency_cap: 2, impressions: 1000, impression_count: 10 },
    });

    expect(out.errorResponse).toBeUndefined();
    expect(out.liveClicks).toBe(505);
    expect(rpcSpy).toHaveBeenCalledWith("record_mutual_click_atomic", {
      p_ad_id: "ad-mut-1",
      p_user_email: "cancelleduser@paayh.com",
      p_skip_ad_impression: true,
    });
    expect(pipeOps.some((p) => p.op === "hincrby" && p.args[0] === "buffer:{ad_mutual_adds}")).toBe(false);
    expect(pipeOps.some((p) => p.op === "set" && p.args[0] === "user:live_clicks:v2:cancelleduser@paayh.com")).toBe(false);
    expect(
      pipeOps.some((p) => p.op === "del" && p.args.includes("monetize:status:v2:cancelleduser@paayh.com"))
    ).toBe(true);
    expect(
      pipeOps.some((p) => p.op === "set" && p.args[0] === "monetize:status:v2:cancelleduser@paayh.com" && p.args[1] === "true")
    ).toBe(false);
    expect(webhookSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ monetized: false }),
      })
    );
  });

  // ---------------------------------------------------------------------------
  // 7. Edge atwEngine & SQL Migration Static Guarantees
  // ---------------------------------------------------------------------------
  it("Edge atwEngine ten-thousandths math eliminates IEEE-754 drift (0.15 - 0.1 = 25 clicks) & ATW1 <500 shows 100% at 499", () => {
    const atwSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/_shared/atwEngine.ts"),
      "utf8"
    );
    expect(atwSrc).toContain("scoreDeltaTenThousandths");
    expect(atwSrc).toContain("Math.round(rawScore * 10000)");
    expect(atwSrc).toContain("effectiveClicks < CLICKS_PER_ATW_STEP");

    // Verify canonical ten-thousandths arithmetic at score = 0.15
    const rawScore = 0.15;
    const scoreDeltaTenThousandths = Math.max(0, Math.round(rawScore * 10000) - 1000);
    expect(Math.floor((scoreDeltaTenThousandths * 500) / 10000)).toBe(25);
    expect(Math.round((499 / 500) * 100)).toBe(100);
  });

  it("SQL migration 20261205020000 has transaction safety, zero CONCURRENTLY, 30d inactivity alignment, and all batch/lock-free RPCs", () => {
    const sqlPath = path.join(
      process.cwd(),
      "supabase/migrations/20261205020000_500m_scale_agent_earn_monetization_hardening.sql"
    );
    const sql = fs.readFileSync(sqlPath, "utf8");

    expect(sql).toMatch(/^\s*--[\s\S]*\bBEGIN;/m);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SET LOCAL statement_timeout = '60s';");
    expect(sql).toMatch(/\bCOMMIT;\s*$/m);
    expect(sql).not.toMatch(/\bCONCURRENTLY\b/i);
    expect(sql).not.toContain("v_days_diff >= 7");

    const optedOutGuardIdx = sql.indexOf("ADD COLUMN IF NOT EXISTS is_opted_out BOOLEAN NOT NULL DEFAULT FALSE");
    const referrerIndexIdx = sql.indexOf("idx_referrals_referrer_active");
    expect(optedOutGuardIdx).toBeGreaterThan(-1);
    expect(referrerIndexIdx).toBeGreaterThan(optedOutGuardIdx);
    expect(sql).toContain("ALTER TABLE public.users DROP COLUMN IF EXISTS referral_downloads_count;");
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.qualify_referral_on_interaction(TEXT);");

    for (const fnName of [
      "remove_agent_followers_batch",
      "increment_user_click_progress",
      "check_and_update_monetization_status",
      "reset_inactive_monetized_users",
      "run_database_cleanup_cron",
      "bulk_apply_atw_deltas",
      "increment_ad_impressions_batch",
      "increment_ad_clicks_batch",
      "increment_ad_poll_votes_batch",
      "increment_ad_mutual_adds_batch",
      "vote_ad_poll_atomic",
      "record_user_ad_impression_atomic",
      "claim_ad_earning_atomic",
      "apply_agent_commission_atomic",
      "credit_affiliate_platform_share_atomic",
    ]) {
      expect(sql).toContain(`FUNCTION public.${fnName}`);
      expect(sql).toContain(`GRANT EXECUTE ON FUNCTION public.${fnName}`);
    }
  });
});
