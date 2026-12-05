import { NextRequest, NextResponse } from "next/server";
import { verifyAdminUser } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  overlayPendingCampaignMetrics,
  overlayPendingHighlightMetrics,
} from "@/lib/impressionBuffer";
import { decryptProfilePII } from "@/lib/security/piiCrypto";
import {
  aggregateAdvertiserLeaderboard,
  aggregateCategoryCirculation,
  aggregateTopListeners,
  computeAdFinancials,
  computePlatformFinancialSummary,
  dedupeCampaignRows,
  isMonetizedFlag,
  resolveDisplayName,
  type AdFinancialSummary,
  type AdvertiserLeaderboardEntry,
  type AdvertiserProfileLite,
  type CategoryCirculationRow,
  type PlatformFinancialSummary,
  type TopListenerEntry,
} from "@/lib/admin/adminMarketMetrics";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const CACHE_KEY_FULL = "admin:market-intelligence:v1";
const CACHE_KEY_SUMMARY = "admin:market-intelligence:summary:v2";
const CACHE_TTL_SECONDS = 45;
const ROLLUP_STALE_MS = 5 * 60 * 1000;

const EARNING_TYPES = ["earning", "earn", "ad_earning", "poll_earning"];
const HIGHLIGHT_PAYMENT_TYPES = [
  "highlight",
  "publish_highlight",
  "boost_highlight",
  "highlight_payment",
];
const PAID_WITHDRAWAL_STATUSES = new Set(["success", "completed", "paid"]);
const PENDING_WITHDRAWAL_STATUSES = new Set(["pending", "processing", "queued"]);

const AD_PRIMARY_COLS =
  'id, user_email, ad_type, ad_content, ad_media, ad_media_type, product_name, custom_brand_name, custom_sponsor_name, post_style, is_admin_post, is_paused, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, country, state, created_at, completed_at, mutual_adds_count, clicks_phone, clicks_whatsapp, clicks_website, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, clicks_poll, poll_question, poll_options, poll_vote_counts, poll_total_votes, fraud_intercepted_count';
const AD_FALLBACK_COLS =
  'id, user_email, ad_type, ad_content, ad_media, ad_media_type, product_name, is_admin_post, is_paused, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, country, state, created_at, completed_at, mutual_adds_count, clicks_phone, clicks_whatsapp, clicks_website, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more';

function sanitizeSearchFilter(raw: string): string {
  return raw.replace(/[,()%*\\"]/g, " ").trim().slice(0, 80);
}

async function safeSelectTable(
  dbClient: any,
  table: string,
  selectPrimary: string,
  selectFallback?: string,
  options?: { limit?: number; orderCol?: string; ascending?: boolean }
): Promise<Array<Record<string, any>>> {
  if (!dbClient || typeof dbClient.from !== "function") return [];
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
    if (res?.error || !Array.isArray(res?.data)) return [];
    return res.data;
  } catch {
    return [];
  }
}

async function fetchProfilesMapByEmails(
  dbClient: any,
  emails: string[]
): Promise<Record<string, Partial<AdvertiserProfileLite>>> {
  const uniqueEmails = Array.from(
    new Set(emails.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))
  );
  const map: Record<string, Partial<AdvertiserProfileLite>> = {};
  if (uniqueEmails.length === 0 || !dbClient || typeof dbClient.from !== "function") {
    return map;
  }

  const chunkSize = 200;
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

async function computeMarketSnapshot(dbClient: any) {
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
      limit: 5000,
      orderCol: "created_at",
      ascending: false,
    }),
    safeSelectTable(dbClient, "completed_ads", AD_PRIMARY_COLS, AD_FALLBACK_COLS, {
      limit: 5000,
      orderCol: "completed_at",
      ascending: false,
    }),
    safeSelectTable(dbClient, "addscompleted", AD_PRIMARY_COLS, AD_FALLBACK_COLS, {
      limit: 2000,
      orderCol: "created_at",
      ascending: false,
    }),
    safeSelectTable(
      dbClient,
      "adds",
      "id, user_email, ad_type, is_admin_post, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, created_at",
      "id, user_email, ad_type, is_admin_post, cost_per_impression, total_cost, boosted_amount, impressions, created_at",
      { limit: 2000 }
    ),
    safeSelectTable(
      dbClient,
      "newsactive",
      "id, user_email, title, interest, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, is_admin_post, impression_count, total_clicks, created_at",
      "id, user_email, title, interest, bid_price, total_cost, campaign_days, is_admin_post, impression_count, created_at",
      { limit: 2000 }
    ),
    safeSelectTable(
      dbClient,
      "news",
      "id, user_email, title, interest, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, is_admin_post, created_at",
      "id, user_email, title, interest, bid_price, total_cost, campaign_days, is_admin_post, created_at",
      { limit: 2000 }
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
          .limit(10000);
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
          .limit(10000);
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
          .limit(5000);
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
          .limit(10000);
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
      { limit: 10000, orderCol: "last_viewed_at", ascending: false }
    ),
    safeSelectTable(
      dbClient,
      "ad_cta_clicks",
      "ad_id, user_email, click_type, click_count, last_clicked_at",
      undefined,
      { limit: 10000, orderCol: "last_clicked_at", ascending: false }
    ),
  ]);

  const [overlaidActiveAds, overlaidHighlights] = await Promise.all([
    overlayPendingCampaignMetrics(rawActiveAds).catch(() => rawActiveAds),
    overlayPendingHighlightMetrics(rawActiveHighlights).catch(() => rawActiveHighlights),
  ]);

  const { active, concluded } = dedupeCampaignRows(
    overlaidActiveAds,
    rawCompletedAds,
    rawLegacyCompletedAds
  );

  let totalWalletBalances = Number(overviewRpcRes?.data?.totalBalance ?? NaN);
  if (!Number.isFinite(totalWalletBalances)) {
    const userBalRows = await safeSelectTable(dbClient, "users", "balance", undefined, {
      limit: 10000,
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

  const profilesMap = await fetchProfilesMapByEmails(dbClient, Array.from(emailsToHydrate));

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

  return {
    summary,
    categories,
    advertisers,
    campaigns: {
      active: [...active].sort((a, b) => b.totalBudget - a.totalBudget),
      concluded: [...concluded].sort((a, b) => b.totalBudget - a.totalBudget),
    },
    topListeners,
    generatedAt: new Date().toISOString(),
  };
}

async function getOrComputeFallbackSnapshot(dbClient: any, fresh: boolean) {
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

function mapSummaryRollupToSummary(row: Record<string, any>): PlatformFinancialSummary {
  const inCirculationTotal = Math.max(0, Number(row.in_circulation_total || 0));
  const beingSpentCommitted = Math.max(0, Number(row.being_spent_committed || 0));
  const beingSpentConsumed = Math.max(0, Number(row.being_spent_consumed || 0));
  const pendingApprovalBudget = Math.max(0, Number(row.pending_approval_budget || 0));
  const concludedAdsSpend = Math.max(0, Number(row.concluded_ads_spend || 0));
  const adsBoostedSpend = Math.max(0, Number(row.ads_boosted_spend || 0));

  const highlightsSpend = Math.max(
    Math.max(0, Number(row.highlights_spend || 0)),
    Math.max(0, Number(row.highlights_payment_revenue || 0))
  );
  const activeHighlightsSpend = Math.max(
    0,
    Number(row.active_highlights_spend ?? row.highlights_spend ?? 0)
  );
  const pendingHighlightsBudget = Math.max(0, Number(row.pending_highlights_budget || 0));
  const pendingHighlightsCount = Math.max(0, Number(row.pending_highlights_count || 0));
  const concludedHighlightsSpend = Math.max(
    0,
    Number(
      row.concluded_highlights_spend ?? Math.max(0, highlightsSpend - activeHighlightsSpend)
    )
  );
  const highlightsBoostedSpend = Math.max(0, Number(row.highlights_boosted_spend || 0));
  const totalHighlightsVolume =
    Math.round((highlightsSpend + pendingHighlightsBudget) * 100) / 100;

  const adsBiddedSpend = Math.max(0, Number(row.ads_bidded_spend || 0));
  const biddedAdsCount = Math.max(0, Number(row.bidded_ads_count || 0));
  const highlightsBiddedSpend = Math.max(0, Number(row.highlights_bidded_spend || 0));
  const biddedHighlightsCount = Math.max(0, Number(row.bidded_highlights_count || 0));
  const totalBiddingPoolWorth = Math.max(
    0,
    Number(row.total_bidding_pool_worth ?? adsBiddedSpend + highlightsBiddedSpend)
  );
  const activeBiddingPoolWorth = Math.max(0, Number(row.active_bidding_pool_worth || 0));
  const totalBoostedPoolWorth = Math.max(
    0,
    Number(row.total_boosted_pool_worth ?? adsBoostedSpend + highlightsBoostedSpend)
  );
  const totalBidAndBoostPoolWorth =
    Math.round((totalBiddingPoolWorth + totalBoostedPoolWorth) * 100) / 100;

  const spentSoFarDelivered = Math.round((concludedAdsSpend + beingSpentConsumed) * 100) / 100;
  const totalAdsVolume =
    Math.round((concludedAdsSpend + beingSpentCommitted + pendingApprovalBudget) * 100) / 100;
  const grossBookedVolume =
    Math.round((concludedAdsSpend + beingSpentCommitted + highlightsSpend) * 100) / 100;
  const platformGdpTotal = Math.round((totalAdsVolume + totalHighlightsVolume) * 100) / 100;

  const totalEarningsCredited = Math.max(0, Number(row.total_earnings_credited || 0));
  const platformFee15Benchmark = Math.round(spentSoFarDelivered * 0.15 * 100) / 100;
  const netCompanyAdFee13_5Pct = Math.round(spentSoFarDelivered * 0.135 * 100) / 100;
  const affiliatePoolRaw = Math.max(0, Number(row.affiliate_pool_earned || 0));
  const affiliatePool1_5Pct =
    affiliatePoolRaw > 0 ? affiliatePoolRaw : Math.round(spentSoFarDelivered * 0.015 * 100) / 100;
  const agentFollowerPoolEarned = Math.max(0, Number(row.agent_follower_pool_earned || 0));
  const unmonetizedPlatformEarned = Math.max(0, Number(row.unmonetized_platform_earned || 0));
  const unmonetizedViewsCount = Math.max(0, Number(row.unmonetized_views_count || 0));

  const platformEarnedRealized =
    Math.round(Math.max(0, spentSoFarDelivered - totalEarningsCredited) * 100) / 100;
  const forfeitedAbsorbed = Math.max(0, Number(row.forfeited_absorbed || 0));
  const platformTotalEarnedIncludingHighlights =
    Math.round((platformEarnedRealized + highlightsSpend + forfeitedAbsorbed) * 100) / 100;

  const marginRatio = 0.15 / 0.85;
  const platformEarningAccruingMinFee = Math.round(inCirculationTotal * 0.15 * 100) / 100;
  const platformEarningToday =
    Math.round(Math.max(0, Number(row.earnings_credited_today || 0)) * marginRatio * 100) / 100;
  const platformEarning7d =
    Math.round(Math.max(0, Number(row.earnings_credited_7d || 0)) * marginRatio * 100) / 100;
  const platformEarning30d =
    Math.round(Math.max(0, Number(row.earnings_credited_30d || 0)) * marginRatio * 100) / 100;

  const totalPaidViews = Math.max(0, Number(row.total_paid_views || 0));
  const totalAttentionSeconds = Math.max(
    Math.max(0, Number(row.total_attention_seconds || 0)),
    totalPaidViews * 16
  );
  const totalWorthOfAttention =
    Math.round((spentSoFarDelivered + inCirculationTotal + highlightsSpend) * 100) / 100;
  const avgWorthPerView =
    totalPaidViews > 0
      ? Math.round(((spentSoFarDelivered + highlightsSpend) / totalPaidViews) * 100) / 100
      : 0;
  const avgWorthPerAttentionMinute =
    totalAttentionSeconds > 0
      ? Math.round(
          ((spentSoFarDelivered + highlightsSpend) / (totalAttentionSeconds / 60)) * 100
        ) / 100
      : 0;
  const computedWps =
    totalAttentionSeconds > 0
      ? (spentSoFarDelivered + highlightsSpend) / totalAttentionSeconds
      : 0;
  const worthPerSecond = Number(
    (Number(row.worth_per_second || 0) > 0 ? Number(row.worth_per_second) : computedWps).toFixed(6)
  );
  const worthOfOneAttention = avgWorthPerView;
  const worthOf16Seconds = Math.round(worthPerSecond * 16 * 100) / 100;
  const worthOf60Seconds = Math.round(worthPerSecond * 60 * 100) / 100;
  const worthOf1Hour = Math.round(worthPerSecond * 3600 * 100) / 100;
  const worthOf1Day = Math.round(worthPerSecond * 86400 * 100) / 100;
  const worthOf1Week = Math.round(worthPerSecond * 604800 * 100) / 100;
  const worthOf1Month = Math.round(worthPerSecond * 2592000 * 100) / 100;

  const yetToBePaidOutWalletBalances = Math.max(
    0,
    Number(row.yet_to_be_paid_out_wallet_balances || 0)
  );
  const yetToBePaidOutPendingWithdrawals = Math.max(
    0,
    Number(row.yet_to_be_paid_out_pending_withdrawals || 0)
  );
  const yetToBePaidOutActiveEarnerPool = Math.round(inCirculationTotal * 0.85 * 100) / 100;
  const totalUnpaidLiability =
    Math.round((yetToBePaidOutWalletBalances + yetToBePaidOutPendingWithdrawals) * 100) / 100;

  return {
    inCirculationTotal,
    beingSpentCommitted,
    beingSpentConsumed,
    pendingApprovalBudget,
    spentSoFarDelivered,
    concludedAdsSpend,
    grossBookedVolume,
    highlightsSpend,
    platformGdpTotal,
    totalAdsVolume,
    adsBoostedSpend,
    activeHighlightsSpend,
    pendingHighlightsBudget,
    pendingHighlightsCount,
    concludedHighlightsSpend,
    highlightsBoostedSpend,
    totalHighlightsVolume,
    adsBiddedSpend,
    biddedAdsCount,
    highlightsBiddedSpend,
    biddedHighlightsCount,
    activeBiddingPoolWorth,
    totalBiddingPoolWorth,
    totalBoostedPoolWorth,
    totalBidAndBoostPoolWorth,
    platformEarnedRealized,
    platformTotalEarnedIncludingHighlights,
    platformFee15Benchmark,
    netCompanyAdFee13_5Pct,
    affiliatePool1_5Pct,
    agentFollowerPoolEarned,
    unmonetizedPlatformEarned,
    unmonetizedViewsCount,
    platformEarningAccruingMinFee,
    platformEarningToday,
    platformEarning7d,
    platformEarning30d,
    totalWorthOfAttention,
    totalPaidViews,
    totalAttentionSeconds,
    avgWorthPerView,
    avgWorthPerAttentionMinute,
    worthPerSecond,
    worthOfOneAttention,
    worthOf16Seconds,
    worthOf60Seconds,
    worthOf1Hour,
    worthOf1Day,
    worthOf1Week,
    worthOf1Month,
    totalPaidOutWithdrawals: Math.max(0, Number(row.total_paid_out_withdrawals || 0)),
    totalEarningsCredited,
    yetToBePaidOutWalletBalances,
    yetToBePaidOutPendingWithdrawals,
    yetToBePaidOutActiveEarnerPool,
    totalUnpaidLiability,
    forfeitedAbsorbed,
    treasuryBalance: Math.max(0, Number(row.treasury_balance || 0)),
    activeAdsCount: Math.max(0, Number(row.active_ads_count || 0)),
    concludedAdsCount: Math.max(0, Number(row.concluded_ads_count || 0)),
    pendingAdsCount: Math.max(0, Number(row.pending_ads_count || 0)),
    activeHighlightsCount: Math.max(0, Number(row.active_highlights_count || 0)),
    totalAdvertisersCount: Math.max(0, Number(row.total_advertisers_count || 0)),
    activeAdvertisersCount: Math.max(0, Number(row.active_advertisers_count || 0)),
  };
}

function mapCategoryRollups(rows: Array<Record<string, any>>): CategoryCirculationRow[] {
  const totalCirc = rows
    .filter((r) => !r.is_highlight_row)
    .reduce((sum, r) => sum + Math.max(0, Number(r.in_circulation || 0)), 0);

  return rows
    .map((r) => {
      const views = Math.max(0, Number(r.total_views || 0));
      const clicks = Math.max(0, Number(r.total_cta_clicks || 0));
      const inCirc = Math.max(0, Number(r.in_circulation || 0));
      const spentSoFar = Math.max(0, Number(r.spent_so_far || 0));
      const avgCpi = Math.max(0, Number(r.avg_cpi || 0));
      const worthOfAttention = Math.round((spentSoFar + inCirc) * 100) / 100;
      const worthPerView =
        views > 0 ? Math.round((spentSoFar / views) * 100) / 100 : avgCpi;
      return {
        category: String(r.category || "business"),
        label: String(r.label || r.category || "Business"),
        isHighlightRow: Boolean(r.is_highlight_row),
        activeAdsCount: Math.max(0, Number(r.active_ads_count || 0)),
        concludedAdsCount: Math.max(0, Number(r.concluded_ads_count || 0)),
        pendingAdsCount: Math.max(0, Number(r.pending_ads_count || 0)),
        inCirculation: inCirc,
        beingSpentCommitted: Math.max(0, Number(r.being_spent_committed || 0)),
        beingSpentConsumed: Math.max(0, Number(r.being_spent_consumed || 0)),
        spentSoFar,
        shareOfCirculationPct:
          !r.is_highlight_row && totalCirc > 0
            ? Math.round((inCirc / totalCirc) * 10000) / 100
            : 0,
        totalViews: views,
        totalCtaClicks: clicks,
        ctr: views > 0 ? Math.round((clicks / views) * 10000) / 100 : 0,
        avgCpi,
        worthOfAttention,
        worthPerView,
        totalFocusSeconds: Math.max(0, Number(r.total_focus_seconds || views * 16)),
      };
    })
    .sort((a, b) => {
      if (a.isHighlightRow !== b.isHighlightRow) return a.isHighlightRow ? 1 : -1;
      return b.inCirculation - a.inCirculation || b.spentSoFar - a.spentSoFar;
    });
}

async function isRollupReady(dbClient: any): Promise<{ ready: boolean; updatedAt: string | null }> {
  try {
    const res = await dbClient
      .from("admin_market_summary_rollup")
      .select("id, updated_at")
      .eq("id", 1)
      .maybeSingle();
    if (!res?.error && res?.data?.id === 1) {
      return { ready: true, updatedAt: res.data.updated_at ? String(res.data.updated_at) : null };
    }
  } catch {}
  return { ready: false, updatedAt: null };
}

async function handleSummaryView(dbClient: any, fresh: boolean) {
  if (!fresh && isRedisReady()) {
    try {
      const raw = await redisConnection.get(CACHE_KEY_SUMMARY);
      if (raw) {
        return { ...JSON.parse(raw), cached: true };
      }
    } catch {}
  }

  try {
    let summaryRes = await dbClient
      .from("admin_market_summary_rollup")
      .select("*")
      .eq("id", 1)
      .maybeSingle();

    const updatedMs = summaryRes?.data?.updated_at ? Date.parse(String(summaryRes.data.updated_at)) : 0;
    const isStale = !Number.isFinite(updatedMs) || Date.now() - updatedMs > ROLLUP_STALE_MS;

    if (!summaryRes?.error && (fresh || !summaryRes?.data || isStale)) {
      if (typeof supabaseAdmin?.rpc === "function") {
        await Promise.resolve(supabaseAdmin.rpc("refresh_admin_market_rollups")).catch(() => {});
        summaryRes = await dbClient
          .from("admin_market_summary_rollup")
          .select("*")
          .eq("id", 1)
          .maybeSingle();
      }
    }

    if (!summaryRes?.error && summaryRes?.data) {
      const catRes = await dbClient.from("admin_category_circulation_rollup").select("*");
      const categories = !catRes?.error && Array.isArray(catRes?.data) ? mapCategoryRollups(catRes.data) : [];
      const payload = {
        success: true,
        mode: "rollup" as const,
        cached: false,
        summary: mapSummaryRollupToSummary(summaryRes.data),
        categories,
        generatedAt: summaryRes.data.updated_at || new Date().toISOString(),
      };
      if (isRedisReady()) {
        redisConnection
          .set(CACHE_KEY_SUMMARY, JSON.stringify(payload), "EX", CACHE_TTL_SECONDS)
          .catch(() => {});
      }
      return payload;
    }
  } catch {}

  const { snapshot, cached } = await getOrComputeFallbackSnapshot(dbClient, fresh);
  return {
    success: true,
    mode: "fallback" as const,
    cached,
    summary: snapshot.summary,
    categories: snapshot.categories,
    generatedAt: snapshot.generatedAt,
  };
}

async function handleAdvertisersView(
  dbClient: any,
  opts: {
    page: number;
    limit: number;
    status: string;
    category: string;
    search: string;
    fresh: boolean;
  }
) {
  const from = (opts.page - 1) * opts.limit;
  const to = from + opts.limit - 1;
  const search = sanitizeSearchFilter(opts.search);

  try {
    const rollupState = await isRollupReady(dbClient);
    if (rollupState.ready) {
      let q = dbClient.from("admin_advertiser_rollup").select("*", { count: "exact" });
      if (opts.status === "running") {
        q = q.eq("is_currently_running", true).order("active_spend_committed", { ascending: false });
      } else if (opts.status === "concluded") {
        q = q.gt("concluded_ads_count", 0).order("concluded_spend", { ascending: false });
      } else {
        q = q.order("total_spend", { ascending: false });
      }
      if (opts.category !== "all") {
        q = q.contains("categories", [opts.category]);
      }
      if (search) {
        q = q.ilike("user_email", `%${search}%`);
      }

      const res = await q.range(from, to);
      if (!res?.error && Array.isArray(res?.data)) {
        const emails = res.data.map((r: any) => String(r.user_email || "")).filter(Boolean);
        const profilesMap = await fetchProfilesMapByEmails(dbClient, emails);
        const items: AdvertiserLeaderboardEntry[] = res.data.map((r: any) => {
          const email = String(r.user_email || "").trim().toLowerCase();
          const prof = profilesMap[email] || null;
          const { displayName, username } = resolveDisplayName(email, prof);
          const views = Math.max(0, Number(r.total_views || 0));
          const clicks = Math.max(0, Number(r.total_cta_clicks || 0));
          return {
            userEmail: email,
            displayName,
            username,
            country: prof?.country ? String(prof.country) : null,
            isMonetized: isMonetizedFlag(prof?.monetized),
            totalSpend: Math.max(0, Number(r.total_spend || 0)),
            activeSpendCommitted: Math.max(0, Number(r.active_spend_committed || 0)),
            activeSpendConsumed: Math.max(0, Number(r.active_spend_consumed || 0)),
            activeRemainingCirculation: Math.max(0, Number(r.active_remaining_circulation || 0)),
            concludedSpend: Math.max(0, Number(r.concluded_spend || 0)),
            activeAdsCount: Math.max(0, Number(r.active_ads_count || 0)),
            concludedAdsCount: Math.max(0, Number(r.concluded_ads_count || 0)),
            totalAdsCount: Math.max(0, Number(r.total_ads_count || 0)),
            isCurrentlyRunning: Boolean(r.is_currently_running),
            totalViews: views,
            totalCtaClicks: clicks,
            ctr: views > 0 ? Math.round((clicks / views) * 10000) / 100 : 0,
            categories: Array.isArray(r.categories) ? r.categories : [],
            ads: [],
          };
        });
        const total = Number(res.count ?? items.length);
        return {
          success: true,
          mode: "rollup" as const,
          page: opts.page,
          limit: opts.limit,
          total,
          hasMore: from + items.length < total,
          items,
        };
      }
    }
  } catch {}

  const { snapshot } = await getOrComputeFallbackSnapshot(dbClient, opts.fresh);
  const qLower = search.toLowerCase();
  const filtered = (snapshot.advertisers as AdvertiserLeaderboardEntry[])
    .filter((adv) => {
      if (opts.status === "running" && !adv.isCurrentlyRunning) return false;
      if (opts.status === "concluded" && adv.concludedAdsCount === 0) return false;
      if (opts.category !== "all" && !adv.categories.includes(opts.category)) return false;
      if (qLower) {
        const hay = `${adv.displayName} ${adv.username || ""} ${adv.userEmail}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (opts.status === "running") {
        return b.activeSpendCommitted - a.activeSpendCommitted || b.totalSpend - a.totalSpend;
      }
      if (opts.status === "concluded") {
        return b.concludedSpend - a.concludedSpend || b.totalSpend - a.totalSpend;
      }
      return b.totalSpend - a.totalSpend;
    });

  const items = filtered.slice(from, to + 1);
  return {
    success: true,
    mode: "fallback" as const,
    page: opts.page,
    limit: opts.limit,
    total: filtered.length,
    hasMore: from + items.length < filtered.length,
    items,
  };
}

async function handleAdvertiserAdsView(dbClient: any, rawEmail: string) {
  const cleanEmail = String(rawEmail || "").trim().toLowerCase();
  if (!cleanEmail) {
    return { success: false, error: "email parameter is required" };
  }

  const [activeRes, completedRes] = await Promise.all([
    dbClient
      .from("addsactive")
      .select(AD_PRIMARY_COLS)
      .eq("user_email", cleanEmail)
      .order("created_at", { ascending: false })
      .limit(100),
    dbClient
      .from("completed_ads")
      .select(AD_PRIMARY_COLS)
      .eq("user_email", cleanEmail)
      .order("completed_at", { ascending: false })
      .limit(100),
  ]);

  const rawActive = !activeRes?.error && Array.isArray(activeRes?.data) ? activeRes.data : [];
  const rawCompleted =
    !completedRes?.error && Array.isArray(completedRes?.data) ? completedRes.data : [];

  const overlaidActive = await overlayPendingCampaignMetrics(rawActive).catch(() => rawActive);
  const { active, concluded } = dedupeCampaignRows(overlaidActive, rawCompleted, []);
  const items: AdFinancialSummary[] = [...active, ...concluded]
    .filter((ad) => !ad.isAdminPost)
    .sort((a, b) => b.totalBudget - a.totalBudget);

  return {
    success: true,
    email: cleanEmail,
    items,
  };
}

async function handleCampaignsView(
  dbClient: any,
  opts: {
    page: number;
    limit: number;
    status: string;
    category: string;
    sort: string;
    search: string;
  }
) {
  const from = (opts.page - 1) * opts.limit;
  const search = sanitizeSearchFilter(opts.search);

  const buildTableQuery = (table: "addsactive" | "completed_ads", countOnly = false) => {
    let q = dbClient
      .from(table)
      .select(countOnly ? "id" : AD_PRIMARY_COLS, { count: "exact", head: countOnly })
      .eq("is_admin_post", false);
    if (opts.category !== "all") {
      q = q.eq("ad_type", opts.category);
    }
    if (search) {
      q = q.or(
        `product_name.ilike.%${search}%,user_email.ilike.%${search}%,ad_content.ilike.%${search}%`
      );
    }
    if (!countOnly) {
      if (opts.sort === "views") {
        q = q.order("impression_count", { ascending: false, nullsFirst: false });
      } else if (opts.sort === "clicks") {
        q = q.order("clicks_product_cta", { ascending: false, nullsFirst: false });
      } else {
        q = q.order("total_cost", { ascending: false, nullsFirst: false });
      }
    }
    return q;
  };

  if (opts.status === "active") {
    const res = await buildTableQuery("addsactive").range(from, from + opts.limit - 1);
    const rows = !res?.error && Array.isArray(res?.data) ? res.data : [];
    const overlaid = await overlayPendingCampaignMetrics(rows).catch(() => rows);
    const items = overlaid.map((r: any) => computeAdFinancials(r, "addsactive"));
    const total = Number(res?.count ?? items.length);
    return {
      success: true,
      mode: "rollup" as const,
      page: opts.page,
      limit: opts.limit,
      total,
      hasMore: from + items.length < total,
      items,
    };
  }

  if (opts.status === "concluded") {
    const res = await buildTableQuery("completed_ads").range(from, from + opts.limit - 1);
    const rows = !res?.error && Array.isArray(res?.data) ? res.data : [];
    const items = rows.map((r: any) => computeAdFinancials(r, "completed_ads"));
    const total = Number(res?.count ?? items.length);
    return {
      success: true,
      mode: "rollup" as const,
      page: opts.page,
      limit: opts.limit,
      total,
      hasMore: from + items.length < total,
      items,
    };
  }

  // Combined "all": active slice then completed_ads slice across indexed tables
  const [activeCountRes, concludedCountRes] = await Promise.all([
    buildTableQuery("addsactive", true),
    buildTableQuery("completed_ads", true),
  ]);
  const totalActive = Number(activeCountRes?.count ?? 0);
  const totalConcluded = Number(concludedCountRes?.count ?? 0);
  const total = totalActive + totalConcluded;

  const items: AdFinancialSummary[] = [];
  if (from < totalActive) {
    const activeEnd = Math.min(from + opts.limit - 1, totalActive - 1);
    const aRes = await buildTableQuery("addsactive").range(from, activeEnd);
    const aRows = !aRes?.error && Array.isArray(aRes?.data) ? aRes.data : [];
    const overlaid = await overlayPendingCampaignMetrics(aRows).catch(() => aRows);
    items.push(...overlaid.map((r: any) => computeAdFinancials(r, "addsactive")));
  }

  const remaining = opts.limit - items.length;
  if (remaining > 0 && totalConcluded > 0) {
    const cStart = Math.max(0, from - totalActive);
    const cEnd = cStart + remaining - 1;
    const cRes = await buildTableQuery("completed_ads").range(cStart, cEnd);
    const cRows = !cRes?.error && Array.isArray(cRes?.data) ? cRes.data : [];
    items.push(...cRows.map((r: any) => computeAdFinancials(r, "completed_ads")));
  }

  return {
    success: true,
    mode: "rollup" as const,
    page: opts.page,
    limit: opts.limit,
    total,
    hasMore: from + items.length < total,
    items,
  };
}

async function handleListenersView(
  dbClient: any,
  opts: {
    page: number;
    limit: number;
    sort: string;
    monetized: string;
    search: string;
    fresh: boolean;
  }
) {
  const from = (opts.page - 1) * opts.limit;
  const to = from + opts.limit - 1;
  const search = sanitizeSearchFilter(opts.search);

  try {
    const rollupState = await isRollupReady(dbClient);
    if (rollupState.ready) {
      let q = dbClient.from("admin_listener_rollup").select("*", { count: "exact" });
      if (opts.monetized === "monetized") {
        q = q.eq("is_monetized", true);
      } else if (opts.monetized === "unmonetized") {
        q = q.eq("is_monetized", false);
      }
      if (search) {
        q = q.ilike("user_email", `%${search}%`);
      }
      if (opts.sort === "time") {
        q = q.order("total_focus_seconds", { ascending: false });
      } else if (opts.sort === "views") {
        q = q.order("total_views", { ascending: false });
      } else if (opts.sort === "clicks") {
        q = q.order("total_clicks", { ascending: false });
      } else if (opts.sort === "buy_clicks") {
        q = q.order("buy_clicks", { ascending: false });
      } else if (opts.sort === "platform_earned") {
        q = q.order("platform_retained_revenue", { ascending: false });
      } else {
        q = q.order("total_earned", { ascending: false });
      }

      const res = await q.range(from, to);
      if (!res?.error && Array.isArray(res?.data)) {
        const emails = res.data.map((r: any) => String(r.user_email || "")).filter(Boolean);
        const profilesMap = await fetchProfilesMapByEmails(dbClient, emails);
        const items: TopListenerEntry[] = res.data.map((r: any) => {
          const email = String(r.user_email || "").trim().toLowerCase();
          const prof = profilesMap[email] || null;
          const { displayName, username } = resolveDisplayName(email, prof);
          return {
            userEmail: email,
            displayName,
            username,
            country: prof?.country ? String(prof.country) : null,
            atwTier: prof?.atw_tier ? String(prof.atw_tier) : null,
            isMonetized: prof ? isMonetizedFlag(prof.monetized) : Boolean(r.is_monetized),
            totalEarned: Math.max(0, Number(r.total_earned || 0)),
            platformRetainedRevenue: Math.max(0, Number(r.platform_retained_revenue || 0)),
            totalFocusSeconds: Math.max(0, Number(r.total_focus_seconds || 0)),
            focusIsEstimated: false,
            totalViews: Math.max(0, Number(r.total_views || 0)),
            totalClicks: Math.max(0, Number(r.total_clicks || 0)),
            buyClicks: Math.max(0, Number(r.buy_clicks || 0)),
            walletBalance: Math.max(0, Number(prof?.balance || 0)),
            totalWithdrawn: Math.max(0, Number(prof?.withdrawal || 0)),
            lastActiveAt: r.last_active_at ? String(r.last_active_at) : null,
          };
        });
        const total = Number(res.count ?? items.length);
        return {
          success: true,
          mode: "rollup" as const,
          page: opts.page,
          limit: opts.limit,
          total,
          hasMore: from + items.length < total,
          items,
        };
      }
    }
  } catch {}

  const { snapshot } = await getOrComputeFallbackSnapshot(dbClient, opts.fresh);
  const qLower = search.toLowerCase();
  const filtered = (snapshot.topListeners as TopListenerEntry[])
    .filter((u) => {
      if (opts.monetized === "monetized" && !u.isMonetized) return false;
      if (opts.monetized === "unmonetized" && u.isMonetized) return false;
      if (!qLower) return true;
      const hay = `${u.displayName} ${u.username || ""} ${u.userEmail}`.toLowerCase();
      return hay.includes(qLower);
    })
    .sort((a, b) => {
      if (opts.sort === "time") {
        return b.totalFocusSeconds - a.totalFocusSeconds || b.totalEarned - a.totalEarned;
      }
      if (opts.sort === "views") {
        return b.totalViews - a.totalViews || b.totalEarned - a.totalEarned;
      }
      if (opts.sort === "clicks") {
        return b.totalClicks - a.totalClicks || b.totalViews - a.totalViews;
      }
      if (opts.sort === "buy_clicks") {
        return b.buyClicks - a.buyClicks || b.totalClicks - a.totalClicks;
      }
      if (opts.sort === "platform_earned") {
        return b.platformRetainedRevenue - a.platformRetainedRevenue || b.totalViews - a.totalViews;
      }
      return b.totalEarned - a.totalEarned || b.totalFocusSeconds - a.totalFocusSeconds;
    });

  const items = filtered.slice(from, to + 1);
  return {
    success: true,
    mode: "fallback" as const,
    page: opts.page,
    limit: opts.limit,
    total: filtered.length,
    hasMore: from + items.length < filtered.length,
    items,
  };
}

export async function GET(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const { searchParams } = new URL(req.url);
    const view = (searchParams.get("view") || "full").trim().toLowerCase();
    const fresh = searchParams.get("fresh") === "true" || searchParams.get("refresh") === "true";
    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "25", 10) || 25));
    const status = (searchParams.get("status") || "all").trim().toLowerCase();
    const category = (searchParams.get("category") || "all").trim().toLowerCase();
    const sort = (searchParams.get("sort") || "").trim().toLowerCase();
    const monetized = (searchParams.get("monetized") || "all").trim().toLowerCase();
    const search = searchParams.get("search") || "";
    const email = searchParams.get("email") || "";

    const dbClient = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;

    if (view === "summary") {
      const payload = await handleSummaryView(dbClient, fresh);
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    if (view === "advertisers") {
      const payload = await handleAdvertisersView(dbClient, {
        page,
        limit,
        status,
        category,
        search,
        fresh,
      });
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    if (view === "advertiser_ads") {
      const payload = await handleAdvertiserAdsView(dbClient, email);
      if (!payload.success) {
        return NextResponse.json(payload, { status: 400, headers: NO_STORE_HEADERS });
      }
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    if (view === "campaigns") {
      const payload = await handleCampaignsView(dbClient, {
        page,
        limit,
        status,
        category,
        sort: sort || "spend",
        search,
      });
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    if (view === "listeners") {
      const payload = await handleListenersView(dbClient, {
        page,
        limit,
        sort: sort || "earned",
        monetized,
        search,
        fresh,
      });
      return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
    }

    // Legacy "full" view retained for backwards compatibility
    const { snapshot, cached } = await getOrComputeFallbackSnapshot(dbClient, fresh);
    return NextResponse.json(
      {
        success: true,
        cached,
        ...snapshot,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("❌ Error in GET /api/admin/market-intelligence:", err);
    return NextResponse.json(
      { error: "Failed to load market intelligence" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
