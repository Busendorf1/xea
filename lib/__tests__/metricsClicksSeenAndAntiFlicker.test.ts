import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { NextRequest } from "next/server";

// ── Shared Mock Stores ──────────────────────────────────────────────────────
const {
  redisStore,
  redisHashes,
  mockRedis,
  mockSupabaseAdmin,
  mockSupabaseReadOnly,
  mockGetAuthenticatedEmail,
  mockVerifyAdminUser,
  mockGetCachedUserCampaigns,
  mockSetCachedUserCampaigns,
  mockGetCachedUserCampaignAnalytics,
  mockSetCachedUserCampaignAnalytics,
  mockGetCachedHighlights,
  mockSetCachedHighlights,
  mockGetCachedProfile,
  mockIncrementCachedMonetizationClicks,
  mockInvalidateCachedUserCampaigns,
  mockInvalidateCachedProfile,
  mockHandleGetUserDetails,
  mockHandleGetUsersList,
} = vi.hoisted(() => {
  const redisStore = new Map<string, string>();
  const redisHashes = new Map<string, Map<string, string>>();

  const getHash = (key: string) => {
    let h = redisHashes.get(key);
    if (!h) {
      h = new Map<string, string>();
      redisHashes.set(key, h);
    }
    return h;
  };

  const mockRedis: Record<string, unknown> = {
    status: "ready",
    get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
    mget: vi.fn(async (...keys: string[]) => keys.map((k) => redisStore.get(k) ?? null)),
    set: vi.fn(async (key: string, val: string, ...args: unknown[]) => {
      const hasNx = args.includes("NX");
      if (hasNx && redisStore.has(key)) return null;
      redisStore.set(key, String(val));
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      let count = 0;
      for (const k of keys) {
        if (redisStore.delete(k)) count += 1;
        if (redisHashes.delete(k)) count += 1;
      }
      return count;
    }),
    exists: vi.fn(async (key: string) => (redisStore.has(key) || redisHashes.has(key) ? 1 : 0)),
    incr: vi.fn(async (key: string) => {
      const next = Number(redisStore.get(key) || 0) + 1;
      redisStore.set(key, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    hget: vi.fn(async (key: string, field: string) => redisHashes.get(key)?.get(field) ?? null),
    hmget: vi.fn(async (key: string, ...fields: string[]) => {
      const h = redisHashes.get(key);
      return fields.map((f) => h?.get(f) ?? null);
    }),
    hgetall: vi.fn(async (key: string) => {
      const h = redisHashes.get(key);
      if (!h || h.size === 0) return {};
      return Object.fromEntries(h.entries());
    }),
    hset: vi.fn(async (key: string, field: string, val: string) => {
      getHash(key).set(field, String(val));
      return 1;
    }),
    hincrby: vi.fn(async (key: string, field: string, delta: number) => {
      const h = getHash(key);
      const next = (Number(h.get(field)) || 0) + delta;
      h.set(field, String(next));
      return next;
    }),
    hincrbyfloat: vi.fn(async (key: string, field: string, delta: number) => {
      const h = getHash(key);
      const next = (parseFloat(h.get(field) || "0") || 0) + delta;
      h.set(field, String(next));
      return String(next);
    }),
    sadd: vi.fn(async () => 1),
    pipeline: vi.fn(() => {
      const ops: Array<() => unknown> = [];
      const pipe = {
        hmget(key: string, ...fields: string[]) {
          ops.push(() => {
            const h = redisHashes.get(key);
            return fields.map((f) => h?.get(f) ?? null);
          });
          return pipe;
        },
        hincrby(key: string, field: string, delta: number) {
          ops.push(() => {
            const h = getHash(key);
            const next = (Number(h.get(field)) || 0) + delta;
            h.set(field, String(next));
            return next;
          });
          return pipe;
        },
        hincrbyfloat(key: string, field: string, delta: number) {
          ops.push(() => {
            const h = getHash(key);
            const next = (parseFloat(h.get(field) || "0") || 0) + delta;
            h.set(field, String(next));
            return String(next);
          });
          return pipe;
        },
        hset(key: string, field: string, val: string) {
          ops.push(() => {
            getHash(key).set(field, String(val));
            return 1;
          });
          return pipe;
        },
        set(key: string, val: string, ...args: unknown[]) {
          ops.push(() => {
            if (args.includes("NX") && redisStore.has(key)) return null;
            redisStore.set(key, String(val));
            return "OK";
          });
          return pipe;
        },
        expire() {
          ops.push(() => 1);
          return pipe;
        },
        sadd() {
          ops.push(() => 1);
          return pipe;
        },
        del(key: string) {
          ops.push(() => {
            redisStore.delete(key);
            redisHashes.delete(key);
            return 1;
          });
          return pipe;
        },
        exec: vi.fn(async () => ops.map((fn) => [null, fn()])),
      };
      return pipe;
    }),
    eval: vi.fn(
      async (
        script: string,
        _numKeys: number,
        key1: string,
        key2OrArg1?: string,
        arg1?: string,
        arg2?: string,
        arg3?: string
      ) => {
        if (script.includes("lifetime_cap") && script.includes("daily_cap") && key2OrArg1) {
          const field = String(arg1 ?? "");
          const dailyCap = Number(arg2 ?? Infinity);
          const lifetimeCap = Number(arg3 ?? Infinity);
          const dailyHash = getHash(key1);
          const lifetimeHash = getHash(key2OrArg1);
          const daily = Number(dailyHash.get(field) || 0);
          const lifetime = Number(lifetimeHash.get(field) || 0);
          if (daily >= dailyCap) return [0, "daily_cap", daily, lifetime];
          if (lifetime >= lifetimeCap) return [0, "lifetime_cap", daily, lifetime];
          const nextDaily = daily + 1;
          const nextLifetime = lifetime + 1;
          dailyHash.set(field, String(nextDaily));
          lifetimeHash.set(field, String(nextLifetime));
          return [1, "ok", nextDaily, nextLifetime];
        }
        if (script.includes('redis.call("GET", KEYS[1]) == ARGV[1]')) {
          if (redisStore.get(key1) === String(key2OrArg1 ?? "")) {
            redisStore.delete(key1);
            return 1;
          }
          return 0;
        }
        if (script.includes("local lim = tonumber(ARGV[1])")) {
          const cur = Number(redisStore.get(key1) || 0);
          const lim = Number(key2OrArg1 ?? 0);
          const ttl = Number(arg1 ?? 28800);
          if (cur >= lim) return [0, cur, ttl];
          const next = cur + 1;
          redisStore.set(key1, String(next));
          return [1, next, ttl];
        }
        const key2 = key2OrArg1;
        if (script.includes("RENAME") && key2) {
        const src = redisHashes.get(key1);
        if (!src || src.size === 0) return [];
        const copy = new Map(src.entries());
        redisHashes.set(key2, copy);
        redisHashes.delete(key1);
        const flat: string[] = [];
        for (const [k, v] of copy.entries()) {
          flat.push(k, v);
        }
        return flat;
      }
      if ((script.includes("HINCRBYFLOAT") || script.includes("HINCRBY")) && key2) {
        const src = redisHashes.get(key1);
        if (src && src.size > 0) {
          const dst = getHash(key2);
          for (const [k, v] of src.entries()) {
            const next = (parseFloat(dst.get(k) || "0") || 0) + (parseFloat(v) || 0);
            dst.set(k, String(next));
          }
          redisHashes.delete(key1);
        }
        return true;
      }
      return [];
    }),
  };

  const mockSupabaseAdmin = {
    rpc: vi.fn(async (_fn?: string, _params?: unknown): Promise<{ data: unknown; error: unknown }> => ({
      data: null,
      error: null,
    })),
    from: vi.fn(),
  };

  const mockSupabaseReadOnly = {
    rpc: vi.fn(async (_fn?: string, _params?: unknown): Promise<{ data: unknown; error: unknown }> => ({
      data: null,
      error: null,
    })),
    from: vi.fn(),
  };

  return {
    redisStore,
    redisHashes,
    mockRedis,
    mockSupabaseAdmin,
    mockSupabaseReadOnly,
    mockGetAuthenticatedEmail: vi.fn(async () => "advertiser@paayh.com"),
    mockVerifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com", role: "admin" })),
    mockGetCachedUserCampaigns: vi.fn(async (): Promise<unknown> => null),
    mockSetCachedUserCampaigns: vi.fn(async () => undefined),
    mockGetCachedUserCampaignAnalytics: vi.fn(async (): Promise<unknown> => null),
    mockSetCachedUserCampaignAnalytics: vi.fn(async () => undefined),
    mockGetCachedHighlights: vi.fn(async (): Promise<unknown> => null),
    mockSetCachedHighlights: vi.fn(async () => undefined),
    mockGetCachedProfile: vi.fn(async (): Promise<unknown> => null),
    mockIncrementCachedMonetizationClicks: vi.fn(async () => 1),
    mockInvalidateCachedUserCampaigns: vi.fn(async () => undefined),
    mockInvalidateCachedProfile: vi.fn(async () => undefined),
    mockHandleGetUserDetails: vi.fn(),
    mockHandleGetUsersList: vi.fn(),
  };
});

vi.mock("@/lib/redis", () => ({
  default: mockRedis,
  isRedisReady: vi.fn(() => true),
  isRedisDegradedOrCooldown: vi.fn(() => false),
}));

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: mockSupabaseAdmin,
  supabaseReadOnly: mockSupabaseReadOnly,
}));

vi.mock("@/lib/authHelper", () => ({
  getAuthenticatedEmail: mockGetAuthenticatedEmail,
  verifyAdminUser: mockVerifyAdminUser,
  isAdminEmail: vi.fn((e?: string | null) => String(e || "").toLowerCase() === "admin@paayh.com"),
}));

vi.mock("@/lib/edgeRateLimit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("@/lib/utils/cache", () => ({
  getCachedUserCampaigns: mockGetCachedUserCampaigns,
  setCachedUserCampaigns: mockSetCachedUserCampaigns,
  invalidateCachedUserCampaigns: mockInvalidateCachedUserCampaigns,
  getCachedUserCampaignAnalytics: mockGetCachedUserCampaignAnalytics,
  setCachedUserCampaignAnalytics: mockSetCachedUserCampaignAnalytics,
  getCachedHighlights: mockGetCachedHighlights,
  setCachedHighlights: mockSetCachedHighlights,
  getCachedProfile: mockGetCachedProfile,
  incrementCachedMonetizationClicks: mockIncrementCachedMonetizationClicks,
  invalidateCachedProfile: mockInvalidateCachedProfile,
  registerL1HighlightsEvictionHandler: vi.fn(),
  registerL1FeedEvictionHandler: vi.fn(),
  evictAdFromL1FeedCaches: vi.fn(),
}));

vi.mock("@/lib/clickhouse", () => ({
  getCampaignDeliveryCounts: vi.fn(async () => ({})),
  streamImpressionsToClickHouse: vi.fn(async () => undefined),
}));

vi.mock("@/lib/webhookDispatcher", () => ({
  dispatchImpressionWebhook: vi.fn(async () => undefined),
}));

vi.mock("@/lib/notifications/milestoneNotifications", () => ({
  checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({
    monetizationNotified: false,
    atwNotified: false,
  })),
  clearMonetizationUnlockDedup: vi.fn(async () => undefined),
  parseNumericAtwLevel: vi.fn(() => 1),
  snapshotUserLevelsByEmails: vi.fn(async () => new Map()),
  notifyUpgradedUsersFromLevelMap: vi.fn(async () => undefined),
}));

vi.mock("@/lib/services/cleanupService", () => ({
  cleanupExpiredApprovedCampaigns: vi.fn(async () => undefined),
}));

vi.mock("@/lib/services/cronOrchestrator", () => ({
  triggerSelfHealingJobsIfDue: vi.fn(async () => undefined),
}));

vi.mock("@/lib/affiliateEngine", () => ({
  flushPendingAffiliateYield: vi.fn(async () => undefined),
}));

vi.mock("@/lib/feed/publisherProfiles", () => ({
  hydratePublisherProfiles: vi.fn(async () => undefined),
  sanitizePublicFeedItems: vi.fn((items: unknown[], profiles: Record<string, unknown>) => ({
    items,
    profiles,
  })),
}));

vi.mock("@/lib/admin/adminUsersQueryHandlers", () => ({
  handleGetUserDetails: mockHandleGetUserDetails,
  handleGetUsersList: mockHandleGetUsersList,
  handleGetStats: vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })),
}));

vi.mock("@/lib/admin/adminAgentsQueryHandlers", () => ({
  handleGetAgentsList: vi.fn(),
  handleGetFollowersList: vi.fn(),
  handleGetAffiliatesList: vi.fn(),
}));

// Helper to create a chainable Supabase mock query builder
function makeQueryBuilder(resolved: { data?: unknown; error?: unknown; count?: number | null }) {
  const result = {
    data: resolved.data ?? null,
    error: resolved.error ?? null,
    count: resolved.count ?? null,
  };
  const builder: Record<string, unknown> = {};
  const chainMethods = [
    "select",
    "eq",
    "neq",
    "is",
    "in",
    "gte",
    "gt",
    "lte",
    "lt",
    "or",
    "ilike",
    "order",
    "limit",
    "range",
    "update",
    "insert",
    "delete",
  ];
  for (const m of chainMethods) {
    builder[m] = vi.fn(() => builder);
  }
  builder.maybeSingle = vi.fn(async () => result);
  builder.single = vi.fn(async () => result);
  builder.then = (onFulfilled: (val: typeof result) => unknown, onRejected?: (err: unknown) => unknown) =>
    Promise.resolve(result).then(onFulfilled, onRejected);
  return builder;
}

const ROOT = process.cwd();
function readProjectFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function signFeedToken(adId: string, email: string, servedAt: number): string {
  const secret = process.env.EARN_TOKEN_SECRET || process.env.AUTH0_SECRET || "test-metrics-hmac-secret";
  return crypto
    .createHmac("sha256", secret)
    .update(`${adId}:${email.toLowerCase().trim()}:${servedAt}`)
    .digest("hex");
}

describe("Metrics, Seen, Clicks, Live Redis Overlays & Anti-Flicker Regression Suite", () => {
  const originalEarnSecret = process.env.EARN_TOKEN_SECRET;
  const originalAuth0Secret = process.env.AUTH0_SECRET;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    redisStore.clear();
    redisHashes.clear();
    process.env.EARN_TOKEN_SECRET = "test-metrics-hmac-secret";
    process.env.AUTH0_SECRET = "test-metrics-hmac-secret";
    mockGetAuthenticatedEmail.mockResolvedValue("advertiser@paayh.com");
    mockVerifyAdminUser.mockResolvedValue({ email: "admin@paayh.com", role: "admin" });
    mockGetCachedUserCampaigns.mockResolvedValue(null);
    mockGetCachedUserCampaignAnalytics.mockResolvedValue(null);
    mockGetCachedHighlights.mockResolvedValue(null);
    mockGetCachedProfile.mockResolvedValue(null);
    mockSupabaseAdmin.rpc.mockResolvedValue({ data: null, error: null });
    mockSupabaseReadOnly.rpc.mockResolvedValue({ data: null, error: null });
    mockSupabaseAdmin.from.mockImplementation(() => makeQueryBuilder({ data: null }));
    mockSupabaseReadOnly.from.mockImplementation(() => makeQueryBuilder({ data: null }));
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalEarnSecret === undefined) delete process.env.EARN_TOKEN_SECRET;
    else process.env.EARN_TOKEN_SECRET = originalEarnSecret;
    if (originalAuth0Secret === undefined) delete process.env.AUTH0_SECRET;
    else process.env.AUTH0_SECRET = originalAuth0Secret;
    globalThis.fetch = originalFetch;
  });

  // ── 1. SQL Migration Contract Verification ─────────────────────────────────
  describe("1. Canonical SQL Migration (20261129050000_metrics_seen_clicks_consistency.sql)", () => {
    const sql = readProjectFile("supabase/migrations/20261129050000_metrics_seen_clicks_consistency.sql");

    it("ensures all 9 canonical click columns across all 4 ad tables and impression_count on highlight tables", () => {
      for (const table of ["'adds'", "'addsactive'", "'completed_ads'", "'addscompleted'"]) {
        expect(sql).toContain(table);
      }
      for (const col of [
        "'clicks_phone'",
        "'clicks_whatsapp'",
        "'clicks_website'",
        "'clicks_email'",
        "'clicks_product_cta'",
        "'clicks_ios'",
        "'clicks_android'",
        "'clicks_watch_now'",
        "'clicks_read_more'",
      ]) {
        expect(sql).toContain(col);
      }
      expect(sql).toContain("ALTER TABLE IF EXISTS public.news");
      expect(sql).toContain("ALTER TABLE IF EXISTS public.newsactive");
      expect(sql).toContain("ADD COLUMN IF NOT EXISTS impression_count INT NOT NULL DEFAULT 0");
    });

    it("defines atomic increment_ad_clicks_bulk, archive_completed_ad preserving clicks_*, additive increment_ad_impressions_bulk, record_ad_seen, and increment_highlight_impressions_bulk", () => {
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.increment_ad_clicks_bulk(");
      expect(sql).toContain("'product_cta', 'card'");
      expect(sql).toContain("PERFORM public.increment_ad_clicks_bulk(p_ad_id, p_click_type, 1);");
      expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.increment_ad_clicks_bulk(UUID, TEXT, INT) TO service_role;");

      // archive_completed_ad preserves all 9 click cols + impression_count + fraud_intercepted_count
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.archive_completed_ad(p_ad_id UUID)");
      expect(sql).toContain("clicks_phone = GREATEST(COALESCE(public.completed_ads.clicks_phone, 0), COALESCE(EXCLUDED.clicks_phone, 0))");
      expect(sql).toContain("clicks_read_more = GREATEST(COALESCE(public.completed_ads.clicks_read_more, 0), COALESCE(EXCLUDED.clicks_read_more, 0))");
      expect(sql).toContain("fraud_intercepted_count = GREATEST(COALESCE(public.completed_ads.fraud_intercepted_count, 0), COALESCE(EXCLUDED.fraud_intercepted_count, 0))");

      // increment_ad_impressions_bulk uses additive GREATEST so direct earn claims & bulk flushes never mask each other
      expect(sql).toContain("impression_count = GREATEST(COALESCE(a.impression_count, 0) + v_safe_delta, v_shard_total)::INT");

      // record_user_ad_impression_atomic maintains UTC today_view_count & record_ad_seen calls both RPCs
      expect(sql).toContain("today_view_count = CASE");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.record_ad_seen(");
      expect(sql).toContain("PERFORM public.record_user_ad_impression_atomic(p_ad_id, v_email_clean);");
      expect(sql).toContain("FROM public.increment_ad_impressions_bulk(p_ad_id, 1, NULL)");

      // Highlight impressions bulk RPC
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.increment_highlight_impressions_bulk(");
      expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.increment_highlight_impressions_bulk(UUID, INT) TO service_role;");
    });
  });

  // ── 2. Buffer Engines, Mid-Flush In-Flight Preservation & Analytics ────────
  describe("2. Buffer Overlays, Mid-Flush L1 Preservation, Fraud Telemetry, ATW & Analytics", () => {
    it("overlayPendingCampaignMetrics overlays impressions, all 9 clicks, fraud, and canonical derived fields", async () => {
      const { overlayPendingCampaignMetrics, bufferAdImpression, bufferAdClick } = await import(
        "@/lib/impressionBuffer"
      );

      const adId = "11111111-1111-4111-8111-111111111111";
      await bufferAdImpression(adId, 15);
      await bufferAdClick(adId, "phone");
      await bufferAdClick(adId, "whatsapp");
      await bufferAdClick(adId, "email");
      await bufferAdClick(adId, "website");
      await bufferAdClick(adId, "product_cta");
      await bufferAdClick(adId, "ios");
      await bufferAdClick(adId, "android");
      await bufferAdClick(adId, "watch_now");
      await bufferAdClick(adId, "read_more");

      // Add pending fraud count directly in Redis fraud hash
      redisHashes.set("fraud:{intercepted}:buffer:v1", new Map([[adId, "4"]]));

      const todayUtc = new Date().toISOString().slice(0, 10);
      const [overlaid] = await overlayPendingCampaignMetrics<Record<string, unknown>>(
        [
          {
            id: adId,
            impressions: 100,
            impression_count: 25,
            daily_impression_count: 99,
            last_reset_date: "2020-01-01",
            clicks_phone: 1,
            total_cost: 1000,
            boosted_amount: 500,
            fraud_intercepted_count: 2,
          },
        ],
        { todayUtc }
      );

      expect(overlaid.impression_count).toBe(40);
      expect(overlaid.seen).toBe(40);
      // Stale daily_impression_count normalized to 0 before adding today's +15 delta
      expect(overlaid.daily_impression_count).toBe(15);
      expect(overlaid.clicks_phone).toBe(2);
      expect(overlaid.clicks_whatsapp).toBe(1);
      expect(overlaid.clicks_email).toBe(1);
      expect(overlaid.clicks_website).toBe(1);
      expect(overlaid.clicks_product_cta).toBe(1);
      expect(overlaid.clicks_ios).toBe(1);
      expect(overlaid.clicks_android).toBe(1);
      expect(overlaid.clicks_watch_now).toBe(1);
      expect(overlaid.clicks_read_more).toBe(1);
      expect(overlaid.total_clicks).toBe(10);
      expect(overlaid.ctr).toBe(25); // 10 / 40 * 100
      expect(overlaid.remaining_impressions).toBe(60);
      expect(overlaid.progress_percent).toBe(40);
      expect(overlaid.total_spend).toBe(1500);
      expect(overlaid.effective_cpc).toBe(150);
      expect(overlaid.fraud_intercepted_count).toBe(6);
    });

    it("preserves L1 in-flight fraud & ATW deltas mid-flush so concurrent dashboard reads never jump backward", async () => {
      const { flushPendingFraudIntercepted, getPendingFraudInterceptedDeltas, getGlobalPendingFraudInterceptedTotal } =
        await import("@/lib/security/fraudTelemetry");
      const { flushAtwScoreBufferToDB, getPendingAtwScoreDelta, getPendingAtwScoreDeltas } = await import(
        "@/lib/atwBuffer"
      );

      const adId = "22222222-2222-4222-8222-222222222222";
      redisHashes.set("fraud:{intercepted}:buffer:v1", new Map([[adId, "7"]]));

      let releaseFraudRpc!: () => void;
      const fraudRpcGate = new Promise<void>((resolve) => {
        releaseFraudRpc = resolve;
      });

      mockSupabaseAdmin.rpc.mockImplementation(async (fn?: string) => {
        if (fn === "increment_ad_fraud_intercepted_atomic") {
          await fraudRpcGate;
          return { data: { success: true }, error: null };
        }
        return { data: null, error: null };
      });

      const flushFraudPromise = flushPendingFraudIntercepted();
      // Give microtasks a tick so Redis RENAME ran and RPC is mid-flight
      await new Promise((r) => setTimeout(r, 10));

      // Main Redis hash was renamed to processing key, yet pending readers MUST still observe +7 via L1 in-flight!
      expect(redisHashes.has("fraud:{intercepted}:buffer:v1")).toBe(false);
      const midFlushDeltas = await getPendingFraudInterceptedDeltas([adId]);
      const midFlushGlobal = await getGlobalPendingFraudInterceptedTotal();
      expect(midFlushDeltas[adId]).toBe(7);
      expect(midFlushGlobal).toBe(7);

      releaseFraudRpc();
      const flushedFraud = await flushFraudPromise;
      expect(flushedFraud).toBe(7);
      expect((await getPendingFraudInterceptedDeltas([adId]))[adId] ?? 0).toBe(0);

      // Now test ATW mid-flush L1 preservation
      redisHashes.set("buffer:{atw_score_deltas}", new Map([["earner@paayh.com", "0.25"]]));
      let releaseAtwRpc!: () => void;
      const atwRpcGate = new Promise<void>((resolve) => {
        releaseAtwRpc = resolve;
      });
      mockSupabaseAdmin.rpc.mockImplementation(async (fn?: string) => {
        if (fn === "bulk_apply_atw_deltas") {
          await atwRpcGate;
          return { data: null, error: null };
        }
        return { data: null, error: null };
      });

      const flushAtwPromise = flushAtwScoreBufferToDB();
      await new Promise((r) => setTimeout(r, 10));

      expect(redisHashes.has("buffer:{atw_score_deltas}")).toBe(false);
      expect(await getPendingAtwScoreDelta("earner@paayh.com")).toBe(0.25);
      expect((await getPendingAtwScoreDeltas(["earner@paayh.com"]))["earner@paayh.com"]).toBe(0.25);

      releaseAtwRpc();
      const atwRes = await flushAtwPromise;
      expect(atwRes.flushedUsers).toBe(1);
      expect(await getPendingAtwScoreDelta("earner@paayh.com")).toBe(0);
    });

    it("overlayPendingHighlightMetrics and getGlobalPendingMetricsTotals aggregate highlight & campaign buffers accurately", async () => {
      const {
        bufferAdImpression,
        bufferAdClick,
        bufferHighlightImpression,
        overlayPendingHighlightMetrics,
        getGlobalPendingMetricsTotals,
      } = await import("@/lib/impressionBuffer");

      await bufferAdImpression("ad-g1", 10);
      await bufferAdImpression("ad-g2", 5);
      await bufferAdClick("ad-g1", "whatsapp");
      await bufferAdClick("ad-g2", "phone");
      await bufferHighlightImpression("hl-g1", 6);

      const [overlaidHl] = await overlayPendingHighlightMetrics([
        { id: "hl-g1", impression_count: 14, views: 14 },
      ]);
      expect(overlaidHl.impression_count).toBe(20);
      expect(overlaidHl.views).toBe(20);

      const globals = await getGlobalPendingMetricsTotals();
      expect(globals.pendingImpressions).toBe(15);
      expect(globals.pendingClicks).toBe(2);
      expect(globals.pendingClicksByType.whatsapp).toBe(1);
      expect(globals.pendingClicksByType.phone).toBe(1);
      expect(globals.pendingHighlightImpressions).toBe(6);
    });

    it("buildCampaignAnalyticsPayload deduplicates mirrored active+queue ads so totals are never double-counted", async () => {
      const { buildCampaignAnalyticsPayload } = await import("@/lib/ads/campaignAnalytics");

      const sharedAdId = "33333333-3333-4333-8333-333333333333";
      const todayUtc = new Date().toISOString().slice(0, 10);
      const mockSb = {
        from: vi.fn(() => makeQueryBuilder({ data: [] })),
      };

      const { analyticsSummary, analyticsSeries } = await buildCampaignAnalyticsPayload({
        supabase: mockSb,
        adIds: [sharedAdId],
        adsActive: [
          {
            id: sharedAdId,
            impression_count: 50,
            daily_impression_count: 20,
            last_reset_date: todayUtc,
            clicks_phone: 5,
            total_cost: 500,
            boosted_amount: 100,
          },
        ],
        adsQueue: [
          {
            id: sharedAdId,
            impression_count: 50,
            daily_impression_count: 20,
            last_reset_date: todayUtc,
            clicks_phone: 5,
            total_cost: 500,
            boosted_amount: 100,
          },
        ],
      });

      // Must count the mirrored ad ONCE, not twice
      expect(analyticsSummary.totalViews).toBe(50);
      expect(analyticsSummary.totalClicks).toBe(5);
      expect(analyticsSummary.totalSpend).toBe(600);
      expect(analyticsSummary.avgCtr).toBe(10);
      expect(analyticsSummary.effectiveCpc).toBe(120);

      const todayBucket = analyticsSeries.find((p) => p.date === todayUtc);
      expect(todayBucket?.views).toBeGreaterThanOrEqual(20);
      // Rec #9: unrecorded lifetime clicks are never fabricated/smeared onto todayUtc without ad_daily_stats rows or pending deltas
      expect(todayBucket?.clicks).toBe(0);
    });
  });

  // ── 3. Next.js API Routes: Live Overlays, No-Store, Weak ETag, Seen & Clicks
  describe("3. Live Overlay, No-Store & Weak ETag (304) Across Advertiser, Monetize, Highlight & Admin APIs", () => {
    it("GET /api/campaigns re-overlays live Redis metrics on cache HIT without double-counting and supports weak ETag 304", async () => {
      const { GET } = await import("@/app/api/campaigns/route");
      const { bufferAdImpression, bufferAdClick, bufferHighlightImpression } = await import(
        "@/lib/impressionBuffer"
      );

      const adId = "44444444-4444-4444-8444-444444444444";
      const hlId = "55555555-5555-4555-8555-555555555555";
      await bufferAdImpression(adId, 8);
      await bufferAdClick(adId, "whatsapp");
      await bufferHighlightImpression(hlId, 3);
      redisHashes.set("fraud:{intercepted}:buffer:v1", new Map([[adId, "2"]]));

      mockGetCachedUserCampaigns.mockResolvedValue({
        __rawCampaignCacheV2: true,
        base: {
          adsQueue: [],
          adsActive: [
            {
              id: adId,
              impressions: 200,
              impression_count: 12,
              clicks_whatsapp: 1,
              total_cost: 400,
              fraud_intercepted_count: 1,
            },
          ],
          highlightsQueue: [],
          highlightsActive: [{ id: hlId, impression_count: 7 }],
          ratedAdIds: [],
          reportsMap: {},
          dismissalsMap: {},
          advertiserBlockCount: 0,
          adIds: [adId],
        },
      });
      mockSupabaseReadOnly.from.mockImplementation(() => makeQueryBuilder({ data: [] }));

      const req1 = new NextRequest("http://localhost:3000/api/campaigns");
      const res1 = await GET(req1);
      expect(res1.status).toBe(200);
      expect(res1.headers.get("cache-control")).toContain("no-store");
      const etag = res1.headers.get("etag");
      expect(etag).toMatch(/^W\/"[a-f0-9]+"$/);

      const body1 = await res1.json();
      expect(body1.adsActive[0].impression_count).toBe(20);
      expect(body1.adsActive[0].seen).toBe(20);
      expect(body1.adsActive[0].clicks_whatsapp).toBe(2);
      expect(body1.adsActive[0].total_clicks).toBe(2);
      expect(body1.adsActive[0].fraud_intercepted_count).toBe(3);
      expect(body1.highlightsActive[0].impression_count).toBe(10);
      expect(body1.highlightsActive[0].views).toBe(10);

      // Matching If-None-Match yields 304 Not Modified
      const req2 = new NextRequest("http://localhost:3000/api/campaigns", {
        headers: { "if-none-match": etag! },
      });
      const res2 = await GET(req2);
      expect(res2.status).toBe(304);
      expect(res2.headers.get("cache-control")).toContain("no-store");
    });

    it("GET /api/campaigns/details and GET /api/campaigns/analytics overlay pending Redis deltas with no-store", async () => {
      const { GET: getDetails } = await import("@/app/api/campaigns/details/route");
      const { GET: getAnalytics } = await import("@/app/api/campaigns/analytics/route");
      const { bufferAdImpression, bufferAdClick } = await import("@/lib/impressionBuffer");

      const adId = "66666666-6666-4666-8666-666666666666";
      await bufferAdImpression(adId, 4);
      await bufferAdClick(adId, "email");
      redisHashes.set("fraud:{intercepted}:buffer:v1", new Map([[adId, "3"]]));

      mockSupabaseAdmin.from.mockImplementation((table: string) => {
        if (table === "adds") return makeQueryBuilder({ data: null });
        if (table === "addsactive") {
          return makeQueryBuilder({
            data: {
              id: adId,
              user_email: "advertiser@paayh.com",
              impressions: 100,
              impression_count: 10,
              clicks_email: 2,
              fraud_intercepted_count: 1,
              total_cost: 500,
            },
          });
        }
        return makeQueryBuilder({ data: null });
      });

      const detailRes = await getDetails(new NextRequest(`http://localhost:3000/api/campaigns/details?id=${adId}`));
      expect(detailRes.status).toBe(200);
      expect(detailRes.headers.get("cache-control")).toContain("no-store");
      const detailJson = await detailRes.json();
      expect(detailJson.ad.impression_count).toBe(14);
      expect(detailJson.ad.seen).toBe(14);
      expect(detailJson.ad.clicks_email).toBe(3);
      expect(detailJson.ad.total_clicks).toBe(3);
      expect(detailJson.ad.fraud_intercepted_count).toBe(4);

      // Analytics cache HIT still overlays live pending fraud deltas
      mockGetCachedUserCampaignAnalytics.mockResolvedValue({
        success: true,
        reportsMap: {},
        dismissalsMap: {},
        advertiserBlockCount: 0,
        fraudInterceptedMap: { [adId]: 1 },
      });
      const analyticsRes = await getAnalytics(new NextRequest("http://localhost:3000/api/campaigns/analytics"));
      expect(analyticsRes.status).toBe(200);
      expect(analyticsRes.headers.get("cache-control")).toContain("no-store");
      const analyticsJson = await analyticsRes.json();
      expect(analyticsJson.fraudInterceptedMap[adId]).toBe(4);
    });

    it("GET /api/monetize overlays pending ATW score delta, exposes canonical fields, enforces no-store & 304 ETag", async () => {
      const { GET } = await import("@/app/api/monetize/route");

      mockGetAuthenticatedEmail.mockResolvedValue("earner@paayh.com");
      redisStore.set(
        "monetize:status:v2:earner@paayh.com",
        JSON.stringify({
          success: true,
          isMonetized: false,
          hasCancelled: false,
          clicksCount: 480,
          atwTier: "ATW1",
          attentionWorthScore: 0.1,
          balance: 0,
          daysInactive: 0,
        })
      );
      redisStore.set("user:live_clicks:v2:earner@paayh.com", "485");
      // Pending +0.05 ATW score delta => +25 rating bonus clicks => 485 + 25 = 510 effectiveClicks => monetized!
      redisHashes.set("buffer:{atw_score_deltas}", new Map([["earner@paayh.com", "0.05"]]));

      const res1 = await GET(new NextRequest("http://localhost:3000/api/monetize"));
      expect(res1.status).toBe(200);
      expect(res1.headers.get("cache-control")).toContain("no-store");
      const etag = res1.headers.get("etag");
      expect(etag).toMatch(/^W\/"[a-f0-9]+"$/);

      const json = await res1.json();
      expect(json.clicksCount).toBe(485);
      expect(json.clicks).toBe(485);
      expect(json.attentionWorthScore).toBe(0.15);
      expect(json.ratingBonusClicks).toBe(25);
      expect(json.effectiveClicks).toBe(510);
      expect(json.isMonetized).toBe(true);
      expect(json.monetized).toBe(true);
      expect(json.requiredClicks).toBe(500);
      expect(json.progressPercent).toBe(json.clicksPercent);

      const res304 = await GET(
        new NextRequest("http://localhost:3000/api/monetize", {
          headers: { "if-none-match": etag! },
        })
      );
      expect(res304.status).toBe(304);
      expect(res304.headers.get("cache-control")).toContain("no-store");
    });

    it("POST /api/highlights/impression deduplicates within 15s and GET /api/highlights overlays live impression counts", async () => {
      const { POST: postHlImp } = await import("@/app/api/highlights/impression/route");
      const { GET: getHighlights } = await import("@/app/api/highlights/route");

      const hlId = "77777777-7777-4777-8777-777777777777";
      mockGetAuthenticatedEmail.mockResolvedValue("viewer-hl@paayh.com");
      mockSupabaseReadOnly.from.mockImplementation(() => makeQueryBuilder({ data: { impression_count: 10 } }));

      const prevSecret = process.env.EARN_TOKEN_SECRET;
      process.env.EARN_TOKEN_SECRET = prevSecret || "test-hl-imp-secret-32-chars-minimum!";
      const { signHighlightImpressionToken } = await import(
        "@/lib/highlights/highlightImpressionToken"
      );
      const hlImpToken = signHighlightImpressionToken(hlId, "viewer-hl@paayh.com");

      const reqA = new NextRequest("http://localhost:3000/api/highlights/impression", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ highlightId: hlId, impressionToken: hlImpToken }),
      });
      const resA = await postHlImp(reqA);
      expect(resA.status).toBe(200);
      expect(resA.headers.get("cache-control")).toContain("no-store");
      const bodyA = await resA.json();
      expect(bodyA.success).toBe(true);
      expect(bodyA.duplicate).toBeUndefined();
      expect(bodyA.impressionCount).toBe(11);
      expect(bodyA.views).toBe(11);

      // Immediate second call within 15s dedup window must not double-count
      const reqB = new NextRequest("http://localhost:3000/api/highlights/impression", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ highlightId: hlId, impressionToken: hlImpToken }),
      });
      const resB = await postHlImp(reqB);
      if (prevSecret === undefined) delete process.env.EARN_TOKEN_SECRET;
      else process.env.EARN_TOKEN_SECRET = prevSecret;
      const bodyB = await resB.json();
      expect(bodyB.duplicate).toBe(true);
      expect(bodyB.impressionCount).toBe(11);

      // GET /api/highlights cache HIT overlays the buffered +1 onto DB base 10 -> 11
      mockGetCachedHighlights.mockResolvedValue([
        {
          id: hlId,
          title: "Live Highlight",
          content: "Test",
          created_at: new Date().toISOString(),
          campaign_days: 5,
          impression_count: 10,
          views: 10,
        },
      ]);
      const getRes = await getHighlights(new NextRequest("http://localhost:3000/api/highlights?interests=Tech"));
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("cache-control")).toContain("no-store");
      const getJson = await getRes.json();
      expect(getJson.highlights[0].impression_count).toBe(11);
      expect(getJson.highlights[0].views).toBe(11);
    });

    it("POST /api/seen rejects forged tokens with 403 FRAUD_INTERCEPTED and records fraud telemetry", async () => {
      const { POST } = await import("@/app/api/seen/route");

      const adId = "88888888-8888-4888-8888-888888888888";
      mockGetAuthenticatedEmail.mockResolvedValue("bot-viewer@paayh.com");
      // Prevent immediate flush lock acquisition so delta stays inspectable in Redis fraud hash
      redisStore.set("lock:fraud:intercepted:flush:v1", "1");

      const req = new NextRequest("http://localhost:3000/api/seen", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          adId,
          token: "0000000000000000000000000000000000000000000000000000000000000000",
          servedAt: Date.now(),
        }),
      });
      const res = await POST(req);
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe("FRAUD_INTERCEPTED");
      expect(body.intercepted).toBe(true);
      expect(redisHashes.get("fraud:{intercepted}:buffer:v1")?.get(adId)).toBe("1");
    });

    it("POST /api/campaigns/click maps all CTA channels including 'card', accepts 24h recently-completed ads without double progress, and blocks disallowed CTAs", async () => {
      const { POST } = await import("@/app/api/campaigns/click/route");

      const viewerEmail = "clicker@paayh.com";
      mockGetAuthenticatedEmail.mockResolvedValue(viewerEmail);
      const servedAt = Date.now() - 2000;

      // Case A: Active business ad with 'card' CTA -> maps to 'product_cta'
      const activeAdId = "99999999-9999-4999-8999-999999999999";
      const activeToken = signFeedToken(activeAdId, viewerEmail, servedAt);

      mockSupabaseAdmin.from.mockImplementation((table: string) => {
        if (table === "addsactive") {
          return makeQueryBuilder({
            data: {
              id: activeAdId,
              ad_type: "business",
              user_email: "brand@paayh.com",
              is_paused: false,
              completed_at: null,
              is_admin_post: false,
              impressions: 500,
              impression_count: 10,
              user_frequency_cap: 1,
            },
          });
        }
        if (table === "users") {
          return makeQueryBuilder({
            data: {
              id: "user-1",
              monetization_clicks: 10,
              monetized: "false",
              has_cancelled_monetization: false,
              atw_tier: "ATW1",
              attention_worth_score: 0.1,
            },
          });
        }
        return makeQueryBuilder({ data: null });
      });
      mockSupabaseAdmin.rpc.mockImplementation(async (fn?: string) => {
        if (fn === "increment_user_click_progress") {
          return { data: [{ new_click_count: 11, is_now_monetized: false }], error: null };
        }
        if (fn === "increment_ad_impressions_bulk") {
          return { data: [{ new_impression_count: 11, target_impressions: 500, is_exhausted: false }], error: null };
        }
        return { data: { success: true }, error: null };
      });

      const validClickTelemetry = [
        { x: 120, y: 340, t: 0, p: 0.5, mode: "tap" },
        { x: 122, y: 341, t: 85, p: 0.52, mode: "tap" },
      ];
      const resCard = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            adId: activeAdId,
            clickType: "card",
            token: activeToken,
            servedAt,
            telemetry: validClickTelemetry,
          }),
        })
      );
      expect(resCard.status).toBe(200);
      expect(resCard.headers.get("cache-control")).toContain("no-store");
      const cardJson = await resCard.json();
      expect(cardJson.success).toBe(true);
      expect(cardJson.clickType).toBe("product_cta");
      expect(cardJson.seen).toBe(cardJson.impressionCount);

      // Case B: Recently completed ad (< 24h) still records CTA click without double-crediting monetization progress
      const completedAdId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const completedToken = signFeedToken(completedAdId, viewerEmail, servedAt);
      mockSupabaseAdmin.from.mockImplementation((table: string) => {
        if (table === "addsactive") return makeQueryBuilder({ data: null });
        if (table === "completed_ads") {
          return makeQueryBuilder({
            data: {
              id: completedAdId,
              ad_type: "business",
              user_email: "brand@paayh.com",
              completed_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
              impressions: 100,
              impression_count: 100,
            },
          });
        }
        return makeQueryBuilder({ data: null });
      });
      mockSupabaseAdmin.rpc.mockClear();

      const resCompleted = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            adId: completedAdId,
            clickType: "whatsapp",
            token: completedToken,
            servedAt,
            telemetry: validClickTelemetry,
          }),
        })
      );
      expect(resCompleted.status).toBe(200);
      const completedJson = await resCompleted.json();
      expect(completedJson.success).toBe(true);
      expect(completedJson.clickType).toBe("whatsapp");
      expect(completedJson.clicksCount).toBeUndefined();
      // Must NOT call increment_user_click_progress for already-completed ads
      expect(
        mockSupabaseAdmin.rpc.mock.calls.some((c: unknown[]) => c[0] === "increment_user_click_progress")
      ).toBe(false);

      // Case C: Disallowed CTA on `individual` ad ('website') -> 403 FRAUD_INTERCEPTED + fraud recorded
      const indivAdId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      const indivToken = signFeedToken(indivAdId, viewerEmail, servedAt);
      redisStore.set("lock:fraud:intercepted:flush:v1", "1");
      mockSupabaseAdmin.from.mockImplementation((table: string) => {
        if (table === "addsactive") {
          return makeQueryBuilder({
            data: {
              id: indivAdId,
              ad_type: "individual",
              user_email: "brand@paayh.com",
              is_paused: false,
              completed_at: null,
              impressions: 100,
              impression_count: 5,
            },
          });
        }
        return makeQueryBuilder({ data: null });
      });

      const resBlocked = await POST(
        new NextRequest("http://localhost:3000/api/campaigns/click", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            adId: indivAdId,
            clickType: "website",
            token: indivToken,
            servedAt,
            telemetry: validClickTelemetry,
          }),
        })
      );
      expect(resBlocked.status).toBe(403);
      const blockedJson = await resBlocked.json();
      expect(blockedJson.code).toBe("FRAUD_INTERCEPTED");
      expect(redisHashes.get("fraud:{intercepted}:buffer:v1")?.get(indivAdId)).toBe("1");
    });

    it("Admin APIs (/api/admin/stats, /campaigns, /ad-details, /users) overlay live Redis metrics & return Cache-Control: no-store", async () => {
      const { GET: getAdminStats } = await import("@/app/api/admin/stats/route");
      const { GET: getAdminCampaigns } = await import("@/app/api/admin/campaigns/route");
      const { GET: getAdminAdDetails } = await import("@/app/api/admin/ad-details/route");
      const { GET: getAdminUsers } = await import("@/app/api/admin/users/route");
      const { bufferAdImpression, bufferAdClick, bufferHighlightImpression } = await import(
        "@/lib/impressionBuffer"
      );

      const adId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
      const hlId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      await bufferAdImpression(adId, 10);
      await bufferAdClick(adId, "phone");
      await bufferAdClick(adId, "whatsapp");
      await bufferHighlightImpression(hlId, 5);
      redisHashes.set("fraud:{intercepted}:buffer:v1", new Map([[adId, "3"]]));
      redisHashes.set("buffer:{atw_score_deltas}", new Map([["creator@paayh.com", "0.2"]]));

      // 1) /api/admin/stats cache HIT overlays live global pending impressions, clicks, fraud, and true CTR
      redisStore.set(
        "admin:overview:stats:v2",
        JSON.stringify({
          totalUsers: 100,
          monetizedUsers: 20,
          totalViews: 90,
          totalSeen: 90,
          totalCtaClicks: 8,
          totalClicks: 8,
          totalFraudIntercepted: 4,
          totalAdSpend: 12000,
        })
      );
      const statsRes = await getAdminStats(new NextRequest("http://localhost:3000/api/admin/stats"));
      expect(statsRes.status).toBe(200);
      expect(statsRes.headers.get("cache-control")).toContain("no-store");
      const statsJson = await statsRes.json();
      expect(statsJson.totalViews).toBe(100); // 90 + 10
      expect(statsJson.totalSeen).toBe(100);
      expect(statsJson.totalCtaClicks).toBe(10); // 8 + 2
      expect(statsJson.totalClicks).toBe(10);
      expect(statsJson.ctr).toBe(10); // 10 / 100 * 100
      expect(statsJson.clickRate).toBe(10);
      expect(statsJson.totalFraudIntercepted).toBe(7); // 4 + 3
      expect(statsJson.pendingHighlightImpressions).toBe(5);

      // 2) /api/admin/campaigns cache HIT overlays live ad & highlight metrics
      redisStore.set(
        "admin:campaigns:active-ads:0:10::",
        JSON.stringify({
          success: true,
          tab: "active-ads",
          data: [{ id: adId, impressions: 100, impression_count: 15, clicks_phone: 1, fraud_intercepted_count: 2 }],
          count: 1,
        })
      );
      const campRes = await getAdminCampaigns(
        new NextRequest("http://localhost:3000/api/admin/campaigns?tab=active-ads&page=0&limit=10")
      );
      expect(campRes.status).toBe(200);
      expect(campRes.headers.get("cache-control")).toContain("no-store");
      const campJson = await campRes.json();
      expect(campJson.data[0].impression_count).toBe(25);
      expect(campJson.data[0].seen).toBe(25);
      expect(campJson.data[0].clicks_phone).toBe(2);
      expect(campJson.data[0].clicks_whatsapp).toBe(1);
      expect(campJson.data[0].total_clicks).toBe(3);
      expect(campJson.data[0].fraud_intercepted_count).toBe(5);

      // 3) /api/admin/ad-details overlays live metrics for inspector modal
      const adDetailsFromImpl = (table: string) => {
        if (table === "addsactive") {
          return makeQueryBuilder({
            data: { id: adId, impressions: 100, impression_count: 15, clicks_phone: 1, fraud_intercepted_count: 2 },
          });
        }
        return makeQueryBuilder({ data: null });
      };
      mockSupabaseAdmin.from.mockImplementation(adDetailsFromImpl);
      mockSupabaseReadOnly.from.mockImplementation(adDetailsFromImpl);
      const inspectRes = await getAdminAdDetails(
        new NextRequest(`http://localhost:3000/api/admin/ad-details?id=${adId}`)
      );
      expect(inspectRes.status).toBe(200);
      expect(inspectRes.headers.get("cache-control")).toContain("no-store");
      const inspectJson = await inspectRes.json();
      expect(inspectJson.ad.seen).toBe(25);
      expect(inspectJson.ad.total_clicks).toBe(3);
      expect(inspectJson.ad.fraud_intercepted_count).toBe(5);

      // 4) /api/admin/users overlays live campaign/highlight/ATW deltas on user_details and list
      mockHandleGetUserDetails.mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            user: { email: "creator@paayh.com", attention_worth_score: 0.5 },
            campaigns: {
              activeAds: [{ id: adId, impression_count: 15, clicks_phone: 1, fraud_intercepted_count: 2 }],
              ads: [],
              activeNews: [{ id: hlId, impression_count: 10 }],
              news: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );
      const userDetailRes = await getAdminUsers(
        new NextRequest("http://localhost:3000/api/admin/users?type=user_details&email=creator@paayh.com")
      );
      expect(userDetailRes.status).toBe(200);
      expect(userDetailRes.headers.get("cache-control")).toContain("no-store");
      const userDetailJson = await userDetailRes.json();
      expect(userDetailJson.user.attention_worth_score).toBe(0.7);
      expect(userDetailJson.user.totalViewsOnAds).toBe(25);
      expect(userDetailJson.user.totalCtaClicksOnAds).toBe(3);
      expect(userDetailJson.user.totalFraudInterceptedOnAds).toBe(5);
      expect(userDetailJson.campaigns.activeNews[0].views).toBe(15);

      mockHandleGetUsersList.mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            users: [{ email: "creator@paayh.com", attention_worth_score: 0.5, totalClicksOnAds: 25 }],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      );
      const usersListRes = await getAdminUsers(new NextRequest("http://localhost:3000/api/admin/users?type=list"));
      expect(usersListRes.status).toBe(200);
      expect(usersListRes.headers.get("cache-control")).toContain("no-store");
      const usersListJson = await usersListRes.json();
      expect(usersListJson.users[0].attention_worth_score).toBe(0.7);
      expect(usersListJson.users[0].totalViewsOnAds).toBe(25);
    });
  });

  // ── 4. Client Monotonic Merging, ETag/304 & Out-of-Order Guards ────────────
  describe("4. Client Anti-Flicker Runtime Behavior (campaignsClient & adminMetricsHelpers)", () => {
    it("mergeMonotonicAdMetrics & mergeMonotonicHighlightMetrics prevent backward counter snapbacks while honoring status/budget changes", async () => {
      const { mergeMonotonicAdMetrics, mergeMonotonicHighlightMetrics } = await import("@/lib/campaignsClient");

      const prevAds = [
        {
          id: "ad-mono-1",
          impressions: 100,
          impression_count: 45,
          seen: 45,
          clicks_phone: 4,
          clicks_whatsapp: 3,
          total_clicks: 7,
          fraud_intercepted_count: 5,
          mutual_adds_count: 2,
          is_paused: false,
          ctr: 15.56,
          remaining_impressions: 55,
          progress_percent: 45,
        },
      ];
      // Stale poll returns lower counters, but authoritative pause status changed to true
      const staleIncoming = [
        {
          id: "ad-mono-1",
          impressions: 100,
          impression_count: 40,
          seen: 40,
          clicks_phone: 2,
          clicks_whatsapp: 1,
          total_clicks: 3,
          fraud_intercepted_count: 2,
          mutual_adds_count: 1,
          is_paused: true,
          ctr: 7.5,
          remaining_impressions: 60,
          progress_percent: 40,
        },
      ];

      const merged = mergeMonotonicAdMetrics(prevAds, staleIncoming);
      expect(merged[0].impression_count).toBe(45);
      expect(merged[0].seen).toBe(45);
      expect(merged[0].clicks_phone).toBe(4);
      expect(merged[0].clicks_whatsapp).toBe(3);
      expect(merged[0].total_clicks).toBe(7);
      expect(merged[0].fraud_intercepted_count).toBe(5);
      expect(merged[0].mutual_adds_count).toBe(2);
      expect(merged[0].is_paused).toBe(true); // Status change honored
      expect(merged[0].remaining_impressions).toBe(55);
      expect(merged[0].progress_percent).toBe(45);

      const mergedHl = mergeMonotonicHighlightMetrics(
        [{ id: "hl-1", impression_count: 30, views: 30, is_paused: false }],
        [{ id: "hl-1", impression_count: 22, views: 22, is_paused: true }]
      );
      expect(mergedHl[0].impression_count).toBe(30);
      expect(mergedHl[0].views).toBe(30);
      expect(mergedHl[0].is_paused).toBe(true);
    });

    it("fetchUserCampaignsShared guards out-of-order responses and handles 304 Not Modified without flicker", async () => {
      const { fetchUserCampaignsShared, clearUserCampaignsCache } = await import("@/lib/campaignsClient");
      const email = `anti-flicker-${Date.now()}@paayh.com`;
      clearUserCampaignsCache(email);

      let resolveSlow!: (resp: Response) => void;
      const slowPromise = new Promise<Response>((r) => {
        resolveSlow = r;
      });

      const fetchMock = vi
        .fn()
        // 1st call: slow non-bypass fetch
        .mockImplementationOnce(() => slowPromise)
        // 2nd call: fast bypassCache fetch with fresher metrics
        .mockImplementationOnce(async () =>
          new Response(
            JSON.stringify({
              adsActive: [{ id: "ad-race", impression_count: 80, seen: 80 }],
              adsQueue: [],
            }),
            { status: 200, headers: { "content-type": "application/json", etag: 'W/"fresh80"' } }
          )
        )
        // 3rd call: 304 Not Modified when sending If-None-Match
        .mockImplementationOnce(async () => new Response(null, { status: 304 }));

      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const reqSlow = fetchUserCampaignsShared(email, false);
      const reqFast = fetchUserCampaignsShared(email, true);
      const fastData = await reqFast;
      expect(fastData.adsActive[0].impression_count).toBe(80);

      // Slow older response arrives AFTER fresher data with stale count 50 — must NOT overwrite 80!
      resolveSlow(
        new Response(
          JSON.stringify({
            adsActive: [{ id: "ad-race", impression_count: 50, seen: 50 }],
            adsQueue: [],
          }),
          { status: 200, headers: { "content-type": "application/json", etag: 'W/"stale50"' } }
        )
      );
      const slowResolved = await reqSlow;
      expect(slowResolved.adsActive[0].impression_count).toBe(80);

      clearUserCampaignsCache(email);
    });

    it("adminMetricsHelpers computes canonical ad & highlight metrics safely including zero-budget/unlimited ads", async () => {
      const {
        getAdSeenCount,
        getAdTargetImpressions,
        getAdTotalClicks,
        getAdClickBreakdown,
        getAdCtr,
        getAdFraudIntercepted,
        getAdTotalSpend,
        getAdEffectiveCpc,
        getHighlightViewsCount,
        getHighlightTotalSpend,
      } = await import("@/components/AdminDashboardClient/adminMetricsHelpers");

      const paidAd = {
        seen: 200,
        impressions: 1000,
        clicks_phone: 10,
        clicks_whatsapp: 15,
        clicks_website: 5,
        fraud_intercepted_count: 9,
        total_cost: 6000,
        boosted_amount: 3000,
      };
      expect(getAdSeenCount(paidAd)).toBe(200);
      expect(getAdTargetImpressions(paidAd)).toBe(1000);
      expect(getAdTotalClicks(paidAd)).toBe(30);
      expect(getAdClickBreakdown(paidAd)).toHaveLength(3);
      expect(getAdCtr(paidAd)).toBe(15);
      expect(getAdFraudIntercepted(paidAd)).toBe(9);
      expect(getAdTotalSpend(paidAd)).toBe(9000);
      expect(getAdEffectiveCpc(paidAd)).toBe(300);

      const adminUnlimitedPost = { is_admin_post: true, impression_count: 50, impressions: 0, total_cost: 999 };
      expect(getAdTargetImpressions(adminUnlimitedPost)).toBe(0);
      expect(getAdTotalSpend(adminUnlimitedPost)).toBe(0);
      expect(getAdEffectiveCpc(adminUnlimitedPost)).toBeNull();

      expect(getHighlightViewsCount({ views: 42 })).toBe(42);
      expect(getHighlightTotalSpend({ bid_price: 1500, campaign_days: 3, boosted_amount: 500 })).toBe(5000);
    });
  });

  // ── 5. Web UI & Edge Function Anti-Flicker / Tracking Source Invariants ────
  describe("5. Web UI Anti-Flicker, Keepalive Tracking & Edge Function Parity Invariants", () => {
    it("AdInteractionHandler reschedules fast-scroll ticks cleanly and resets refs on ad change", () => {
      const src = readProjectFile("components/ui/AdInteractionHandler.tsx");
      expect(src).toContain("scheduleTick(300)");
      expect(src).toContain("sharedInteractionObserversByRoot");
      expect(src).toContain("isAutoSeenTriggered.current = false;");
      expect(src).toContain("hasTakenAction.current = false;");
      expect(src).toContain("isPlatformPostRef.current");
      expect(src).toContain("isOwnerRef.current");
    });

    it("AdCard & HighlightCard use keepalive + sendBeacon fallback and prevent optimistic double-bumps / premature session suppression", () => {
      const adCard = readProjectFile("components/ui/AdCard.tsx");
      expect(adCard).toContain("keepalive: true");
      expect(adCard).toContain("navigator.sendBeacon");
      expect(adCard).toContain("ctaProgressCreditedRef");
      expect(adCard).toContain("Math.max(Number(parsed.clicksCount || 0), data.clicksCount)");

      const hlCard = readProjectFile("components/ui/HighlightCard.tsx");
      expect(hlCard).toContain("new IntersectionObserver(");
      expect(hlCard).toContain("keepalive: true");
      expect(hlCard).toContain("navigator.sendBeacon");
      expect(hlCard).toContain("inFlightHighlightImpressions");
      expect(hlCard).toMatch(/if\s*\(res\.ok\s*\|\|\s*res\.status\s*===\s*429\)\s*\{[\s\S]*?sessionStorage\.setItem\(recordedKey/);
    });

    it("Monetize, MyAds, MyNews, AttentionMarketTicker & AdminDashboardClient enforce silent refresh, sequence/AbortController guards, and monotonic protection", () => {
      const monetize = readProjectFile("components/Monetize/page.tsx");
      expect(monetize).toContain("fetchSeqRef");
      expect(monetize).toContain("abortControllerRef");
      expect(monetize).toContain('"If-None-Match"');
      expect(monetize).toContain("res.status === 304");
      expect(monetize).toContain("attentionScoreRef");
      expect(monetize).toContain("computeAtwTierDetails(");

      const myAds = readProjectFile("components/MyAds/useMyAdsDashboard.ts");
      expect(myAds).toContain("requestSeqRef");
      expect(myAds).toContain("silentInFlightRef");
      expect(myAds).toContain("mergeMonotonicAdMetrics");
      expect(myAds).toContain('document.visibilityState !== "visible"');

      const myNews = readProjectFile("components/MyNews/useMyNewsDashboard.ts");
      expect(myNews).toContain("requestSeqRef");
      expect(myNews).toContain("silentInFlightRef");
      expect(myNews).toContain("mergeMonotonicHighlightMetrics");

      const ticker = readProjectFile("components/Ad/AttentionMarketTicker.tsx");
      expect(ticker).toContain("isEditingBidRef");
      expect(ticker).toContain("fetchSeqRef");
      expect(ticker).toContain("abortRef");
      expect(ticker).toContain('cache: "no-store"');

      const adminState = readProjectFile("components/AdminDashboardClient/useAdminDashboardState.ts");
      expect(adminState).toContain("const [loading, setLoading] = useState(false);");
      expect(adminState).toContain("const [overviewLoaded, setOverviewLoaded] = useState(false);");
      expect(adminState).not.toContain('sessionStorage.getItem("admin_quick_stats")');

      const adminData = readProjectFile("components/AdminDashboardClient/useAdminDataAndSupport.ts");
      expect(adminData).toContain("overviewSeqRef");
      expect(adminData).toContain("overviewAbortRef");
      expect(adminData).toContain("tabSeqRef");
      expect(adminData).toContain("tabAbortRef");
      expect(adminData).toContain('cache: "no-store"');

      const adminOverview = readProjectFile("components/AdminDashboardClient/AdminOverviewTab.tsx");
      expect(adminOverview).toContain("Total Ad Views (Seen)");
      expect(adminOverview).toContain("Fraud Shield Intercepts");
      expect(adminOverview).toContain("stats.totalViews");

      const adminCards = readProjectFile("components/AdminDashboardClient/AdminCampaignCards.tsx");
      expect(adminCards).toContain("targetImpressions > 0 && seenCount >= targetImpressions");
      expect(adminCards).toContain("Fraud Intercepted");
    });

    it("Canonical Supabase Edge Functions preserve all 9 click columns on archival and align seen/click/monetization logic", () => {
      const earnEngage = readProjectFile("supabase/functions/earn-payout/engagementActions.ts");
      expect(earnEngage).toContain("record_ad_seen");
      expect(earnEngage).toContain("computeCampaignBroadeningPlanEdge");

      const campEngage = readProjectFile("supabase/functions/campaigns-action/engagementSeenClick.ts");
      expect(campEngage).toContain("increment_ad_clicks_bulk");
      expect(campEngage).toContain("card");

      const tokenArchive = readProjectFile("supabase/functions/earn-payout/tokenAndArchive.ts");
      expect(tokenArchive).toContain("clicks_phone");
      expect(tokenArchive).toContain("clicks_read_more");

      const monEdge = readProjectFile("supabase/functions/user-action/monetization.ts");
      expect(monEdge).toContain("effectiveClicks");
    });
  });
});
