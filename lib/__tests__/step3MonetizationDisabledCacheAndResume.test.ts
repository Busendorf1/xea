import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import { NextRequest } from "next/server";

function makeJsonReq(url: string, method = "POST", body?: Record<string, unknown>, headers?: Record<string, string>) {
  return new NextRequest(url, {
    method,
    headers: { "content-type": "application/json", ...(headers || {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function makeRedisMock(store = new Map<string, string>(), hashes = new Map<string, Map<string, string>>()) {
  return {
    status: "ready",
    store,
    hashes,
    mget: vi.fn(async (...keys: Array<string | string[]>) =>
      keys.flat().map((k) => store.get(k) ?? null)
    ),
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
      if (args.includes("NX") && store.has(k)) return null;
      store.set(k, v);
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (store.delete(k)) deleted++;
      }
      return deleted;
    }),
    incr: vi.fn(async (k: string) => {
      const next = (Number(store.get(k)) || 0) + 1;
      store.set(k, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    hget: vi.fn(async (h: string, field: string) => hashes.get(h)?.get(field) ?? null),
    hdel: vi.fn(async (h: string, ...fields: string[]) => {
      const m = hashes.get(h);
      if (!m) return 0;
      let count = 0;
      for (const f of fields) {
        if (m.delete(f)) count++;
      }
      return count;
    }),
    eval: vi.fn(async () => 0),
    pipeline: vi.fn(() => {
      const ops: Array<() => unknown> = [];
      const pipe: Record<string, any> = {
        set: vi.fn((k: string, v: string) => {
          ops.push(() => {
            store.set(k, v);
            return "OK";
          });
          return pipe;
        }),
        del: vi.fn((k: string) => {
          ops.push(() => (store.delete(k) ? 1 : 0));
          return pipe;
        }),
        exec: vi.fn(async () => ops.map((fn) => [null, fn()])),
      };
      return pipe;
    }),
  };
}

describe("Step 3: Monetization monetized='no', cache schema parity, epoch guard, 30d reset & resume", () => {
  const prevEarnSecret = process.env.EARN_TOKEN_SECRET;
  const TEST_SECRET = "step3-test-earn-secret-0123456789abcdef";

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/affiliateEngine");
    vi.doUnmock("@/lib/atwBuffer");
    vi.doUnmock("@/lib/notifications/milestoneNotifications");
    vi.doUnmock("@/lib/impressionBuffer");
    vi.doUnmock("@/lib/auth/userIdResolver");
    process.env.EARN_TOKEN_SECRET = TEST_SECRET;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (prevEarnSecret === undefined) delete process.env.EARN_TOKEN_SECRET;
    else process.env.EARN_TOKEN_SECRET = prevEarnSecret;
  });

  it("1. GET /api/monetize cache HIT never flips admin-disabled users to true (even >=500 clicks or isUnlimited) and handles Edge dbClicks without double-counting", async () => {
    const store = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>();
    const mockRedis = makeRedisMock(store, hashes);

    // Poisoned cache payload claiming isMonetized:true while monetizationDisabled:true
    store.set(
      "monetize:status:v2:disabled@paayh.com",
      JSON.stringify({
        success: true,
        isMonetized: true,
        monetized: true,
        monetizationDisabled: true,
        hasCancelled: false,
        dbClicks: 600,
        clicksCount: 605,
        clicks: 605,
        atwTier: "ATW2",
        attentionWorthScore: 0.2,
        isUnlimited: true,
        daysInactive: 0,
      })
    );
    store.set("user:live_clicks:v2:disabled@paayh.com", "610");
    hashes.set("buffer:{user_click_progress}", new Map([["disabled@paayh.com", "12"]]));

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "disabled@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ getPendingAtwScoreDelta: vi.fn(async () => 0) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(), from: vi.fn() },
      supabaseReadOnly: { from: vi.fn() },
    }));

    const { GET } = await import("../../app/api/monetize/route");
    const res = await GET(new NextRequest("https://paayh.com/api/monetize"));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.isMonetized).toBe(false);
    expect(json.monetized).toBe(false);
    expect(json.monetizationDisabled).toBe(true);
    expect(json.monetization_disabled).toBe(true);
    expect("dbClicks" in json).toBe(false);
    // max(cachedClicks=605, liveClicks=610, dbClicks+pending=612) = 612 (no double-count)
    expect(json.clicksCount).toBe(612);
    expect(json.statusMessage).toContain("administrator");

    // Also honors raw string monetized: "no" on cache HIT even without monetizationDisabled boolean
    store.set(
      "monetize:status:v2:disabled@paayh.com",
      JSON.stringify({
        isMonetized: true,
        monetized: "no",
        clicksCount: 550,
        atwTier: "ATW1",
        attentionWorthScore: 0.1,
        daysInactive: 0,
      })
    );
    const res2 = await GET(new NextRequest("https://paayh.com/api/monetize"));
    const json2 = await res2.json();
    expect(json2.isMonetized).toBe(false);
    expect(json2.monetized).toBe(false);
    expect(json2.monetizationDisabled).toBe(true);
  });

  it("2. GET /api/monetize cache MISS (uData & fbUser) honors monetized='no', hasCancelled on fbUser, and writes unified cache schema", async () => {
    const store = new Map<string, string>([
      ["user:live_clicks:v2:user@paayh.com", "720"],
    ]);
    const mockRedis = makeRedisMock(store);
    const updatePayloadsTest2: Array<Record<string, unknown>> = [];
    let useFbBranch = false;
    let dbRow: Record<string, unknown> = {
      id: "u-dis",
      balance: 500,
      monetized: "no",
      monetized_at: null,
      monetization_clicks: 620,
      referral_code: "REFNO",
      atw_tier: "ATW1",
      attention_worth_score: 0.1,
      last_active_at: new Date().toISOString(),
      is_affiliate: false,
      is_career: false,
      has_cancelled_monetization: false,
    };

    const dbRead = {
      from: vi.fn((_table?: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => {
          if (useFbBranch) {
            return { data: dbRow, error: null };
          }
          return { data: dbRow, error: null };
        }),
      })),
    };
    let fbCall = 0;
    const dbReadFb = {
      from: vi.fn((_table?: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          maybeSingle: vi.fn(async () => {
            fbCall++;
            if (useFbBranch && fbCall % 2 === 1) {
              return { data: null, error: { code: "42703", message: "missing col" } };
            }
            return { data: dbRow, error: null };
          }),
        };
        return chain;
      }),
    };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ getPendingAtwScoreDelta: vi.fn(async () => 0.05) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({})),
      clearMonetizationUnlockDedup: vi.fn(async () => {}),
      parseNumericAtwLevel: () => 1,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({ data: null, error: null })),
        from: vi.fn(() => ({
          update: vi.fn((payload: Record<string, unknown>) => ({
            eq: vi.fn(async () => {
              updatePayloadsTest2.push(payload);
              return { error: null };
            }),
          })),
        })),
      },
      supabaseReadOnly: {
        from: (table: string) => (useFbBranch ? dbReadFb.from(table) : dbRead.from(table)),
      },
    }));

    const { GET } = await import("../../app/api/monetize/route");

    // A) Main uData branch with monetized === "no" and >= 500 clicks
    const resMain = await GET(new NextRequest("https://paayh.com/api/monetize"));
    const jsonMain = await resMain.json();
    expect(jsonMain.isMonetized).toBe(false);
    expect(jsonMain.monetized).toBe(false);
    expect(jsonMain.monetizationDisabled).toBe(true);
    expect(jsonMain.monetization_disabled).toBe(true);
    expect("dbClicks" in jsonMain).toBe(false);

    await new Promise((r) => setTimeout(r, 20));
    if (updatePayloadsTest2.length > 0) {
      const payload = updatePayloadsTest2[0];
      expect("monetized" in payload).toBe(false);
      expect("monetized_at" in payload).toBe(false);
    }

    const cachedRaw = store.get("monetize:status:v2:user@paayh.com");
    expect(cachedRaw).toBeDefined();
    const cachedObj = JSON.parse(cachedRaw!);
    expect(cachedObj.monetizationDisabled).toBe(true);
    expect(cachedObj.monetization_disabled).toBe(true);
    expect(cachedObj.dbClicks).toBe(620);
    // Base DB score stored without pendingAtwDelta (+0.05)
    expect(cachedObj.attentionWorthScore).toBe(0.1);
    expect(cachedObj.isMonetized).toBe(false);

    // B) fbUser branch: hasCancelled ignores stale live_clicks=720, keeps clicksCount=0
    store.delete("monetize:status:v2:user@paayh.com");
    useFbBranch = true;
    dbRow = {
      id: "u-fb-cancel",
      balance: 100,
      monetized: "false",
      monetization_clicks: 0,
      has_cancelled_monetization: true,
      atw_tier: "ATW1",
      is_affiliate: false,
      is_career: false,
    };
    const resFbCancel = await GET(new NextRequest("https://paayh.com/api/monetize"));
    const jsonFbCancel = await resFbCancel.json();
    expect(jsonFbCancel.hasCancelled).toBe(true);
    expect(jsonFbCancel.clicksCount).toBe(0);
    expect(jsonFbCancel.isMonetized).toBe(false);

    // C) fbUser branch: monetized === "no" stays false even with 720 live clicks
    store.delete("monetize:status:v2:user@paayh.com");
    dbRow = {
      id: "u-fb-no",
      balance: 100,
      monetized: "no",
      monetization_clicks: 510,
      has_cancelled_monetization: false,
      atw_tier: "ATW1",
      is_affiliate: false,
      is_career: false,
    };
    const resFbNo = await GET(new NextRequest("https://paayh.com/api/monetize"));
    const jsonFbNo = await resFbNo.json();
    expect(jsonFbNo.isMonetized).toBe(false);
    expect(jsonFbNo.monetized).toBe(false);
    expect(jsonFbNo.monetizationDisabled).toBe(true);
  });

  it("3. GET /api/monetize guards async DB writes, live_clicks, and status cache writes with user:progress_epoch", async () => {
    const store = new Map<string, string>([
      ["user:progress_epoch:epoch@paayh.com", "3"],
    ]);
    const mockRedis = makeRedisMock(store);
    const updatePayloadsTest3: Array<Record<string, unknown>> = [];
    const dbRead = {
      from: vi.fn((_table?: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => {
          // Simulate concurrent cancel / admin disable bumping epoch mid-request!
          store.set("user:progress_epoch:epoch@paayh.com", "4");
          return {
            data: {
              id: "u-ep",
              balance: 100,
              monetized: "false",
              monetized_at: null,
              monetization_clicks: 510,
              referral_code: "REFEP",
              atw_tier: "ATW1",
              attention_worth_score: 0.1,
              last_active_at: new Date().toISOString(),
              is_affiliate: false,
              is_career: false,
              has_cancelled_monetization: false,
            },
            error: null,
          };
        }),
      })),
    };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "epoch@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ getPendingAtwScoreDelta: vi.fn(async () => 0) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({})),
      clearMonetizationUnlockDedup: vi.fn(async () => {}),
      parseNumericAtwLevel: () => 1,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({ data: null, error: null })),
        from: vi.fn(() => ({
          update: vi.fn((payload: Record<string, unknown>) => ({
            eq: vi.fn(async () => {
              updatePayloadsTest3.push(payload);
              return { error: null };
            }),
          })),
        })),
      },
      supabaseReadOnly: dbRead,
    }));

    const { GET } = await import("../../app/api/monetize/route");
    await GET(new NextRequest("https://paayh.com/api/monetize"));
    await new Promise((r) => setTimeout(r, 25));

    expect(updatePayloadsTest3).toHaveLength(0);
    expect(store.has("monetize:status:v2:epoch@paayh.com")).toBe(false);
    expect(store.has("user:live_clicks:v2:epoch@paayh.com")).toBe(false);
  });

  it("4. GET /api/monetize 30d inactivity reset persists monetization_clicks=0 on fallback, preserves monetized='no', and skips racing update when RPC already handled reset", async () => {
    const oldActive = new Date(Date.now() - 40 * 86400_000).toISOString();

    const runScenario = async (opts: {
      email: string;
      monetized: string;
      clicks: number;
      rpcReturn: { data?: Record<string, unknown> | null; error?: { message: string } | null };
    }) => {
      vi.resetModules();
      const store = new Map<string, string>();
      const mockRedis = makeRedisMock(store);
      const rpcSpy = vi.fn(async () => opts.rpcReturn);
      const updatePayloads: Array<Record<string, unknown>> = [];

      vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => opts.email),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/atwBuffer", () => ({ getPendingAtwScoreDelta: vi.fn(async () => 0) }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({})),
        clearMonetizationUnlockDedup: vi.fn(async () => {}),
        parseNumericAtwLevel: () => 1,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcSpy,
          from: vi.fn(() => ({
            update: vi.fn((payload: Record<string, unknown>) => ({
              eq: vi.fn(async () => {
                updatePayloads.push(payload);
                return { error: null };
              }),
            })),
          })),
        },
        supabaseReadOnly: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: `id-${opts.email}`,
                balance: 50,
                monetized: opts.monetized,
                monetized_at: oldActive,
                monetization_clicks: opts.clicks,
                referral_code: "REFINACT",
                atw_tier: opts.clicks >= 1000 ? "ATW2" : "ATW1",
                attention_worth_score: 0.4,
                last_active_at: oldActive,
                is_affiliate: false,
                is_career: false,
                has_cancelled_monetization: false,
              },
              error: null,
            })),
          })),
        },
      }));

      const { GET } = await import("../../app/api/monetize/route");
      const res = await GET(new NextRequest("https://paayh.com/api/monetize"));
      const json = await res.json();
      await new Promise((r) => setTimeout(r, 25));
      return { json, rpcSpy, updatePayloads, store };
    };

    // A) RPC confirms was_reset:true -> NO competing users.update, epoch bumped
    const a = await runScenario({
      email: "rpcok@paayh.com",
      monetized: "true",
      clicks: 620,
      rpcReturn: { data: { was_reset: true }, error: null },
    });
    expect(a.json.clicksCount).toBe(0);
    expect(a.json.isMonetized).toBe(false);
    expect(a.rpcSpy).toHaveBeenCalledTimes(1);
    expect(a.updatePayloads).toHaveLength(0);
    expect(a.store.get("user:progress_epoch:rpcok@paayh.com")).toBe("1");

    // B) RPC returns was_reset:false (authoritative SQL decision) -> NO competing users.update
    const b = await runScenario({
      email: "rpcsafe@paayh.com",
      monetized: "true",
      clicks: 620,
      rpcReturn: { data: { was_reset: false, is_monetized: true }, error: null },
    });
    expect(b.updatePayloads).toHaveLength(0);

    // C) RPC errors on unmonetized user with dbClicks=200 -> fallback persists monetization_clicks: 0!
    const c = await runScenario({
      email: "unmonold@paayh.com",
      monetized: "false",
      clicks: 200,
      rpcReturn: { data: null, error: { message: "rpc unavailable" } },
    });
    expect(c.updatePayloads).toHaveLength(1);
    expect(c.updatePayloads[0].monetization_clicks).toBe(0);
    expect(c.updatePayloads[0].monetized).toBe("false");
    expect(c.updatePayloads[0].atw_tier).toBe("ATW1");
    expect(c.updatePayloads[0].attention_worth_score).toBe(0.1);
    expect(c.updatePayloads[0].monetized_at).toBeNull();
    expect(typeof c.updatePayloads[0].last_active_at).toBe("string");

    // D) RPC errors on admin-disabled user -> resets clicks=0 while preserving monetized='no' (omitted)
    const d = await runScenario({
      email: "disabledold@paayh.com",
      monetized: "no",
      clicks: 620,
      rpcReturn: { data: null, error: { message: "rpc unavailable" } },
    });
    expect(d.updatePayloads).toHaveLength(1);
    expect(d.updatePayloads[0].monetization_clicks).toBe(0);
    expect("monetized" in d.updatePayloads[0]).toBe(false);
  });

  it("5. POST /api/monetize honors monetized='no' on both status-only and adId paths without calling increment_user_click_progress RPC", async () => {
    const store = new Map<string, string>();
    const mockRedis = makeRedisMock(store);
    const rpcSpy = vi.fn(async () => ({ data: { success: true }, error: null }));
    const updatePayloads: Array<Record<string, unknown>> = [];

    const dbRead = {
      from: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => {
          if (table === "addsactive") {
            return {
              data: {
                id: "ad-step3",
                user_email: "advertiser@paayh.com",
                user_frequency_cap: 3,
                is_paused: false,
                completed_at: null,
                is_admin_post: false,
                impressions: 1000,
                impression_count: 10,
              },
              error: null,
            };
          }
          if (table === "ad_impressions") {
            return { data: null, error: null };
          }
          return {
            data: {
              id: "u-post-no",
              monetized: "no",
              monetization_clicks: 520,
              has_cancelled_monetization: false,
              atw_tier: "ATW1",
              attention_worth_score: 0.1,
              is_affiliate: false,
              is_career: false,
            },
            error: null,
          };
        }),
      })),
    };

    const dbAdmin = {
      rpc: rpcSpy,
      from: vi.fn(() => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          maybeSingle: vi.fn(async () => ({
            data: {
              id: "u-post-no",
              monetized: "no",
              monetization_clicks: 520,
              has_cancelled_monetization: false,
              atw_tier: "ATW1",
              attention_worth_score: 0.1,
              is_affiliate: false,
              is_career: false,
            },
            error: null,
          })),
          update: vi.fn((payload: Record<string, unknown>) => ({
            eq: vi.fn(async () => {
              updatePayloads.push(payload);
              return { error: null };
            }),
          })),
        };
        return chain;
      }),
    };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "postno@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ getPendingAtwScoreDelta: vi.fn(async () => 0) }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      recordCoalescedAdSeen: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      primeUserIdCache: vi.fn(),
      resolveUserIdByEmail: vi.fn(async () => "u-post-no"),
    }));
    vi.doMock("@/lib/targetingEngine", () => ({
      getEarnTokenSecret: () => TEST_SECRET,
      verifyHmacSignature: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: dbAdmin, supabaseReadOnly: dbRead }));

    const { POST } = await import("../../app/api/monetize/route");

    // A) Status-only POST (no adId)
    const statusRes = await POST(makeJsonReq("https://paayh.com/api/monetize", "POST", {}));
    const statusJson = await statusRes.json();
    expect(statusRes.status).toBe(200);
    expect(statusJson.isMonetized).toBe(false);
    expect(statusJson.monetized).toBe(false);
    expect(statusJson.monetizationDisabled).toBe(true);

    // B) adId POST with valid token
    const servedAt = Date.now() - 25_000;
    const token = crypto
      .createHmac("sha256", TEST_SECRET)
      .update(`ad-step3:postno@paayh.com:${servedAt}`)
      .digest("hex");
    const postRes = await POST(
      makeJsonReq("https://paayh.com/api/monetize", "POST", {
        adId: "ad-step3",
        token,
        servedAt,
      })
    );
    const postJson = await postRes.json();
    expect(postRes.status).toBe(200);
    expect(postJson.isMonetized).toBe(false);
    expect(postJson.monetized).toBe(false);
    expect(postJson.monetizationDisabled).toBe(true);
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(updatePayloads).toHaveLength(1);
    expect("monetized" in updatePayloads[0]).toBe(false);
    expect(updatePayloads[0].monetization_clicks).toBe(521);
  });

  it("6. POST /api/monetize/resume blocks monetized='no', enforces atomic .or() guard, sets last_active_at, and clears caches", async () => {
    const store = new Map<string, string>([
      ["monetize:status:v2:resume@paayh.com", "{}"],
      ["user:profile:resume@paayh.com", "{}"],
      ["profile:resume@paayh.com", "{}"],
      ["monetize:inactivity_sync_cd:resume@paayh.com", "1"],
      ["monetize:db_sync_cd:resume@paayh.com", "1"],
    ]);
    const mockRedis = makeRedisMock(store);

    let dbUser: { has_cancelled_monetization: boolean; monetized: string } = {
      has_cancelled_monetization: true,
      monetized: "no",
    };
    const capturedUpdates: Array<Record<string, unknown>> = [];
    let capturedOrFilter: string | null = null;
    let simulateConcurrentDisable = false;

    const mockDb = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn(() => ({
          maybeSingle: vi.fn(async () => ({ data: dbUser, error: null })),
        })),
        update: vi.fn((payload: Record<string, unknown>) => {
          capturedUpdates.push(payload);
          return {
            eq: vi.fn(() => ({
              or: vi.fn((expr: string) => {
                capturedOrFilter = expr;
                return {
                  select: vi.fn(async () => ({
                    data: simulateConcurrentDisable ? [] : [{ email: "resume@paayh.com" }],
                    error: null,
                  })),
                };
              }),
            })),
          };
        }),
      })),
    };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "resume@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      clearMonetizationUnlockDedup: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));

    const { POST } = await import("../../app/api/monetize/resume/route");

    // A) Admin-disabled user blocked with 403
    const blockedRes = await POST(makeJsonReq("https://paayh.com/api/monetize/resume", "POST", {}));
    const blockedJson = await blockedRes.json();
    expect(blockedRes.status).toBe(403);
    expect(blockedJson.code).toBe("MONETIZATION_DISABLED_BY_ADMIN");
    expect(capturedUpdates).toHaveLength(0);

    // B) Concurrent admin disable caught by atomic .or() guard -> 403
    dbUser = { has_cancelled_monetization: true, monetized: "false" };
    simulateConcurrentDisable = true;
    const raceRes = await POST(makeJsonReq("https://paayh.com/api/monetize/resume", "POST", {}));
    expect(raceRes.status).toBe(403);
    expect(capturedOrFilter).toBe("monetized.is.null,monetized.neq.no");

    // C) Valid resume sets last_active_at, bumps epoch, clears status/profile/cooldown keys
    simulateConcurrentDisable = false;
    const okRes = await POST(makeJsonReq("https://paayh.com/api/monetize/resume", "POST", {}));
    expect(okRes.status).toBe(200);
    const lastUpdate = capturedUpdates[capturedUpdates.length - 1];
    expect(typeof lastUpdate?.last_active_at).toBe("string");
    expect(Number.isFinite(Date.parse(String(lastUpdate?.last_active_at)))).toBe(true);
    expect(store.get("user:progress_epoch:resume@paayh.com")).toBe("1");
    expect(store.has("monetize:status:v2:resume@paayh.com")).toBe(false);
    expect(store.has("user:profile:resume@paayh.com")).toBe(false);
    expect(store.has("profile:resume@paayh.com")).toBe(false);
    expect(store.has("monetize:inactivity_sync_cd:resume@paayh.com")).toBe(false);
    expect(store.has("monetize:db_sync_cd:resume@paayh.com")).toBe(false);
  });

  it("7. Edge monetization.ts shares schema cleanly with Web, blocks monetized='no' resume, returns 500 on fetchErr, and skips stale cache SET on epoch bump", async () => {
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
            if (op === "DEL") return { result: upstashStore.delete(key) ? 1 : 0 };
            if (op === "HDEL") return { result: upstashStore.delete(`${key}::${cmd[2]}`) ? 1 : 0 };
            return { result: 1 };
          });
          return new Response(JSON.stringify(results), { status: 200 });
        }
        return new Response("[]", { status: 200 });
      })
    );

    const importEdgeModule = (subPath: string): Promise<any> =>
      import(/* @vite-ignore */ `../../supabase/functions/${subPath}`);
    const { fetchMonetizationData, handleResumeMonetization } = await importEdgeModule(
      "user-action/monetization.ts"
    );

    try {
      // A) Edge HIT reads raw monetized="no" and refuses to flip true at 600 clicks
      upstashStore.set(
        "monetize:status:v2:edgehit@paayh.com",
        JSON.stringify({
          isMonetized: true,
          monetized: "no",
          dbClicks: 600,
          clicksCount: 600,
          atwTier: "ATW2",
          attentionWorthScore: 0.1,
          daysInactive: 0,
        })
      );
      const hitRes = await fetchMonetizationData({ from: vi.fn() }, "edgehit@paayh.com");
      expect(hitRes.ok).toBe(true);
      if (hitRes.ok) {
        expect(hitRes.data.isMonetized).toBe(false);
        expect(hitRes.data.monetized).toBe(false);
        expect(hitRes.data.monetizationDisabled).toBe(true);
        expect("dbClicks" in hitRes.data).toBe(false);
      }

      // B) Edge MISS skips SET when user:progress_epoch changes mid-flight
      upstashStore.set("user:progress_epoch:edgerace@paayh.com", "2");
      const raceSupabase = {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => {
            if (table === "deactivated_users") return { data: null, error: null };
            upstashStore.set("user:progress_epoch:edgerace@paayh.com", "3");
            return {
              data: {
                id: "u-er",
                email: "edgerace@paayh.com",
                balance: 0,
                monetized: "false",
                monetization_clicks: 505,
                has_cancelled_monetization: false,
                attention_worth_score: 0.1,
                atw_tier: "ATW1",
                is_affiliate: false,
                is_career: false,
              },
              error: null,
            };
          }),
        })),
      };
      await fetchMonetizationData(raceSupabase, "edgerace@paayh.com");
      expect(upstashStore.has("monetize:status:v2:edgerace@paayh.com")).toBe(false);

      // C) Edge handleResumeMonetization returns 500 on fetchErr & 403 for monetized="no"
      const errSupabase = {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () =>
            table === "deactivated_users"
              ? { data: null, error: null }
              : { data: null, error: { message: "boom" } }
          ),
        })),
      };
      const errResp = await handleResumeMonetization(errSupabase, "err@paayh.com");
      expect(errResp.status).toBe(500);

      const noSupabase = {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () =>
            table === "deactivated_users"
              ? { data: null, error: null }
              : { data: { has_cancelled_monetization: true, monetized: "no" }, error: null }
          ),
        })),
      };
      const noResp = await handleResumeMonetization(noSupabase, "no@paayh.com");
      expect(noResp.status).toBe(403);
      expect((await noResp.json()).code).toBe("MONETIZATION_DISABLED_BY_ADMIN");

      // D) Edge resume success invalidates profile:<email> & cooldown keys
      upstashStore.set("profile:okres@paayh.com", "cached");
      upstashStore.set("monetize:inactivity_sync_cd:okres@paayh.com", "1");
      upstashStore.set("monetize:db_sync_cd:okres@paayh.com", "1");
      const okSupabase = {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(async () =>
              table === "deactivated_users"
                ? { data: null, error: null }
                : { data: { has_cancelled_monetization: true, monetized: "false" }, error: null }
            ),
          })),
          update: vi.fn(() => ({
            eq: vi.fn(() => ({
              or: vi.fn(() => ({
                select: vi.fn(async () => ({ data: [{ email: "okres@paayh.com" }], error: null })),
              })),
            })),
          })),
        })),
      };
      const okResp = await handleResumeMonetization(okSupabase, "okres@paayh.com");
      expect(okResp.status).toBe(200);
      expect(upstashStore.has("profile:okres@paayh.com")).toBe(false);
      expect(upstashStore.has("monetize:inactivity_sync_cd:okres@paayh.com")).toBe(false);
      expect(upstashStore.has("monetize:db_sync_cd:okres@paayh.com")).toBe(false);
    } finally {
      if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
    }
  });

  it("8. Web UI Monetize helpers honor monetizationDisabled even when isExempt or clicks >= 500", async () => {
    const { resolveInitialMonetizeState } = await import("../../components/Monetize/monetizeActions");
    const init = resolveInitialMonetizeState({
      isExempt: true,
      initialMonetizationDisabled: true,
      initialClicks: 900,
      initialCache: { hasCached: false },
    });
    expect(init.monetizationDisabled).toBe(true);
    expect(init.isMonetized).toBe(false);

    const storage = new Map<string, string>();
    vi.stubGlobal("window", {});
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });

    const { mergeMonotonicMonetizeCacheEntry, readInitialMonetizeCache } = await import(
      "../../components/Monetize/monetizeCache"
    );
    mergeMonotonicMonetizeCacheEntry("adminno@paayh.com", {
      clicksCount: 600,
      isMonetized: false,
      forceDisabled: true,
    });
    mergeMonotonicMonetizeCacheEntry("adminno@paayh.com", {
      clicksCount: 605,
      isMonetized: true,
    });
    const read = readInitialMonetizeCache("adminno@paayh.com");
    expect(read.monetizationDisabled).toBe(true);
    expect(read.isMonetized).toBe(false);
    expect(read.clicksCount).toBe(605);
  });

  it("9. adminUserRoleActions bumps user:progress_epoch and clears sync cooldowns on admin toggle", async () => {
    const store = new Map<string, string>([
      ["monetize:db_sync_cd:target@paayh.com", "1"],
      ["monetize:inactivity_sync_cd:target@paayh.com", "1"],
    ]);
    const mockRedis = makeRedisMock(store);
    const mockDb = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({
          data: { email: "target@paayh.com", monetized: "true", has_cancelled_monetization: false },
          error: null,
        })),
        update: vi.fn(() => ({
          eq: vi.fn(async () => ({ error: null })),
        })),
      })),
    };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: vi.fn(async () => {}) }));

    const { handleToggleMonetization } = await import("../admin/adminUserRoleActions");
    const res = await handleToggleMonetization("admin@paayh.com", "uid-1", {
      nextMonetizedVal: "no",
      isCurrentlyMonetized: true,
    });
    expect(res.status).toBe(200);
    expect(store.get("user:progress_epoch:target@paayh.com")).toBe("1");
    expect(Number(store.get("user:progress_reset_at:target@paayh.com"))).toBeGreaterThan(0);
    expect(store.has("monetize:db_sync_cd:target@paayh.com")).toBe(false);
    expect(store.has("monetize:inactivity_sync_cd:target@paayh.com")).toBe(false);
  });

  it("10. recordUserClickProgress preserves buffered pending clicks when isMonetizationDisabled is true (no double-claim drop)", async () => {
    const store = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>([
      ["buffer:{user_click_progress}", new Map([["bufno@paayh.com", "4"]])],
    ]);
    const mockRedis = makeRedisMock(store, hashes);
    mockRedis.eval = vi.fn(async (_lua: string, _numKeys: number, key: string, field: string) => {
      const m = hashes.get(key);
      if (!m) return 0;
      const raw = Number(m.get(field) || 0);
      if (raw > 0) {
        m.delete(field);
        return raw;
      }
      return 0;
    });
    const rpcSpy = vi.fn(async () => ({ data: { success: true }, error: null }));
    const updates: Array<Record<string, unknown>> = [];

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn(() => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: "u-buf-no",
                monetization_clicks: 520,
                monetized: "no",
                has_cancelled_monetization: false,
                atw_tier: "ATW1",
                attention_worth_score: 0.1,
                is_affiliate: false,
                is_career: false,
              },
              error: null,
            })),
            update: vi.fn((payload: Record<string, unknown>) => ({
              eq: vi.fn(async () => {
                updates.push(payload);
                return { error: null };
              }),
            })),
          };
          return chain;
        }),
      },
    }));

    const { recordUserClickProgress } = await import("../monetization/recordUserClickProgress");
    const res = await recordUserClickProgress({
      email: "bufno@paayh.com",
      count: 1,
      isMonetizationDisabled: true,
    });

    expect(rpcSpy).not.toHaveBeenCalled();
    expect(res.clicksCount).toBe(525);
    expect(res.isMonetized).toBe(false);
    expect(res.monetizationDisabled).toBe(true);
    expect(updates).toHaveLength(1);
    expect(updates[0].monetization_clicks).toBe(525);
    expect("monetized" in updates[0]).toBe(false);
    expect(store.get("user:live_clicks:v2:bufno@paayh.com")).toBe("525");
  });

  it("11. contradictory { monetizationDisabled: false, monetized: 'no' } stays disabled on Web & Edge cache HIT, and client cache helpers keep flags consistent", async () => {
    const store = new Map<string, string>([
      [
        "monetize:status:v2:contra@paayh.com",
        JSON.stringify({
          isMonetized: true,
          monetized: "no",
          monetizationDisabled: false,
          clicksCount: 650,
          atwTier: "ATW2",
          attentionWorthScore: 0.1,
          daysInactive: 0,
        }),
      ],
    ]);
    const mockRedis = makeRedisMock(store);
    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "contra@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ getPendingAtwScoreDelta: vi.fn(async () => 0) }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(), from: vi.fn() },
      supabaseReadOnly: { from: vi.fn() },
    }));

    const { GET } = await import("../../app/api/monetize/route");
    const webRes = await GET(new NextRequest("https://paayh.com/api/monetize"));
    const webJson = await webRes.json();
    expect(webJson.isMonetized).toBe(false);
    expect(webJson.monetizationDisabled).toBe(true);

    // Also verify Edge cache HIT rejects contradictory { monetizationDisabled: false, monetized: "no" }
    const upstashStore = new Map<string, string>([
      [
        "monetize:status:v2:edgecontra@paayh.com",
        JSON.stringify({
          isMonetized: true,
          monetized: "no",
          monetizationDisabled: false,
          clicksCount: 650,
          atwTier: "ATW2",
          attentionWorthScore: 0.1,
          daysInactive: 0,
        }),
      ],
    ]);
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
            if (op === "HGET") return { result: null };
            return { result: 1 };
          });
          return new Response(JSON.stringify(results), { status: 200 });
        }
        return new Response("[]", { status: 200 });
      })
    );
    try {
      const importEdgeModule = (subPath: string): Promise<any> =>
        import(/* @vite-ignore */ `../../supabase/functions/${subPath}`);
      const { fetchMonetizationData } = await importEdgeModule("user-action/monetization.ts");
      const edgeRes = await fetchMonetizationData({ from: vi.fn() }, "edgecontra@paayh.com");
      expect(edgeRes.ok).toBe(true);
      if (edgeRes.ok) {
        expect(edgeRes.data.isMonetized).toBe(false);
        expect(edgeRes.data.monetizationDisabled).toBe(true);
      }
    } finally {
      if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
    }

    const storage = new Map<string, string>();
    vi.stubGlobal("window", { dispatchEvent: vi.fn() });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });

    const { mergeMonotonicMonetizeCacheEntry, readInitialMonetizeCache } = await import(
      "../../components/Monetize/monetizeCache"
    );
    mergeMonotonicMonetizeCacheEntry("cancelkeep@paayh.com", {
      clicksCount: 0,
      isMonetized: false,
      hasCancelled: true,
    });
    expect(readInitialMonetizeCache("cancelkeep@paayh.com").hasCancelled).toBe(true);

    const { persistMonotonicMonetizeCacheHelper, syncSeenMonetizationResponse } = await import(
      "../hooks/feedActions/monetizationSync"
    );
    persistMonotonicMonetizeCacheHelper("cancelonly@paayh.com", 500, false, "ATW1", true);
    expect(readInitialMonetizeCache("cancelonly@paayh.com").monetizationDisabled).toBe(false);

    mergeMonotonicMonetizeCacheEntry("admindis@paayh.com", {
      clicksCount: 600,
      isMonetized: false,
      forceDisabled: true,
    });
    persistMonotonicMonetizeCacheHelper("admindis@paayh.com", 605, true, "ATW2");
    const afterMonotonic = readInitialMonetizeCache("admindis@paayh.com");
    expect(afterMonotonic.monetizationDisabled).toBe(true);
    expect(afterMonotonic.isMonetized).toBe(false);
    expect(afterMonotonic.clicksCount).toBe(605);

    const seenCacheMock = vi.fn();
    let updatedProfile: any = null;
    syncSeenMonetizationResponse({
      data: {
        clicksCount: 610,
        monetized: false,
        monetizationDisabled: true,
        isMonetized: false,
        atwTier: "ATW2",
      },
      userEmail: "seenno@paayh.com",
      viewerProfile: {
        email: "seenno@paayh.com",
        monetized: false,
        monetization_clicks: 609,
        has_cancelled_monetization: false,
      } as any,
      setViewerProfile: (updater: any) => {
        updatedProfile =
          typeof updater === "function"
            ? updater({
                email: "seenno@paayh.com",
                monetized: true,
                monetization_clicks: 609,
                has_cancelled_monetization: false,
              })
            : updater;
      },
      persistMonotonicMonetizeCache: seenCacheMock,
    });
    expect(updatedProfile?.monetization_disabled).toBe(true);
    expect(updatedProfile?.monetized).toBe(false);
    expect(seenCacheMock).toHaveBeenCalledWith(610, false, "ATW2", true, true);
  });

  it("12. GET /api/monetize skips bumpProgressResetAndClearRedis on concurrent admin disable (0 rows) and reads pendingProgressClicks on MISS without double-counting dbClicks", async () => {
    const oldActive = new Date(Date.now() - 40 * 86400_000).toISOString();
    const store = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>();
    const mockRedis = makeRedisMock(store, hashes);
    let capturedOr: string | null = null;
    let capturedSelect = false;

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "race30@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ getPendingAtwScoreDelta: vi.fn(async () => 0) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({})),
      clearMonetizationUnlockDedup: vi.fn(async () => {}),
      parseNumericAtwLevel: () => 1,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc unavailable" } })),
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({
            data: {
              monetized: "true",
              has_cancelled_monetization: false,
              monetization_clicks: 620,
              last_active_at: oldActive,
            },
            error: null,
          })),
          update: vi.fn(() => ({
            eq: vi.fn(() => ({
              or: vi.fn((expr: string) => {
                capturedOr = expr;
                return {
                  select: vi.fn(async () => {
                    capturedSelect = true;
                    return { data: [], error: null };
                  }),
                };
              }),
            })),
          })),
        })),
      },
      supabaseReadOnly: {
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({
            data: {
              id: "id-race30",
              balance: 100,
              monetized: "true",
              monetized_at: oldActive,
              monetization_clicks: 620,
              referral_code: "REFRACE",
              atw_tier: "ATW1",
              attention_worth_score: 0.1,
              last_active_at: oldActive,
              is_affiliate: false,
              is_career: false,
              has_cancelled_monetization: false,
            },
            error: null,
          })),
        })),
      },
    }));

    const { GET } = await import("../../app/api/monetize/route");
    await GET(new NextRequest("https://paayh.com/api/monetize"));
    await new Promise((r) => setTimeout(r, 30));
    expect(capturedOr).toBe("monetized.is.null,monetized.neq.no");
    expect(capturedSelect).toBe(true);
    expect(store.has("user:progress_epoch:race30@paayh.com")).toBe(false);

    // MISS reads buffer:{user_click_progress} when live_clicks is absent, while caching raw dbClicks
    vi.resetModules();
    const store2 = new Map<string, string>();
    const hashes2 = new Map<string, Map<string, string>>([
      ["buffer:{user_click_progress}", new Map([["bufmiss@paayh.com", "7"]])],
    ]);
    const mockRedis2 = makeRedisMock(store2, hashes2);
    vi.doMock("@/lib/redis", () => ({ default: mockRedis2, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "bufmiss@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/atwBuffer", () => ({ getPendingAtwScoreDelta: vi.fn(async () => 0) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({})),
      clearMonetizationUnlockDedup: vi.fn(async () => {}),
      parseNumericAtwLevel: () => 1,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(), from: vi.fn() },
      supabaseReadOnly: {
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({
            data: {
              id: "id-bufmiss",
              balance: 10,
              monetized: "false",
              monetized_at: null,
              monetization_clicks: 100,
              referral_code: "REFBUF",
              atw_tier: "ATW1",
              attention_worth_score: 0.1,
              last_active_at: new Date().toISOString(),
              is_affiliate: false,
              is_career: false,
              has_cancelled_monetization: false,
            },
            error: null,
          })),
        })),
      },
    }));

    const { GET: GET2 } = await import("../../app/api/monetize/route");
    const r2 = await GET2(new NextRequest("https://paayh.com/api/monetize"));
    const j2 = await r2.json();
    expect(j2.clicksCount).toBe(107);
    const cached2 = JSON.parse(store2.get("monetize:status:v2:bufmiss@paayh.com")!);
    expect(cached2.dbClicks).toBe(100);
    expect(cached2.clicksCount).toBe(107);
  });

  it("13. Web & Edge cancel monetization block monetized='no' (closing cancel->resume bypass), guard race with .or(), and clear ATW/cooldown keys", async () => {
    const store = new Map<string, string>([
      ["user:live_atw_score:v2:cancelok@paayh.com", "0.5"],
      ["monetize:inactivity_sync_cd:cancelok@paayh.com", "1"],
      ["monetize:db_sync_cd:cancelok@paayh.com", "1"],
    ]);
    const mockRedis = makeRedisMock(store);
    let currentMonetized = "no";
    let simulateRace = false;
    let capturedOr: string | null = null;
    const updates: Array<Record<string, unknown>> = [];

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "cancelok@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      clearMonetizationUnlockDedup: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/walletPinHelper", () => ({
      resolveStoredWalletPinHash: () => "hash",
      verifyTransactionPin: vi.fn(async () => ({ valid: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(async () => ({
              data: { id: "u-c", monetized: currentMonetized, wallet_pin_hash: "hash" },
              error: null,
            })),
          })),
          update: vi.fn((payload: Record<string, unknown>) => {
            updates.push(payload);
            return {
              eq: vi.fn(() => ({
                or: vi.fn((expr: string) => {
                  capturedOr = expr;
                  return {
                    select: vi.fn(async () => ({
                      data: simulateRace ? [] : [{ email: "cancelok@paayh.com" }],
                      error: null,
                    })),
                  };
                }),
              })),
            };
          }),
        })),
      },
    }));

    const { POST } = await import("../../app/api/monetize/cancel/route");
    const blockedRes = await POST(
      makeJsonReq("https://paayh.com/api/monetize/cancel", "POST", {
        confirmText: "DEACTIVATE",
        pin: "4829",
      })
    );
    expect(blockedRes.status).toBe(403);
    expect((await blockedRes.json()).code).toBe("MONETIZATION_DISABLED_BY_ADMIN");
    expect(updates).toHaveLength(0);

    currentMonetized = "true";
    simulateRace = true;
    const raceRes = await POST(
      makeJsonReq("https://paayh.com/api/monetize/cancel", "POST", {
        confirmText: "DEACTIVATE",
        pin: "4829",
      })
    );
    expect(raceRes.status).toBe(403);
    expect(capturedOr).toBe("monetized.is.null,monetized.neq.no");

    simulateRace = false;
    const okRes = await POST(
      makeJsonReq("https://paayh.com/api/monetize/cancel", "POST", {
        confirmText: "DEACTIVATE",
        pin: "4829",
      })
    );
    expect(okRes.status).toBe(200);
    expect(store.has("user:live_atw_score:v2:cancelok@paayh.com")).toBe(false);
    expect(store.has("monetize:inactivity_sync_cd:cancelok@paayh.com")).toBe(false);
    expect(store.has("monetize:db_sync_cd:cancelok@paayh.com")).toBe(false);

    // Edge cancel monetization also blocks monetized='no'
    vi.doMock("../../supabase/functions/_shared/walletPin.ts", () => ({
      verifyTransactionPinEdge: vi.fn(async () => ({ valid: true })),
    }));
    const upstashStore = new Map<string, string>();
    const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "token";
    vi.stubGlobal("Deno", { env: { get: (k: string) => process.env[k] } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify([{ result: 1 }]), { status: 200 }))
    );
    try {
      const importEdgeModule = (subPath: string): Promise<any> =>
        import(/* @vite-ignore */ `../../supabase/functions/${subPath}`);
      const { handleCancelMonetization } = await importEdgeModule("user-action/monetization.ts");
      const edgeBlocked = await handleCancelMonetization(
        {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn(() => ({
              maybeSingle: vi.fn(async () => ({
                data: { monetized: "no" },
                error: null,
              })),
            })),
          })),
        },
        "edgeno@paayh.com",
        { confirmText: "DEACTIVATE", walletUnlockToken: "tok" }
      );
      expect(edgeBlocked.status).toBe(403);
      expect((await edgeBlocked.json()).code).toBe("MONETIZATION_DISABLED_BY_ADMIN");
      void upstashStore;
    } finally {
      if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
    }
  });

  it("14. Edge handleGetMonetizationAnalyticsEdge treats monetized='no' as isMonetized:false even at >=500 clicks or is_career:true", async () => {
    const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
    const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "token";
    vi.stubGlobal("Deno", { env: { get: (k: string) => process.env[k] } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify([{ result: null }]), { status: 200 }))
    );

    try {
      const importEdgeModule = (subPath: string): Promise<any> =>
        import(/* @vite-ignore */ `../../supabase/functions/${subPath}`);
      const { handleGetMonetizationAnalyticsEdge } = await importEdgeModule(
        "user-action/monetizeAnalytics.ts"
      );
      const mockSb = {
        rpc: vi.fn(async () => ({ data: [], error: null })),
        from: vi.fn((table: string) => {
          const resolvedData =
            table === "users"
              ? [
                  {
                    id: "u-ana-no",
                    email: "anano@paayh.com",
                    monetized: "no",
                    monetization_clicks: 900,
                    has_cancelled_monetization: false,
                    is_career: true,
                    is_affiliate: false,
                  },
                ]
              : [];
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            in: vi.fn(() => chain),
            gte: vi.fn(() => chain),
            lt: vi.fn(() => chain),
            order: vi.fn(() => chain),
            limit: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => ({ data: { id: "u-ana-no" }, error: null })),
            then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
              Promise.resolve({ data: resolvedData, error: null }).then(resolve, reject),
          };
          return chain;
        }),
      };
      const resp = await handleGetMonetizationAnalyticsEdge(mockSb, "anano@paayh.com", {
        range: "7D",
        forceRefresh: true,
      });
      const json = await resp.json();
      expect(json.isMonetized).toBe(false);
    } finally {
      if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
      if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
    }
  });

  it("15. recordUserClickProgress skips buffering for admin-disabled users, handles transient SELECT error without wiping clicks, and skips missing users", async () => {
    const store = new Map<string, string>([
      [
        "user:profile:bufdis@paayh.com",
        JSON.stringify({
          id: "u-bd",
          monetized: "no",
          monetization_clicks: 600,
          has_cancelled_monetization: false,
          atw_tier: "ATW2",
        }),
      ],
    ]);
    const hashes = new Map<string, Map<string, string>>();
    const mockRedis = makeRedisMock(store, hashes);
    const rpcSpy = vi.fn(async () => ({ data: { success: true }, error: null }));
    const updates: Array<Record<string, unknown>> = [];
    let selectMode: "ok" | "error" | "missing" = "ok";
    const hincrbySpy = vi.fn(async () => 1);
    (mockRedis as any).hincrby = hincrbySpy;

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn(() => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => {
              if (selectMode === "error") return { data: null, error: new Error("db timeout") };
              if (selectMode === "missing") return { data: null, error: null };
              return {
                data: {
                  id: "u-bd",
                  monetization_clicks: 600,
                  monetized: "no",
                  has_cancelled_monetization: false,
                  atw_tier: "ATW2",
                  attention_worth_score: 0.1,
                  is_affiliate: false,
                  is_career: false,
                },
                error: null,
              };
            }),
            update: vi.fn((payload: Record<string, unknown>) => ({
              eq: vi.fn(async () => {
                updates.push(payload);
                return { error: null };
              }),
            })),
          };
          return chain;
        }),
      },
    }));

    const { recordUserClickProgress } = await import("../monetization/recordUserClickProgress");

    // A) buffered mode detects monetized='no' in profile cache, skips buffer & RPC, updates safely
    const rOk = await recordUserClickProgress({ email: "bufdis@paayh.com", count: 1, mode: "buffered" });
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(hincrbySpy).not.toHaveBeenCalled();
    expect(rOk.clicksCount).toBe(601);
    expect(rOk.isMonetized).toBe(false);
    expect(rOk.monetizationDisabled).toBe(true);
    expect("monetized" in updates[0]).toBe(false);

    // B) transient SELECT error throws instead of overwriting clicks to 1
    updates.length = 0;
    selectMode = "error";
    await expect(
      recordUserClickProgress({ email: "bufdis@paayh.com", count: 1, isMonetizationDisabled: true })
    ).rejects.toThrow("db timeout");
    expect(updates).toHaveLength(0);

    // C) nonexistent email skips DB update and live_clicks pollution
    updates.length = 0;
    selectMode = "missing";
    const rMiss = await recordUserClickProgress({
      email: "ghost@paayh.com",
      count: 1,
      isMonetizationDisabled: true,
    });
    expect(rMiss.clicksCount).toBe(0);
    expect(updates).toHaveLength(0);
    expect(store.has("user:live_clicks:v2:ghost@paayh.com")).toBe(false);
  });

  it("16. touchUserActivity guards RPC was_reset:false and bumps epoch/clears ATW on reset; SQL Step 3 migration preserves monetized='no'", async () => {
    const oldActive = new Date(Date.now() - 40 * 86400_000).toISOString();
    const store = new Map<string, string>([
      ["user:live_clicks:v2:act@paayh.com", "550"],
      ["user:live_atw_score:v2:act@paayh.com", "0.5"],
      ["monetize:db_sync_cd:act@paayh.com", "1"],
    ]);
    const mockRedis = makeRedisMock(store);
    let rpcResult: Record<string, unknown> = { was_reset: false };

    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      clearMonetizationUnlockDedup: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: rpcResult, error: null })) },
    }));

    const { touchUserActivity } = await import("../utils/activityTracker");
    const rFalse = await touchUserActivity("act@paayh.com", {
      last_active_at: oldActive,
      monetized: "true",
      monetization_clicks: 550,
    });
    expect(rFalse.isDeMonetized).toBe(false);
    expect(store.get("user:live_clicks:v2:act@paayh.com")).toBe("550");

    rpcResult = { was_reset: true };
    const rTrue = await touchUserActivity("actreset@paayh.com", {
      last_active_at: oldActive,
      monetized: "true",
      monetization_clicks: 550,
    });
    expect(rTrue.isDeMonetized).toBe(true);
    expect(store.get("user:progress_epoch:actreset@paayh.com")).toBe("1");
    expect(Number(store.get("user:progress_reset_at:actreset@paayh.com"))).toBeGreaterThan(0);

    // Static check of Step 3 local SQL migration
    const fs = await import("node:fs");
    const path = await import("node:path");
    const sql = fs.readFileSync(
      path.join(
        process.cwd(),
        "supabase/migrations/20261227120000_preserve_monetized_no_in_click_progress_step3.sql"
      ),
      "utf8"
    );
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.increment_user_click_progress(");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.increment_user_click_progress_batch(");
    expect(sql.match(/v_is_admin_disabled := \(v_monetized_str = 'no'\);/g)?.length).toBe(2);
    expect(sql.match(/AND NOT v_is_admin_disabled/g)?.length).toBe(4);
    expect(sql).toContain("'monetization_disabled', v_is_admin_disabled");
  });

  it("17. adminUserRoleActions clears buffer:{user_click_progress} on disable, and monetizationSync propagates adminDisabled cleanly", async () => {
    const store = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>([
      ["buffer:{user_click_progress}", new Map([["adm@paayh.com", "9"]])],
    ]);
    const mockRedis = makeRedisMock(store, hashes);
    vi.doMock("@/lib/redis", () => ({ default: mockRedis, isRedisReady: () => true }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({
            data: { email: "adm@paayh.com", monetized: "true", has_cancelled_monetization: false },
            error: null,
          })),
          update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
        })),
      },
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedProfile: vi.fn(async () => {}) }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: vi.fn(async () => {}) }));

    const { handleToggleMonetization } = await import("../admin/adminUserRoleActions");
    await handleToggleMonetization("admin@paayh.com", "u-adm", {
      nextMonetizedVal: "no",
      isCurrentlyMonetized: true,
    });
    expect(hashes.get("buffer:{user_click_progress}")?.has("adm@paayh.com")).toBe(false);

    const storage = new Map<string, string>();
    vi.stubGlobal("window", { dispatchEvent: vi.fn() });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });

    const { readInitialMonetizeCache } = await import("../../components/Monetize/monetizeCache");
    const { persistMonotonicMonetizeCacheHelper } = await import("../hooks/feedActions/monetizationSync");

    // 6th param sets first-time adminDisabled: true and clears it on explicit false
    persistMonotonicMonetizeCacheHelper("firstdis@paayh.com", 600, false, "ATW2", true, true);
    expect(readInitialMonetizeCache("firstdis@paayh.com").monetizationDisabled).toBe(true);
    persistMonotonicMonetizeCacheHelper("firstdis@paayh.com", 605, true, "ATW2", false, false);
    expect(readInitialMonetizeCache("firstdis@paayh.com").monetizationDisabled).toBe(false);
    expect(readInitialMonetizeCache("firstdis@paayh.com").isMonetized).toBe(true);

    const { mergeFetchedProfileIntoState, applyMonetizationStatusChangedToState } = await import(
      "../hooks/viewerProfile/profileStateReducers"
    );
    const fetched = mergeFetchedProfileIntoState(null, "red@paayh.com", {
      monetized: false,
      monetizationDisabled: true,
      monetization_clicks: 700,
    });
    expect(fetched.monetization_disabled).toBe(true);
    expect(fetched.monetized).toBe(false);

    const changed = applyMonetizationStatusChangedToState(
      { ...fetched, monetization_disabled: false, monetized: true },
      "red@paayh.com",
      { isMonetized: false, monetizationDisabled: true, clicksCount: 700 }
    );
    expect(changed?.monetization_disabled).toBe(true);
    expect(changed?.monetized).toBe(false);
  });
});
