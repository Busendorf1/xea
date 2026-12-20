import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { verifyAdminUser } from "@/lib/authHelper";
import redisConnection from "@/lib/redis";
import {
  CLICK_TYPE_TO_COLUMN,
  getGlobalPendingMetricsTotals,
} from "@/lib/impressionBuffer";
import { getGlobalPendingFraudInterceptedTotal } from "@/lib/security/fraudTelemetry";
import { getPaayhPlatformFeeSummary } from "@/lib/payment/platformFeeService";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const ALL_CLICK_COLUMNS = Array.from(
  new Set([...Object.values(CLICK_TYPE_TO_COLUMN), "clicks_poll"])
);
const LEGACY_CLICK_COLUMNS = ALL_CLICK_COLUMNS.filter((col) => col !== "clicks_poll");

interface DbCampaignAggregates {
  succeeded: boolean;
  totalViews: number;
  totalCtaClicks: number;
  totalPollVotes: number;
  totalFraudIntercepted: number;
  totalAdSpend: number;
}

async function fetchDbCampaignAggregates(dbClient: any): Promise<DbCampaignAggregates> {
  const empty: DbCampaignAggregates = {
    succeeded: false,
    totalViews: 0,
    totalCtaClicks: 0,
    totalPollVotes: 0,
    totalFraudIntercepted: 0,
    totalAdSpend: 0,
  };

  if (!dbClient) return empty;

  // Prefer O(1) Postgres SQL aggregation RPC (safe at 500M+ rows) before bounded JS fallback
  if (typeof dbClient.rpc === "function") {
    try {
      const { data: rpcAgg, error: rpcAggErr } = await dbClient.rpc("get_admin_campaign_aggregates");
      if (!rpcAggErr && rpcAgg && typeof rpcAgg === "object") {
        return {
          succeeded: true,
          totalViews: Math.max(0, Number(rpcAgg.totalViews ?? rpcAgg.total_views ?? 0) || 0),
          totalCtaClicks: Math.max(0, Number(rpcAgg.totalCtaClicks ?? rpcAgg.total_cta_clicks ?? 0) || 0),
          totalPollVotes: Math.max(0, Number(rpcAgg.totalPollVotes ?? rpcAgg.total_poll_votes ?? 0) || 0),
          totalFraudIntercepted: Math.max(
            0,
            Number(rpcAgg.totalFraudIntercepted ?? rpcAgg.total_fraud_intercepted ?? 0) || 0
          ),
          totalAdSpend: Number(
            Math.max(0, Number(rpcAgg.totalAdSpend ?? rpcAgg.total_ad_spend ?? 0) || 0).toFixed(2)
          ),
        };
      }
    } catch {}
  }

  if (typeof dbClient.from !== "function") return empty;

  const baseCols = [
    "impression_count",
    "total_cost",
    "boosted_amount",
    "is_admin_post",
    ...LEGACY_CLICK_COLUMNS,
  ];
  const fullSelect = [
    ...baseCols,
    "clicks_poll",
    "poll_total_votes",
    "fraud_intercepted_count",
  ].join(", ");
  const fallbackSelect = baseCols.join(", ");

  const queryTable = async (table: "addsactive" | "completed_ads") => {
    try {
      let res = await dbClient.from(table).select(fullSelect).limit(5000);
      if (
        res?.error &&
        (res.error.code === "42703" || String(res.error.message || "").includes("does not exist"))
      ) {
        res = await dbClient.from(table).select(fallbackSelect).limit(5000);
      }
      if (res?.error || !Array.isArray(res?.data)) return null;
      return res.data as Array<Record<string, any>>;
    } catch {
      return null;
    }
  };

  const [activeRows, completedRows] = await Promise.all([
    queryTable("addsactive"),
    queryTable("completed_ads"),
  ]);

  if (!activeRows && !completedRows) return empty;

  let totalViews = 0;
  let totalCtaClicks = 0;
  let totalPollVotes = 0;
  let totalFraudIntercepted = 0;
  let totalAdSpend = 0;

  for (const row of [...(activeRows || []), ...(completedRows || [])]) {
    if (!row) continue;
    totalViews += Math.max(0, Number(row.impression_count || 0));
    for (const col of ALL_CLICK_COLUMNS) {
      totalCtaClicks += Math.max(0, Number(row[col] || 0));
    }
    totalPollVotes += Math.max(
      0,
      Number(row.poll_total_votes || 0),
      Number(row.clicks_poll || 0)
    );
    totalFraudIntercepted += Math.max(0, Number(row.fraud_intercepted_count || 0));
    if (!row.is_admin_post) {
      totalAdSpend +=
        Math.max(0, Number(row.total_cost || 0)) + Math.max(0, Number(row.boosted_amount || 0));
    }
  }

  return {
    succeeded: true,
    totalViews,
    totalCtaClicks,
    totalPollVotes,
    totalFraudIntercepted,
    totalAdSpend: Number(totalAdSpend.toFixed(2)),
  };
}

async function applyLiveRedisMetricsOverlay(baseStats: Record<string, any>) {
  const [pendingMetrics, pendingFraud] = await Promise.all([
    getGlobalPendingMetricsTotals().catch(() => ({
      pendingImpressions: 0,
      pendingClicks: 0,
      pendingClicksByType: {} as Record<string, number>,
      pendingHighlightImpressions: 0,
    })),
    getGlobalPendingFraudInterceptedTotal().catch(() => 0),
  ]);

  const baseViews = Math.max(
    0,
    Number(
      baseStats.totalViews ??
        baseStats.totalSeen ??
        (typeof baseStats._legacyActiveImpressions === "number" ? baseStats._legacyActiveImpressions : 0)
    ) || 0
  );
  const baseCtaClicks = Math.max(0, Number(baseStats.totalCtaClicks ?? 0) || 0);
  const basePollVotes = Math.max(0, Number(baseStats.totalPollVotes ?? 0) || 0);
  const baseFraud = Math.max(0, Number(baseStats.totalFraudIntercepted ?? 0) || 0);
  const baseSpend = Math.max(0, Number(baseStats.totalAdSpend ?? 0) || 0);

  const pendingPollClicks = Math.max(
    0,
    Number((pendingMetrics.pendingClicksByType as Record<string, number> | undefined)?.poll || 0)
  );
  const liveViews = baseViews + Math.max(0, Number(pendingMetrics.pendingImpressions || 0));
  const liveCtaClicks = baseCtaClicks + Math.max(0, Number(pendingMetrics.pendingClicks || 0));
  const livePollVotes = basePollVotes + pendingPollClicks;
  const liveCtr = liveViews > 0 ? Number(((liveCtaClicks / liveViews) * 100).toFixed(2)) : 0;
  const liveFraud = baseFraud + Math.max(0, Number(pendingFraud || 0));

  const { _legacyActiveImpressions: _omit, ...rest } = baseStats;

  return {
    ...rest,
    totalViews: liveViews,
    totalSeen: liveViews,
    totalCtaClicks: liveCtaClicks,
    totalClicks: liveCtaClicks,
    totalPollVotes: livePollVotes,
    ctr: liveCtr,
    clickRate: liveCtr,
    totalFraudIntercepted: liveFraud,
    totalAdSpend: Number(baseSpend.toFixed(2)),
    pendingHighlightImpressions: Math.max(0, Number(pendingMetrics.pendingHighlightImpressions || 0)),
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
    const fresh = searchParams.get("fresh") === "true";
    const cacheKey = "admin:overview:stats:v2";

    // 1. Try fetching base DB stats from Redis cache (60-second TTL unless fresh requested),
    //    then ALWAYS overlay live un-flushed Redis impression/click/fraud buffers before returning.
    if (!fresh) {
      try {
        const cachedStats = await redisConnection.get(cacheKey);
        if (cachedStats) {
          const parsed = JSON.parse(cachedStats);
          const overlaid = await applyLiveRedisMetricsOverlay(parsed);
          return NextResponse.json(
            {
              ...overlaid,
              cached: true,
            },
            { headers: NO_STORE_HEADERS }
          );
        }
      } catch (e) {
        console.warn("⚠️ Redis admin stats cache read error:", e);
      }
    }

    const dbClient = fresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);

    // 2. Cache Miss or Fresh requested: Run single-pass Postgres RPC first.
    //    Only call fetchDbCampaignAggregates when the RPC fails or omits aggregate fields (500M+ safe).
    const { data: rpcStats, error: rpcError } = await dbClient.rpc("get_admin_overview_stats");

    if (!rpcError && rpcStats) {
      const hasRpcAggregates =
        typeof rpcStats.totalViews === "number" &&
        typeof rpcStats.totalCtaClicks === "number" &&
        typeof rpcStats.totalPollVotes === "number" &&
        typeof rpcStats.totalFraudIntercepted === "number" &&
        typeof rpcStats.totalAdSpend === "number";

      const dbAgg = hasRpcAggregates ? null : await fetchDbCampaignAggregates(dbClient);

      const resolvedBaseViews = dbAgg?.succeeded
        ? Math.max(dbAgg.totalViews, Number(rpcStats.totalViews ?? rpcStats.totalSeen ?? 0) || 0)
        : Number(rpcStats.totalViews ?? rpcStats.totalSeen ?? rpcStats.totalClicks ?? 0) || 0;
      const resolvedBaseCtaClicks = dbAgg?.succeeded
        ? Math.max(dbAgg.totalCtaClicks, Number(rpcStats.totalCtaClicks ?? 0) || 0)
        : Number(rpcStats.totalCtaClicks ?? 0) || 0;
      const resolvedBasePollVotes = dbAgg?.succeeded
        ? Math.max(dbAgg.totalPollVotes, Number(rpcStats.totalPollVotes ?? 0) || 0)
        : Number(rpcStats.totalPollVotes ?? 0) || 0;
      const resolvedBaseFraud = dbAgg?.succeeded
        ? Math.max(dbAgg.totalFraudIntercepted, Number(rpcStats.totalFraudIntercepted ?? 0) || 0)
        : Number(rpcStats.totalFraudIntercepted ?? 0) || 0;
      const resolvedBaseSpend = dbAgg?.succeeded
        ? Math.max(dbAgg.totalAdSpend, Number(rpcStats.totalAdSpend ?? 0) || 0)
        : Number(rpcStats.totalAdSpend ?? 0) || 0;

      const baseStatsData = {
        ...rpcStats,
        totalViews: resolvedBaseViews,
        totalSeen: resolvedBaseViews,
        totalCtaClicks: resolvedBaseCtaClicks,
        totalClicks: resolvedBaseCtaClicks,
        totalPollVotes: resolvedBasePollVotes,
        totalFraudIntercepted: resolvedBaseFraud,
        totalAdSpend: resolvedBaseSpend,
        cached: false,
      };

      // Cache PRE-overlay DB snapshot so subsequent cache hits never double-count pending Redis deltas
      try {
        await Promise.allSettled([
          redisConnection.set(cacheKey, JSON.stringify(baseStatsData), "EX", 60),
          redisConnection.set("admin:overview:stats", JSON.stringify(baseStatsData), "EX", 60),
        ]);
      } catch (e) {
        console.warn("⚠️ Redis admin stats cache write error:", e);
      }

      const [liveStats, platformFeeSummary] = await Promise.all([
        applyLiveRedisMetricsOverlay(baseStatsData),
        getPaayhPlatformFeeSummary().catch(() => null),
      ]);
      return NextResponse.json(
        { ...liveStats, platformFeeSummary, cached: false },
        { headers: NO_STORE_HEADERS }
      );
    }

    console.warn("⚠️ get_admin_overview_stats RPC fallback triggered:", rpcError?.message);

    // 3. Fallback: Execute fast parallel count queries using head: true (zero row payload, no JS array reduction)
    const dbAgg = await fetchDbCampaignAggregates(dbClient);
    const [
      { count: totalUsersCnt },
      { count: monetizedUsersCnt },
      { count: suspendedUsersCnt },
      { count: pAdsCount },
      { count: aAdsCount },
      { count: pHighlightsCount },
      { count: aHighlightsCount },
      { count: pausedAddsCnt },
      { count: pausedActiveCnt },
      { count: reportsCnt },
      { count: ticketsCnt },
    ] = await Promise.all([
      dbClient.from("users").select("*", { count: "estimated", head: true }),
      dbClient.from("users").select("*", { count: "estimated", head: true }).or("monetized.eq.yes,monetized.eq.true"),
      dbClient.from("users").select("*", { count: "estimated", head: true }).gt("suspended_until", new Date().toISOString()),
      dbClient.from("adds").select("*", { count: "exact", head: true }),
      dbClient.from("addsactive").select("*", { count: "exact", head: true }),
      dbClient.from("news").select("*", { count: "exact", head: true }),
      dbClient.from("newsactive").select("*", { count: "exact", head: true }),
      dbClient.from("adds").select("*", { count: "exact", head: true }).eq("is_paused", true),
      dbClient.from("addsactive").select("*", { count: "exact", head: true }).eq("is_paused", true),
      dbClient.from("ad_reports").select("*", { count: "exact", head: true }),
      dbClient.from("help_tickets").select("*", { count: "exact", head: true }),
    ]);

    const baseStatsData = {
      totalUsers: totalUsersCnt || 0,
      monetizedUsers: monetizedUsersCnt || 0,
      suspendedUsers: suspendedUsersCnt || 0,
      totalBalance: 0,
      totalWithdrawal: 0,
      pendingAdsCount: pAdsCount || 0,
      activeAdsCount: aAdsCount || 0,
      pendingHighlightsCount: pHighlightsCount || 0,
      activeHighlightsCount: aHighlightsCount || 0,
      totalViews: dbAgg.succeeded ? dbAgg.totalViews : 0,
      totalSeen: dbAgg.succeeded ? dbAgg.totalViews : 0,
      totalCtaClicks: dbAgg.succeeded ? dbAgg.totalCtaClicks : 0,
      totalClicks: dbAgg.succeeded ? dbAgg.totalCtaClicks : 0,
      totalPollVotes: dbAgg.succeeded ? dbAgg.totalPollVotes : 0,
      totalMutuals: 0,
      clickRate: 0,
      ctr: 0,
      totalFraudIntercepted: dbAgg.succeeded ? dbAgg.totalFraudIntercepted : 0,
      totalAdSpend: dbAgg.succeeded ? dbAgg.totalAdSpend : 0,
      reportedCount: reportsCnt || 0,
      helpTicketsCount: ticketsCnt || 0,
      pausedAdsCount: (pausedAddsCnt || 0) + (pausedActiveCnt || 0),
      metricsDegraded: true,
      timestamp: new Date().toISOString(),
    };

    try {
      await Promise.allSettled([
        redisConnection.set(cacheKey, JSON.stringify(baseStatsData), "EX", 60),
        redisConnection.set("admin:overview:stats", JSON.stringify(baseStatsData), "EX", 60),
      ]);
    } catch (e) {
      console.warn("⚠️ Redis admin stats cache write error:", e);
    }

    const [liveStats, platformFeeSummary] = await Promise.all([
      applyLiveRedisMetricsOverlay(baseStatsData),
      getPaayhPlatformFeeSummary().catch(() => null),
    ]);
    return NextResponse.json(
      {
        ...liveStats,
        platformFeeSummary,
        cached: false,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("❌ Error in GET /api/admin/stats:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
