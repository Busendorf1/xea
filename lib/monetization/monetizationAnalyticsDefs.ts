// 100% CLIENT-SAFE: Shared types & formatting helpers for Monetization Graphs.
import type { ClientTimeframe } from "@/lib/analytics/clientAnalyticsDefs";

export interface MonetizationTimePoint {
  ts: string;
  label: string;
  timeSpentSeconds: number;
  amountNgn: number;
  isProjected: boolean;
  clicks: number;
  ctaClicks: number;
  amountPerMinNgn: number;
  clicksPerMin: number;
}

export interface MonetizationAnalyticsResponse {
  success: boolean;
  range: ClientTimeframe;
  baseCurrency: "NGN";
  generatedAt: string;
  isMonetized: boolean;
  hasCancelled: boolean;
  worthPerSecondNgn: number;
  basePayoutSharePct: number;
  totals: {
    totalTimeSpentSeconds: number;
    totalAmountNgn: number;
    totalClicks: number;
    totalCtaClicks: number;
    avgAmountPerMinNgn: number;
    avgClicksPerMin: number;
    activeBuckets: number;
    totalBuckets: number;
  };
  points: MonetizationTimePoint[];
  scatterTimeVsAmount: Array<{
    label: string;
    timeSpentSeconds: number;
    amountNgn: number;
    clicks: number;
  }>;
  scatterTimeVsClicks: Array<{
    label: string;
    timeSpentSeconds: number;
    clicks: number;
    ctaClicks: number;
  }>;
}

export function formatDurationCompact(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function buildMonetizationAmountCopy(params: {
  isMonetized: boolean;
  hasCancelled: boolean;
  totalTimeSpentSeconds: number;
  totalAmountNgn: number;
  avgAmountPerMinNgn: number;
  formattedTotal: string;
  formattedPerMin: string;
}): {
  title: string;
  eyebrow: string;
  metricLabel: string;
  tooltipLabel: string;
  explanation: string;
} {
  const isLiveEarning = params.isMonetized && !params.hasCancelled;
  const durationText = formatDurationCompact(params.totalTimeSpentSeconds);

  if (!isLiveEarning) {
    const explanation =
      params.totalTimeSpentSeconds > 0
        ? `Estimated value of ${durationText} of verified attention if monetized at the current base rate (49.2% share) — about ${params.formattedPerMin}/min. Unlock monetization at 500 verified clicks to receive live payouts.`
        : "Shows what your verified time spent would be worth if monetized at the current base rate (49.2% share). No live payouts apply until you reach 500 verified clicks.";
    return {
      title: "Time Spent vs. Amount if Monetized",
      eyebrow: "Projected Value (Not Yet Monetized)",
      metricLabel: "Amount if Monetized",
      tooltipLabel: "If monetized",
      explanation,
    };
  }

  const explanation =
    params.totalTimeSpentSeconds > 0
      ? `Compares your ${durationText} of verified attention against ${params.formattedTotal} earned in this window, averaging ${params.formattedPerMin}/min. Higher-bid campaigns and longer focus lift the curve.`
      : "Tracks your verified time spent alongside the amount earned across this period. Complete verified ad views to plot live pacing.";
  return {
    title: "Time Spent vs. Amount Earned",
    eyebrow: "Monetized Performance",
    metricLabel: "Amount Earned",
    tooltipLabel: "Amount earned",
    explanation,
  };
}

export function buildMonetizationClicksCopy(params: {
  totalTimeSpentSeconds: number;
  totalClicks: number;
  avgClicksPerMin: number;
}): {
  title: string;
  eyebrow: string;
  metricLabel: string;
  tooltipLabel: string;
  explanation: string;
} {
  const durationText = formatDurationCompact(params.totalTimeSpentSeconds);
  const pace = params.avgClicksPerMin.toFixed(2);
  const explanation =
    params.totalClicks > 0
      ? `Shows ${params.totalClicks.toLocaleString()} verified click${params.totalClicks === 1 ? "" : "s"} logged across ${durationText} of attention (${pace} clicks/min). Rising bars signal steadier ad completion pacing.`
      : "Tracks verified ad clicks completed over your active time spent. Each completed view advances your 500-click cycle and updates this curve.";
  return {
    title: "Time Spent vs. Clicks",
    eyebrow: "Engagement Pace",
    metricLabel: "Verified Clicks",
    tooltipLabel: "Clicks",
    explanation,
  };
}
