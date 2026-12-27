// Pure client-safe types and metric catalog (ZERO Node/Redis/DB imports)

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
  | "advertiser_views"
  | "user_earnings_single"
  | "user_views_single"
  | "user_platform_retained"
  | "campaign_views"
  | "campaign_spend"
  | "category_bid_rate"
  | "highlight_boost_rate";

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
  allTimeTotal?: number;
  lastActivityAt?: string | null;
  degraded?: boolean;
  truncated?: boolean;
  points: StockSeriesPoint[];
  generatedAt: string;
}

export interface ChartLaunchRequest {
  metric: TimeseriesMetricKey;
  title: string;
  subtitle?: string;
  entityId?: string | null;
  defaultGranularity?: TimeseriesGranularity;
  focused?: boolean;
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
  { metric: "attention_worth_16s", label: "20s Attention Rate", subtitle: "Market rate per 20s attention block" },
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

export interface MetricMeta {
  code: string;
  category: string;
  accent: string;
}

/** @deprecated Use MetricMeta instead */
export type TickerMeta = MetricMeta;

export const METRIC_META_MAP: Record<TimeseriesMetricKey, MetricMeta> = {
  gdp: { code: "GDP", category: "Platform Economy", accent: "#10b981" },
  circulation: { code: "CIRC", category: "Live Liquidity", accent: "#06b6d4" },
  ads_spend: { code: "ADS", category: "Campaign Spend", accent: "#3b82f6" },
  bidding_pool: { code: "BID", category: "Priority Pool", accent: "#8b5cf6" },
  boosted_pool: { code: "BST", category: "Priority Pool", accent: "#ec4899" },
  bid_and_boost_pool: { code: "POOL", category: "Priority Pool", accent: "#6366f1" },
  platform_revenue: { code: "REV", category: "Treasury", accent: "#10b981" },
  user_earnings: { code: "ERN", category: "Creator Pool", accent: "#14b8a6" },
  payouts: { code: "PAY", category: "Settlements", accent: "#f59e0b" },
  unmonetized_revenue: { code: "UNM", category: "Platform Margin", accent: "#22c55e" },
  highlights_spend: { code: "HLS", category: "Highlights", accent: "#f97316" },
  highlights_count: { code: "HLC", category: "Highlights", accent: "#fb923c" },
  ads_count: { code: "ADC", category: "Inventory", accent: "#60a5fa" },
  views: { code: "VIEW", category: "Delivery", accent: "#0ea5e9" },
  attention_worth: { code: "ATW", category: "Attention Valuation", accent: "#10b981" },
  attention_worth_1: { code: "ATW1", category: "Attention Rate", accent: "#10b981" },
  attention_worth_16s: { code: "ATW16", category: "Attention Rate", accent: "#059669" },
  attention_worth_60s: { code: "ATW60", category: "Attention Rate", accent: "#14b8a6" },
  attention_worth_1h: { code: "ATW1H", category: "Attention Rate", accent: "#06b6d4" },
  attention_worth_1d: { code: "ATW1D", category: "Attention Rate", accent: "#0284c7" },
  attention_worth_1w: { code: "ATW1W", category: "Attention Rate", accent: "#6366f1" },
  attention_worth_1m: { code: "ATW1M", category: "Attention Rate", accent: "#8b5cf6" },
  signups: { code: "REG", category: "User Growth", accent: "#10b981" },
  user_growth: { code: "USR", category: "Total Users", accent: "#0ea5e9" },
  deactivations: { code: "CHRN", category: "Retention", accent: "#ef4444" },
  invite_signups: { code: "INV", category: "Referrals", accent: "#a855f7" },
  category_spend: { code: "CAT", category: "Attention Category", accent: "#3b82f6" },
  category_attention_worth: { code: "CATW", category: "Attention Category", accent: "#10b981" },
  category_bid_rate: { code: "CATB", category: "Attention Category", accent: "#8b5cf6" },
  highlight_boost_rate: { code: "HLBR", category: "Boost & Highlight Index", accent: "#f97316" },
  advertiser_spend: { code: "ADV", category: "Advertiser Spend", accent: "#6366f1" },
  advertiser_ads_count: { code: "ADVC", category: "Advertiser Campaigns", accent: "#3b82f6" },
  advertiser_highlights_count: { code: "ADVH", category: "Advertiser Highlights", accent: "#f97316" },
  advertiser_views: { code: "ADVV", category: "Advertiser Views", accent: "#0ea5e9" },
  user_earnings_single: { code: "ACCT", category: "Account Earnings", accent: "#10b981" },
  user_views_single: { code: "ACVW", category: "Account Views", accent: "#0ea5e9" },
  user_platform_retained: { code: "ACRT", category: "Platform Retained", accent: "#22c55e" },
  campaign_views: { code: "CMP", category: "Campaign Views", accent: "#0ea5e9" },
  campaign_spend: { code: "CMPS", category: "Campaign Spend", accent: "#6366f1" },
};

export function getMetricMeta(metric: TimeseriesMetricKey): MetricMeta {
  return METRIC_META_MAP[metric] || { code: "METRIC", category: "Platform Metric", accent: "#10b981" };
}

/** @deprecated Use getMetricMeta instead */
export function getMetricTickerMeta(metric: TimeseriesMetricKey): MetricMeta {
  return getMetricMeta(metric);
}

export interface PlatformMetricCatalogItem {
  metric: TimeseriesMetricKey;
  code: string;
  label: string;
  subtitle: string;
  category: string;
  accent: string;
  defaultEntityId?: string;
}

export const PLATFORM_METRICS_CATALOG: PlatformMetricCatalogItem[] = [
  { metric: "gdp", code: "GDP", label: "Platform GDP", subtitle: "Total paid volume entering platform", category: "Economy", accent: "#10b981" },
  { metric: "circulation", code: "CIRC", label: "Live Circulation", subtitle: "Active unexhausted campaign funds", category: "Liquidity", accent: "#06b6d4" },
  { metric: "bidding_pool", code: "BID", label: "Bidding Pool", subtitle: "Priority bid capital (ads + highlights)", category: "Priority Pool", accent: "#8b5cf6" },
  { metric: "boosted_pool", code: "BST", label: "Boosted Pool", subtitle: "Extra priority boost commitments", category: "Priority Pool", accent: "#ec4899" },
  { metric: "highlight_boost_rate", code: "HLBR", label: "Highlight & Boost Index", subtitle: "Highlight floor vs active boost clearing rate", category: "Boost & Highlight Index", accent: "#f97316" },
  { metric: "category_bid_rate", code: "CATB", label: "Category Bid Rate", subtitle: "Priority bid clearing rate by category", category: "Attention Category", accent: "#8b5cf6", defaultEntityId: "business" },
  { metric: "attention_worth", code: "ATW", label: "Attention Worth", subtitle: "Total economic value of human views", category: "Attention", accent: "#10b981" },
  { metric: "attention_worth_16s", code: "ATW16", label: "20s Attention Rate", subtitle: "Unit price per 20s base watch block", category: "Attention Rate", accent: "#059669" },
  { metric: "attention_worth_60s", code: "ATW60", label: "60s Attention Rate", subtitle: "Unit price per 1 minute of attention", category: "Attention Rate", accent: "#14b8a6" },
  { metric: "platform_revenue", code: "REV", label: "Platform Revenue", subtitle: "Realized fees, highlights & retained margin", category: "Treasury", accent: "#10b981" },
  { metric: "user_earnings", code: "ERN", label: "User Earnings", subtitle: "Credited payouts to monetized viewers", category: "Creators", accent: "#14b8a6" },
  { metric: "payouts", code: "PAY", label: "Withdrawal Payouts", subtitle: "Bank payouts processed & pending", category: "Settlements", accent: "#f59e0b" },
  { metric: "unmonetized_revenue", code: "UNM", label: "Unmonetized Margin", subtitle: "100% platform revenue on free-tier views", category: "Treasury", accent: "#22c55e" },
  { metric: "ads_count", code: "ADC", label: "Campaigns Launched", subtitle: "Paid ad campaigns created over time", category: "Inventory", accent: "#3b82f6" },
  { metric: "highlights_spend", code: "HLS", label: "Highlights Spend", subtitle: "Paid business highlights volume", category: "Highlights", accent: "#f97316" },
  { metric: "signups", code: "REG", label: "New Signups", subtitle: "Fresh account registrations", category: "Growth", accent: "#10b981" },
  { metric: "user_growth", code: "USR", label: "Total Users", subtitle: "Cumulative registered user trajectory", category: "Growth", accent: "#0ea5e9" },
  { metric: "invite_signups", code: "INV", label: "Invite Growth", subtitle: "Accounts acquired via referrals & agents", category: "Growth", accent: "#a855f7" },
  { metric: "deactivations", code: "CHRN", label: "Deactivations", subtitle: "Permanent account closures over time", category: "Retention", accent: "#ef4444" },
  { metric: "views", code: "VIEW", label: "Ad Impressions", subtitle: "Live human view velocity", category: "Delivery", accent: "#0ea5e9" },
];

/** @deprecated Use PLATFORM_METRICS_CATALOG instead */
export const TRADING_WATCHLIST_ASSETS = PLATFORM_METRICS_CATALOG;

const SCOPED_ENTITY_METRICS = new Set<TimeseriesMetricKey>([
  "advertiser_spend",
  "advertiser_ads_count",
  "advertiser_highlights_count",
  "advertiser_views",
  "user_earnings_single",
  "user_views_single",
  "user_platform_retained",
  "campaign_views",
  "campaign_spend",
  "category_spend",
  "category_attention_worth",
  "category_bid_rate",
]);

export function isScopedEntityMetric(metric: TimeseriesMetricKey): boolean {
  return SCOPED_ENTITY_METRICS.has(metric);
}

const RATE_OR_LEVEL_METRICS = new Set<TimeseriesMetricKey>([
  "user_growth",
  "attention_worth_1",
  "attention_worth_16s",
  "attention_worth_60s",
  "attention_worth_1h",
  "attention_worth_1d",
  "attention_worth_1w",
  "attention_worth_1m",
  "category_bid_rate",
  "highlight_boost_rate",
]);

export function isRateOrLevelMetric(metric: TimeseriesMetricKey): boolean {
  return RATE_OR_LEVEL_METRICS.has(metric);
}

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
  "category_bid_rate",
  "highlight_boost_rate",
  "advertiser_spend",
  "user_earnings_single",
  "user_platform_retained",
  "campaign_spend",
]);

export function getMetricValueUnit(metric: TimeseriesMetricKey): MetricValueUnit {
  return CURRENCY_METRICS.has(metric) ? "currency" : "count";
}
