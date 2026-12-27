import crypto from "crypto";
import { createClient, ClickHouseClient, ClickHouseLogLevel } from "@clickhouse/client";
import redisConnection, * as redisModule from "./redis";
import {
  type EventBusTopic,
  createEventBusEnvelope,
  createRedisQueueEventBusPublisher,
  publishWithEventBusFallback,
  resolveEventBusMode,
} from "./analytics/eventBusAdapter";

let clickhouseClientInstance: ClickHouseClient | null = null;
let clickhouseOfflineUntil = 0;
let lastClickhouseWarnTime = 0;
let lastSaltErrorTime = 0;
let lastRedisFallbackWarnTime = 0;
let lastOrphanRecoveryTime = Date.now();
let hasRedisActivitySinceOrphanRecovery = false;
let lastClickHouseFlushHadWork = false;
const initialSweepBaselineAt = Date.now();
const lastFullShardSweepAtByStream = new Map<StreamQueueSpec["name"], number>([
  ["impressions", initialSweepBaselineAt],
  ["ctaClicks", initialSweepBaselineAt],
  ["trafficGeo", initialSweepBaselineAt],
]);

function isStrictProductionRuntime(): boolean {
  return process.env.NODE_ENV === "production" && !process.env.VITEST;
}

function isRedisAvailable(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) {
      return false;
    }
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") {
      return Boolean(readyFn());
    }
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

function hasClickHouseEnvConfigured(): boolean {
  return Boolean(process.env.CLICKHOUSE_HOST && process.env.CLICKHOUSE_PASSWORD);
}

function hasIngestionTargetConfigured(): boolean {
  return hasClickHouseEnvConfigured() || resolveEventBusMode() === "http_proxy";
}

let consecutiveTransientFailures = 0;

const SOFT_TRANSIENT_BACKOFF_STEPS_MS = [15_000, 30_000, 60_000, 5 * 60 * 1000];
const HARD_OFFLINE_COOLDOWN_MS = 5 * 60 * 1000;
const L1_INSERT_CHUNK_SIZE = 500;
const MAX_BISECTION_INSERT_OPS = 64;
const MAX_BISECTION_DEPTH = 10;
const EVENT_BUS_DLQ_TABLE = "event_bus_dlq";
const MAX_DLQ_ROWS_PER_CHUNK = 100;
const MAX_DLQ_ROWS_PER_BATCH = 500;
const MAX_DLQ_RAW_MESSAGE_CHARS = 16_384;
const MAX_DLQ_ERROR_MSG_CHARS = 1_024;
const MAX_OVERFLOW_EVICT_INSPECT = 500;
const EMAIL_REDACTION_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

type ClickHouseErrorKind =
  | "missing_table"
  | "auth"
  | "hard_offline"
  | "soft_transient"
  | "http_5xx"
  | "schema_error"
  | "deterministic_data"
  | "unknown";

function resetClickHouseTransientBackoff(): void {
  consecutiveTransientFailures = 0;
}

function extractClickHouseHttpStatus(err: any, msg: string): number {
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

function classifyClickHouseError(err: any): ClickHouseErrorKind {
  if (isMissingClickHouseTableError(err)) {
    return "missing_table";
  }

  const msg = String(err?.message || err || "");
  const msgLower = msg.toLowerCase();
  const msgUpper = msg.toUpperCase();
  const code = String(err?.code ?? err?.cause?.code ?? "");
  const codeUpper = code.toUpperCase();
  const typeUpper = String(err?.type ?? "").toUpperCase();
  const nameUpper = String(err?.name ?? "").toUpperCase();
  const status = extractClickHouseHttpStatus(err, msg);

  const authCodes = new Set([
    "AUTHENTICATION_FAILED",
    "516",
    "ACCESS_DENIED",
    "497",
    "REQUIRED_PASSWORD",
    "194",
    "WRONG_PASSWORD",
    "193",
    "IP_ADDRESS_NOT_ALLOWED",
    "515",
    "UNKNOWN_USER",
    "192",
    "READONLY",
    "164",
  ]);
  if (
    status === 401 ||
    status === 403 ||
    authCodes.has(typeUpper) ||
    authCodes.has(codeUpper)
  ) {
    return "auth";
  }

  const hardOfflineCodes = new Set([
    "ENOTFOUND",
    "ECONNREFUSED",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EAI_AGAIN",
  ]);
  if (hardOfflineCodes.has(codeUpper)) {
    return "hard_offline";
  }

  const softTransientCodes = new Set([
    "ETIMEDOUT",
    "TIMEOUTERROR",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_SOCKET",
    "ECONNRESET",
    "EPIPE",
    "ECONNABORTED",
    "ABORT_ERR",
    "TIMEOUT_EXCEEDED",
    "159",
    "SOCKET_TIMEOUT",
    "209",
    "NETWORK_ERROR",
    "210",
    "TOO_MANY_SIMULTANEOUS_QUERIES",
    "202",
    "SERVER_OVERLOADED",
    "203",
    "MEMORY_LIMIT_EXCEEDED",
    "241",
    "KEEPER_EXCEPTION",
    "999",
    "ABORTED",
    "236",
    "CANNOT_SCHEDULE_TASK",
    "243",
  ]);
  if (
    status === 408 ||
    status === 429 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    softTransientCodes.has(nameUpper) ||
    softTransientCodes.has(codeUpper) ||
    softTransientCodes.has(typeUpper)
  ) {
    return "soft_transient";
  }

  if (status >= 500 || codeUpper === "500") {
    return "http_5xx";
  }

  // Batch-wide schema mismatches MUST NOT be bisected (would waste 64 HTTP ops and falsely quarantine valid rows).
  const schemaErrorCodes = new Set([
    "NUMBER_OF_COLUMNS_DOESNT_MATCH",
    "20",
    "NO_SUCH_COLUMN_IN_TABLE",
    "16",
    "UNKNOWN_IDENTIFIER",
    "47",
    "INCORRECT_NUMBER_OF_COLUMNS",
    "7",
    "NOT_FOUND_COLUMN_IN_BLOCK",
    "10",
  ]);
  if (schemaErrorCodes.has(typeUpper) || schemaErrorCodes.has(codeUpper)) {
    return "schema_error";
  }

  const deterministicCodes = new Set([
    "TYPE_MISMATCH",
    "53",
    "CANNOT_PARSE_INPUT_ASSERTION_FAILED",
    "27",
    "CANNOT_PARSE_NUMBER",
    "72",
    "CANNOT_PARSE_DATE",
    "38",
    "CANNOT_PARSE_DATETIME",
    "41",
    "CANNOT_PARSE_TEXT",
    "117",
    "CANNOT_PARSE_DOMAIN_VALUE_FROM_STRING",
    "438",
    "CANNOT_PARSE_UUID",
    "376",
    "CANNOT_PARSE_BOOL",
    "480",
    "CANNOT_READ_ALL_DATA",
    "33",
    "INCORRECT_DATA",
    "122",
    "BAD_ARGUMENTS",
    "36",
    "ILLEGAL_TYPE_OF_ARGUMENT",
    "43",
    "TOO_LARGE_STRING_SIZE",
    "30",
    "CANNOT_CONVERT_TYPE",
    "70",
    "VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE",
    "69",
    "CANNOT_PARSE_ESCAPE_SEQUENCE",
    "26",
    "CANNOT_PARSE_QUOTED_STRING",
    "25",
  ]);
  if (deterministicCodes.has(typeUpper) || deterministicCodes.has(codeUpper)) {
    return "deterministic_data";
  }

  // Fallback message heuristics ONLY when no structured HTTP status, error code, or ClickHouse type matched.
  if (
    msgUpper.includes("ENOTFOUND") ||
    msgUpper.includes("ECONNREFUSED") ||
    msgUpper.includes("EHOSTUNREACH") ||
    msgUpper.includes("ENETUNREACH") ||
    msgUpper.includes("EAI_AGAIN")
  ) {
    return "hard_offline";
  }
  if (
    msgUpper.includes("NO_SUCH_COLUMN_IN_TABLE") ||
    msgUpper.includes("UNKNOWN_IDENTIFIER") ||
    msgUpper.includes("NUMBER_OF_COLUMNS_DOESNT_MATCH") ||
    msgUpper.includes("INCORRECT_NUMBER_OF_COLUMNS") ||
    msgUpper.includes("NOT_FOUND_COLUMN_IN_BLOCK")
  ) {
    return "schema_error";
  }
  if (
    status === 400 ||
    status === 422 ||
    msgUpper.includes("TYPE_MISMATCH") ||
    msgUpper.includes("CANNOT_PARSE_") ||
    msgUpper.includes("BAD_ARGUMENTS") ||
    msgUpper.includes("INCORRECT_DATA") ||
    msgUpper.includes("CANNOT_CONVERT_TYPE") ||
    msgUpper.includes("VALUE_IS_OUT_OF_RANGE") ||
    msgLower.includes("cannot parse") ||
    msgLower.includes("bad arguments") ||
    msgLower.includes("cannot read input") ||
    msgLower.includes("invalid json")
  ) {
    return "deterministic_data";
  }
  if (
    msgLower.includes("authentication failed") ||
    msgLower.includes("access denied") ||
    msgLower.includes("unauthorized") ||
    msgLower.includes("forbidden") ||
    msgLower.includes("wrong password") ||
    msgLower.includes("password is incorrect") ||
    msgUpper.includes("AUTHENTICATION_FAILED") ||
    msgUpper.includes("ACCESS_DENIED")
  ) {
    return "auth";
  }
  if (
    msgUpper.includes("ETIMEDOUT") ||
    msgUpper.includes("ECONNRESET") ||
    msgUpper.includes("EPIPE") ||
    msgUpper.includes("ECONNABORTED") ||
    msgLower.includes("timeouterror") ||
    msgLower.includes("timed out") ||
    msgLower.includes("timeout") ||
    msgLower.includes("socket hang up") ||
    msgLower.includes("fetch failed") ||
    msgLower.includes("too many requests") ||
    msgLower.includes("service unavailable") ||
    msgLower.includes("bad gateway") ||
    msgLower.includes("gateway timeout") ||
    msgLower.includes("server overloaded")
  ) {
    return "soft_transient";
  }

  return "unknown";
}

function handleClickHouseOfflineError(context: string, err: any) {
  const msg = String(err?.message || err || "");
  const kind = classifyClickHouseError(err);
  const now = Date.now();
  let cooldownLabel = "";

  if (kind === "hard_offline") {
    clickhouseOfflineUntil = now + HARD_OFFLINE_COOLDOWN_MS;
    cooldownLabel = " (circuit-breaker 5m)";
  } else if (kind === "soft_transient") {
    const stepIdx = Math.min(consecutiveTransientFailures, SOFT_TRANSIENT_BACKOFF_STEPS_MS.length - 1);
    const cooldownMs = SOFT_TRANSIENT_BACKOFF_STEPS_MS[stepIdx];
    consecutiveTransientFailures++;
    clickhouseOfflineUntil = Math.max(clickhouseOfflineUntil, now + cooldownMs);
    cooldownLabel = ` (circuit-breaker ${Math.round(cooldownMs / 1000)}s)`;
  }

  if (now - lastClickhouseWarnTime > 60000) {
    lastClickhouseWarnTime = now;
    console.warn(`⚠️ ClickHouse ${context} notice${cooldownLabel}: ${msg}`);
  }
}

export function isClickHouseCircuitOpen(): boolean {
  return Date.now() < clickhouseOfflineUntil;
}

export function wasLastClickHouseFlushActive(): boolean {
  return lastClickHouseFlushHadWork;
}

export async function closeClickHouseClient(options?: {
  flushPending?: boolean;
}): Promise<void> {
  const flushPending = options?.flushPending !== false;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (optionalFlushTimer) {
    clearTimeout(optionalFlushTimer);
    optionalFlushTimer = null;
  }
  // Wait briefly for any in-flight flush to finish before closing the HTTP client so SIGTERM
  // never aborts an active ClickHouse insert mid-flight.
  const pending: Promise<unknown>[] = [];
  if (activeFlushPromise) pending.push(activeFlushPromise);
  if (activeOptionalFlushPromise) pending.push(activeOptionalFlushPromise);
  if (pending.length > 0) {
    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          waitTimer = setTimeout(resolve, 10_000);
          if (typeof (waitTimer as NodeJS.Timeout).unref === "function") {
            (waitTimer as NodeJS.Timeout).unref();
          }
        }),
      ]);
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
    }
  }
  // Drain any L1 rows enqueued while the earlier flush was in flight (unless circuit breaker is open
  // or caller explicitly disabled close-time flushing, e.g. self-cleaning smoke scripts after cleanup).
  if (
    flushPending &&
    !isClickHouseCircuitOpen() &&
    (eventQueue.length > 0 || ctaClickQueue.length > 0 || trafficGeoQueue.length > 0)
  ) {
    await flushAllClickHouseQueues().catch(() => {});
  }
  const client = clickhouseClientInstance;
  clickhouseClientInstance = null;
  if (!client) return;
  try {
    await client.close();
  } catch (err) {
    console.warn("⚠️ ClickHouse client close warning:", (err as any)?.message || err);
  }
}

const DEFAULT_CLICKHOUSE_MAX_OPEN_CONNECTIONS = 12;
const MIN_CLICKHOUSE_MAX_OPEN_CONNECTIONS = 1;
const MAX_CLICKHOUSE_MAX_OPEN_CONNECTIONS = 64;
const DEFAULT_CLICKHOUSE_MAX_EXECUTION_TIME_SEC = 15;
const MIN_CLICKHOUSE_MAX_EXECUTION_TIME_SEC = 1;
const MAX_CLICKHOUSE_MAX_EXECUTION_TIME_SEC = 120;

function parseBoundedPositiveIntEnv(
  rawValue: string | undefined,
  defaultValue: number,
  minValue: number,
  maxValue: number
): number {
  const trimmed = String(rawValue || "").trim();
  if (!trimmed) return defaultValue;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed <= 0) return defaultValue;
  return Math.min(maxValue, Math.max(minValue, parsed));
}

function resolveClickHouseMaxOpenConnections(): number {
  return parseBoundedPositiveIntEnv(
    process.env.CLICKHOUSE_MAX_OPEN_CONNECTIONS,
    DEFAULT_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
    MIN_CLICKHOUSE_MAX_OPEN_CONNECTIONS,
    MAX_CLICKHOUSE_MAX_OPEN_CONNECTIONS
  );
}

function resolveClickHouseMaxExecutionTimeSec(): number {
  return parseBoundedPositiveIntEnv(
    process.env.CLICKHOUSE_MAX_EXECUTION_TIME,
    DEFAULT_CLICKHOUSE_MAX_EXECUTION_TIME_SEC,
    MIN_CLICKHOUSE_MAX_EXECUTION_TIME_SEC,
    MAX_CLICKHOUSE_MAX_EXECUTION_TIME_SEC
  );
}

export function getClickHouseClient(): ClickHouseClient | null {
  if (isClickHouseCircuitOpen()) return null;
  if (clickhouseClientInstance) return clickhouseClientInstance;

  const url = process.env.CLICKHOUSE_HOST;
  const username = process.env.CLICKHOUSE_USER || "default";
  const password = process.env.CLICKHOUSE_PASSWORD;
  const database = process.env.CLICKHOUSE_DATABASE || "default";

  if (!url || !password) {
    return null;
  }

  try {
    clickhouseClientInstance = createClient({
      url,
      username,
      password,
      database,
      request_timeout: 10000,
      max_open_connections: resolveClickHouseMaxOpenConnections(),
      clickhouse_settings: {
        max_execution_time: resolveClickHouseMaxExecutionTimeSec(),
      },
      log: {
        level: ClickHouseLogLevel.OFF,
      },
    });
    return clickhouseClientInstance;
  } catch (err) {
    handleClickHouseOfflineError("initialization", err);
    return null;
  }
}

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

interface NormalizedTrafficGeoRow {
  day_date: string;
  country_code: string;
  city: string;
  visits: number;
  event_ver: number;
  _retryCount?: number;
}

interface NormalizedImpressionRow {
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

interface NormalizedCtaClickRow {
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

interface StreamQueueSpec {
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

function makeStreamShardSpec(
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
const DEFAULT_REDIS_QUEUE_SHARDS = 1;
const MAX_REDIS_QUEUE_SHARDS = 32;

function clampIntEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

export function resolveMaxRedisQueueDepth(env: Record<string, string | undefined> = process.env): number {
  return clampIntEnv(
    env.CH_MAX_REDIS_QUEUE_DEPTH,
    DEFAULT_MAX_REDIS_QUEUE_DEPTH,
    MIN_REDIS_QUEUE_DEPTH,
    MAX_REDIS_QUEUE_DEPTH_LIMIT
  );
}

export function resolveMaxOverflowDlqDepth(env: Record<string, string | undefined> = process.env): number {
  return clampIntEnv(
    env.CH_MAX_OVERFLOW_DLQ_DEPTH,
    DEFAULT_MAX_OVERFLOW_DLQ_DEPTH,
    0,
    MAX_REDIS_QUEUE_DEPTH_LIMIT
  );
}

export function resolveRedisQueueShards(env: Record<string, string | undefined> = process.env): number {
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
    shards.push(makeStreamShardSpec(baseSpec.name, baseSpec.hashTagBase, baseSpec.table, baseSpec.optional, i));
  }
  return shards;
}

const MAX_EVENT_QUEUE_SIZE = 10_000;
const MAX_RETRY_ATTEMPTS = 5;
const MAX_COUNT_DELTA = 1_000_000;
const REDIS_CLAIM_BATCH_SIZE = 500;
const MAX_DRAIN_BATCHES_PER_CALL = 10;
const ORPHAN_PROCESSING_AGE_MS = 5 * 60 * 1000;
const ORPHAN_RECOVERY_INTERVAL_MS = 5 * 60 * 1000;
const ORPHAN_RECOVERY_IDLE_INTERVAL_MS = 15 * 60 * 1000;
const FULL_SHARD_RECONCILIATION_INTERVAL_MS = 15 * 60 * 1000;
const MAX_SCAN_ITERATIONS = 20;
const ROLLUP_MISSING_COOLDOWN_MS = 10 * 60 * 1000;
const ROLLUP_VIEW_INTERACTION_TYPES_SQL =
  "lower(interaction_type) IN ('view', 'seen', 'impression', 'earn_view', 'mutual_view', 'mutual_impression')";
export const CLICKHOUSE_ERASED_USERS_ZSET_KEY = "ch:erased_users";
export const CLICKHOUSE_GDPR_ERASURE_PENDING_KEY = "ch:gdpr_erasure:pending";
export const CLICKHOUSE_GDPR_ERASURE_ATTEMPTS_KEY = "ch:gdpr_erasure:attempts";
const ERASED_USER_TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CLICKHOUSE_ERASURE_TIMEOUT_MS = 10_000;
const MAX_GDPR_ERASURES_PER_SWEEP = 25;
const GDPR_ERASURE_ALERT_THRESHOLD = 5;
const CLICKHOUSE_USER_HASH_REGEX = /^u_[0-9a-f]{32}$/;
const erasedUserHashesL1 = new Map<string, number>();
const gdprErasureAttemptsL1 = new Map<string, number>();

const localDroppedByKey = new Map<string, number>();
let totalSpilledLocal = 0;
let enqueueShardCursor = 0;
let adDailyStatsDedupCooldownUntil = 0;
let lastDedupRollupMissingWarnTime = 0;
let adDailyStatsRollupCooldownUntil = 0;
let lastRollupMissingWarnTime = 0;

export interface ClickHouseQueueTelemetry {
  maxRedisQueueDepth: number;
  maxOverflowDlqDepth: number;
  shardCount: number;
  droppedLocalByKey: Record<string, number>;
  totalDroppedLocal: number;
  totalSpilledLocal: number;
}

export function getClickHouseQueueTelemetry(): ClickHouseQueueTelemetry {
  const droppedLocalByKey: Record<string, number> = {};
  let totalDroppedLocal = 0;
  for (const [key, count] of localDroppedByKey.entries()) {
    droppedLocalByKey[key] = count;
    totalDroppedLocal += count;
  }
  return {
    maxRedisQueueDepth: resolveMaxRedisQueueDepth(),
    maxOverflowDlqDepth: resolveMaxOverflowDlqDepth(),
    shardCount: resolveRedisQueueShards(),
    droppedLocalByKey,
    totalDroppedLocal,
    totalSpilledLocal,
  };
}

function recordLocalQueueDrop(
  queueKey: string,
  droppedCount: number,
  observedDepth: number,
  maxDepth: number,
  reason: string,
  shard?: number
): number {
  if (droppedCount <= 0) return localDroppedByKey.get(queueKey) || 0;
  const nextTotal = (localDroppedByKey.get(queueKey) || 0) + droppedCount;
  localDroppedByKey.set(queueKey, nextTotal);
  console.error(
    JSON.stringify({
      level: "error",
      severity: "CRITICAL",
      event: "clickhouse_queue_overflow_dropped",
      queue: queueKey,
      ...(shard !== undefined ? { shard } : {}),
      reason,
      dropped_count: droppedCount,
      observed_depth: observedDepth,
      max_depth: maxDepth,
      total_dropped_local: nextTotal,
      ts: new Date().toISOString(),
    })
  );
  return nextTotal;
}

function recordLocalQueueSpill(
  queueKey: string,
  dlqKey: string,
  spilledCount: number,
  maxDepth: number,
  reason: string,
  shard?: number
): void {
  if (spilledCount <= 0) return;
  totalSpilledLocal += spilledCount;
  console.warn(
    JSON.stringify({
      level: "warn",
      severity: "HIGH",
      event: "clickhouse_queue_overflow_spilled_to_dlq",
      queue: queueKey,
      dlq: dlqKey,
      ...(shard !== undefined ? { shard } : {}),
      reason,
      spilled_count: spilledCount,
      max_depth: maxDepth,
      total_spilled_local: totalSpilledLocal,
      ts: new Date().toISOString(),
    })
  );
}

async function recordRedisQueueOverflowDrop(
  client: any,
  spec: StreamQueueSpec,
  queueKey: string,
  droppedCount: number,
  observedDepth: number,
  maxDepth: number,
  reason: string
): Promise<void> {
  if (droppedCount <= 0) return;
  recordLocalQueueDrop(queueKey, droppedCount, observedDepth, maxDepth, reason, spec.shard);
  if (client && typeof client.incrby === "function") {
    try {
      await client.incrby(spec.droppedCounter, droppedCount);
    } catch (metricErr) {
      warnRedisFallback(`dropped-counter:${spec.droppedCounter}`, metricErr);
    }
  }
}

function selectTargetShard(baseSpec: StreamQueueSpec): StreamQueueSpec {
  const shards = getClickHouseQueueShards(baseSpec);
  if (shards.length === 1) return shards[0];
  const idx = enqueueShardCursor % shards.length;
  enqueueShardCursor = (enqueueShardCursor + 1) % shards.length;
  return shards[idx];
}

const LUA_CLAIM_BATCH = `
  local src = KEYS[1]
  local dst = KEYS[2]
  local idx = KEYS[3]
  local count = tonumber(ARGV[1]) or 500
  local items = {}
  for i = 1, count do
    local item = redis.call('LPOP', src)
    if not item then break end
    redis.call('RPUSH', dst, item)
    items[#items + 1] = item
  end
  if #items > 0 and idx and idx ~= '' then
    redis.call('SADD', idx, dst)
  end
  return items
`;

const LUA_RECOVER_ORPHAN_LIST = `
  local orphan = KEYS[1]
  local queue = KEYS[2]
  local idx = KEYS[3]
  local dlq = KEYS[4]
  local droppedKey = KEYS[5]
  local maxDepth = tonumber(ARGV[1]) or 100000
  local maxDlqDepth = tonumber(ARGV[2]) or 50000
  local items = redis.call('LRANGE', orphan, 0, -1)
  local spilled = 0
  local dropped = 0
  if #items > 0 then
    for i = 1, #items do
      redis.call('RPUSH', queue, items[i])
    end
    local len = redis.call('LLEN', queue)
    if len > maxDepth then
      local overflow = len - maxDepth
      if dlq and dlq ~= '' and maxDlqDepth > 0 then
        local evicted = redis.call('LRANGE', queue, 0, overflow - 1)
        redis.call('LTRIM', queue, overflow, -1)
        local dlqLen = redis.call('LLEN', dlq)
        for i = 1, #evicted do
          if dlqLen < maxDlqDepth then
            redis.call('RPUSH', dlq, evicted[i])
            dlqLen = dlqLen + 1
            spilled = spilled + 1
          else
            dropped = dropped + 1
          end
        end
      else
        redis.call('LTRIM', queue, -maxDepth, -1)
        dropped = overflow
      end
      if dropped > 0 and droppedKey and droppedKey ~= '' then
        redis.call('INCRBY', droppedKey, dropped)
      end
    end
  end
  redis.call('DEL', orphan)
  if idx and idx ~= '' then
    redis.call('SREM', idx, orphan)
  end
  return {#items, spilled, dropped}
`;

// Single-key compare-and-delete (CLUSTER-safe, zero CROSSSLOT): only clears a shard's
// active marker when its monotonic generation matches the snapshot observed before draining,
// so a concurrent enqueue (RPUSH + HINCRBY) can never be stranded by a trailing HDEL.
const LUA_CLEAR_ACTIVE_SHARD_IF_UNCHANGED = `
  if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
    return redis.call('HDEL', KEYS[1], ARGV[1])
  end
  return 0
`;

// Same-slot atomic spill when primary queue exceeds maxDepth (queue, overflow_dlq, dropped_count
// all share the same shard hash tag — zero CROSSSLOT).
const LUA_SPILL_QUEUE_OVERFLOW = `
  -- Spill oldest items from primary queue to overflow_dlq before dropping
  local queue = KEYS[1]
  local dlq = KEYS[2]
  local droppedKey = KEYS[3]
  local maxDepth = tonumber(ARGV[1]) or 100000
  local maxDlqDepth = tonumber(ARGV[2]) or 50000
  local len = redis.call('LLEN', queue)
  if len <= maxDepth then
    return {0, 0}
  end
  local overflow = len - maxDepth
  local spilled = 0
  local dropped = 0
  if dlq and dlq ~= '' and maxDlqDepth > 0 then
    local evicted = redis.call('LRANGE', queue, 0, overflow - 1)
    redis.call('LTRIM', queue, overflow, -1)
    local dlqLen = redis.call('LLEN', dlq)
    for i = 1, #evicted do
      if dlqLen < maxDlqDepth then
        redis.call('RPUSH', dlq, evicted[i])
        dlqLen = dlqLen + 1
        spilled = spilled + 1
      else
        dropped = dropped + 1
      end
    end
  else
    redis.call('LTRIM', queue, -maxDepth, -1)
    dropped = overflow
  end
  if dropped > 0 and droppedKey and droppedKey ~= '' then
    redis.call('INCRBY', droppedKey, dropped)
  end
  return {spilled, dropped}
`;

// Same-slot atomic trim+capture for overflow_dlq (eliminates LRANGE+LTRIM races under concurrent consumers).
const LUA_TRIM_OVERFLOW_DLQ = `
  -- Atomically capture oldest evicted overflow_dlq entries and trim
  local queue = KEYS[1]
  local droppedKey = KEYS[2]
  local maxDepth = tonumber(ARGV[1]) or 50000
  local maxInspect = tonumber(ARGV[2]) or 500
  local len = redis.call('LLEN', queue)
  if len <= maxDepth then
    return {0, {}}
  end
  local overflow = len - maxDepth
  local evicted = {}
  if maxInspect > 0 then
    local inspectEnd = overflow - 1
    if overflow > maxInspect then
      inspectEnd = maxInspect - 1
    end
    evicted = redis.call('LRANGE', queue, 0, inspectEnd)
  end
  redis.call('LTRIM', queue, overflow, -1)
  if droppedKey and droppedKey ~= '' then
    redis.call('INCRBY', droppedKey, overflow)
  end
  return {overflow, evicted}
`;

function supportsActiveShardTracking(client: any): boolean {
  return (
    Boolean(client) &&
    typeof client.hgetall === "function" &&
    typeof client.hincrby === "function"
  );
}

async function markShardActive(client: any, spec: StreamQueueSpec): Promise<void> {
  if (!client || typeof client.hincrby !== "function") return;
  const activeKey = getClickHouseActiveShardsKey(spec);
  try {
    await client.hincrby(activeKey, String(spec.shard), 1);
  } catch (err) {
    warnRedisFallback(activeKey, err);
  }
}

async function clearActiveShardIfUnchanged(
  client: any,
  activeKey: string,
  shardField: string,
  observedGen: string
): Promise<void> {
  if (!client) return;
  try {
    if (typeof client.eval === "function") {
      try {
        await client.eval(
          LUA_CLEAR_ACTIVE_SHARD_IF_UNCHANGED,
          1,
          activeKey,
          shardField,
          observedGen
        );
        return;
      } catch (evalErr) {
        if (!isLuaUnsupportedError(evalErr)) {
          throw evalErr;
        }
      }
    }
    if (typeof client.hget === "function" && typeof client.hdel === "function") {
      const current = await client.hget(activeKey, shardField);
      if (current !== null && current !== undefined && String(current) === observedGen) {
        await client.hdel(activeKey, shardField);
      }
    }
  } catch (err) {
    warnRedisFallback(activeKey, err);
  }
}

function formatClickHouseDateTime(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace("Z", "");
}

function normalizeEventTimeAndDate(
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

function pseudonymizeClickHouseEmail(email: string): string {
  const normalized = String(email || "").toLowerCase().trim();
  if (!normalized) return "";
  const salt = (process.env.PSEUDONYM_SALT || process.env.CLICKHOUSE_EMAIL_SALT || "").trim();
  if (!salt) {
    const now = Date.now();
    if (isStrictProductionRuntime()) {
      if (now - lastSaltErrorTime > 60000) {
        lastSaltErrorTime = now;
        console.error(
          "CRITICAL: Missing PSEUDONYM_SALT / CLICKHOUSE_EMAIL_SALT in production. Refusing to emit unsalted ClickHouse user_hash."
        );
      }
      return "";
    }
    if (!process.env.VITEST && now - lastSaltErrorTime > 60000) {
      lastSaltErrorTime = now;
      console.warn(
        "⚠️ Missing PSEUDONYM_SALT / CLICKHOUSE_EMAIL_SALT in non-production runtime; using dev-only HMAC salt."
      );
    }
    const devDigest = crypto
      .createHmac("sha256", "dev-test-only-pseudonym-salt")
      .update(normalized)
      .digest("hex");
    return `u_${devDigest.slice(0, 32)}`;
  }
  const digest = crypto.createHmac("sha256", salt).update(normalized).digest("hex");
  return `u_${digest.slice(0, 32)}`;
}

export function hashUserEmailForClickHouse(email: string): string {
  return pseudonymizeClickHouseEmail(email);
}

function isValidClickHouseUserHash(userHash: string): boolean {
  return CLICKHOUSE_USER_HASH_REGEX.test(userHash);
}

function purgeUserHashFromL1Queues(userHash: string): number {
  if (!userHash) return 0;
  let purged = 0;
  for (const queue of [eventQueue, ctaClickQueue] as Array<Array<{ user_hash: string }>>) {
    let writeIdx = 0;
    for (let readIdx = 0; readIdx < queue.length; readIdx++) {
      if (queue[readIdx].user_hash === userHash) {
        purged++;
      } else {
        queue[writeIdx++] = queue[readIdx];
      }
    }
    if (writeIdx < queue.length) {
      queue.length = writeIdx;
    }
  }
  return purged;
}

export async function recordClickHouseUserErasureTombstone(
  userHash: string,
  options?: { pruneExpired?: boolean }
): Promise<boolean> {
  const hash = String(userHash || "").trim();
  if (!isValidClickHouseUserHash(hash)) return false;
  const now = Date.now();
  const expiresAt = now + ERASED_USER_TOMBSTONE_TTL_MS;

  if (erasedUserHashesL1.size > 1024) {
    for (const [k, exp] of erasedUserHashesL1.entries()) {
      if (exp <= now) erasedUserHashesL1.delete(k);
    }
  }
  erasedUserHashesL1.set(hash, expiresAt);
  purgeUserHashFromL1Queues(hash);

  if (!isRedisAvailable()) return false;
  const client = redisConnection as any;
  if (!client || typeof client.zadd !== "function") return false;
  try {
    const res = await client.zadd(CLICKHOUSE_ERASED_USERS_ZSET_KEY, expiresAt, hash);
    if (res === null || res === undefined) {
      warnRedisFallback("erased-users-tombstone-zadd", "returned null");
      return false;
    }
    if (options?.pruneExpired !== false && typeof client.zremrangebyscore === "function") {
      await client
        .zremrangebyscore(CLICKHOUSE_ERASED_USERS_ZSET_KEY, "-inf", now)
        .catch(() => {});
    }
    return true;
  } catch (err) {
    warnRedisFallback("erased-users-tombstone-zadd", err);
    return false;
  }
}

export async function enqueuePendingClickHouseErasure(userHash: string): Promise<boolean> {
  const hash = String(userHash || "").trim();
  if (!isValidClickHouseUserHash(hash)) {
    console.error(
      JSON.stringify({
        level: "error",
        severity: "CRITICAL",
        event: "clickhouse_gdpr_erasure_invalid_hash_rejected",
        ts: new Date().toISOString(),
      })
    );
    return false;
  }
  if (!isRedisAvailable()) {
    console.error(
      JSON.stringify({
        level: "error",
        severity: "CRITICAL",
        event: "clickhouse_gdpr_erasure_enqueue_failed",
        reason: "redis_unavailable",
        ts: new Date().toISOString(),
      })
    );
    return false;
  }
  const client = redisConnection as any;
  if (!client || typeof client.sadd !== "function") {
    console.error(
      JSON.stringify({
        level: "error",
        severity: "CRITICAL",
        event: "clickhouse_gdpr_erasure_enqueue_failed",
        reason: "sadd_unavailable",
        ts: new Date().toISOString(),
      })
    );
    return false;
  }
  try {
    const res = await client.sadd(CLICKHOUSE_GDPR_ERASURE_PENDING_KEY, hash);
    if (res === null || res === undefined) {
      console.error(
        JSON.stringify({
          level: "error",
          severity: "CRITICAL",
          event: "clickhouse_gdpr_erasure_enqueue_failed",
          reason: "sadd_returned_null",
          ts: new Date().toISOString(),
        })
      );
      return false;
    }
    return true;
  } catch (err) {
    console.error(
      JSON.stringify({
        level: "error",
        severity: "CRITICAL",
        event: "clickhouse_gdpr_erasure_enqueue_failed",
        reason: String((err as any)?.message || err || "sadd_error")
          .replace(EMAIL_REDACTION_REGEX, "[REDACTED_EMAIL]")
          .slice(0, 200),
        ts: new Date().toISOString(),
      })
    );
    return false;
  }
}

async function loadActiveErasedUserTombstones(): Promise<Set<string>> {
  const now = Date.now();
  const active = new Set<string>();
  for (const [hash, expiresAt] of erasedUserHashesL1.entries()) {
    if (expiresAt > now) {
      active.add(hash);
    } else {
      erasedUserHashesL1.delete(hash);
    }
  }
  if (isRedisAvailable()) {
    const client = redisConnection as any;
    if (client && typeof client.zrangebyscore === "function") {
      try {
        const members = await client.zrangebyscore(
          CLICKHOUSE_ERASED_USERS_ZSET_KEY,
          now,
          "+inf"
        );
        if (Array.isArray(members)) {
          for (const m of members) {
            if (typeof m === "string" && m.trim()) {
              active.add(m.trim());
            }
          }
        } else if (members === null || members === undefined) {
          warnRedisFallback("erased-users-tombstones", "zrangebyscore returned null");
        }
      } catch (err) {
        warnRedisFallback("erased-users-tombstones", err);
      }
    }
  }
  return active;
}

async function filterTombstonedRows<T extends { user_hash?: string }>(
  table: string,
  rows: T[]
): Promise<T[]> {
  if (rows.length === 0 || (table !== "ad_impressions_v2" && table !== "ad_cta_clicks")) {
    return rows;
  }
  const activeTombstones = await loadActiveErasedUserTombstones();
  if (activeTombstones.size === 0) return rows;
  const surviving: T[] = [];
  let dropped = 0;
  for (const row of rows) {
    if (typeof row?.user_hash === "string" && activeTombstones.has(row.user_hash)) {
      dropped++;
    } else {
      surviving.push(row);
    }
  }
  if (dropped > 0) {
    console.info(
      JSON.stringify({
        level: "info",
        event: "clickhouse_erased_user_rows_suppressed",
        table,
        dropped_count: dropped,
        ts: new Date().toISOString(),
      })
    );
  }
  return surviving;
}

function normalizeImpressionEvent(e: ClickHouseImpressionEvent): NormalizedImpressionRow | null {
  const adId = String(e?.ad_id || "").trim();
  if (!adId) return null;

  const userHash =
    typeof e.user_hash === "string" && e.user_hash.trim()
      ? e.user_hash.trim()
      : pseudonymizeClickHouseEmail(e.user_email);
  if (!userHash) return null;

  const nowMs = Date.now();
  const explicitVer =
    typeof e.event_ver === "number" && Number.isFinite(e.event_ver) && e.event_ver > 0
      ? Math.floor(e.event_ver)
      : 0;
  const { event_time, event_date, event_ms } = normalizeEventTimeAndDate(
    e.event_time,
    e.event_date,
    explicitVer || nowMs
  );
  const eventId =
    typeof e.event_id === "string" && e.event_id.trim()
      ? e.event_id.trim()
      : crypto.randomUUID();
  const eventVer = explicitVer || event_ms || nowMs;

  const rawCpi = Number(e.cost_per_impression);
  const row: NormalizedImpressionRow = {
    event_id: eventId,
    event_ver: eventVer,
    event_time,
    event_date,
    ad_id: adId,
    user_hash: userHash,
    cost_per_impression: Number.isFinite(rawCpi) ? rawCpi : 0,
    interaction_type: String(e.interaction_type || "view").slice(0, 64),
    device_type: String(e.device_type || "unknown").slice(0, 64),
    country: String(e.country || "XX").slice(0, 16),
    count_delta: Math.max(1, Math.min(MAX_COUNT_DELTA, Math.floor(Number(e.count_delta) || 1))),
  };
  if (typeof e._retryCount === "number" && e._retryCount > 0) {
    row._retryCount = Math.floor(e._retryCount);
  }
  return row;
}

function normalizeCtaClickEvent(e: ClickHouseCtaClickEvent): NormalizedCtaClickRow | null {
  const adId = String(e?.ad_id || "").trim();
  if (!adId) return null;

  const userHash =
    typeof e.user_hash === "string" && e.user_hash.trim()
      ? e.user_hash.trim()
      : pseudonymizeClickHouseEmail(e.user_email);
  if (!userHash) return null;

  const nowMs = Date.now();
  const explicitVer =
    typeof e.event_ver === "number" && Number.isFinite(e.event_ver) && e.event_ver > 0
      ? Math.floor(e.event_ver)
      : 0;
  const { event_time, event_date, event_ms } = normalizeEventTimeAndDate(
    e.event_time,
    e.event_date,
    explicitVer || nowMs
  );
  const eventId =
    typeof e.event_id === "string" && e.event_id.trim()
      ? e.event_id.trim()
      : crypto.randomUUID();
  const eventVer = explicitVer || event_ms || nowMs;

  const row: NormalizedCtaClickRow = {
    event_id: eventId,
    event_ver: eventVer,
    event_time,
    event_date,
    ad_id: adId,
    user_hash: userHash,
    click_type: String(e.click_type || "product_cta").slice(0, 64),
    click_delta: Math.max(1, Math.min(MAX_COUNT_DELTA, Math.floor(Number(e.click_delta) || 1))),
  };
  if (typeof e._retryCount === "number" && e._retryCount > 0) {
    row._retryCount = Math.floor(e._retryCount);
  }
  return row;
}

function normalizeTrafficGeoRow(r: ClickHouseTrafficGeoRow): NormalizedTrafficGeoRow | null {
  if (!r || !/^\d{4}-\d{2}-\d{2}$/.test(String(r.day_date || ""))) return null;
  const visits = Math.max(0, Math.floor(Number(r.visits) || 0));
  if (visits <= 0) return null;
  const explicitVer =
    typeof r.event_ver === "number" && Number.isFinite(r.event_ver) && r.event_ver > 0
      ? Math.floor(r.event_ver)
      : 0;
  const row: NormalizedTrafficGeoRow = {
    day_date: String(r.day_date),
    country_code: String(r.country_code || "XX").slice(0, 8),
    city: String(r.city || "").slice(0, 80),
    visits,
    event_ver: explicitVer || Date.now(),
  };
  if (typeof r._retryCount === "number" && r._retryCount > 0) {
    row._retryCount = Math.floor(r._retryCount);
  }
  return row;
}

function stripRetryMeta<T extends { _retryCount?: number }>(row: T): Omit<T, "_retryCount"> {
  const copy = { ...row };
  delete copy._retryCount;
  return copy;
}

const optionalTableCooldownUntil = new Map<string, number>();

function getClickHouseDatabase(): string {
  const raw = String(process.env.CLICKHOUSE_DATABASE || "default").trim();
  return /^[A-Za-z0-9_]+$/.test(raw) ? raw : "default";
}

function isMissingClickHouseTableError(err: any): boolean {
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

function isUnknownTableError(err: any): boolean {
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

function isMissingRollupTableError(err: any): boolean {
  return isUnknownTableError(err);
}

function warnRedisFallback(streamName: string, reason?: unknown) {
  const now = Date.now();
  if (now - lastRedisFallbackWarnTime > 60000) {
    lastRedisFallbackWarnTime = now;
    const detail = reason ? ` (${String((reason as any)?.message || reason)})` : "";
    console.warn(
      `⚠️ ClickHouse Redis queue unavailable for ${streamName}${detail}; using bounded L1 fallback queue.`
    );
  }
}

function isLuaUnsupportedError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || "").toLowerCase();
  return (
    msg.includes("unknown command") ||
    msg.includes("noscript") ||
    msg.includes("noperm") ||
    msg.includes("eval is disabled") ||
    msg.includes("not allowed") ||
    msg.includes("command disabled")
  );
}

function logDroppedRetryExhausted(
  table: string,
  droppedCount: number,
  sampleEventId?: string
): void {
  if (droppedCount <= 0) return;
  const sample = sampleEventId ? ` (sample event_id=${sampleEventId})` : "";
  console.error(
    `CRITICAL: Dropped ${droppedCount} ClickHouse ${table} event(s) after exhausting ${MAX_RETRY_ATTEMPTS} retry attempts${sample}.`
  );
}

function sanitizeDlqRawMessage(raw: unknown): string {
  let serialized: string;
  if (typeof raw === "string") {
    serialized = raw;
  } else if (raw && typeof raw === "object") {
    try {
      serialized = JSON.stringify(stripRetryMeta(raw as { _retryCount?: number }));
    } catch {
      serialized = String(raw);
    }
  } else {
    serialized = String(raw ?? "");
  }
  const redacted = serialized.replace(EMAIL_REDACTION_REGEX, "[REDACTED_EMAIL]");
  return redacted.length > MAX_DLQ_RAW_MESSAGE_CHARS
    ? redacted.slice(0, MAX_DLQ_RAW_MESSAGE_CHARS)
    : redacted;
}

interface DlqQuarantineEntry {
  raw: unknown;
  errorMsg: string;
}

async function quarantineToEventBusDlq(
  client: ClickHouseClient | null,
  sourceTopic: string,
  entries: DlqQuarantineEntry[]
): Promise<boolean> {
  if (entries.length === 0) return true;

  const boundedEntries = entries.slice(0, MAX_DLQ_ROWS_PER_BATCH);
  const overflowDropped = entries.length - boundedEntries.length;
  if (overflowDropped > 0) {
    console.error(
      JSON.stringify({
        level: "error",
        severity: "CRITICAL",
        event: "clickhouse_event_bus_dlq_batch_capped",
        source_topic: sourceTopic,
        dropped_count: overflowDropped,
        max_batch: MAX_DLQ_ROWS_PER_BATCH,
        ts: new Date().toISOString(),
      })
    );
  }

  const sampleError = String(boundedEntries[0]?.errorMsg || "unknown_error")
    .replace(EMAIL_REDACTION_REGEX, "[REDACTED_EMAIL]")
    .slice(0, MAX_DLQ_ERROR_MSG_CHARS);

  if (
    !client ||
    isClickHouseCircuitOpen() ||
    Date.now() < (optionalTableCooldownUntil.get(EVENT_BUS_DLQ_TABLE) || 0)
  ) {
    console.error(
      JSON.stringify({
        level: "error",
        severity: "CRITICAL",
        event: "clickhouse_event_bus_dlq_unavailable",
        source_topic: sourceTopic,
        count: boundedEntries.length,
        sample_error: sampleError,
        ts: new Date().toISOString(),
      })
    );
    return false;
  }

  const ingestedAt = formatClickHouseDateTime(Date.now());
  const rows = boundedEntries.map((entry) => ({
    ingested_at: ingestedAt,
    source_topic: String(sourceTopic).slice(0, 64),
    kafka_offset: 0,
    raw_message: sanitizeDlqRawMessage(entry.raw),
    error_msg: String(entry.errorMsg || "unknown_error")
      .replace(EMAIL_REDACTION_REGEX, "[REDACTED_EMAIL]")
      .slice(0, MAX_DLQ_ERROR_MSG_CHARS),
  }));

  let allOk = true;
  for (let i = 0; i < rows.length; i += MAX_DLQ_ROWS_PER_CHUNK) {
    const chunk = rows.slice(i, i + MAX_DLQ_ROWS_PER_CHUNK);
    try {
      await client.insert({
        table: EVENT_BUS_DLQ_TABLE,
        values: chunk,
        format: "JSONEachRow",
      });
    } catch (dlqErr: any) {
      allOk = false;
      const dlqKind = classifyClickHouseError(dlqErr);
      const shouldBreak =
        dlqKind === "missing_table" ||
        dlqKind === "auth" ||
        dlqKind === "hard_offline" ||
        dlqKind === "soft_transient";
      if (dlqKind === "missing_table") {
        optionalTableCooldownUntil.set(EVENT_BUS_DLQ_TABLE, Date.now() + 10 * 60 * 1000);
      } else if (dlqKind === "hard_offline" || dlqKind === "soft_transient") {
        handleClickHouseOfflineError(`${EVENT_BUS_DLQ_TABLE} quarantine`, dlqErr);
      }
      console.error(
        JSON.stringify({
          level: "error",
          severity: "CRITICAL",
          event: "clickhouse_event_bus_dlq_insert_failed",
          source_topic: sourceTopic,
          count: shouldBreak ? rows.length - i : chunk.length,
          sample_error: sampleError,
          dlq_error: String(dlqErr?.message || dlqErr || "")
            .replace(EMAIL_REDACTION_REGEX, "[REDACTED_EMAIL]")
            .slice(0, MAX_DLQ_ERROR_MSG_CHARS),
          ts: new Date().toISOString(),
        })
      );
      if (shouldBreak || isClickHouseCircuitOpen()) {
        break;
      }
    }
  }
  return allOk;
}

async function spillOrTrimQueueOverflow(
  client: any,
  target: StreamQueueSpec,
  queueKey: string,
  isOverflowDlq: boolean,
  maxDepth: number,
  observedLen: number
): Promise<void> {
  if (observedLen <= maxDepth) return;
  const overflow = observedLen - maxDepth;

  if (!isOverflowDlq) {
    const maxDlqDepth = resolveMaxOverflowDlqDepth();
    let handledByLua = false;
    if (typeof client.eval === "function") {
      try {
        const evalRes = await client.eval(
          LUA_SPILL_QUEUE_OVERFLOW,
          3,
          queueKey,
          target.overflowQueue,
          target.droppedCounter,
          String(maxDepth),
          String(maxDlqDepth)
        );
        if (evalRes === null || evalRes === undefined) {
          warnRedisFallback(queueKey, "spill lua returned null");
          return;
        }
        handledByLua = true;
        if (Array.isArray(evalRes)) {
          const spilledCount = Math.max(0, Number(evalRes[0]) || 0);
          const droppedCount = Math.max(0, Number(evalRes[1]) || 0);
          if (spilledCount > 0) {
            recordLocalQueueSpill(
              queueKey,
              target.overflowQueue,
              spilledCount,
              maxDepth,
              "redis_enqueue_overflow",
              target.shard
            );
          }
          if (droppedCount > 0) {
            recordLocalQueueDrop(
              queueKey,
              droppedCount,
              maxDepth + droppedCount,
              maxDepth,
              "redis_enqueue_dlq_full",
              target.shard
            );
          }
        }
      } catch (evalErr) {
        if (!isLuaUnsupportedError(evalErr)) {
          warnRedisFallback(queueKey, evalErr);
          return;
        }
      }
    }
    if (!handledByLua) {
      if (maxDlqDepth > 0 && typeof client.lrange === "function") {
        const toInspect = Math.min(overflow, MAX_OVERFLOW_EVICT_INSPECT);
        const evicted: string[] = await client.lrange(queueKey, 0, toInspect - 1).catch(() => []);
        if (Array.isArray(evicted) && evicted.length > 0) {
          const spilledOk = await enqueueToRedisQueue(target, evicted, target.overflowQueue);
          if (spilledOk) {
            if (typeof client.ltrim === "function") {
              const trimRes = await client.ltrim(queueKey, evicted.length, -1).catch((trimErr: unknown) => {
                warnRedisFallback(queueKey, trimErr);
                return null;
              });
              if (trimRes === null || trimRes === undefined) {
                warnRedisFallback(queueKey, "ltrim returned null after spill fallback");
              }
            }
            recordLocalQueueSpill(
              queueKey,
              target.overflowQueue,
              evicted.length,
              maxDepth,
              "redis_enqueue_overflow_fallback",
              target.shard
            );
          }
        }
      } else if (typeof client.ltrim === "function") {
        const trimRes = await client.ltrim(queueKey, -maxDepth, -1).catch((trimErr: unknown) => {
          warnRedisFallback(queueKey, trimErr);
          return null;
        });
        if (trimRes !== null && trimRes !== undefined) {
          await recordRedisQueueOverflowDrop(
            client,
            target,
            queueKey,
            overflow,
            observedLen,
            maxDepth,
            "redis_ltrim"
          );
        }
      }
    }
    return;
  }

  // Overflow DLQ itself exceeded maxDlqDepth: atomically capture oldest evicted entries and trim
  // via Lua (with safe non-Lua fallback), log CRITICAL + increment droppedCounter attributed to
  // overflowQueue, and best-effort quarantine evicted rows to default.event_bus_dlq.
  let handledOverflowByLua = false;
  let actualDropped = 0;
  let evicted: string[] = [];
  if (typeof client.eval === "function") {
    try {
      const evalRes = await client.eval(
        LUA_TRIM_OVERFLOW_DLQ,
        2,
        queueKey,
        target.droppedCounter,
        String(maxDepth),
        String(MAX_OVERFLOW_EVICT_INSPECT)
      );
      if (evalRes === null || evalRes === undefined) {
        warnRedisFallback(queueKey, "overflow trim lua returned null");
        return;
      }
      if (Array.isArray(evalRes)) {
        handledOverflowByLua = true;
        actualDropped = Math.max(0, Number(evalRes[0]) || 0);
        if (Array.isArray(evalRes[1])) {
          evicted = evalRes[1].map((item) => String(item));
        }
      }
    } catch (evalErr) {
      if (!isLuaUnsupportedError(evalErr)) {
        warnRedisFallback(queueKey, evalErr);
        return;
      }
    }
  }

  if (handledOverflowByLua) {
    if (actualDropped > 0) {
      recordLocalQueueDrop(
        queueKey,
        actualDropped,
        maxDepth + actualDropped,
        maxDepth,
        "overflow_dlq_ltrim",
        target.shard
      );
      if (actualDropped > evicted.length) {
        console.error(
          JSON.stringify({
            level: "error",
            severity: "CRITICAL",
            event: "clickhouse_overflow_dlq_evict_quarantine_capped",
            queue: queueKey,
            dropped_count: actualDropped,
            quarantined_attempted: evicted.length,
            ts: new Date().toISOString(),
          })
        );
      }
      if (evicted.length > 0) {
        await quarantineToEventBusDlq(
          getClickHouseClient(),
          target.table,
          evicted.map((raw) => ({ raw, errorMsg: "overflow_dlq_evicted" }))
        );
      }
    }
    return;
  }

  if (typeof client.lrange === "function") {
    const inspectCount = Math.min(overflow, MAX_OVERFLOW_EVICT_INSPECT);
    const fetched = await client.lrange(queueKey, 0, inspectCount - 1).catch(() => null);
    if (Array.isArray(fetched)) {
      evicted = fetched.map((item) => String(item));
    }
  }
  let trimSucceeded = false;
  if (typeof client.ltrim === "function") {
    const trimRes = await client.ltrim(queueKey, overflow, -1).catch((trimErr: unknown) => {
      warnRedisFallback(queueKey, trimErr);
      return null;
    });
    // lib/redis.ts safe proxy returns null (not throwing) on disconnect/timeout/quota errors.
    trimSucceeded = trimRes !== null && trimRes !== undefined;
  }
  if (trimSucceeded) {
    await recordRedisQueueOverflowDrop(
      client,
      target,
      queueKey,
      overflow,
      observedLen,
      maxDepth,
      "overflow_dlq_ltrim"
    );
    if (overflow > evicted.length) {
      console.error(
        JSON.stringify({
          level: "error",
          severity: "CRITICAL",
          event: "clickhouse_overflow_dlq_evict_quarantine_capped",
          queue: queueKey,
          dropped_count: overflow,
          quarantined_attempted: evicted.length,
          ts: new Date().toISOString(),
        })
      );
    }
    if (evicted.length > 0) {
      await quarantineToEventBusDlq(
        getClickHouseClient(),
        target.table,
        evicted.map((raw) => ({ raw, errorMsg: "overflow_dlq_evicted" }))
      );
    }
  }
}

async function enqueueToRedisQueue(
  target: StreamQueueSpec,
  serializedItems: string[],
  targetListKey?: string
): Promise<boolean> {
  if (serializedItems.length === 0) return true;
  if (!isRedisAvailable()) return false;

  const client = redisConnection as any;
  const isOverflowDlq = Boolean(targetListKey && targetListKey === target.overflowQueue);
  const queueKey = targetListKey || target.queue;
  const activeShardsKey = getClickHouseActiveShardsKey(target);
  const shardField = String(target.shard);
  const maxDepth = isOverflowDlq ? resolveMaxOverflowDlqDepth() : resolveMaxRedisQueueDepth();
  if (maxDepth <= 0) {
    // Refusing enqueue when DLQ/queue depth is explicitly set to 0 does not discard items
    // on its own — callers retain processingKey or fall back to the primary/L1 queue.
    warnRedisFallback(
      queueKey,
      isOverflowDlq ? "overflow_dlq_disabled" : "redis_queue_disabled"
    );
    return false;
  }

  try {
    if (typeof client.pipeline === "function") {
      const pipe = client.pipeline();
      if (pipe && typeof pipe.rpush === "function") {
        const hasPipeHincrby = typeof pipe.hincrby === "function";
        pipe.rpush(queueKey, ...serializedItems);
        if (hasPipeHincrby) {
          pipe.hincrby(activeShardsKey, shardField, 1);
        }
        const res = await pipe.exec();
        // lib/redis.ts safe proxy returns [] (not an exception) on disconnect, timeout, or quota errors.
        if (!Array.isArray(res) || res.length === 0) {
          warnRedisFallback(queueKey, "empty pipeline response");
          return false;
        }
        const rpushEntry = res[0];
        if (!Array.isArray(rpushEntry) || rpushEntry[0]) {
          throw Array.isArray(rpushEntry) ? rpushEntry[0] : new Error("Invalid pipeline RPUSH response");
        }
        const newLen = Number(rpushEntry[1]);
        if (!Number.isFinite(newLen) || newLen <= 0) {
          warnRedisFallback(queueKey, "RPUSH returned non-positive length");
          return false;
        }
        if (hasPipeHincrby) {
          const activeEntry = res[1];
          if (!Array.isArray(activeEntry)) {
            await markShardActive(client, target);
          } else if (activeEntry[0]) {
            warnRedisFallback(activeShardsKey, activeEntry[0]);
            await markShardActive(client, target);
          } else if (!Number.isFinite(Number(activeEntry[1])) || Number(activeEntry[1]) <= 0) {
            await markShardActive(client, target);
          }
        } else {
          await markShardActive(client, target);
        }
        if (newLen > maxDepth) {
          await spillOrTrimQueueOverflow(client, target, queueKey, isOverflowDlq, maxDepth, newLen);
        }
        return true;
      }
    }
    if (typeof client.rpush === "function") {
      const newLen = await client.rpush(queueKey, ...serializedItems);
      // Safe proxy returns null/0 when offline or quota-limited.
      if (newLen === null || newLen === undefined || (typeof newLen === "number" && newLen <= 0)) {
        warnRedisFallback(queueKey, "RPUSH offline fallback");
        return false;
      }
      await markShardActive(client, target);
      if (Number(newLen) > maxDepth) {
        await spillOrTrimQueueOverflow(
          client,
          target,
          queueKey,
          isOverflowDlq,
          maxDepth,
          Number(newLen)
        );
      }
      return true;
    }
    return false;
  } catch (err) {
    warnRedisFallback(queueKey, err);
    return false;
  }
}

async function claimBatchFromRedisQueue(
  spec: StreamQueueSpec,
  sourceQueueKey = spec.queue,
  batchSize = REDIS_CLAIM_BATCH_SIZE
): Promise<{ processingKey: string; rawItems: string[]; failed: boolean }> {
  if (!isRedisAvailable()) {
    return { processingKey: "", rawItems: [], failed: true };
  }

  const client = redisConnection as any;
  const processingKey = `${spec.processingPrefix}${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;

  try {
    let shouldTryAtomicListFallback = typeof client.eval !== "function";
    if (!shouldTryAtomicListFallback) {
      try {
        const claimed = await client.eval(
          LUA_CLAIM_BATCH,
          3,
          sourceQueueKey,
          processingKey,
          spec.processingIndex,
          String(batchSize)
        );
        if (Array.isArray(claimed)) {
          if (claimed.length > 0) {
            return { processingKey, rawItems: claimed.map((item) => String(item)), failed: false };
          }
          return { processingKey: "", rawItems: [], failed: false };
        }
        // lib/redis.ts safe proxy returns null (not an exception) on disconnect, timeout, or quota errors.
        warnRedisFallback(sourceQueueKey, "invalid claim response");
        return { processingKey: "", rawItems: [], failed: true };
      } catch (evalErr) {
        if (isLuaUnsupportedError(evalErr)) {
          shouldTryAtomicListFallback = true;
        } else {
          throw evalErr;
        }
      }
    }

    const rawItems: string[] = [];
    const hasLmove = typeof client.lmove === "function";
    const hasRpoplpush = typeof client.rpoplpush === "function";
    if (!hasLmove && !hasRpoplpush) {
      return { processingKey: "", rawItems: [], failed: true };
    }

    let moveFailed = false;
    for (let i = 0; i < batchSize; i++) {
      let moved: unknown;
      try {
        moved = hasLmove
          ? await client.lmove(sourceQueueKey, processingKey, "LEFT", "RIGHT")
          : await client.rpoplpush(sourceQueueKey, processingKey);
      } catch (moveErr) {
        moveFailed = true;
        warnRedisFallback(sourceQueueKey, moveErr);
        break;
      }
      if (moved === null || moved === undefined) {
        if (!isRedisAvailable()) {
          moveFailed = true;
        }
        break;
      }
      rawItems.push(String(moved));
    }

    if (rawItems.length > 0 && typeof client.sadd === "function") {
      await client.sadd(spec.processingIndex, processingKey).catch(() => {});
    }
    return rawItems.length > 0
      ? { processingKey, rawItems, failed: false }
      : { processingKey: "", rawItems: [], failed: moveFailed };
  } catch (err) {
    warnRedisFallback(sourceQueueKey, err);
    return { processingKey: "", rawItems: [], failed: true };
  }
}

async function deleteRedisKey(key: string, indexKey?: string): Promise<void> {
  if (!key || !isRedisAvailable()) return;
  const client = redisConnection as any;
  let deleted = false;
  if (typeof client.del === "function") {
    try {
      await client.del(key);
      deleted = true;
    } catch {}
  }
  if (deleted && indexKey && typeof client.srem === "function") {
    await client.srem(indexKey, key).catch(() => {});
  }
}

async function listClickHouseIndexedProcessingKeys(
  client: Record<string, any>,
  indexKey: string
): Promise<string[]> {
  const keys = new Set<string>();
  if (typeof client.sscan === "function") {
    let cursor = "0";
    let iterations = 0;
    do {
      iterations++;
      const res = await client.sscan(indexKey, cursor, "COUNT", 50);
      if (!Array.isArray(res) || res.length < 2) break;
      cursor = String(res[0] ?? "0");
      const batch = Array.isArray(res[1]) ? res[1] : [];
      for (const item of batch) {
        if (typeof item === "string" && item.length > 0) keys.add(item);
      }
    } while (cursor !== "0" && iterations < MAX_SCAN_ITERATIONS);
    return Array.from(keys);
  }
  if (typeof client.smembers === "function") {
    const members = await client.smembers(indexKey);
    if (Array.isArray(members)) {
      for (const item of members) {
        if (typeof item === "string" && item.length > 0) keys.add(item);
      }
    }
  }
  return Array.from(keys);
}

export async function recoverOrphanedClickHouseProcessingKeys(
  maxAgeMs = ORPHAN_PROCESSING_AGE_MS
): Promise<number> {
  if (!isRedisAvailable()) return 0;
  const client = redisConnection as any;
  if (typeof client.sscan !== "function" && typeof client.smembers !== "function") return 0;

  let totalRecovered = 0;
  const now = Date.now();
  const maxDepth = resolveMaxRedisQueueDepth();
  const maxDlqDepth = resolveMaxOverflowDlqDepth();
  const shardCount = resolveRedisQueueShards();
  const specs = Object.values(CLICKHOUSE_REDIS_QUEUES).flatMap((base) =>
    getClickHouseQueueShards(base, shardCount)
  );

  for (const spec of specs) {
    try {
      const keys = await listClickHouseIndexedProcessingKeys(client, spec.processingIndex);
      const staleMembers: string[] = [];

      for (const orphanKey of keys) {
        if (!orphanKey.startsWith(spec.processingPrefix)) {
          staleMembers.push(orphanKey);
          continue;
        }
        if (typeof client.exists === "function") {
          const exists = await client.exists(orphanKey).catch(() => 1);
          // lib/redis.ts safe proxy returns 0 on disconnect/quota cooldown; never treat that as missing.
          if (!isRedisAvailable()) break;
          if (Number(exists) === 0) {
            staleMembers.push(orphanKey);
            continue;
          }
        }
        const suffix = orphanKey.slice(spec.processingPrefix.length);
        const tsPart = Number(suffix.split(":")[0]);
        if (!Number.isFinite(tsPart) || now - tsPart < maxAgeMs) continue;

        let usedLua = false;
        if (typeof client.eval === "function") {
          try {
            const evalRes = await client.eval(
              LUA_RECOVER_ORPHAN_LIST,
              5,
              orphanKey,
              spec.queue,
              spec.processingIndex,
              spec.overflowQueue,
              spec.droppedCounter,
              String(maxDepth),
              String(maxDlqDepth)
            );
            usedLua = true;
            if (evalRes === null || evalRes === undefined) {
              // lib/redis.ts safe proxy returns null on disconnect, timeout, or quota errors;
              // NEVER remove the processing index pointer unless Lua actually ran.
              warnRedisFallback(
                `orphan-recovery:${spec.name}:shard-${spec.shard}`,
                "eval returned null"
              );
              continue;
            }
            if (typeof client.srem === "function") {
              await client.srem(spec.processingIndex, orphanKey).catch(() => {});
            }
            if (Array.isArray(evalRes)) {
              const recoveredCount = Math.max(0, Number(evalRes[0]) || 0);
              const spilledCount = Math.max(0, Number(evalRes[1]) || 0);
              const droppedCount = Math.max(0, Number(evalRes[2]) || 0);
              totalRecovered += recoveredCount;
              if (recoveredCount > 0 || spilledCount > 0) {
                await markShardActive(client, spec);
              }
              if (spilledCount > 0) {
                recordLocalQueueSpill(
                  spec.queue,
                  spec.overflowQueue,
                  spilledCount,
                  maxDepth,
                  "orphan_recovery_overflow",
                  spec.shard
                );
              }
              if (droppedCount > 0) {
                recordLocalQueueDrop(
                  spec.queue,
                  droppedCount,
                  maxDepth + droppedCount,
                  maxDepth,
                  "orphan_recovery_dlq_full",
                  spec.shard
                );
              }
            } else {
              const recoveredCount = Math.max(0, Number(evalRes) || 0);
              totalRecovered += recoveredCount;
              if (recoveredCount > 0) {
                await markShardActive(client, spec);
              }
            }
          } catch (evalErr) {
            if (!isLuaUnsupportedError(evalErr)) {
              throw evalErr;
            }
          }
        }
        if (!usedLua && typeof client.lrange === "function") {
          const items: string[] = await client.lrange(orphanKey, 0, -1);
          if (Array.isArray(items) && items.length > 0) {
            const requeued = await enqueueToRedisQueue(spec, items);
            if (requeued) {
              totalRecovered += items.length;
              await deleteRedisKey(orphanKey, spec.processingIndex);
            }
          } else if (Array.isArray(items)) {
            await deleteRedisKey(orphanKey, spec.processingIndex);
          }
        }
      }

      if (isRedisAvailable() && staleMembers.length > 0 && typeof client.srem === "function") {
        await client.srem(spec.processingIndex, ...staleMembers).catch(() => {});
      }
    } catch (err) {
      warnRedisFallback(`orphan-recovery:${spec.name}:shard-${spec.shard}`, err);
    }
  }

  return totalRecovered;
}

function parseAndNormalizeBatch<T>(
  table: string,
  rawItems: string[],
  normalize: (raw: any) => T | null
): { normalized: T[]; invalidEntries: DlqQuarantineEntry[] } {
  const normalized: T[] = [];
  const invalidEntries: DlqQuarantineEntry[] = [];
  let malformedCount = 0;
  let normalizeFailCount = 0;

  for (const raw of rawItems) {
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      malformedCount++;
      invalidEntries.push({ raw, errorMsg: "malformed_json" });
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      malformedCount++;
      invalidEntries.push({ raw, errorMsg: "malformed_json_non_object" });
      continue;
    }
    const norm = normalize(parsed);
    if (!norm) {
      normalizeFailCount++;
      invalidEntries.push({ raw, errorMsg: "normalization_failed" });
      continue;
    }
    normalized.push(norm);
  }

  if (malformedCount > 0 || normalizeFailCount > 0) {
    console.warn(
      JSON.stringify({
        level: "warn",
        severity: "HIGH",
        event: "clickhouse_invalid_rows_quarantined",
        table,
        malformed_count: malformedCount,
        normalization_failed_count: normalizeFailCount,
        ts: new Date().toISOString(),
      })
    );
  }

  return { normalized, invalidEntries };
}

interface BatchInsertOutcome<T extends { _retryCount?: number }> {
  ok: boolean;
  insertedCount: number;
  retryable: T[];
  missingOptionalTable: boolean;
  quarantinedCount: number;
}

function splitRetryableAndExhausted<T extends { _retryCount?: number }>(
  table: string,
  rows: T[],
  errorMsg: string
): { retryable: T[]; exhausted: DlqQuarantineEntry[] } {
  const retryable: T[] = [];
  const exhausted: DlqQuarantineEntry[] = [];
  let sampleDroppedId: string | undefined;

  for (const item of rows) {
    const nextRetries = (item._retryCount ?? 0) + 1;
    if (nextRetries < MAX_RETRY_ATTEMPTS) {
      retryable.push({ ...item, _retryCount: nextRetries });
    } else {
      exhausted.push({
        raw: item,
        errorMsg: `retry_exhausted:${errorMsg}`,
      });
      if (!sampleDroppedId && typeof (item as any).event_id === "string") {
        sampleDroppedId = (item as any).event_id;
      }
    }
  }

  logDroppedRetryExhausted(table, exhausted.length, sampleDroppedId);
  return { retryable, exhausted };
}

async function insertRowsWithBisectionAndDlq<T extends { _retryCount?: number }>(
  client: ClickHouseClient,
  table: string,
  optional: boolean,
  rows: T[],
  chunkSize = L1_INSERT_CHUNK_SIZE
): Promise<BatchInsertOutcome<T>> {
  let ok = true;
  let insertedCount = 0;
  let missingOptionalTable = false;
  let opsUsed = 0;
  const retryable: T[] = [];
  const budgetDeferred: T[] = [];
  let budgetDeferredErrorMsg = "";
  const toQuarantine: DlqQuarantineEntry[] = [];

  type PendingChunk = { rows: T[]; depth: number };
  const workStack: PendingChunk[] = [];
  const safeChunkSize = Math.max(1, Math.floor(chunkSize));
  for (let i = Math.floor((rows.length - 1) / safeChunkSize) * safeChunkSize; i >= 0; i -= safeChunkSize) {
    workStack.push({ rows: rows.slice(i, i + safeChunkSize), depth: 0 });
  }

  while (workStack.length > 0) {
    const current = workStack.pop()!;
    if (current.rows.length === 0) continue;

    if (isClickHouseCircuitOpen()) {
      ok = false;
      retryable.push(...current.rows);
      while (workStack.length > 0) {
        retryable.push(...workStack.pop()!.rows);
      }
      break;
    }

    opsUsed++;
    try {
      await client.insert({
        table,
        values: current.rows.map((item) => stripRetryMeta(item)),
        format: "JSONEachRow",
      });
      resetClickHouseTransientBackoff();
      insertedCount += current.rows.length;
    } catch (err: any) {
      const kind = classifyClickHouseError(err);
      const errMsg = String(err?.message || err || "insert_failed");

      if (optional && kind === "missing_table") {
        optionalTableCooldownUntil.set(table, Date.now() + 10 * 60 * 1000);
        missingOptionalTable = true;
        ok = false;
        retryable.push(...current.rows);
        while (workStack.length > 0) {
          retryable.push(...workStack.pop()!.rows);
        }
        break;
      }

      if (kind === "deterministic_data") {
        if (current.rows.length === 1) {
          toQuarantine.push({
            raw: current.rows[0],
            errorMsg: `deterministic_error:${errMsg}`,
          });
          continue;
        }
        if (current.depth < MAX_BISECTION_DEPTH && opsUsed < MAX_BISECTION_INSERT_OPS) {
          const mid = Math.floor(current.rows.length / 2);
          // Push right first so left is popped and attempted first
          workStack.push({ rows: current.rows.slice(mid), depth: current.depth + 1 });
          workStack.push({ rows: current.rows.slice(0, mid), depth: current.depth + 1 });
          continue;
        }
        // Bisection budget exhausted: defer remaining mixed chunk until we know whether this pass
        // made forward progress (isolated poison rows or inserted valid rows) so valid rows in
        // multi-poison-row batches do not burn _retryCount prematurely.
        ok = false;
        budgetDeferred.push(...current.rows);
        if (!budgetDeferredErrorMsg) budgetDeferredErrorMsg = errMsg;
        continue;
      }

      // Non-deterministic error (auth, missing non-optional table, hard_offline, soft_transient, http_5xx, unknown):
      // never bisect and never falsely quarantine valid rows.
      ok = false;
      handleClickHouseOfflineError(`${table} ingestion`, err);
      const { retryable: nextRetry, exhausted } = splitRetryableAndExhausted(
        table,
        current.rows,
        errMsg
      );
      retryable.push(...nextRetry);
      toQuarantine.push(...exhausted);
      // Preserve all untouched remaining chunks without burning their _retryCount.
      while (workStack.length > 0) {
        retryable.push(...workStack.pop()!.rows);
      }
      break;
    }
  }

  if (budgetDeferred.length > 0) {
    const madeProgress = insertedCount > 0 || toQuarantine.length > 0;
    if (madeProgress) {
      retryable.push(...budgetDeferred);
    } else {
      const { retryable: nextRetry, exhausted } = splitRetryableAndExhausted(
        table,
        budgetDeferred,
        `bisection_budget_exhausted:${budgetDeferredErrorMsg}`
      );
      retryable.push(...nextRetry);
      toQuarantine.push(...exhausted);
    }
  }

  if (toQuarantine.length > 0) {
    await quarantineToEventBusDlq(client, table, toQuarantine);
  }

  return {
    ok,
    insertedCount,
    retryable,
    missingOptionalTable,
    quarantinedCount: toQuarantine.length,
  };
}

interface DrainListResult {
  ok: boolean;
  drainedEmpty: boolean;
  hadWork: boolean;
  claimFailed?: boolean;
}

interface DrainStreamResult {
  ok: boolean;
  hadWork: boolean;
}

async function drainSingleRedisList<T extends { _retryCount?: number }>(
  spec: StreamQueueSpec,
  sourceQueueKey: string,
  client: ClickHouseClient,
  normalize: (raw: any) => T | null
): Promise<DrainListResult> {
  let hadWork = false;
  for (let batchIdx = 0; batchIdx < MAX_DRAIN_BATCHES_PER_CALL; batchIdx++) {
    if (isClickHouseCircuitOpen()) {
      return { ok: false, drainedEmpty: false, hadWork };
    }
    const { processingKey, rawItems, failed } = await claimBatchFromRedisQueue(
      spec,
      sourceQueueKey,
      REDIS_CLAIM_BATCH_SIZE
    );
    if (failed) {
      return { ok: false, drainedEmpty: false, hadWork, claimFailed: true };
    }
    if (!processingKey || rawItems.length === 0) {
      return { ok: true, drainedEmpty: true, hadWork };
    }

    hadWork = true;
    const { normalized: normalizedBatch, invalidEntries } = parseAndNormalizeBatch<T>(
      spec.table,
      rawItems,
      normalize
    );

    if (invalidEntries.length > 0) {
      await quarantineToEventBusDlq(client, spec.table, invalidEntries);
    }

    if (normalizedBatch.length === 0) {
      await deleteRedisKey(processingKey, spec.processingIndex);
      continue;
    }

    const filteredBatch = await filterTombstonedRows(
      spec.table,
      normalizedBatch as Array<T & { user_hash?: string }>
    );
    if (filteredBatch.length === 0) {
      await deleteRedisKey(processingKey, spec.processingIndex);
      continue;
    }

    const outcome = await insertRowsWithBisectionAndDlq(
      client,
      spec.table,
      spec.optional,
      filteredBatch,
      REDIS_CLAIM_BATCH_SIZE
    );

    if (outcome.ok && outcome.retryable.length === 0) {
      await deleteRedisKey(processingKey, spec.processingIndex);
      continue;
    }

    // Requeue BEFORE deleting processingKey so a mid-requeue crash never drops data —
    // including optional-table UNKNOWN_TABLE cooldown rows (do not discard Redis rows).
    if (outcome.retryable.length > 0) {
      const retryTargetKey =
        sourceQueueKey === spec.overflowQueue && resolveMaxOverflowDlqDepth() <= 0
          ? spec.queue
          : sourceQueueKey;
      const requeued = await enqueueToRedisQueue(
        spec,
        outcome.retryable.map((item) => JSON.stringify(item)),
        retryTargetKey
      );
      if (requeued) {
        await deleteRedisKey(processingKey, spec.processingIndex);
      }
    } else {
      await deleteRedisKey(processingKey, spec.processingIndex);
    }
    return { ok: false, drainedEmpty: false, hadWork };
  }

  return { ok: true, drainedEmpty: false, hadWork: true };
}

async function drainRedisStream<T extends { _retryCount?: number }>(
  baseSpec: StreamQueueSpec,
  client: ClickHouseClient,
  normalize: (raw: any) => T | null
): Promise<DrainStreamResult> {
  if (!isRedisAvailable()) return { ok: true, hadWork: false };
  if (isClickHouseCircuitOpen()) return { ok: false, hadWork: false };
  if (baseSpec.optional && Date.now() < (optionalTableCooldownUntil.get(baseSpec.table) || 0)) {
    return { ok: false, hadWork: false };
  }

  const redisClient = redisConnection as any;
  const activeShardsKey = getClickHouseActiveShardsKey(baseSpec);
  const now = Date.now();
  let effectiveLastSweep = lastFullShardSweepAtByStream.get(baseSpec.name);
  if (effectiveLastSweep === undefined || now < effectiveLastSweep) {
    lastFullShardSweepAtByStream.set(baseSpec.name, now);
    effectiveLastSweep = now;
  }
  const canTrackActiveShards = supportsActiveShardTracking(redisClient);
  const isFullSweepDue =
    !canTrackActiveShards ||
    now - effectiveLastSweep >= FULL_SHARD_RECONCILIATION_INTERVAL_MS;

  let activeShardGens: Map<number, string> | null = null;
  const staleInvalidEntries: Array<{ field: string; gen: string }> = [];

  if (canTrackActiveShards) {
    try {
      const rawMap = await redisClient.hgetall(activeShardsKey);
      if (!isRedisAvailable()) {
        return { ok: false, hadWork: false };
      }
      if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
        activeShardGens = new Map<number, string>();
        for (const [rawField, rawGen] of Object.entries(rawMap)) {
          const parsedShard = Number(rawField);
          if (
            !/^\d+$/.test(rawField) ||
            !Number.isInteger(parsedShard) ||
            String(parsedShard) !== rawField ||
            parsedShard < 0 ||
            parsedShard >= MAX_REDIS_QUEUE_SHARDS
          ) {
            staleInvalidEntries.push({ field: rawField, gen: String(rawGen) });
            continue;
          }
          activeShardGens.set(parsedShard, String(rawGen));
        }
      }
    } catch (err) {
      warnRedisFallback(`active-shards:${baseSpec.name}`, err);
      return { ok: false, hadWork: false };
    }
  }

  for (const stale of staleInvalidEntries) {
    await clearActiveShardIfUnchanged(redisClient, activeShardsKey, stale.field, stale.gen);
  }

  let shardsToDrain: StreamQueueSpec[];
  if (isFullSweepDue || activeShardGens === null) {
    const shardMap = new Map<number, StreamQueueSpec>();
    for (const s of getClickHouseQueueShards(baseSpec)) {
      shardMap.set(s.shard, s);
    }
    if (activeShardGens) {
      for (const shardIdx of activeShardGens.keys()) {
        if (!shardMap.has(shardIdx)) {
          shardMap.set(
            shardIdx,
            shardIdx === 0
              ? baseSpec
              : makeStreamShardSpec(
                  baseSpec.name,
                  baseSpec.hashTagBase,
                  baseSpec.table,
                  baseSpec.optional,
                  shardIdx
                )
          );
        }
      }
    }
    shardsToDrain = Array.from(shardMap.values()).sort((a, b) => a.shard - b.shard);
  } else {
    if (activeShardGens.size === 0) {
      return { ok: true, hadWork: false };
    }
    shardsToDrain = Array.from(activeShardGens.keys())
      .sort((a, b) => a - b)
      .map((shardIdx) =>
        shardIdx === 0
          ? baseSpec
          : makeStreamShardSpec(
              baseSpec.name,
              baseSpec.hashTagBase,
              baseSpec.table,
              baseSpec.optional,
              shardIdx
            )
      );
  }

  let allOk = true;
  let hadWork = false;
  let anyClaimFailed = false;
  for (const shard of shardsToDrain) {
    if (isClickHouseCircuitOpen() || !isRedisAvailable()) {
      return { ok: false, hadWork };
    }

    const primary = await drainSingleRedisList(shard, shard.queue, client, normalize);
    if (primary.hadWork) {
      hadWork = true;
      hasRedisActivitySinceOrphanRecovery = true;
    }
    if (primary.claimFailed) {
      anyClaimFailed = true;
    }
    if (!primary.ok) {
      allOk = false;
      if (isClickHouseCircuitOpen() || !isRedisAvailable()) {
        return { ok: false, hadWork };
      }
      if (shard.optional && Date.now() < (optionalTableCooldownUntil.get(shard.table) || 0)) {
        return { ok: false, hadWork };
      }
      continue;
    }

    if (isClickHouseCircuitOpen() || !isRedisAvailable()) {
      return { ok: false, hadWork };
    }
    const dlq = await drainSingleRedisList(shard, shard.overflowQueue, client, normalize);
    if (dlq.hadWork) {
      hadWork = true;
      hasRedisActivitySinceOrphanRecovery = true;
    }
    if (dlq.claimFailed) {
      anyClaimFailed = true;
    }
    if (!dlq.ok) {
      allOk = false;
      if (isClickHouseCircuitOpen() || !isRedisAvailable()) {
        return { ok: false, hadWork };
      }
      if (shard.optional && Date.now() < (optionalTableCooldownUntil.get(shard.table) || 0)) {
        return { ok: false, hadWork };
      }
      continue;
    }

    if (
      canTrackActiveShards &&
      activeShardGens &&
      activeShardGens.has(shard.shard) &&
      primary.drainedEmpty &&
      dlq.drainedEmpty
    ) {
      const observedGen = activeShardGens.get(shard.shard)!;
      await clearActiveShardIfUnchanged(
        redisClient,
        activeShardsKey,
        String(shard.shard),
        observedGen
      );
    }
  }

  if (
    isFullSweepDue &&
    canTrackActiveShards &&
    !isClickHouseCircuitOpen() &&
    !anyClaimFailed &&
    isRedisAvailable()
  ) {
    lastFullShardSweepAtByStream.set(baseSpec.name, Date.now());
  }

  return { ok: allOk, hadWork };
}

// Bounded in-memory L1 fallback queues (used ONLY when Redis is unavailable).
// Durable Redis-backed requests never rely on unawaited serverless setTimeout timers.
const eventQueue: NormalizedImpressionRow[] = [];
const ctaClickQueue: NormalizedCtaClickRow[] = [];
const trafficGeoQueue: NormalizedTrafficGeoRow[] = [];
let flushTimer: NodeJS.Timeout | null = null;
let optionalFlushTimer: NodeJS.Timeout | null = null;
let isFlushing = false;
let isFlushingOptional = false;
let activeFlushPromise: Promise<DrainStreamResult> | null = null;
let activeOptionalFlushPromise: Promise<DrainStreamResult> | null = null;

function scheduleL1FallbackFlush(delayMs = 1000) {
  if (flushTimer) return;
  const safeDelay = Math.max(1000, Math.min(delayMs, 60_050));
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushClickHouseQueue().catch(() => {});
  }, safeDelay);
  if (typeof flushTimer.unref === "function") {
    flushTimer.unref();
  }
}

function scheduleOptionalL1FallbackFlush(delayMs = 1500) {
  if (optionalFlushTimer) return;
  const safeDelay = Math.max(1500, Math.min(delayMs, 60_050));
  optionalFlushTimer = setTimeout(() => {
    optionalFlushTimer = null;
    flushOptionalClickHouseQueues().catch(() => {});
  }, safeDelay);
  if (typeof optionalFlushTimer.unref === "function") {
    optionalFlushTimer.unref();
  }
}

function pushBoundedL1<T>(queue: T[], items: T[], streamName: string) {
  if (items.length === 0) return;
  queue.push(...items);
  if (queue.length > MAX_EVENT_QUEUE_SIZE) {
    const observed = queue.length;
    const droppedCount = observed - MAX_EVENT_QUEUE_SIZE;
    queue.splice(0, droppedCount);
    recordLocalQueueDrop(`l1:${streamName}`, droppedCount, observed, MAX_EVENT_QUEUE_SIZE, "l1_overflow_trim");
  }
}

function requeueBoundedL1<T>(queue: T[], retryable: T[], streamName: string) {
  if (retryable.length === 0) return;
  const room = Math.max(0, MAX_EVENT_QUEUE_SIZE - queue.length);
  if (room > 0) {
    queue.unshift(...retryable.slice(0, room));
  }
  const droppedCount = retryable.length - room;
  if (droppedCount > 0) {
    recordLocalQueueDrop(
      `l1:${streamName}`,
      droppedCount,
      queue.length + droppedCount,
      MAX_EVENT_QUEUE_SIZE,
      "l1_retry_overflow_drop"
    );
  }
}

async function flushClickHouseQueueInternal(): Promise<DrainStreamResult> {
  if (isFlushing) return { ok: false, hadWork: false };
  const hasL1 = eventQueue.length > 0;
  const redisReady = isRedisAvailable();
  if (!hasL1 && !redisReady) return { ok: true, hadWork: false };
  if (isClickHouseCircuitOpen()) {
    // Re-schedule L1 fallback flush so buffered rows never stay stranded after circuit breaker closes.
    if (hasL1 && !redisReady) {
      scheduleL1FallbackFlush(Math.max(1500, clickhouseOfflineUntil - Date.now() + 50));
    }
    return { ok: false, hadWork: false };
  }

  isFlushing = true;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  const client = getClickHouseClient();
  if (!client) {
    isFlushing = false;
    return { ok: false, hadWork: false };
  }

  const run = (async (): Promise<DrainStreamResult> => {
    let ok = true;
    let hadWork = false;
    try {
      if (hasL1) {
        hadWork = true;
        // Drain/splice BEFORE awaiting client.insert so concurrent events pushed mid-flight are preserved
        const batch = eventQueue.splice(0, eventQueue.length);
        const filteredBatch = await filterTombstonedRows("ad_impressions_v2", batch);
        if (filteredBatch.length > 0) {
          const outcome = await insertRowsWithBisectionAndDlq(
            client,
            "ad_impressions_v2",
            false,
            filteredBatch,
            L1_INSERT_CHUNK_SIZE
          );
          if (!outcome.ok) {
            ok = false;
          }
          if (outcome.retryable.length > 0) {
            if (isRedisAvailable()) {
              const requeued = await enqueueToRedisQueue(
                selectTargetShard(CLICKHOUSE_REDIS_QUEUES.impressions),
                outcome.retryable.map((item) => JSON.stringify(item))
              );
              if (!requeued) {
                requeueBoundedL1(eventQueue, outcome.retryable, "ad_impressions_v2");
              }
            } else {
              requeueBoundedL1(eventQueue, outcome.retryable, "ad_impressions_v2");
            }
          }
        }
      }

      if (ok && redisReady && !isClickHouseCircuitOpen()) {
        const redisRes = await drainRedisStream<NormalizedImpressionRow>(
          CLICKHOUSE_REDIS_QUEUES.impressions,
          client,
          normalizeImpressionEvent
        );
        if (!redisRes.ok) ok = false;
        if (redisRes.hadWork) hadWork = true;
      }

      return { ok, hadWork };
    } finally {
      isFlushing = false;
      activeFlushPromise = null;
      if (eventQueue.length > 0 && !isRedisAvailable()) {
        const retryDelay = isClickHouseCircuitOpen()
          ? Math.max(1500, clickhouseOfflineUntil - Date.now() + 50)
          : 1000;
        scheduleL1FallbackFlush(retryDelay);
      }
    }
  })();

  activeFlushPromise = run;
  return run;
}

export async function flushClickHouseQueue(): Promise<boolean> {
  const res = await flushClickHouseQueueInternal();
  return res.ok;
}

async function flushOptionalClickHouseQueuesInternal(): Promise<DrainStreamResult> {
  if (isFlushingOptional) return { ok: false, hadWork: false };
  const hasL1 = ctaClickQueue.length > 0 || trafficGeoQueue.length > 0;
  const redisReady = isRedisAvailable();
  if (!hasL1 && !redisReady) return { ok: true, hadWork: false };
  if (isClickHouseCircuitOpen()) {
    // Re-schedule optional L1 fallback flush so buffered rows never stay stranded after circuit breaker closes.
    if (hasL1 && !redisReady) {
      scheduleOptionalL1FallbackFlush(Math.max(1500, clickhouseOfflineUntil - Date.now() + 50));
    }
    return { ok: false, hadWork: false };
  }

  const client = getClickHouseClient();
  if (!client) return { ok: false, hadWork: false };

  isFlushingOptional = true;
  if (optionalFlushTimer) {
    clearTimeout(optionalFlushTimer);
    optionalFlushTimer = null;
  }

  const run = (async (): Promise<DrainStreamResult> => {
    let ok = true;
    let hadWork = false;
    let ctaL1Ok = true;
    let geoL1Ok = true;
    try {
      const now = Date.now();
      const ctaCooldownUntil = optionalTableCooldownUntil.get("ad_cta_clicks") || 0;
      if (ctaClickQueue.length > 0 && now >= ctaCooldownUntil) {
        hadWork = true;
        const batch = ctaClickQueue.splice(0, ctaClickQueue.length);
        const filteredBatch = await filterTombstonedRows("ad_cta_clicks", batch);
        if (filteredBatch.length > 0) {
          const outcome = await insertRowsWithBisectionAndDlq(
            client,
            "ad_cta_clicks",
            true,
            filteredBatch,
            L1_INSERT_CHUNK_SIZE
          );
          if (!outcome.ok) {
            ok = false;
            ctaL1Ok = false;
          }
          if (outcome.retryable.length > 0) {
            if (!outcome.missingOptionalTable && isRedisAvailable()) {
              const requeued = await enqueueToRedisQueue(
                selectTargetShard(CLICKHOUSE_REDIS_QUEUES.ctaClicks),
                outcome.retryable.map((item) => JSON.stringify(item))
              );
              if (!requeued) {
                requeueBoundedL1(ctaClickQueue, outcome.retryable, "ad_cta_clicks");
              }
            } else {
              // Retain bounded L1 rows during optionalTableCooldownUntil or Redis outage.
              requeueBoundedL1(ctaClickQueue, outcome.retryable, "ad_cta_clicks");
            }
          }
        }
      } else if (ctaClickQueue.length > 0) {
        // Retain bounded L1 rows until optionalTableCooldownUntil expires.
        ok = false;
        ctaL1Ok = false;
      }

      if (isClickHouseCircuitOpen()) {
        return { ok: false, hadWork: false };
      }

      const geoCooldownUntil = optionalTableCooldownUntil.get("traffic_geo_daily") || 0;
      if (trafficGeoQueue.length > 0 && now >= geoCooldownUntil) {
        hadWork = true;
        const batch = trafficGeoQueue.splice(0, trafficGeoQueue.length);
        const outcome = await insertRowsWithBisectionAndDlq(
          client,
          "traffic_geo_daily",
          true,
          batch,
          L1_INSERT_CHUNK_SIZE
        );
        if (!outcome.ok) {
          ok = false;
          geoL1Ok = false;
        }
        if (outcome.retryable.length > 0) {
          if (!outcome.missingOptionalTable && isRedisAvailable()) {
            const requeued = await enqueueToRedisQueue(
              selectTargetShard(CLICKHOUSE_REDIS_QUEUES.trafficGeo),
              outcome.retryable.map((item) => JSON.stringify(item))
            );
            if (!requeued) {
              requeueBoundedL1(trafficGeoQueue, outcome.retryable, "traffic_geo_daily");
            }
          } else {
            // Retain bounded L1 rows during optionalTableCooldownUntil or Redis outage.
            requeueBoundedL1(trafficGeoQueue, outcome.retryable, "traffic_geo_daily");
          }
        }
      } else if (trafficGeoQueue.length > 0) {
        // Retain bounded L1 rows until optionalTableCooldownUntil expires.
        ok = false;
        geoL1Ok = false;
      }

      if (isClickHouseCircuitOpen()) {
        return { ok: false, hadWork: false };
      }

      if (redisReady) {
        if (ctaL1Ok) {
          const ctaRes = await drainRedisStream<NormalizedCtaClickRow>(
            CLICKHOUSE_REDIS_QUEUES.ctaClicks,
            client,
            normalizeCtaClickEvent
          );
          if (!ctaRes.ok) ok = false;
          if (ctaRes.hadWork) hadWork = true;
        } else {
          ok = false;
        }

        if (isClickHouseCircuitOpen()) {
          return { ok: false, hadWork: false };
        }

        if (geoL1Ok) {
          const geoRes = await drainRedisStream<NormalizedTrafficGeoRow>(
            CLICKHOUSE_REDIS_QUEUES.trafficGeo,
            client,
            normalizeTrafficGeoRow
          );
          if (!geoRes.ok) ok = false;
          if (geoRes.hadWork) hadWork = true;
        } else {
          ok = false;
        }
      }

      return { ok, hadWork };
    } finally {
      isFlushingOptional = false;
      activeOptionalFlushPromise = null;
      if ((ctaClickQueue.length > 0 || trafficGeoQueue.length > 0) && !isRedisAvailable()) {
        const now = Date.now();
        if (isClickHouseCircuitOpen()) {
          scheduleOptionalL1FallbackFlush(
            Math.max(1500, clickhouseOfflineUntil - now + 50)
          );
        } else {
          const ctaReady =
            ctaClickQueue.length > 0 && now >= (optionalTableCooldownUntil.get("ad_cta_clicks") || 0);
          const geoReady =
            trafficGeoQueue.length > 0 &&
            now >= (optionalTableCooldownUntil.get("traffic_geo_daily") || 0);
          const delayMs = ctaReady || geoReady ? 1500 : 60_000;
          scheduleOptionalL1FallbackFlush(delayMs);
        }
      }
    }
  })();

  activeOptionalFlushPromise = run;
  return run;
}

export async function flushOptionalClickHouseQueues(): Promise<boolean> {
  const res = await flushOptionalClickHouseQueuesInternal();
  return res.ok;
}

export function getClickHouseEventBusMode() {
  return resolveEventBusMode();
}

async function publishNormalizedToEventBus<T extends Record<string, unknown>>(
  topic: EventBusTopic,
  rows: T[],
  getIdentity: (row: T) => { event_id: string; event_ver: number; partition_key: string },
  enqueueRedis: (rowsToQueue: T[]) => Promise<boolean>
): Promise<boolean | null> {
  if (resolveEventBusMode() !== "http_proxy") {
    return null;
  }

  const envelopes = rows.map((row) => {
    const id = getIdentity(row);
    return createEventBusEnvelope(topic, row, {
      event_id: id.event_id,
      event_ver: id.event_ver,
      partition_key: id.partition_key,
    });
  });

  const redisFallback = createRedisQueueEventBusPublisher(async (_t, fallbackEnvelopes) => {
    const fallbackRows = fallbackEnvelopes.map((env) => env.payload as T);
    return enqueueRedis(fallbackRows);
  });

  const res = await publishWithEventBusFallback(topic, envelopes, {
    redisFallbackPublisher: redisFallback,
  });
  return res.ok;
}

export async function streamCtaClicksToClickHouse(
  events: ClickHouseCtaClickEvent[]
): Promise<boolean> {
  if (!events || events.length === 0) return true;
  if (Date.now() < (optionalTableCooldownUntil.get("ad_cta_clicks") || 0)) return false;
  if (!hasIngestionTargetConfigured()) return false;

  const normalized = events
    .map((e) => normalizeCtaClickEvent(e))
    .filter((r): r is NormalizedCtaClickRow => Boolean(r));
  if (normalized.length === 0) return false;

  const enqueueCtaRedis = async (rowsToQueue: NormalizedCtaClickRow[]) => {
    if (!isRedisAvailable()) return false;
    return enqueueToRedisQueue(
      selectTargetShard(CLICKHOUSE_REDIS_QUEUES.ctaClicks),
      rowsToQueue.map((item) => JSON.stringify(item))
    );
  };

  const busResult = await publishNormalizedToEventBus(
    "ctaClicks",
    normalized as unknown as Array<Record<string, unknown>>,
    (row) => ({
      event_id: String(row.event_id),
      event_ver: Number(row.event_ver),
      partition_key: String(row.ad_id || row.user_hash),
    }),
    (rowsToQueue) => enqueueCtaRedis(rowsToQueue as unknown as NormalizedCtaClickRow[])
  );
  if (busResult === true) return true;

  if (busResult === null && isRedisAvailable()) {
    const queued = await enqueueCtaRedis(normalized);
    if (queued) return true;
  }

  warnRedisFallback("ad_cta_clicks");
  if (!hasClickHouseEnvConfigured()) return false;
  pushBoundedL1(ctaClickQueue, normalized, "ad_cta_clicks");
  if (!isClickHouseCircuitOpen() && ctaClickQueue.length >= 50) {
    flushOptionalClickHouseQueues().catch(() => {});
  } else {
    scheduleOptionalL1FallbackFlush();
  }
  return true;
}

export async function streamTrafficGeoRollupsToClickHouse(
  rows: ClickHouseTrafficGeoRow[]
): Promise<boolean> {
  if (!rows || rows.length === 0) return true;
  if (Date.now() < (optionalTableCooldownUntil.get("traffic_geo_daily") || 0)) return false;
  if (!hasIngestionTargetConfigured()) return false;

  const normalized = rows
    .map((r) => normalizeTrafficGeoRow(r))
    .filter((r): r is NormalizedTrafficGeoRow => Boolean(r));
  if (normalized.length === 0) return false;

  const enqueueGeoRedis = async (rowsToQueue: NormalizedTrafficGeoRow[]) => {
    if (!isRedisAvailable()) return false;
    return enqueueToRedisQueue(
      selectTargetShard(CLICKHOUSE_REDIS_QUEUES.trafficGeo),
      rowsToQueue.map((item) => JSON.stringify(item))
    );
  };

  const emitMs = Date.now();
  const busResult = await publishNormalizedToEventBus(
    "trafficGeo",
    normalized as unknown as Array<Record<string, unknown>>,
    (row) => ({
      event_id: `geo_${String(row.day_date)}_${String(row.country_code)}_${String(row.city || "all")}`,
      event_ver: Number(row.event_ver) || emitMs,
      partition_key: `${String(row.day_date)}:${String(row.country_code)}`,
    }),
    (rowsToQueue) => enqueueGeoRedis(rowsToQueue as unknown as NormalizedTrafficGeoRow[])
  );
  if (busResult === true) return true;

  if (busResult === null && isRedisAvailable()) {
    const queued = await enqueueGeoRedis(normalized);
    if (queued) return true;
  }

  warnRedisFallback("traffic_geo_daily");
  if (!hasClickHouseEnvConfigured()) return false;
  pushBoundedL1(trafficGeoQueue, normalized, "traffic_geo_daily");
  if (!isClickHouseCircuitOpen() && trafficGeoQueue.length >= 100) {
    flushOptionalClickHouseQueues().catch(() => {});
  } else {
    scheduleOptionalL1FallbackFlush();
  }
  return true;
}

export async function flushAllClickHouseQueues(): Promise<boolean> {
  if (isClickHouseCircuitOpen()) {
    lastClickHouseFlushHadWork = false;
    return false;
  }
  let recovered = 0;
  if (isRedisAvailable()) {
    const now = Date.now();
    if (now < lastOrphanRecoveryTime) {
      lastOrphanRecoveryTime = now;
    }
    const orphanIntervalMs = hasRedisActivitySinceOrphanRecovery
      ? ORPHAN_RECOVERY_INTERVAL_MS
      : ORPHAN_RECOVERY_IDLE_INTERVAL_MS;
    if (now - lastOrphanRecoveryTime >= orphanIntervalMs) {
      lastOrphanRecoveryTime = now;
      hasRedisActivitySinceOrphanRecovery = false;
      recovered = await recoverOrphanedClickHouseProcessingKeys().catch(() => 0);
      if (recovered > 0) {
        hasRedisActivitySinceOrphanRecovery = true;
      }
    }
  }
  const impRes = await flushClickHouseQueueInternal();
  if (isClickHouseCircuitOpen()) {
    lastClickHouseFlushHadWork = false;
    return false;
  }
  const optRes = await flushOptionalClickHouseQueuesInternal();
  lastClickHouseFlushHadWork =
    (recovered > 0 || impRes.hadWork || optRes.hadWork) && !isClickHouseCircuitOpen();
  return Boolean(impRes.ok && optRes.ok);
}

/**
 * Deletes a pseudonymized user hash from ClickHouse analytical tables.
 *
 * Scale & GDPR note (Step 10):
 *   - `ad_impressions_v2` and `ad_cta_clicks` sort by `(event_date, ad_id, type, user_hash, event_id)`,
 *     so `DELETE WHERE user_hash = ...` scans active partitions unless a `bloom_filter` skipping index
 *     is materialized (see `scripts/clickhouse/008_hll_scale_and_gdpr_cdc_blueprint.sql`).
 *   - Set `CLICKHOUSE_ASYNC_GDPR_MUTATIONS=true` under heavy load to submit non-blocking
 *     `mutations_sync=0` deletes; default remains synchronous (`"1"`) for immediate erasure proof.
 *   - Any external `supabase_cdc.*` tables containing raw PII must be covered separately per the
 *     blueprint audit checklist.
 */
async function eraseClickHouseUserHash(hashed: string): Promise<boolean> {
  const client = getClickHouseClient();
  if (!client) return false;
  const db = getClickHouseDatabase();
  const mutationsSync =
    String(process.env.CLICKHOUSE_ASYNC_GDPR_MUTATIONS || "").trim().toLowerCase() === "true"
      ? "0"
      : "1";
  try {
    await client.command({
      query: `ALTER TABLE ${db}.ad_impressions_v2 DELETE WHERE user_hash = {hash:String}`,
      query_params: { hash: hashed },
      clickhouse_settings: { mutations_sync: mutationsSync },
      abort_signal: AbortSignal.timeout(CLICKHOUSE_ERASURE_TIMEOUT_MS),
    });
    resetClickHouseTransientBackoff();
    try {
      await client.command({
        query: `ALTER TABLE ${db}.ad_cta_clicks DELETE WHERE user_hash = {hash:String}`,
        query_params: { hash: hashed },
        clickhouse_settings: { mutations_sync: mutationsSync },
        abort_signal: AbortSignal.timeout(CLICKHOUSE_ERASURE_TIMEOUT_MS),
      });
    } catch (ctaErr: any) {
      if (!isUnknownTableError(ctaErr)) {
        handleClickHouseOfflineError("user erasure delete (ad_cta_clicks)", ctaErr);
        return false;
      }
    }
    return true;
  } catch (err: any) {
    handleClickHouseOfflineError("user erasure delete", err);
    return false;
  }
}

export async function deleteClickHouseUserData(email: string): Promise<boolean> {
  const normalized = String(email || "").toLowerCase().trim();
  if (!normalized) return true;
  const hashed = pseudonymizeClickHouseEmail(normalized);
  if (!hashed) return false;

  await recordClickHouseUserErasureTombstone(hashed);

  const ok = await eraseClickHouseUserHash(hashed);
  if (!ok) {
    await enqueuePendingClickHouseErasure(hashed);
    return false;
  }
  return true;
}

export async function processPendingClickHouseErasures(): Promise<{
  processed: number;
  succeeded: number;
  failed: number;
}> {
  const result = { processed: 0, succeeded: 0, failed: 0 };
  if (!isRedisAvailable()) return result;
  const redisClient = redisConnection as any;
  if (!redisClient) return result;

  const now = Date.now();
  if (typeof redisClient.zremrangebyscore === "function") {
    await redisClient
      .zremrangebyscore(CLICKHOUSE_ERASED_USERS_ZSET_KEY, "-inf", now)
      .catch(() => {});
  }
  if (typeof redisClient.smembers !== "function") return result;

  let pendingRaw: unknown;
  try {
    pendingRaw = await redisClient.smembers(CLICKHOUSE_GDPR_ERASURE_PENDING_KEY);
  } catch (err) {
    warnRedisFallback("gdpr-erasure-pending-smembers", err);
    return result;
  }
  if (!Array.isArray(pendingRaw) || pendingRaw.length === 0) return result;
  if (isClickHouseCircuitOpen() || !getClickHouseClient()) return result;

  const validHashes: string[] = [];
  for (const rawMember of pendingRaw) {
    const rawStr = String(rawMember ?? "");
    const hash = rawStr.trim();
    if (!isValidClickHouseUserHash(hash)) {
      console.error(
        JSON.stringify({
          level: "error",
          severity: "CRITICAL",
          event: "clickhouse_gdpr_erasure_invalid_pending_entry_removed",
          ts: new Date().toISOString(),
        })
      );
      if (typeof redisClient.srem === "function") {
        await redisClient.srem(CLICKHOUSE_GDPR_ERASURE_PENDING_KEY, rawStr).catch(() => {});
      }
      continue;
    }
    validHashes.push(hash);
  }
  if (validHashes.length === 0) return result;

  // Prioritize fresh / lowest-attempt hashes so repeatedly failing entries can never starve new erasures.
  let batch = validHashes;
  if (validHashes.length > MAX_GDPR_ERASURES_PER_SWEEP) {
    let remoteAttempts: Record<string, string> = {};
    if (typeof redisClient.hgetall === "function") {
      try {
        const fetched = await redisClient.hgetall(CLICKHOUSE_GDPR_ERASURE_ATTEMPTS_KEY);
        if (fetched && typeof fetched === "object" && !Array.isArray(fetched)) {
          remoteAttempts = fetched as Record<string, string>;
        }
      } catch {}
    }
    batch = [...validHashes]
      .sort((a, b) => {
        const attA = Number(remoteAttempts[a] ?? gdprErasureAttemptsL1.get(a) ?? 0) || 0;
        const attB = Number(remoteAttempts[b] ?? gdprErasureAttemptsL1.get(b) ?? 0) || 0;
        return attA - attB;
      })
      .slice(0, MAX_GDPR_ERASURES_PER_SWEEP);
  }

  for (const hash of batch) {
    if (isClickHouseCircuitOpen()) break;
    // Refresh both L1 and Redis tombstones (without re-running ZREMRANGEBYSCORE) so peer replicas
    // cannot resurrect a pending user if an earlier ZADD failed or the 7-day tombstone lapsed.
    await recordClickHouseUserErasureTombstone(hash, { pruneExpired: false });

    result.processed++;
    const ok = await eraseClickHouseUserHash(hash);
    if (ok) {
      result.succeeded++;
      gdprErasureAttemptsL1.delete(hash);
      if (typeof redisClient.srem === "function") {
        await redisClient.srem(CLICKHOUSE_GDPR_ERASURE_PENDING_KEY, hash).catch(() => {});
      }
      if (typeof redisClient.hdel === "function") {
        await redisClient.hdel(CLICKHOUSE_GDPR_ERASURE_ATTEMPTS_KEY, hash).catch(() => {});
      }
    } else {
      result.failed++;
      let attempts = (gdprErasureAttemptsL1.get(hash) || 0) + 1;
      if (typeof redisClient.hincrby === "function") {
        try {
          const remoteAttempts = await redisClient.hincrby(
            CLICKHOUSE_GDPR_ERASURE_ATTEMPTS_KEY,
            hash,
            1
          );
          if (Number.isFinite(Number(remoteAttempts)) && Number(remoteAttempts) > 0) {
            attempts = Number(remoteAttempts);
          }
        } catch {}
      }
      if (gdprErasureAttemptsL1.size > 4096) {
        const oldestKey = gdprErasureAttemptsL1.keys().next().value;
        if (oldestKey) gdprErasureAttemptsL1.delete(oldestKey);
      }
      gdprErasureAttemptsL1.set(hash, attempts);
      if (attempts >= GDPR_ERASURE_ALERT_THRESHOLD) {
        console.error(
          JSON.stringify({
            level: "error",
            severity: "CRITICAL",
            event: "clickhouse_gdpr_erasure_retry_stuck",
            attempts,
            ts: new Date().toISOString(),
          })
        );
      }
    }
  }

  return result;
}

/**
 * Durable ClickHouse ingestion for impression/interaction events.
 * Primary path: pushes normalized events (with pre-computed user_hash, event_id, event_ver,
 * event_time, event_date) directly to a bounded, Cluster-safe Redis queue drained by the
 * background worker — eliminating reliance on unawaited serverless setTimeout flushes.
 * Fallback path: bounded L1 in-memory buffer only when Redis is unavailable.
 */
export async function streamImpressionsToClickHouse(
  events: ClickHouseImpressionEvent[]
): Promise<boolean> {
  if (!events || events.length === 0) return true;
  if (!hasIngestionTargetConfigured()) return false;

  const normalized = events
    .map((e) => normalizeImpressionEvent(e))
    .filter((r): r is NormalizedImpressionRow => Boolean(r));
  if (normalized.length === 0) return false;

  const enqueueImpRedis = async (rowsToQueue: NormalizedImpressionRow[]) => {
    if (!isRedisAvailable()) return false;
    return enqueueToRedisQueue(
      selectTargetShard(CLICKHOUSE_REDIS_QUEUES.impressions),
      rowsToQueue.map((item) => JSON.stringify(item))
    );
  };

  const busResult = await publishNormalizedToEventBus(
    "impressions",
    normalized as unknown as Array<Record<string, unknown>>,
    (row) => ({
      event_id: String(row.event_id),
      event_ver: Number(row.event_ver),
      partition_key: String(row.ad_id || row.user_hash),
    }),
    (rowsToQueue) => enqueueImpRedis(rowsToQueue as unknown as NormalizedImpressionRow[])
  );
  if (busResult === true) return true;

  if (busResult === null && isRedisAvailable()) {
    const queued = await enqueueImpRedis(normalized);
    if (queued) return true;
  }

  warnRedisFallback("ad_impressions_v2");
  if (busResult === false && !hasClickHouseEnvConfigured()) return false;
  pushBoundedL1(eventQueue, normalized, "ad_impressions_v2");

  // Bounded L1 fallback only when Redis is unavailable
  if (eventQueue.length >= 25) {
    flushClickHouseQueue().catch(() => {});
  } else {
    scheduleL1FallbackFlush();
  }

  return true;
}

function isFinalFallbackAllowed(): boolean {
  return String(process.env.CLICKHOUSE_ALLOW_FINAL_FALLBACK || "true").trim().toLowerCase() !== "false";
}

function mapDeliveryCountRows(
  rows: Array<{ ad_id?: string; total_delivered?: string | number }>
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const r of rows) {
    if (r?.ad_id) {
      result[r.ad_id] = Number(r.total_delivered || 0);
    }
  }
  return result;
}

async function queryCampaignDeliveryCountsFallbackFinal(
  client: ClickHouseClient,
  db: string,
  cleanAdIds?: string[]
): Promise<Record<string, number>> {
  const hasFilter = Array.isArray(cleanAdIds) && cleanAdIds.length > 0;
  const whereClause = hasFilter
    ? `WHERE ad_id IN ({adIds:Array(String)}) AND ${ROLLUP_VIEW_INTERACTION_TYPES_SQL}`
    : `WHERE ${ROLLUP_VIEW_INTERACTION_TYPES_SQL}`;

  const resultSet = await client.query({
    query: `
      SELECT ad_id, sum(count_delta) AS total_delivered
      FROM ${db}.ad_impressions_v2 FINAL
      ${whereClause}
      GROUP BY ad_id
    `,
    query_params: hasFilter ? { adIds: cleanAdIds } : undefined,
    format: "JSONEachRow",
  });

  const rows: { ad_id: string; total_delivered: string | number }[] = await resultSet.json();
  resetClickHouseTransientBackoff();
  return mapDeliveryCountRows(rows);
}

async function queryCampaignDeliveryCountsFromLegacyRollup(
  client: ClickHouseClient,
  db: string,
  cleanAdIds?: string[]
): Promise<Record<string, number>> {
  const hasFilter = Array.isArray(cleanAdIds) && cleanAdIds.length > 0;
  const whereClause = hasFilter ? "WHERE ad_id IN ({adIds:Array(String)})" : "";
  const resultSet = await client.query({
    query: `
      SELECT ad_id, sum(views + mutual_views) AS total_delivered
      FROM ${db}.ad_daily_stats
      ${whereClause}
      GROUP BY ad_id
    `,
    query_params: hasFilter ? { adIds: cleanAdIds } : undefined,
    format: "JSONEachRow",
  });

  const rows: { ad_id: string; total_delivered: string | number }[] = await resultSet.json();
  resetClickHouseTransientBackoff();
  return mapDeliveryCountRows(rows);
}

/**
 * Fast analytical query to retrieve campaign delivery counts from ClickHouse.
 * Primary path reads the retry-proof `AggregatingMergeTree` rollup table
 * (`default.ad_daily_stats_dedup`, ORDER BY `(ad_id, event_date)`) WITHOUT `FINAL`,
 * using `uniqExactMerge(views_state) + uniqExactMerge(mutual_views_state)`.
 * Backward-compatible rollout fallback chain:
 *   1. ONLY when `ad_daily_stats_dedup` returns `UNKNOWN_TABLE` (code `60`), cools down
 *      for 10m and falls back to `default.ad_daily_stats`.
 *   2. ONLY when `ad_daily_stats` also returns `UNKNOWN_TABLE` (code `60`) AND
 *      `CLICKHOUSE_ALLOW_FINAL_FALLBACK` is not `"false"`, cools down for 10m and
 *      falls back to scoped `ad_impressions_v2 FINAL`.
 * Unexpected errors (including `UNKNOWN_DATABASE` or missing columns) never trigger
 * a fallback. Explicit empty `adIds` arrays return `{}` without scanning.
 */
export async function getCampaignDeliveryCounts(adIds?: string[]): Promise<Record<string, number>> {
  let cleanAdIds: string[] | undefined;
  if (Array.isArray(adIds)) {
    cleanAdIds = Array.from(
      new Set(adIds.map((id) => String(id || "").trim()).filter(Boolean))
    );
    if (cleanAdIds.length === 0) return {};
  }

  const client = getClickHouseClient();
  if (!client) return {};

  const db = getClickHouseDatabase();
  const hasFilter = Array.isArray(cleanAdIds) && cleanAdIds.length > 0;
  const allowFinalFallback = isFinalFallbackAllowed();

  if (Date.now() >= adDailyStatsDedupCooldownUntil) {
    const whereClause = hasFilter ? "WHERE ad_id IN ({adIds:Array(String)})" : "";
    try {
      const resultSet = await client.query({
        query: `
          SELECT ad_id, uniqExactMerge(views_state) + uniqExactMerge(mutual_views_state) AS total_delivered
          FROM ${db}.ad_daily_stats_dedup
          ${whereClause}
          GROUP BY ad_id
        `,
        query_params: hasFilter ? { adIds: cleanAdIds } : undefined,
        format: "JSONEachRow",
      });

      const rows: { ad_id: string; total_delivered: string | number }[] = await resultSet.json();
      resetClickHouseTransientBackoff();
      return mapDeliveryCountRows(rows);
    } catch (err: any) {
      if (!isMissingRollupTableError(err)) {
        handleClickHouseOfflineError("delivery counts dedup rollup query", err);
        return {};
      }
      adDailyStatsDedupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
      const now = Date.now();
      if (now - lastDedupRollupMissingWarnTime > 60_000) {
        lastDedupRollupMissingWarnTime = now;
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "clickhouse_dedup_rollup_table_missing",
            table: `${db}.ad_daily_stats_dedup`,
            fallback_table: `${db}.ad_daily_stats`,
            action: "Apply scripts/clickhouse/005_dedup_ad_daily_stats_views.sql (and historical backfill) for deduplicated view reads.",
            ts: new Date().toISOString(),
          })
        );
      }
    }
  }

  if (Date.now() < adDailyStatsRollupCooldownUntil) {
    if (!allowFinalFallback) return {};
    try {
      return await queryCampaignDeliveryCountsFallbackFinal(client, db, cleanAdIds);
    } catch (err: any) {
      handleClickHouseOfflineError("delivery counts FINAL fallback query", err);
      return {};
    }
  }

  try {
    return await queryCampaignDeliveryCountsFromLegacyRollup(client, db, cleanAdIds);
  } catch (err: any) {
    if (isMissingRollupTableError(err)) {
      adDailyStatsRollupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
      const now = Date.now();
      if (now - lastRollupMissingWarnTime > 60_000) {
        lastRollupMissingWarnTime = now;
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "clickhouse_rollup_table_missing",
            table: `${db}.ad_daily_stats`,
            final_fallback_enabled: allowFinalFallback,
            action: "Apply scripts/clickhouse/004_ad_daily_stats_mv.sql (and historical backfill) to eliminate FINAL reads.",
            ts: new Date().toISOString(),
          })
        );
      }
      if (!allowFinalFallback) return {};
      try {
        return await queryCampaignDeliveryCountsFallbackFinal(client, db, cleanAdIds);
      } catch (fallbackErr: any) {
        handleClickHouseOfflineError("delivery counts FINAL fallback query", fallbackErr);
        return {};
      }
    }
    handleClickHouseOfflineError("delivery counts rollup query", err);
    return {};
  }
}

export interface ClickHouseAdDailySeriesRow {
  ad_id: string;
  event_date: string;
  views: number;
  mutual_views: number;
  earns: number;
}

/**
 * Reads per-ad daily view counts from ClickHouse `ad_daily_stats_dedup` (or `ad_daily_stats`
 * when dedup table is absent). Returns `null` when ClickHouse is unconfigured or unavailable
 * so callers fall back cleanly to bounded Postgres queries.
 */
export async function getAdDailyStatsSeriesFromClickHouse(
  adIds: string[],
  windowStartDate: string
): Promise<ClickHouseAdDailySeriesRow[] | null> {
  const cleanAdIds = Array.from(
    new Set((adIds || []).map((id) => String(id || "").trim()).filter(Boolean))
  ).slice(0, 500);
  if (cleanAdIds.length === 0) return [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(windowStartDate)) return null;

  const client = getClickHouseClient();
  if (!client) return null;
  const db = getClickHouseDatabase();

  if (Date.now() >= adDailyStatsDedupCooldownUntil) {
    try {
      const resultSet = await client.query({
        query: `
          SELECT
            ad_id,
            toString(event_date) AS event_date,
            toUInt64(uniqExactMerge(views_state)) AS views,
            toUInt64(uniqExactMerge(mutual_views_state)) AS mutual_views,
            toUInt64(uniqExactMerge(earns_state)) AS earns
          FROM ${db}.ad_daily_stats_dedup
          WHERE ad_id IN ({adIds:Array(String)})
            AND event_date >= toDate({windowStart:String})
          GROUP BY ad_id, event_date
          ORDER BY event_date ASC
        `,
        query_params: { adIds: cleanAdIds, windowStart: windowStartDate },
        format: "JSONEachRow",
      });
      const rows: Array<Record<string, unknown>> = await resultSet.json();
      resetClickHouseTransientBackoff();
      return rows.map((r) => ({
        ad_id: String(r.ad_id || ""),
        event_date: String(r.event_date || "").slice(0, 10),
        views: Math.max(0, Number(r.views || 0)),
        mutual_views: Math.max(0, Number(r.mutual_views || 0)),
        earns: Math.max(0, Number(r.earns || 0)),
      }));
    } catch (err: any) {
      if (!isMissingRollupTableError(err)) {
        handleClickHouseOfflineError("ad daily series dedup query", err);
        return null;
      }
      adDailyStatsDedupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
    }
  }

  if (Date.now() >= adDailyStatsRollupCooldownUntil) {
    try {
      const resultSet = await client.query({
        query: `
          SELECT
            ad_id,
            toString(event_date) AS event_date,
            toUInt64(sum(views)) AS views,
            toUInt64(sum(mutual_views)) AS mutual_views,
            toUInt64(0) AS earns
          FROM ${db}.ad_daily_stats
          WHERE ad_id IN ({adIds:Array(String)})
            AND event_date >= toDate({windowStart:String})
          GROUP BY ad_id, event_date
          ORDER BY event_date ASC
        `,
        query_params: { adIds: cleanAdIds, windowStart: windowStartDate },
        format: "JSONEachRow",
      });
      const rows: Array<Record<string, unknown>> = await resultSet.json();
      resetClickHouseTransientBackoff();
      return rows.map((r) => ({
        ad_id: String(r.ad_id || ""),
        event_date: String(r.event_date || "").slice(0, 10),
        views: Math.max(0, Number(r.views || 0)),
        mutual_views: Math.max(0, Number(r.mutual_views || 0)),
        earns: 0,
      }));
    } catch (err: any) {
      if (isMissingRollupTableError(err)) {
        adDailyStatsRollupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
      } else {
        handleClickHouseOfflineError("ad daily series rollup query", err);
      }
    }
  }

  return null;
}

export interface ClickHousePlatformDailyPoint {
  event_date: string;
  views: number;
  mutual_views: number;
  earns: number;
}

/**
 * Reads platform-wide daily view totals from ClickHouse rollup tables without `FINAL`.
 * Returns `null` when ClickHouse is unconfigured or unavailable.
 */
export async function getPlatformDailyImpressionSeriesFromClickHouse(
  windowStartDate: string
): Promise<ClickHousePlatformDailyPoint[] | null> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(windowStartDate)) return null;
  const client = getClickHouseClient();
  if (!client) return null;
  const db = getClickHouseDatabase();

  if (Date.now() >= adDailyStatsDedupCooldownUntil) {
    try {
      const resultSet = await client.query({
        query: `
          SELECT
            toString(event_date) AS event_date,
            toUInt64(sum(views_cnt)) AS views,
            toUInt64(sum(mutual_cnt)) AS mutual_views,
            toUInt64(sum(earns_cnt)) AS earns
          FROM (
            SELECT
              ad_id,
              event_date,
              uniqExactMerge(views_state) AS views_cnt,
              uniqExactMerge(mutual_views_state) AS mutual_cnt,
              uniqExactMerge(earns_state) AS earns_cnt
            FROM ${db}.ad_daily_stats_dedup
            WHERE event_date >= toDate({windowStart:String})
            GROUP BY ad_id, event_date
          )
          GROUP BY event_date
          ORDER BY event_date ASC
        `,
        query_params: { windowStart: windowStartDate },
        format: "JSONEachRow",
      });
      const rows: Array<Record<string, unknown>> = await resultSet.json();
      resetClickHouseTransientBackoff();
      return rows.map((r) => ({
        event_date: String(r.event_date || "").slice(0, 10),
        views: Math.max(0, Number(r.views || 0)),
        mutual_views: Math.max(0, Number(r.mutual_views || 0)),
        earns: Math.max(0, Number(r.earns || 0)),
      }));
    } catch (err: any) {
      if (!isMissingRollupTableError(err)) {
        handleClickHouseOfflineError("platform daily impressions dedup query", err);
        return null;
      }
      adDailyStatsDedupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
    }
  }

  if (Date.now() >= adDailyStatsRollupCooldownUntil) {
    try {
      const resultSet = await client.query({
        query: `
          SELECT
            toString(event_date) AS event_date,
            toUInt64(sum(views)) AS views,
            toUInt64(sum(mutual_views)) AS mutual_views,
            toUInt64(0) AS earns
          FROM ${db}.ad_daily_stats
          WHERE event_date >= toDate({windowStart:String})
          GROUP BY event_date
          ORDER BY event_date ASC
        `,
        query_params: { windowStart: windowStartDate },
        format: "JSONEachRow",
      });
      const rows: Array<Record<string, unknown>> = await resultSet.json();
      resetClickHouseTransientBackoff();
      return rows.map((r) => ({
        event_date: String(r.event_date || "").slice(0, 10),
        views: Math.max(0, Number(r.views || 0)),
        mutual_views: Math.max(0, Number(r.mutual_views || 0)),
        earns: 0,
      }));
    } catch (err: any) {
      if (isMissingRollupTableError(err)) {
        adDailyStatsRollupCooldownUntil = Date.now() + ROLLUP_MISSING_COOLDOWN_MS;
      } else {
        handleClickHouseOfflineError("platform daily impressions rollup query", err);
      }
    }
  }

  return null;
}

export interface ClickHouseTrafficGeoSummary {
  countries: Array<{ country_code: string; visits: number }>;
  cities: Array<{ country_code: string; city: string; visits: number }>;
  totalCountryVisits: number;
  totalCityVisits: number;
}

/**
 * Reads aggregated geo traffic rollups and TRUE global denominators from ClickHouse
 * `default.traffic_geo_daily` using deduplicated `max(visits)` per `(day_date, country_code, city)`
 * so unmerged ReplacingMergeTree parts never double-count and `sharePct` uses exact totals.
 * Returns `null` when ClickHouse is unconfigured or unavailable.
 */
export async function getTrafficGeoRollupsFromClickHouse(
  startDate: string,
  endDate: string,
  limitCountries = 40,
  limitCities = 30
): Promise<ClickHouseTrafficGeoSummary | null> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    return null;
  }
  if (startDate > endDate) {
    return { countries: [], cities: [], totalCountryVisits: 0, totalCityVisits: 0 };
  }
  const client = getClickHouseClient();
  if (!client) return null;
  const db = getClickHouseDatabase();
  const safeLimitCountries = Math.max(1, Math.min(200, Math.floor(limitCountries || 40)));
  const safeLimitCities = Math.max(1, Math.min(200, Math.floor(limitCities || 30)));

  try {
    const [countryRes, cityRes, totalsRes] = await Promise.all([
      client.query({
        query: `
          SELECT country_code, toUInt64(sum(day_visits)) AS visits
          FROM (
            SELECT day_date, country_code, max(visits) AS day_visits
            FROM ${db}.traffic_geo_daily
            WHERE day_date >= toDate({startDate:String})
              AND day_date <= toDate({endDate:String})
              AND city = ''
            GROUP BY day_date, country_code
          )
          GROUP BY country_code
          ORDER BY visits DESC
          LIMIT {lim:UInt32}
        `,
        query_params: { startDate, endDate, lim: safeLimitCountries },
        format: "JSONEachRow",
      }),
      client.query({
        query: `
          SELECT country_code, city, toUInt64(sum(day_visits)) AS visits
          FROM (
            SELECT day_date, country_code, city, max(visits) AS day_visits
            FROM ${db}.traffic_geo_daily
            WHERE day_date >= toDate({startDate:String})
              AND day_date <= toDate({endDate:String})
              AND city != ''
            GROUP BY day_date, country_code, city
          )
          GROUP BY country_code, city
          ORDER BY visits DESC
          LIMIT {lim:UInt32}
        `,
        query_params: { startDate, endDate, lim: safeLimitCities },
        format: "JSONEachRow",
      }),
      client.query({
        query: `
          SELECT
            toUInt64(sumIf(day_visits, city = '')) AS total_country_visits,
            toUInt64(sumIf(day_visits, city != '')) AS total_city_visits
          FROM (
            SELECT day_date, country_code, city, max(visits) AS day_visits
            FROM ${db}.traffic_geo_daily
            WHERE day_date >= toDate({startDate:String})
              AND day_date <= toDate({endDate:String})
            GROUP BY day_date, country_code, city
          )
        `,
        query_params: { startDate, endDate },
        format: "JSONEachRow",
      }),
    ]);

    const [countryRows, cityRows, totalRows] = (await Promise.all([
      countryRes.json(),
      cityRes.json(),
      totalsRes.json(),
    ])) as [Array<Record<string, unknown>>, Array<Record<string, unknown>>, Array<Record<string, unknown>>];

    resetClickHouseTransientBackoff();
    return {
      countries: countryRows.map((r) => ({
        country_code: String(r.country_code || "XX").toUpperCase(),
        visits: Math.max(0, Number(r.visits || 0)),
      })),
      cities: cityRows.map((r) => ({
        country_code: String(r.country_code || "XX").toUpperCase(),
        city: String(r.city || "").trim(),
        visits: Math.max(0, Number(r.visits || 0)),
      })),
      totalCountryVisits: Math.max(0, Number(totalRows?.[0]?.total_country_visits || 0)),
      totalCityVisits: Math.max(0, Number(totalRows?.[0]?.total_city_visits || 0)),
    };
  } catch (err: any) {
    if (!isUnknownTableError(err)) {
      handleClickHouseOfflineError("traffic geo rollup query", err);
    }
    return null;
  }
}
