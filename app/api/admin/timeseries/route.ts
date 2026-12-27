import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { normalizeMarketCategorySlug } from "@/lib/admin/adminMarketMetrics";
import {
  buildEmptyTimeBuckets,
  computeSeriesStats,
  findBucketIndexForTimestamp,
  getMetricDisplayTitle,
  getMetricValueUnit,
  GRANULARITY_OPTIONS,
  isScopedEntityMetric,
  parseTimestampUtcMs,
  type StockSeriesPoint,
  type TimeseriesGranularity,
  type TimeseriesMetricKey,
  type TimeseriesResponse,
} from "@/lib/admin/adminTimeseriesDefs";
import { readLiveRedisTicks } from "@/lib/admin/timeseriesBuffer";
import { round2, type TimeseriesQueryContext } from "./queryHelpers";
import { populateCampaignSpendAndHighlightMetrics } from "./campaignMetrics";
import {
  populateMarketRateMetrics,
  populatePaymentAndUserMetrics,
} from "./userAndRateMetrics";
import { populateImpressionAndAttentionMetrics } from "./impressionMetrics";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const VALID_GRANULARITIES = new Set<string>(GRANULARITY_OPTIONS.map((g) => g.id));
const DB_GRANULARITY_MAP: Record<TimeseriesGranularity, string> = {
  seconds: "minute",
  minutes: "minute",
  hours: "hour",
  days: "day",
  weeks: "week",
  months: "month",
  years: "year",
};

const L1_TS_CACHE = new Map<string, { payload: TimeseriesResponse; expiresAt: number }>();
const MAX_L1_TS_CACHE = 500;

function setBoundedTsCache(key: string, payload: TimeseriesResponse, expiresAt: number): void {
  const now = Date.now();
  if (L1_TS_CACHE.has(key)) {
    L1_TS_CACHE.delete(key);
  } else if (L1_TS_CACHE.size >= MAX_L1_TS_CACHE) {
    for (const [k, v] of L1_TS_CACHE) {
      if (now >= v.expiresAt) L1_TS_CACHE.delete(k);
    }
    while (L1_TS_CACHE.size >= MAX_L1_TS_CACHE) {
      const oldest = L1_TS_CACHE.keys().next().value;
      if (!oldest) break;
      L1_TS_CACHE.delete(oldest);
    }
  }
  L1_TS_CACHE.set(key, { payload, expiresAt });
}

function getCacheTtlMs(g: TimeseriesGranularity): number {
  if (g === "seconds") return 2000;
  if (g === "minutes") return 8000;
  return 25000;
}

import { requireAdminAccess } from "@/lib/security/adminRbac";

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const sp = req.nextUrl.searchParams;
    const metric = (String(sp.get("metric") || "gdp").trim() || "gdp") as TimeseriesMetricKey;
    const rawGranularity = String(sp.get("granularity") || "days").trim().toLowerCase();
    const granularity: TimeseriesGranularity = VALID_GRANULARITIES.has(rawGranularity)
      ? (rawGranularity as TimeseriesGranularity)
      : "days";
    const entityId = sp.get("entityId") ? String(sp.get("entityId")).trim() : null;
    const entityLower = entityId ? entityId.toLowerCase() : null;
    const fresh = sp.get("fresh") === "true";

    const cacheKey = `ts:${metric}:${granularity}:${entityLower || "global"}`;
    const nowMs = Date.now();
    const ttlMs = getCacheTtlMs(granularity);

    if (!fresh) {
      const l1 = L1_TS_CACHE.get(cacheKey);
      if (l1 && nowMs < l1.expiresAt) {
        return NextResponse.json(l1.payload, { headers: NO_STORE_HEADERS });
      }
      if (isRedisReady() && granularity !== "seconds") {
        try {
          const cached = await redisConnection.get(`admin:${cacheKey}`);
          if (cached) {
            const parsed = JSON.parse(cached) as TimeseriesResponse;
            setBoundedTsCache(cacheKey, parsed, nowMs + ttlMs);
            return NextResponse.json(parsed, { headers: NO_STORE_HEADERS });
          }
        } catch {}
      }
    }

    const dbClient = supabaseReadOnly || supabaseAdmin;
    const spec = buildEmptyTimeBuckets(granularity, nowMs);
    const windowStartIso = new Date(spec.windowStartMs).toISOString();
    const values = new Array<number>(spec.bucketCount).fill(0);
    const counts = new Array<number>(spec.bucketCount).fill(0);

    // 1. Optional pre-aggregated rollup bucket check for historical metrics (hours..years)
    // Only treat rollup buckets as complete when they cover the full window so 1 partial
    // row never leaves all other buckets silently at 0.
    let usedRollupBuckets = false;
    let degraded = false;
    let truncated = false;
    const markDegraded = () => {
      degraded = true;
    };
    const markTruncated = () => {
      truncated = true;
      degraded = true;
    };
    const rollupMetricKey =
      metric === "category_bid_rate" && entityLower
        ? `category_bid_rate:${normalizeMarketCategorySlug(entityLower)}`
        : !entityId
        ? metric
        : null;
    if (rollupMetricKey && granularity !== "seconds") {
      try {
        const dbGran = DB_GRANULARITY_MAP[granularity];
        const bRes = await dbClient
          .from("admin_timeseries_buckets")
          .select("bucket_start, value, sample_count")
          .eq("metric_key", rollupMetricKey)
          .eq("granularity", dbGran)
          .gte("bucket_start", windowStartIso)
          .order("bucket_start", { ascending: true })
          .limit(200);
        if (!bRes?.error && Array.isArray(bRes?.data) && bRes.data.length > 0) {
          const covered = new Set<number>();
          for (const row of bRes.data) {
            const idx = findBucketIndexForTimestamp(spec, row.bucket_start);
            if (idx >= 0) covered.add(idx);
          }
          if (covered.size >= spec.bucketCount) {
            usedRollupBuckets = true;
            for (const row of bRes.data) {
              const idx = findBucketIndexForTimestamp(spec, row.bucket_start);
              if (idx >= 0) {
                values[idx] = round2(values[idx] + Number(row.value || 0));
                counts[idx] += Math.max(0, Number(row.sample_count || 0));
              }
            }
          }
        } else if (metric === "category_bid_rate" || metric === "highlight_boost_rate") {
          const mrRes = await dbClient
            .from("admin_metric_rollups")
            .select("bucket_start, value, sample_count")
            .eq("metric_key", rollupMetricKey)
            .eq("granularity", dbGran)
            .gte("bucket_start", windowStartIso)
            .order("bucket_start", { ascending: true })
            .limit(200);
          if (!mrRes?.error && Array.isArray(mrRes?.data) && mrRes.data.length > 0) {
            const covered = new Set<number>();
            for (const row of mrRes.data) {
              const idx = findBucketIndexForTimestamp(spec, row.bucket_start);
              if (idx >= 0) covered.add(idx);
            }
            if (covered.size >= spec.bucketCount) {
              usedRollupBuckets = true;
              for (const row of mrRes.data) {
                const idx = findBucketIndexForTimestamp(spec, row.bucket_start);
                if (idx >= 0) {
                  values[idx] = round2(Math.max(values[idx], Number(row.value || 0)));
                  counts[idx] += Math.max(0, Number(row.sample_count || 0));
                }
              }
            }
          }
        }
      } catch {}
    }

    const isMissingRequiredEntity = isScopedEntityMetric(metric) && !entityId;
    const hasUnboundedEntityScan =
      Boolean(entityId) &&
      metric !== "category_spend" &&
      metric !== "category_attention_worth" &&
      metric !== "category_bid_rate";
    let entityAllTimeTotal: number | undefined = hasUnboundedEntityScan ? 0 : undefined;
    let entityLastActivityMs = 0;
    const trackEntityActivity = (rawTs: unknown, val: number) => {
      if (!hasUnboundedEntityScan) return;
      entityAllTimeTotal = round2((entityAllTimeTotal ?? 0) + val);
      if (rawTs !== null && rawTs !== undefined && rawTs !== "") {
        const ms = parseTimestampUtcMs(rawTs as string | number);
        if (Number.isFinite(ms) && ms > entityLastActivityMs) {
          entityLastActivityMs = ms;
        }
      }
    };

    if (!usedRollupBuckets && !isMissingRequiredEntity) {
      // 2. Metric-specific bounded indexed time-window queries
      const ctx: TimeseriesQueryContext = {
        dbClient,
        metric,
        entityId,
        entityLower,
        spec,
        windowStartIso,
        values,
        counts,
        trackEntityActivity,
        markDegraded,
        markTruncated,
      };
      const handled =
        (await populateCampaignSpendAndHighlightMetrics(ctx)) ||
        (await populatePaymentAndUserMetrics(ctx)) ||
        (await populateMarketRateMetrics(ctx));
      if (!handled) {
        await populateImpressionAndAttentionMetrics(ctx);
      }
    }

    // 3. Overlay live Redis high-resolution ticks for seconds/minutes views
    if (granularity === "seconds" || granularity === "minutes") {
      const tickKey =
        !entityId &&
        (metric === "deactivations" ||
          metric === "views" ||
          metric === "unmonetized_revenue" ||
          metric === "highlight_boost_rate")
          ? metric
          : metric === "category_bid_rate" && entityLower
          ? `category_bid_rate:${normalizeMarketCategorySlug(entityLower)}`
          : null;
      if (tickKey) {
        const ticks = await readLiveRedisTicks(tickKey, granularity);
        for (const [bucketMsStr, deltaVal] of Object.entries(ticks)) {
          const idx = findBucketIndexForTimestamp(spec, Number(bucketMsStr));
          if (idx >= 0) {
            values[idx] = round2(Math.max(values[idx], deltaVal));
            counts[idx] = Math.max(counts[idx], Math.round(deltaVal));
          }
        }
      }
    }

    const points: StockSeriesPoint[] = spec.buckets.map((b, i) => ({
      ts: b.ts,
      label: b.label,
      value: round2(values[i]),
      count: counts[i],
    }));

    const stats = computeSeriesStats(points);
    const payload: TimeseriesResponse = {
      success: true,
      metric,
      granularity,
      entityId,
      unit: getMetricValueUnit(metric),
      title: getMetricDisplayTitle(metric, entityId),
      ...stats,
      ...(hasUnboundedEntityScan
        ? {
            allTimeTotal: round2(entityAllTimeTotal ?? stats.total),
            lastActivityAt:
              entityLastActivityMs > 0 ? new Date(entityLastActivityMs).toISOString() : null,
          }
        : {}),
      ...(degraded ? { degraded: true } : {}),
      ...(truncated ? { truncated: true } : {}),
      points,
      generatedAt: new Date(nowMs).toISOString(),
    };

    if (!degraded) {
      setBoundedTsCache(cacheKey, payload, nowMs + ttlMs);
      if (isRedisReady() && granularity !== "seconds") {
        redisConnection
          .set(`admin:${cacheKey}`, JSON.stringify(payload), "EX", Math.ceil(ttlMs / 1000))
          .catch(() => {});
      }
    }

    return NextResponse.json(payload, { headers: NO_STORE_HEADERS });
  } catch (err) {
    console.error("Error in GET /api/admin/timeseries:", err);
    return NextResponse.json(
      { error: "Failed to load timeseries metrics" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
