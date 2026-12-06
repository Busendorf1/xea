// Pure client-safe types, metric catalog, and bucket helpers (ZERO Node/Redis/DB imports)
export type {
  TimeseriesGranularity,
  TimeseriesMetricKey,
  MetricValueUnit,
  StockSeriesPoint,
  TimeseriesResponse,
  ChartLaunchRequest,
  MetricMeta,
  TickerMeta,
  PlatformMetricCatalogItem,
} from "./adminTimeseriesCatalog";

export {
  GRANULARITY_OPTIONS,
  AT_A_GLANCE_METRICS,
  METRIC_META_MAP,
  getMetricMeta,
  getMetricTickerMeta,
  PLATFORM_METRICS_CATALOG,
  TRADING_WATCHLIST_ASSETS,
  isScopedEntityMetric,
  isRateOrLevelMetric,
  getMetricValueUnit,
} from "./adminTimeseriesCatalog";

export type { MetricGuide } from "./adminTimeseriesGuides";
export { getMetricGuide, getMetricDisplayTitle } from "./adminTimeseriesGuides";

export type { TimeBucketSpec } from "./adminTimeseriesBuckets";
export {
  buildEmptyTimeBuckets,
  parseTimestampUtcMs,
  findBucketIndexForTimestamp,
  computeSeriesStats,
} from "./adminTimeseriesBuckets";
