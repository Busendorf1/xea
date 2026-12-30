export type ClickHouseErrorKind =
  | "missing_table"
  | "auth"
  | "hard_offline"
  | "soft_transient"
  | "http_5xx"
  | "schema_error"
  | "deterministic_data"
  | "unknown";

export interface ClickHouseImpressionEvent {
  event_id?: string;
  event_ver?: number;
  event_time?: string;
  event_date?: string;
  ad_id: string;
  user_email: string;
  user_hash?: string;
  cost_per_impression: number;
  interaction_type: string;
  device_type?: string;
  country?: string;
  count_delta?: number;
  _retryCount?: number;
}

export interface ClickHouseCtaClickEvent {
  event_id?: string;
  event_ver?: number;
  event_time?: string;
  event_date?: string;
  ad_id: string;
  user_email: string;
  user_hash?: string;
  click_type: string;
  click_delta?: number;
  _retryCount?: number;
}

export interface ClickHouseTrafficGeoRow {
  day_date: string;
  country_code: string;
  city: string;
  visits: number;
  event_ver?: number;
  _retryCount?: number;
}

export interface NormalizedTrafficGeoRow {
  day_date: string;
  country_code: string;
  city: string;
  visits: number;
  event_ver: number;
  _retryCount?: number;
}

export interface NormalizedImpressionRow {
  event_id: string;
  event_ver: number;
  event_time: string;
  event_date: string;
  ad_id: string;
  user_hash: string;
  cost_per_impression: number;
  interaction_type: string;
  device_type: string;
  country: string;
  count_delta: number;
  _retryCount?: number;
}

export interface NormalizedCtaClickRow {
  event_id: string;
  event_ver: number;
  event_time: string;
  event_date: string;
  ad_id: string;
  user_hash: string;
  click_type: string;
  click_delta: number;
  _retryCount?: number;
}

export interface StreamQueueSpec {
  name: "impressions" | "ctaClicks" | "trafficGeo";
  hashTagBase: string;
  queue: string;
  processingPrefix: string;
  processingIndex: string;
  droppedCounter: string;
  overflowQueue: string;
  shard: number;
  table: string;
  optional: boolean;
}

export interface ClickHouseQueueTelemetry {
  maxRedisQueueDepth: number;
  maxOverflowDlqDepth: number;
  shardCount: number;
  droppedLocalByKey: Record<string, number>;
  totalDroppedLocal: number;
  totalSpilledLocal: number;
}

export interface ClickHouseAdDailySeriesRow {
  ad_id: string;
  event_date: string;
  views: number;
  mutual_views: number;
  earns: number;
}

export interface ClickHousePlatformDailyPoint {
  event_date: string;
  views: number;
  mutual_views: number;
  earns: number;
}

export interface ClickHouseTrafficGeoSummary {
  countries: Array<{ country_code: string; visits: number }>;
  cities: Array<{ country_code: string; city: string; visits: number }>;
  totalCountryVisits: number;
  totalCityVisits: number;
  coveredDays?: number;
}

export function makeStreamShardSpec(
  name: StreamQueueSpec["name"],
  hashTagBase: string,
  table: string,
  optional: boolean,
  shard: number
): StreamQueueSpec {
  const tag = shard === 0 ? hashTagBase : `${hashTagBase}:${shard}`;
  return {
    name,
    hashTagBase,
    queue: `ch:{${tag}}:queue`,
    processingPrefix: `ch:{${tag}}:processing:`,
    processingIndex: `ch:{${tag}}:processing_index`,
    droppedCounter: `ch:{${tag}}:dropped_count`,
    overflowQueue: `ch:{${tag}}:overflow_dlq`,
    shard,
    table,
    optional,
  };
}

// Hash-tagged keys keep queue + processing keys + active processing SET index + dropped counter + overflow DLQ
// in the same Redis Cluster slot (CROSSSLOT-safe). Shards >= 1 use distinct hash tags (`{base:1}`, `{base:2}`, ...)
// to avoid hammering a single hot key/slot at high volume while preserving shard 0 legacy key names.
export const CLICKHOUSE_REDIS_QUEUES: Record<StreamQueueSpec["name"], StreamQueueSpec> = {
  impressions: makeStreamShardSpec("impressions", "impressions", "ad_impressions_v2", false, 0),
  ctaClicks: makeStreamShardSpec("ctaClicks", "cta_clicks", "ad_cta_clicks", true, 0),
  trafficGeo: makeStreamShardSpec("trafficGeo", "traffic_geo", "traffic_geo_daily", true, 0),
};

export const DEFAULT_MAX_REDIS_QUEUE_DEPTH = 100_000;
const MIN_REDIS_QUEUE_DEPTH = 1_000;
const MAX_REDIS_QUEUE_DEPTH_LIMIT = 1_000_000;
export const DEFAULT_MAX_OVERFLOW_DLQ_DEPTH = 50_000;
export const DEFAULT_REDIS_QUEUE_SHARDS = 1;
export const MAX_REDIS_QUEUE_SHARDS = 32;

export function clampIntEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export function resolveMaxRedisQueueDepth(
  env: Record<string, string | undefined> = process.env
): number {
  return clampIntEnv(
    env.CH_MAX_REDIS_QUEUE_DEPTH,
    DEFAULT_MAX_REDIS_QUEUE_DEPTH,
    MIN_REDIS_QUEUE_DEPTH,
    MAX_REDIS_QUEUE_DEPTH_LIMIT
  );
}

export function resolveMaxOverflowDlqDepth(
  env: Record<string, string | undefined> = process.env
): number {
  return clampIntEnv(
    env.CH_MAX_OVERFLOW_DLQ_DEPTH,
    DEFAULT_MAX_OVERFLOW_DLQ_DEPTH,
    0,
    MAX_REDIS_QUEUE_DEPTH_LIMIT
  );
}

export function resolveRedisQueueShards(
  env: Record<string, string | undefined> = process.env
): number {
  return clampIntEnv(
    env.CH_REDIS_QUEUE_SHARDS,
    DEFAULT_REDIS_QUEUE_SHARDS,
    1,
    MAX_REDIS_QUEUE_SHARDS
  );
}

export const MAX_REDIS_QUEUE_DEPTH = resolveMaxRedisQueueDepth();
export const MAX_OVERFLOW_DLQ_DEPTH = resolveMaxOverflowDlqDepth();

export function getClickHouseActiveShardsKey(
  baseSpec: Pick<StreamQueueSpec, "hashTagBase">
): string {
  return `ch:{${baseSpec.hashTagBase}}:active_shards`;
}

export function getClickHouseQueueShards(
  baseSpec: StreamQueueSpec,
  shardCount = resolveRedisQueueShards()
): StreamQueueSpec[] {
  const safeCount = Number.isFinite(shardCount)
    ? Math.max(1, Math.min(MAX_REDIS_QUEUE_SHARDS, Math.floor(shardCount)))
    : 1;
  const shards: StreamQueueSpec[] = [baseSpec];
  for (let i = 1; i < safeCount; i++) {
    shards.push(
      makeStreamShardSpec(baseSpec.name, baseSpec.hashTagBase, baseSpec.table, baseSpec.optional, i)
    );
  }
  return shards;
}

export const MAX_COUNT_DELTA = 1_000_000;
export const ROLLUP_MISSING_COOLDOWN_MS = 10 * 60 * 1000;
export const CLICKHOUSE_ERASED_USERS_ZSET_KEY = "ch:erased_users";
export const CLICKHOUSE_GDPR_ERASURE_PENDING_KEY = "ch:gdpr_erasure:pending";
export const CLICKHOUSE_GDPR_ERASURE_ATTEMPTS_KEY = "ch:gdpr_erasure:attempts";

/**
 * Optional feature-flagged HyperLogLog rollup reader (`default.ad_daily_stats_hll` from
 * `scripts/clickhouse/008_hll_scale_and_gdpr_cdc_blueprint.sql`).
 * Defaults to `false` so live `ad_daily_stats_dedup` behavior is completely unchanged
 * until the operator manually migrates and enables `CLICKHOUSE_USE_HLL_STATS=true`.
 */
export function isClickHouseHllStatsEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return String(env.CLICKHOUSE_USE_HLL_STATS || "").trim().toLowerCase() === "true";
}

export function extractClickHouseHttpStatus(err: any, msg: string): number {
  const direct = Number(err?.status ?? err?.statusCode ?? err?.response?.status ?? 0);
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) {
    return direct;
  }
  const httpMatch = msg.match(/\bHTTP\s+([1-5]\d{2})\b/i);
  if (httpMatch) return Number(httpMatch[1]);
  const statusMatch = msg.match(/\bstatus(?:\s+code)?[:\s]+([1-5]\d{2})\b/i);
  if (statusMatch) return Number(statusMatch[1]);
  return 0;
}

export function formatClickHouseDateTime(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace("Z", "");
}

export function normalizeEventTimeAndDate(
  rawTime: string | undefined,
  rawDate: string | undefined,
  fallbackMs: number
): { event_time: string; event_date: string; event_ms: number } {
  let eventMs = fallbackMs;
  let eventTime = "";

  if (typeof rawTime === "string" && rawTime.trim()) {
    const trimmed = rawTime.trim();
    const isoCandidate = trimmed.includes("T")
      ? trimmed.endsWith("Z")
        ? trimmed
        : `${trimmed}Z`
      : `${trimmed.replace(" ", "T")}Z`;
    const parsed = Date.parse(isoCandidate);
    if (Number.isFinite(parsed)) {
      eventMs = parsed;
      eventTime = formatClickHouseDateTime(parsed);
    } else {
      eventTime = trimmed;
    }
  } else {
    eventTime = formatClickHouseDateTime(fallbackMs);
  }

  const eventDate =
    typeof rawDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())
      ? rawDate.trim()
      : eventTime.slice(0, 10);

  return { event_time: eventTime, event_date: eventDate, event_ms: eventMs };
}

export function stripRetryMeta<T extends { _retryCount?: number }>(row: T): Omit<T, "_retryCount"> {
  const copy = { ...row };
  delete copy._retryCount;
  return copy;
}

export function getClickHouseDatabase(): string {
  const raw = String(process.env.CLICKHOUSE_DATABASE || "default").trim();
  return /^[A-Za-z0-9_]+$/.test(raw) ? raw : "default";
}

export function isMissingClickHouseTableError(err: any): boolean {
  const msg = String(err?.message || err || "").toLowerCase();
  const code = String(err?.type || err?.code || "").toUpperCase();
  return (
    code === "UNKNOWN_TABLE" ||
    code === "UNKNOWN_DATABASE" ||
    code === "60" ||
    code === "81" ||
    msg.includes("unknown table") ||
    msg.includes("unknown database") ||
    msg.includes("does not exist")
  );
}

export function isUnknownTableError(err: any): boolean {
  const typeUpper = String(err?.type ?? "").trim().toUpperCase();
  const codeUpper = String(err?.code ?? "").trim().toUpperCase();
  if (
    typeUpper === "UNKNOWN_TABLE" ||
    codeUpper === "UNKNOWN_TABLE" ||
    codeUpper === "60"
  ) {
    return true;
  }
  // If ClickHouse returned an explicit non-UNKNOWN_TABLE type/code (e.g. UNKNOWN_DATABASE/81,
  // ACCESS_DENIED/497, NO_SUCH_COLUMN_IN_TABLE/16, UNKNOWN_IDENTIFIER/47), never swallow it.
  if (typeUpper || codeUpper) {
    return false;
  }
  const msg = String(err?.message || err || "").toLowerCase();
  if (
    msg.includes("unknown database") ||
    msg.includes("access denied") ||
    msg.includes("not enough privileges") ||
    /\b(column|identifier|database|function)\b.*\bdoes not exist\b/.test(msg)
  ) {
    return false;
  }
  return (
    msg.includes("unknown table") ||
    /\btable\b[^.]*(?:\.[^ ]+)?\s+(?:doesn't|does not) exist\b/.test(msg)
  );
}

export function isMissingRollupTableError(err: any): boolean {
  return isUnknownTableError(err);
}
