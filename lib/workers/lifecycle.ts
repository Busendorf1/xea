import crypto from "crypto";
import { getClickHouseClient } from "../clickhouse";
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
import { feedWorker, flushBatch } from "./feedWorker";
import { campaignsWorker, hlsWorker } from "./campaignHlsWorkers";
import { adRatingWorker, paymentWorker } from "./paymentRatingWorkers";

const CLICKHOUSE_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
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

async function runWithDistributedFlushLock(
  jobName: string,
  fn: () => Promise<unknown>
): Promise<void> {
  const lockKey = `lock:flush:${jobName}`;
  const lockOwner = crypto.randomUUID();
  let acquired = true;

  if (isRedisReady()) {
    try {
      const res = await redisConnection.set(lockKey, lockOwner, "PX", 8000, "NX");
      acquired = Boolean(res);
    } catch {
      acquired = true;
    }
  }

  if (!acquired) return;

  try {
    await fn();
  } finally {
    if (isRedisReady()) {
      await redisConnection.del(lockKey).catch(() => {});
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

let clickhouseHeartbeatTimer: NodeJS.Timeout | null = null;
let atwFlushTimer: NodeJS.Timeout | null = null;
let impressionFlushTimer: NodeJS.Timeout | null = null;
let shardFlushTimer: NodeJS.Timeout | null = null;
let bookmarkMsgFlushTimer: NodeJS.Timeout | null = null;
let bookmarkStateFlushTimer: NodeJS.Timeout | null = null;

if (process.env.NODE_ENV !== "test") {
  setTimeout(() => {
    pingClickHouseHeartbeat().catch(() => {});
  }, 10000);

  clickhouseHeartbeatTimer = setInterval(() => {
    pingClickHouseHeartbeat().catch(() => {});
  }, CLICKHOUSE_HEARTBEAT_INTERVAL_MS);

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
}

export async function shutdownWorkers(): Promise<void> {
  console.log("🛑 Gracefully shutting down BullMQ workers...");
  if (clickhouseHeartbeatTimer) {
    clearInterval(clickhouseHeartbeatTimer);
    clickhouseHeartbeatTimer = null;
  }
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
  await Promise.all([
    flushAtwScoreBufferToDB().catch(() => {}),
    flushImpressionBuffersToDB().catch(() => {}),
    flushPendingCommissionAndYieldShards().catch(() => {}),
    flushBookmarkMessageQueueToDB().catch(() => {}),
    flushBookmarkStateBuffersToDB().catch(() => {}),
  ]);

  try {
    await flushBatch();
    await Promise.all([
      feedWorker.close(),
      campaignsWorker.close(),
      hlsWorker.close(),
      paymentWorker.close(),
      adRatingWorker.close(),
    ]);
    console.log("✅ All BullMQ workers closed gracefully.");
  } catch (err) {
    console.error("❌ Error during worker shutdown:", err);
  }
}
