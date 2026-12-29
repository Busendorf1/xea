import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

function createInMemoryBudgetRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  const delCalls: string[][] = [];
  const setCalls: Array<{ key: string; value: string; args: unknown[] }> = [];
  const zremCalls: Array<{ key: string; member: string }> = [];
  const zaddCalls: Array<{ key: string; score: number; member: string }> = [];
  const opOrder: string[] = [];

  const mockRedis: any = {
    status: "ready",
    get: vi.fn(async (key: string) => kv.get(key) ?? null),
    set: vi.fn(async (key: string, val: string, ...args: unknown[]) => {
      setCalls.push({ key, value: val, args });
      const hasNx = args.includes("NX");
      if (hasNx && kv.has(key)) return null;
      kv.set(key, String(val));
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      delCalls.push(keys);
      opOrder.push(`DEL:${keys.join(",")}`);
      let deleted = 0;
      for (const k of keys) {
        if (kv.delete(k)) deleted++;
      }
      return deleted;
    }),
    incr: vi.fn(async (key: string) => {
      const next = Number(kv.get(key) || "0") + 1;
      kv.set(key, String(next));
      return next;
    }),
    hget: vi.fn(async (key: string, field: string) => hashes.get(key)?.get(field) ?? null),
    exists: vi.fn(async (key: string) => (kv.has(key) || hashes.has(key) ? 1 : 0)),
    smembers: vi.fn(async (key: string) => Array.from(sets.get(key) ?? [])),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      const s = sets.get(key);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) if (s.delete(m)) removed++;
      return removed;
    }),
    zrem: vi.fn(async (key: string, member: string) => {
      zremCalls.push({ key, member });
      return 1;
    }),
    zadd: vi.fn(async (key: string, score: number, member: string) => {
      zaddCalls.push({ key, score, member });
      opOrder.push(`ZADD:${key}:${member}`);
      return 1;
    }),
    eval: vi.fn(async (script: string, _numKeys: number, key: string) => {
      if (script.includes('redis.call("DECR"')) {
        const cur = kv.get(key);
        if (cur === undefined) return [-1, 0];
        const rem = Number(cur);
        if (!Number.isFinite(rem) || rem <= 0) return [0, 0];
        const nextRem = rem - 1;
        kv.set(key, String(nextRem));
        return [1, nextRem];
      }
      if (script.includes('redis.call("EXISTS"')) {
        if (!kv.has(key)) return 0;
        const next = Number(kv.get(key) || "0") + 1;
        kv.set(key, String(next));
        return next;
      }
      return 0;
    }),
    pipeline: vi.fn(() => {
      const ops: Array<() => Promise<unknown>> = [];
      const pipe: any = {
        del: (...keys: string[]) => {
          ops.push(() => mockRedis.del(...keys));
          return pipe;
        },
        incr: (key: string) => {
          ops.push(() => mockRedis.incr(key));
          return pipe;
        },
        zrem: (key: string, member: string) => {
          ops.push(() => mockRedis.zrem(key, member));
          return pipe;
        },
        zadd: (key: string, score: number, member: string) => {
          ops.push(() => mockRedis.zadd(key, score, member));
          return pipe;
        },
        exec: async () => {
          const results = [];
          for (const op of ops) results.push([null, await op()]);
          return results;
        },
      };
      return pipe;
    }),
  };

  return { kv, hashes, sets, delCalls, setCalls, zremCalls, zaddCalls, opOrder, mockRedis };
}

function createSupabaseChainMock(
  tableHandlers: Record<
    string,
    (op: string, payload?: any, eqFilters?: Record<string, unknown>) => any
  >
) {
  return {
    rpc: vi.fn(async () => ({ data: null, error: null })),
    from: vi.fn((table: string) => {
      let op = "select";
      let payload: any = undefined;
      const eqFilters: Record<string, unknown> = {};
      const run = () => {
        const handler = tableHandlers[table];
        return handler ? handler(op, payload, eqFilters) : { data: null, error: null };
      };
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn((col: string, val: unknown) => {
          eqFilters[col] = val;
          return chain;
        }),
        neq: vi.fn(() => chain),
        in: vi.fn(() => chain),
        is: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        update: vi.fn((p: any) => {
          op = "update";
          payload = p;
          return chain;
        }),
        upsert: vi.fn((p: any) => {
          op = "upsert";
          payload = p;
          return chain;
        }),
        insert: vi.fn((p: any) => {
          op = "insert";
          payload = p;
          return chain;
        }),
        delete: vi.fn(() => {
          op = "delete";
          return chain;
        }),
        maybeSingle: vi.fn(async () => run()),
        single: vi.fn(async () => run()),
        then: (resolve: (v: any) => void, reject?: (e: any) => void) =>
          Promise.resolve(run()).then(resolve, reject),
      };
      return chain;
    }),
  };
}

describe("P0 #1: ad:budget_rem invalidation across Web & Edge boost/reactivation paths", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("invalidateAdBudgetCache clears ad:budget_rem and ad:unavailable so reserveAdBudgetSlot re-seeds accurately minus active + in-flight buffers", async () => {
    const r = createInMemoryBudgetRedis();
    r.kv.set("ad:budget_rem:ad-boost-1", "0");
    r.kv.set("ad:unavailable:ad-boost-1", "1");

    // Simulate active buffer = 10 and in-flight processing = 5
    const baseImpKey = "buffer:{ad_impressions}";
    r.hashes.set(baseImpKey, new Map([["ad-boost-1", "10"]]));
    const procKey = `${baseImpKey}:processing:batch-1`;
    r.sets.set(`${baseImpKey}:processing_index`, new Set([procKey]));
    r.hashes.set(procKey, new Map([["ad-boost-1", "5"]]));

    let dbRow = {
      impressions: 100,
      impression_count: 100,
      is_admin_post: false,
      completed_at: null,
      is_paused: false,
    };

    vi.doMock("@/lib/redis", () => ({
      default: r.mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: createSupabaseChainMock({
        addsactive: () => ({ data: dbRow, error: null }),
      }),
    }));

    const { reserveAdBudgetSlot, invalidateAdBudgetCache } = await import(
      "../impressions/budgetReservation"
    );

    // Exhausted before boost
    const before = await reserveAdBudgetSlot("ad-boost-1");
    expect(before).toEqual({ reserved: false, exhausted: true, fallbackToDbCounter: false });

    // Boost increases Postgres target from 100 -> 600
    dbRow = { ...dbRow, impressions: 600 };

    // Invalidate budget + negative cache
    await invalidateAdBudgetCache("ad-boost-1");
    expect(r.kv.has("ad:budget_rem:ad-boost-1")).toBe(false);
    expect(r.kv.has("ad:unavailable:ad-boost-1")).toBe(false);

    // Next reservation re-seeds: 600 - (100 + 10 + 5) = 485, EX 1800 NX, then decrements to 484
    const after = await reserveAdBudgetSlot("ad-boost-1");
    expect(after).toEqual({ reserved: true, exhausted: false, fallbackToDbCounter: false });
    expect(r.setCalls).toContainEqual({
      key: "ad:budget_rem:ad-boost-1",
      value: "485",
      args: ["EX", 1800, "NX"],
    });
    expect(r.kv.get("ad:budget_rem:ad-boost-1")).toBe("484");

    // Empty / whitespace adId is a safe no-op
    const delCountBefore = r.delCalls.length;
    await invalidateAdBudgetCache("   ");
    await invalidateAdBudgetCache("");
    expect(r.delCalls.length).toBe(delCountBefore);

    // Trimmed adId clears exact key
    r.kv.set("ad:budget_rem:ad-trim", "0");
    await invalidateAdBudgetCache("  ad-trim  ");
    expect(r.kv.has("ad:budget_rem:ad-trim")).toBe(false);
  });

  it("invalidateAdBudgetCache safely no-ops when Redis is unavailable", async () => {
    const r = createInMemoryBudgetRedis();
    r.kv.set("ad:budget_rem:ad-down", "0");
    vi.doMock("@/lib/redis", () => ({
      default: r.mockRedis,
      isRedisReady: vi.fn(() => false),
      isRedisDegradedOrCooldown: vi.fn(() => true),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: createSupabaseChainMock({}),
    }));

    const { invalidateAdBudgetCache } = await import("../impressions/budgetReservation");
    await invalidateAdBudgetCache("ad-down");
    expect(r.delCalls).toHaveLength(0);
    expect(r.kv.get("ad:budget_rem:ad-down")).toBe("0");
  });

  it("Web applyCampaignBoostDatabaseUpdates clears ad:budget_rem & ad:unavailable for ads (and completed_ads reactivation), NOT for highlights", async () => {
    const r = createInMemoryBudgetRedis();
    r.kv.set("ad:budget_rem:ad-live-boost", "0");
    r.kv.set("ad:unavailable:ad-live-boost", "1");
    r.kv.set("ad:budget_rem:ad-comp-react", "0");
    r.kv.set("ad:unavailable:ad-comp-react", "1");
    r.kv.set("ad:budget_rem:hl-1", "0");

    vi.doMock("@/lib/redis", () => ({
      default: r.mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: createSupabaseChainMock({}),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateAllHighlights: vi.fn().mockResolvedValue(undefined),
      invalidateSharedHighlightsPool: vi.fn(),
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
    }));

    const { applyCampaignBoostDatabaseUpdates } = await import("../ads/boostHelpers");

    // Active ad boost
    await applyCampaignBoostDatabaseUpdates({
      ad: { id: "ad-live-boost", ad_type: "business", country: "Nigeria", is_admin_post: false },
      adId: "ad-live-boost",
      emailLower: "adv@paayh.com",
      isHighlight: false,
      sourceTable: "addsactive",
      updatePayload: { impressions: 600, is_paused: false },
      effectiveCost: 50,
      adFloorRate: 50,
    });
    expect(r.kv.has("ad:budget_rem:ad-live-boost")).toBe(false);
    expect(r.kv.has("ad:unavailable:ad-live-boost")).toBe(false);

    // Completed ad reactivation boost
    await applyCampaignBoostDatabaseUpdates({
      ad: { id: "ad-comp-react", ad_type: "business", country: "Nigeria", is_admin_post: false },
      adId: "ad-comp-react",
      emailLower: "adv@paayh.com",
      isHighlight: false,
      sourceTable: "completed_ads",
      updatePayload: { impressions: 500, is_paused: false },
      effectiveCost: 50,
      adFloorRate: 50,
    });
    expect(r.kv.has("ad:budget_rem:ad-comp-react")).toBe(false);
    expect(r.kv.has("ad:unavailable:ad-comp-react")).toBe(false);

    // Highlight boost must NOT delete ad:budget_rem
    await applyCampaignBoostDatabaseUpdates({
      ad: { id: "hl-1", is_admin_post: false },
      adId: "hl-1",
      emailLower: "adv@paayh.com",
      isHighlight: true,
      sourceTable: "newsactive",
      updatePayload: { campaign_days: 5 },
      effectiveCost: 1000,
      adFloorRate: 1000,
    });
    expect(r.kv.get("ad:budget_rem:hl-1")).toBe("0");
  });

  it("Web processPaymentAdActions clears ad:budget_rem & ad:unavailable BEFORE re-ZADDing bidded boost and on non-bidded boost / publish_ad / continue_campaign", async () => {
    const r = createInMemoryBudgetRedis();
    r.kv.set("ad:budget_rem:ad-card-boost", "0");
    r.kv.set("ad:unavailable:ad-card-boost", "1");
    r.kv.set("ad:detail:ad-card-boost", "{}");
    r.kv.set("ad:public:status:ad-card-boost", "{}");
    r.kv.set("ad:budget_rem:ad-bidded-boost", "0");
    r.kv.set("ad:budget_rem:ad-pub-card", "0");
    r.kv.set("ad:unavailable:ad-pub-card", "1");

    vi.doMock("@/lib/redis", () => ({
      default: r.mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
      scanDeletePattern: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: createSupabaseChainMock({}),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchFeedDropWebhook: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("../payment/processPaymentHighlights", () => ({
      sendIdempotentNotification: vi.fn().mockResolvedValue(undefined),
    }));

    const { persistBoostedAdAndSync, finalizePublishedAdActivation } = await import(
      "../payment/processPaymentAdActions"
    );

    // 1. Non-bidded card boost adding impressions
    await persistBoostedAdAndSync({
      ad_id: "ad-card-boost",
      user_email: "adv@paayh.com",
      ad: { id: "ad-card-boost", ad_type: "business", country: "Nigeria", is_admin_post: false },
      updatePayload: { impressions: 1000, is_paused: false },
      isCompletedTable: false,
      isBiddedBoost: false,
      effectiveCost: 50,
    });
    expect(r.kv.has("ad:budget_rem:ad-card-boost")).toBe(false);
    expect(r.kv.has("ad:unavailable:ad-card-boost")).toBe(false);
    expect(r.kv.has("ad:detail:ad-card-boost")).toBe(false);
    expect(r.kv.has("ad:public:status:ad-card-boost")).toBe(false);

    // 2. Bidded card boost: DEL ad:budget_rem happens BEFORE ZADD
    r.opOrder.length = 0;
    await persistBoostedAdAndSync({
      ad_id: "ad-bidded-boost",
      user_email: "adv@paayh.com",
      ad: { id: "ad-bidded-boost", ad_type: "business", country: "Nigeria", is_admin_post: false },
      updatePayload: { impressions: 1000, is_paused: false },
      isCompletedTable: false,
      isBiddedBoost: true,
      effectiveCost: 120,
    });
    expect(r.kv.has("ad:budget_rem:ad-bidded-boost")).toBe(false);
    const delIdx = r.opOrder.findIndex((s) => s.includes("ad:budget_rem:ad-bidded-boost"));
    const zaddIdx = r.opOrder.findIndex((s) => s.startsWith("ZADD:bids:zset:business:ad-bidded-boost"));
    expect(delIdx).toBeGreaterThan(-1);
    expect(zaddIdx).toBeGreaterThan(delIdx);

    // 3. Card publish_ad / continue_campaign
    await finalizePublishedAdActivation("ad-pub-card", "adv@paayh.com", {
      id: "ad-pub-card",
      ad_type: "business",
      is_bidded: false,
      is_admin_post: false,
    });
    expect(r.kv.has("ad:budget_rem:ad-pub-card")).toBe(false);
    expect(r.kv.has("ad:unavailable:ad-pub-card")).toBe(false);
  });

  it("Web walletPayActivations continue_campaign clears ad:budget_rem & ad:unavailable", async () => {
    const r = createInMemoryBudgetRedis();
    r.kv.set("ad:budget_rem:ad-wallet-cont", "0");
    r.kv.set("ad:unavailable:ad-wallet-cont", "1");
    r.kv.set("ad:detail:ad-wallet-cont", "{}");

    vi.doMock("@/lib/redis", () => ({
      default: r.mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
      scanDeletePattern: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: createSupabaseChainMock({
        addsactive: (_op, payload) => ({ data: Array.isArray(payload) ? payload : [], error: null }),
        ad_bookmarks: () => ({ data: [], error: null, count: 0 }),
      }),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      resolveUserIdByEmail: vi.fn().mockResolvedValue("uid-1"),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchFeedDropWebhook: vi.fn().mockResolvedValue(undefined),
      dispatchNotificationWebhook: vi.fn().mockResolvedValue(undefined),
    }));

    const { executeWalletActivation } = await import("../payment/walletPayActivations");
    const res = await executeWalletActivation({
      type: "continue_campaign",
      email: "adv@paayh.com",
      emailLower: "adv@paayh.com",
      isAdmin: false,
      amountNum: 15000,
      body: { adId: "ad-wallet-cont" },
      metadata: { adId: "ad-wallet-cont" },
      prevalidatedAd: {
        id: "ad-wallet-cont",
        user_email: "adv@paayh.com",
        ad_type: "business",
        impressions: 500,
        cost_per_impression: 30,
        display_mutual_button: false,
      },
      rollbackWallet: vi.fn().mockResolvedValue(undefined),
      markDeductionCompleted: vi.fn(),
    } as any);

    expect(res?.status).toBe(200);
    expect(r.kv.has("ad:budget_rem:ad-wallet-cont")).toBe(false);
    expect(r.kv.has("ad:unavailable:ad-wallet-cont")).toBe(false);
    expect(r.kv.has("ad:detail:ad-wallet-cont")).toBe(false);
  });

  it("Admin invalidateAdminCampaignCache clears ad:budget_rem, ad:unavailable & ad:public:status on ad actions (save_ad_edit, approve_ad, resume_ad), NOT on highlights", async () => {
    const r = createInMemoryBudgetRedis();
    vi.doMock("@/lib/redis", () => ({
      default: r.mockRedis,
      isRedisReady: vi.fn(() => true),
      scanDeletePattern: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: createSupabaseChainMock({}),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateAllHighlights: vi.fn().mockResolvedValue(undefined),
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
    }));

    const { invalidateAdminCampaignCache } = await import("../admin/adminCampaignShared");

    for (const action of ["save_ad_edit", "approve_ad", "resume_ad"]) {
      r.kv.set("ad:budget_rem:ad-adm-1", "0");
      r.kv.set("ad:unavailable:ad-adm-1", "1");
      r.kv.set("ad:public:status:ad-adm-1", "{}");
      await invalidateAdminCampaignCache("admin@paayh.com", action, "ad-adm-1");
      expect(r.kv.has("ad:budget_rem:ad-adm-1")).toBe(false);
      expect(r.kv.has("ad:unavailable:ad-adm-1")).toBe(false);
      expect(r.kv.has("ad:public:status:ad-adm-1")).toBe(false);
    }

    r.kv.set("ad:budget_rem:hl-adm-1", "0");
    await invalidateAdminCampaignCache("admin@paayh.com", "save_highlight_edit", "hl-adm-1");
    expect(r.kv.get("ad:budget_rem:hl-adm-1")).toBe("0");
  });

  it("Web POST /api/campaigns/pause clears ad:budget_rem & ad:unavailable on resume, NOT on pause", async () => {
    const r = createInMemoryBudgetRedis();
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("adv@paayh.com"),
      isAdminEmail: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: r.mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: createSupabaseChainMock({
        addsactive: () => ({
          data: { id: "ad-pr-1", user_email: "adv@paayh.com", ad_type: "business", admin_statement: null },
          error: null,
        }),
        adds: () => ({ data: null, error: null }),
      }),
    }));

    const { POST } = await import("../../app/api/campaigns/pause/route");

    // Pause -> should NOT clear ad:budget_rem
    r.kv.set("ad:budget_rem:ad-pr-1", "42");
    r.kv.set("ad:unavailable:ad-pr-1", "1");
    const pauseRes = await POST(
      new NextRequest("http://localhost:3000/api/campaigns/pause", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adId: "ad-pr-1", isPaused: true }),
      })
    );
    expect(pauseRes.status).toBe(200);
    expect(r.kv.get("ad:budget_rem:ad-pr-1")).toBe("42");

    // Resume -> MUST clear ad:budget_rem & ad:unavailable
    const resumeRes = await POST(
      new NextRequest("http://localhost:3000/api/campaigns/pause", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adId: "ad-pr-1", isPaused: false }),
      })
    );
    expect(resumeRes.status).toBe(200);
    expect(r.kv.has("ad:budget_rem:ad-pr-1")).toBe(false);
    expect(r.kv.has("ad:unavailable:ad-pr-1")).toBe(false);
  });

  it("Edge invalidateAdBudgetCacheEdge, paymentResourceActivator (boost_campaign, continue_campaign, publish_ad), and manageBoostAndList (boost_ad) delete ad:budget_rem & ad:unavailable", async () => {
    const prevDeno = (globalThis as any).Deno;
    const executedCommands: Array<Array<string | number>> = [];

    (globalThis as any).Deno = {
      env: {
        get: (k: string) => {
          if (k === "UPSTASH_REDIS_REST_URL") return "https://fake.upstash.io";
          if (k === "UPSTASH_REDIS_REST_TOKEN") return "fake-token";
          return "";
        },
      },
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : [];
        if (Array.isArray(body)) {
          for (const cmd of body) {
            if (Array.isArray(cmd)) executedCommands.push(cmd);
          }
          return new Response(
            JSON.stringify(
              body.map((cmd: any[]) => {
                if (cmd[0] === "SET") return { result: "OK" };
                if (cmd[0] === "SCAN") return { result: ["0", []] };
                return { result: 1 };
              })
            ),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    try {
      // 1. Direct helper
      const categoryPoolPath = "../../supabase/functions/_shared/" + "categoryPool.ts";
      const { invalidateAdBudgetCacheEdge } = await import(categoryPoolPath);
      await invalidateAdBudgetCacheEdge("edge-ad-1");
      expect(executedCommands).toContainEqual(["DEL", "ad:budget_rem:edge-ad-1"]);
      expect(executedCommands).toContainEqual(["DEL", "ad:unavailable:edge-ad-1"]);

      executedCommands.length = 0;
      await invalidateAdBudgetCacheEdge("   ");
      expect(executedCommands).toHaveLength(0);

      // 2. paymentResourceActivator.ts: boost_campaign, continue_campaign, publish_ad
      const mockSb = createSupabaseChainMock({
        addsactive: (op, payload, eqFilters) => {
          if (op === "select") {
            if (eqFilters?.id && eqFilters.id !== "edge-boost-1") {
              return { data: null, error: null };
            }
            return {
              data: {
                id: "edge-boost-1",
                user_email: "adv@paayh.com",
                ad_type: "business",
                impressions: 500,
                impression_count: 500,
                cost_per_impression: 40,
                bid_price: 40,
                is_paused: false,
                is_admin_post: false,
                admin_statement: null,
              },
              error: null,
            };
          }
          const rowId = Array.isArray(payload) && payload[0]?.id ? payload[0].id : "edge-boost-1";
          return { data: { id: rowId }, error: null };
        },
        completed_ads: () => ({
          data: {
            id: "edge-cont-1",
            user_email: "adv@paayh.com",
            ad_type: "business",
            impressions: 500,
            impression_count: 500,
            cost_per_impression: 40,
            display_mutual_button: false,
          },
          error: null,
        }),
        adds: () => ({
          data: {
            id: "edge-pub-1",
            user_email: "adv@paayh.com",
            ad_type: "business",
            impressions: 500,
            cost_per_impression: 40,
            admin_statement: `APPROVED:${new Date().toISOString()}`,
          },
          error: null,
        }),
        users: () => ({ data: { country: "Nigeria", id: "uid-1", mutuals: [] }, error: null }),
        ad_bookmarks: () => ({ data: [], error: null, count: 0 }),
      });

      const activatorPath = "../../supabase/functions/_shared/" + "paymentResourceActivator.ts";
      const { activatePaidResource } = await import(activatorPath);

      executedCommands.length = 0;
      const boostRes = await activatePaidResource(mockSb, "boost_campaign", "adv@paayh.com", 50000, {
        ad_id: "edge-boost-1",
        additional_impressions: 500,
        newCostPerImpression: 40,
      });
      expect(boostRes.success).toBe(true);
      expect(executedCommands).toContainEqual(["DEL", "ad:budget_rem:edge-boost-1"]);
      expect(executedCommands).toContainEqual(["DEL", "ad:unavailable:edge-boost-1"]);

      executedCommands.length = 0;
      const contRes = await activatePaidResource(mockSb, "continue_campaign", "adv@paayh.com", 20000, {
        ad_id: "edge-cont-1",
      });
      expect(contRes.success).toBe(true);
      expect(executedCommands).toContainEqual(["DEL", "ad:budget_rem:edge-cont-1"]);
      expect(executedCommands).toContainEqual(["DEL", "ad:unavailable:edge-cont-1"]);

      executedCommands.length = 0;
      const pubRes = await activatePaidResource(mockSb, "publish_ad", "adv@paayh.com", 20000, {
        ad_id: "edge-pub-1",
      });
      expect(pubRes.success).toBe(true);
      expect(executedCommands).toContainEqual(["DEL", "ad:budget_rem:edge-pub-1"]);
      expect(executedCommands).toContainEqual(["DEL", "ad:unavailable:edge-pub-1"]);

      // 3. manageBoostAndList.ts handleBoostCampaignOrHighlight (boost_ad)
      const boostHandlerPath = "../../supabase/functions/campaigns-action/" + "manageBoostAndList.ts";
      const walletPinPath = "../../supabase/functions/_shared/" + "walletPin.ts";
      const paymentActPath = "../../supabase/functions/_shared/" + "paymentActivation.ts";
      const secCtrlPath = "../../supabase/functions/_shared/" + "securityControls.ts";
      const adCapPath = "../../supabase/functions/_shared/" + "adCapacity.ts";

      vi.doMock(walletPinPath, () => ({
        verifyTransactionPinEdge: vi.fn().mockResolvedValue({ valid: true }),
      }));
      vi.doMock(paymentActPath, () => ({
        deductWalletAtomic: vi.fn().mockResolvedValue({ success: true, newBalance: 50000 }),
        refundWalletAtomic: vi.fn().mockResolvedValue({ success: true }),
      }));
      vi.doMock(secCtrlPath, () => ({
        checkEdgeFinancialSecurityGuards: vi.fn().mockResolvedValue({ allowed: true }),
        checkEdgeRedisSecurityHold: vi.fn().mockResolvedValue({ active: false }),
      }));
      vi.doMock(adCapPath, () => ({
        assessAdDeliveryCapacityEdge: vi.fn().mockResolvedValue({ telemetryAvailable: false, allowed: true }),
        isConcreteTargetingValue: vi.fn(() => false),
        toPublicEdgeCapacityResponse: vi.fn((x: any) => x),
      }));

      const edgeBoostSb = createSupabaseChainMock({
        addsactive: (op) => {
          if (op === "select") {
            return {
              data: {
                id: "edge-wallet-boost-1",
                user_email: "adv@paayh.com",
                ad_type: "business",
                country: "Nigeria",
                impressions: 500,
                impression_count: 500,
                cost_per_impression: 40,
                bid_price: 40,
                campaign_days: 5,
                user_frequency_cap: 1,
                is_paused: false,
                is_admin_post: false,
                admin_statement: null,
              },
              error: null,
            };
          }
          return { data: { id: "edge-wallet-boost-1" }, error: null };
        },
        ad_reports: () => ({ data: [], error: null }),
        deactivated_users: () => ({ data: null, error: null }),
        users: () => ({ data: { id: "uid-1", country: "Nigeria", security_hold_until: null }, error: null }),
        payments: () => ({ data: null, error: null }),
      });

      const { handleBoostCampaignOrHighlight } = await import(boostHandlerPath);
      executedCommands.length = 0;
      const edgeWalletRes = await handleBoostCampaignOrHighlight(edgeBoostSb, "adv@paayh.com", "boost_ad", {
        adId: "edge-wallet-boost-1",
        additionalImpressions: 200,
        paymentMethod: "wallet",
        pin: "1234",
      });
      expect(edgeWalletRes.status).toBe(200);
      expect(executedCommands).toContainEqual(["DEL", "ad:budget_rem:edge-wallet-boost-1"]);
      expect(executedCommands).toContainEqual(["DEL", "ad:unavailable:edge-wallet-boost-1"]);
    } finally {
      if (prevDeno === undefined) delete (globalThis as any).Deno;
      else (globalThis as any).Deno = prevDeno;
    }
  });
});
