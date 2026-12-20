import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import {
  buildClientTimeBuckets,
  CLIENT_ATTENTION_UNIT_ORDER,
  CLIENT_METRIC_GUIDES,
  CLIENT_TIMEFRAMES,
  computeClientSeriesStats,
  findClientBucketIndex,
  normalizeClientTimeframe,
  type ClientMetricKey,
} from "../analytics/clientAnalyticsDefs";

// ---------------------------------------------------------------------------
// Mock Infrastructure (DB, Redis, AuthHelper)
// ---------------------------------------------------------------------------
function createQueryBuilder(
  result:
    | { data?: any; error?: any; count?: number | null }
    | (() => Promise<{ data?: any; error?: any; count?: number | null }>)
) {
  const filters: Array<(row: Record<string, any>) => boolean> = [];
  let limitCount: number | null = null;
  let singleMode = false;

  const resolveResult = async () => {
    const raw = typeof result === "function" ? await result() : result;
    if (Array.isArray(raw?.data)) {
      let rows =
        filters.length > 0
          ? raw.data.filter((row: Record<string, any>) => filters.every((fn) => fn(row)))
          : [...raw.data];
      if (limitCount !== null && limitCount >= 0) {
        rows = rows.slice(0, limitCount);
      }
      if (singleMode) {
        return { ...raw, data: rows[0] ?? null };
      }
      return { ...raw, data: rows };
    }
    return raw;
  };

  const builder: any = {
    select: vi.fn(() => builder),
    eq: vi.fn((col: string, val: unknown) => {
      filters.push((row) => row?.[col] === val);
      return builder;
    }),
    in: vi.fn((col: string, vals: unknown[]) => {
      const set = new Set(vals || []);
      filters.push((row) => set.has(row?.[col]));
      return builder;
    }),
    gte: vi.fn((col: string, val: unknown) => {
      filters.push((row) => String(row?.[col] ?? "") >= String(val ?? ""));
      return builder;
    }),
    ilike: vi.fn((col: string, pattern: string) => {
      let rx = "^";
      for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === "\\" && i + 1 < pattern.length) {
          rx += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        } else if (ch === "%") {
          rx += ".*";
        } else if (ch === "_") {
          rx += ".";
        } else {
          rx += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        }
      }
      rx += "$";
      const re = new RegExp(rx, "i");
      filters.push((row) => re.test(String(row?.[col] || "")));
      return builder;
    }),
    order: vi.fn(() => builder),
    limit: vi.fn((n: number) => {
      limitCount = n;
      return builder;
    }),
    maybeSingle: vi.fn(() => {
      singleMode = true;
      return builder;
    }),
    then: (resolve: (val: any) => any, reject?: (err: any) => any) =>
      resolveResult().then(resolve, reject),
  };

  return builder;
}

const mockState = {
  authResult: { email: "listener@paayh.com" } as {
    email: string | null;
    blocked?: {
      state: "active" | "temp_blocked" | "perm_banned" | "deactivated";
      blocked: boolean;
      blockType?: "temporary" | "permanent";
      blockedUntil?: string | null;
      reason?: string | null;
      message?: string;
    };
  },
  redisReady: false,
  redisStore: new Map<string, string>(),
  redisTicks: {} as Record<string, number>,
  summaryRows: [] as Array<Record<string, any>>,
  timeseriesBuckets: [] as Array<Record<string, any>>,
  rpcPrices: [] as Array<Record<string, any>>,
  users: [] as Array<Record<string, any>>,
  payments: [] as Array<Record<string, any>>,
  adImpressions: [] as Array<Record<string, any>>,
  adCtaClicks: [] as Array<Record<string, any>>,
  addsActive: [] as Array<Record<string, any>>,
  completedAds: [] as Array<Record<string, any>>,
  addsCompleted: [] as Array<Record<string, any>>,
  addsPending: [] as Array<Record<string, any>>,
  newsActive: [] as Array<Record<string, any>>,
  newsPending: [] as Array<Record<string, any>>,
  fromSpy: vi.fn(),
  rpcSpy: vi.fn(),
};

vi.mock("@/lib/authHelper", () => ({
  getAuthenticatedEmailWithBlockInfo: vi.fn(async () => mockState.authResult),
}));

vi.mock("@/lib/redis", () => ({
  default: {
    get: vi.fn(async (key: string) => mockState.redisStore.get(key) ?? null),
    set: vi.fn(async (key: string, val: string) => {
      mockState.redisStore.set(key, val);
      return "OK";
    }),
    hgetall: vi.fn(async () => ({})),
  },
  isRedisReady: () => mockState.redisReady,
  isRedisDegradedOrCooldown: () => false,
}));

vi.mock("@/lib/admin/timeseriesBuffer", () => ({
  readLiveRedisTicks: vi.fn(async () => mockState.redisTicks),
}));

const mockDb = {
  from: vi.fn((table: string) => {
    mockState.fromSpy(table);
    switch (table) {
      case "admin_market_summary_rollup":
        return createQueryBuilder({ data: mockState.summaryRows, error: null });
      case "admin_timeseries_buckets":
        return createQueryBuilder({ data: mockState.timeseriesBuckets, error: null });
      case "users":
        return createQueryBuilder({ data: mockState.users, error: null });
      case "payments":
        return createQueryBuilder({ data: mockState.payments, error: null });
      case "ad_impressions":
        return createQueryBuilder({ data: mockState.adImpressions, error: null });
      case "ad_cta_clicks":
        return createQueryBuilder({ data: mockState.adCtaClicks, error: null });
      case "addsactive":
        return createQueryBuilder({ data: mockState.addsActive, error: null });
      case "completed_ads":
        return createQueryBuilder({ data: mockState.completedAds, error: null });
      case "addscompleted":
        return createQueryBuilder({ data: mockState.addsCompleted, error: null });
      case "adds":
        return createQueryBuilder({ data: mockState.addsPending, error: null });
      case "newsactive":
        return createQueryBuilder({ data: mockState.newsActive, error: null });
      case "news":
        return createQueryBuilder({ data: mockState.newsPending, error: null });
      default:
        return createQueryBuilder({ data: [], error: null });
    }
  }),
  rpc: vi.fn(async (fnName: string) => {
    mockState.rpcSpy(fnName);
    if (fnName === "get_industry_attention_prices") {
      return { data: mockState.rpcPrices, error: null };
    }
    return { data: null, error: null };
  }),
};

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: mockDb,
  supabaseAdmin: mockDb,
  supabaseReadOnly: mockDb,
}));

// ---------------------------------------------------------------------------
// Forbidden Keys Firewall Checker
// ---------------------------------------------------------------------------
const FORBIDDEN_FIREWALL_KEYS = new Set([
  "gdp",
  "platformGdpTotal",
  "platformRevenue",
  "platform_revenue",
  "platformEarnedRealized",
  "cashReserves",
  "treasuryBalance",
  "treasury_balance",
  "totalPaidViews",
  "totalPayouts",
  "totalPaidOutWithdrawals",
  "payouts",
  "margins",
  "unmonetizedRevenue",
  "unmonetizedPlatformEarned",
  "walletLiabilities",
  "totalUnpaidLiability",
  "yetToBePaidOutWalletBalances",
  "churn",
  "deactivations",
  "categories",
  "category",
  "categoryLabel",
  "adType",
  "ad_type",
  "categoryRates",
  "bids",
  "highestBid",
  "floorPrice",
  "highlightPrice",
  "boostRate",
  "boostedAmount",
  "boostedPool",
  "biddingPool",
  "inCirculationTotal",
  "forfeitedAbsorbed",
]);

function collectObjectKeys(obj: unknown, out: Set<string> = new Set()): Set<string> {
  if (!obj || typeof obj !== "object") return out;
  if (Array.isArray(obj)) {
    for (const item of obj) collectObjectKeys(item, out);
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    out.add(k);
    collectObjectKeys(v, out);
  }
  return out;
}

describe("Client Analytics & Privacy Firewall Suite", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { clearClientAnalyticsCaches } = await import("../analytics/clientAnalyticsService");
    clearClientAnalyticsCaches();

    mockState.authResult = { email: "listener@paayh.com" };
    mockState.redisReady = false;
    mockState.redisStore.clear();
    mockState.redisTicks = {};
    mockState.summaryRows = [
      {
        id: 1,
        worth_per_second: 2.5, // ₦40 / 16s
        active_ads_count: 20,
        bidded_ads_count: 10,
        active_highlights_count: 4,
        total_paid_views: 500000,
        total_attention_seconds: 8000000,
        updated_at: new Date().toISOString(),
      },
    ];
    mockState.timeseriesBuckets = [];
    mockState.rpcPrices = [
      { industry_name: "business", total_active_bids: 5, highest_bid: 42 },
      { industry_name: "individual", total_active_bids: 2, highest_bid: 20 },
    ];
    mockState.users = [
      {
        email: "listener@paayh.com",
        monetized: "true",
        atw_tier: "ATW2",
        monetization_clicks: 1200,
        attention_worth_score: 0.15,
        is_admin: false,
        country: "Nigeria",
      },
      {
        email: "other@paayh.com",
        monetized: "true",
        atw_tier: "ATW5",
        monetization_clicks: 3000,
        is_admin: false,
        country: "United States",
      },
    ];
    mockState.payments = [];
    mockState.adImpressions = [];
    mockState.adCtaClicks = [];
    mockState.addsActive = [];
    mockState.completedAds = [];
    mockState.addsCompleted = [];
    mockState.addsPending = [];
    mockState.newsActive = [];
    mockState.newsPending = [];
  });

  // =========================================================================
  // 1. Client-Safe Defs & Metric Guides Integrity
  // =========================================================================
  it("clientAnalyticsDefs.ts is 100% client-safe with complete pure Attention Economy guides", () => {
    const defsPath = path.resolve(__dirname, "../analytics/clientAnalyticsDefs.ts");
    const source = fs.readFileSync(defsPath, "utf8");
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

    expect(codeOnly).not.toMatch(/ioredis|lib\/redis|dbAdmin|node:diagnostics_channel|\bimport\s+.*from\s+["'](?:fs|path|crypto|node:)/);

    expect(CLIENT_TIMEFRAMES).toEqual(["1H", "24H", "7D", "30D", "1Y", "ALL"]);
    expect(CLIENT_ATTENTION_UNIT_ORDER).toEqual([
      "attention_16s",
      "attention_60s",
      "attention_1h",
      "attention_1d",
      "attention_1w",
      "attention_1m",
    ]);

    const expectedGuideKeys: ClientMetricKey[] = [
      "attention_16s",
      "attention_60s",
      "attention_1h",
      "attention_1d",
      "attention_1w",
      "attention_1m",
      "demand_index",
      "personal_earnings",
      "personal_spend",
      "personal_views",
    ];
    expect(Object.keys(CLIENT_METRIC_GUIDES).sort()).toEqual(expectedGuideKeys.sort());

    const bannedJargon = /\b(crypto|coin|coins|token|tokens|candle|candlestick|candlesticks|ticker|market cap|hodl|satoshi)\b/i;
    const emojiRegex = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

    for (const key of expectedGuideKeys) {
      const g = CLIENT_METRIC_GUIDES[key];
      expect(g.what.length).toBeGreaterThan(15);
      expect(g.up.length).toBeGreaterThan(15);
      expect(g.down.length).toBeGreaterThan(15);
      const joined = `${g.what} ${g.up} ${g.down}`;
      expect(joined).not.toMatch(bannedJargon);
      expect(joined).not.toMatch(emojiRegex);
    }
  });

  // =========================================================================
  // 2. Timeframe Bucketing Across All 6 Ranges
  // =========================================================================
  it("buckets timestamps accurately across all 6 timeframes (1H, 24H, 7D, 30D, 1Y, ALL)", () => {
    const nowMs = Date.UTC(2026, 5, 15, 14, 30, 0); // 2026-06-15T14:30:00Z

    const expectedCounts: Record<(typeof CLIENT_TIMEFRAMES)[number], number> = {
      "1H": 60,
      "24H": 24,
      "7D": 7,
      "30D": 30,
      "1Y": 12,
      ALL: 5,
    };

    for (const tf of CLIENT_TIMEFRAMES) {
      const spec = buildClientTimeBuckets(tf, nowMs);
      expect(spec.buckets.length).toBe(expectedCounts[tf]);
      expect(normalizeClientTimeframe(tf.toLowerCase())).toBe(tf);
    }

    // Check exact placement per timeframe
    const spec1h = buildClientTimeBuckets("1H", nowMs);
    expect(findClientBucketIndex(spec1h, new Date(nowMs - 5 * 60_000).toISOString())).toBe(54);
    expect(findClientBucketIndex(spec1h, new Date(nowMs - 120 * 60_000).toISOString())).toBe(-1);

    const spec24h = buildClientTimeBuckets("24H", nowMs);
    expect(findClientBucketIndex(spec24h, new Date(nowMs - 3 * 3_600_000).toISOString())).toBe(20);

    const spec7d = buildClientTimeBuckets("7D", nowMs);
    expect(findClientBucketIndex(spec7d, new Date(Date.UTC(2026, 5, 15, 10, 0, 0)).toISOString())).toBe(6);
    expect(findClientBucketIndex(spec7d, new Date(Date.UTC(2026, 5, 10, 10, 0, 0)).toISOString())).toBe(1);

    const spec30d = buildClientTimeBuckets("30D", nowMs);
    expect(findClientBucketIndex(spec30d, new Date(Date.UTC(2026, 5, 15, 8, 0, 0)).toISOString())).toBe(29);

    const spec1y = buildClientTimeBuckets("1Y", nowMs);
    expect(findClientBucketIndex(spec1y, "2026-06-05 12:00:00")).toBe(11); // timezone-less Postgres UTC string
    expect(findClientBucketIndex(spec1y, "2025-07-10T12:00:00Z")).toBe(0);

    const specAll = buildClientTimeBuckets("ALL", nowMs);
    expect(findClientBucketIndex(specAll, "2026-03-01T00:00:00Z")).toBe(4);
    expect(findClientBucketIndex(specAll, "2023-03-01T00:00:00Z")).toBe(1);
    expect(
      findClientBucketIndex(specAll, "2020-01-01T00:00:00Z", { clampOlderToFirstInAll: true })
    ).toBe(0);

    const stats = computeClientSeriesStats("attention_16s", "Test", "currency", [
      { ts: "2026-06-15T00:00:00Z", label: "A", value: 20 },
      { ts: "2026-06-15T01:00:00Z", label: "B", value: 30 },
    ]);
    expect(stats.periodDelta).toBe(10);
    expect(stats.periodDeltaPct).toBe(50);
    expect(stats.trend).toBe("up");
  });

  // =========================================================================
  // 3. Strict 401 / 403 Authentication & Block Gating
  // =========================================================================
  it("gates /api/analytics/market and /api/analytics/me with 401 when unauthenticated and 403 when blocked", async () => {
    const { GET: getMarket } = await import("@/app/api/analytics/market/route");
    const { GET: getMe } = await import("@/app/api/analytics/me/route");

    // 401 unauthenticated
    mockState.authResult = { email: null };
    const reqUnauthMarket = new NextRequest("https://paayh.com/api/analytics/market?range=7D");
    const reqUnauthMe = new NextRequest("https://paayh.com/api/analytics/me?range=7D");

    const resUnauthMarket = await getMarket(reqUnauthMarket);
    const resUnauthMe = await getMe(reqUnauthMe);
    expect(resUnauthMarket.status).toBe(401);
    expect(resUnauthMe.status).toBe(401);

    // 403 blocked
    mockState.authResult = {
      email: null,
      blocked: {
        state: "temp_blocked",
        blocked: true,
        blockType: "temporary",
        blockedUntil: "2026-12-31T00:00:00Z",
        reason: "Policy review",
        message: "Temporarily blocked",
      },
    };
    const resBlockedMarket = await getMarket(reqUnauthMarket);
    const resBlockedMe = await getMe(reqUnauthMe);
    expect(resBlockedMarket.status).toBe(403);
    expect(resBlockedMe.status).toBe(403);

    const blockedBody = await resBlockedMe.json();
    expect(blockedBody.code).toBe("ACCOUNT_BLOCKED");
    expect(blockedBody.blocked).toBe(true);
  });

  // =========================================================================
  // 4. Privacy Firewall on /api/analytics/market (Zero Forbidden Keys, 0-100 Index)
  // =========================================================================
  it("enforces strict privacy firewall on /api/analytics/market across all ranges and uses rollups without scanning ads/users", async () => {
    const { GET: getMarket } = await import("@/app/api/analytics/market/route");

    const now = Date.now();
    mockState.timeseriesBuckets = [
      {
        metric_key: "attention_worth_16s",
        granularity: "day",
        bucket_start: new Date(now - 2 * 86_400_000).toISOString(),
        value: 32,
        sample_count: 100,
      },
      {
        metric_key: "views",
        granularity: "day",
        bucket_start: new Date(now - 2 * 86_400_000).toISOString(),
        value: 15000,
        sample_count: 15000,
      },
      {
        metric_key: "views",
        granularity: "day",
        bucket_start: new Date(now - 1 * 86_400_000).toISOString(),
        value: 30000,
        sample_count: 30000,
      },
    ];

    const res = await getMarket(new NextRequest("https://paayh.com/api/analytics/market?range=7D"));
    expect(res.status).toBe(200);
    const body = await res.json();

    // Check all 6 unit rates scale properly from worth_per_second (2.5 -> ₦50/20s)
    expect(body.baseCurrency).toBe("NGN");
    expect(body.worthPerSecondNgn).toBe(2.5);
    expect(body.units.attention_16s.rateNgn).toBe(50);
    expect(body.units.attention_60s.rateNgn).toBe(150);
    expect(body.units.attention_1h.rateNgn).toBe(9000);
    expect(body.units.attention_1d.rateNgn).toBe(216000);
    expect(body.units.attention_1w.rateNgn).toBe(1512000);
    expect(body.units.attention_1m.rateNgn).toBe(6480000);

    // Demand Index strictly 0-100
    expect(body.demandIndex.currentScore).toBeGreaterThanOrEqual(0);
    expect(body.demandIndex.currentScore).toBeLessThanOrEqual(100);
    for (const pt of body.demandIndex.series.points) {
      expect(pt.value).toBeGreaterThanOrEqual(0);
      expect(pt.value).toBeLessThanOrEqual(100);
    }

    // Strict Privacy Firewall: zero forbidden keys anywhere in response tree
    const allKeys = collectObjectKeys(body);
    for (const forbidden of FORBIDDEN_FIREWALL_KEYS) {
      expect(allKeys.has(forbidden)).toBe(false);
    }
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("500000"); // raw total_paid_views never leaked
    expect(serialized).not.toContain("8000000"); // raw total_attention_seconds never leaked
    expect(serialized).not.toContain("business"); // category names never leaked

    // Zero full-table scans on ads or users
    const queriedTables = mockState.fromSpy.mock.calls.map((c) => c[0]);
    expect(queriedTables).not.toContain("users");
    expect(queriedTables).not.toContain("addsactive");
    expect(queriedTables).not.toContain("completed_ads");
  });

  // =========================================================================
  // 5. Personal Scoping, Query Override Rejection & Tier/Advertiser Privacy
  // =========================================================================
  it("strictly scopes /api/analytics/me to authenticated email (ignores ?email= overrides) and separates listener/advertiser data", async () => {
    const { GET: getMe } = await import("@/app/api/analytics/me/route");
    const nowIso = new Date().toISOString();

    mockState.payments = [
      {
        user_email: "listener@paayh.com",
        type: "earning",
        status: "success",
        amount: 125.5,
        created_at: nowIso,
      },
      {
        user_email: "other@paayh.com",
        type: "earning",
        status: "success",
        amount: 99999, // Must NEVER leak to listener@paayh.com
        created_at: nowIso,
      },
    ];
    mockState.adImpressions = [
      {
        ad_id: "ad-1",
        user_email: "listener@paayh.com",
        view_count: 10,
        total_focus_seconds: 240, // 24s avg -> 55.8% multiplier under 20s+20s / 82-18 split
        last_viewed_at: nowIso,
      },
      {
        ad_id: "ad-2",
        user_email: "other@paayh.com",
        view_count: 500,
        total_focus_seconds: 16000,
        last_viewed_at: nowIso,
      },
    ];
    mockState.adCtaClicks = [
      { user_email: "listener@paayh.com", click_count: 4, last_clicked_at: nowIso },
      { user_email: "other@paayh.com", click_count: 400, last_clicked_at: nowIso },
    ];

    // Victim attempts ?email=other@paayh.com override -> must still only return listener@paayh.com!
    const resListenerOnly = await getMe(
      new NextRequest("https://paayh.com/api/analytics/me?range=7D&email=other@paayh.com&userId=999")
    );
    expect(resListenerOnly.status).toBe(200);
    const body1 = await resListenerOnly.json();

    expect(body1.listener.isMonetized).toBe(true);
    expect(body1.listener.atwTier).toBe("ATW2");
    expect(body1.listener.payoutMultiplierPct).toBe(55.8);
    expect(body1.listener.verifiedViews).toBe(10);
    expect(body1.listener.verifiedAttentionSeconds).toBe(240);
    expect(body1.listener.verifiedEngagementClicks).toBe(4);
    expect(body1.listener.totalEarnedInPeriodNgn).toBe(125.5);
    expect(body1.listener.allTimeEarnedNgn).toBe(125.5);
    expect(body1.listener.estimated1hNgn).toBe(5022); // 2.5 * 3600 * 0.558
    expect(body1.listener.estimated1dNgn).toBe(120528); // 2.5 * 86400 * 0.558
    expect(body1.advertiser).toEqual({ hasCampaigns: false });
    expect(JSON.stringify(body1)).not.toContain("99999");

    // Now test caller who ALSO has campaigns (advertiser + listener, 32s avg focus -> 85% multiplier)
    const { clearClientAnalyticsCaches } = await import("../analytics/clientAnalyticsService");
    clearClientAnalyticsCaches();

    mockState.authResult = { email: "advertiser@paayh.com" };
    mockState.users.push({
      email: "advertiser@paayh.com",
      monetized: "true",
      atw_tier: "ATW3",
      monetization_clicks: 1600,
      is_admin: false,
      country: "Nigeria",
    });
    mockState.adImpressions = [
      {
        ad_id: "adv-ad-1",
        user_email: "advertiser@paayh.com",
        view_count: 5,
        total_focus_seconds: 160, // 32s avg -> 68.9% multiplier under 20s+20s / 82-18 split
        last_viewed_at: nowIso,
      },
    ];
    mockState.addsActive = [
      {
        id: "adv-ad-1",
        user_email: "advertiser@paayh.com",
        ad_type: "product_sales",
        cost_per_impression: 48,
        total_cost: 4800,
        impressions: 100,
        seen: 50,
        clicks_product_cta: 5,
        created_at: nowIso,
      },
    ];

    const resAdv = await getMe(new NextRequest("https://paayh.com/api/analytics/me?range=30D"));
    expect(resAdv.status).toBe(200);
    const body2 = await resAdv.json();

    expect(body2.listener.payoutMultiplierPct).toBe(68.9);
    expect(body2.advertiser.hasCampaigns).toBe(true);
    expect(body2.advertiser.activeCampaignsCount).toBe(1);
    expect(body2.advertiser.totalViews).toBeGreaterThanOrEqual(5);
    expect(body2.advertiser.totalCtaClicks).toBe(5);
    expect(body2.advertiser.platformAvgAttentionRateNgn).toBe(50);
    expect(body2.advertiser.spendSeries.points.length).toBe(30);
    expect(body2.advertiser.viewsSeries.points.length).toBe(30);

    // Privacy check: ZERO category breakdown even when caller is an advertiser
    const advKeys = collectObjectKeys(body2);
    for (const forbidden of FORBIDDEN_FIREWALL_KEYS) {
      expect(advKeys.has(forbidden)).toBe(false);
    }
    expect(JSON.stringify(body2)).not.toContain("product_sales");
  });

  // =========================================================================
  // 6. L1 + L2 Redis Cache + Single-Flight Coalescing
  // =========================================================================
  it("uses L1 memory cache, Redis L2 cache, and single-flight coalescing", async () => {
    const { getClientMarketAnalytics } = await import("../analytics/clientAnalyticsService");
    mockState.redisReady = true;

    // Concurrent calls on cold cache coalesce into 1 underlying DB/RPC wave
    const [r1, r2, r3] = await Promise.all([
      getClientMarketAnalytics("7D"),
      getClientMarketAnalytics("7D"),
      getClientMarketAnalytics("7D"),
    ]);

    expect(r1.units.attention_16s.rateNgn).toBe(50);
    expect(r2.units.attention_16s.rateNgn).toBe(50);
    expect(r3.units.attention_16s.rateNgn).toBe(50);
    expect(mockState.rpcSpy).toHaveBeenCalledTimes(1);

    // Subsequent call hits L1 without touching DB or RPC
    const spyCountBefore = mockState.fromSpy.mock.calls.length;
    await getClientMarketAnalytics("7D");
    expect(mockState.fromSpy.mock.calls.length).toBe(spyCountBefore);
    expect(mockState.redisStore.has("client:analytics:market:7D")).toBe(true);
  });
});
