import crypto from "crypto";
import * as clickhouseModule from "../clickhouse";
const { flushAllClickHouseQueues, getClickHouseClient } = clickhouseModule;
import { closeAllQueues } from "../queue";
import { flushAtwScoreBufferToDB } from "../atwBuffer";
import { flushImpressionBuffersToDB } from "../impressionBuffer";
import * as bookmarkBuffersModule from "../bookmarks/bookmarkBuffers";
import * as bookmarkCostGuardModule from "../bookmarks/bookmarkCostGuard";
const {
  BOOKMARK_MSG_SHARD_COUNT,
  flushBookmarkMessageQueueToDB,
  flushBookmarkMessageShardToDB,
  flushBookmarkStateBuffersToDB,
} = bookmarkBuffersModule;
import * as redisModule from "../redis";
const { default: redisConnection, isRedisReady } = redisModule;
import supabaseAdmin from "../utils/dbAdmin";

export type WorkerRole = "all" | "core" | "hls";

export interface StartWorkersResult {
  role: WorkerRole;
  enabledWorkers: string[];
  timersActive: boolean;
}

type CloseableWorker = {
  close: () => Promise<unknown>;
  pause?: (doNotWaitActive?: boolean) => Promise<void> | void;
};

export function resolveWorkerRole(rawRole?: string | null): WorkerRole {
  const candidate = rawRole !== undefined && rawRole !== null ? rawRole : process.env.WORKER_ROLE;
  const normalized = String(candidate ?? "all")
    .trim()
    .toLowerCase();
  if (!normalized || normalized === "all") return "all";
  if (normalized === "core" || normalized === "hls") return normalized;
  console.warn(`⚠️ [Worker Role] Unknown WORKER_ROLE="${candidate}", falling back to "all".`);
  return "all";
}

const CLICKHOUSE_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
const CLICKHOUSE_ERASURE_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const CLICKHOUSE_FLUSH_INTERVAL_MS = 5 * 1000;

function isClickHouseKeepAliveEnabled(): boolean {
  return process.env.CLICKHOUSE_KEEP_ALIVE === "true";
}
const CLICKHOUSE_FLUSH_BACKOFF_STEPS_MS = [
  CLICKHOUSE_FLUSH_INTERVAL_MS,
  15 * 1000,
  30 * 1000,
  60 * 1000,
];
const CLICKHOUSE_BACKOFF_TICK_TOLERANCE_MS = 250;
const ATW_FLUSH_INTERVAL_MS = 10 * 1000;
const IMPRESSION_FLUSH_INTERVAL_MS = 10 * 1000;
const SHARD_FLUSH_INTERVAL_MS = 15 * 1000;
const BOOKMARK_STATE_FLUSH_INTERVAL_MS = 15 * 1000;
const TRAFFIC_ROLLUP_FLUSH_INTERVAL_MS = 5 * 60 * 1000;

const BOOKMARK_MSG_DRAIN_BUSY_DELAY_MS = 100;
const BOOKMARK_MSG_DRAIN_ACTIVE_DELAY_MS = 1_000;
const BOOKMARK_MSG_DRAIN_REDIS_OFFLINE_DELAY_MS = 15_000;
const BOOKMARK_MSG_DRAIN_IDLE_BACKOFF_STEPS_MS = [2_000, 5_000, 10_000, 20_000, 30_000];
const BOOKMARK_MSG_DRAIN_ERROR_BACKOFF_STEPS_MS = [5_000, 10_000, 20_000, 30_000];
const PAYOUT_DRAIN_IDLE_BACKOFF_STEPS_MS = [10_000, 20_000, 30_000, 60_000];
const PAYOUT_DRAIN_ERROR_BACKOFF_STEPS_MS = [15_000, 30_000, 60_000, 120_000];
const PAYOUT_DRAIN_BUSY_DELAY_MS = 1_000;
const PAYOUT_DRAIN_ACTIVE_DELAY_MS = 5_000;
const PAYOUT_DRAIN_LOCK_HELD_DELAY_MS = 15_000;
const PAYOUT_DRAIN_UNAVAILABLE_DELAY_MS = 60_000;
const PAYOUT_AUTO_RESTORE_INTERVAL_MS = 5 * 60 * 1000;
const BOOKMARK_MSG_SHARDS: Array<number | "legacy"> = [
  ...Array.from({ length: BOOKMARK_MSG_SHARD_COUNT }, (_, i) => i),
  "legacy",
];
const BOOKMARK_MSG_DEFAULT_CONCURRENCY = 6;

function resolveBookmarkMsgFlushLockKey(shard: number | "legacy"): string {
  if (
    Object.prototype.hasOwnProperty.call(bookmarkBuffersModule, "getBookmarkMsgFlushLockKey") &&
    typeof (bookmarkBuffersModule as any).getBookmarkMsgFlushLockKey === "function"
  ) {
    return (bookmarkBuffersModule as any).getBookmarkMsgFlushLockKey(shard);
  }
  return shard === "legacy"
    ? "lock:{bm_legacy}:bm_msg_flush:legacy"
    : `lock:{bm_s${shard}}:bm_msg_flush:s${shard}`;
}

function resolveBookmarkMsgFlushConcurrency(): number {
  if (
    Object.prototype.hasOwnProperty.call(bookmarkBuffersModule, "getBookmarkMsgFlushConcurrency") &&
    typeof (bookmarkBuffersModule as any).getBookmarkMsgFlushConcurrency === "function"
  ) {
    return Number((bookmarkBuffersModule as any).getBookmarkMsgFlushConcurrency()) || BOOKMARK_MSG_DEFAULT_CONCURRENCY;
  }
  const raw = Number(process.env.BOOKMARK_MSG_FLUSH_CONCURRENCY);
  if (Number.isFinite(raw) && raw >= 1) {
    return Math.min(BOOKMARK_MSG_SHARD_COUNT, Math.floor(raw));
  }
  return Math.min(BOOKMARK_MSG_DEFAULT_CONCURRENCY, BOOKMARK_MSG_SHARD_COUNT);
}

function resolveBookmarkMsgFlushTimeBudgetMs(): number {
  if (
    Object.prototype.hasOwnProperty.call(bookmarkBuffersModule, "getBookmarkMsgFlushTimeBudgetMs") &&
    typeof (bookmarkBuffersModule as any).getBookmarkMsgFlushTimeBudgetMs === "function"
  ) {
    return Number((bookmarkBuffersModule as any).getBookmarkMsgFlushTimeBudgetMs()) || 8_000;
  }
  return 8_000;
}

function resolveBookmarkMsgFlushLockTtlMs(timeBudgetMs: number): number {
  if (
    Object.prototype.hasOwnProperty.call(bookmarkBuffersModule, "getBookmarkMsgFlushLockTTLMs") &&
    typeof (bookmarkBuffersModule as any).getBookmarkMsgFlushLockTTLMs === "function"
  ) {
    return Number((bookmarkBuffersModule as any).getBookmarkMsgFlushLockTTLMs(timeBudgetMs)) || FLUSH_LOCK_TTL_MS;
  }
  return Math.max(FLUSH_LOCK_TTL_MS, timeBudgetMs * 2 + 5_000);
}

function checkBookmarkDbCircuitOpen(): boolean {
  try {
    if (
      Object.prototype.hasOwnProperty.call(bookmarkCostGuardModule, "isBookmarkDbCircuitOpen") &&
      typeof bookmarkCostGuardModule.isBookmarkDbCircuitOpen === "function"
    ) {
      return Boolean(bookmarkCostGuardModule.isBookmarkDbCircuitOpen());
    }
  } catch {}
  return false;
}

export interface BookmarkMsgDrainCycleResult {
  activeShards: number;
  flushed: number;
  skipped: number;
  hasMore: boolean;
  dbError: boolean;
  circuitOpen: boolean;
  redisOffline: boolean;
  nextDelayMs: number;
}

let bookmarkMsgIdleBackoffIndex = 0;
let bookmarkMsgErrorBackoffIndex = 0;
let inFlightBookmarkMsgDrainPromise: Promise<BookmarkMsgDrainCycleResult> | null = null;

export interface PayoutDrainCycleResult {
  enabled: boolean;
  status: string;
  processedCount: number;
  failedCount: number;
  autoRestoredCount: number;
  reconciliationHoldCount: number;
  outOfOrderAlertCount: number;
  rateLimited: boolean;
  hasMore: boolean;
  nextDelayMs: number;
}

let payoutDrainIdleBackoffIndex = 0;
let payoutDrainErrorBackoffIndex = 0;
let payoutDrainAbortRequested = false;
let lastPayoutAutoRestoreSweepAt = 0;
let inFlightPayoutDrainPromise: Promise<PayoutDrainCycleResult> | null = null;

function isPayoutWorkerFlagEnabled(): boolean {
  return String(process.env.PAYOUT_WORKER_ENABLED || "").trim().toLowerCase() === "true";
}

export async function runPayoutAdaptiveDrainCycle(options?: {
  forceEnabled?: boolean;
}): Promise<PayoutDrainCycleResult> {
  if (!options?.forceEnabled && !isPayoutWorkerFlagEnabled()) {
    return {
      enabled: false,
      status: "disabled",
      processedCount: 0,
      failedCount: 0,
      autoRestoredCount: 0,
      reconciliationHoldCount: 0,
      outOfOrderAlertCount: 0,
      rateLimited: false,
      hasMore: false,
      nextDelayMs: PAYOUT_DRAIN_UNAVAILABLE_DELAY_MS,
    };
  }

  const { runPayoutDispatchCycle } = await import("../services/payoutDispatcherService");
  const nowMs = Date.now();
  const shouldSweepAutoRestore =
    lastPayoutAutoRestoreSweepAt === 0 ||
    nowMs - lastPayoutAutoRestoreSweepAt >= PAYOUT_AUTO_RESTORE_INTERVAL_MS;
  const cycle = await runPayoutDispatchCycle({
    source: "worker_auto",
    actorEmail: "SYSTEM_WORKER",
    skipAutoRestoreSweep: !shouldSweepAutoRestore,
    shouldAbort: () => payoutDrainAbortRequested,
  });
  if (
    shouldSweepAutoRestore &&
    cycle.status !== "lock_held" &&
    cycle.status !== "lock_unavailable" &&
    cycle.status !== "paused" &&
    cycle.status !== "rate_limited"
  ) {
    lastPayoutAutoRestoreSweepAt = nowMs;
  }

  let nextDelayMs: number;
  if (cycle.status === "rate_limited" || cycle.rateLimited) {
    payoutDrainIdleBackoffIndex = 0;
    nextDelayMs = Math.max(2_000, Math.min(cycle.backoffMs || cycle.nextDelayMs || 15_000, 5 * 60_000));
  } else if (cycle.status === "error" || cycle.status === "security_check_failed") {
    payoutDrainIdleBackoffIndex = 0;
    nextDelayMs =
      PAYOUT_DRAIN_ERROR_BACKOFF_STEPS_MS[
        Math.min(payoutDrainErrorBackoffIndex, PAYOUT_DRAIN_ERROR_BACKOFF_STEPS_MS.length - 1)
      ];
    payoutDrainErrorBackoffIndex = Math.min(
      payoutDrainErrorBackoffIndex + 1,
      PAYOUT_DRAIN_ERROR_BACKOFF_STEPS_MS.length - 1
    );
  } else if (cycle.status === "paused" || cycle.status === "lock_unavailable") {
    payoutDrainIdleBackoffIndex = 0;
    payoutDrainErrorBackoffIndex = 0;
    nextDelayMs = PAYOUT_DRAIN_UNAVAILABLE_DELAY_MS;
  } else if (cycle.status === "lock_held") {
    payoutDrainIdleBackoffIndex = 0;
    payoutDrainErrorBackoffIndex = 0;
    nextDelayMs = PAYOUT_DRAIN_LOCK_HELD_DELAY_MS;
  } else if (cycle.hasMore) {
    payoutDrainIdleBackoffIndex = 0;
    payoutDrainErrorBackoffIndex = 0;
    nextDelayMs = PAYOUT_DRAIN_BUSY_DELAY_MS;
  } else if (
    cycle.processedCount > 0 ||
    cycle.failedCount > 0 ||
    cycle.autoRestoredCount > 0
  ) {
    payoutDrainIdleBackoffIndex = 0;
    payoutDrainErrorBackoffIndex = 0;
    nextDelayMs = cycle.nextDelayMs || PAYOUT_DRAIN_ACTIVE_DELAY_MS;
  } else {
    payoutDrainErrorBackoffIndex = 0;
    nextDelayMs =
      PAYOUT_DRAIN_IDLE_BACKOFF_STEPS_MS[
        Math.min(payoutDrainIdleBackoffIndex, PAYOUT_DRAIN_IDLE_BACKOFF_STEPS_MS.length - 1)
      ];
    payoutDrainIdleBackoffIndex = Math.min(
      payoutDrainIdleBackoffIndex + 1,
      PAYOUT_DRAIN_IDLE_BACKOFF_STEPS_MS.length - 1
    );
  }

  return {
    enabled: true,
    status: cycle.status,
    processedCount: cycle.processedCount,
    failedCount: cycle.failedCount,
    autoRestoredCount: cycle.autoRestoredCount,
    reconciliationHoldCount: cycle.reconciliationHoldCount,
    outOfOrderAlertCount: cycle.outOfOrderAlertCount,
    rateLimited: cycle.rateLimited,
    hasMore: cycle.hasMore,
    nextDelayMs,
  };
}

export function resetPayoutDrainStateForTest(): void {
  payoutDrainIdleBackoffIndex = 0;
  payoutDrainErrorBackoffIndex = 0;
  payoutDrainAbortRequested = false;
  lastPayoutAutoRestoreSweepAt = 0;
  inFlightPayoutDrainPromise = null;
}

export function kickPayoutDrainLoop(): void {
  if (!timersStarted || !isPayoutWorkerFlagEnabled() || inFlightPayoutDrainPromise) return;
  payoutDrainIdleBackoffIndex = 0;
  scheduleNextPayoutDrain(0);
}

function isRedisAvailableForBookmarkDrain(): boolean {
  try {
    if (
      Object.prototype.hasOwnProperty.call(redisModule, "isRedisDegradedOrCooldown") &&
      typeof (redisModule as any).isRedisDegradedOrCooldown === "function" &&
      (redisModule as any).isRedisDegradedOrCooldown()
    ) {
      return false;
    }
  } catch {}
  return isRedisReady();
}

/**
 * Executes one adaptive parallel bookmark message drain pass across active shards:
 * - Zero Redis lock/EVAL/SSCAN churn when Redis is offline/degraded, circuit is open, or all shards are empty
 *   (uses single-pipeline LLEN + SCARD discovery when available).
 * - Per-shard Redis Cluster hash-tagged locks (`lock:{bm_s<shard>}:bm_msg_flush:s<shard>` /
 *   `lock:{bm_legacy}:bm_msg_flush:legacy`) with owner-token Lua release, TTL renewal, and lock-loss fencing.
 * - Bounded parallel concurrency via `BOOKMARK_MSG_FLUSH_CONCURRENCY` (default 6, range 1..16).
 */
export async function runBookmarkMsgAdaptiveDrainCycle(): Promise<BookmarkMsgDrainCycleResult> {
  if (!isRedisAvailableForBookmarkDrain()) {
    return {
      activeShards: 0,
      flushed: 0,
      skipped: 0,
      hasMore: false,
      dbError: false,
      circuitOpen: false,
      redisOffline: true,
      nextDelayMs: BOOKMARK_MSG_DRAIN_REDIS_OFFLINE_DELAY_MS,
    };
  }

  if (checkBookmarkDbCircuitOpen()) {
    const nextDelayMs =
      BOOKMARK_MSG_DRAIN_ERROR_BACKOFF_STEPS_MS[
        Math.min(bookmarkMsgErrorBackoffIndex, BOOKMARK_MSG_DRAIN_ERROR_BACKOFF_STEPS_MS.length - 1)
      ];
    bookmarkMsgErrorBackoffIndex = Math.min(
      bookmarkMsgErrorBackoffIndex + 1,
      BOOKMARK_MSG_DRAIN_ERROR_BACKOFF_STEPS_MS.length - 1
    );
    return {
      activeShards: 0,
      flushed: 0,
      skipped: 0,
      hasMore: false,
      dbError: false,
      circuitOpen: true,
      redisOffline: false,
      nextDelayMs,
    };
  }

  const hasMetricsFn =
    Object.prototype.hasOwnProperty.call(bookmarkBuffersModule, "getBookmarkMsgQueueMetrics") &&
    typeof (bookmarkBuffersModule as any).getBookmarkMsgQueueMetrics === "function";
  const metrics = hasMetricsFn
    ? await (bookmarkBuffersModule as any).getBookmarkMsgQueueMetrics(BOOKMARK_MSG_SHARDS)
    : null;
  if (metrics && metrics.redisOffline) {
    return {
      activeShards: 0,
      flushed: 0,
      skipped: 0,
      hasMore: false,
      dbError: false,
      circuitOpen: false,
      redisOffline: true,
      nextDelayMs: BOOKMARK_MSG_DRAIN_REDIS_OFFLINE_DELAY_MS,
    };
  }
  const targets: Array<number | "legacy"> =
    metrics && !metrics.usedFallback ? metrics.activeShards : BOOKMARK_MSG_SHARDS;

  if (targets.length === 0) {
    bookmarkMsgErrorBackoffIndex = 0;
    const nextDelayMs =
      BOOKMARK_MSG_DRAIN_IDLE_BACKOFF_STEPS_MS[
        Math.min(bookmarkMsgIdleBackoffIndex, BOOKMARK_MSG_DRAIN_IDLE_BACKOFF_STEPS_MS.length - 1)
      ];
    bookmarkMsgIdleBackoffIndex = Math.min(
      bookmarkMsgIdleBackoffIndex + 1,
      BOOKMARK_MSG_DRAIN_IDLE_BACKOFF_STEPS_MS.length - 1
    );
    return {
      activeShards: 0,
      flushed: 0,
      skipped: 0,
      hasMore: false,
      dbError: false,
      circuitOpen: false,
      redisOffline: false,
      nextDelayMs,
    };
  }

  const concurrency = resolveBookmarkMsgFlushConcurrency();
  const timeBudgetMs = resolveBookmarkMsgFlushTimeBudgetMs();
  const lockTtlMs = resolveBookmarkMsgFlushLockTtlMs(timeBudgetMs);
  const workerCount = Math.min(concurrency, targets.length);
  const hasDetailedFn =
    Object.prototype.hasOwnProperty.call(bookmarkBuffersModule, "flushBookmarkMessageShardDetailed") &&
    typeof (bookmarkBuffersModule as any).flushBookmarkMessageShardDetailed === "function";
  const hasShardLockFn =
    Object.prototype.hasOwnProperty.call(bookmarkBuffersModule, "runWithBookmarkMsgShardLock") &&
    typeof (bookmarkBuffersModule as any).runWithBookmarkMsgShardLock === "function";

  let cursor = 0;
  let flushed = 0;
  let skipped = 0;
  let hasMore = false;
  let dbError = false;
  let circuitOpen = false;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < targets.length) {
        if (checkBookmarkDbCircuitOpen()) {
          circuitOpen = true;
          break;
        }
        const shard = targets[cursor++];
        const runShard = async (ctx?: { isLockLost: () => boolean }) => {
          if (hasDetailedFn) {
            return (await (bookmarkBuffersModule as any).flushBookmarkMessageShardDetailed(shard, {
              timeBudgetMs,
              shouldContinue: ctx ? () => !ctx.isLockLost() : undefined,
            })) as {
              flushed?: number;
              skipped?: number;
              batches?: number;
              hasMore?: boolean;
              dbError?: boolean;
              circuitOpen?: boolean;
              lockLost?: boolean;
            };
          }
          const basic = (await flushBookmarkMessageShardToDB(shard)) as
            | { flushed?: number; skipped?: number; batches?: number }
            | undefined;
          return {
            flushed: Number(basic?.flushed || 0),
            skipped: Number(basic?.skipped || 0),
            batches: Number(basic?.batches || 0),
            hasMore: false,
            dbError: false,
            circuitOpen: false,
          };
        };

        try {
          if (hasShardLockFn) {
            const locked = await (bookmarkBuffersModule as any).runWithBookmarkMsgShardLock(
              shard,
              (ctx?: { isLockLost: () => boolean }) => runShard(ctx),
              lockTtlMs
            );
            if (locked?.acquired && locked.value) {
              flushed += Number(locked.value.flushed || 0);
              skipped += Number(locked.value.skipped || 0);
              if (locked.value.hasMore) hasMore = true;
              if (locked.value.dbError) dbError = true;
              if (locked.value.circuitOpen) circuitOpen = true;
            }
          } else {
            const lockKey = resolveBookmarkMsgFlushLockKey(shard);
            await runWithCustomDistributedLock(lockKey, async () => {
              const res = await runShard();
              flushed += Number(res?.flushed || 0);
              skipped += Number(res?.skipped || 0);
              if (res?.hasMore) hasMore = true;
              if (res?.dbError) dbError = true;
              if (res?.circuitOpen) circuitOpen = true;
            }, lockTtlMs);
          }
        } catch (err: any) {
          dbError = true;
          console.warn(
            `⚠️ [Write-Behind] Bookmark message shard ${shard} flush warning:`,
            err?.message || err
          );
        }
      }
    })
  );

  let nextDelayMs: number;
  if (dbError || circuitOpen) {
    bookmarkMsgIdleBackoffIndex = 0;
    nextDelayMs =
      BOOKMARK_MSG_DRAIN_ERROR_BACKOFF_STEPS_MS[
        Math.min(bookmarkMsgErrorBackoffIndex, BOOKMARK_MSG_DRAIN_ERROR_BACKOFF_STEPS_MS.length - 1)
      ];
    bookmarkMsgErrorBackoffIndex = Math.min(
      bookmarkMsgErrorBackoffIndex + 1,
      BOOKMARK_MSG_DRAIN_ERROR_BACKOFF_STEPS_MS.length - 1
    );
  } else if (hasMore) {
    bookmarkMsgIdleBackoffIndex = 0;
    bookmarkMsgErrorBackoffIndex = 0;
    // Back off to 1s when remaining items made zero progress (e.g. locked viral ad requeued)
    // to avoid 10 RPCs/sec spinning against Postgres.
    nextDelayMs =
      flushed > 0 || skipped > 0
        ? BOOKMARK_MSG_DRAIN_BUSY_DELAY_MS
        : BOOKMARK_MSG_DRAIN_ACTIVE_DELAY_MS;
  } else if (flushed > 0 || skipped > 0) {
    bookmarkMsgIdleBackoffIndex = 0;
    bookmarkMsgErrorBackoffIndex = 0;
    nextDelayMs = BOOKMARK_MSG_DRAIN_ACTIVE_DELAY_MS;
  } else {
    bookmarkMsgErrorBackoffIndex = 0;
    nextDelayMs =
      BOOKMARK_MSG_DRAIN_IDLE_BACKOFF_STEPS_MS[
        Math.min(bookmarkMsgIdleBackoffIndex, BOOKMARK_MSG_DRAIN_IDLE_BACKOFF_STEPS_MS.length - 1)
      ];
    bookmarkMsgIdleBackoffIndex = Math.min(
      bookmarkMsgIdleBackoffIndex + 1,
      BOOKMARK_MSG_DRAIN_IDLE_BACKOFF_STEPS_MS.length - 1
    );
  }

  return {
    activeShards: targets.length,
    flushed,
    skipped,
    hasMore,
    dbError,
    circuitOpen,
    redisOffline: false,
    nextDelayMs,
  };
}

export function resetBookmarkMsgDrainStateForTest(): void {
  bookmarkMsgIdleBackoffIndex = 0;
  bookmarkMsgErrorBackoffIndex = 0;
  inFlightBookmarkMsgDrainPromise = null;
}

export function kickBookmarkMsgDrainLoop(): void {
  if (!timersStarted || inFlightBookmarkMsgDrainPromise) return;
  bookmarkMsgIdleBackoffIndex = 0;
  scheduleNextBookmarkMsgDrain(0);
}

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const RENEW_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

const FLUSH_LOCK_TTL_MS = 30_000;
const FLUSH_LOCK_RENEW_MS = 10_000;
const inFlightFlushJobs = new Set<string>();

async function runWithCustomDistributedLock(
  lockKey: string,
  fn: (ctx: { isLockLost: () => boolean }) => Promise<unknown>,
  lockTtlMs = FLUSH_LOCK_TTL_MS
): Promise<boolean> {
  if (inFlightFlushJobs.has(lockKey)) return false;
  const lockOwner = crypto.randomUUID();
  const isProdRuntime = process.env.NODE_ENV === "production" && !process.env.VITEST;
  // Allow draining local L1 ClickHouse queues when Redis is unavailable, while keeping
  // cross-node DB/Redis buffer flushes fail-closed in production.
  const isClickHouseJob = lockKey === "lock:flush:clickhouse";
  const allowLocalFallback = isClickHouseJob && !isRedisReady();
  let acquired = !isProdRuntime || allowLocalFallback;
  let lockUsedRedis = false;

  if (isRedisReady()) {
    try {
      const res = await redisConnection.set(lockKey, lockOwner, "PX", lockTtlMs, "NX");
      acquired = Boolean(res);
      lockUsedRedis = acquired;
    } catch {
      // Fail closed in production so concurrent replicas do not double-flush when Redis drops
      acquired = !isProdRuntime || (isClickHouseJob && !isRedisReady());
    }
  }

  if (!acquired) return false;
  inFlightFlushJobs.add(lockKey);

  let lockLost = false;
  let finished = false;
  let renewInFlight = false;
  let lastRenewedOkAt = Date.now();
  const renewIntervalMs = Math.max(1_000, Math.min(FLUSH_LOCK_RENEW_MS, Math.floor(lockTtlMs / 3)));
  let renewTimer: NodeJS.Timeout | null = null;
  const markLost = (reason: string) => {
    if (lockLost) return;
    lockLost = true;
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    console.error(
      JSON.stringify({
        level: "error",
        event: "worker_flush_lock_lost",
        lockKey,
        reason,
        timestamp: new Date().toISOString(),
      })
    );
  };

  if (lockUsedRedis && isRedisReady() && typeof (redisConnection as any).eval === "function") {
    renewTimer = setInterval(() => {
      if (lockLost || finished) return;
      const elapsedSinceRenewMs = Date.now() - lastRenewedOkAt;
      if (
        (renewInFlight && elapsedSinceRenewMs >= lockTtlMs - renewIntervalMs) ||
        elapsedSinceRenewMs >= lockTtlMs - renewIntervalMs / 2
      ) {
        markLost(renewInFlight ? "renewal_hung_past_ttl_margin" : "renewal_overdue_past_ttl_margin");
        return;
      }
      if (renewInFlight) return;
      if (!isRedisReady()) {
        markLost("redis_unavailable_during_renewal");
        return;
      }
      renewInFlight = true;
      Promise.resolve(
        (redisConnection as any).eval(RENEW_LOCK_LUA, 1, lockKey, lockOwner, lockTtlMs)
      )
        .then((res) => {
          if (finished) return;
          if (Number(res) === 1) {
            lastRenewedOkAt = Date.now();
            return;
          }
          if (res !== undefined && res !== null && Number(res) === 0) {
            markLost("owner_token_mismatch_or_expired");
          }
        })
        .catch(() => {
          if (finished) return;
          if (Date.now() - lastRenewedOkAt >= lockTtlMs - renewIntervalMs) {
            markLost("renewal_failures_exceeded_ttl_margin");
          }
        })
        .finally(() => {
          renewInFlight = false;
        });
    }, renewIntervalMs);
    if (renewTimer && typeof renewTimer.unref === "function") {
      renewTimer.unref();
    }
  }

  try {
    await fn({ isLockLost: () => lockLost });
    return true;
  } finally {
    finished = true;
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    inFlightFlushJobs.delete(lockKey);
    if (lockUsedRedis && !lockLost && isRedisReady()) {
      await redisConnection.eval(RELEASE_LOCK_LUA, 1, lockKey, lockOwner).catch(() => {});
    }
  }
}

async function runWithDistributedFlushLock(
  jobName: string,
  fn: (ctx: { isLockLost: () => boolean }) => Promise<unknown>
): Promise<boolean> {
  return runWithCustomDistributedLock(`lock:flush:${jobName}`, fn, FLUSH_LOCK_TTL_MS);
}

export async function flushPendingCommissionAndYieldShards(): Promise<void> {
  await Promise.allSettled([
    supabaseAdmin.rpc("flush_agent_commission_shards_atomic", {
      p_target_email: null,
      p_limit: 500,
    }),
    supabaseAdmin.rpc("flush_affiliate_yield_shards_atomic", {
      p_target_email: null,
    }),
  ]);
}

const PITCH_SHARD_FLUSH_BATCH_SIZE = 500;
const PITCH_SHARD_FLUSH_MAX_BATCHES = 4;

export async function flushPendingAdPitchShards(): Promise<void> {
  try {
    for (let batch = 0; batch < PITCH_SHARD_FLUSH_MAX_BATCHES; batch++) {
      const res = await supabaseAdmin.rpc("flush_ad_pitch_shards_batch", {
        p_max_ads: PITCH_SHARD_FLUSH_BATCH_SIZE,
      });
      if (res?.error) {
        const code = String((res.error as any)?.code || "");
        // Silently tolerate pending migration until 20261228130000 is applied
        if (code !== "42883" && code !== "PGRST202" && code !== "42P01") {
          console.warn(
            "⚠️ [Write-Behind] Ad pitch shard flush warning:",
            (res.error as any)?.message || res.error
          );
        }
        break;
      }
      const payload = res?.data as Record<string, unknown> | null | undefined;
      if (payload && typeof payload === "object" && payload.success === false) {
        console.warn(
          JSON.stringify({
            event: "worker_pitch_shard_flush_deferred",
            code: String(payload.code || "RPC_FAILED"),
            error: String(payload.error || "flush_ad_pitch_shards_batch returned success=false"),
            timestamp: new Date().toISOString(),
          })
        );
        break;
      }
      const flushedAds = Number(payload?.flushed_ads ?? 0) || 0;
      const drainedRows = Number(payload?.drained_rows ?? 0) || 0;
      const droppedOrphans = Number(payload?.dropped_orphans ?? 0) || 0;
      const madeProgress = flushedAds > 0 || drainedRows > 0 || droppedOrphans > 0;
      if (typeof payload?.has_more === "boolean") {
        if (!payload.has_more || !madeProgress) {
          break;
        }
      } else {
        const processed = flushedAds + droppedOrphans;
        if (processed < PITCH_SHARD_FLUSH_BATCH_SIZE) {
          break;
        }
      }
    }
  } catch (err: any) {
    console.warn("⚠️ [Write-Behind] Ad pitch shard flush warning:", err?.message || err);
  }
}

export async function flushPendingSavedAudienceShards(): Promise<void> {
  try {
    const res = await supabaseAdmin.rpc("flush_advertiser_audience_stats_shards_batch", {
      p_max_advertisers: 500,
    });
    if (res?.error) {
      const code = String((res.error as any)?.code || "");
      if (code !== "42883" && code !== "PGRST202" && code !== "42P01") {
        console.warn(
          "⚠️ [Write-Behind] Saved audience shard flush warning:",
          (res.error as any)?.message || res.error
        );
      }
      return;
    }
    const payload = res?.data as Record<string, unknown> | null | undefined;
    if (payload && typeof payload === "object" && payload.success === false && String(payload.code || "") !== "BUSY") {
      console.warn(
        JSON.stringify({
          event: "worker_saved_audience_shard_flush_deferred",
          code: String(payload.code || "RPC_FAILED"),
          error: String(payload.error || "flush_advertiser_audience_stats_shards_batch returned success=false"),
          timestamp: new Date().toISOString(),
        })
      );
    }
  } catch (err: any) {
    console.warn("⚠️ [Write-Behind] Saved audience shard flush warning:", err?.message || err);
  }
}

export async function refreshPendingNewSignupSupplyCache(options?: {
  shouldAbort?: () => boolean;
}): Promise<void> {
  if (!isRedisAvailableForBookmarkDrain()) return;
  try {
    const { refreshDirtyNewSignupSupplyCache } = await import("../ads/newSignupSupply");
    await refreshDirtyNewSignupSupplyCache(supabaseAdmin, {
      maxAds: 50,
      includeProactiveActive: true,
      shouldAbort: options?.shouldAbort,
    });
  } catch (err: any) {
    console.warn(
      "⚠️ [Write-Behind] New signup supply cache refresh warning:",
      err?.message || err
    );
  }
}

export async function pingClickHouseHeartbeat(): Promise<boolean> {
  const client = getClickHouseClient();
  if (!client) return false;

  try {
    const pingResult = await client.ping();
    if (pingResult.success) {
      await client.query({
        query: "SELECT 1",
        format: "JSONEachRow",
      });
      console.log("⚡ [Render Worker] ClickHouse Cloud keep-alive ping successful (Instance Warm)");
      return true;
    }
    return false;
  } catch (err: any) {
    console.warn("⚠️ [Render Worker] ClickHouse keep-alive ping warning:", err?.message || err);
    return false;
  }
}

let clickhouseWarmupTimer: NodeJS.Timeout | null = null;
let clickhouseHeartbeatTimer: NodeJS.Timeout | null = null;
let clickhouseErasureTimer: NodeJS.Timeout | null = null;
let clickhouseFlushTimer: NodeJS.Timeout | null = null;
let clickhouseIdleBackoffIndex = 0;
let nextClickHouseFlushAt = 0;
let atwFlushTimer: NodeJS.Timeout | null = null;
let impressionFlushTimer: NodeJS.Timeout | null = null;
let shardFlushTimer: NodeJS.Timeout | null = null;
let bookmarkMsgFlushTimer: NodeJS.Timeout | null = null;
let bookmarkStateFlushTimer: NodeJS.Timeout | null = null;
let trafficRollupFlushTimer: NodeJS.Timeout | null = null;
let payoutDrainTimer: NodeJS.Timeout | null = null;
let timersStarted = false;

let activeRole: WorkerRole = resolveWorkerRole();
let hasStartedWorkers = false;
const loadedWorkers = new Map<string, CloseableWorker>();
let loadedFlushBatch: (() => Promise<void>) | null = null;

export function getActiveWorkerRole(): WorkerRole {
  return activeRole;
}

function scheduleNextBookmarkMsgDrain(delayMs: number): void {
  if (!timersStarted) return;
  if (bookmarkMsgFlushTimer) {
    clearTimeout(bookmarkMsgFlushTimer);
    bookmarkMsgFlushTimer = null;
  }
  const safeDelay = Math.max(0, Math.floor(delayMs));
  bookmarkMsgFlushTimer = setTimeout(() => {
    bookmarkMsgFlushTimer = null;
    if (!timersStarted) return;
    if (inFlightBookmarkMsgDrainPromise) return;
    const drainPromise = runBookmarkMsgAdaptiveDrainCycle()
      .catch((err) => {
        console.warn(
          "⚠️ [Write-Behind] Bookmark message adaptive drain loop warning:",
          err?.message || err
        );
        return {
          activeShards: 0,
          flushed: 0,
          skipped: 0,
          hasMore: false,
          dbError: true,
          circuitOpen: false,
          redisOffline: false,
          nextDelayMs: BOOKMARK_MSG_DRAIN_ERROR_BACKOFF_STEPS_MS[0],
        };
      })
      .finally(() => {
        if (inFlightBookmarkMsgDrainPromise === drainPromise) {
          inFlightBookmarkMsgDrainPromise = null;
        }
      });
    inFlightBookmarkMsgDrainPromise = drainPromise;
    drainPromise.then((res) => {
      if (timersStarted) {
        scheduleNextBookmarkMsgDrain(res.nextDelayMs);
      }
    });
  }, safeDelay);
  if (bookmarkMsgFlushTimer && typeof bookmarkMsgFlushTimer.unref === "function") {
    bookmarkMsgFlushTimer.unref();
  }
}

function scheduleNextPayoutDrain(delayMs: number): void {
  if (!timersStarted || !isPayoutWorkerFlagEnabled()) return;
  if (payoutDrainTimer) {
    clearTimeout(payoutDrainTimer);
    payoutDrainTimer = null;
  }
  const safeDelay = Math.max(0, Math.floor(delayMs));
  payoutDrainTimer = setTimeout(() => {
    payoutDrainTimer = null;
    if (!timersStarted || !isPayoutWorkerFlagEnabled() || payoutDrainAbortRequested) return;
    if (inFlightPayoutDrainPromise) return;
    const drainPromise = runPayoutAdaptiveDrainCycle()
      .catch((err) => {
        console.warn(
          "⚠️ [Payout Dispatcher] Adaptive drain loop warning:",
          err?.message || err
        );
        return {
          enabled: true,
          status: "error",
          processedCount: 0,
          failedCount: 0,
          autoRestoredCount: 0,
          reconciliationHoldCount: 0,
          outOfOrderAlertCount: 0,
          rateLimited: false,
          hasMore: false,
          nextDelayMs: PAYOUT_DRAIN_ERROR_BACKOFF_STEPS_MS[0],
        };
      })
      .finally(() => {
        if (inFlightPayoutDrainPromise === drainPromise) {
          inFlightPayoutDrainPromise = null;
        }
      });
    inFlightPayoutDrainPromise = drainPromise;
    drainPromise.then((res) => {
      if (timersStarted && !payoutDrainAbortRequested && res.enabled) {
        scheduleNextPayoutDrain(res.nextDelayMs);
      }
    });
  }, safeDelay);
  if (payoutDrainTimer && typeof payoutDrainTimer.unref === "function") {
    payoutDrainTimer.unref();
  }
}

function startCorePeriodicTimers(): void {
  if (timersStarted) return;
  timersStarted = true;
  clickhouseIdleBackoffIndex = 0;
  nextClickHouseFlushAt = 0;
  bookmarkMsgIdleBackoffIndex = 0;
  bookmarkMsgErrorBackoffIndex = 0;
  payoutDrainIdleBackoffIndex = 0;
  payoutDrainErrorBackoffIndex = 0;
  payoutDrainAbortRequested = false;

  if (isClickHouseKeepAliveEnabled()) {
    clickhouseWarmupTimer = setTimeout(() => {
      clickhouseWarmupTimer = null;
      pingClickHouseHeartbeat().catch(() => {});
    }, 10000);

    clickhouseHeartbeatTimer = setInterval(() => {
      pingClickHouseHeartbeat().catch(() => {});
    }, CLICKHOUSE_HEARTBEAT_INTERVAL_MS);
  }

  clickhouseErasureTimer = setInterval(() => {
    const isCircuitOpen =
      Object.prototype.hasOwnProperty.call(clickhouseModule, "isClickHouseCircuitOpen") &&
      typeof clickhouseModule.isClickHouseCircuitOpen === "function"
        ? Boolean(clickhouseModule.isClickHouseCircuitOpen())
        : false;
    if (isCircuitOpen) {
      return;
    }
    const processErasures =
      Object.prototype.hasOwnProperty.call(clickhouseModule, "processPendingClickHouseErasures") &&
      typeof (clickhouseModule as { processPendingClickHouseErasures?: () => Promise<unknown> })
        .processPendingClickHouseErasures === "function"
        ? (clickhouseModule as { processPendingClickHouseErasures: () => Promise<unknown> })
            .processPendingClickHouseErasures
        : null;
    if (!processErasures) return;
    runWithDistributedFlushLock("clickhouse-gdpr-erasure", () => processErasures()).catch((err) => {
      console.warn(
        "⚠️ [GDPR] ClickHouse pending erasure sweep warning:",
        err?.message || err
      );
    });
  }, CLICKHOUSE_ERASURE_SWEEP_INTERVAL_MS);

  clickhouseFlushTimer = setInterval(() => {
    const tickStartedAt = Date.now();
    if (tickStartedAt + CLICKHOUSE_BACKOFF_TICK_TOLERANCE_MS < nextClickHouseFlushAt) {
      return;
    }
    const isCircuitOpen =
      Object.prototype.hasOwnProperty.call(clickhouseModule, "isClickHouseCircuitOpen") &&
      typeof clickhouseModule.isClickHouseCircuitOpen === "function"
        ? Boolean(clickhouseModule.isClickHouseCircuitOpen())
        : false;
    if (isCircuitOpen) {
      return;
    }
    runWithDistributedFlushLock("clickhouse", () => flushAllClickHouseQueues())
      .then((ran) => {
        if (!ran) return;
        const wasActive =
          Object.prototype.hasOwnProperty.call(clickhouseModule, "wasLastClickHouseFlushActive") &&
          typeof clickhouseModule.wasLastClickHouseFlushActive === "function"
            ? Boolean(clickhouseModule.wasLastClickHouseFlushActive())
            : false;
        if (wasActive) {
          clickhouseIdleBackoffIndex = 0;
        } else {
          clickhouseIdleBackoffIndex = Math.min(
            clickhouseIdleBackoffIndex + 1,
            CLICKHOUSE_FLUSH_BACKOFF_STEPS_MS.length - 1
          );
        }
        nextClickHouseFlushAt =
          tickStartedAt + CLICKHOUSE_FLUSH_BACKOFF_STEPS_MS[clickhouseIdleBackoffIndex];
      })
      .catch((err) => {
        console.warn("⚠️ [Write-Behind] ClickHouse queue drain interval warning:", err?.message || err);
        clickhouseIdleBackoffIndex = Math.min(
          clickhouseIdleBackoffIndex + 1,
          CLICKHOUSE_FLUSH_BACKOFF_STEPS_MS.length - 1
        );
        nextClickHouseFlushAt =
          tickStartedAt + CLICKHOUSE_FLUSH_BACKOFF_STEPS_MS[clickhouseIdleBackoffIndex];
      });
  }, CLICKHOUSE_FLUSH_INTERVAL_MS);

  atwFlushTimer = setInterval(() => {
    runWithDistributedFlushLock("atw", (ctx) =>
      flushAtwScoreBufferToDB({ shouldAbort: ctx.isLockLost })
    ).catch((err) => {
      console.warn("⚠️ [Write-Behind] ATW flush interval warning:", err?.message || err);
    });
  }, ATW_FLUSH_INTERVAL_MS);

  impressionFlushTimer = setInterval(() => {
    runWithDistributedFlushLock("impressions", (ctx) =>
      flushImpressionBuffersToDB({ shouldAbort: ctx.isLockLost })
    ).catch((err) => {
      console.warn("⚠️ [Write-Behind] Impression flush interval warning:", err?.message || err);
    });
  }, IMPRESSION_FLUSH_INTERVAL_MS);

  shardFlushTimer = setInterval(() => {
    runWithDistributedFlushLock("shards", () => flushPendingCommissionAndYieldShards()).catch(() => {});
    runWithDistributedFlushLock("pitch_shards", () => flushPendingAdPitchShards()).catch(() => {});
    runWithDistributedFlushLock("saved_audience_shards", () => flushPendingSavedAudienceShards()).catch(() => {});
    if (isRedisAvailableForBookmarkDrain()) {
      runWithDistributedFlushLock("new_signup_supply", (ctx) =>
        refreshPendingNewSignupSupplyCache({ shouldAbort: ctx.isLockLost })
      ).catch(() => {});
    }
  }, SHARD_FLUSH_INTERVAL_MS);

  scheduleNextBookmarkMsgDrain(BOOKMARK_MSG_DRAIN_IDLE_BACKOFF_STEPS_MS[0]);

  if (isPayoutWorkerFlagEnabled()) {
    scheduleNextPayoutDrain(PAYOUT_DRAIN_IDLE_BACKOFF_STEPS_MS[0]);
  }

  bookmarkStateFlushTimer = setInterval(() => {
    runWithDistributedFlushLock("bookmark_state", () => flushBookmarkStateBuffersToDB()).catch((err) => {
      console.warn("⚠️ [Write-Behind] Bookmark state flush interval warning:", err?.message || err);
    });
  }, BOOKMARK_STATE_FLUSH_INTERVAL_MS);

  trafficRollupFlushTimer = setInterval(() => {
    if (!isRedisAvailableForBookmarkDrain()) return;
    runWithDistributedFlushLock("traffic_rollups", async () => {
      const { flushTrafficRollupsToDB } = await import("../analytics/trafficRollupService");
      await flushTrafficRollupsToDB(3);
    }).catch((err) => {
      console.warn("⚠️ [Write-Behind] Traffic rollup flush interval warning:", err?.message || err);
    });
  }, TRAFFIC_ROLLUP_FLUSH_INTERVAL_MS);

  for (const t of [
    clickhouseWarmupTimer,
    clickhouseHeartbeatTimer,
    clickhouseErasureTimer,
    clickhouseFlushTimer,
    atwFlushTimer,
    impressionFlushTimer,
    shardFlushTimer,
    bookmarkStateFlushTimer,
    trafficRollupFlushTimer,
  ]) {
    if (t && typeof t.unref === "function") {
      t.unref();
    }
  }
}

function stopCorePeriodicTimers(): void {
  if (clickhouseWarmupTimer) {
    clearTimeout(clickhouseWarmupTimer);
    clickhouseWarmupTimer = null;
  }
  if (clickhouseHeartbeatTimer) {
    clearInterval(clickhouseHeartbeatTimer);
    clickhouseHeartbeatTimer = null;
  }
  if (clickhouseErasureTimer) {
    clearInterval(clickhouseErasureTimer);
    clickhouseErasureTimer = null;
  }
  if (clickhouseFlushTimer) {
    clearInterval(clickhouseFlushTimer);
    clickhouseFlushTimer = null;
  }
  clickhouseIdleBackoffIndex = 0;
  nextClickHouseFlushAt = 0;
  if (atwFlushTimer) {
    clearInterval(atwFlushTimer);
    atwFlushTimer = null;
  }
  if (impressionFlushTimer) {
    clearInterval(impressionFlushTimer);
    impressionFlushTimer = null;
  }
  if (shardFlushTimer) {
    clearInterval(shardFlushTimer);
    shardFlushTimer = null;
  }
  if (bookmarkMsgFlushTimer) {
    clearTimeout(bookmarkMsgFlushTimer);
    bookmarkMsgFlushTimer = null;
  }
  bookmarkMsgIdleBackoffIndex = 0;
  bookmarkMsgErrorBackoffIndex = 0;
  if (bookmarkStateFlushTimer) {
    clearInterval(bookmarkStateFlushTimer);
    bookmarkStateFlushTimer = null;
  }
  if (trafficRollupFlushTimer) {
    clearInterval(trafficRollupFlushTimer);
    trafficRollupFlushTimer = null;
  }
  payoutDrainAbortRequested = true;
  if (payoutDrainTimer) {
    clearTimeout(payoutDrainTimer);
    payoutDrainTimer = null;
  }
  payoutDrainIdleBackoffIndex = 0;
  payoutDrainErrorBackoffIndex = 0;
  timersStarted = false;
}

async function stopExcludedWorker(name: string, worker: CloseableWorker | null | undefined): Promise<void> {
  if (!worker) return;
  try {
    if (typeof worker.pause === "function") {
      await Promise.resolve(worker.pause(true)).catch(() => {});
    }
    await worker.close();
    console.log(`🔒 [Worker Role Isolation] Disabled excluded "${name}" worker in this process.`);
  } catch (err) {
    console.warn(`⚠️ [Worker Role Isolation] Failed stopping excluded "${name}" worker:`, err);
  }
}

/**
 * Starts only the BullMQ workers and write-behind timers permitted by WORKER_ROLE:
 * - "all" (default): Core workers (feed, payment, adRating, campaigns) + HLS FFmpeg worker + core flush timers
 * - "core": Latency-sensitive workers (feed, payment, adRating, campaigns) + core flush timers; HLS worker closed
 * - "hls": Dedicated CPU-heavy HLS FFmpeg worker only; core workers and flush timers are not started
 */
export async function startWorkers(roleOverride?: string | null): Promise<StartWorkersResult> {
  const role = resolveWorkerRole(roleOverride);
  activeRole = role;

  if (String(process.env.ENABLE_BULLMQ_WORKERS || "").trim().toLowerCase() === "false") {
    stopCorePeriodicTimers();
    console.log("⏸️ BullMQ workers disabled via ENABLE_BULLMQ_WORKERS=false.");
    return { role, enabledWorkers: [], timersActive: false };
  }

  hasStartedWorkers = true;
  loadedWorkers.clear();
  loadedFlushBatch = null;

  const enableCore = role === "all" || role === "core";
  const enableHls = role === "all" || role === "hls";

  if (enableCore) {
    const [feedMod, paymentRatingMod, campaignHlsMod] = await Promise.all([
      import("./feedWorker"),
      import("./paymentRatingWorkers"),
      import("./campaignHlsWorkers"),
    ]);

    loadedWorkers.set("feed", feedMod.feedWorker);
    loadedWorkers.set("payment", paymentRatingMod.paymentWorker);
    loadedWorkers.set("adRating", paymentRatingMod.adRatingWorker);
    loadedWorkers.set("campaigns", campaignHlsMod.campaignsWorker);
    loadedFlushBatch = feedMod.flushBatch;

    if (enableHls) {
      loadedWorkers.set("hls", campaignHlsMod.hlsWorker);
    } else {
      await stopExcludedWorker("hls", campaignHlsMod.hlsWorker);
    }

    if (process.env.NODE_ENV !== "test") {
      startCorePeriodicTimers();
    }
  } else if (enableHls) {
    stopCorePeriodicTimers();
    const campaignHlsMod = await import("./campaignHlsWorkers");
    loadedWorkers.set("hls", campaignHlsMod.hlsWorker);
    await stopExcludedWorker("campaigns", campaignHlsMod.campaignsWorker);
  }

  return {
    role,
    enabledWorkers: Array.from(loadedWorkers.keys()),
    timersActive: enableCore && process.env.NODE_ENV !== "test",
  };
}

if (
  process.env.NODE_ENV !== "test" &&
  String(process.env.ENABLE_BULLMQ_WORKERS || "").trim().toLowerCase() !== "false" &&
  resolveWorkerRole() !== "hls"
) {
  startCorePeriodicTimers();
}

export async function shutdownWorkers(): Promise<void> {
  const role = hasStartedWorkers ? activeRole : resolveWorkerRole();
  console.log(`🛑 Gracefully shutting down BullMQ workers (role=${role})...`);
  stopCorePeriodicTimers();

  if (role !== "hls") {
    const inFlightDrains: Promise<unknown>[] = [];
    if (inFlightPayoutDrainPromise) {
      inFlightDrains.push(inFlightPayoutDrainPromise);
    }
    if (inFlightBookmarkMsgDrainPromise) {
      inFlightDrains.push(inFlightBookmarkMsgDrainPromise);
    }
    if (inFlightDrains.length > 0) {
      await Promise.allSettled(inFlightDrains);
    }
    await Promise.all([
      flushAtwScoreBufferToDB().catch(() => {}),
      flushImpressionBuffersToDB().catch(() => {}),
      flushPendingCommissionAndYieldShards().catch(() => {}),
      flushPendingAdPitchShards().catch(() => {}),
      flushBookmarkMessageQueueToDB().catch(() => {}),
      flushBookmarkStateBuffersToDB().catch(() => {}),
      import("../analytics/trafficRollupService")
        .then((m) => m.flushTrafficRollupsToDB(3))
        .catch(() => {}),
    ]);
  }

  try {
    if (hasStartedWorkers) {
      if (role !== "hls" && loadedFlushBatch) {
        await loadedFlushBatch();
      }
      await Promise.all(Array.from(loadedWorkers.values()).map((worker) => worker.close()));
      loadedWorkers.clear();
      loadedFlushBatch = null;
      hasStartedWorkers = false;
    } else {
      const workersToClose: CloseableWorker[] = [];
      if (role !== "hls") {
        const [feedMod, paymentRatingMod, campaignHlsMod] = await Promise.all([
          import("./feedWorker"),
          import("./paymentRatingWorkers"),
          import("./campaignHlsWorkers"),
        ]);
        await feedMod.flushBatch();
        workersToClose.push(
          feedMod.feedWorker,
          paymentRatingMod.paymentWorker,
          paymentRatingMod.adRatingWorker,
          campaignHlsMod.campaignsWorker
        );
        if (role === "all") {
          workersToClose.push(campaignHlsMod.hlsWorker);
        }
      } else {
        const campaignHlsMod = await import("./campaignHlsWorkers");
        workersToClose.push(campaignHlsMod.hlsWorker);
      }
      await Promise.all(workersToClose.map((worker) => worker.close()));
    }

    if (role !== "hls") {
      await flushAllClickHouseQueues().catch(() => {});
      if (
        Object.prototype.hasOwnProperty.call(clickhouseModule, "closeClickHouseClient") &&
        typeof (clickhouseModule as { closeClickHouseClient?: () => Promise<void> }).closeClickHouseClient === "function"
      ) {
        await (clickhouseModule as { closeClickHouseClient: () => Promise<void> })
          .closeClickHouseClient()
          .catch(() => {});
      }
    }

    await closeAllQueues().catch(() => {});
    console.log(`✅ All BullMQ workers closed gracefully (role=${role}).`);
  } catch (err) {
    console.error("❌ Error during worker shutdown:", err);
  }
}
