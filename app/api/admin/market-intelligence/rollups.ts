import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  computeAdFinancials,
  computeBoostHighlightPriceIndex,
  computeCategoryMarketBoard,
  type CategoryCirculationRow,
  type PlatformFinancialSummary,
} from "@/lib/admin/adminMarketMetrics";
import {
  CACHE_KEY_FULL,
  CACHE_KEY_SUMMARY,
  CACHE_TTL_SECONDS,
  ROLLUP_STALE_MS,
  getAdminCategoryMarketRates,
  getOrComputeFallbackSnapshot,
  safeSelectTable,
} from "./snapshot";

export function mapSummaryRollupToSummary(row: Record<string, any>): PlatformFinancialSummary {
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
  const platformFee15Benchmark = Math.round(spentSoFarDelivered * 0.18 * 100) / 100;
  const netCompanyAdFee13_5Pct = Math.round(spentSoFarDelivered * 0.162 * 100) / 100;
  const affiliatePoolRaw = Math.max(0, Number(row.affiliate_pool_earned || 0));
  const affiliatePool1_5Pct =
    affiliatePoolRaw > 0 ? affiliatePoolRaw : Math.round(spentSoFarDelivered * 0.018 * 100) / 100;
  const agentFollowerPoolEarned = Math.max(0, Number(row.agent_follower_pool_earned || 0));
  const unmonetizedPlatformEarned = Math.max(0, Number(row.unmonetized_platform_earned || 0));
  const unmonetizedViewsCount = Math.max(0, Number(row.unmonetized_views_count || 0));

  const platformEarnedRealized =
    Math.round(Math.max(0, spentSoFarDelivered - totalEarningsCredited) * 100) / 100;
  const forfeitedAbsorbed = Math.max(0, Number(row.forfeited_absorbed || 0));
  const platformTotalEarnedIncludingHighlights =
    Math.round((platformEarnedRealized + highlightsSpend + forfeitedAbsorbed) * 100) / 100;

  const marginRatio = 0.18 / 0.82;
  const platformEarningAccruingMinFee = Math.round(inCirculationTotal * 0.18 * 100) / 100;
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
  const yetToBePaidOutActiveEarnerPool = Math.round(inCirculationTotal * 0.82 * 100) / 100;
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

export function mapCategoryRollups(rows: Array<Record<string, any>>): CategoryCirculationRow[] {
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

export async function isRollupReady(dbClient: any): Promise<{ ready: boolean; updatedAt: string | null }> {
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

const ROLLUP_SUMMARY_COLS =
  "id, in_circulation_total, being_spent_committed, being_spent_consumed, pending_approval_budget, concluded_ads_spend, ads_boosted_spend, ads_bidded_spend, bidded_ads_count, highlights_spend, highlights_payment_revenue, active_highlights_spend, pending_highlights_budget, pending_highlights_count, concluded_highlights_spend, highlights_boosted_spend, highlights_bidded_spend, bidded_highlights_count, active_bidding_pool_worth, total_bidding_pool_worth, total_boosted_pool_worth, worth_per_second, total_earnings_credited, earnings_credited_today, earnings_credited_7d, earnings_credited_30d, total_paid_out_withdrawals, yet_to_be_paid_out_pending_withdrawals, yet_to_be_paid_out_wallet_balances, affiliate_pool_earned, agent_follower_pool_earned, unmonetized_platform_earned, unmonetized_views_count, total_attention_seconds, total_paid_views, forfeited_absorbed, treasury_balance, active_ads_count, concluded_ads_count, pending_ads_count, active_highlights_count, total_advertisers_count, active_advertisers_count, updated_at";

const ROLLUP_CATEGORY_COLS =
  "category, label, is_highlight_row, active_ads_count, concluded_ads_count, pending_ads_count, in_circulation, being_spent_committed, being_spent_consumed, spent_so_far, total_views, total_cta_clicks, avg_cpi, total_focus_seconds";

const ROLLUP_REFRESH_LOCK_KEY = "lock:admin:market_rollups:refresh:v1";
const ROLLUP_REFRESH_LOCK_TTL_SEC = 120;
const ROLLUP_REFRESH_TIMEOUT_LOCK_TTL_SEC = 45;
const ROLLUP_REFRESH_TIMEOUT_MS = 15_000;

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

/**
 * Triggers `refresh_admin_market_rollups` behind a distributed Redis single-flight lock
 * (`SET NX EX`) so concurrent requests or HTTP POST/cron callers can never stampede Postgres.
 * Releases the lock via atomic Lua compare-and-delete and invalidates both summary and full caches.
 * Never call this directly from an un-locked HTTP GET path.
 */
export async function triggerLockedMarketRollupsRefresh(): Promise<{
  refreshed: boolean;
  skipped?: boolean;
  reason?: string;
}> {
  if (typeof supabaseAdmin?.rpc !== "function") {
    return { refreshed: false, skipped: true, reason: "rpc_unavailable" };
  }

  let lockAcquired = false;
  let timedOut = false;
  const lockOwner = crypto.randomUUID();
  if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
    const res = await redisConnection
      .set(ROLLUP_REFRESH_LOCK_KEY, lockOwner, "EX", ROLLUP_REFRESH_LOCK_TTL_SEC, "NX")
      .catch(() => null);
    if (res !== "OK" && res !== 1) {
      return { refreshed: false, skipped: true, reason: "refresh_locked" };
    }
    lockAcquired = true;
  } else if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
    return { refreshed: false, skipped: true, reason: "lock_unavailable" };
  }

  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    const rpcRes = (await Promise.race([
      Promise.resolve(supabaseAdmin.rpc("refresh_admin_market_rollups")),
      new Promise<{ error: { message: string }; timedOut: true }>((resolve) => {
        timeoutId = setTimeout(
          () => resolve({ error: { message: "rollup_refresh_timeout" }, timedOut: true }),
          ROLLUP_REFRESH_TIMEOUT_MS
        );
      }),
    ])) as { error?: { message?: string } | null; timedOut?: boolean } | null;

    if (rpcRes?.timedOut) {
      timedOut = true;
      return { refreshed: false, reason: "rollup_refresh_timeout" };
    }
    if (rpcRes?.error) {
      return { refreshed: false, reason: rpcRes.error.message || "rpc_error" };
    }
    if (isRedisReady() && typeof (redisConnection as any)?.del === "function") {
      await Promise.allSettled([
        redisConnection.del(CACHE_KEY_SUMMARY).catch(() => {}),
        redisConnection.del(CACHE_KEY_FULL).catch(() => {}),
      ]);
    }
    return { refreshed: true };
  } catch (err: any) {
    return { refreshed: false, reason: err?.message || "rpc_exception" };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (lockAcquired && isRedisReady()) {
      if (timedOut) {
        // Postgres statement_timeout is 45s; keep the lock alive until the in-flight RPC
        // finishes so concurrent callers cannot stampede Postgres with overlapping rollups.
        if (typeof (redisConnection as any)?.expire === "function") {
          await (redisConnection as any)
            .expire(ROLLUP_REFRESH_LOCK_KEY, ROLLUP_REFRESH_TIMEOUT_LOCK_TTL_SEC)
            .catch(() => {});
        }
      } else if (typeof (redisConnection as any)?.eval === "function") {
        await (redisConnection as any)
          .eval(RELEASE_LOCK_LUA, 1, ROLLUP_REFRESH_LOCK_KEY, lockOwner)
          .catch(() => {});
      } else if (typeof (redisConnection as any)?.get === "function") {
        const cur = await redisConnection.get(ROLLUP_REFRESH_LOCK_KEY).catch(() => null);
        if (cur === lockOwner) {
          await redisConnection.del(ROLLUP_REFRESH_LOCK_KEY).catch(() => {});
        }
      }
    }
  }
}

export async function handleSummaryView(dbClient: any, fresh: boolean) {
  if (!fresh && isRedisReady()) {
    try {
      const raw = await redisConnection.get(CACHE_KEY_SUMMARY);
      if (raw) {
        return { ...JSON.parse(raw), cached: true };
      }
    } catch {}
  }

  try {
    // Strictly read-only on HTTP GET: never trigger an un-locked refresh_admin_market_rollups RPC here.
    const summaryRes = await dbClient
      .from("admin_market_summary_rollup")
      .select(ROLLUP_SUMMARY_COLS)
      .eq("id", 1)
      .maybeSingle();

    const updatedMs = summaryRes?.data?.updated_at ? Date.parse(String(summaryRes.data.updated_at)) : 0;
    const isStale = !Number.isFinite(updatedMs) || Date.now() - updatedMs > ROLLUP_STALE_MS;

    if (!summaryRes?.error && summaryRes?.data) {
      let summaryDegraded = false;
      const [catRes, marketRates, activeBoardAdsRows, activeBoardHlRows] = await Promise.all([
        dbClient.from("admin_category_circulation_rollup").select(ROLLUP_CATEGORY_COLS),
        getAdminCategoryMarketRates(dbClient, fresh),
        safeSelectTable(
          dbClient,
          "addsactive",
          "id, ad_type, is_admin_post, is_bidded, bid_price, boosted_amount, total_cost, cost_per_impression, impressions, impression_count, created_at, completed_at",
          "id, ad_type, is_admin_post, is_bidded, bid_price, boosted_amount, total_cost, cost_per_impression, impressions, impression_count, created_at, completed_at",
          {
            limit: 1000,
            orderCol: "created_at",
            ascending: false,
            onError: () => {
              summaryDegraded = true;
            },
          }
        ),
        safeSelectTable(
          dbClient,
          "newsactive",
          "id, is_admin_post, is_bidded, bid_price, total_cost, boosted_amount, campaign_days",
          "id, is_admin_post, bid_price, total_cost, campaign_days",
          {
            limit: 500,
            orderCol: "created_at",
            ascending: false,
            onError: () => {
              summaryDegraded = true;
            },
          }
        ),
      ]);
      if (catRes?.error || !Array.isArray(catRes?.data)) {
        summaryDegraded = true;
      }
      const categories = !catRes?.error && Array.isArray(catRes?.data) ? mapCategoryRollups(catRes.data) : [];
      const activeBoardAds = activeBoardAdsRows
        .filter((r) => !r?.is_admin_post && !r?.completed_at)
        .map((r) => computeAdFinancials(r, "addsactive"));
      const categoryMarketBoard = computeCategoryMarketBoard({
        marketRates,
        activeAds: activeBoardAds,
        activeHighlights: activeBoardHlRows,
      });
      const boostHighlightPriceIndex = computeBoostHighlightPriceIndex({
        activeAds: activeBoardAds,
        activeHighlights: activeBoardHlRows,
      });
      const payload = {
        success: true,
        mode: "rollup" as const,
        cached: false,
        stale: isStale,
        ...(summaryDegraded ? { degraded: true } : {}),
        summary: mapSummaryRollupToSummary(summaryRes.data),
        categories,
        categoryMarketBoard,
        boostHighlightPriceIndex,
        generatedAt: summaryRes.data.updated_at || new Date().toISOString(),
      };
      if (!summaryDegraded && isRedisReady()) {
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
    degraded: true,
    degradedReason: snapshot.degradedReason || "rollup_unavailable_bounded_sample",
    cached,
    summary: snapshot.summary,
    categories: snapshot.categories,
    categoryMarketBoard: snapshot.categoryMarketBoard,
    boostHighlightPriceIndex: snapshot.boostHighlightPriceIndex,
    generatedAt: snapshot.generatedAt,
  };
}
