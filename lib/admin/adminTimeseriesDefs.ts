// Pure client-safe types, metric catalog, and bucket helpers (ZERO Node/Redis/DB imports)

export type TimeseriesGranularity =
  | "seconds"
  | "minutes"
  | "hours"
  | "days"
  | "weeks"
  | "months"
  | "years";

export type TimeseriesMetricKey =
  | "gdp"
  | "circulation"
  | "ads_spend"
  | "bidding_pool"
  | "boosted_pool"
  | "bid_and_boost_pool"
  | "platform_revenue"
  | "user_earnings"
  | "payouts"
  | "unmonetized_revenue"
  | "highlights_spend"
  | "highlights_count"
  | "ads_count"
  | "views"
  | "attention_worth"
  | "attention_worth_1"
  | "attention_worth_16s"
  | "attention_worth_60s"
  | "attention_worth_1h"
  | "attention_worth_1d"
  | "attention_worth_1w"
  | "attention_worth_1m"
  | "signups"
  | "user_growth"
  | "deactivations"
  | "invite_signups"
  | "category_spend"
  | "category_attention_worth"
  | "advertiser_spend"
  | "advertiser_ads_count"
  | "advertiser_highlights_count"
  | "user_earnings_single"
  | "user_views_single"
  | "user_platform_retained"
  | "campaign_views"
  | "campaign_spend";

export type MetricValueUnit = "currency" | "count";

export interface StockSeriesPoint {
  ts: string;
  label: string;
  value: number;
  count?: number;
}

export interface TimeseriesResponse {
  success: boolean;
  metric: TimeseriesMetricKey;
  granularity: TimeseriesGranularity;
  entityId: string | null;
  unit: MetricValueUnit;
  title: string;
  currentValue: number;
  startValue: number;
  periodDelta: number;
  periodDeltaPct: number;
  trend: "up" | "down" | "flat";
  high: number;
  low: number;
  total: number;
  avg: number;
  points: StockSeriesPoint[];
  generatedAt: string;
}

export interface ChartLaunchRequest {
  metric: TimeseriesMetricKey;
  title: string;
  subtitle?: string;
  entityId?: string | null;
  defaultGranularity?: TimeseriesGranularity;
}

export const GRANULARITY_OPTIONS: Array<{
  id: TimeseriesGranularity;
  shortLabel: string;
  label: string;
  windowLabel: string;
}> = [
  { id: "seconds", shortLabel: "SEC", label: "Seconds", windowLabel: "Last 60s (2s ticks)" },
  { id: "minutes", shortLabel: "MIN", label: "Minutes", windowLabel: "Last 60m" },
  { id: "hours", shortLabel: "HR", label: "Hours", windowLabel: "Last 24h" },
  { id: "days", shortLabel: "DAY", label: "Days", windowLabel: "Last 30d" },
  { id: "weeks", shortLabel: "WK", label: "Weeks", windowLabel: "Last 12w" },
  { id: "months", shortLabel: "MO", label: "Months", windowLabel: "Last 12mo" },
  { id: "years", shortLabel: "YR", label: "Years", windowLabel: "Last 5y" },
];

export const AT_A_GLANCE_METRICS: Array<{
  metric: TimeseriesMetricKey;
  label: string;
  subtitle: string;
}> = [
  { metric: "gdp", label: "Platform GDP", subtitle: "Booked paid volume entering platform" },
  { metric: "attention_worth", label: "Attention Worth", subtitle: "Value generated from paid views" },
  { metric: "attention_worth_16s", label: "16s Attention Rate", subtitle: "Market rate per 16s attention block" },
  { metric: "bidding_pool", label: "Bidding Pool", subtitle: "Priority bid capital across ads & highlights" },
  { metric: "boosted_pool", label: "Boosted Pool", subtitle: "Extra boost spend for priority reach" },
  { metric: "platform_revenue", label: "Platform Revenue", subtitle: "Realized fees + highlights + unmonetized" },
  { metric: "user_earnings", label: "User Earnings", subtitle: "Credited earnings to monetized accounts" },
  { metric: "payouts", label: "Payouts", subtitle: "Settled & initiated withdrawal disbursements" },
  { metric: "signups", label: "User Signups", subtitle: "New registered accounts over time" },
  { metric: "user_growth", label: "User Growth (Total)", subtitle: "Cumulative registered user trajectory" },
  { metric: "invite_signups", label: "Invite Growth", subtitle: "New accounts acquired via agent/user invites" },
  { metric: "deactivations", label: "Deactivations", subtitle: "Accounts deactivated over selected window" },
  { metric: "views", label: "Ad Views", subtitle: "Impression delivery pace across feeds" },
];

const CURRENCY_METRICS = new Set<TimeseriesMetricKey>([
  "gdp",
  "circulation",
  "ads_spend",
  "bidding_pool",
  "boosted_pool",
  "bid_and_boost_pool",
  "platform_revenue",
  "user_earnings",
  "payouts",
  "unmonetized_revenue",
  "highlights_spend",
  "attention_worth",
  "attention_worth_1",
  "attention_worth_16s",
  "attention_worth_60s",
  "attention_worth_1h",
  "attention_worth_1d",
  "attention_worth_1w",
  "attention_worth_1m",
  "category_spend",
  "category_attention_worth",
  "advertiser_spend",
  "user_earnings_single",
  "user_platform_retained",
  "campaign_spend",
]);

export function getMetricValueUnit(metric: TimeseriesMetricKey): MetricValueUnit {
  return CURRENCY_METRICS.has(metric) ? "currency" : "count";
}

export function getMetricDisplayTitle(
  metric: TimeseriesMetricKey,
  entityId?: string | null
): string {
  const cleanEntity = entityId ? ` · ${entityId}` : "";
  switch (metric) {
    case "gdp":
      return "Platform GDP (Paid Volume Entered)";
    case "circulation":
      return "Money in Circulation (Active Unexhausted Pool)";
    case "ads_spend":
      return "Paid Ads Spending";
    case "bidding_pool":
      return "Bidding Pool Worth (Priority Bids)";
    case "boosted_pool":
      return "Boosted Pool Worth (Priority Boosts)";
    case "bid_and_boost_pool":
      return "Combined Bidding + Boosted Pool";
    case "platform_revenue":
      return "Platform Realized Revenue";
    case "user_earnings":
      return "User Earnings Credited";
    case "payouts":
      return "Withdrawal Payouts";
    case "unmonetized_revenue":
      return "Unmonetized Views Platform Revenue";
    case "highlights_spend":
      return "Highlights Spend Volume";
    case "highlights_count":
      return "Highlights Published";
    case "ads_count":
      return "Campaigns Launched";
    case "views":
      return "Ad Views Delivered";
    case "attention_worth":
      return "Total Worth of Attention";
    case "attention_worth_1":
      return "Worth of 1 Attention Unit (Avg View)";
    case "attention_worth_16s":
      return "Worth of 16s Attention";
    case "attention_worth_60s":
      return "Worth of 60s (1 Min) Attention";
    case "attention_worth_1h":
      return "Worth of 1 Hour Attention";
    case "attention_worth_1d":
      return "Worth of 1 Day (24h) Attention";
    case "attention_worth_1w":
      return "Worth of 1 Week Attention";
    case "attention_worth_1m":
      return "Worth of 1 Month (30d) Attention";
    case "signups":
      return "New User Signups";
    case "user_growth":
      return "Cumulative User Growth";
    case "deactivations":
      return "Account Deactivations";
    case "invite_signups":
      return "Growth by Invites / Referrals";
    case "category_spend":
      return `Category Spend${cleanEntity}`;
    case "category_attention_worth":
      return `Category Attention Worth${cleanEntity}`;
    case "advertiser_spend":
      return `Advertiser Spending${cleanEntity}`;
    case "advertiser_ads_count":
      return `Advertiser Campaigns Launched${cleanEntity}`;
    case "advertiser_highlights_count":
      return `Advertiser Highlights Published${cleanEntity}`;
    case "user_earnings_single":
      return `User Earnings${cleanEntity}`;
    case "user_views_single":
      return `User Ad Views${cleanEntity}`;
    case "user_platform_retained":
      return `Unmonetized Platform Revenue${cleanEntity}`;
    case "campaign_views":
      return `Campaign Views${cleanEntity}`;
    case "campaign_spend":
      return `Campaign Spend${cleanEntity}`;
    default:
      return "Platform Metric";
  }
}

export interface TimeBucketSpec {
  granularity: TimeseriesGranularity;
  stepMs: number;
  bucketCount: number;
  windowStartMs: number;
  buckets: Array<{ key: string; startMs: number; endMs: number; label: string; ts: string }>;
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function getMondayStartMs(ms: number): number {
  const d = new Date(ms);
  const utcDay = d.getUTCDay();
  const diffToMon = (utcDay + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon, 0, 0, 0, 0);
}

export function buildEmptyTimeBuckets(
  granularity: TimeseriesGranularity,
  nowMs: number = Date.now()
): TimeBucketSpec {
  const buckets: TimeBucketSpec["buckets"] = [];
  let stepMs = 60_000;
  let bucketCount = 60;

  if (granularity === "seconds") {
    stepMs = 2_000;
    bucketCount = 30;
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
        label: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`,
      });
    }
    return { granularity, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (granularity === "minutes") {
    stepMs = 60_000;
    bucketCount = 60;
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
    return { granularity, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (granularity === "hours") {
    stepMs = 3_600_000;
    bucketCount = 24;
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
    return { granularity, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (granularity === "days") {
    stepMs = 86_400_000;
    bucketCount = 30;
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
    return { granularity, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (granularity === "weeks") {
    stepMs = 7 * 86_400_000;
    bucketCount = 12;
    const endAligned = getMondayStartMs(nowMs);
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
    return { granularity, stepMs, bucketCount, windowStartMs: startAligned, buckets };
  }

  if (granularity === "months") {
    stepMs = 30 * 86_400_000;
    bucketCount = 12;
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
      granularity,
      stepMs,
      bucketCount,
      windowStartMs: buckets[0]?.startMs ?? nowMs,
      buckets,
    };
  }

  // years: last 5 calendar years
  stepMs = 365 * 86_400_000;
  bucketCount = 5;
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
    granularity,
    stepMs,
    bucketCount,
    windowStartMs: buckets[0]?.startMs ?? nowMs,
    buckets,
  };
}

export function findBucketIndexForTimestamp(spec: TimeBucketSpec, rawTs: string | number | null | undefined): number {
  if (!rawTs) return -1;
  const ms = typeof rawTs === "number" ? rawTs : Date.parse(String(rawTs));
  if (!Number.isFinite(ms) || ms < spec.windowStartMs) return -1;
  const n = spec.buckets.length;
  if (n === 0 || ms >= spec.buckets[n - 1].endMs) return -1;

  if (spec.granularity !== "months" && spec.granularity !== "years") {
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

export function computeSeriesStats(points: StockSeriesPoint[]): {
  currentValue: number;
  startValue: number;
  periodDelta: number;
  periodDeltaPct: number;
  trend: "up" | "down" | "flat";
  high: number;
  low: number;
  total: number;
  avg: number;
} {
  if (!Array.isArray(points) || points.length === 0) {
    return {
      currentValue: 0,
      startValue: 0,
      periodDelta: 0,
      periodDeltaPct: 0,
      trend: "flat",
      high: 0,
      low: 0,
      total: 0,
      avg: 0,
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

  return { currentValue, startValue, periodDelta, periodDeltaPct, trend, high, low, total, avg };
}
