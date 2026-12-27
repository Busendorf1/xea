import crypto from "crypto";
import * as clickhouseModule from "../clickhouse";
const { flushAllClickHouseQueues, getClickHouseClient } = clickhouseModule;
import { closeAllQueues } from "../queue";
import { flushAtwScoreBufferToDB } from "../atwBuffer";
import { flushImpressionBuffersToDB } from "../impressionBuffer";
import {
  BOOKMARK_MSG_SHARD_COUNT,
  flushBookmarkMessageQueueToDB,
  flushBookmarkMessageShardToDB,
  flushBookmarkStateBuffersToDB,
} from "../bookmarks/bookmarkBuffers";
import redisConnection, { isRedisReady } from "../redis";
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
const BOOKMARK_MSG_FLUSH_INTERVAL_MS = 2 * 1000;
const BOOKMARK_STATE_FLUSH_INTERVAL_MS = 15 * 1000;
const BOOKMARK_MSG_SHARDS: Array<number | "legacy"> = [
  ...Array.from({ length: BOOKMARK_MSG_SHARD_COUNT }, (_, i) => i),
  "legacy",
];
const BOOKMARK_MSG_WORKER_CONCURRENCY = 4;

async function flushBookmarkMessageShardsParallel(): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(BOOKMARK_MSG_WORKER_CONCURRENCY, BOOKMARK_MSG_SHARDS.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < BOOKMARK_MSG_SHARDS.length) {
        const shard = BOOKMARK_MSG_SHARDS[cursor++];
        await runWithDistributedFlushLock(`bookmark-messages:${shard}`, () =>
          flushBookmarkMessageShardToDB(shard)
        ).catch((err) => {
          console.warn(
            `⚠️ [Write-Behind] Bookmark message shard ${shard} flush warning:`,
            err?.message || err
          );
        });
      }
    })
  );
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

async function runWithDistributedFlushLock(
  jobName: string,
  fn: () => Promise<unknown>
): Promise<boolean> {
  if (inFlightFlushJobs.has(jobName)) return false;
  const lockKey = `lock:flush:${jobName}`;
  const lockOwner = crypto.randomUUID();
  const isProdRuntime = process.env.NODE_ENV === "production" && !process.env.VITEST;
  // Allow draining local L1 ClickHouse queues when Redis is unavailable, while keeping
  // cross-node DB/Redis buffer flushes fail-closed in production.
  const allowLocalFallback = jobName === "clickhouse" && !isRedisReady();
  let acquired = !isProdRuntime || allowLocalFallback;

  if (isRedisReady()) {
    try {
      const res = await redisConnection.set(lockKey, lockOwner, "PX", FLUSH_LOCK_TTL_MS, "NX");
      acquired = Boolean(res);
    } catch {
      // Fail closed in production so concurrent replicas do not double-flush when Redis drops
      acquired = !isProdRuntime || (jobName === "clickhouse" && !isRedisReady());
    }
  }

  if (!acquired) return false;
  inFlightFlushJobs.add(jobName);

  const renewTimer =
    isRedisReady() && typeof (redisConnection as any).eval === "function"
      ? setInterval(() => {
          if (isRedisReady()) {
            (redisConnection as any)
              .eval(RENEW_LOCK_LUA, 1, lockKey, lockOwner, FLUSH_LOCK_TTL_MS)
              .catch(() => {});
          }
        }, FLUSH_LOCK_RENEW_MS)
      : null;
  if (renewTimer && typeof renewTimer.unref === "function") {
    renewTimer.unref();
  }

  try {
    await fn();
    return true;
  } finally {
    if (renewTimer) clearInterval(renewTimer);
    inFlightFlushJobs.delete(jobName);
    if (isRedisReady()) {
      await redisConnection.eval(RELEASE_LOCK_LUA, 1, lockKey, lockOwner).catch(() => {});
    }
  }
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
let timersStarted = false;

let activeRole: WorkerRole = resolveWorkerRole();
let hasStartedWorkers = false;
const loadedWorkers = new Map<string, CloseableWorker>();
let loadedFlushBatch: (() => Promise<void>) | null = null;

export function getActiveWorkerRole(): WorkerRole {
  return activeRole;
}

function startCorePeriodicTimers(): void {
  if (timersStarted) return;
  timersStarted = true;
  clickhouseIdleBackoffIndex = 0;
  nextClickHouseFlushAt = 0;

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
    runWithDistributedFlushLock("atw", () => flushAtwScoreBufferToDB()).catch((err) => {
      console.warn("⚠️ [Write-Behind] ATW flush interval warning:", err?.message || err);
    });
  }, ATW_FLUSH_INTERVAL_MS);

  impressionFlushTimer = setInterval(() => {
    runWithDistributedFlushLock("impressions", () => flushImpressionBuffersToDB()).catch((err) => {
      console.warn("⚠️ [Write-Behind] Impression flush interval warning:", err?.message || err);
    });
  }, IMPRESSION_FLUSH_INTERVAL_MS);

  shardFlushTimer = setInterval(() => {
    runWithDistributedFlushLock("shards", () => flushPendingCommissionAndYieldShards()).catch(() => {});
  }, SHARD_FLUSH_INTERVAL_MS);

  bookmarkMsgFlushTimer = setInterval(() => {
    flushBookmarkMessageShardsParallel().catch((err) => {
      console.warn("⚠️ [Write-Behind] Bookmark message queue flush interval warning:", err?.message || err);
    });
  }, BOOKMARK_MSG_FLUSH_INTERVAL_MS);

  bookmarkStateFlushTimer = setInterval(() => {
    runWithDistributedFlushLock("bookmark_state", () => flushBookmarkStateBuffersToDB()).catch((err) => {
      console.warn("⚠️ [Write-Behind] Bookmark state flush interval warning:", err?.message || err);
    });
  }, BOOKMARK_STATE_FLUSH_INTERVAL_MS);

  for (const t of [
    clickhouseWarmupTimer,
    clickhouseHeartbeatTimer,
    clickhouseErasureTimer,
    clickhouseFlushTimer,
    atwFlushTimer,
    impressionFlushTimer,
    shardFlushTimer,
    bookmarkMsgFlushTimer,
    bookmarkStateFlushTimer,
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
    clearInterval(bookmarkMsgFlushTimer);
    bookmarkMsgFlushTimer = null;
  }
  if (bookmarkStateFlushTimer) {
    clearInterval(bookmarkStateFlushTimer);
    bookmarkStateFlushTimer = null;
  }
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
    await Promise.all([
      flushAtwScoreBufferToDB().catch(() => {}),
      flushImpressionBuffersToDB().catch(() => {}),
      flushPendingCommissionAndYieldShards().catch(() => {}),
      flushBookmarkMessageQueueToDB().catch(() => {}),
      flushBookmarkStateBuffersToDB().catch(() => {}),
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
