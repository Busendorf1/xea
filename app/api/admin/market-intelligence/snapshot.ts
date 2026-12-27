import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  overlayPendingCampaignMetrics,
  overlayPendingHighlightMetrics,
} from "@/lib/impressionBuffer";
import { decryptProfilePII } from "@/lib/security/piiCrypto";
import { NGN_AD_RATES } from "@/lib/utils/currency";
import {
  aggregateAdvertiserLeaderboard,
  aggregateCategoryCirculation,
  aggregateTopListeners,
  computeBoostHighlightPriceIndex,
  computeCategoryMarketBoard,
  computePlatformFinancialSummary,
  dedupeCampaignRows,
  normalizeMarketCategorySlug,
  type AdvertiserProfileLite,
  type MarketRateSnapshot,
} from "@/lib/admin/adminMarketMetrics";

export const CACHE_KEY_FULL = "admin:market-intelligence:v1";
export const CACHE_KEY_SUMMARY = "admin:market-intelligence:summary:v3";
export const CACHE_KEY_MARKET_RATES = "admin:market_rates:v1";
export const CACHE_TTL_SECONDS = 45;
export const MARKET_RATES_TTL_SECONDS = 15;
export const ROLLUP_STALE_MS = 5 * 60 * 1000;

// Tight bounded caps when rollup RPC/tables are unavailable so Node.js never scans ~86k rows
export const FALLBACK_AD_SAMPLE_LIMIT = 200;
export const FALLBACK_LEGACY_SAMPLE_LIMIT = 100;
export const FALLBACK_PAYMENT_SAMPLE_LIMIT = 250;
export const FALLBACK_IMPRESSION_SAMPLE_LIMIT = 250;
export const FALLBACK_PROFILE_HYDRATE_CAP = 50;

const EARNING_TYPES = ["earning", "earn", "ad_earning", "poll_earning"];
const HIGHLIGHT_PAYMENT_TYPES = [
  "highlight",
  "publish_highlight",
  "boost_highlight",
  "highlight_payment",
];
const PAID_WITHDRAWAL_STATUSES = new Set(["success", "completed", "paid"]);
const PENDING_WITHDRAWAL_STATUSES = new Set(["pending", "processing", "queued"]);

export const AD_PRIMARY_COLS =
  'id, user_email, ad_type, ad_content, ad_media, ad_media_type, product_name, custom_brand_name, custom_sponsor_name, post_style, is_admin_post, is_paused, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, country, state, created_at, completed_at, mutual_adds_count, clicks_phone, clicks_whatsapp, clicks_website, clicks_share, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, clicks_poll, poll_question, poll_options, poll_vote_counts, poll_total_votes, fraud_intercepted_count';
export const AD_FALLBACK_COLS =
  'id, user_email, ad_type, ad_content, ad_media, ad_media_type, product_name, is_admin_post, is_paused, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, country, state, created_at, completed_at, mutual_adds_count, clicks_phone, clicks_whatsapp, clicks_website, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more';

let inFlightAdminMarketRatesPromise: Promise<Record<string, MarketRateSnapshot>> | null = null;

async function fetchCategoryMarketRatesFromDb(
  dbClient: any
): Promise<Record<string, MarketRateSnapshot>> {
  const result: Record<string, MarketRateSnapshot> = {};
  for (const [ind, floor] of Object.entries(NGN_AD_RATES)) {
    result[ind] = { floorPrice: floor, highestBid: floor, totalBids: 0 };
  }

  try {
    if (typeof dbClient?.rpc !== "function") {
      return result;
    }
    const { data: dbRates, error } = await dbClient.rpc("get_industry_attention_prices");
    if (error || !Array.isArray(dbRates) || dbRates.length === 0) {
      return result;
    }
    for (const row of dbRates) {
      const indKey = normalizeMarketCategorySlug(row?.industry_name);
      if (!Object.prototype.hasOwnProperty.call(NGN_AD_RATES, indKey)) continue;
      const authoritativeFloor = NGN_AD_RATES[indKey];
      const totalBids = Math.max(0, Number(row?.total_active_bids || 0) || 0);
      const rawHighest = Number(row?.highest_bid || authoritativeFloor) || authoritativeFloor;
      result[indKey] = {
        floorPrice: authoritativeFloor,
        highestBid: totalBids > 0 ? Math.max(authoritativeFloor, rawHighest) : authoritativeFloor,
        totalBids,
      };
    }
  } catch {}
  return result;
}

export async function getAdminCategoryMarketRates(
  dbClient: any,
  fresh: boolean
): Promise<Record<string, MarketRateSnapshot>> {
  if (!fresh && isRedisReady()) {
    try {
      const cached = await redisConnection.get(CACHE_KEY_MARKET_RATES);
      if (cached) {
        return JSON.parse(cached) as Record<string, MarketRateSnapshot>;
      }
    } catch {}
  }

  if (fresh) {
    const rates = await fetchCategoryMarketRatesFromDb(dbClient);
    if (isRedisReady()) {
      redisConnection
        .set(CACHE_KEY_MARKET_RATES, JSON.stringify(rates), "EX", MARKET_RATES_TTL_SECONDS)
        .catch(() => {});
    }
    return rates;
  }

  if (!inFlightAdminMarketRatesPromise) {
    inFlightAdminMarketRatesPromise = fetchCategoryMarketRatesFromDb(dbClient).finally(() => {
      inFlightAdminMarketRatesPromise = null;
    });
  }
  const rates = await inFlightAdminMarketRatesPromise;
  if (isRedisReady()) {
    redisConnection
      .set(CACHE_KEY_MARKET_RATES, JSON.stringify(rates), "EX", MARKET_RATES_TTL_SECONDS)
      .catch(() => {});
  }
  return rates;
}

export function sanitizeSearchFilter(raw: string): string {
  return raw.replace(/[,()%*\\"]/g, " ").trim().slice(0, 80);
}

export async function safeSelectTable(
  dbClient: any,
  table: string,
  selectPrimary: string,
  selectFallback?: string,
  options?: {
    limit?: number;
    orderCol?: string;
    ascending?: boolean;
    onError?: (err: unknown) => void;
  }
): Promise<Array<Record<string, any>>> {
  if (!dbClient || typeof dbClient.from !== "function") {
    options?.onError?.(new Error("db_unavailable"));
    return [];
  }
  const limit = options?.limit ?? 5000;
  try {
    let q = dbClient.from(table).select(selectPrimary);
    if (options?.orderCol && typeof q.order === "function") {
      q = q.order(options.orderCol, { ascending: Boolean(options.ascending) });
    }
    if (typeof q.limit === "function") {
      q = q.limit(limit);
    }
    let res = await q;
    if (
      res?.error &&
      selectFallback &&
      (res.error.code === "42703" || String(res.error.message || "").includes("does not exist"))
    ) {
      let fq = dbClient.from(table).select(selectFallback);
      if (options?.orderCol && typeof fq.order === "function") {
        fq = fq.order(options.orderCol, { ascending: Boolean(options.ascending) });
      }
      if (typeof fq.limit === "function") {
        fq = fq.limit(limit);
      }
      res = await fq;
    }
    if (res?.error || !Array.isArray(res?.data)) {
      options?.onError?.(res?.error || new Error(`invalid_table_response:${table}`));
      return [];
    }
    return res.data;
  } catch (err) {
    options?.onError?.(err);
    return [];
  }
}

export async function fetchProfilesMapByEmails(
  dbClient: any,
  emails: string[],
  options?: { maxEmails?: number }
): Promise<Record<string, Partial<AdvertiserProfileLite>>> {
  const uniqueAll = Array.from(
    new Set(emails.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))
  );
  const maxEmails =
    typeof options?.maxEmails === "number" && options.maxEmails > 0
      ? Math.floor(options.maxEmails)
      : uniqueAll.length;
  const uniqueEmails = uniqueAll.slice(0, maxEmails);
  const map: Record<string, Partial<AdvertiserProfileLite>> = {};
  if (uniqueEmails.length === 0 || !dbClient || typeof dbClient.from !== "function") {
    return map;
  }

  const chunkSize = 100;
  for (let i = 0; i < uniqueEmails.length; i += chunkSize) {
    const chunk = uniqueEmails.slice(i, i + chunkSize);
    try {
      const res = await dbClient
        .from("users")
        .select(
          'email, username, "firstName", "lastName", business_name, "profileImage", country, monetized, atw_tier, balance, withdrawal'
        )
        .in("email", chunk);
      if (!res?.error && Array.isArray(res?.data)) {
        for (const rawRow of res.data) {
          const dec = (decryptProfilePII(rawRow) || rawRow) as Record<string, any>;
          const em = String(dec.email || "").trim().toLowerCase();
          if (em) map[em] = dec;
        }
      }
    } catch {}
  }

  return map;
}

export async function computeMarketSnapshot(dbClient: any) {
  const nowMs = Date.now();
  const cutoff24h = nowMs - 24 * 60 * 60 * 1000;
  const cutoff7d = nowMs - 7 * 24 * 60 * 60 * 1000;
  const cutoff30d = nowMs - 30 * 24 * 60 * 60 * 1000;

  const [
    rawActiveAds,
    rawCompletedAds,
    rawLegacyCompletedAds,
    rawPendingAds,
    rawActiveHighlights,
    rawPendingHighlights,
    overviewRpcRes,
    treasuryRows,
    earningRows,
    withdrawalRows,
    highlightPayRows,
    poolCommissionRows,
    impressionRows,
    ctaClickRows,
  ] = await Promise.all([
    safeSelectTable(dbClient, "addsactive", AD_PRIMARY_COLS, AD_FALLBACK_COLS, {
      limit: FALLBACK_AD_SAMPLE_LIMIT,
      orderCol: "created_at",
      ascending: false,
    }),
    safeSelectTable(dbClient, "completed_ads", AD_PRIMARY_COLS, AD_FALLBACK_COLS, {
      limit: FALLBACK_AD_SAMPLE_LIMIT,
      orderCol: "completed_at",
      ascending: false,
    }),
    safeSelectTable(dbClient, "addscompleted", AD_PRIMARY_COLS, AD_FALLBACK_COLS, {
      limit: FALLBACK_LEGACY_SAMPLE_LIMIT,
      orderCol: "created_at",
      ascending: false,
    }),
    safeSelectTable(
      dbClient,
      "adds",
      "id, user_email, ad_type, is_admin_post, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, created_at",
      "id, user_email, ad_type, is_admin_post, cost_per_impression, total_cost, boosted_amount, impressions, created_at",
      { limit: FALLBACK_LEGACY_SAMPLE_LIMIT }
    ),
    safeSelectTable(
      dbClient,
      "newsactive",
      "id, user_email, title, interest, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, is_admin_post, impression_count, total_clicks, created_at",
      "id, user_email, title, interest, bid_price, total_cost, campaign_days, is_admin_post, impression_count, created_at",
      { limit: FALLBACK_LEGACY_SAMPLE_LIMIT }
    ),
    safeSelectTable(
      dbClient,
      "news",
      "id, user_email, title, interest, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, is_admin_post, created_at",
      "id, user_email, title, interest, bid_price, total_cost, campaign_days, is_admin_post, created_at",
      { limit: FALLBACK_LEGACY_SAMPLE_LIMIT }
    ),
    (async () => {
      try {
        if (typeof dbClient?.rpc === "function") {
          return await dbClient.rpc("get_admin_overview_stats");
        }
      } catch {}
      return { data: null, error: null };
    })(),
    safeSelectTable(
      dbClient,
      "platform_treasury",
      "id, balance, total_forfeited_absorbed",
      undefined,
      { limit: 5 }
    ),
    (async () => {
      try {
        const res = await dbClient
          .from("payments")
          .select("user_email, amount, status, type, metadata, created_at")
          .in("type", EARNING_TYPES)
          .eq("status", "success")
          .order("created_at", { ascending: false })
          .limit(FALLBACK_PAYMENT_SAMPLE_LIMIT);
        return !res?.error && Array.isArray(res?.data) ? res.data : [];
      } catch {
        return [];
      }
    })(),
    (async () => {
      try {
        const res = await dbClient
          .from("payments")
          .select("amount, status, created_at")
          .eq("type", "withdrawal")
          .order("created_at", { ascending: false })
          .limit(FALLBACK_PAYMENT_SAMPLE_LIMIT);
        return !res?.error && Array.isArray(res?.data) ? res.data : [];
      } catch {
        return [];
      }
    })(),
    (async () => {
      try {
        const res = await dbClient
          .from("payments")
          .select("amount, status")
          .in("type", HIGHLIGHT_PAYMENT_TYPES)
          .eq("status", "success")
          .limit(FALLBACK_LEGACY_SAMPLE_LIMIT);
        return !res?.error && Array.isArray(res?.data) ? res.data : [];
      } catch {
        return [];
      }
    })(),
    (async () => {
      try {
        const res = await dbClient
          .from("payments")
          .select("amount, type, status")
          .in("type", [
            "affiliate",
            "affiliate_yield",
            "affiliate_commission",
            "agent_commission",
            "referral_commission",
            "follower_commission",
          ])
          .eq("status", "success")
          .limit(FALLBACK_PAYMENT_SAMPLE_LIMIT);
        return !res?.error && Array.isArray(res?.data) ? res.data : [];
      } catch {
        return [];
      }
    })(),
    safeSelectTable(
      dbClient,
      "ad_impressions",
      "ad_id, user_email, view_count, total_focus_seconds, total_earned, platform_retained_revenue, last_viewed_at",
      "ad_id, user_email, view_count, last_viewed_at",
      { limit: FALLBACK_IMPRESSION_SAMPLE_LIMIT, orderCol: "last_viewed_at", ascending: false }
    ),
    safeSelectTable(
      dbClient,
      "ad_cta_clicks",
      "ad_id, user_email, click_type, click_count, last_clicked_at",
      undefined,
      { limit: FALLBACK_IMPRESSION_SAMPLE_LIMIT, orderCol: "last_clicked_at", ascending: false }
    ),
  ]);

  const [overlaidActiveAds, overlaidHighlights, marketRates] = await Promise.all([
    overlayPendingCampaignMetrics(rawActiveAds).catch(() => rawActiveAds),
    overlayPendingHighlightMetrics(rawActiveHighlights).catch(() => rawActiveHighlights),
    getAdminCategoryMarketRates(dbClient, true),
  ]);

  const { active, concluded } = dedupeCampaignRows(
    overlaidActiveAds,
    rawCompletedAds,
    rawLegacyCompletedAds
  );

  let totalWalletBalances = Number(overviewRpcRes?.data?.totalBalance ?? NaN);
  if (!Number.isFinite(totalWalletBalances)) {
    const userBalRows = await safeSelectTable(dbClient, "users", "balance", undefined, {
      limit: FALLBACK_AD_SAMPLE_LIMIT,
    });
    totalWalletBalances = userBalRows.reduce(
      (sum, r) => sum + Math.max(0, Number(r?.balance || 0) || 0),
      0
    );
  }

  let totalEarningsCredited = 0;
  let earningsCreditedToday = 0;
  let earningsCredited7d = 0;
  let earningsCredited30d = 0;
  for (const row of earningRows) {
    const amt = Math.max(0, Number(row?.amount || 0) || 0);
    totalEarningsCredited += amt;
    const ms = row?.created_at ? Date.parse(String(row.created_at)) : NaN;
    if (Number.isFinite(ms)) {
      if (ms >= cutoff24h) earningsCreditedToday += amt;
      if (ms >= cutoff7d) earningsCredited7d += amt;
      if (ms >= cutoff30d) earningsCredited30d += amt;
    }
  }

  let totalPaidOutWithdrawals = 0;
  let yetToBePaidOutPendingWithdrawals = 0;
  for (const w of withdrawalRows) {
    const amt = Math.max(0, Number(w?.amount || 0) || 0);
    const st = String(w?.status || "").trim().toLowerCase();
    if (PAID_WITHDRAWAL_STATUSES.has(st)) {
      totalPaidOutWithdrawals += amt;
    } else if (PENDING_WITHDRAWAL_STATUSES.has(st)) {
      yetToBePaidOutPendingWithdrawals += amt;
    }
  }

  const highlightsPaymentRevenue = highlightPayRows.reduce(
    (sum: number, r: Record<string, any>) => sum + Math.max(0, Number(r?.amount || 0) || 0),
    0
  );

  const primaryTreasury =
    treasuryRows.find((t) => t?.id === "primary") || treasuryRows[0] || null;
  const treasuryBalance = Math.max(0, Number(primaryTreasury?.balance || 0) || 0);
  const forfeitedAbsorbed = Math.max(
    0,
    Number(primaryTreasury?.total_forfeited_absorbed || 0) || 0
  );

  const emailsToHydrate = new Set<string>();
  for (const ad of [...active, ...concluded]) {
    if (ad.userEmail) emailsToHydrate.add(ad.userEmail);
  }
  for (const imp of impressionRows) {
    const em = String(imp?.user_email || "").trim().toLowerCase();
    if (em) emailsToHydrate.add(em);
  }
  for (const e of earningRows) {
    const em = String(e?.user_email || "").trim().toLowerCase();
    if (em) emailsToHydrate.add(em);
  }
  for (const c of ctaClickRows) {
    const em = String(c?.user_email || "").trim().toLowerCase();
    if (em) emailsToHydrate.add(em);
  }

  // Cap profile hydration/PII decryption strictly on bounded fallback path
  const profilesMap = await fetchProfilesMapByEmails(
    dbClient,
    Array.from(emailsToHydrate),
    { maxEmails: FALLBACK_PROFILE_HYDRATE_CAP }
  );

  const categories = aggregateCategoryCirculation(
    active,
    concluded,
    rawPendingAds,
    overlaidHighlights
  );
  const advertisers = aggregateAdvertiserLeaderboard(active, concluded, profilesMap);

  const adCpiById: Record<string, number> = {};
  for (const ad of [...active, ...concluded]) {
    if (!ad.isAdminPost && ad.id && ad.costPerImpression > 0) {
      adCpiById[ad.id] = ad.costPerImpression;
    }
  }

  const topListeners = aggregateTopListeners({
    impressions: impressionRows,
    ctaClicks: ctaClickRows,
    earnPayments: earningRows,
    profilesMap,
    adCpiById,
  });

  let affiliatePoolEarned = 0;
  let agentFollowerPoolEarned = 0;
  for (const row of poolCommissionRows) {
    const amt = Math.max(0, Number(row?.amount || 0) || 0);
    const t = String(row?.type || "").toLowerCase();
    if (t.includes("affiliate")) {
      affiliatePoolEarned += amt;
    } else {
      agentFollowerPoolEarned += amt;
    }
  }

  let unmonetizedPlatformEarned = 0;
  let unmonetizedViewsCount = 0;
  let totalAttentionSeconds = 0;
  for (const u of topListeners) {
    totalAttentionSeconds += u.totalFocusSeconds;
    if (!u.isMonetized) {
      unmonetizedViewsCount += u.totalViews;
      unmonetizedPlatformEarned += u.platformRetainedRevenue;
    }
  }

  const summary = computePlatformFinancialSummary({
    activeAds: active,
    concludedAds: concluded,
    pendingAds: rawPendingAds,
    activeHighlights: overlaidHighlights,
    pendingHighlights: rawPendingHighlights,
    advertisers,
    totalEarningsCredited,
    earningsCreditedToday,
    earningsCredited7d,
    earningsCredited30d,
    totalPaidOutWithdrawals,
    yetToBePaidOutPendingWithdrawals,
    yetToBePaidOutWalletBalances: totalWalletBalances,
    highlightsPaymentRevenue,
    affiliatePoolEarned,
    agentFollowerPoolEarned,
    unmonetizedPlatformEarned,
    unmonetizedViewsCount,
    totalAttentionSeconds,
    forfeitedAbsorbed,
    treasuryBalance,
  });

  const categoryMarketBoard = computeCategoryMarketBoard({
    marketRates,
    activeAds: active,
    activeHighlights: overlaidHighlights,
  });
  const boostHighlightPriceIndex = computeBoostHighlightPriceIndex({
    activeAds: active,
    activeHighlights: overlaidHighlights,
  });

  return {
    degraded: true as const,
    degradedReason: "rollup_unavailable_bounded_sample",
    summary,
    categories,
    categoryMarketBoard,
    boostHighlightPriceIndex,
    advertisers,
    campaigns: {
      active: [...active].sort((a, b) => b.totalBudget - a.totalBudget),
      concluded: [...concluded].sort((a, b) => b.totalBudget - a.totalBudget),
    },
    topListeners,
    generatedAt: new Date().toISOString(),
  };
}

export async function getOrComputeFallbackSnapshot(dbClient: any, fresh: boolean) {
  if (!fresh && isRedisReady()) {
    try {
      const raw = await redisConnection.get(CACHE_KEY_FULL);
      if (raw) {
        return { snapshot: JSON.parse(raw), cached: true };
      }
    } catch {}
  }

  const snapshot = await computeMarketSnapshot(dbClient);
  if (isRedisReady()) {
    redisConnection
      .set(CACHE_KEY_FULL, JSON.stringify(snapshot), "EX", CACHE_TTL_SECONDS)
      .catch(() => {});
  }
  return { snapshot, cached: false };
}
