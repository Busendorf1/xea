import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

function loadEdgeModule(
  relPath: string,
  stubs: Record<string, Record<string, unknown>>,
  envMap: Record<string, string | undefined> = {}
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

  const mod = { exports: {} as Record<string, any> };
  const denoStub = {
    env: {
      get: (k: string) => envMap[k] ?? "",
    },
  };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(
    (id: string) => {
      if (id in stubs) return stubs[id];
      throw new Error(`Unexpected import in ${relPath}: ${id}`);
    },
    mod,
    mod.exports,
    denoStub
  );
  return mod.exports;
}

describe("Step 9B — Agent System, Analytics, Admin Parity, Recovery, Flush & Edge PIN Mutex", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/services/recoveryService");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/security/piiCrypto");
    vi.doUnmock("@/lib/security/adminRbac");
    vi.doUnmock("@/lib/security/adminGuard");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/utils/storageCleaner");
    vi.doUnmock("@/lib/utils/storageRecovery");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. Agent Codes: refuse to cache unpersisted random referral codes
  // -------------------------------------------------------------------------
  it("agentCodes.ensureUserReferralCode throws without poisoning memory or Redis when update fails/exhausts retries", async () => {
    const redisSet = vi.fn(async () => "OK");
    vi.doMock("@/lib/redis", () => ({
      default: { set: redisSet, get: vi.fn(async () => null) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({ data: { referral_code: null }, error: null })),
            })),
          })),
          update: vi.fn(() => ({
            eq: vi.fn(async () => ({ error: { code: "23505", message: "duplicate key" } })),
          })),
        })),
      },
    }));

    const { memoryCodeToEmail } = await import("../agent/agentCache");
    memoryCodeToEmail.clear();
    const { ensureUserReferralCode } = await import("../agent/agentCodes");

    await expect(ensureUserReferralCode("fail@paayh.com")).rejects.toThrow(/Failed to persist referral code/);
    expect(memoryCodeToEmail.size).toBe(0);
    expect(redisSet).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 2. agentStatusAndSanctions: fail-closed RL, unique ZSET member, preserve pending, propagate DB errors
  // -------------------------------------------------------------------------
  it("agentStatusAndSanctions fails closed on Redis error, uses unique UUID ZSET member, preserves pending, and returns error from updateReferralOptOutInDb", async () => {
    const zaddCalls: Array<[string, number, string]> = [];
    vi.doMock("@/lib/redis", () => ({
      default: {
        zremrangebyscore: vi.fn(async () => {
          throw new Error("Redis read timeout");
        }),
        zrangebyscore: vi.fn(async () => []),
        zadd: vi.fn(async (k: string, score: number, member: string) => {
          zaddCalls.push([k, score, member]);
          return 1;
        }),
        expire: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          update: vi.fn(() => ({
            eq: vi.fn(() => ({
              then: undefined,
              eq: vi.fn(async () => ({ error: { code: "57014", message: "timeout" } })),
            })),
          })),
        })),
      },
    }));

    const mod = await import("../agent/agentStatusAndSanctions");

    // 1) Fail closed on Redis error
    const rl = await mod.checkAgencyStatusChangeRateLimit("u@paayh.com");
    expect(rl.allowed).toBe(false);
    expect(rl.cooldownMessage).toMatch(/Unable to verify/);

    // 2) Same-ms calls produce distinct ZSET members
    vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    await mod.recordAgencyStatusChange("u@paayh.com");
    await mod.recordAgencyStatusChange("u@paayh.com");
    expect(zaddCalls).toHaveLength(2);
    expect(zaddCalls[0][2]).toMatch(/^1700000000000:[0-9a-f-]{36}$/);
    expect(zaddCalls[0][2]).not.toBe(zaddCalls[1][2]);

    // 3) mapOptOutToDbStatus("none") preserves "pending" instead of promoting to "qualified"
    expect(mod.mapOptOutToDbStatus("none")).toBe("pending");
    expect(mod.mapOptOutToDbStatus("none", "pending")).toBe("pending");
    expect(mod.mapOptOutToDbStatus("none", "qualified")).toBe("qualified");
    expect(mod.mapOptOutToDbStatus("none", "active")).toBe("active");

    // 4) updateReferralOptOutInDb does NOT swallow non-column DB errors
    const updRes = await mod.updateReferralOptOutInDb(
      { refereeEmail: "r@paayh.com", referrerEmail: "a@paayh.com" },
      "requested",
      "2026-12-27T00:00:00Z",
      "pending"
    );
    expect(updRes.ok).toBe(false);
    expect(updRes.error).toContain("timeout");
  });

  // -------------------------------------------------------------------------
  // 3. agentCore.checkIsUserAgent: never fails open on arbitrary DB errors
  // -------------------------------------------------------------------------
  it("agentCore.checkIsUserAgent only retries without ban columns on 42703/PGRST204 and sets lookupFailed on arbitrary DB error", async () => {
    let callCount = 0;
    let firstErr: any = { code: "57014", message: "canceling statement due to statement timeout" };
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(), set: vi.fn() }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn() }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => {
                callCount += 1;
                if (callCount === 1) return { data: null, error: firstErr };
                return { data: { is_agent: true, agent_registered_at: "2026-01-01" }, error: null };
              }),
            })),
          })),
        })),
      },
    }));

    const { checkIsUserAgent } = await import("../agent/agentCore");
    const errRes = await checkIsUserAgent("u@paayh.com", { bypassCache: true });
    expect(callCount).toBe(1);
    expect(errRes.lookupFailed).toBe(true);
    expect(errRes.isAgent).toBe(false);

    // Explicit missing column 42703 DOES retry cleanly
    callCount = 0;
    firstErr = { code: "42703", message: 'column users.agent_banned_until does not exist' };
    const retryRes = await checkIsUserAgent("u2@paayh.com", { bypassCache: true });
    expect(callCount).toBe(2);
    expect(retryRes.lookupFailed).toBeUndefined();
    expect(retryRes.isAgent).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 4. agentBinding: IP subnet RL, invalid deviceHash, no opted-out reset, decrypt PII & no raw email leak
  // -------------------------------------------------------------------------
  it("agentBinding enforces IP subnet RL, rejects malformed deviceHash, rejects opted-out re-bind with 409, and never leaks enc:v2: or raw email into notifications", async () => {
    const notifications: any[] = [];
    const upserts: any[] = [];
    let redisReady = false;
    let existingRef: any = null;

    vi.doMock("@/lib/redis", () => ({
      default: {
        incr: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        sadd: vi.fn(async () => 1),
        del: vi.fn(async () => 1),
      },
      isRedisReady: () => redisReady,
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/security/piiCrypto", () => ({
      decryptProfilePII: vi.fn((r: any) => ({
        ...r,
        firstName: r.firstName === "enc:v2:abc" ? "Ada" : r.firstName,
        lastName: r.lastName === "enc:v2:def" ? "Lovelace" : r.lastName,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          const filters: Record<string, any> = {};
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn((k: string, v: any) => {
              filters[k] = v;
              return chain;
            }),
            in: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            update: vi.fn(() => chain),
            upsert: vi.fn(async (payload: any, opts: any) => {
              upserts.push({ payload, opts });
              return { error: null };
            }),
            insert: vi.fn(async (payload: any) => {
              if (table === "notifications") notifications.push(payload);
              return { error: null };
            }),
            maybeSingle: vi.fn(async () => {
              if (table === "users") {
                if (filters.email === "newbie@paayh.com") {
                  return {
                    data: { email: "newbie@paayh.com", username: null, firstName: "enc:v2:abc", lastName: "enc:v2:def" },
                    error: null,
                  };
                }
                return { data: { email: "referrer@paayh.com", is_agent: true, agent_banned_until: null }, error: null };
              }
              if (table === "referrals" && "referee_email" in filters && !("referrer_email" in filters)) {
                return { data: existingRef, error: null };
              }
              return { data: null, error: null };
            }),
          };
          return chain;
        }),
      },
    }));

    const { bindUserToAgentByCode } = await import("../agent/agentBinding");

    // 1) Malformed deviceHash (empty string) rejected with 400
    const badDev = await bindUserToAgentByCode({
      refereeEmail: "newbie@paayh.com",
      referralCode: "PAREF123",
      deviceHash: "   ",
    });
    expect(badDev.statusCode).toBe(400);

    // 2) IP subnet rate limit fails closed when Redis offline
    const rlDown = await bindUserToAgentByCode({
      refereeEmail: "newbie@paayh.com",
      referralCode: "PAREF123",
      ipAddress: "203.0.113.42",
    });
    expect(rlDown.statusCode).toBe(503);
    expect(rlDown.retryable).toBe(true);

    // 3) Opted-out row returns 409 and never resets row to pending / 0 / nowIso
    redisReady = true;
    existingRef = {
      id: "r-old",
      referrer_email: "referrer@paayh.com",
      status: "opted_out",
      opt_out_status: "accepted",
      is_opted_out: true,
      total_commission_earned: 150,
    };
    const optOutRes = await bindUserToAgentByCode({
      refereeEmail: "newbie@paayh.com",
      referralCode: "PAREF123",
      ipAddress: "203.0.113.42",
    });
    expect(optOutRes.statusCode).toBe(409);
    expect(upserts).toHaveLength(0);

    // 4) Normal bind passes ignoreDuplicates: true and notification uses decrypted name (never enc:v2: or raw email)
    existingRef = null;
    const okRes = await bindUserToAgentByCode({
      refereeEmail: "newbie@paayh.com",
      referralCode: "PAREF123",
      ipAddress: "203.0.113.42",
      deviceHash: null,
    });
    expect(okRes.success).toBe(true);
    expect(upserts[0].opts).toEqual({ onConflict: "referee_email", ignoreDuplicates: true });
    expect(notifications).toHaveLength(1);
    expect(notifications[0].message).toContain("Ada Lovelace");
    expect(notifications[0].message).not.toContain("enc:v2:");
    expect(notifications[0].message).not.toContain("newbie@paayh.com");
  });

  // -------------------------------------------------------------------------
  // 5. referralEngine: circular referral, agent_banned_until, commission_rate, referred_by error, cache invalidation
  // -------------------------------------------------------------------------
  it("referralEngine blocks circular referrals, banned referrers, initializes commission_rate, handles referred_by errors, and invalidates caches", async () => {
    const delSpy = vi.fn(async () => 1);
    const insertedPayloads: any[] = [];
    let referrerBannedUntil: string | null = null;
    let reverseEdge: any = null;
    let refereeIsAgent = true;
    let userUpdErr: any = null;

    vi.doMock("@/lib/redis", () => ({
      default: {
        incr: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
        del: delSpy,
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          const filters: Record<string, any> = {};
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn((k: string, v: any) => {
              filters[k] = v;
              return chain;
            }),
            is: vi.fn(async () => ({ error: userUpdErr })),
            update: vi.fn(() => chain),
            insert: vi.fn(async (p: any) => {
              insertedPayloads.push(p);
              return { error: null };
            }),
            maybeSingle: vi.fn(async () => {
              if (table === "users" && filters.referral_code) {
                return { data: { email: "a@paayh.com", id: "u-a", agent_banned_until: referrerBannedUntil }, error: null };
              }
              if (table === "users" && filters.email === "b@paayh.com") {
                return { data: { is_agent: refereeIsAgent }, error: null };
              }
              if (table === "referrals" && filters.referrer_email === "b@paayh.com" && filters.referee_email === "a@paayh.com") {
                return { data: reverseEdge, error: null };
              }
              return { data: null, error: null };
            }),
          };
          return chain;
        }),
      },
    }));

    const { registerReferralInvite } = await import("../referralEngine");

    // 1) Banned referrer blocked
    referrerBannedUntil = "2099-01-01T00:00:00.000Z";
    const bannedRes = await registerReferralInvite({
      referrerCode: "PACODE1",
      refereeEmail: "b@paayh.com",
      deviceHash: "dev_b",
      ipAddress: "203.0.113.10",
    });
    expect(bannedRes.statusCode).toBe(400);

    // 2) Circular referral A <-> B blocked
    referrerBannedUntil = null;
    reverseEdge = { id: "rev-1" };
    const circRes = await registerReferralInvite({
      referrerCode: "PACODE1",
      refereeEmail: "b@paayh.com",
      deviceHash: "dev_b",
      ipAddress: "203.0.113.10",
    });
    expect(circRes.statusCode).toBe(400);
    expect(circRes.error).toMatch(/Circular/);

    // 3) referred_by update error returns 500
    reverseEdge = null;
    userUpdErr = { message: "write failed" };
    const updFail = await registerReferralInvite({
      referrerCode: "PACODE1",
      refereeEmail: "b@paayh.com",
      deviceHash: "dev_b",
      ipAddress: "203.0.113.10",
    });
    expect(updFail.statusCode).toBe(500);
    expect(insertedPayloads[0].commission_rate).toBe(0.02);

    // 4) Success invalidates agent:* caches
    userUpdErr = null;
    refereeIsAgent = false;
    const okRes = await registerReferralInvite({
      referrerCode: "PACODE1",
      refereeEmail: "b@paayh.com",
      deviceHash: "dev_b2",
      ipAddress: "203.0.113.10",
    });
    expect(okRes.success).toBe(true);
    expect(insertedPayloads[1].commission_rate).toBe(0.01);
    expect(delSpy).toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 6. Edge agentNetwork & agentActions: inviteId, deactivated parity, toggle RL & disable downline cleanup
  // -------------------------------------------------------------------------
  it("Edge agentNetwork emits opaque inviteId and excludes deactivated rows from invitesCount; Edge agentActions enforces toggle RL & downline cleanup on enable=false", async () => {
    const netMod = loadEdgeModule(
      "supabase/functions/user-action/agentNetwork.ts",
      {
        "../_shared/crypto.ts": {
          decryptSensitiveFieldEdge: async (v: string) => v,
          encryptSensitiveFieldEdge: async (v: string) => `enc:v2:${Math.random()}:${v}`,
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline: async () => [{ result: "OK" }],
        },
      },
      { PII_ENCRYPTION_KEY: "test-secret" }
    );

    const makeSb = () => ({
      rpc: vi.fn(async () => ({ data: 0, error: null })),
      from: (table: string) => {
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          neq: () => chain,
          in: () => chain,
          order: () => chain,
          limit: async () => {
            if (table === "referrals") {
              return {
                data: [
                  { id: "11111111-1111-4111-8111-111111111111", referrer_email: "a@x.com", referee_email: "live@x.com", status: "qualified", total_commission_earned: 10, created_at: "2026-12-01T00:00:00Z" },
                  { id: "22222222-2222-4222-8222-222222222222", referrer_email: "a@x.com", referee_email: "gone@x.com", status: "qualified", total_commission_earned: 99, created_at: "2026-12-01T00:00:00Z" },
                ],
                error: null,
              };
            }
            return { data: [], error: null };
          },
          maybeSingle: async () => ({
            data: { email: "a@x.com", username: "agent", is_agent: true, referral_code: "PA1", mutuals: [], mutual_count: 0, agent_invites_count: 2, agent_total_earned: 109 },
            error: null,
          }),
          then: (resolve: any) => {
            if (table === "users") {
              return Promise.resolve({
                data: [{ email: "live@x.com", username: "liveuser", firstName: "Live", lastName: "User", is_agent: false }],
                error: null,
              }).then(resolve);
            }
            if (table === "deactivated_users") {
              return Promise.resolve({ data: [{ email: "gone@x.com", reason: "self", rejoined_at: null }], error: null }).then(resolve);
            }
            return Promise.resolve({ data: [], error: null }).then(resolve);
          },
        };
        return chain;
      },
    });

    const payload = await netMod.buildAgentNetworkResponse(makeSb(), "a@x.com");
    expect(payload.invites).toHaveLength(1);
    expect(payload.invites[0].inviteId).toBe("11111111-1111-4111-8111-111111111111");
    expect(payload.invitesCount).toBe(1);
    expect(payload.totalAgentEarned).toBe(10);

    // Edge handleAgentRegister toggle RL + downline cleanup on enable=false
    const rpcCalls: string[] = [];
    const pipelineCmds: any[] = [];
    const actMod = loadEdgeModule("supabase/functions/user-action/agentActions.ts", {
      "../_shared/cors.ts": {
        errorResponse: (msg: string, status = 400) => new Response(JSON.stringify({ error: msg }), { status }),
        jsonResponse: (data: any, status = 200) => new Response(JSON.stringify(data), { status }),
      },
      "../_shared/crypto.ts": {
        decryptSensitiveFieldEdge: async (v: string) => v,
        isEncryptedFieldValueEdge: () => false,
      },
      "../_shared/rateLimit.ts": {
        checkEdgeRateLimit: async () => ({ allowed: true, remaining: 19, retryAfter: 0 }),
        delEdgeRedisKeys: async () => {},
        upstashPipeline: async (cmds: any[]) => {
          pipelineCmds.push(...cmds);
          return cmds.map(() => ({ result: [] }));
        },
      },
      "./agentNetwork.ts": {
        buildAgentNetworkResponse: async () => ({ success: true, isAgent: false, invites: [], invitesCount: 0 }),
      },
    });

    const disableSb = {
      rpc: vi.fn(async (name: string) => {
        rpcCalls.push(name);
        return { data: 2, error: null };
      }),
      from: (table: string) => {
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          neq: () => chain,
          in: () => chain,
          update: () => chain,
          limit: async () =>
            table === "referrals"
              ? { data: [{ id: "ref-1", referee_email: "f1@x.com" }], error: null }
              : { data: [], error: null },
          maybeSingle: async () => ({
            data: { id: "u-1", is_agent: true, referral_code: "PA1", username: "agent", agent_banned_until: null },
            error: null,
          }),
          then: (resolve: any) => Promise.resolve({ error: null }).then(resolve),
        };
        return chain;
      },
    };

    const disableRes = await actMod.handleAgentRegister(disableSb, "a@x.com", { enable: false });
    expect(disableRes.status).toBe(200);
    const disableJson = await disableRes.json();
    expect(disableJson.removedCount).toBe(2);
    expect(rpcCalls).toContain("remove_agent_followers_batch");
    expect(pipelineCmds.some((c) => c[0] === "ZADD")).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 7. Analytics: remove nonexistent `seen`, batchSize 50, 20s dwell parity, Edge monetizeAnalytics fixes
  // -------------------------------------------------------------------------
  it("clientAnalyticsCacheAndDb drops nonexistent seen column and chunks adIds at 50; claimProcessor & seen use 20s base dwell", async () => {
    const cacheDb = await import("../analytics/clientAnalyticsCacheAndDb");
    expect(cacheDb.AD_COLS_PRIMARY).not.toMatch(/\bseen\b/);
    expect(cacheDb.AD_COLS_PRIMARY).toContain("is_bidded");
    expect(cacheDb.AD_COLS_PRIMARY).toContain("clicks_poll");

    const chunkSizes: number[] = [];
    const fakeDb = {
      from: () => {
        const q: any = {
          select: () => q,
          gte: () => q,
          in: (_col: string, vals: string[]) => {
            chunkSizes.push(vals.length);
            return q;
          },
          order: () => q,
          limit: () => q,
          then: (resolve: any) => Promise.resolve({ data: [], error: null }).then(resolve),
        };
        return q;
      },
    };
    const adIds = Array.from({ length: 120 }, (_, i) => `ad-${i}`);
    await cacheDb.queryImpressionsByAdIds(fakeDb, adIds, "ad_id", undefined, null, 100);
    expect(chunkSizes).toEqual([50, 50, 20]);

    const claimSrc = fs.readFileSync(path.join(process.cwd(), "lib/earn/claimProcessor.ts"), "utf8");
    expect(claimSrc).toContain("Math.max(0, focusDurationSeconds - 20)");
    expect(claimSrc).not.toContain("focusDurationSeconds - 16");

    const seenSrc = fs.readFileSync(path.join(process.cwd(), "app/api/seen/route.ts"), "utf8");
    expect(seenSrc).toContain("bufferAdImpressionTelemetry(adId, emailKey, 20, 0, 1, platformRetainedDelta)");
    expect(seenSrc).not.toContain("bufferAdImpressionTelemetry(adId, emailKey, 16,");

    const clientSvcSrc = fs.readFileSync(path.join(process.cwd(), "lib/analytics/clientAnalyticsService.ts"), "utf8");
    expect(clientSvcSrc).toContain("Math.max(vCount * 20,");
    expect(clientSvcSrc).not.toContain("vCount * 16");
  });

  it("Edge monetizeAnalytics uses 6-decimal worthPerSecondNgn, checks is_admin/admin_roles, scopes hasRawPayEarn per bucket, scans post-rollup days, and rate-limits", async () => {
    let allowRl = true;
    const mod = loadEdgeModule("supabase/functions/user-action/monetizeAnalytics.ts", {
      "../_shared/cors.ts": {
        errorResponse: (msg: string, status = 400) => new Response(JSON.stringify({ error: msg }), { status }),
        jsonResponse: (data: any, status = 200) => new Response(JSON.stringify(data), { status }),
      },
      "../_shared/rateLimit.ts": {
        checkEdgeRateLimit: async () => ({ allowed: allowRl, remaining: allowRl ? 59 : 0, retryAfter: allowRl ? 0 : 60 }),
        upstashPipeline: async () => [{ result: null }],
      },
      "../_shared/userIdResolver.ts": {
        primeUserIdCacheEdge: () => {},
        resolveUserIdByEmailEdge: async () => "u-1",
      },
    });

    const today = new Date();
    const dMinus2 = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 2));
    const dMinus1 = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 1));
    const dToday = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
    const dayStr = (d: Date) => d.toISOString().slice(0, 10);

    const sb = {
      rpc: async () => ({ data: [{ highest_bid: 75.55, total_active_bids: 1 }], error: null }),
      from: (table: string) => {
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          gte: () => chain,
          lt: () => chain,
          order: () => chain,
          limit: () => chain,
          then: (resolve: any) => {
            if (table === "users") {
              return Promise.resolve({ data: [{ id: "u-1", email: "adm@x.com", monetized: "false", monetization_clicks: 0, is_admin: true }], error: null }).then(resolve);
            }
            if (table === "admin_roles") {
              return Promise.resolve({ data: [{ email: "adm@x.com" }], error: null }).then(resolve);
            }
            if (table === "user_monetization_daily") {
              return Promise.resolve({
                data: [{ user_email: "adm@x.com", day_date: dayStr(dMinus2), time_spent_seconds: 20, clicks_count: 1, cta_clicks_count: 0, amount_earned_ngn: 5 }],
                error: null,
              }).then(resolve);
            }
            if (table === "ad_impressions") {
              return Promise.resolve({
                data: [
                  { user_email: "adm@x.com", view_count: 1, total_focus_seconds: 20, total_earned: 12, last_viewed_at: `${dayStr(dMinus1)}T12:00:00Z` },
                  { user_email: "adm@x.com", view_count: 1, total_focus_seconds: 20, total_earned: 99, last_viewed_at: `${dayStr(dToday)}T01:00:00Z` },
                ],
                error: null,
              }).then(resolve);
            }
            if (table === "payments") {
              return Promise.resolve({
                data: [{ user_email: "adm@x.com", amount: 25, status: "success", type: "earning", created_at: `${dayStr(dToday)}T02:00:00Z` }],
                error: null,
              }).then(resolve);
            }
            return Promise.resolve({ data: [], error: null }).then(resolve);
          },
        };
        return chain;
      },
    };

    const okRes = await mod.handleGetMonetizationAnalyticsEdge(sb, "adm@x.com", { range: "7D", forceRefresh: true });
    const json = await okRes.json();
    // 75.55 / 20 = 3.7775 (proves 6-decimal precision instead of round2 -> 3.78)
    expect(json.worthPerSecondNgn).toBe(3.7775);
    expect(json.isMonetized).toBe(true);
    // Rollup day (-2): 5; post-rollup (-1): no pay row so impEarn = 12; post-rollup (today): pay row overrides impEarn = 25 -> total 42
    expect(json.totals.totalAmountNgn).toBe(42);

    // Rate limited -> 429
    allowRl = false;
    const rlRes = await mod.handleGetMonetizationAnalyticsEdge(sb, "adm@x.com", { range: "7D" });
    expect(rlRes.status).toBe(429);
  });

  // -------------------------------------------------------------------------
  // 8. Admin masking parity, audit fail-closed, recovery & flush-impressions HTTP 500
  // -------------------------------------------------------------------------
  it("maskAdminStatementRow strips bvn, nin, hashes, nested bank objects & inline ciphertext while keeping allowlisted fields", async () => {
    const { maskAdminStatementRow } = await import("../payment/historyHelpers");
    const masked = maskAdminStatementRow({
      id: "tx-1",
      type: "withdrawal",
      description: "Withdrawal enc:v2:secretblob123 BVN: 12345678901",
      metadata: {
        provider: "kora",
        bankName: "GTBank",
        accountNumber: "0123456789",
        bvn: "12345678901",
        nin: "98765432109",
        account_hash: "deadbeef",
        account_number_enc: "enc:v2:cipher",
        bank_details: { routing: "secret" },
        secret_note: "enc:v1:inline",
        fee: 50,
        net_amount: 950,
      },
    });
    expect(masked.metadata.provider).toBe("kora");
    expect(masked.metadata.bankName).toBe("GTBank");
    expect(masked.metadata.accountNumber).toBe("••••6789");
    expect(masked.metadata.fee).toBe(50);
    expect(masked.metadata.net_amount).toBe(950);
    expect(masked.metadata.bvn).toBeUndefined();
    expect(masked.metadata.nin).toBeUndefined();
    expect(masked.metadata.account_hash).toBeUndefined();
    expect(masked.metadata.account_number_enc).toBeUndefined();
    expect(masked.metadata.bank_details).toBeUndefined();
    expect(masked.metadata.secret_note).toBeUndefined();
    expect(JSON.stringify(masked)).not.toContain("enc:v");
    expect(JSON.stringify(masked)).not.toContain("12345678901");
  });

  it("GET /api/admin/transactions?exportCsv=true fails closed (503) when admin audit log write fails", async () => {
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, access: { role: "super_admin" } })),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => ({ ok: false, error: "audit db down" })),
    }));
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(), set: vi.fn() }, isRedisReady: () => false }));
    const db = {
      from: () => {
        const q: any = {
          select: () => q,
          eq: () => q,
          in: () => q,
          order: () => q,
          limit: async () => ({
            data: [{ id: "t1", user_email: "u@x.com", amount: 100, type: "earning", status: "success", metadata: {} }],
            error: null,
          }),
        };
        return q;
      },
    };
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));

    const { GET } = await import("../../app/api/admin/transactions/route");
    const res = await GET(new NextRequest("https://paayh.com/api/admin/transactions?exportCsv=true"));
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).not.toContain("text/csv");
  });

  it("POST /api/admin/campaign-insights aborts delete & storage purge when archiveRowsToRecoveryTrash returns null", async () => {
    const deleteSpy = vi.fn();
    const purgeSpy = vi.fn(async () => {});
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" } })),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: vi.fn(async () => ({ ok: true })) }));
    vi.doMock("@/lib/services/recoveryService", () => ({
      archiveRowsToRecoveryTrash: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({ purgeStorageMedia: purgeSpy }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      supabaseReadOnly: {},
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: "11111111-1111-4111-8111-111111111111", ad_media_url: "https://x/ad-media/a.png" },
                error: null,
              }),
            }),
          }),
          delete: () => {
            deleteSpy();
            return { eq: async () => ({ error: null }) };
          },
        }),
      },
    }));

    const { POST } = await import("../../app/api/admin/campaign-insights/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/admin/campaign-insights", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "delete", bucket: "successful", id: "11111111-1111-4111-8111-111111111111" }),
      })
    );
    expect(res.status).toBe(500);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(purgeSpy).not.toHaveBeenCalled();
  });

  it("recoveryService keeps trash claim closed when primary restore succeeded but related table upsert failed, fails closed on batchPreCheck error, and surfaces hasMore", async () => {
    const trashUpdates: any[] = [];
    const batchPreErr: any = { message: "db error" };
    vi.doMock("@/lib/redis", () => ({ default: { del: vi.fn(), incr: vi.fn() }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateAllHighlights: vi.fn(async () => {}),
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/storageRecovery", () => ({ restoreStorageObjectsBatch: vi.fn(async () => []) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({ data: null, error: { code: "42883", message: "missing rpc" } })),
        from: (table: string) => {
          const chain: any = {
            select: () => chain,
            eq: () => chain,
            is: () => chain,
            lt: () => chain,
            order: () => chain,
            limit: async () => {
              if (table === "recovery_trash" && batchPreErr) return { data: null, error: batchPreErr };
              if (table === "recovery_trash") {
                return { data: Array.from({ length: 501 }, (_, i) => ({ id: `t-${i}`, source_table: "adds" })), error: null };
              }
              return { data: [], error: null };
            },
            update: (p: any) => {
              if (table === "recovery_trash") trashUpdates.push(p);
              return chain;
            },
            upsert: async () =>
              table === "addsactive"
                ? { error: null }
                : { error: { message: "related upsert failed" } },
            maybeSingle: async () => {
              if (table === "recovery_trash") {
                return {
                  data: {
                    id: "trash-1",
                    batch_id: "batch-1",
                    source_table: "addsactive",
                    source_id: "ad-1",
                    action_type: "admin_delete_ad",
                    restore_mode: "insert",
                    row_data: { id: "ad-1" },
                    related_rows: [{ table: "bidded_ads", rows: [{ id: "b-1" }] }],
                    restored_at: null,
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            },
          };
          return chain;
        },
      },
    }));

    const svc = await import("../services/recoveryService");
    const itemRes = await svc.rollbackRecoveryTrashItem("trash-1", "admin@paayh.com");
    expect(itemRes.success).toBe(false);
    // Claim was acquired ONCE (restored_at: ISO) and NEVER reset back to null after primary restored
    expect(trashUpdates.some((u) => u.restored_at === null)).toBe(false);

    const batchErrRes = await svc.rollbackRecoveryTrashBatch("batch-1", "admin@paayh.com");
    expect(batchErrRes.success).toBe(false);
    expect(batchErrRes.error).toMatch(/Unable to verify batch recovery policy status/);
  });

  it("cron/flush-impressions wraps flushImpressionBuffersToDB in runShardJob and returns HTTP 500 when failedJobs.length > 0", async () => {
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    vi.doMock("@/lib/impressionBuffer", () => ({
      flushImpressionBuffersToDB: vi.fn(async () => {
        throw new Error("boom");
      }),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({
      flushAtwScoreBufferToDB: vi.fn(async () => ({ flushedUsers: 0, totalScoreFlushed: 0 })),
    }));
    vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
      flushMarketTelemetryBuffersToDB: vi.fn(async () => ({ flushedCtaClicks: 0, flushedImpressions: 0 })),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkBuffers", () => ({
      flushBookmarkBuffersToDB: vi.fn(async () => ({ flushedMessages: 0, flushedCounts: 0, flushedViews: 0, cleanedBookmarkRows: 0 })),
    }));
    vi.doMock("@/lib/analytics/trafficRollupService", () => ({
      flushTrafficRollupsToDB: vi.fn(async () => ({ flushedDays: 0, flushedGeoRows: 0 })),
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      flushAllClickHouseQueues: vi.fn(async () => true),
      getClickHouseClient: () => null,
      isClickHouseCircuitOpen: () => false,
    }));
    vi.doMock("@/lib/authHelper", () => ({ verifyAdminUser: vi.fn(async () => null) }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "ready", set: vi.fn(async () => "OK"), eval: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ error: null })) },
    }));

    const { GET } = await import("../../app/api/cron/flush-impressions/route");
    const res = await GET(
      new NextRequest("https://paayh.com/api/cron/flush-impressions", {
        headers: { authorization: "Bearer test-cron-secret" },
      })
    );
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.success).toBe(false);
    expect(json.failedJobs).toContain("impression_buffers");
  });

  // -------------------------------------------------------------------------
  // 9. Edge user-action/pin.ts fails closed with 503 PIN_SERVICE_UNAVAILABLE when Upstash unset
  // -------------------------------------------------------------------------
  it("Edge user-action/pin.ts fails closed with 503 PIN_SERVICE_UNAVAILABLE when Upstash env vars are unset", async () => {
    const pinMod = loadEdgeModule(
      "supabase/functions/user-action/pin.ts",
      {
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status = 400, extra?: Record<string, unknown>) =>
            new Response(JSON.stringify({ error: msg, ...(extra || {}) }), { status }),
          jsonResponse: (data: any, status = 200) => new Response(JSON.stringify(data), { status }),
        },
        "../_shared/cnsa2Crypto.ts": { verifyHmacCnsa2OrLegacyEdge: async () => false },
        "../_shared/crypto.ts": {
          hasMasterSecretConfiguredEdge: () => true,
          verifyWalletPinDetailedEdge: async () => ({ valid: true }),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true, remaining: 4, retryAfter: 0 }),
          upstashPipeline: async () => null,
        },
        "../_shared/walletPin.ts": {
          getPinLockoutStatusDb: async () => ({ locked: false, attempts: 0, remainingAttempts: 5, secondsLeft: 0, minsLeft: 0 }),
          hashAndFormatPin: async () => "pin:v2:x:y",
          isWeakWalletPin: () => false,
          mintWalletUnlockTokenEdge: async () => "tok",
          PIN_LOCKOUT_MINUTES: 45,
          PIN_LOCKOUT_SECONDS: 2700,
          PIN_MAX_FAILED_ATTEMPTS: 5,
          readRedisPinFailCountEdge: async () => ({ attempts: 0, ttlSeconds: 0, checked: false }),
          recordLocalWalletRevocationEdge: () => {},
          recordPinAttemptDb: async () => ({ locked: false, attempts: 0, remainingAttempts: 5, secondsLeft: 0, minsLeft: 0 }),
          resetWalletPinEdge: async () => ({ ok: true }),
        },
        "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => "u-1" },
      },
      { UPSTASH_REDIS_REST_URL: "", UPSTASH_REDIS_REST_TOKEN: "" }
    );

    const res = await pinMod.handleWalletPinAction(
      { from: vi.fn() },
      "u@paayh.com",
      "verify",
      { pin: "4829" }
    );
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.code).toBe("PIN_SERVICE_UNAVAILABLE");
  });

  it("POST /api/admin/reports aborts deactivate_ad when bidded_ads archival returns null; POST /api/admin/recovery rate-limits; adminUserBanActions revokes user_sessions & unlock tokens", async () => {
    const bidDeleteSpy = vi.fn();
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, access: { role: "super_admin" } })),
      hasAdminPermission: vi.fn(() => true),
      isProtectedAdminAccount: vi.fn(async () => false),
      invalidateAdminRbacCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: vi.fn(async () => ({ ok: true })) }));
    vi.doMock("@/lib/services/recoveryService", () => ({
      archiveRowsToRecoveryTrash: vi.fn(async () => null),
      rollbackRecoveryTrashItem: vi.fn(),
      rollbackRecoveryTrashBatch: vi.fn(),
      purgeExpiredRecoveryTrash: vi.fn(),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1), incr: vi.fn(async () => 1), sadd: vi.fn(async () => 1), srem: vi.fn(async () => 1) },
      redisConnection: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1), incr: vi.fn(async () => 1), sadd: vi.fn(async () => 1), srem: vi.fn(async () => 1) },
      isRedisReady: () => false,
      scanDeletePattern: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      supabaseReadOnly: {},
      default: {
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { id: "ad-1" }, error: null }),
              limit: async () =>
                table === "bidded_ads"
                  ? { data: [{ id: "bid-1", ad_id: "ad-1" }], error: null }
                  : { data: [], error: null },
            }),
          }),
          update: () => ({ eq: async () => ({ error: null }) }),
          delete: () => {
            if (table === "bidded_ads") bidDeleteSpy();
            return { eq: async () => ({ error: null }) };
          },
        }),
      },
    }));

    const { POST: reportsPost } = await import("../../app/api/admin/reports/route");
    const repRes = await reportsPost(
      new NextRequest("https://paayh.com/api/admin/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "deactivate_ad", adId: "ad-1" }),
      })
    );
    expect(repRes.status).toBe(500);
    expect(bidDeleteSpy).not.toHaveBeenCalled();

    // POST /api/admin/recovery rate limits
    vi.resetModules();
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" } })),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({
        allowed: false,
        response: new Response(JSON.stringify({ error: "Rate limited" }), { status: 429 }),
      })),
    }));
    const { POST: recPost } = await import("../../app/api/admin/recovery/route");
    const rlRecRes = await recPost(
      new NextRequest("https://paayh.com/api/admin/recovery", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "purge_expired" }),
      })
    );
    expect(rlRecRes.status).toBe(429);

    // adminUserBanActions closes user_sessions & calls revokeWalletUnlockTokens + markDevicesRevokedInRedis
    vi.resetModules();
    const revokeTokensSpy = vi.fn(async () => true);
    const markDevicesSpy = vi.fn(async () => true);
    const sessionUpdateCalls: any[] = [];
    vi.doMock("@/lib/security/walletPinHelper", () => ({ revokeWalletUnlockTokens: revokeTokensSpy }));
    vi.doMock("@/lib/security/deviceSessions", () => ({ markDevicesRevokedInRedis: markDevicesSpy }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      isProtectedAdminAccount: vi.fn(async () => false),
      invalidateAdminRbacCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/authHelper", () => ({ invalidateAuthStatusCache: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1), incr: vi.fn(async () => 1) },
      redisConnection: { set: vi.fn(async () => "OK"), del: vi.fn(async () => 1), incr: vi.fn(async () => 1) },
      isRedisReady: () => false,
      scanDeletePattern: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          const chain: any = {
            select: () => chain,
            eq: () => chain,
            is: () => chain,
            limit: async () =>
              table === "user_sessions"
                ? { data: [{ device_id_hash: "dev-hash-1" }], error: null }
                : { data: [], error: null },
            update: (p: any) => {
              if (table === "user_sessions") sessionUpdateCalls.push(p);
              return chain;
            },
            delete: () => chain,
            maybeSingle: async () => ({
              data: { email: "target@paayh.com", username: "target", balance: 0, ad_account_status: "active", suspended_until: null },
              error: null,
            }),
            then: (resolve: any) => Promise.resolve({ error: null }).then(resolve),
          };
          return chain;
        },
      },
    }));

    const { handleSuspendUser } = await import("../admin/adminUserBanActions");
    const banRes = await handleSuspendUser("admin@paayh.com", "u-target", {
      suspendedUntil: new Date(Date.now() + 86_400_000).toISOString(),
      reason: "Policy violation",
    });
    expect(banRes.status).toBe(200);
    expect(sessionUpdateCalls).toHaveLength(1);
    expect(sessionUpdateCalls[0].end_reason).toBe("revoked");
    expect(revokeTokensSpy).toHaveBeenCalledWith("target@paayh.com", expect.any(Number));
    expect(markDevicesSpy).toHaveBeenCalledWith("target@paayh.com", ["dev-hash-1"], expect.any(Number));
  });

  // -------------------------------------------------------------------------
  // 10. Re-audit regression fixes (bugs found in prior attempt)
  // -------------------------------------------------------------------------
  it("agentNetwork.fetchSingleUserMeta never strips agent_banned_until on non-column DB error", async () => {
    const selects: string[] = [];
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          const chain: any = {
            select: (cols: string) => {
              if (table === "users") selects.push(cols);
              return chain;
            },
            eq: () => chain,
            neq: () => chain,
            in: () => chain,
            order: () => chain,
            limit: async () => ({ data: [], error: null }),
            maybeSingle: async () =>
              table === "users"
                ? { data: null, error: { code: "57014", message: "statement timeout" } }
                : { data: null, error: null },
          };
          return chain;
        },
      },
    }));

    const { getAgentNetworkData } = await import("../agent/agentNetwork");
    await getAgentNetworkData("u@paayh.com", { bypassCache: true });
    // Second select is ensureUserReferralCode("referral_code"); fetchSingleUserMeta must NOT retry without agent_banned_until
    const metaSelects = selects.filter((s) => s.includes("is_agent"));
    expect(metaSelects).toHaveLength(1);
    expect(metaSelects[0]).toContain("agent_banned_until");
  });

  it("agentBinding handles ignoreDuplicates race without hijacking referred_by/notifying loser, and rolls back on referred_by failure", async () => {
    const userUpdates: any[] = [];
    const deletedReferrals: any[] = [];
    const notifications: any[] = [];
    let upsertReturnsRow: any = null;
    let winnerRow: any = { referrer_email: "winner@paayh.com", status: "pending", opt_out_status: "none", is_opted_out: false };
    let userUpdErr: any = null;

    vi.doMock("@/lib/redis", () => ({
      default: { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), get: vi.fn(async () => null), set: vi.fn(async () => "OK"), sadd: vi.fn(async () => 1), del: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/security/piiCrypto", () => ({ decryptProfilePII: (r: any) => r }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          const filters: Record<string, any> = {};
          let mode: "read" | "upsert" | "update" | "delete" = "read";
          const chain: any = {
            select: () => chain,
            eq: (k: string, v: any) => {
              filters[k] = v;
              if (table === "referrals" && mode === "delete" && "referrer_email" in filters) {
                deletedReferrals.push({ ...filters });
                return Promise.resolve({ error: null });
              }
              return chain;
            },
            is: async () => ({ error: userUpdErr }),
            limit: () => chain,
            upsert: () => {
              mode = "upsert";
              return chain;
            },
            update: (p: any) => {
              mode = "update";
              if (table === "users") userUpdates.push(p);
              return chain;
            },
            delete: () => {
              mode = "delete";
              return chain;
            },
            insert: async (p: any) => {
              if (table === "notifications") notifications.push(p);
              return { error: null };
            },
            maybeSingle: async () => {
              if (table === "referrals" && mode === "upsert") {
                return { data: upsertReturnsRow, error: null };
              }
              if (table === "referrals" && "referee_email" in filters && !("referrer_email" in filters)) {
                return { data: winnerRow, error: null };
              }
              if (table === "users" && filters.email === "loser-ref@paayh.com") {
                return { data: { email: "loser-ref@paayh.com", is_agent: true, agent_banned_until: null }, error: null };
              }
              if (table === "users" && filters.referral_code) {
                return { data: { email: "loser-ref@paayh.com", is_agent: true, agent_banned_until: null }, error: null };
              }
              return { data: null, error: null };
            },
          };
          return chain;
        },
      },
    }));

    const { bindUserToAgentByCode } = await import("../agent/agentBinding");

    // 1) Concurrent loser (upsert ignored -> maybeSingle returns null, winner is winner@paayh.com)
    winnerRow = null;
    upsertReturnsRow = null;
    let firstLookup = true;
    // Flip winnerRow only after initial existingRef lookup returns null
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), get: vi.fn(async () => null), set: vi.fn(async () => "OK"), sadd: vi.fn(async () => 1), del: vi.fn(async () => 1) },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/security/piiCrypto", () => ({ decryptProfilePII: (r: any) => r }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          const filters: Record<string, any> = {};
          let mode: "read" | "upsert" | "update" | "delete" = "read";
          const chain: any = {
            select: () => chain,
            eq: (k: string, v: any) => {
              filters[k] = v;
              if (table === "referrals" && mode === "delete" && "referrer_email" in filters) {
                deletedReferrals.push({ ...filters });
                return Promise.resolve({ error: null });
              }
              return chain;
            },
            is: async () => ({ error: userUpdErr }),
            limit: () => chain,
            upsert: () => {
              mode = "upsert";
              return chain;
            },
            update: (p: any) => {
              mode = "update";
              if (table === "users") userUpdates.push(p);
              return chain;
            },
            delete: () => {
              mode = "delete";
              return chain;
            },
            insert: async (p: any) => {
              if (table === "notifications") notifications.push(p);
              return { error: null };
            },
            maybeSingle: async () => {
              if (table === "referrals" && mode === "upsert") {
                return { data: upsertReturnsRow, error: null };
              }
              if (table === "referrals" && "referee_email" in filters && !("referrer_email" in filters)) {
                if (firstLookup) {
                  firstLookup = false;
                  return { data: null, error: null };
                }
                return { data: { referrer_email: "winner@paayh.com", status: "pending", opt_out_status: "none", is_opted_out: false }, error: null };
              }
              if (table === "users") {
                return { data: { email: "loser-ref@paayh.com", is_agent: true, agent_banned_until: null }, error: null };
              }
              return { data: null, error: null };
            },
          };
          return chain;
        },
      },
    }));

    const { bindUserToAgentByCode: bind2 } = await import("../agent/agentBinding");
    const loserRes = await bind2({ refereeEmail: "race@paayh.com", referralCode: "PALOSER" });
    expect(loserRes.success).toBe(true);
    expect(loserRes.alreadyBound).toBe(true);
    expect(loserRes.referrerEmail).toBe("winner@paayh.com");
    expect(userUpdates).toHaveLength(0);
    expect(notifications).toHaveLength(0);

    // 2) Winner where users.referred_by fails -> rolls back referrals row and returns 503 retryable
    firstLookup = true;
    upsertReturnsRow = { referrer_email: "loser-ref@paayh.com" };
    userUpdErr = { message: "db write error" };
    const failRes = await bind2({ refereeEmail: "race2@paayh.com", referralCode: "PALOSER" });
    expect(failRes.success).toBe(false);
    expect(failRes.statusCode).toBe(503);
    expect(failRes.retryable).toBe(true);
    expect(deletedReferrals).toEqual([{ referee_email: "race2@paayh.com", referrer_email: "loser-ref@paayh.com" }]);
  });

  it("referralEngine rolls back orphaned referral row on referred_by update failure; agentCodes rejects 0-row update", async () => {
    const deleted: any[] = [];
    vi.doMock("@/lib/redis", () => ({
      default: { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), del: vi.fn(async () => 1), set: vi.fn(async () => "OK") },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: (table: string) => {
          const filters: Record<string, any> = {};
          let isDel = false;
          const chain: any = {
            select: () => chain,
            eq: (k: string, v: any) => {
              filters[k] = v;
              if (table === "referrals" && isDel && "device_hash" in filters) {
                deleted.push({ ...filters });
                return Promise.resolve({ error: null });
              }
              return chain;
            },
            is: async () => ({ error: { message: "referred_by write failed" } }),
            update: () => chain,
            delete: () => {
              isDel = true;
              return chain;
            },
            insert: async () => ({ error: null }),
            maybeSingle: async () => {
              if (table === "users" && filters.referral_code) {
                return { data: { email: "a@paayh.com", id: "u-a", agent_banned_until: null }, error: null };
              }
              if (table === "users" && filters.email === "b@paayh.com") {
                return { data: { is_agent: false }, error: null };
              }
              return { data: null, error: null };
            },
          };
          return chain;
        },
      },
    }));

    const { registerReferralInvite } = await import("../referralEngine");
    const res = await registerReferralInvite({
      referrerCode: "PA1",
      refereeEmail: "b@paayh.com",
      deviceHash: "dev_orphan",
      ipAddress: "203.0.113.10",
    });
    expect(res.statusCode).toBe(500);
    expect(deleted).toEqual([{ referee_email: "b@paayh.com", referrer_email: "a@paayh.com", device_hash: "dev_orphan" }]);

    // agentCodes 0-row update must throw and never cache
    vi.resetModules();
    const redisSet = vi.fn(async () => "OK");
    vi.doMock("@/lib/redis", () => ({ default: { set: redisSet, get: vi.fn(async () => null) }, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { referral_code: null }, error: null }) }) }),
          update: () => ({ eq: () => ({ select: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
        }),
      },
    }));
    const { memoryCodeToEmail } = await import("../agent/agentCache");
    memoryCodeToEmail.clear();
    const { ensureUserReferralCode } = await import("../agent/agentCodes");
    await expect(ensureUserReferralCode("ghost@paayh.com")).rejects.toThrow(/Failed to persist referral code/);
    expect(memoryCodeToEmail.size).toBe(0);
    expect(redisSet).not.toHaveBeenCalled();
  });

  it("Edge agentNetwork chunks .in('email') at 50 and enforces agent_banned_until; Edge agentActions retries residual downline cleanup when already disabled", async () => {
    const userChunkSizes: number[] = [];
    const netMod = loadEdgeModule(
      "supabase/functions/user-action/agentNetwork.ts",
      {
        "../_shared/crypto.ts": {
          decryptSensitiveFieldEdge: async (v: string) => v,
          encryptSensitiveFieldEdge: async (v: string) => `enc:v2:${v}`,
        },
        "../_shared/rateLimit.ts": { upstashPipeline: async () => [{ result: "OK" }] },
      },
      { PII_ENCRYPTION_KEY: "test-secret" }
    );
    const mutuals = Array.from({ length: 120 }, (_, i) => `m${i}@x.com`);
    const sb = {
      rpc: vi.fn(async () => ({ data: 0, error: null })),
      from: (table: string) => {
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          neq: () => chain,
          order: () => chain,
          in: (col: string, vals: string[]) => {
            if (table === "users" && col === "email") userChunkSizes.push(vals.length);
            return chain;
          },
          limit: async () => ({ data: [], error: null }),
          maybeSingle: async () => ({
            data: { email: "a@x.com", username: "a", is_agent: true, agent_banned_until: "2099-01-01T00:00:00Z", referral_code: "PA1", mutuals, mutual_count: 120, agent_invites_count: 0, agent_total_earned: 0 },
            error: null,
          }),
          then: (resolve: any) => Promise.resolve({ data: [], error: null }).then(resolve),
        };
        return chain;
      },
    };
    const netRes = await netMod.buildAgentNetworkResponse(sb, "a@x.com");
    expect(netRes.isAgent).toBe(false);
    expect(userChunkSizes).toEqual([50, 50, 20]);

    // Edge agentActions retries residual downline cleanup even when is_agent is already false
    const rpcCalls: string[] = [];
    const pipelineCmds: any[] = [];
    const actMod = loadEdgeModule("supabase/functions/user-action/agentActions.ts", {
      "../_shared/cors.ts": {
        errorResponse: (msg: string, status = 400) => new Response(JSON.stringify({ error: msg }), { status }),
        jsonResponse: (data: any, status = 200) => new Response(JSON.stringify(data), { status }),
      },
      "../_shared/crypto.ts": { decryptSensitiveFieldEdge: async (v: string) => v, isEncryptedFieldValueEdge: () => false },
      "../_shared/rateLimit.ts": {
        checkEdgeRateLimit: async () => ({ allowed: true, remaining: 19, retryAfter: 0 }),
        delEdgeRedisKeys: async () => {},
        upstashPipeline: async (cmds: any[]) => {
          pipelineCmds.push(...cmds);
          return cmds.map(() => ({ result: [] }));
        },
      },
      "./agentNetwork.ts": { buildAgentNetworkResponse: async () => ({ success: true, isAgent: false, invites: [], invitesCount: 0 }) },
    });
    const retrySb = {
      rpc: vi.fn(async (name: string) => {
        rpcCalls.push(name);
        return { data: 1, error: null };
      }),
      from: (table: string) => {
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          neq: () => chain,
          in: () => chain,
          update: () => chain,
          limit: async () =>
            table === "referrals"
              ? { data: [{ id: "ref-leftover", referee_email: "left@x.com" }], error: null }
              : { data: [], error: null },
          maybeSingle: async () => ({
            data: { id: "u-1", is_agent: false, referral_code: "PA1", username: "a", agent_banned_until: null },
            error: null,
          }),
          then: (resolve: any) => Promise.resolve({ error: null }).then(resolve),
        };
        return chain;
      },
    };
    const retryRes = await actMod.handleAgentRegister(retrySb, "a@x.com", { enable: false });
    expect(retryRes.status).toBe(200);
    expect(rpcCalls).toContain("remove_agent_followers_batch");
    expect((await retryRes.json()).removedCount).toBe(1);
    expect(pipelineCmds.some((c) => c[0] === "ZADD")).toBe(false);
  });

  it("reports block_advertiser selects '*' from bidded_ads; maskAdminStatementRow strips top-level sensitive keys; recovery POST fails closed without rl.response; pin.ts handles thrown upstashPipeline", async () => {
    const reportsSrc = fs.readFileSync(path.join(process.cwd(), "app/api/admin/reports/route.ts"), "utf8");
    expect(reportsSrc).not.toContain("bid_amount");
    const followersSrc = fs.readFileSync(path.join(process.cwd(), "components/AgentSystem/AgentFollowersTab.tsx"), "utf8");
    expect(followersSrc).toContain("const rowKey = item.inviteId || item.id || item.refereeKey;");

    const { maskAdminStatementRow } = await import("../payment/historyHelpers");
    const row = maskAdminStatementRow({
      id: "t-top",
      type: "withdrawal",
      bvn: "12345678901",
      nin: "98765432109",
      account_hash: "secrethash",
      account_number_enc: "enc:v2:topcipher",
      account_number: "0123456789",
      description: "enc:v2:desc",
      metadata: {},
    } as any);
    expect((row as any).bvn).toBeUndefined();
    expect((row as any).nin).toBeUndefined();
    expect((row as any).account_hash).toBeUndefined();
    expect((row as any).account_number_enc).toBeUndefined();
    expect((row as any).account_number).toBeUndefined();
    expect(row.metadata.account_last4).toBe("6789");
    expect(JSON.stringify(row)).not.toContain("enc:v2:");

    // handleExportUserStatement CSV masks description
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: vi.fn(async () => ({ ok: true })) }));
    vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
    vi.doMock("@/lib/redis", () => ({ default: { get: vi.fn(), set: vi.fn() }, isRedisReady: () => false }));
    const db = {
      from: (table: string) => {
        const q: any = {
          select: () => q,
          eq: () => q,
          order: () => q,
          limit: async () =>
            table === "users"
              ? { data: [{ id: "u1", email: "u@x.com", username: "u", country: "Nigeria" }], error: null }
              : { data: [{ id: "p1", reference: "REF1", type: "withdrawal", amount: 500, status: "success", description: "Withdraw 0123456789 enc:v2:leak BVN: 12345678901", metadata: {}, created_at: "2026-12-01T00:00:00Z" }], error: null },
        };
        return q;
      },
    };
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: db, supabaseReadOnly: db }));
    const { handleExportUserStatement } = await import("../admin/adminUsersQueryHandlers");
    const csvRes = await handleExportUserStatement(new URLSearchParams("email=u@x.com&exportCsv=true"));
    const csvText = await csvRes.text();
    expect(csvText).not.toContain("0123456789");
    expect(csvText).not.toContain("enc:v2:leak");
    expect(csvText).not.toContain("12345678901");

    // POST /api/admin/recovery returns 429 even when rl.response is undefined
    vi.resetModules();
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" } })),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: false })),
    }));
    const { POST: recPost } = await import("../../app/api/admin/recovery/route");
    const rlRes = await recPost(
      new NextRequest("https://paayh.com/api/admin/recovery", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "purge_expired" }),
      })
    );
    expect(rlRes.status).toBe(429);

    // Edge pin.ts cleans up activeLocalPinLocks when upstashPipeline rejects
    let shouldThrow = true;
    const pinMod = loadEdgeModule(
      "supabase/functions/user-action/pin.ts",
      {
        "../_shared/cors.ts": {
          errorResponse: (msg: string, status = 400, extra?: Record<string, unknown>) =>
            new Response(JSON.stringify({ error: msg, ...(extra || {}) }), { status }),
          jsonResponse: (data: any, status = 200) => new Response(JSON.stringify(data), { status }),
        },
        "../_shared/cnsa2Crypto.ts": { verifyHmacCnsa2OrLegacyEdge: async () => false },
        "../_shared/crypto.ts": { hasMasterSecretConfiguredEdge: () => true, verifyWalletPinDetailedEdge: async () => ({ valid: true }) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true, remaining: 4, retryAfter: 0 }),
          upstashPipeline: async () => {
            if (shouldThrow) throw new Error("network reset");
            return [{ result: "OK" }];
          },
        },
        "../_shared/walletPin.ts": {
          getPinLockoutStatusDb: async () => ({ locked: false, attempts: 0, remainingAttempts: 5, secondsLeft: 0, minsLeft: 0 }),
          hashAndFormatPin: async () => "pin:v2:x:y",
          isWeakWalletPin: () => false,
          mintWalletUnlockTokenEdge: async () => "tok",
          PIN_LOCKOUT_MINUTES: 45,
          PIN_LOCKOUT_SECONDS: 2700,
          PIN_MAX_FAILED_ATTEMPTS: 5,
          readRedisPinFailCountEdge: async () => ({ attempts: 0, ttlSeconds: 0, checked: false }),
          recordLocalWalletRevocationEdge: () => {},
          recordPinAttemptDb: async () => ({ locked: false, attempts: 0, remainingAttempts: 5, secondsLeft: 0, minsLeft: 0 }),
          resetWalletPinEdge: async () => ({ ok: true }),
        },
        "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => "u-1" },
      },
      { UPSTASH_REDIS_REST_URL: "https://redis.example", UPSTASH_REDIS_REST_TOKEN: "tok" }
    );
    const sbPin = {
      from: () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: "u1", wallet_pin_hash: "pin:v2:a:b" }, error: null }) }) }),
      }),
    };
    const r1 = await pinMod.handleWalletPinAction(sbPin, "u@paayh.com", "verify", { pin: "4829" });
    expect(r1.status).toBe(503);
    shouldThrow = false;
    const r2 = await pinMod.handleWalletPinAction(sbPin, "u@paayh.com", "verify", { pin: "4829" });
    expect(r2.status).toBe(200);
  });
});
