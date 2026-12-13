import crypto from "crypto";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { flushImpressionBuffersToDB } from "@/lib/impressionBuffer";

let workerInterval: NodeJS.Timeout | null = null;
let isFlushing = false;

const FLUSH_INTERVAL_MS = 5000; // 5 seconds interval
const DISTRIBUTED_LOCK_KEY = "lock:flush:impressions";
const DISTRIBUTED_LOCK_TTL_MS = 15000;
const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
end
return 0
`;

/**
 * High-Throughput Background Impression Flush Worker (500M+ Scale Protection).
 * Periodically drains Redis and L1 impression & click buffers and flushes them to PostgreSQL.
 * Shares `lock:flush:impressions` with `/api/cron/flush-impressions` using owner-token Lua release.
 */
export async function runImpressionFlushTick(): Promise<{ flushedImpressions: number; flushedClicks: number } | null> {
  if (isFlushing) return null;
  if (!isRedisReady() || !redisConnection) return null;

  const lockOwner = crypto.randomUUID();
  let lockAcquired = false;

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

    const result = await flushImpressionBuffersToDB();
    if (result.flushedImpressions > 0 || result.flushedClicks > 0) {
      if (process.env.NODE_ENV !== "production") {
        console.info(`⚡ [Batch Flush] Flushed ${result.flushedImpressions} impressions, ${result.flushedClicks} clicks to DB.`);
      }
    }
    return result;
  } catch (err) {
    console.error("❌ Error in impression flush worker tick:", err);
    return null;
  } finally {
    if (lockAcquired && isRedisReady() && redisConnection) {
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any).eval(RELEASE_LOCK_LUA, 1, DISTRIBUTED_LOCK_KEY, lockOwner).catch(() => {});
      } else if (typeof (redisConnection as any).del === "function") {
        await redisConnection.del(DISTRIBUTED_LOCK_KEY).catch(() => {});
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
