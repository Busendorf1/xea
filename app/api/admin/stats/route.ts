import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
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
  degraded: boolean;
  truncated: boolean;
  source: "rpc_aggregates" | "bounded_fallback" | "unavailable";
  totalViews: number;
  totalCtaClicks: number;
  totalPollVotes: number;
  totalFraudIntercepted: number;
  totalAdSpend: number;
}

const FALLBACK_AGGREGATE_ROW_LIMIT = 1000;

async function fetchDbCampaignAggregates(dbClient: any): Promise<DbCampaignAggregates> {
  const empty: DbCampaignAggregates = {
    succeeded: false,
    degraded: true,
    truncated: false,
    source: "unavailable",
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
        const aggDegraded = Boolean(rpcAgg.metricsDegraded ?? rpcAgg.metrics_degraded);
        return {
          succeeded: true,
          degraded: aggDegraded,
          truncated: false,
          source: "rpc_aggregates",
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
    "id",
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
      let res = await dbClient.from(table).select(fullSelect).limit(FALLBACK_AGGREGATE_ROW_LIMIT);
      if (
        res?.error &&
        (res.error.code === "42703" || String(res.error.message || "").includes("does not exist"))
      ) {
        res = await dbClient.from(table).select(fallbackSelect).limit(FALLBACK_AGGREGATE_ROW_LIMIT);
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

  const truncated =
    (activeRows?.length || 0) >= FALLBACK_AGGREGATE_ROW_LIMIT ||
    (completedRows?.length || 0) >= FALLBACK_AGGREGATE_ROW_LIMIT;

  let totalViews = 0;
  let totalCtaClicks = 0;
  let totalPollVotes = 0;
  let totalFraudIntercepted = 0;
  let totalAdSpend = 0;
  const activeIds = new Set<string>();

  const accumulateRow = (row: Record<string, any>) => {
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
  };

  for (const row of activeRows || []) {
    if (!row) continue;
    if (row.id !== undefined && row.id !== null && String(row.id) !== "") {
      activeIds.add(String(row.id));
    }
    accumulateRow(row);
  }
  for (const row of completedRows || []) {
    if (!row) continue;
    const id = row.id !== undefined && row.id !== null ? String(row.id) : "";
    if (id && activeIds.has(id)) continue;
    accumulateRow(row);
  }

  // Bounded JS fallback can never guarantee deduplicated platform-wide accuracy at scale;
  // ALWAYS flag degraded: true (and truncated: true when hitting the row cap).
  return {
    succeeded: true,
    degraded: true,
    truncated,
    source: "bounded_fallback",
    totalViews,
    totalCtaClicks,
    totalPollVotes,
    totalFraudIntercepted,
    totalAdSpend: Number(totalAdSpend.toFixed(2)),
  };
}

const PENDING_OVERLAY_CACHE_KEY = "admin:overview:pending_overlay:v1";
const PENDING_OVERLAY_CACHE_TTL_SEC = 15;

interface PendingOverlaySnapshot {
  pendingImpressions: number;
  pendingClicks: number;
  pendingClicksByType: Record<string, number>;
  pendingHighlightImpressions: number;
  pendingFraud: number;
}

async function getPendingOverlaySnapshot(useCache: boolean): Promise<PendingOverlaySnapshot> {
  if (useCache && typeof (redisConnection as any)?.get === "function") {
    try {
      const raw = await redisConnection.get(PENDING_OVERLAY_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as PendingOverlaySnapshot;
        if (parsed && typeof parsed.pendingImpressions === "number") {
          return parsed;
        }
      }
    } catch {}
  }

  const [pendingMetrics, pendingFraud] = await Promise.all([
    getGlobalPendingMetricsTotals().catch(() => ({
      pendingImpressions: 0,
      pendingClicks: 0,
      pendingClicksByType: {} as Record<string, number>,
      pendingHighlightImpressions: 0,
    })),
    getGlobalPendingFraudInterceptedTotal().catch(() => 0),
  ]);

  const snapshot: PendingOverlaySnapshot = {
    pendingImpressions: Math.max(0, Number(pendingMetrics.pendingImpressions || 0)),
    pendingClicks: Math.max(0, Number(pendingMetrics.pendingClicks || 0)),
    pendingClicksByType: (pendingMetrics.pendingClicksByType || {}) as Record<string, number>,
    pendingHighlightImpressions: Math.max(0, Number(pendingMetrics.pendingHighlightImpressions || 0)),
    pendingFraud: Math.max(0, Number(pendingFraud || 0)),
  };

  if (typeof (redisConnection as any)?.set === "function") {
    redisConnection
      .set(PENDING_OVERLAY_CACHE_KEY, JSON.stringify(snapshot), "EX", PENDING_OVERLAY_CACHE_TTL_SEC)
      .catch(() => {});
  }

  return snapshot;
}

async function applyLiveRedisMetricsOverlay(
  baseStats: Record<string, any>,
  options?: { usePendingCache?: boolean }
) {
  const pending = await getPendingOverlaySnapshot(Boolean(options?.usePendingCache));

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
    Number(pending.pendingClicksByType?.poll || 0)
  );
  const liveViews = baseViews + pending.pendingImpressions;
  const liveCtaClicks = baseCtaClicks + pending.pendingClicks;
  const livePollVotes = basePollVotes + pendingPollClicks;
  const liveCtr = liveViews > 0 ? Number(((liveCtaClicks / liveViews) * 100).toFixed(2)) : 0;
  const liveFraud = baseFraud + pending.pendingFraud;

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
    pendingHighlightImpressions: pending.pendingHighlightImpressions,
  };
}

import { requireAdminAccess } from "@/lib/security/adminRbac";

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const fresh = searchParams.get("fresh") === "true";
    const cacheKey = "admin:overview:stats:v2";

    // 1. Try fetching base DB stats from Redis cache (60-second TTL unless fresh requested),
    //    then overlay cached/bounded live Redis impression/click/fraud deltas before returning.
    if (!fresh) {
      try {
        const cachedStats = await redisConnection.get(cacheKey);
        if (cachedStats) {
          const parsed = JSON.parse(cachedStats);
          const hasCachedFeeSummary =
            parsed?.platformFeeSummary !== undefined && parsed?.platformFeeSummary !== null;
          const [overlaid, platformFeeSummary] = await Promise.all([
            applyLiveRedisMetricsOverlay(parsed, { usePendingCache: true }),
            hasCachedFeeSummary
              ? Promise.resolve(parsed.platformFeeSummary)
              : getPaayhPlatformFeeSummary().catch(() => null),
          ]);
          return NextResponse.json(
            {
              ...overlaid,
              platformFeeSummary,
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
        : Number(rpcStats.totalViews ?? rpcStats.totalSeen ?? 0) || 0;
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

      // Preserve the legacy rollup active_impressions + active_mutuals value under an unambiguous field
      // while keeping totalClicks aligned to totalCtaClicks for existing UI & API consumers.
      const legacyActiveImpressionsAndMutuals =
        rpcStats.source === "rollup" && typeof rpcStats.totalClicks === "number"
          ? Math.max(0, Number(rpcStats.totalClicks) || 0)
          : undefined;

      const rpcDegraded =
        Boolean(rpcStats.metricsDegraded) ||
        (!hasRpcAggregates && (!dbAgg?.succeeded || dbAgg.degraded));
      const rpcTruncated = Boolean(dbAgg?.truncated);

      const baseStatsData = {
        ...rpcStats,
        totalViews: resolvedBaseViews,
        totalSeen: resolvedBaseViews,
        totalCtaClicks: resolvedBaseCtaClicks,
        totalClicks: resolvedBaseCtaClicks,
        ...(legacyActiveImpressionsAndMutuals !== undefined
          ? { legacyActiveImpressionsAndMutuals }
          : {}),
        totalPollVotes: resolvedBasePollVotes,
        totalFraudIntercepted: resolvedBaseFraud,
        totalAdSpend: resolvedBaseSpend,
        metricsSource: hasRpcAggregates ? (rpcStats.source || "rollup") : (dbAgg?.source || "unavailable"),
        ...(rpcDegraded ? { metricsDegraded: true } : {}),
        ...(rpcTruncated ? { truncated: true } : {}),
        cached: false,
      };

      const [liveStats, platformFeeSummary] = await Promise.all([
        applyLiveRedisMetricsOverlay(baseStatsData, { usePendingCache: false }),
        getPaayhPlatformFeeSummary({ bypassCache: fresh }).catch(() => null),
      ]);

      // Cache PRE-overlay DB snapshot + platformFeeSummary only when non-degraded so
      // transient RPC/aggregate failures never poison Redis for 60s.
      if (!rpcDegraded) {
        const cachePayload = { ...baseStatsData, platformFeeSummary };
        try {
          await Promise.allSettled([
            redisConnection.set(cacheKey, JSON.stringify(cachePayload), "EX", 60),
            redisConnection.set("admin:overview:stats", JSON.stringify(cachePayload), "EX", 60),
          ]);
        } catch (e) {
          console.warn("⚠️ Redis admin stats cache write error:", e);
        }
      }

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
      dbClient.from("users").select("id", { count: "estimated", head: true }),
      dbClient
        .from("users")
        .select("id", { count: "estimated", head: true })
        .or("monetized.eq.yes,monetized.eq.true,monetized.eq.1,monetized.eq.t"),
      dbClient.from("users").select("id", { count: "estimated", head: true }).gt("suspended_until", new Date().toISOString()),
      dbClient.from("adds").select("id", { count: "estimated", head: true }).is("completed_at", null),
      dbClient.from("addsactive").select("id", { count: "estimated", head: true }).is("completed_at", null),
      dbClient.from("news").select("id", { count: "estimated", head: true }),
      dbClient.from("newsactive").select("id", { count: "estimated", head: true }),
      dbClient.from("adds").select("id", { count: "estimated", head: true }).eq("is_paused", true).is("completed_at", null),
      dbClient.from("addsactive").select("id", { count: "estimated", head: true }).eq("is_paused", true).is("completed_at", null),
      dbClient
        .from("ad_reports")
        .select("id", { count: "estimated", head: true })
        .or("status.eq.pending,status.is.null"),
      dbClient
        .from("help_tickets")
        .select("id", { count: "estimated", head: true })
        .or("status.neq.closed,status.is.null"),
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
      metricsSource: dbAgg.source,
      metricsDegraded: true,
      ...(dbAgg.truncated ? { truncated: true } : {}),
      timestamp: new Date().toISOString(),
    };

    const [liveStats, platformFeeSummary] = await Promise.all([
      applyLiveRedisMetricsOverlay(baseStatsData, { usePendingCache: false }),
      getPaayhPlatformFeeSummary({ bypassCache: fresh }).catch(() => null),
    ]);

    // Never cache degraded fallback responses (metricsDegraded: true).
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
