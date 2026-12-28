import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function makeJsonReq(url: string, method = "POST", body?: Record<string, unknown>) {
  return new NextRequest(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe("MAM #9 (P1 #5): Monetization Hub correctness, GET hygiene, Edge parity, 49.2% share & affiliateEngine", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/referralEngine");
    vi.doUnmock("@/lib/affiliateEngine");
    vi.doUnmock("@/lib/security/walletPinHelper");
    vi.doUnmock("@/lib/notifications/milestoneNotifications");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("1. GET /api/referrals retries 23505 collision, returns exact counts > 100, and applies attention_worth_score to ATW tier", async () => {
    let updateAttempt = 0;
    const generatedCodes = ["PACOLLIDE1", "PAUNIQUE99"];
    let genIdx = 0;

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "agent@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/agent/agentCore", () => ({
      generateRandomReferralCode: vi.fn(() => generatedCodes[genIdx++] || "PAFALLBACK"),
    }));

    const rows100 = Array.from({ length: 100 }, (_, i) => ({
      id: `r-${i}`,
      status: i < 40 ? "qualified" : "pending",
      opt_out_status: "none",
      is_opted_out: false,
      interactions_count: 2,
      created_at: new Date(Date.now() - i * 1000).toISOString(),
      qualified_at: i < 40 ? new Date().toISOString() : null,
    }));

    const makeRefChain = () => {
      let headCountMode = false;
      let statusFilter: string | null = null;
      const chain: any = {
        select: vi.fn((_cols: string, opts?: { count?: string; head?: boolean }) => {
          if (opts?.head && opts?.count === "exact") {
            headCountMode = true;
          }
          return chain;
        }),
        eq: vi.fn((col: string, val: unknown) => {
          if (col === "status") statusFilter = String(val);
          return chain;
        }),
        neq: vi.fn(() => chain),
        or: vi.fn(() => chain),
        order: vi.fn(() => chain),
        limit: vi.fn(async () => ({ data: rows100, error: null })),
        then: (resolve: (v: any) => void, reject?: (e: any) => void) => {
          if (!headCountMode) {
            return Promise.resolve({ data: rows100, error: null }).then(resolve, reject);
          }
          const exactCount =
            statusFilter === "qualified" ? 185 : statusFilter === "pending" ? 65 : 250;
          return Promise.resolve({ count: exactCount, error: null }).then(resolve, reject);
        },
      };
      return chain;
    };

    const mockUsersUpdate = () => {
      const chain: any = {
        update: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        is: vi.fn(() => chain),
        select: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => {
          updateAttempt++;
          if (updateAttempt === 1) {
            return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
          }
          return { data: { referral_code: "PAUNIQUE99" }, error: null };
        }),
      };
      return chain;
    };

    const mockUsersRead = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({
        data: {
          referral_code: null,
          monetization_clicks: 500,
          atw_tier: "ATW1",
          attention_worth_score: 1.1, // +1.0 -> +500 bonus clicks -> 1000 effective -> ATW2 / ₦60,000
          is_affiliate: false,
          is_career: false,
        },
        error: null,
      })),
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn((t: string) => (t === "users" ? mockUsersUpdate() : makeRefChain())) },
      supabaseReadOnly: {
        from: vi.fn((t: string) => (t === "users" ? mockUsersRead : makeRefChain())),
      },
    }));

    const { GET } = await import("../../app/api/referrals/route");
    const res = await GET(new NextRequest("https://paayh.com/api/referrals"));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(updateAttempt).toBe(2);
    expect(json.referralCode).toBe("PAUNIQUE99");
    expect(json.referralLink).toBe("https://paayh.com/?ref=PAUNIQUE99");
    expect(json.referrals).toHaveLength(100);
    expect(json.totalInvites).toBe(250);
    expect(json.qualifiedCount).toBe(185);
    expect(json.pendingCount).toBe(65);
    expect(json.atwTier).toBe("ATW2");
    expect(json.atwLevel).toBe(2);
    expect(json.holdingLimit).toBe(60000);
    expect(json.effectiveClicks).toBe(1000);
    expect(json.ratingBonusClicks).toBe(500);

    // Also verify calculateAtwTier stays aligned when given attentionWorthScore
    const { calculateAtwTier } = await import("../referralEngine");
    const helperTier = calculateAtwTier(500, false, 1.1, "ATW1");
    expect(helperTier.tier).toBe("ATW2");
    expect(helperTier.level).toBe(2);
    expect(helperTier.holdingLimit).toBe(60000);
  });

  it("2. Web agentNetwork throttles flush_agent_commission_shards_atomic behind Redis cooldown on rapid GETs and skips non-agents", async () => {
    const redisStore = new Map<string, string>();
    const rpcSpy = vi.fn(async () => ({ data: { credited: 0 }, error: null }));
    let isAgentUser = true;

    const mockRedis = {
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      mget: vi.fn(async (...keys: Array<string | string[]>) =>
        keys.flat().map((k) => redisStore.get(k) ?? null)
      ),
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && redisStore.has(k)) return null;
        redisStore.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
    };

    const makeReadDb = () => ({
      from: vi.fn((table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          neq: vi.fn(() => chain),
          in: vi.fn(() => chain),
          or: vi.fn(() => chain),
          order: vi.fn(() => chain),
          limit: vi.fn(async () => ({ data: [], error: null })),
          maybeSingle: vi.fn(async () => {
            if (table === "users") {
              return {
                data: {
                  referral_code: "PAAGENT1",
                  is_agent: isAgentUser,
                  agent_registered_at: isAgentUser ? "2026-01-01T00:00:00Z" : null,
                  mutual_count: 0,
                  mutuals: [],
                  agent_invites_count: isAgentUser ? 3 : 0,
                  agent_total_earned: 100,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          }),
        };
        return chain;
      }),
    });

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { ...makeReadDb(), rpc: rpcSpy },
      supabaseReadOnly: makeReadDb(),
    }));

    const { getAgentNetworkData } = await import("../agent/agentNetwork");

    // First call acquires Redis cooldown and flushes once
    await getAgentNetworkData("agent1@paayh.com", { bypassCache: true });
    // Second rapid call sees active cooldown and MUST NOT call RPC again
    await getAgentNetworkData("agent1@paayh.com", { bypassCache: true });
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(redisStore.has("agent:shard_flush_cd:agent1@paayh.com")).toBe(true);

    // Non-agent skips shard flush RPC completely
    isAgentUser = false;
    await getAgentNetworkData("plainuser@paayh.com", { bypassCache: true });
    expect(rpcSpy).toHaveBeenCalledTimes(1);
  });

  it("3. Edge agentNetwork & monetization.ts implement Redis cooldown, status cache parity, and 500 on DB errors", () => {
    // Also assert Edge agentNetwork imports BOTH encrypt and decrypt helpers so active invites never throw ReferenceError
    const edgeAgentSrc = readRepoFile("supabase/functions/user-action/agentNetwork.ts");
    expect(edgeAgentSrc).toMatch(/import\s*\{[^}]*encryptSensitiveFieldEdge[^}]*\}\s*from\s*"\.\.\/_shared\/crypto\.ts"/);
    expect(edgeAgentSrc).toMatch(/import\s*\{[^}]*decryptSensitiveFieldEdge[^}]*\}\s*from\s*"\.\.\/_shared\/crypto\.ts"/);
    expect(edgeAgentSrc).toContain("agent:shard_flush_cd:");
    expect(edgeAgentSrc).toContain("acquireEdgeAgentShardFlushSlot");
    expect(edgeAgentSrc).toContain("upstashPipeline");
    expect(edgeAgentSrc).toContain("localShardFlushCooldown");

    const edgeMonSrc = readRepoFile("supabase/functions/user-action/monetization.ts");
    expect(edgeMonSrc).toContain("monetize:status:v2:");
    expect(edgeMonSrc).toContain("user:live_clicks:v2:");
    expect(edgeMonSrc).toContain("buffer:{user_click_progress}");
    expect(edgeMonSrc).toContain("buffer:{atw_score_deltas}");
    expect(edgeMonSrc).toContain("user:progress_epoch:");
    expect(edgeMonSrc).toContain("user:progress_reset_at:");
    expect(edgeMonSrc).toContain("if (updateErr)");
    expect(edgeMonSrc).toContain("Failed to cancel monetization. Please try again.");
    expect(edgeMonSrc).toContain("Failed to resume monetization. Please try again.");
    expect(edgeMonSrc).toContain("dbClicks");
  });

  it("4. Web POST /api/monetize/cancel and /resume hide raw DB errors, bump user:progress_epoch, and verify optional PIN", async () => {
    const redisStore = new Map<string, string>();
    const mockRedis = {
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
      hdel: vi.fn(async () => 1),
      incr: vi.fn(async (k: string) => {
        const next = (Number(redisStore.get(k)) || 0) + 1;
        redisStore.set(k, String(next));
        return next;
      }),
      expire: vi.fn(async () => 1),
    };

    let shouldFailUpdate = true;
    const verifyPinSpy = vi.fn(async ({ pin }: { pin?: string | null }) =>
      pin === "1234"
        ? { valid: true }
        : { valid: false, error: "Invalid Wallet PIN.", statusCode: 403, code: "INVALID_PIN" }
    );

    const makeDb = () => ({
      from: vi.fn(() => {
        const chain: any = {
          select: vi.fn(() => chain),
          update: vi.fn(() => chain),
          eq: vi.fn(() => {
            // Return both thenable (for update) and maybeSingle (for select)
            return Object.assign(
              Promise.resolve({
                error: shouldFailUpdate ? { message: "pg_internal_secret_constraint_xyz" } : null,
              }),
              {
                maybeSingle: vi.fn(async () => ({
                  data: { has_cancelled_monetization: true, wallet_pin_hash: "pin:v2:hash" },
                  error: null,
                })),
              }
            );
          }),
        };
        return chain;
      }),
    });

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      clearMonetizationUnlockDedup: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/walletPinHelper", () => ({
      resolveStoredWalletPinHash: vi.fn(() => "pin:v2:hash"),
      verifyTransactionPin: verifyPinSpy,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: makeDb() }));

    const { POST: cancelPost } = await import("../../app/api/monetize/cancel/route");
    const { POST: resumePost } = await import("../../app/api/monetize/resume/route");

    // DB failure must NOT leak internal pg message (now requires valid PIN unconditionally)
    const failCancelRes = await cancelPost(
      makeJsonReq("https://paayh.com/api/monetize/cancel", "POST", {
        confirmText: "DEACTIVATE",
        pin: "1234",
      })
    );
    const failCancelJson = await failCancelRes.json();
    expect(failCancelRes.status).toBe(500);
    expect(JSON.stringify(failCancelJson)).not.toContain("pg_internal_secret_constraint_xyz");

    // Missing PIN must be rejected unconditionally
    const missingPinCancelRes = await cancelPost(
      makeJsonReq("https://paayh.com/api/monetize/cancel", "POST", { confirmText: "DEACTIVATE" })
    );
    expect(missingPinCancelRes.status).toBe(403);

    const failResumeRes = await resumePost(
      makeJsonReq("https://paayh.com/api/monetize/resume", "POST", {})
    );
    const failResumeJson = await failResumeRes.json();
    expect(failResumeRes.status).toBe(500);
    expect(JSON.stringify(failResumeJson)).not.toContain("pg_internal_secret_constraint_xyz");

    // Optional PIN check rejects wrong PIN when provided
    shouldFailUpdate = false;
    const badPinRes = await cancelPost(
      makeJsonReq("https://paayh.com/api/monetize/cancel", "POST", {
        confirmText: "DEACTIVATE",
        pin: "9999",
      })
    );
    expect(badPinRes.status).toBe(403);
    expect(verifyPinSpy).toHaveBeenCalledTimes(3);

    // Success bumps user:progress_epoch twice (cancel + resume)
    const okCancelRes = await cancelPost(
      makeJsonReq("https://paayh.com/api/monetize/cancel", "POST", {
        confirmText: "DEACTIVATE",
        pin: "1234",
      })
    );
    expect(okCancelRes.status).toBe(200);
    expect(redisStore.get("user:progress_epoch:user@paayh.com")).toBe("1");
    expect(Number(redisStore.get("user:progress_reset_at:user@paayh.com"))).toBeGreaterThan(0);

    const okResumeRes = await resumePost(
      makeJsonReq("https://paayh.com/api/monetize/resume", "POST", {})
    );
    expect(okResumeRes.status).toBe(200);
    expect(redisStore.get("user:progress_epoch:user@paayh.com")).toBe("2");
    expect(Number(redisStore.get("user:progress_reset_at:user@paayh.com"))).toBeGreaterThan(0);
  });

  it("5. recordUserClickProgress refuses to resurrect user:live_clicks:v2 when user:progress_epoch changed mid-flight", async () => {
    const redisStore = new Map<string, string>([
      ["user:progress_epoch:race@paayh.com", "1"],
      ["user:live_clicks:v2:race@paayh.com", "0"],
    ]);

    const mockRedis = {
      status: "ready",
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
      eval: vi.fn(async () => 0),
      pipeline: vi.fn(() => {
        const pipe: Record<string, any> = {
          set: vi.fn((k: string, v: string) => {
            redisStore.set(k, v);
            return pipe;
          }),
          del: vi.fn((k: string) => {
            redisStore.delete(k);
            return pipe;
          }),
          exec: vi.fn(async () => []),
        };
        return pipe;
      }),
    };

    const rpcSpy = vi.fn(async () => {
      // Simulate user cancelling monetization while RPC is in flight
      redisStore.set("user:progress_epoch:race@paayh.com", "2");
      redisStore.set("user:live_clicks:v2:race@paayh.com", "0");
      return {
        data: {
          success: true,
          prev_clicks: 498,
          new_click_count: 499,
          prev_monetized: false,
          is_now_monetized: false,
          has_cancelled: false,
          is_exempt: false,
          prev_atw_tier: "ATW1",
          atw_tier: "ATW1",
          attention_worth_score: 0.1,
          was_reset: false,
        },
        error: null,
      };
    });

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcSpy, from: vi.fn() } }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({
        monetizationNotified: false,
        atwNotified: false,
      })),
    }));

    const { recordUserClickProgress } = await import("../monetization/recordUserClickProgress");
    await recordUserClickProgress({ email: "race@paayh.com", count: 1, mode: "immediate" });

    // Epoch changed (1 -> 2), so live_clicks MUST remain 0 (never resurrected to 499!)
    expect(redisStore.get("user:live_clicks:v2:race@paayh.com")).toBe("0");
  });

  it("6. GET /api/monetize guards inactivity RPC, affiliate flush, and DB sync behind Redis cooldowns and returns read-only 30d reset state", async () => {
    const redisStore = new Map<string, string>();
    const flushSpy = vi.fn(async () => {});
    const rpcSpy = vi.fn(async () => ({ error: null }));
    const updateSpy = vi.fn(async () => ({ error: null }));
    const oldActive = new Date(Date.now() - 40 * 86400_000).toISOString();

    const mockRedis = {
      mget: vi.fn(async (...keys: Array<string | string[]>) =>
        keys.flat().map((k) => redisStore.get(k) ?? null)
      ),
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && redisStore.has(k)) return null;
        redisStore.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
      hdel: vi.fn(async () => 1),
    };

    const dbRead = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({
          data: {
            id: "u-stale",
            balance: 250,
            monetized: "true",
            monetized_at: oldActive,
            monetization_clicks: 620,
            referral_code: "PASTALE1",
            atw_tier: "ATW2",
            attention_worth_score: 0.4,
            last_active_at: oldActive,
            is_affiliate: false,
            is_career: false,
            has_cancelled_monetization: false,
          },
          error: null,
        })),
      })),
    };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "stale@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/affiliateEngine", () => ({ flushPendingAffiliateYield: flushSpy }));
    vi.doMock("@/lib/atwBuffer", () => ({ getPendingAtwScoreDelta: vi.fn(async () => 0) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      clearMonetizationUnlockDedup: vi.fn(async () => {}),
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({})),
      parseNumericAtwLevel: () => 1,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn(() => ({ update: () => ({ eq: updateSpy }) })),
      },
      supabaseReadOnly: dbRead,
    }));

    const { GET } = await import("../../app/api/monetize/route");
    const res1 = await GET(new NextRequest("https://paayh.com/api/monetize"));
    const json1 = await res1.json();

    expect(res1.status).toBe(200);
    expect(json1.isMonetized).toBe(false);
    expect(json1.clicksCount).toBe(0);
    expect(json1.atwTier).toBe("ATW1");
    expect(json1.attentionWorthScore).toBe(0.1);

    // Flush microtasks for fire-and-forget cooldown tasks
    await new Promise((r) => setTimeout(r, 20));
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // Force a second cache miss; cooldown keys prevent slamming Postgres again!
    redisStore.delete("monetize:status:v2:stale@paayh.com");
    await GET(new NextRequest("https://paayh.com/api/monetize"));
    await new Promise((r) => setTimeout(r, 20));
    expect(rpcSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });

  it("7. aligns 49.2% baseline share across Web, Edge, and Mobile analytics copy & calculations", async () => {
    const webAnalyticsSrc = readRepoFile("lib/monetization/monetizationAnalytics.ts");
    const edgeAnalyticsSrc = readRepoFile("supabase/functions/user-action/monetizeAnalytics.ts");
    expect(webAnalyticsSrc).toContain("BASE_MONETIZED_SHARE = 0.492");
    expect(webAnalyticsSrc).toContain("basePayoutSharePct: 49.2");
    expect(edgeAnalyticsSrc).toContain("BASE_MONETIZED_SHARE = 0.492");
    expect(edgeAnalyticsSrc).toContain("basePayoutSharePct: 49.2");

    const { buildMonetizationAmountCopy } = await import("../monetization/monetizationAnalyticsDefs");
    const copy = buildMonetizationAmountCopy({
      isMonetized: false,
      hasCancelled: false,
      totalTimeSpentSeconds: 60,
      totalAmountNgn: 59.04,
      avgAmountPerMinNgn: 59.04,
      formattedTotal: "₦59.04",
      formattedPerMin: "₦59.04",
    });
    expect(copy.explanation).toContain("49.2% share");
    expect(copy.explanation).not.toContain("51% share");

    const mobileAnalyticsPath = path.join(
      "C:/Users/USER/Desktop/xea-mobile/lib/api/monetizationAnalyticsApi.ts"
    );
    if (fs.existsSync(mobileAnalyticsPath)) {
      const mobileAnalyticsSrc = fs.readFileSync(mobileAnalyticsPath, "utf8");
      expect(mobileAnalyticsSrc).toContain("49.2% share");
      expect(mobileAnalyticsSrc).not.toContain("51% share");
    }
  });

  it("8. affiliateEngine writes text 'true' for monetized and skips yield when rawCpi <= 0 or invalid", async () => {
    const rpcSpy = vi.fn(async () => ({ data: { success: true }, error: null }));
    const redisPipe = { hincrbyfloat: vi.fn(), exec: vi.fn(async () => []) };

    vi.doMock("@/lib/redis", () => ({
      default: { pipeline: vi.fn(() => redisPipe), set: vi.fn(async () => "OK") },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy, from: vi.fn() },
    }));

    const { creditAffiliatePlatformShare } = await import("../affiliateEngine");
    await creditAffiliatePlatformShare(0, "ad-zero", "earner@paayh.com");
    await creditAffiliatePlatformShare(-10, "ad-neg", "earner@paayh.com");
    await creditAffiliatePlatformShare(Number.NaN, "ad-nan", "earner@paayh.com");
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(redisPipe.hincrbyfloat).not.toHaveBeenCalled();

    const engineSrc = readRepoFile("lib/affiliateEngine.ts");
    expect(engineSrc).not.toMatch(/monetized:\s*true\b/);
    expect(engineSrc).toContain('monetized: "true"');
    expect(engineSrc).not.toContain(": 25.0;");
  });

  it("9. Edge agentNetwork runtime encrypts refereeKey (no ReferenceError) and throttles shard flush via Upstash cooldown", async () => {
    const upstashStore = new Map<string, string>();
    const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "token";
    vi.stubGlobal("Deno", { env: { get: (k: string) => process.env[k] } });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes("upstash.test/pipeline")) {
          const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
          const results = cmds.map((cmd) => {
            const op = String(cmd[0]).toUpperCase();
            if (op === "SET") {
              const key = String(cmd[1]);
              const val = String(cmd[2]);
              const hasNx = cmd.some((a) => String(a).toUpperCase() === "NX");
              if (hasNx && upstashStore.has(key)) return { result: null };
              upstashStore.set(key, val);
              return { result: "OK" };
            }
            return { result: null };
          });
          return new Response(JSON.stringify(results), { status: 200 });
        }
        return new Response("[]", { status: 200 });
      })
    );

    vi.doMock("../../supabase/functions/_shared/crypto.ts", () => ({
      decryptSensitiveFieldEdge: vi.fn(async (v: string) => v),
      encryptSensitiveFieldEdge: vi.fn(async (v: string) => `enc:${v}`),
      hasMasterSecretConfiguredEdge: vi.fn(() => true),
      emitWalletPinDiagnosticEdge: vi.fn(async () => {}),
      hashWalletPinEdge: vi.fn(async () => "pin:v2:upgraded"),
      isLegacyPinHashV1DisabledEdge: vi.fn(() => false),
      verifyWalletPinDetailedEdge: vi.fn(async (pin: string) => ({
        valid: pin === "4829",
        needsUpgrade: false,
        matchedPrimarySecret: true,
        matchedKid: true,
      })),
    }));

    const rpcSpy = vi.fn(async () => ({ data: { credited: 0 }, error: null }));
    const mockSupabase = {
      rpc: rpcSpy,
      from: vi.fn((table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          neq: vi.fn(() => chain),
          in: vi.fn(() => chain),
          or: vi.fn(() => chain),
          order: vi.fn(() => chain),
          maybeSingle: vi.fn(async () =>
            table === "users"
              ? {
                  data: {
                    email: "edgeagent@paayh.com",
                    username: "edgeagent",
                    is_agent: true,
                    agent_registered_at: "2026-01-01T00:00:00Z",
                    referral_code: "PAEDGE1",
                    mutuals: [],
                    mutual_count: 0,
                    agent_total_earned: 50,
                    agent_invites_count: 1,
                  },
                  error: null,
                }
              : { data: null, error: null }
          ),
          limit: vi.fn(async () => {
            if (table === "referrals") {
              return {
                data: [
                  {
                    id: 1,
                    referrer_email: "edgeagent@paayh.com",
                    referee_email: "invitee@paayh.com",
                    status: "active",
                    opt_out_status: "none",
                    is_opted_out: false,
                    commission_rate: 0.01,
                    total_commission_earned: 20,
                    created_at: "2026-01-02T00:00:00Z",
                  },
                ],
                error: null,
              };
            }
            return { data: [], error: null };
          }),
          then: (resolve: (v: any) => void) => {
            if (table === "users") {
              return Promise.resolve({
                data: [
                  {
                    email: "invitee@paayh.com",
                    username: "invitee",
                    firstName: "Inv",
                    lastName: "One",
                    is_agent: false,
                    monetized: "false",
                    monetization_clicks: 10,
                  },
                ],
                error: null,
              }).then(resolve);
            }
            return Promise.resolve({ data: [], error: null }).then(resolve);
          },
        };
        return chain;
      }),
    };

    try {
      const importEdgeModule = (subPath: string): Promise<any> =>
        import(/* @vite-ignore */ `../../supabase/functions/${subPath}`);
      const { buildAgentNetworkResponse } = await importEdgeModule("user-action/agentNetwork.ts");
      const out1: any = await buildAgentNetworkResponse(mockSupabase, "edgeagent@paayh.com");
      const out2: any = await buildAgentNetworkResponse(mockSupabase, "edgeagent@paayh.com");

      expect(out1.invites).toHaveLength(1);
      expect(out1.invites[0].refereeKey).toBe("enc:invitee@paayh.com");
      expect(out2.invites[0].refereeKey).toBe("enc:invitee@paayh.com");
      expect(rpcSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
    }
  });

  it("10. Edge monetization.ts runtime prevents cache regression, handles Web payloads, and returns 500 on cancel/resume DB errors", async () => {
    const upstashStore = new Map<string, string>();
    const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "token";
    vi.stubGlobal("Deno", { env: { get: (k: string) => process.env[k] } });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes("upstash.test/pipeline")) {
          const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
          const results = cmds.map((cmd) => {
            const op = String(cmd[0]).toUpperCase();
            const key = String(cmd[1] || "");
            if (op === "GET") return { result: upstashStore.get(key) ?? null };
            if (op === "HGET") return { result: upstashStore.get(`${key}::${cmd[2]}`) ?? null };
            if (op === "SET") {
              upstashStore.set(key, String(cmd[2]));
              return { result: "OK" };
            }
            if (op === "INCR") {
              const next = (Number(upstashStore.get(key)) || 0) + 1;
              upstashStore.set(key, String(next));
              return { result: next };
            }
            if (op === "DEL") {
              return { result: upstashStore.delete(key) ? 1 : 0 };
            }
            if (op === "HDEL") {
              return { result: upstashStore.delete(`${key}::${cmd[2]}`) ? 1 : 0 };
            }
            return { result: 1 };
          });
          return new Response(JSON.stringify(results), { status: 200 });
        }
        return new Response("[]", { status: 200 });
      })
    );

    let dbUpdateError: { message: string } | null = { message: "secret_edge_pg_err" };
    const { hashWalletPinAsync: hashPinMam9 } = await import("../security/piiCrypto");
    const prevMaster = process.env.PII_ENCRYPTION_KEY;
    process.env.PII_ENCRYPTION_KEY = "mam9-test-master-secret-key-0123456789abcd";
    const mam9PinHash = await hashPinMam9("4829", "err@paayh.com");
    const mam9OkPinHash = await hashPinMam9("4829", "ok@paayh.com");
    const mockSupabase = {
      rpc: vi.fn(async () => ({
        data: { is_locked: false, failed_attempts: 0, remaining_seconds: 0 },
        error: null,
      })),
      from: vi.fn((table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          update: vi.fn(() => chain),
          eq: vi.fn((col: string, val: unknown) =>
            Object.assign(Promise.resolve({ error: dbUpdateError }), {
              maybeSingle: vi.fn(async () => {
                if (table === "deactivated_users") return { data: null, error: null };
                const hash =
                  col === "email" && val === "ok@paayh.com" ? mam9OkPinHash : mam9PinHash;
                return {
                  data: {
                    has_cancelled_monetization: true,
                    wallet_pin_hash: hash,
                    wallet_pin_failed_attempts: 0,
                    wallet_pin_locked_until: null,
                  },
                  error: null,
                };
              }),
            })
          ),
        };
        return chain;
      }),
    };

    try {
      const importEdgeModule = (subPath: string): Promise<any> =>
        import(/* @vite-ignore */ `../../supabase/functions/${subPath}`);
      const {
        fetchMonetizationData,
        handleCancelMonetization,
        handleResumeMonetization,
      } = await importEdgeModule("user-action/monetization.ts");

      // Edge-written cache entry with dbClicks=100, clicksCount=105, live_clicks absent, pending=0
      // MUST NOT regress from 105 down to 100!
      upstashStore.set(
        "monetize:status:v2:noregress@paayh.com",
        JSON.stringify({
          isMonetized: false,
          hasCancelled: false,
          dbClicks: 100,
          clicksCount: 105,
          clicks: 105,
          atwTier: "ATW1",
          attentionWorthScore: 0.1,
          daysInactive: 0,
        })
      );
      const hitEdge = await fetchMonetizationData(mockSupabase, "noregress@paayh.com");
      expect(hitEdge.ok).toBe(true);
      if (hitEdge.ok) {
        expect(hitEdge.data.clicksCount).toBe(105);
        expect("dbClicks" in hitEdge.data).toBe(false);
      }

      // Web-written cache entry lacking dbClicks MUST NOT double-count pendingProgressClicks
      upstashStore.set(
        "monetize:status:v2:webcache@paayh.com",
        JSON.stringify({
          isMonetized: false,
          hasCancelled: false,
          clicksCount: 120,
          clicks: 120,
          atwTier: "ATW1",
          attentionWorthScore: 0.1,
          daysInactive: 0,
        })
      );
      upstashStore.set("buffer:{user_click_progress}::webcache@paayh.com", "15");
      const hitWeb = await fetchMonetizationData(mockSupabase, "webcache@paayh.com");
      expect(hitWeb.ok).toBe(true);
      if (hitWeb.ok) {
        expect(hitWeb.data.clicksCount).toBe(120);
      }

      // DB error on cancel/resume MUST return 500 and NOT leak raw DB error text
      const cancelFail = await handleCancelMonetization(mockSupabase, "err@paayh.com", {
        confirmText: "DEACTIVATE",
        pin: "4829",
      });
      expect(cancelFail.status).toBe(500);
      expect(await cancelFail.text()).not.toContain("secret_edge_pg_err");

      const resumeFail = await handleResumeMonetization(mockSupabase, "err@paayh.com");
      expect(resumeFail.status).toBe(500);
      expect(await resumeFail.text()).not.toContain("secret_edge_pg_err");

      // Success bumps epoch AND sets progress_reset_at
      dbUpdateError = null;
      const cancelOk = await handleCancelMonetization(mockSupabase, "ok@paayh.com", {
        confirmText: "DEACTIVATE",
        pin: "4829",
      });
      expect(cancelOk.status).toBe(200);
      expect(upstashStore.get("user:progress_epoch:ok@paayh.com")).toBe("1");
      expect(Number(upstashStore.get("user:progress_reset_at:ok@paayh.com"))).toBeGreaterThan(0);
    } finally {
      if (prevMaster === undefined) delete process.env.PII_ENCRYPTION_KEY;
      else process.env.PII_ENCRYPTION_KEY = prevMaster;
      if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
    }
  });

  it("11. impressionFlushWorker drops pre-cancel users when epoch bumps mid-flush OR reset_at >= batchRenameTs", async () => {
    const progressHash = new Map<string, string>([
      ["epochbump@paayh.com", "3"],
      ["racereset@paayh.com", "4"],
      ["normal@paayh.com", "2"],
    ]);
    const hdelSpy = vi.fn(async (_key: string, ...fields: string[]) => fields.length);
    const rpcSpy = vi.fn(async () => ({ data: { results: [] }, error: null }));

    let mgetCalls = 0;
    const nowPlus = Date.now() + 60_000;
    const mockRedis = {
      status: "ready",
      eval: vi.fn(async (_script: string, _numKeys: number, key: string) => {
        if (key === "buffer:{user_click_progress}") {
          const out: string[] = [];
          for (const [k, v] of progressHash.entries()) out.push(k, v);
          progressHash.clear();
          return out;
        }
        return [];
      }),
      mget: vi.fn(async (keys: string[]) => {
        mgetCalls++;
        return keys.map((k) => {
          if (k === "user:progress_epoch:epochbump@paayh.com") {
            return mgetCalls === 1 ? "1" : "2";
          }
          if (k === "user:progress_reset_at:racereset@paayh.com") {
            // Simulate cancel between LUA_RENAME_TO_PROCESSING (T0) and initialFences (T1)
            return String(nowPlus);
          }
          if (k.startsWith("user:progress_epoch:")) return "1";
          return null;
        });
      }),
      hdel: hdelSpy,
      del: vi.fn(async () => 1),
      srem: vi.fn(async () => 1),
      sscan: vi.fn(async () => ["0", []]),
      smembers: vi.fn(async () => []),
      exists: vi.fn(async () => 0),
    };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcSpy, from: vi.fn() },
    }));

    const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
    const res = await runTwoPhaseImpressionAndClickFlush({
      drainL1: async () => {},
      redisKeyImpressions: "buffer:{impressions}",
      clickBufferRedisKeys: {},
      redisKeyUserClickProgress: "buffer:{user_click_progress}",
    });

    const progressCall = rpcSpy.mock.calls.find(
      (c: any[]) => c[0] === "increment_user_click_progress_batch"
    ) as any[] | undefined;
    expect(progressCall).toBeDefined();
    expect(progressCall![1]).toEqual({
      p_emails: ["normal@paayh.com"],
      p_deltas: [2],
    });
    expect(res.flushedUserClickProgress).toBe(2);
    expect(hdelSpy).toHaveBeenCalled();
  });

  it("12. GET /api/monetize keeps clicksCount=0 for cancelled users even if stale live_clicks exists", async () => {
    const redisStore = new Map<string, string>([
      ["user:live_clicks:v2:cancelled@paayh.com", "250"],
      [
        "monetize:status:v2:cancelled@paayh.com",
        JSON.stringify({
          success: true,
          isMonetized: false,
          hasCancelled: true,
          clicksCount: 0,
          clicks: 0,
          atwTier: "ATW1",
          attentionWorthScore: 0.1,
          daysInactive: 0,
        }),
      ],
    ]);

    const mockRedis = {
      mget: vi.fn(async (...keys: Array<string | string[]>) =>
        keys.flat().map((k) => redisStore.get(k) ?? null)
      ),
      get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
    };

    const dbRead = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({
          data: {
            id: "u-cancel",
            balance: 100,
            monetized: "false",
            monetization_clicks: 0,
            atw_tier: "ATW1",
            attention_worth_score: 0.1,
            has_cancelled_monetization: true,
            is_affiliate: false,
            is_career: false,
          },
          error: null,
        })),
      })),
    };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "cancelled@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ getPendingAtwScoreDelta: vi.fn(async () => 0) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(), from: vi.fn() },
      supabaseReadOnly: dbRead,
    }));

    const { GET } = await import("../../app/api/monetize/route");

    // Cache HIT must ignore stale live_clicks AND must NOT query Postgres
    const hitRes = await GET(new NextRequest("https://paayh.com/api/monetize"));
    const hitJson = await hitRes.json();
    expect(hitJson.isMonetized).toBe(false);
    expect(hitJson.clicksCount).toBe(0);
    expect(dbRead.from).not.toHaveBeenCalled();

    // Cache MISS must also ignore stale live_clicks
    redisStore.delete("monetize:status:v2:cancelled@paayh.com");
    const missRes = await GET(new NextRequest("https://paayh.com/api/monetize"));
    const missJson = await missRes.json();
    expect(missJson.isMonetized).toBe(false);
    expect(missJson.clicksCount).toBe(0);
    expect(dbRead.from).toHaveBeenCalledTimes(1);
  });
});
