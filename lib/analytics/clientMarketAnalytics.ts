import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { readLiveRedisTicks } from "@/lib/admin/timeseriesBuffer";
import {
  buildClientTimeBuckets,
  CLIENT_ATTENTION_UNIT_ORDER,
  CLIENT_ATTENTION_UNITS_META,
  computeClientSeriesStats,
  findClientBucketIndex,
  type ClientAttentionUnitKey,
  type ClientAttentionUnitSummary,
  type ClientMarketAnalyticsResponse,
  type ClientSeriesPoint,
  type ClientTimeframe,
} from "@/lib/analytics/clientAnalyticsDefs";
import {
  DB_GRANULARITY_BY_RANGE,
  getCachedWeightedAttention16sNgn,
  resolveDemandBandLabel,
  round2,
  safeBoundedQuery,
  withCoalescedCache,
} from "./clientAnalyticsCacheAndDb";

export async function getClientMarketAnalytics(
  range: ClientTimeframe,
  nowMs: number = Date.now()
): Promise<ClientMarketAnalyticsResponse> {
  return withCoalescedCache<ClientMarketAnalyticsResponse>(
    `market:${range}`,
    `client:analytics:market:${range}`,
    async () => {
      const dbClient = supabaseReadOnly || supabaseAdmin;
      const spec = buildClientTimeBuckets(range, nowMs);
      const windowStartIso = new Date(spec.windowStartMs).toISOString();
      const dbGran = DB_GRANULARITY_BY_RANGE[range];

      const [summaryRes, bucketRes, rpcAvg16sNgn, liveViewTicks, liveRateTicks] =
        await Promise.all([
          dbClient
            ?.from?.("admin_market_summary_rollup")
            ?.select(
              "worth_per_second, active_ads_count, bidded_ads_count, active_highlights_count, total_paid_views, total_attention_seconds, updated_at"
            )
            ?.eq("id", 1)
            ?.maybeSingle() ?? Promise.resolve({ data: null, error: null }),
          safeBoundedQuery(
            dbClient,
            "admin_timeseries_buckets",
            "metric_key, bucket_start, value, secondary_value, sample_count",
            "metric_key, bucket_start, value, sample_count",
            "bucket_start",
            windowStartIso,
            (q) =>
              q
                .in("metric_key", ["attention_worth_16s", "views", "attention_worth"])
                .eq("granularity", dbGran),
            600
          ),
          getCachedWeightedAttention16sNgn(dbClient),
          range === "1H"
            ? readLiveRedisTicks("views", "minutes")
            : Promise.resolve<Record<string, number>>({}),
          range === "1H"
            ? readLiveRedisTicks("attention_worth_16s", "minutes")
            : Promise.resolve<Record<string, number>>({}),
        ]);

      const summaryRow = !summaryRes?.error ? (summaryRes?.data as Record<string, any> | null) : null;
      const summaryWorthPerSec = Number(summaryRow?.worth_per_second || 0);
      const worthPerSecondNgn =
        summaryWorthPerSec > 0
          ? Number(summaryWorthPerSec.toFixed(6))
          : Number((rpcAvg16sNgn / 16).toFixed(6));
      const baseline16sNgn = round2(worthPerSecondNgn * 16);

      const rate16sRaw = new Array<number>(spec.bucketCount).fill(0);
      const viewSignalRaw = new Array<number>(spec.bucketCount).fill(0);
      const worthSignalRaw = new Array<number>(spec.bucketCount).fill(0);

      for (const row of bucketRes) {
        const idx = findClientBucketIndex(spec, row.bucket_start, {
          clampOlderToFirstInAll: true,
        });
        if (idx < 0) continue;
        const mKey = String(row.metric_key || "");
        const val = Math.max(0, Number(row.value || 0));
        if (mKey === "attention_worth_16s" && val > 0) {
          rate16sRaw[idx] = round2(val);
        } else if (mKey === "views") {
          viewSignalRaw[idx] += val;
        } else if (mKey === "attention_worth") {
          worthSignalRaw[idx] += val;
        }
      }

      if (range === "1H") {
        for (const [bucketMsStr, val] of Object.entries(liveViewTicks)) {
          const idx = findClientBucketIndex(spec, Number(bucketMsStr));
          if (idx >= 0 && val > 0) {
            viewSignalRaw[idx] = Math.max(viewSignalRaw[idx], val);
          }
        }
        for (const [bucketMsStr, val] of Object.entries(liveRateTicks)) {
          const idx = findClientBucketIndex(spec, Number(bucketMsStr));
          if (idx >= 0 && val > 0) {
            rate16sRaw[idx] = round2(val);
          }
        }
      }

      // Fill continuous 16s rate series (carrying forward last observed rate, anchored to baseline16sNgn)
      const rate16sSeriesValues = new Array<number>(spec.bucketCount).fill(baseline16sNgn);
      let lastKnownRate = baseline16sNgn;
      for (let i = 0; i < spec.bucketCount; i++) {
        if (rate16sRaw[i] > 0) {
          lastKnownRate = rate16sRaw[i];
          rate16sSeriesValues[i] = lastKnownRate;
        } else if (worthSignalRaw[i] > 0 && viewSignalRaw[i] > 0) {
          lastKnownRate = round2(worthSignalRaw[i] / viewSignalRaw[i]);
          rate16sSeriesValues[i] = lastKnownRate;
        } else {
          rate16sSeriesValues[i] = lastKnownRate;
        }
      }
      if (spec.bucketCount > 0 && baseline16sNgn > 0 && rate16sRaw[spec.bucketCount - 1] <= 0) {
        rate16sSeriesValues[spec.bucketCount - 1] = baseline16sNgn;
      }

      const units = {} as Record<ClientAttentionUnitKey, ClientAttentionUnitSummary>;
      for (const unitKey of CLIENT_ATTENTION_UNIT_ORDER) {
        const meta = CLIENT_ATTENTION_UNITS_META[unitKey];
        const scale = meta.durationSeconds / 16;
        const points: ClientSeriesPoint[] = spec.buckets.map((b, i) => ({
          ts: b.ts,
          label: b.label,
          value: round2(rate16sSeriesValues[i] * scale),
        }));
        const series = computeClientSeriesStats(
          unitKey,
          `${meta.label} Attention Worth`,
          "currency",
          points
        );
        units[unitKey] = {
          key: unitKey,
          label: meta.label,
          shortLabel: meta.shortLabel,
          durationSeconds: meta.durationSeconds,
          rateNgn: series.currentValue,
          changePct: series.periodDeltaPct,
          trend: series.trend,
          highNgn: series.high,
          lowNgn: series.low,
          series,
        };
      }

      // Compute Normalized Attention Demand Index (0 - 100), never exposing raw counts
      const activeAdsCount = Math.max(0, Number(summaryRow?.active_ads_count || 0));
      const biddedAdsCount = Math.max(0, Number(summaryRow?.bidded_ads_count || 0));
      const activeHighlightsCount = Math.max(0, Number(summaryRow?.active_highlights_count || 0));
      const competitionRatio =
        activeAdsCount > 0 ? Math.min(1, biddedAdsCount / activeAdsCount) : 0;
      const inventoryPressure = Math.min(1, (activeAdsCount + activeHighlightsCount) / 40);
      const competitionScore = round2(competitionRatio * 20 + inventoryPressure * 15); // 0..35

      const peakSignal = Math.max(0, ...viewSignalRaw);
      const demandPoints: ClientSeriesPoint[] = spec.buckets.map((b, i) => {
        const sig = viewSignalRaw[i];
        const activityScore =
          peakSignal > 0
            ? Math.min(65, (sig / Math.max(peakSignal, 1)) * 65)
            : rate16sSeriesValues[i] > 0 && rpcAvg16sNgn > 0
            ? Math.min(65, (rate16sSeriesValues[i] / Math.max(rpcAvg16sNgn * 1.5, 1)) * 45)
            : 0;
        const normalized = Math.max(0, Math.min(100, round2(competitionScore + activityScore)));
        return {
          ts: b.ts,
          label: b.label,
          value: normalized,
        };
      });

      const demandSeries = computeClientSeriesStats(
        "demand_index",
        "Attention Demand Index",
        "index",
        demandPoints
      );

      return {
        success: true,
        range,
        baseCurrency: "NGN",
        generatedAt: new Date(nowMs).toISOString(),
        worthPerSecondNgn,
        units,
        unitOrder: [...CLIENT_ATTENTION_UNIT_ORDER],
        demandIndex: {
          currentScore: demandSeries.currentValue,
          changePct: demandSeries.periodDeltaPct,
          trend: demandSeries.trend,
          bandLabel: resolveDemandBandLabel(demandSeries.currentValue),
          series: demandSeries,
        },
      };
    }
  );
}
