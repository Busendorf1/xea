// 100% CLIENT-SAFE: ZERO imports of ioredis, lib/redis.ts, lib/utils/dbAdmin.ts, or Node builtins.

export const CLIENT_TIMEFRAMES = ["1H", "24H", "7D", "30D", "1Y", "ALL"] as const;
export type ClientTimeframe = (typeof CLIENT_TIMEFRAMES)[number];

export const CLIENT_TIMEFRAME_OPTIONS: ReadonlyArray<{
  id: ClientTimeframe;
  label: string;
  windowLabel: string;
}> = [
  { id: "1H", label: "1H", windowLabel: "Last 60 minutes" },
  { id: "24H", label: "24H", windowLabel: "Last 24 hours" },
  { id: "7D", label: "7D", windowLabel: "Last 7 days" },
  { id: "30D", label: "30D", windowLabel: "Last 30 days" },
  { id: "1Y", label: "1Y", windowLabel: "Last 12 months" },
  { id: "ALL", label: "ALL", windowLabel: "All recorded periods" },
];

export type ClientAttentionUnitKey =
  | "attention_16s"
  | "attention_60s"
  | "attention_1h"
  | "attention_1d"
  | "attention_1w"
  | "attention_1m";

export type ClientMetricKey =
  | ClientAttentionUnitKey
  | "demand_index"
  | "personal_earnings"
  | "personal_spend"
  | "personal_views";

export interface ClientMetricGuide {
  what: string;
  up: string;
  down: string;
}

export const CLIENT_METRIC_GUIDES: Record<ClientMetricKey, ClientMetricGuide> = {
  attention_16s: {
    what: "Tracks the live base market rate in NGN equivalent for one verified 20-second attention block across active campaigns.",
    up: "It rises when advertisers compete with higher bids and priority boosts for human focus.",
    down: "It softens when active campaign demand shifts toward lower floor rates or bid competition cools.",
  },
  attention_60s: {
    what: "Shows the current market value of one continuous minute (60 seconds) of verified human attention.",
    up: "It increases as sustained watch depth grows and higher-value campaigns enter the active pool.",
    down: "It declines when average campaign pricing drops or fewer extended-focus views occur.",
  },
  attention_1h: {
    what: "Estimates the platform market rate for one cumulative hour of verified attention at current clearing rates.",
    up: "It climbs when sustained advertiser spend outpaces available viewer attention supply.",
    down: "It eases when overall campaign bids normalize or active viewer supply expands.",
  },
  attention_1d: {
    what: "Represents the 24-hour equivalent value of continuous verified attention across the marketplace.",
    up: "It rises during high-demand campaign cycles backed by strong advertiser budgets and engagement.",
    down: "It falls when daily advertiser demand moderates or lower-rate campaigns lead delivery.",
  },
  attention_1w: {
    what: "Measures the 7-day scaled benchmark value of verified attention based on prevailing platform rates.",
    up: "It moves higher during multi-day promotional surges and sustained competitive bidding.",
    down: "It trends lower following seasonal campaign slowdowns or softer average clearing rates.",
  },
  attention_1m: {
    what: "Projects the 30-day equivalent value of verified attention at current marketplace unit pricing.",
    up: "It rises when long-horizon advertiser demand and sustained focus rates strengthen together.",
    down: "It recedes when monthly campaign pacing cools and average clearing prices adjust downward.",
  },
  demand_index: {
    what: "Measures overall advertiser competition for human attention on a normalized 0 to 100 scale.",
    up: "It rises when active campaign velocity, bid competition, and engagement intensity accelerate.",
    down: "It falls when fewer active campaigns compete for attention during quieter periods.",
  },
  personal_earnings: {
    what: "Tracks your verified attention earnings credited to your account over the selected timeframe.",
    up: "It rises as you complete more verified attention blocks and maintain longer sustained focus.",
    down: "It dips during periods with fewer completed ad views or shorter focus sessions.",
  },
  personal_spend: {
    what: "Records your campaign budget consumed as verified human views are delivered to your ads or highlights.",
    up: "It increases when your active campaigns win more feed placements and deliver impressions faster.",
    down: "It slows when campaigns pause, conclude, or pace through narrower audience matches.",
  },
  personal_views: {
    what: "Counts verified human impressions delivered across your active and completed campaigns.",
    up: "It rises when your campaign bids stay competitive and audience engagement remains high.",
    down: "It drops when active budgets wind down or fewer eligible viewers match your campaign.",
  },
};

export const CLIENT_ATTENTION_UNIT_ORDER: readonly ClientAttentionUnitKey[] = [
  "attention_16s",
  "attention_60s",
  "attention_1h",
  "attention_1d",
  "attention_1w",
  "attention_1m",
] as const;

export const CLIENT_ATTENTION_UNITS_META: Record<
  ClientAttentionUnitKey,
  { label: string; shortLabel: string; durationSeconds: number }
> = {
  attention_16s: { label: "1 Attention (20s)", shortLabel: "20s", durationSeconds: 20 },
  attention_60s: { label: "1 Minute (60s)", shortLabel: "1m", durationSeconds: 60 },
  attention_1h: { label: "1 Hour", shortLabel: "1h", durationSeconds: 3600 },
  attention_1d: { label: "1 Day (24h)", shortLabel: "1d", durationSeconds: 86400 },
  attention_1w: { label: "1 Week (7d)", shortLabel: "1w", durationSeconds: 604800 },
  attention_1m: { label: "1 Month (30d)", shortLabel: "1mo", durationSeconds: 2592000 },
};

export interface ClientSeriesPoint {
  ts: string;
  label: string;
  value: number;
}

export interface ClientMetricSeries {
  metric: ClientMetricKey;
  title: string;
  unit: "currency" | "index" | "count";
  currentValue: number;
  startValue: number;
  periodDelta: number;
  periodDeltaPct: number;
  trend: "up" | "down" | "flat";
  high: number;
  low: number;
  avg: number;
  total: number;
  points: ClientSeriesPoint[];
}

export interface ClientAttentionUnitSummary {
  key: ClientAttentionUnitKey;
  label: string;
  shortLabel: string;
  durationSeconds: number;
  rateNgn: number;
  changePct: number;
  trend: "up" | "down" | "flat";
  highNgn: number;
  lowNgn: number;
  series: ClientMetricSeries;
}

export interface ClientMarketAnalyticsResponse {
  success: boolean;
  range: ClientTimeframe;
  baseCurrency: "NGN";
  generatedAt: string;
  worthPerSecondNgn: number;
  units: Record<ClientAttentionUnitKey, ClientAttentionUnitSummary>;
  unitOrder: ClientAttentionUnitKey[];
  demandIndex: {
    currentScore: number;
    changePct: number;
    trend: "up" | "down" | "flat";
    bandLabel: "Quiet" | "Balanced" | "Active" | "High Demand" | "Peak";
    series: ClientMetricSeries;
  };
}

export interface ClientListenerAnalytics {
  isMonetized: boolean;
  atwTier: string;
  atwLevel: number;
  isMaxTier: boolean;
  payoutMultiplierPct: number;
  payoutShareRangePct: {
    base16s: number;
    bonus24s: number;
    max32s: number;
    base20s?: number;
    bonus30s?: number;
    max40s?: number;
  };
  verifiedAttentionSeconds: number;
  verifiedViews: number;
  verifiedEngagementClicks: number;
  totalEarnedInPeriodNgn: number;
  allTimeEarnedNgn: number;
  estimated1hNgn: number;
  estimated1dNgn: number;
  earningsSeries: ClientMetricSeries;
}

export type ClientAdvertiserAnalytics =
  | {
      hasCampaigns: false;
    }
  | {
      hasCampaigns: true;
      activeCampaignsCount: number;
      totalCampaignsCount: number;
      totalSpendInPeriodNgn: number;
      totalSpendAllTimeNgn: number;
      totalViews: number;
      totalCtaClicks: number;
      ctrPct: number;
      personalAvgCpiNgn: number;
      platformAvgAttentionRateNgn: number;
      cpiBenchmarkDeltaPct: number;
      spendSeries: ClientMetricSeries;
      viewsSeries: ClientMetricSeries;
    };

export interface ClientPersonalAnalyticsResponse {
  success: boolean;
  range: ClientTimeframe;
  baseCurrency: "NGN";
  generatedAt: string;
  listener: ClientListenerAnalytics;
  advertiser: ClientAdvertiserAnalytics;
}

export interface ClientTimeBucketSpec {
  range: ClientTimeframe;
  stepMs: number;
  bucketCount: number;
  windowStartMs: number;
  buckets: Array<{ key: string; startMs: number; endMs: number; label: string; ts: string }>;
}

const VALID_TIMEFRAME_SET = new Set<string>(CLIENT_TIMEFRAMES);
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function normalizeClientTimeframe(raw?: string | null): ClientTimeframe {
  const upper = String(raw || "7D").trim().toUpperCase();
  if (VALID_TIMEFRAME_SET.has(upper)) {
    return upper as ClientTimeframe;
  }
  return "7D";
}

export function parseClientTimestampUtcMs(rawTs: string | number | null | undefined): number {
  if (rawTs === null || rawTs === undefined || rawTs === "") return NaN;
  if (typeof rawTs === "number") return Number.isFinite(rawTs) ? rawTs : NaN;
  const s = String(rawTs).trim();
  if (!s) return NaN;
  const normalized =
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)
      ? `${s.replace(" ", "T")}Z`
      : s;
  return Date.parse(normalized);
}

export function buildClientTimeBuckets(
  range: ClientTimeframe,
  nowMs: number = Date.now()
): ClientTimeBucketSpec {
  const buckets: ClientTimeBucketSpec["buckets"] = [];

  if (range === "1H") {
    const stepMs = 60_000;
    const bucketCount = 60;
    const endAligned = Math.floor(nowMs / stepMs) * stepMs;
    const startAligned = endAligned - (bucketCount - 1) * stepMs;
    for (let i = 0; i < bucketCount; i++) {
      const s = startAligned + i * stepMs;
      const d = new Date(s);
      buckets.push({
        key: String(s),
        startMs: s,
        endMs: s + stepMs,
        ts: d.toISOString(),
        label: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`,
      });
    }
    return { range, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (range === "24H") {
    const stepMs = 3_600_000;
    const bucketCount = 24;
    const endAligned = Math.floor(nowMs / stepMs) * stepMs;
    const startAligned = endAligned - (bucketCount - 1) * stepMs;
    for (let i = 0; i < bucketCount; i++) {
      const s = startAligned + i * stepMs;
      const d = new Date(s);
      buckets.push({
        key: String(s),
        startMs: s,
        endMs: s + stepMs,
        ts: d.toISOString(),
        label: `${pad2(d.getUTCHours())}:00`,
      });
    }
    return { range, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (range === "7D" || range === "30D") {
    const stepMs = 86_400_000;
    const bucketCount = range === "7D" ? 7 : 30;
    const dNow = new Date(nowMs);
    const endAligned = Date.UTC(dNow.getUTCFullYear(), dNow.getUTCMonth(), dNow.getUTCDate());
    const startAligned = endAligned - (bucketCount - 1) * stepMs;
    for (let i = 0; i < bucketCount; i++) {
      const s = startAligned + i * stepMs;
      const d = new Date(s);
      buckets.push({
        key: String(s),
        startMs: s,
        endMs: s + stepMs,
        ts: d.toISOString(),
        label: `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCDate()}`,
      });
    }
    return { range, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (range === "1Y") {
    const stepMs = 30 * 86_400_000;
    const bucketCount = 12;
    const dNow = new Date(nowMs);
    const curYear = dNow.getUTCFullYear();
    const curMonth = dNow.getUTCMonth();
    for (let i = bucketCount - 1; i >= 0; i--) {
      const s = Date.UTC(curYear, curMonth - i, 1);
      const e = Date.UTC(curYear, curMonth - i + 1, 1);
      const d = new Date(s);
      buckets.push({
        key: String(s),
        startMs: s,
        endMs: e,
        ts: d.toISOString(),
        label: `${MONTH_NAMES[d.getUTCMonth()]} '${String(d.getUTCFullYear()).slice(-2)}`,
      });
    }
    return {
      range,
      stepMs,
      bucketCount,
      windowStartMs: buckets[0]?.startMs ?? nowMs,
      buckets,
    };
  }

  // ALL: 5 calendar years
  const stepMs = 365 * 86_400_000;
  const bucketCount = 5;
  const curYear = new Date(nowMs).getUTCFullYear();
  for (let i = bucketCount - 1; i >= 0; i--) {
    const y = curYear - i;
    const s = Date.UTC(y, 0, 1);
    const e = Date.UTC(y + 1, 0, 1);
    buckets.push({
      key: String(s),
      startMs: s,
      endMs: e,
      ts: new Date(s).toISOString(),
      label: String(y),
    });
  }
  return {
    range,
    stepMs,
    bucketCount,
    windowStartMs: buckets[0]?.startMs ?? nowMs,
    buckets,
  };
}

export function findClientBucketIndex(
  spec: ClientTimeBucketSpec,
  rawTs: string | number | null | undefined,
  options?: { clampOlderToFirstInAll?: boolean }
): number {
  if (rawTs === null || rawTs === undefined || rawTs === "") return -1;
  const ms = parseClientTimestampUtcMs(rawTs);
  if (!Number.isFinite(ms)) return -1;
  const n = spec.buckets.length;
  if (n === 0 || ms >= spec.buckets[n - 1].endMs) return -1;
  if (ms < spec.windowStartMs) {
    return options?.clampOlderToFirstInAll && spec.range === "ALL" ? 0 : -1;
  }

  if (spec.range !== "1Y" && spec.range !== "ALL") {
    const idx = Math.floor((ms - spec.windowStartMs) / spec.stepMs);
    return idx >= 0 && idx < n ? idx : -1;
  }

  for (let i = 0; i < n; i++) {
    if (ms >= spec.buckets[i].startMs && ms < spec.buckets[i].endMs) {
      return i;
    }
  }
  return -1;
}

export function computeClientSeriesStats(
  metric: ClientMetricKey,
  title: string,
  unit: "currency" | "index" | "count",
  points: ClientSeriesPoint[]
): ClientMetricSeries {
  if (!Array.isArray(points) || points.length === 0) {
    return {
      metric,
      title,
      unit,
      currentValue: 0,
      startValue: 0,
      periodDelta: 0,
      periodDeltaPct: 0,
      trend: "flat",
      high: 0,
      low: 0,
      avg: 0,
      total: 0,
      points: [],
    };
  }

  const values = points.map((p) => Number(p.value || 0));
  const startValue = values[0];
  const currentValue = values[values.length - 1];
  const periodDelta = Math.round((currentValue - startValue) * 100) / 100;

  let periodDeltaPct = 0;
  if (startValue > 0) {
    periodDeltaPct = Math.round(((currentValue - startValue) / startValue) * 10000) / 100;
  } else if (currentValue > 0) {
    periodDeltaPct = 100;
  }

  const trend: "up" | "down" | "flat" =
    periodDelta > 0 ? "up" : periodDelta < 0 ? "down" : "flat";

  let high = values[0];
  let low = values[0];
  let total = 0;
  for (const v of values) {
    if (v > high) high = v;
    if (v < low) low = v;
    total += v;
  }
  total = Math.round(total * 100) / 100;
  const avg = Math.round((total / values.length) * 100) / 100;

  return {
    metric,
    title,
    unit,
    currentValue,
    startValue,
    periodDelta,
    periodDeltaPct,
    trend,
    high,
    low,
    avg,
    total,
    points,
  };
}
