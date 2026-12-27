import crypto from "crypto";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { flushImpressionBuffersToDB } from "@/lib/impressionBuffer";

let workerInterval: NodeJS.Timeout | null = null;
let isFlushing = false;

const FLUSH_INTERVAL_MS = 5000; // 5 seconds interval
const DISTRIBUTED_LOCK_KEY = "lock:flush:impressions";
const DISTRIBUTED_LOCK_TTL_MS = 30_000;
const LOCK_RENEW_INTERVAL_MS = 10_000;
const RENEW_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], tonumber(ARGV[2]))
end
return 0
`;
const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

/**
 * High-Throughput Background Impression Flush Worker (500M+ Scale Protection).
 * Periodically drains Redis and L1 impression & click buffers and flushes them to PostgreSQL.
 * Shares `lock:flush:impressions` with `/api/cron/flush-impressions` using owner-token Lua
 * compare-and-expire renewal heartbeat and owner-token Lua compare-and-delete release.
 */
export async function runImpressionFlushTick(): Promise<{
  flushedImpressions: number;
  flushedClicks: number;
  flushedUserAdImpressions?: number;
  flushedUserClickProgress?: number;
  aborted?: boolean;
} | null> {
  if (isFlushing) return null;
  if (!isRedisReady() || !redisConnection) return null;

  const lockOwner = crypto.randomUUID();
  let lockAcquired = false;
  let lockLost = false;
  let tickFinished = false;
  let renewInFlight = false;
  let renewTimer: NodeJS.Timeout | null = null;
  let lastRenewedOkAt = 0;

  try {
    isFlushing = true;
    // Acquire unified distributed lock so worker and cron never overlap
    const locked = await redisConnection
      .set(DISTRIBUTED_LOCK_KEY, lockOwner, "PX", DISTRIBUTED_LOCK_TTL_MS, "NX")
      .catch(() => null);
    if (!locked) {
      return null;
    }
    lockAcquired = true;
    lastRenewedOkAt = Date.now();

    if (typeof (redisConnection as any).eval === "function") {
      renewTimer = setInterval(() => {
        if (lockLost) return;
        const elapsedSinceRenewMs = Date.now() - lastRenewedOkAt;
        if (
          (renewInFlight && elapsedSinceRenewMs >= DISTRIBUTED_LOCK_TTL_MS - LOCK_RENEW_INTERVAL_MS) ||
          elapsedSinceRenewMs >= DISTRIBUTED_LOCK_TTL_MS - LOCK_RENEW_INTERVAL_MS / 2
        ) {
          lockLost = true;
          if (renewTimer) {
            clearInterval(renewTimer);
            renewTimer = null;
          }
          console.error(
            JSON.stringify({
              level: "error",
              event: "impression_flush_lock_lost",
              reason: renewInFlight ? "renewal_hung_past_ttl_margin" : "renewal_overdue_past_ttl_margin",
              lockKey: DISTRIBUTED_LOCK_KEY,
              timestamp: new Date().toISOString(),
            })
          );
          return;
        }
        if (renewInFlight) return;
        if (!isRedisReady() || !redisConnection) {
          lockLost = true;
          if (renewTimer) {
            clearInterval(renewTimer);
            renewTimer = null;
          }
          console.error(
            JSON.stringify({
              level: "error",
              event: "impression_flush_lock_lost",
              reason: "redis_unavailable_during_renewal",
              lockKey: DISTRIBUTED_LOCK_KEY,
              timestamp: new Date().toISOString(),
            })
          );
          return;
        }
        renewInFlight = true;
        Promise.resolve(
          (redisConnection as any).eval(
            RENEW_LOCK_LUA,
            1,
            DISTRIBUTED_LOCK_KEY,
            lockOwner,
            String(DISTRIBUTED_LOCK_TTL_MS)
          )
        )
          .then((res) => {
            if (tickFinished) return;
            if (Number(res) === 1) {
              lastRenewedOkAt = Date.now();
              return;
            }
            lockLost = true;
            if (renewTimer) {
              clearInterval(renewTimer);
              renewTimer = null;
            }
            console.error(
              JSON.stringify({
                level: "error",
                event: "impression_flush_lock_lost",
                reason: "owner_token_mismatch_or_expired",
                lockKey: DISTRIBUTED_LOCK_KEY,
                timestamp: new Date().toISOString(),
              })
            );
          })
          .catch((renewErr) => {
            if (tickFinished) return;
            console.warn(
              JSON.stringify({
                level: "warn",
                event: "impression_flush_lock_renew_error",
                lockKey: DISTRIBUTED_LOCK_KEY,
                error: renewErr instanceof Error ? renewErr.message : String(renewErr),
                timestamp: new Date().toISOString(),
              })
            );
            // Fail safe if lock could expire before next successful renewal
            if (Date.now() - lastRenewedOkAt >= DISTRIBUTED_LOCK_TTL_MS - LOCK_RENEW_INTERVAL_MS) {
              lockLost = true;
              if (renewTimer) {
                clearInterval(renewTimer);
                renewTimer = null;
              }
              console.error(
                JSON.stringify({
                  level: "error",
                  event: "impression_flush_lock_lost",
                  reason: "renewal_failures_exceeded_ttl_margin",
                  lockKey: DISTRIBUTED_LOCK_KEY,
                  timestamp: new Date().toISOString(),
                })
              );
            }
          })
          .finally(() => {
            renewInFlight = false;
          });
      }, LOCK_RENEW_INTERVAL_MS);

      if (typeof renewTimer.unref === "function") {
        renewTimer.unref();
      }
    }

    const result = await flushImpressionBuffersToDB({ shouldAbort: () => lockLost });
    if (lockLost || result.aborted) {
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "impression_flush_aborted_lock_lost",
          lockKey: DISTRIBUTED_LOCK_KEY,
          flushedImpressions: result.flushedImpressions,
          flushedClicks: result.flushedClicks,
          timestamp: new Date().toISOString(),
        })
      );
    } else if (
      result.flushedImpressions > 0 ||
      result.flushedClicks > 0 ||
      (result.flushedUserAdImpressions ?? 0) > 0 ||
      (result.flushedUserClickProgress ?? 0) > 0
    ) {
      if (process.env.NODE_ENV !== "production") {
        console.info(
          `⚡ [Batch Flush] Flushed ${result.flushedImpressions} impressions, ${result.flushedClicks} clicks, ${result.flushedUserAdImpressions ?? 0} user_ad_impressions, ${result.flushedUserClickProgress ?? 0} user_click_progress to DB.`
        );
      }
    }
    return result;
  } catch (err) {
    console.error("❌ Error in impression flush worker tick:", err);
    return null;
  } finally {
    tickFinished = true;
    if (renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
    if (lockAcquired && !lockLost && isRedisReady() && redisConnection) {
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any)
          .eval(RELEASE_LOCK_LUA, 1, DISTRIBUTED_LOCK_KEY, lockOwner)
          .catch((relErr: unknown) => {
            console.warn(
              JSON.stringify({
                level: "warn",
                event: "impression_flush_lock_release_error",
                lockKey: DISTRIBUTED_LOCK_KEY,
                error: relErr instanceof Error ? relErr.message : String(relErr),
                timestamp: new Date().toISOString(),
              })
            );
          });
      } else if (
        typeof (redisConnection as any).get === "function" &&
        typeof (redisConnection as any).del === "function"
      ) {
        const cur = await redisConnection.get(DISTRIBUTED_LOCK_KEY).catch(() => null);
        if (cur === lockOwner) {
          await redisConnection.del(DISTRIBUTED_LOCK_KEY).catch(() => {});
        }
      }
    }
    isFlushing = false;
  }
}

/**
 * Starts the continuous 5-second background flush worker on the server runtime.
 */
export function startImpressionFlushWorker(): void {
  if (typeof window !== "undefined") return; // Server only
  if (workerInterval) return; // Already running in this process

  workerInterval = setInterval(() => {
    runImpressionFlushTick().catch(() => {});
  }, FLUSH_INTERVAL_MS);

  // Unref so worker doesn't prevent graceful Node.js shutdown
  if (typeof workerInterval.unref === "function") {
    workerInterval.unref();
  }

  console.info("🚀 High-Throughput Impression Batch Flush Worker started (5s interval).");
}

/**
 * Stops the continuous flush worker.
 */
export function stopImpressionFlushWorker(): void {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
  }
}
