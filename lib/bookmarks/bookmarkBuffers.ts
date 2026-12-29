import redisConnection, * as redisModule from "@/lib/redis";
import {
  getBufferReadKeys,
  getBufferRoutedAndLegacyKeys,
  getProcessingBatchKey,
  getProcessingIndexKey,
  resolveBufferShardKey,
} from "@/lib/redis/clusterKeys";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { recoverOrphanedProcessingKeys } from "@/lib/ads/impressionFlushWorker";
import {
  isBookmarkDbCircuitOpen,
  recordBookmarkDbFailure,
  recordBookmarkDbSuccess,
  tryBeginBookmarkDbHalfOpenProbe,
} from "./bookmarkCostGuard";

import {
  ALL_BOOKMARK_MSG_SHARDS,
  BACKPRESSURE_LOG_THROTTLE_MS,
  BOOKMARK_LAST_VIEWED_CACHE_PREFIX,
  BOOKMARK_LAST_VIEWED_CACHE_TTL_SEC,
  BOOKMARK_MSG_BACKPRESSURE_CRITICAL_RATIO,
  BOOKMARK_MSG_BACKPRESSURE_WARN_RATIO,
  BOOKMARK_MSG_BUCKET_MS,
  BOOKMARK_MSG_DELETE_PIPELINE_CHUNK,
  BOOKMARK_MSG_FLUSH_BATCH_SIZE,
  BOOKMARK_MSG_FLUSH_CONCURRENCY_DEFAULT,
  BOOKMARK_MSG_FLUSH_LOCK_RENEW_MS,
  BOOKMARK_MSG_FLUSH_LOCK_TTL_MS,
  BOOKMARK_MSG_FLUSH_TIME_BUDGET_MS_DEFAULT,
  BOOKMARK_MSG_MAX_BATCHES_PER_TICK,
  BOOKMARK_MSG_PENDING_BUCKET_COUNT,
  BOOKMARK_MSG_PENDING_PREFIX,
  BOOKMARK_MSG_PENDING_TTL_SEC,
  BOOKMARK_MSG_SHARD_CAP,
  BOOKMARK_MSG_SHARD_COUNT,
  BOOKMARK_MSG_FULL_SWEEP_INTERVAL_MS,
  BOOKMARK_STATE_ORPHAN_SWEEP_INTERVAL_MS,
  DELETED_AD_CLEANUP_BATCH_LIMIT,
  DELETED_AD_CLEANUP_MAX_CHUNKS_PER_RUN,
  LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG,
  LUA_CLEAR_BM_ACTIVE_SHARD_IF_GEN,
  LUA_POP_MSG_BATCH_TO_PROCESSING,
  LUA_RENAME_HASH_TO_PROCESSING,
  LUA_RESTORE_DELTAS_HASH,
  LUA_RESTORE_LAST_VIEWED_HASH,
  LUA_RESTORE_MSG_PROCESSING_LIST,
  MAX_BOOKMARK_MSG_QUEUE_DEPTH,
  REDIS_KEY_BOOKMARK_DELTAS,
  REDIS_KEY_BOOKMARK_LAST_VIEWED,
  REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS,
  REDIS_KEY_BOOKMARK_MSG_QUEUE,
  REDIS_KEY_DELETED_BOOKMARK_ADS,
  RELEASE_SHARD_LOCK_LUA,
  RENEW_SHARD_LOCK_LUA,
  type BookmarkMsgQueueMetrics,
  type BookmarkMsgShardFlushResult,
  type BookmarkMsgShardMetrics,
  type BookmarkMsgShardTarget,
  type QueuedBookmarkMessage,
  generateLockOwnerToken,
  getBookmarkMsgCooldownKey,
  getBookmarkMsgFlushConcurrency,
  getBookmarkMsgFlushLockKey,
  getBookmarkMsgFlushLockTTLMs,
  getBookmarkMsgFlushTimeBudgetMs,
  getBookmarkMsgMaxBatchesPerTick,
  getBookmarkMsgShard,
  getBookmarkMsgShardKey,
  getBookmarkMsgTargetListKey,
  getPendingBookmarkMsgBucketKey,
  packBookmarkQueueEntry,
  parseEpochOrNowMs,
  sanitizeMessageField,
  unpackBookmarkQueueEntry,
} from "./bookmarkBufferConfigAndCodec";

export {
  ALL_BOOKMARK_MSG_SHARDS,
  BOOKMARK_MSG_BACKPRESSURE_CRITICAL_RATIO,
  BOOKMARK_MSG_BACKPRESSURE_WARN_RATIO,
  BOOKMARK_MSG_BUCKET_MS,
  BOOKMARK_MSG_FLUSH_BATCH_SIZE,
  BOOKMARK_MSG_FLUSH_CONCURRENCY_DEFAULT,
  BOOKMARK_MSG_FLUSH_LOCK_RENEW_MS,
  BOOKMARK_MSG_FLUSH_LOCK_TTL_MS,
  BOOKMARK_MSG_FLUSH_TIME_BUDGET_MS_DEFAULT,
  BOOKMARK_MSG_MAX_BATCHES_PER_TICK,
  BOOKMARK_MSG_PENDING_BUCKET_COUNT,
  BOOKMARK_MSG_SHARD_CAP,
  BOOKMARK_MSG_SHARD_COUNT,
  LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG,
  MAX_BOOKMARK_MSG_QUEUE_DEPTH,
  REDIS_KEY_BOOKMARK_DELTAS,
  REDIS_KEY_BOOKMARK_LAST_VIEWED,
  REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS,
  REDIS_KEY_BOOKMARK_MSG_QUEUE,
  REDIS_KEY_DELETED_BOOKMARK_ADS,
  type BookmarkMsgQueueMetrics,
  type BookmarkMsgShardFlushResult,
  type BookmarkMsgShardMetrics,
  type BookmarkMsgShardTarget,
  type QueuedBookmarkMessage,
  getBookmarkMsgCooldownKey,
  getBookmarkMsgFlushConcurrency,
  getBookmarkMsgFlushLockKey,
  getBookmarkMsgFlushLockTTLMs,
  getBookmarkMsgFlushTimeBudgetMs,
  getBookmarkMsgMaxBatchesPerTick,
  getBookmarkMsgShard,
  getBookmarkMsgShardKey,
  getBookmarkMsgTargetListKey,
  getPendingBookmarkMsgBucketKey,
  packBookmarkQueueEntry,
  unpackBookmarkQueueEntry,
};

let lastBookmarkMsgFullSweepAt = 0;
const lastBookmarkStateOrphanSweepByKey = new Map<string, number>();

export function resetBookmarkMsgActiveShardSweepForTest(): void {
  lastBookmarkMsgFullSweepAt = 0;
}

export function resetBookmarkStateOrphanSweepStateForTest(): void {
  lastBookmarkStateOrphanSweepByKey.clear();
}

async function maybeRecoverBookmarkStateOrphans(
  baseKey: string,
  restoreScript: string
): Promise<number> {
  const now = Date.now();
  const lastAt = lastBookmarkStateOrphanSweepByKey.get(baseKey);
  if (
    lastAt !== undefined &&
    now >= lastAt &&
    now - lastAt < BOOKMARK_STATE_ORPHAN_SWEEP_INTERVAL_MS
  ) {
    return 0;
  }
  lastBookmarkStateOrphanSweepByKey.set(baseKey, now);
  return recoverOrphanedProcessingKeys(baseKey, restoreScript).catch(() => 0);
}

async function probeExistingBookmarkStateKeys(keys: string[]): Promise<Set<string> | null> {
  if (keys.length === 0) return new Set();
  const client = redisConnection as any;
  if (!client || typeof client.pipeline !== "function" || typeof client.exists !== "function") {
    return null;
  }
  try {
    const pipe = client.pipeline();
    if (!pipe || typeof pipe.exists !== "function" || typeof pipe.exec !== "function") {
      return null;
    }
    for (const k of keys) pipe.exists(k);
    const res = await pipe.exec();
    if (!Array.isArray(res) || res.length !== keys.length) return null;
    const existing = new Set<string>();
    for (let i = 0; i < keys.length; i++) {
      const entry = res[i];
      if (!Array.isArray(entry) || entry[0]) {
        existing.add(keys[i]);
      } else if (Number(entry[1]) > 0) {
        existing.add(keys[i]);
      }
    }
    return existing;
  } catch {
    return null;
  }
}

function supportsBookmarkActiveShardTracking(): boolean {
  const client = redisConnection as any;
  return Boolean(
    client &&
      typeof client.hgetall === "function" &&
      typeof client.hincrby === "function" &&
      typeof client.eval === "function"
  );
}

const lastBackpressureLogAt = new Map<string, number>();
const inFlightBookmarkShardLocks = new Set<string>();

/**
 * Emits rate-limited structured backpressure / overflow logs when a shard approaches or hits
 * `BOOKMARK_MSG_SHARD_CAP` so saturation is never silent.
 */
export function reportBookmarkMsgShardBackpressure(
  shard: BookmarkMsgShardTarget,
  depth: number,
  source: "enqueue" | "flush" | "metrics",
  cap = BOOKMARK_MSG_SHARD_CAP
): boolean {
  const safeDepth = Math.max(0, Number(depth || 0));
  const safeCap = Math.max(1, Number(cap || BOOKMARK_MSG_SHARD_CAP));
  const ratio = safeDepth / safeCap;
  if (ratio < BOOKMARK_MSG_BACKPRESSURE_WARN_RATIO) {
    return false;
  }

  const shardKey = getBookmarkMsgTargetListKey(shard);
  const now = Date.now();
  const lastAt = lastBackpressureLogAt.get(shardKey) || 0;
  // Always log hard overflow immediately when not recently logged; throttle warnings per shard.
  const throttleMs = ratio >= 1 ? 5_000 : BACKPRESSURE_LOG_THROTTLE_MS;
  if (now - lastAt < throttleMs) {
    return true;
  }
  lastBackpressureLogAt.set(shardKey, now);

  const payload = {
    level: ratio >= BOOKMARK_MSG_BACKPRESSURE_CRITICAL_RATIO ? "error" : "warn",
    event: ratio >= 1 ? "bookmark_msg_shard_overflow" : "bookmark_msg_shard_backpressure",
    shard,
    shardKey,
    depth: safeDepth,
    cap: safeCap,
    utilizationPct: Math.round(ratio * 1000) / 10,
    source,
    timestamp: new Date(now).toISOString(),
  };

  if (payload.level === "error") {
    console.error(JSON.stringify(payload));
  } else {
    console.warn(JSON.stringify(payload));
  }
  return true;
}

export function resetBookmarkBackpressureLogStateForTest(): void {
  lastBackpressureLogAt.clear();
  inFlightBookmarkShardLocks.clear();
}

const l1InFlightDeltas = new Map<string, number>();
const l1InFlightLastViewed = new Map<string, string>();
const l1InFlightMessages = new Map<string, { message: string; sentAt: string }>();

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

async function hdelCommittedFields(processingKey: string, fields: string[]): Promise<void> {
  if (
    fields.length > 0 &&
    redisConnection &&
    typeof (redisConnection as any).hdel === "function"
  ) {
    await (redisConnection as any).hdel(processingKey, ...fields).catch(() => {});
  }
}

function pickNewerIso(a: string | null | undefined, b: string | null | undefined): string | null {
  const aMs = a ? Date.parse(a) : NaN;
  const bMs = b ? Date.parse(b) : NaN;
  const aValid = Number.isFinite(aMs);
  const bValid = Number.isFinite(bMs);
  if (aValid && bValid) return aMs >= bMs ? a! : b!;
  if (aValid) return a!;
  if (bValid) return b!;
  return null;
}

function parsePendingMessageValue(raw: unknown): { message: string; sentAt: string } | null {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;

  if (str.startsWith("{")) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed.message === "string" && typeof parsed.sentAt === "string") {
        const msg = parsed.message.trim();
        const ms = Date.parse(parsed.sentAt);
        if (msg && Number.isFinite(ms)) {
          return { message: msg, sentAt: new Date(ms).toISOString() };
        }
      }
    } catch {}
    return null;
  }

  const sepIdx = str.indexOf("|");
  if (sepIdx <= 0) return null;
  const epochSec = Number(str.slice(0, sepIdx));
  const message = str.slice(sepIdx + 1).trim();
  if (!Number.isFinite(epochSec) || epochSec <= 0 || !message) {
    return null;
  }
  return {
    message,
    sentAt: new Date(epochSec * 1000).toISOString(),
  };
}

function mergePendingMessage(
  map: Map<string, { message: string; sentAt: string }>,
  adId: string,
  candidate: { message: string; sentAt: string } | null
): void {
  if (!candidate) return;
  const existing = map.get(adId);
  if (!existing) {
    map.set(adId, candidate);
    return;
  }
  const newer = pickNewerIso(existing.sentAt, candidate.sentAt);
  if (newer === candidate.sentAt) {
    map.set(adId, candidate);
  }
}

/**
 * Buffers an ad bookmark_count delta (+1 or -1) in Redis write-behind hash (sharded when REDIS_BUFFER_SHARDS > 1).
 */
export async function bufferAdBookmarkCountDelta(adId: string, delta: 1 | -1): Promise<boolean> {
  const cleanAdId = String(adId || "").trim();
  if (!cleanAdId || (delta !== 1 && delta !== -1)) return false;
  if (!isRedisAvailable()) return false;

  try {
    const targetKey = resolveBufferShardKey(REDIS_KEY_BOOKMARK_DELTAS, cleanAdId);
    await redisConnection.hincrby(targetKey, cleanAdId, delta);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads un-flushed Redis + in-flight bookmark_count deltas for a batch of ad IDs
 * across both the legacy unsharded key and each ad's deterministic shard.
 */
export async function getPendingBookmarkCountDeltas(adIds: string[]): Promise<Record<string, number>> {
  const cleanIds = Array.from(
    new Set(adIds.map((id) => String(id || "").trim()).filter(Boolean))
  );
  if (cleanIds.length === 0) return {};

  const result: Record<string, number> = {};
  for (const id of cleanIds) {
    const inFlight = l1InFlightDeltas.get(id) || 0;
    if (inFlight !== 0) {
      result[id] = inFlight;
    }
  }

  if (isRedisAvailable() && typeof (redisConnection as any).hmget === "function") {
    try {
      const keyToIds = new Map<string, string[]>();
      for (const id of cleanIds) {
        for (const sk of getBufferRoutedAndLegacyKeys(REDIS_KEY_BOOKMARK_DELTAS, id)) {
          const list = keyToIds.get(sk);
          if (list) list.push(id);
          else keyToIds.set(sk, [id]);
        }
      }
      const ops = Array.from(keyToIds.entries());
      let rowsByOp: Array<Array<string | null> | null> = [];
      if (ops.length > 1 && typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        for (const [sk, ids] of ops) pipe.hmget(sk, ...ids);
        const pipeRes = (await pipe.exec()) as Array<[Error | null, Array<string | null>]> | null;
        if (Array.isArray(pipeRes)) {
          rowsByOp = pipeRes.map(([err, vals]) => (!err && Array.isArray(vals) ? vals : null));
        }
      } else {
        rowsByOp = await Promise.all(
          ops.map(([sk, ids]) => redisConnection.hmget(sk, ...ids).catch(() => null))
        );
      }
      for (let opIdx = 0; opIdx < ops.length; opIdx++) {
        const ids = ops[opIdx][1];
        const vals = rowsByOp[opIdx];
        if (!Array.isArray(vals)) continue;
        for (let i = 0; i < ids.length; i++) {
          const parsed = vals[i] !== null && vals[i] !== undefined ? parseInt(String(vals[i]), 10) : 0;
          if (Number.isFinite(parsed) && parsed !== 0) {
            const id = ids[i];
            const total = (result[id] || 0) + parsed;
            if (total === 0) {
              delete result[id];
            } else {
              result[id] = total;
            }
          }
        }
      }
    } catch {}
  }

  return result;
}

/**
 * Buffers a user's `bookmarks_last_viewed_at` timestamp in Redis (sharded write-behind hash + 5m read cache).
 */
export async function bufferUserBookmarkLastViewed(
  emailLower: string,
  isoTs?: string
): Promise<boolean> {
  const email = String(emailLower || "").toLowerCase().trim();
  if (!email) return false;
  if (!isRedisAvailable()) return false;

  const parsedMs = isoTs ? Date.parse(isoTs) : NaN;
  const ts = Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : new Date().toISOString();

  try {
    const targetKey = resolveBufferShardKey(REDIS_KEY_BOOKMARK_LAST_VIEWED, email);
    await Promise.all([
      redisConnection.hset(targetKey, email, ts),
      redisConnection.set(
        `${BOOKMARK_LAST_VIEWED_CACHE_PREFIX}${email}`,
        ts,
        "EX",
        BOOKMARK_LAST_VIEWED_CACHE_TTL_SEC
      ),
    ]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns the newest buffered `bookmarks_last_viewed_at` ISO timestamp for a user across
 * read cache, legacy unsharded hash, and the user's deterministic shard.
 */
export async function getBufferedBookmarkLastViewed(emailLower: string): Promise<string | null> {
  const email = String(emailLower || "").toLowerCase().trim();
  if (!email) return null;

  let best = pickNewerIso(l1InFlightLastViewed.get(email), null);

  if (isRedisAvailable()) {
    try {
      const hashKeys = getBufferRoutedAndLegacyKeys(REDIS_KEY_BOOKMARK_LAST_VIEWED, email);
      const [cachedTs, ...hashTimestamps] = await Promise.all([
        redisConnection.get(`${BOOKMARK_LAST_VIEWED_CACHE_PREFIX}${email}`).catch(() => null),
        ...hashKeys.map((hk) => redisConnection.hget(hk, email).catch(() => null)),
      ]);
      best = pickNewerIso(best, cachedTs);
      for (const hts of hashTimestamps) {
        best = pickNewerIso(best, hts);
      }
    } catch {}
  }

  return best;
}

async function deleteKeysClusterSafe(keys: string[]): Promise<void> {
  if (keys.length === 0 || !isRedisAvailable()) return;
  if (typeof (redisConnection as any).pipeline === "function") {
    for (let i = 0; i < keys.length; i += BOOKMARK_MSG_DELETE_PIPELINE_CHUNK) {
      const chunk = keys.slice(i, i + BOOKMARK_MSG_DELETE_PIPELINE_CHUNK);
      const pipe = (redisConnection as any).pipeline();
      if (pipe && typeof pipe.del === "function" && typeof pipe.exec === "function") {
        for (const k of chunk) {
          pipe.del(k);
        }
        await pipe.exec().catch(() => {});
      } else {
        await Promise.allSettled(chunk.map((k) => redisConnection.del(k)));
      }
    }
    return;
  }
  await Promise.allSettled(keys.map((k) => redisConnection.del(k)));
}

async function writeEnqueueSideEffects(params: {
  delKeys: string[];
  bucketKey: string;
  adId: string;
  pendingVal: string;
  shard?: BookmarkMsgShardTarget;
}): Promise<void> {
  const { delKeys, bucketKey, adId, pendingVal, shard } = params;
  if (typeof (redisConnection as any).pipeline === "function") {
    const pipe = (redisConnection as any).pipeline();
    if (
      pipe &&
      typeof pipe.del === "function" &&
      typeof pipe.hset === "function" &&
      typeof pipe.expire === "function" &&
      typeof pipe.exec === "function"
    ) {
      for (const k of delKeys) {
        pipe.del(k);
      }
      pipe.hset(bucketKey, adId, pendingVal);
      pipe.expire(bucketKey, BOOKMARK_MSG_PENDING_TTL_SEC);
      if (shard !== undefined && typeof pipe.hincrby === "function") {
        pipe.hincrby(REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS, String(shard), 1);
      }
      const pipeRes = await pipe.exec().catch(() => null);
      if (Array.isArray(pipeRes)) {
        return;
      }
    }
  }

  const sideEffects: Promise<unknown>[] = delKeys.map((k) => redisConnection.del(k));
  if (typeof (redisConnection as any).hset === "function") {
    const setPendingAndTtl = (async () => {
      await (redisConnection as any).hset(bucketKey, adId, pendingVal);
      if (typeof (redisConnection as any).expire === "function") {
        await (redisConnection as any).expire(bucketKey, BOOKMARK_MSG_PENDING_TTL_SEC);
      }
    })();
    sideEffects.push(setPendingAndTtl);
  }
  if (shard !== undefined && typeof (redisConnection as any).hincrby === "function") {
    sideEffects.push(
      Promise.resolve(
        (redisConnection as any).hincrby(REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS, String(shard), 1)
      ).catch(() => {})
    );
  }
  await Promise.allSettled(sideEffects);
}

/**
 * Single-call atomic enqueue of a bookmark sales message into its FNV-1a shard,
 * including 24h cooldown check/set, shard backpressure cap, 10s pending bucket, and cache invalidation.
 */
export async function atomicEnqueueBookmarkSalesMessage(
  params: QueuedBookmarkMessage & { nextAllowedAt: string }
): Promise<
  | { ok: true; queueDepth: number }
  | { ok: false; reason: "cooldown" | "queue_full" | "redis_offline"; nextAllowedAt?: string }
> {
  if (!isRedisAvailable()) {
    return { ok: false, reason: "redis_offline" };
  }

  const adId = String(params?.adId || "").trim();
  const advertiserEmail = String(params?.advertiserEmail || "").toLowerCase().trim();
  const sanitizedMsg = sanitizeMessageField(params?.message || "");
  const sentAtMs = parseEpochOrNowMs(params?.sentAt);
  const sentAt = new Date(sentAtMs).toISOString();
  const epochSec = Math.floor(sentAtMs / 1000);
  const nextAllowedAt =
    String(params?.nextAllowedAt || "").trim() || new Date(sentAtMs + 86_400_000).toISOString();

  const shard = getBookmarkMsgShard(adId);
  const cdKey = getBookmarkMsgCooldownKey(adId);
  const shardKey = getBookmarkMsgShardKey(shard);
  const bucketKey = getPendingBookmarkMsgBucketKey(sentAtMs);
  const detailKey = `ad:detail:${adId}`;
  const campaignsKey = `user:campaigns:${advertiserEmail}`;
  const edgeCampaignsKey = `edge:campaigns:v1:${advertiserEmail}`;
  const packed = packBookmarkQueueEntry({ adId, advertiserEmail, message: sanitizedMsg, sentAt });
  const pendingVal = `${epochSec}|${sanitizedMsg}`;

  if (typeof (redisConnection as any).eval === "function") {
    try {
      const evalRes = (await (redisConnection as any).eval(
        LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG,
        2,
        cdKey,
        shardKey,
        nextAllowedAt,
        "86400",
        String(BOOKMARK_MSG_SHARD_CAP),
        packed
      )) as unknown;

      if (Array.isArray(evalRes) && typeof evalRes[0] === "string") {
        if (evalRes[0] === "COOLDOWN") {
          return {
            ok: false,
            reason: "cooldown",
            nextAllowedAt: String(evalRes[1] || nextAllowedAt),
          };
        }
        if (evalRes[0] === "QUEUE_FULL") {
          reportBookmarkMsgShardBackpressure(
            shard,
            Number(evalRes[1] || BOOKMARK_MSG_SHARD_CAP),
            "enqueue"
          );
          return { ok: false, reason: "queue_full" };
        }
        if (evalRes[0] === "OK") {
          await writeEnqueueSideEffects({
            delKeys: [detailKey, campaignsKey, edgeCampaignsKey],
            bucketKey,
            adId,
            pendingVal,
            shard,
          });
          const queueDepth = Math.max(1, Number(evalRes[1] || 1));
          reportBookmarkMsgShardBackpressure(shard, queueDepth, "enqueue");
          return { ok: true, queueDepth };
        }
      }
    } catch {
      if (!isRedisAvailable()) {
        return { ok: false, reason: "redis_offline" };
      }
    }
  }

  // Safe non-eval fallback (for unit test mocks without eval or restricted Redis environments)
  try {
    const existingCd = await redisConnection.get(cdKey);
    if (existingCd) {
      return { ok: false, reason: "cooldown", nextAllowedAt: String(existingCd) };
    }

    const depth = Number((await redisConnection.llen(shardKey)) || 0);
    if (depth >= BOOKMARK_MSG_SHARD_CAP) {
      reportBookmarkMsgShardBackpressure(shard, depth, "enqueue");
      return { ok: false, reason: "queue_full" };
    }

    const lockRes = await redisConnection.set(cdKey, nextAllowedAt, "EX", 86400, "NX");
    if (lockRes !== "OK") {
      if (!isRedisAvailable()) {
        return { ok: false, reason: "redis_offline" };
      }
      const cdAfter = (await redisConnection.get(cdKey).catch(() => null)) || nextAllowedAt;
      return { ok: false, reason: "cooldown", nextAllowedAt: String(cdAfter) };
    }

    let newDepth = depth + 1;
    try {
      newDepth = Number((await redisConnection.rpush(shardKey, packed)) || newDepth);
    } catch {
      await redisConnection.del(cdKey).catch(() => {});
      return { ok: false, reason: "redis_offline" };
    }

    await writeEnqueueSideEffects({
      delKeys: [detailKey, campaignsKey, edgeCampaignsKey],
      bucketKey,
      adId,
      pendingVal,
      shard,
    });
    reportBookmarkMsgShardBackpressure(shard, newDepth, "enqueue");

    return { ok: true, queueDepth: newDepth };
  } catch {
    return { ok: false, reason: "redis_offline" };
  }
}

/**
 * Enqueues an advertiser bookmark sales message into its sharded Redis list with backpressure cap,
 * 10s bucketed pending hash overlay, and ad detail cache invalidation.
 */
export async function enqueueBookmarkSalesMessage(
  payload: QueuedBookmarkMessage
): Promise<{ ok: boolean; reason?: "redis_offline" | "queue_full" }> {
  if (!isRedisAvailable()) {
    return { ok: false, reason: "redis_offline" };
  }

  const sentAtMs = parseEpochOrNowMs(payload?.sentAt);
  const normalized: QueuedBookmarkMessage = {
    adId: String(payload?.adId || "").trim(),
    advertiserEmail: String(payload?.advertiserEmail || "").toLowerCase().trim(),
    message: sanitizeMessageField(payload?.message || ""),
    sentAt: new Date(sentAtMs).toISOString(),
  };

  const shard = getBookmarkMsgShard(normalized.adId);
  const shardKey = getBookmarkMsgShardKey(shard);
  const bucketKey = getPendingBookmarkMsgBucketKey(sentAtMs);
  const packed = packBookmarkQueueEntry(normalized);
  const epochSec = Math.floor(sentAtMs / 1000);
  const pendingVal = `${epochSec}|${normalized.message}`;

  try {
    const depth = Number((await redisConnection.llen(shardKey)) || 0);
    if (depth >= BOOKMARK_MSG_SHARD_CAP) {
      reportBookmarkMsgShardBackpressure(shard, depth, "enqueue");
      return { ok: false, reason: "queue_full" };
    }

    const newDepth = Number((await redisConnection.rpush(shardKey, packed)) || depth + 1);
    reportBookmarkMsgShardBackpressure(shard, newDepth, "enqueue");

    await writeEnqueueSideEffects({
      delKeys: [`ad:detail:${normalized.adId}`],
      bucketKey,
      adId: normalized.adId,
      pendingVal,
      shard,
    });

    return { ok: true };
  } catch {
    return { ok: false, reason: "redis_offline" };
  }
}

/**
 * Batch-reads pending bookmark reminder messages for a list of ad IDs (read-your-writes overlay)
 * across L1 in-flight memory, 10s Redis bucket hashes (`pending:bm_msg:<bucket>`), and legacy keys.
 */
export async function getPendingBookmarkMessagesByAdIds(
  adIds: string[],
  options?: { skipLegacyMget?: boolean }
): Promise<Map<string, { message: string; sentAt: string }>> {
  const result = new Map<string, { message: string; sentAt: string }>();
  const cleanIds = Array.from(
    new Set(adIds.map((id) => String(id || "").trim()).filter(Boolean))
  );
  if (cleanIds.length === 0) return result;

  for (const id of cleanIds) {
    const inFlight = l1InFlightMessages.get(id);
    if (inFlight) {
      result.set(id, inFlight);
    }
  }

  if (!isRedisAvailable()) {
    return result;
  }

  const currentBucket = Math.floor(Date.now() / BOOKMARK_MSG_BUCKET_MS);
  const bucketKeys = Array.from(
    { length: BOOKMARK_MSG_PENDING_BUCKET_COUNT },
    (_, i) => `pending:bm_msg:${currentBucket - i}`
  );

  try {
    let bucketRows: Array<Array<string | null> | null> = [];

    if (typeof (redisConnection as any).pipeline === "function") {
      const pipe = (redisConnection as any).pipeline();
      for (const bk of bucketKeys) {
        pipe.hmget(bk, ...cleanIds);
      }
      const pipeRes = await pipe.exec().catch(() => null);
      if (Array.isArray(pipeRes) && pipeRes.length > 0) {
        bucketRows = pipeRes.map((entry: unknown) =>
          Array.isArray(entry) && !entry[0] && Array.isArray(entry[1])
            ? (entry[1] as Array<string | null>)
            : null
        );
      }
    }

    if (bucketRows.length === 0 && typeof (redisConnection as any).hmget === "function") {
      bucketRows = await Promise.all(
        bucketKeys.map((bk) =>
          (redisConnection as any).hmget(bk, ...cleanIds).catch(() => null)
        )
      );
    }

    for (const vals of bucketRows) {
      if (!Array.isArray(vals)) continue;
      for (let i = 0; i < cleanIds.length; i++) {
        mergePendingMessage(result, cleanIds[i], parsePendingMessageValue(vals[i]));
      }
    }
  } catch {}

  if (options?.skipLegacyMget) {
    return result;
  }

  const missingIds = cleanIds.filter((id) => !result.has(id));
  if (missingIds.length > 0 && typeof (redisConnection as any).mget === "function") {
    try {
      const keys = missingIds.map((id) => `${BOOKMARK_MSG_PENDING_PREFIX}${id}`);
      const values = await redisConnection.mget(...keys);
      if (Array.isArray(values)) {
        for (let i = 0; i < missingIds.length; i++) {
          mergePendingMessage(result, missingIds[i], parsePendingMessageValue(values[i]));
        }
      }
    } catch {}
  }

  return result;
}

/**
 * Schedules a deleted ad ID for asynchronous chunked bookmark row cleanup.
 */
export async function enqueueDeletedAdBookmarkCleanup(adId: string): Promise<boolean> {
  const cleanAdId = String(adId || "").trim();
  if (!cleanAdId || !isRedisAvailable()) return false;

  try {
    await redisConnection.sadd(REDIS_KEY_DELETED_BOOKMARK_ADS, cleanAdId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquires the Redis Cluster hash-tagged per-shard distributed flush lock
 * (`lock:{bm_s<shard>}:bm_msg_flush:s<shard>` or `lock:{bm_legacy}:bm_msg_flush:legacy`)
 * with owner-token Lua release and periodic TTL renewal.
 */
export async function runWithBookmarkMsgShardLock<T>(
  shard: BookmarkMsgShardTarget,
  fn: (ctx: { isLockLost: () => boolean }) => Promise<T>,
  lockTtlMs?: number
): Promise<{ acquired: boolean; value?: T; lockLost?: boolean }> {
  const lockKey = getBookmarkMsgFlushLockKey(shard);
  if (inFlightBookmarkShardLocks.has(lockKey)) {
    return { acquired: false };
  }

  const effectiveTtlMs = Math.max(
    BOOKMARK_MSG_FLUSH_LOCK_TTL_MS,
    Number(lockTtlMs ?? getBookmarkMsgFlushLockTTLMs())
  );
  const lockOwner = generateLockOwnerToken();
  const isProdRuntime = process.env.NODE_ENV === "production" && !process.env.VITEST;
  let acquired = !isProdRuntime;

  if (isRedisAvailable() && typeof (redisConnection as any).set === "function") {
    try {
      const res = await redisConnection.set(lockKey, lockOwner, "PX", effectiveTtlMs, "NX");
      acquired = Boolean(res);
    } catch {
      acquired = !isProdRuntime;
    }
  }

  if (!acquired) {
    return { acquired: false };
  }

  inFlightBookmarkShardLocks.add(lockKey);

  let lockLost = false;
  let renewing = false;
  const renewIntervalMs = Math.max(
    1_000,
    Math.min(BOOKMARK_MSG_FLUSH_LOCK_RENEW_MS, Math.floor(effectiveTtlMs / 3))
  );
  const renewTimer =
    isRedisAvailable() && typeof (redisConnection as any).eval === "function"
      ? setInterval(() => {
          if (lockLost || renewing || !isRedisAvailable()) return;
          renewing = true;
          Promise.resolve(
            (redisConnection as any).eval(
              RENEW_SHARD_LOCK_LUA,
              1,
              lockKey,
              lockOwner,
              effectiveTtlMs
            )
          )
            .then((res) => {
              if (res !== undefined && res !== null && Number(res) === 0) {
                lockLost = true;
                console.warn(
                  JSON.stringify({
                    level: "warn",
                    event: "bookmark_msg_shard_lock_lost",
                    shard,
                    lockKey,
                    timestamp: new Date().toISOString(),
                  })
                );
              }
            })
            .catch(() => {})
            .finally(() => {
              renewing = false;
            });
        }, renewIntervalMs)
      : null;
  if (renewTimer && typeof renewTimer.unref === "function") {
    renewTimer.unref();
  }

  try {
    const value = await fn({ isLockLost: () => lockLost });
    return { acquired: true, value, lockLost };
  } finally {
    if (renewTimer) clearInterval(renewTimer);
    inFlightBookmarkShardLocks.delete(lockKey);
    if (isRedisAvailable()) {
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any)
          .eval(RELEASE_SHARD_LOCK_LUA, 1, lockKey, lockOwner)
          .catch(() => {});
      } else if (
        typeof (redisConnection as any).get === "function" &&
        typeof (redisConnection as any).del === "function"
      ) {
        const current = await redisConnection.get(lockKey).catch(() => null);
        if (current === lockOwner) {
          await redisConnection.del(lockKey).catch(() => {});
        }
      }
    }
  }
}

/**
 * Single-pipeline queue depth & orphan-index probe across all 16 shards + legacy queue.
 * Avoids acquiring locks or running Lua pops/SSCAN on empty shards during idle periods.
 */
export async function getBookmarkMsgQueueMetrics(
  targets: ReadonlyArray<BookmarkMsgShardTarget> = ALL_BOOKMARK_MSG_SHARDS
): Promise<BookmarkMsgQueueMetrics> {
  if (!isRedisAvailable()) {
    return {
      shards: [],
      activeShards: [],
      totalDepth: 0,
      maxUtilizationPct: 0,
      anyBackpressure: false,
      usedFallback: true,
      redisOffline: true,
    };
  }

  const canTrackActive = supportsBookmarkActiveShardTracking();
  const now = Date.now();
  const isFullSweepDue =
    !canTrackActive ||
    lastBookmarkMsgFullSweepAt === 0 ||
    now < lastBookmarkMsgFullSweepAt ||
    now - lastBookmarkMsgFullSweepAt >= BOOKMARK_MSG_FULL_SWEEP_INTERVAL_MS;

  let trackedShardGens: Map<string, string> | null = null;
  let effectiveTargets: ReadonlyArray<BookmarkMsgShardTarget> = targets;

  if (canTrackActive) {
    try {
      const rawMap = await (redisConnection as any).hgetall(REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS);
      if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
        trackedShardGens = new Map<string, string>();
        for (const [k, v] of Object.entries(rawMap)) {
          if (k) trackedShardGens.set(k, String(v ?? ""));
        }
      }
    } catch {
      trackedShardGens = null;
    }
  }

  if (!isFullSweepDue && trackedShardGens !== null) {
    if (trackedShardGens.size === 0) {
      return {
        shards: [],
        activeShards: [],
        totalDepth: 0,
        maxUtilizationPct: 0,
        anyBackpressure: false,
        usedFallback: false,
      };
    }
    const filtered = targets.filter((s) => trackedShardGens!.has(String(s)));
    if (filtered.length === 0) {
      return {
        shards: [],
        activeShards: [],
        totalDepth: 0,
        maxUtilizationPct: 0,
        anyBackpressure: false,
        usedFallback: false,
      };
    }
    effectiveTargets = filtered;
  }

  const hasPipeline = typeof (redisConnection as any).pipeline === "function";
  if (!hasPipeline) {
    return {
      shards: effectiveTargets.map((shard) => ({
        shard,
        shardKey: getBookmarkMsgTargetListKey(shard),
        depth: 0,
        orphanIndexCount: 0,
      })),
      activeShards: [...effectiveTargets],
      totalDepth: 0,
      maxUtilizationPct: 0,
      anyBackpressure: false,
      usedFallback: true,
    };
  }

  try {
    const pipe = (redisConnection as any).pipeline();
    if (
      !pipe ||
      typeof pipe.llen !== "function" ||
      typeof pipe.scard !== "function" ||
      typeof pipe.exec !== "function"
    ) {
      return {
        shards: effectiveTargets.map((shard) => ({
          shard,
          shardKey: getBookmarkMsgTargetListKey(shard),
          depth: 0,
          orphanIndexCount: 0,
        })),
        activeShards: [...effectiveTargets],
        totalDepth: 0,
        maxUtilizationPct: 0,
        anyBackpressure: false,
        usedFallback: true,
      };
    }

    for (const shard of effectiveTargets) {
      const listKey = getBookmarkMsgTargetListKey(shard);
      const indexKey = getProcessingIndexKey(listKey);
      pipe.llen(listKey);
      pipe.scard(indexKey);
    }

    const res = await pipe.exec();
    if (!Array.isArray(res) || res.length !== effectiveTargets.length * 2) {
      return {
        shards: effectiveTargets.map((shard) => ({
          shard,
          shardKey: getBookmarkMsgTargetListKey(shard),
          depth: 0,
          orphanIndexCount: 0,
        })),
        activeShards: [...effectiveTargets],
        totalDepth: 0,
        maxUtilizationPct: 0,
        anyBackpressure: false,
        usedFallback: true,
      };
    }

    const shards: BookmarkMsgShardMetrics[] = [];
    const activeShards: BookmarkMsgShardTarget[] = [];
    const clearOps: Promise<unknown>[] = [];
    let totalDepth = 0;
    let maxDepth = 0;
    let anyBackpressure = false;
    let anyError = false;

    for (let i = 0; i < effectiveTargets.length; i++) {
      const shard = effectiveTargets[i];
      const shardKey = getBookmarkMsgTargetListKey(shard);
      const llenEntry = res[i * 2];
      const scardEntry = res[i * 2 + 1];
      const llenErr = Array.isArray(llenEntry) ? llenEntry[0] : null;
      const scardErr = Array.isArray(scardEntry) ? scardEntry[0] : null;
      if (llenErr || scardErr) anyError = true;
      const depth = !llenErr && Array.isArray(llenEntry) ? Math.max(0, Number(llenEntry[1] || 0)) : 0;
      const orphanIndexCount =
        !scardErr && Array.isArray(scardEntry) ? Math.max(0, Number(scardEntry[1] || 0)) : 0;

      shards.push({ shard, shardKey, depth, orphanIndexCount });
      totalDepth += depth;
      if (depth > maxDepth) maxDepth = depth;
      if (depth > 0 || orphanIndexCount > 0 || llenErr || scardErr) {
        activeShards.push(shard);
      } else if (canTrackActive && trackedShardGens?.has(String(shard))) {
        clearOps.push(
          Promise.resolve(
            (redisConnection as any).eval(
              LUA_CLEAR_BM_ACTIVE_SHARD_IF_GEN,
              1,
              REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS,
              String(shard),
              trackedShardGens.get(String(shard))!
            )
          ).catch(() => {})
        );
      }
      if (reportBookmarkMsgShardBackpressure(shard, depth, "metrics")) {
        anyBackpressure = true;
      }
    }

    if (clearOps.length > 0) {
      await Promise.allSettled(clearOps);
    }

    if (isFullSweepDue && canTrackActive && !anyError && targets.length === ALL_BOOKMARK_MSG_SHARDS.length) {
      lastBookmarkMsgFullSweepAt = Date.now();
    }

    return {
      shards,
      activeShards,
      totalDepth,
      maxUtilizationPct: Math.round((maxDepth / BOOKMARK_MSG_SHARD_CAP) * 1000) / 10,
      anyBackpressure,
      usedFallback: false,
    };
  } catch {
    return {
      shards: effectiveTargets.map((shard) => ({
        shard,
        shardKey: getBookmarkMsgTargetListKey(shard),
        depth: 0,
        orphanIndexCount: 0,
      })),
      activeShards: [...effectiveTargets],
      totalDepth: 0,
      maxUtilizationPct: 0,
      anyBackpressure: false,
      usedFallback: true,
    };
  }
}

const STRICT_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isInvalidInputSyntaxError(err: unknown): boolean {
  const code = String((err as any)?.code || "").toUpperCase();
  if (code === "22P02") return true;
  const msg = String((err as any)?.message || "").toLowerCase();
  return msg.includes("invalid input syntax for type uuid") || msg.includes("invalid input syntax for type timestamp");
}

/**
 * Rich two-phase continuous shard flusher for `queue:{bm_s<shard>}:bookmark_messages:<shard>`
 * (or `"legacy"`) -> `flush_bookmark_messages_batch`.
 * Respects bookmark DB circuit breaker (single half-open probe), configurable batch/time budget,
 * lock-loss fencing, deterministic row lock order, `22P02` poison-pill isolation, pipelined
 * `ad:detail:*` invalidation, and backpressure reporting.
 */
export async function flushBookmarkMessageShardDetailed(
  shard: BookmarkMsgShardTarget,
  options: {
    maxBatchSize?: number;
    maxBatches?: number;
    timeBudgetMs?: number;
    shouldContinue?: () => boolean;
  } = {}
): Promise<BookmarkMsgShardFlushResult> {
  if (!isRedisAvailable()) {
    return {
      flushed: 0,
      skipped: 0,
      batches: 0,
      remainingDepth: 0,
      hasMore: false,
      dbError: false,
      circuitOpen: false,
      skippedLock: false,
      lockLost: false,
    };
  }

  const releaseInitialProbe = tryBeginBookmarkDbHalfOpenProbe();
  if (!releaseInitialProbe) {
    return {
      flushed: 0,
      skipped: 0,
      batches: 0,
      remainingDepth: 0,
      hasMore: false,
      dbError: false,
      circuitOpen: true,
      skippedLock: false,
      lockLost: false,
    };
  }
  releaseInitialProbe();

  const listKey = getBookmarkMsgTargetListKey(shard);
  const listIndexKey = getProcessingIndexKey(listKey);
  const batchSize = Math.max(
    1,
    Math.min(5000, Math.floor(options.maxBatchSize || BOOKMARK_MSG_FLUSH_BATCH_SIZE))
  );
  const maxLoops = Math.max(
    1,
    Math.floor(options.maxBatches || getBookmarkMsgMaxBatchesPerTick())
  );
  const timeBudgetMs = Math.max(
    1_000,
    Math.floor(options.timeBudgetMs || getBookmarkMsgFlushTimeBudgetMs())
  );
  const startedAtMs = Date.now();

  let totalFlushed = 0;
  let totalSkipped = 0;
  let batches = 0;
  let remainingDepth = 0;
  let hasMore = false;
  let dbError = false;
  let circuitOpen = false;
  let lockLost = false;

  try {
    await recoverOrphanedProcessingKeys(listKey, LUA_RESTORE_MSG_PROCESSING_LIST);

    for (let loop = 0; loop < maxLoops; loop++) {
      if (options.shouldContinue && !options.shouldContinue()) {
        lockLost = true;
        hasMore = true;
        break;
      }

      const releaseProbe = tryBeginBookmarkDbHalfOpenProbe();
      if (!releaseProbe) {
        circuitOpen = true;
        hasMore = true;
        break;
      }

      if (loop > 0 && Date.now() - startedAtMs >= timeBudgetMs) {
        releaseProbe();
        hasMore = true;
        break;
      }

      const batchId = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const processingKey = getProcessingBatchKey(listKey, batchId);

      let rawItems: string[];
      try {
        rawItems = (await redisConnection.eval(
          LUA_POP_MSG_BATCH_TO_PROCESSING,
          3,
          listKey,
          processingKey,
          listIndexKey,
          batchSize
        )) as string[];
      } catch (popErr) {
        releaseProbe();
        throw popErr;
      }

      if (!Array.isArray(rawItems) || rawItems.length === 0) {
        releaseProbe();
        hasMore = false;
        break;
      }

      batches += 1;
      const parsedMessages: QueuedBookmarkMessage[] = [];
      let parseSkipped = 0;

      for (const raw of rawItems) {
        const parsed = unpackBookmarkQueueEntry(String(raw));
        if (!parsed) {
          parseSkipped++;
          continue;
        }
        parsedMessages.push(parsed);
      }

      if (parsedMessages.length === 0) {
        releaseProbe();
        let deleted = false;
        await redisConnection
          .del(processingKey)
          .then(() => {
            deleted = true;
          })
          .catch(() => {});
        if (deleted) {
          await (redisConnection as any).srem?.(listIndexKey, processingKey)?.catch?.(() => {});
        }
        totalSkipped += parseSkipped;
        if (rawItems.length < batchSize) {
          hasMore = false;
          break;
        }
        if (loop === maxLoops - 1) {
          hasMore = true;
        }
        continue;
      }

      // Deterministic row-lock order by adId ASC (preserving chronological order within each ad)
      parsedMessages.sort((a, b) => {
        const cmp = a.adId.localeCompare(b.adId);
        if (cmp !== 0) return cmp;
        return a.sentAt.localeCompare(b.sentAt);
      });

      // Safe L1 read-your-writes overlay: only overwrite with newer/equal sentAt, and clean up by ref
      const placedOverlayEntries: Array<[string, { message: string; sentAt: string }]> = [];
      for (const msg of parsedMessages) {
        const existing = l1InFlightMessages.get(msg.adId);
        const newer = pickNewerIso(existing?.sentAt, msg.sentAt);
        if (!existing || newer === msg.sentAt) {
          const entry = { message: msg.message, sentAt: msg.sentAt };
          l1InFlightMessages.set(msg.adId, entry);
          placedOverlayEntries.push([msg.adId, entry]);
        }
      }

      let dbFailed = false;
      let hadBusyRequeue = false;
      try {
        let batchToSend = parsedMessages;
        let { data, error } = await supabaseAdmin.rpc("flush_bookmark_messages_batch", {
          p_ad_ids: batchToSend.map((m) => m.adId),
          p_advertiser_emails: batchToSend.map((m) => m.advertiserEmail),
          p_messages: batchToSend.map((m) => m.message),
          p_sent_ats: batchToSend.map((m) => m.sentAt),
        });

        // Isolate `22P02` poison-pill entries (e.g. corrupt non-UUID adId or invalid timestamp)
        // so one bad record can never permanently wedge the entire shard behind it.
        if (error && isInvalidInputSyntaxError(error)) {
          const validOnly = batchToSend.filter(
            (m) => STRICT_UUID_REGEX.test(m.adId) && Number.isFinite(Date.parse(m.sentAt))
          );
          const droppedCount = batchToSend.length - validOnly.length;
          if (droppedCount > 0) {
            parseSkipped += droppedCount;
            console.error(
              JSON.stringify({
                level: "error",
                event: "bookmark_msg_poison_entries_skipped",
                shard,
                droppedCount,
                remainingValid: validOnly.length,
                errorCode: String((error as any)?.code || "22P02"),
                timestamp: new Date().toISOString(),
              })
            );
            if (validOnly.length === 0) {
              data = { inserted: 0, skipped: 0 };
              error = null;
            } else {
              batchToSend = validOnly;
              const retryRes = await supabaseAdmin.rpc("flush_bookmark_messages_batch", {
                p_ad_ids: batchToSend.map((m) => m.adId),
                p_advertiser_emails: batchToSend.map((m) => m.advertiserEmail),
                p_messages: batchToSend.map((m) => m.message),
                p_sent_ats: batchToSend.map((m) => m.sentAt),
              });
              data = retryRes.data;
              error = retryRes.error;
            }
          }
        }

        if (error) {
          dbFailed = true;
          dbError = true;
          recordBookmarkDbFailure(error);
          console.error(
            `❌ DB error during bookmark message shard ${shard} flush, restoring batch:`,
            error
          );
          let restored = false;
          await redisConnection
            .eval(LUA_RESTORE_MSG_PROCESSING_LIST, 3, processingKey, listKey, listIndexKey)
            .then(() => {
              restored = true;
            })
            .catch(() => {});
          if (restored) {
            await (redisConnection as any).srem?.(listIndexKey, processingKey)?.catch?.(() => {});
          }
        } else {
          recordBookmarkDbSuccess();
          const rawBusyIds = Array.isArray((data as any)?.busy_ad_ids)
            ? ((data as any).busy_ad_ids as unknown[])
            : [];
          const busySet = new Set(
            rawBusyIds.map((id) => String(id || "").toLowerCase().trim()).filter(Boolean)
          );
          const busyEntries =
            busySet.size > 0
              ? batchToSend.filter((m) => busySet.has(m.adId.toLowerCase()))
              : [];

          let requeueFailed = false;
          if (busyEntries.length > 0 && isRedisAvailable()) {
            try {
              const packedBusy = busyEntries.map((m) => packBookmarkQueueEntry(m));
              let usedPipeline = false;
              if (typeof (redisConnection as any).pipeline === "function") {
                const pipe = (redisConnection as any).pipeline();
                if (pipe && typeof pipe.rpush === "function" && typeof pipe.exec === "function") {
                  usedPipeline = true;
                  for (const entry of packedBusy) {
                    pipe.rpush(listKey, entry);
                  }
                  if (typeof pipe.hincrby === "function") {
                    pipe.hincrby(
                      REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS,
                      String(shard),
                      packedBusy.length
                    );
                  }
                  const res = await pipe.exec();
                  // Treat requeue as failed only if an RPUSH failed; hincrby is a best-effort active-shard hint
                  // recovered by the periodic full sweep so a hint error never re-queues committed sibling rows.
                  if (
                    !Array.isArray(res) ||
                    res.length < packedBusy.length ||
                    res
                      .slice(0, packedBusy.length)
                      .some((r) => Array.isArray(r) && Boolean(r[0]))
                  ) {
                    requeueFailed = true;
                  }
                }
              }
              if (!usedPipeline) {
                for (const entry of packedBusy) {
                  await redisConnection.rpush(listKey, entry);
                }
                if (typeof (redisConnection as any).hincrby === "function") {
                  await (redisConnection as any)
                    .hincrby(REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS, String(shard), packedBusy.length)
                    .catch(() => {});
                }
              }
            } catch {
              requeueFailed = true;
            }
          } else if (busyEntries.length > 0) {
            requeueFailed = true;
          }

          if (requeueFailed) {
            // Preserve processingKey in index so orphan recovery retries contended rows safely.
            dbError = true;
            hasMore = true;
            console.error(
              JSON.stringify({
                level: "error",
                event: "bookmark_msg_busy_requeue_failed",
                shard,
                busyCount: busyEntries.length,
                timestamp: new Date().toISOString(),
              })
            );
            break;
          }

          let deleted = false;
          await redisConnection
            .del(processingKey)
            .then(() => {
              deleted = true;
            })
            .catch(() => {});
          if (deleted) {
            await (redisConnection as any).srem?.(listIndexKey, processingKey)?.catch?.(() => {});
          }

          const uniqueAdDetailKeys = Array.from(
            new Set(
              batchToSend
                .filter((m) => !busySet.has(m.adId.toLowerCase()))
                .map((m) => `ad:detail:${m.adId}`)
            )
          );
          if (uniqueAdDetailKeys.length > 0 && isRedisAvailable()) {
            await deleteKeysClusterSafe(uniqueAdDetailKeys);
          }

          const inserted = Math.max(0, Number((data as any)?.inserted ?? 0));
          const rpcSkipped = Math.max(0, Number((data as any)?.skipped ?? 0));
          totalFlushed += inserted;
          totalSkipped += parseSkipped + rpcSkipped;

          if (busyEntries.length > 0) {
            hadBusyRequeue = true;
            hasMore = true;
          }
        }
      } catch (transportErr) {
        dbFailed = true;
        dbError = true;
        recordBookmarkDbFailure(transportErr);
        console.error(
          `❌ Transport error during bookmark message shard ${shard} flush, restoring batch:`,
          transportErr
        );
        let restored = false;
        await redisConnection
          .eval(LUA_RESTORE_MSG_PROCESSING_LIST, 3, processingKey, listKey, listIndexKey)
          .then(() => {
            restored = true;
          })
          .catch(() => {});
        if (restored) {
          await (redisConnection as any).srem?.(listIndexKey, processingKey)?.catch?.(() => {});
        }
      } finally {
        releaseProbe();
        for (const [adId, entry] of placedOverlayEntries) {
          if (l1InFlightMessages.get(adId) === entry) {
            l1InFlightMessages.delete(adId);
          }
        }
      }

      if (dbFailed) {
        hasMore = true;
        break;
      }
      if (hadBusyRequeue) {
        hasMore = true;
        break;
      }
      if (rawItems.length < batchSize) {
        hasMore = false;
        break;
      }
      if (loop === maxLoops - 1) {
        hasMore = true;
      }
    }

    if (
      hasMore &&
      !dbError &&
      !circuitOpen &&
      !lockLost &&
      isRedisAvailable() &&
      typeof (redisConnection as any).llen === "function"
    ) {
      try {
        const rawDepth = await redisConnection.llen(listKey);
        if (rawDepth !== null && rawDepth !== undefined) {
          remainingDepth = Math.max(0, Number(rawDepth) || 0);
          hasMore = remainingDepth > 0;
          if (remainingDepth > 0) {
            reportBookmarkMsgShardBackpressure(shard, remainingDepth, "flush");
          }
        }
      } catch {
        // Preserve hasMore = true on transient LLEN failure so backlog keeps draining promptly.
      }
    }
  } catch (err) {
    dbError = true;
    hasMore = true;
    console.error(`❌ Error in flushBookmarkMessageShardToDB(${shard}):`, err);
  }

  return {
    flushed: totalFlushed,
    skipped: totalSkipped,
    batches,
    remainingDepth,
    hasMore,
    dbError,
    circuitOpen,
    skippedLock: false,
    lockLost,
  };
}

/**
 * Two-phase continuous shard flusher for `queue:{bm_s<shard>}:bookmark_messages:<shard>` (or `"legacy"`)
 * -> `flush_bookmark_messages_batch`. Preserves the compact `{ flushed, skipped, batches }` contract.
 */
export async function flushBookmarkMessageShardToDB(
  shard: BookmarkMsgShardTarget,
  maxBatchSize = BOOKMARK_MSG_FLUSH_BATCH_SIZE,
  maxBatches?: number
): Promise<{ flushed: number; skipped: number; batches: number }> {
  const res = await flushBookmarkMessageShardDetailed(shard, {
    maxBatchSize,
    maxBatches,
  });
  return {
    flushed: res.flushed,
    skipped: res.skipped,
    batches: res.batches,
  };
}

/**
 * Drains active bookmark message shards (`0..15` + `"legacy"`) with bounded parallel concurrency,
 * 1-pipeline idle-shard skipping, and per-shard hash-tagged distributed locks so cron, worker,
 * and shutdown paths never double-drain the same shard.
 */
export async function flushBookmarkMessageQueueToDB(
  maxBatchSize = BOOKMARK_MSG_FLUSH_BATCH_SIZE,
  options: {
    concurrency?: number;
    maxBatches?: number;
    timeBudgetMs?: number;
    useShardLocks?: boolean;
    shouldAbort?: () => boolean;
  } = {}
): Promise<{ flushed: number; skipped: number }> {
  if (!isRedisAvailable() || isBookmarkDbCircuitOpen() || options.shouldAbort?.()) {
    return { flushed: 0, skipped: 0 };
  }

  const metrics = await getBookmarkMsgQueueMetrics(ALL_BOOKMARK_MSG_SHARDS);
  if (metrics.redisOffline) {
    return { flushed: 0, skipped: 0 };
  }
  const targets = metrics.usedFallback ? ALL_BOOKMARK_MSG_SHARDS : metrics.activeShards;
  if (targets.length === 0) {
    return { flushed: 0, skipped: 0 };
  }

  let flushed = 0;
  let skipped = 0;
  let cursor = 0;
  const requestedConcurrency =
    options.concurrency !== undefined
      ? Math.max(1, Math.min(BOOKMARK_MSG_SHARD_COUNT, Math.floor(options.concurrency)))
      : getBookmarkMsgFlushConcurrency();
  const workerCount = Math.min(requestedConcurrency, targets.length);
  const timeBudgetMs = options.timeBudgetMs ?? getBookmarkMsgFlushTimeBudgetMs();
  const lockTtlMs = getBookmarkMsgFlushLockTTLMs(timeBudgetMs);
  const useLocks = options.useShardLocks !== false;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < targets.length) {
        if (isBookmarkDbCircuitOpen() || options.shouldAbort?.()) break;
        const target = targets[cursor++];
        const runFlush = (ctx?: { isLockLost: () => boolean }) =>
          flushBookmarkMessageShardDetailed(target, {
            maxBatchSize,
            maxBatches: options.maxBatches,
            timeBudgetMs,
            shouldContinue:
              ctx || options.shouldAbort
                ? () => !ctx?.isLockLost() && !options.shouldAbort?.()
                : undefined,
          }).catch(() => ({
            flushed: 0,
            skipped: 0,
            batches: 0,
            remainingDepth: 0,
            hasMore: false,
            dbError: true,
            circuitOpen: false,
            skippedLock: false,
            lockLost: false,
          }));

        if (useLocks) {
          const locked = await runWithBookmarkMsgShardLock(
            target,
            (ctx) => runFlush(ctx),
            lockTtlMs
          );
          if (locked.acquired && locked.value) {
            flushed += locked.value.flushed;
            skipped += locked.value.skipped;
          }
        } else {
          const res = await runFlush();
          flushed += res.flushed;
          skipped += res.skipped;
        }
      }
    })
  );

  return { flushed, skipped };
}

/**
 * Two-phase flusher for bookmark count deltas, last_viewed timestamps, and async deleted-ad cleanup.
 */
export async function flushBookmarkStateBuffersToDB(options?: {
  shouldAbort?: () => boolean;
}): Promise<{
  flushedCounts: number;
  flushedViews: number;
  cleanedBookmarkRows: number;
}> {
  const checkAbort = () => Boolean(options?.shouldAbort && options.shouldAbort());
  if (!isRedisAvailable() || checkAbort()) {
    return { flushedCounts: 0, flushedViews: 0, cleanedBookmarkRows: 0 };
  }

  let flushedCounts = 0;
  let flushedViews = 0;
  let cleanedBookmarkRows = 0;
  const batchId = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

  const deltaKeys = getBufferReadKeys(REDIS_KEY_BOOKMARK_DELTAS);
  const viewsKeys = getBufferReadKeys(REDIS_KEY_BOOKMARK_LAST_VIEWED);

  // Run 60s-gated orphan recovery BEFORE the single-pipeline EXISTS probe so newly
  // recovered keys are immediately visible and idle ticks skip all Lua EVALs.
  await Promise.all([
    ...deltaKeys.map((k) => maybeRecoverBookmarkStateOrphans(k, LUA_RESTORE_DELTAS_HASH)),
    ...viewsKeys.map((k) => maybeRecoverBookmarkStateOrphans(k, LUA_RESTORE_LAST_VIEWED_HASH)),
  ]);

  if (checkAbort()) {
    return { flushedCounts, flushedViews, cleanedBookmarkRows };
  }

  const existingStateKeys = await probeExistingBookmarkStateKeys([
    ...deltaKeys,
    ...viewsKeys,
    REDIS_KEY_DELETED_BOOKMARK_ADS,
  ]);
  const stateKeyMayExist = (k: string) => existingStateKeys === null || existingStateKeys.has(k);

  // 1. Flush bookmark count deltas across legacy key + all REDIS_BUFFER_SHARDS shards
  for (const deltaKey of deltaKeys) {
    if (checkAbort()) break;
    if (!stateKeyMayExist(deltaKey)) continue;
    try {
      const deltasIndexKey = getProcessingIndexKey(deltaKey);
      const processingDeltasKey = getProcessingBatchKey(deltaKey, batchId);
      const rawDeltaPairs = (await redisConnection.eval(
        LUA_RENAME_HASH_TO_PROCESSING,
        3,
        deltaKey,
        processingDeltasKey,
        deltasIndexKey
      )) as string[];

      if (Array.isArray(rawDeltaPairs) && rawDeltaPairs.length > 0) {
        const updates: Array<{ adId: string; delta: number }> = [];
        for (let i = 0; i < rawDeltaPairs.length; i += 2) {
          const adId = String(rawDeltaPairs[i] || "").trim();
          const delta = parseInt(String(rawDeltaPairs[i + 1] ?? "0"), 10);
          if (adId && Number.isFinite(delta) && delta !== 0) {
            updates.push({ adId, delta });
          }
        }
        updates.sort((a, b) => a.adId.localeCompare(b.adId));

        if (updates.length === 0) {
          await redisConnection.del(processingDeltasKey).catch(() => {});
          await (redisConnection as any).srem?.(deltasIndexKey, processingDeltasKey)?.catch?.(() => {});
        } else {
          for (const u of updates) {
            l1InFlightDeltas.set(u.adId, (l1InFlightDeltas.get(u.adId) || 0) + u.delta);
          }

          try {
            const BATCH_SIZE = 200;
            for (let i = 0; i < updates.length; i += BATCH_SIZE) {
              const chunk = updates.slice(i, i + BATCH_SIZE);
              const { data, error } = await supabaseAdmin.rpc("apply_ad_bookmark_count_deltas_batch", {
                p_ad_ids: chunk.map((u) => u.adId),
                p_deltas: chunk.map((u) => u.delta),
              });
              if (error) {
                throw error;
              }
              recordBookmarkDbSuccess();
              flushedCounts += typeof data === "number" ? data : chunk.length;
              await hdelCommittedFields(
                processingDeltasKey,
                chunk.map((u) => u.adId)
              );
            }
            let deltasDeleted = false;
            await redisConnection
              .del(processingDeltasKey)
              .then(() => {
                deltasDeleted = true;
              })
              .catch(() => {});
            if (deltasDeleted) {
              await (redisConnection as any).srem?.(deltasIndexKey, processingDeltasKey)?.catch?.(() => {});
            }
          } catch (dbErr) {
            recordBookmarkDbFailure(dbErr);
            console.error(`❌ DB error during bookmark count deltas flush (${deltaKey}), rolling back:`, dbErr);
            let deltasRestored = false;
            await redisConnection
              .eval(
                LUA_RESTORE_DELTAS_HASH,
                3,
                processingDeltasKey,
                deltaKey,
                deltasIndexKey
              )
              .then(() => {
                deltasRestored = true;
              })
              .catch(() => {});
            if (deltasRestored) {
              await (redisConnection as any).srem?.(deltasIndexKey, processingDeltasKey)?.catch?.(() => {});
            }
          } finally {
            for (const u of updates) {
              const rem = (l1InFlightDeltas.get(u.adId) || 0) - u.delta;
              if (rem === 0) l1InFlightDeltas.delete(u.adId);
              else l1InFlightDeltas.set(u.adId, rem);
            }
          }
        }
      }
    } catch (err) {
      console.error(`❌ Error flushing bookmark count deltas (${deltaKey}):`, err);
    }
  }

  // 2. Flush user `bookmarks_last_viewed_at` across legacy key + all REDIS_BUFFER_SHARDS shards
  for (const viewsKey of viewsKeys) {
    if (checkAbort()) break;
    if (!stateKeyMayExist(viewsKey)) continue;
    try {
      const viewsIndexKey = getProcessingIndexKey(viewsKey);
      const processingViewsKey = getProcessingBatchKey(viewsKey, batchId);
      const rawViewPairs = (await redisConnection.eval(
        LUA_RENAME_HASH_TO_PROCESSING,
        3,
        viewsKey,
        processingViewsKey,
        viewsIndexKey
      )) as string[];

      if (Array.isArray(rawViewPairs) && rawViewPairs.length > 0) {
        const updates: Array<{ email: string; ts: string }> = [];
        for (let i = 0; i < rawViewPairs.length; i += 2) {
          const email = String(rawViewPairs[i] || "").toLowerCase().trim();
          const tsRaw = String(rawViewPairs[i + 1] || "").trim();
          const ms = Date.parse(tsRaw);
          if (email && Number.isFinite(ms)) {
            updates.push({ email, ts: new Date(ms).toISOString() });
          }
        }
        updates.sort((a, b) => a.email.localeCompare(b.email));

        if (updates.length === 0) {
          let viewsDeleted = false;
          await redisConnection
            .del(processingViewsKey)
            .then(() => {
              viewsDeleted = true;
            })
            .catch(() => {});
          if (viewsDeleted) {
            await (redisConnection as any).srem?.(viewsIndexKey, processingViewsKey)?.catch?.(() => {});
          }
        } else {
          for (const u of updates) {
            const newer = pickNewerIso(l1InFlightLastViewed.get(u.email), u.ts);
            if (newer) l1InFlightLastViewed.set(u.email, newer);
          }

          try {
            const BATCH_SIZE = 500;
            for (let i = 0; i < updates.length; i += BATCH_SIZE) {
              const chunk = updates.slice(i, i + BATCH_SIZE);
              const { data, error } = await supabaseAdmin.rpc("flush_bookmark_last_viewed_batch", {
                p_emails: chunk.map((u) => u.email),
                p_viewed_at: chunk.map((u) => u.ts),
              });
              if (error) {
                throw error;
              }
              recordBookmarkDbSuccess();
              flushedViews += typeof data === "number" ? data : chunk.length;
              await hdelCommittedFields(
                processingViewsKey,
                chunk.map((u) => u.email)
              );
            }
            let viewsDeleted = false;
            await redisConnection
              .del(processingViewsKey)
              .then(() => {
                viewsDeleted = true;
              })
              .catch(() => {});
            if (viewsDeleted) {
              await (redisConnection as any).srem?.(viewsIndexKey, processingViewsKey)?.catch?.(() => {});
            }
          } catch (dbErr) {
            recordBookmarkDbFailure(dbErr);
            console.error(`❌ DB error during bookmark last_viewed flush (${viewsKey}), rolling back:`, dbErr);
            let viewsRestored = false;
            await redisConnection
              .eval(
                LUA_RESTORE_LAST_VIEWED_HASH,
                3,
                processingViewsKey,
                viewsKey,
                viewsIndexKey
              )
              .then(() => {
                viewsRestored = true;
              })
              .catch(() => {});
            if (viewsRestored) {
              await (redisConnection as any).srem?.(viewsIndexKey, processingViewsKey)?.catch?.(() => {});
            }
          } finally {
            for (const u of updates) {
              if (l1InFlightLastViewed.get(u.email) === u.ts) {
                l1InFlightLastViewed.delete(u.email);
              }
            }
          }
        }
      }
    } catch (err) {
      console.error(`❌ Error flushing bookmark last_viewed timestamps (${viewsKey}):`, err);
    }
  }

  // 3. Drain up to 5 chunks of 5,000 bookmark rows for deleted ads (`cleanup:deleted_bookmark_ads`)
  if (!checkAbort() && stateKeyMayExist(REDIS_KEY_DELETED_BOOKMARK_ADS)) {
  try {
    const candidateAdIds =
      typeof (redisConnection as any).srandmember === "function"
        ? ((await (redisConnection as any)
            .srandmember(REDIS_KEY_DELETED_BOOKMARK_ADS, 20)
            .catch(() => [])) as string[])
        : ((await (redisConnection as any)
            .smembers(REDIS_KEY_DELETED_BOOKMARK_ADS)
            .catch(() => [])) as string[]);

    if (Array.isArray(candidateAdIds) && candidateAdIds.length > 0) {
      let chunksRemaining = DELETED_AD_CLEANUP_MAX_CHUNKS_PER_RUN;
      for (const rawAdId of candidateAdIds) {
        if (checkAbort()) break;
        const adId = String(rawAdId || "").trim();
        if (!adId || chunksRemaining <= 0) break;

        while (chunksRemaining > 0) {
          if (checkAbort()) break;
          chunksRemaining--;
          const { data, error } = await supabaseAdmin.rpc("clear_ad_bookmarks_atomic", {
            p_ad_id: adId,
            p_batch_limit: DELETED_AD_CLEANUP_BATCH_LIMIT,
          });
          if (error) {
            recordBookmarkDbFailure(error);
            break;
          }
          recordBookmarkDbSuccess();
          const deleted = Math.max(0, Number((data as any)?.deleted ?? 0));
          const hasMore = Boolean((data as any)?.hasMore);
          cleanedBookmarkRows += deleted;
          if (!hasMore) {
            await redisConnection.srem(REDIS_KEY_DELETED_BOOKMARK_ADS, adId).catch(() => {});
            break;
          }
        }
      }
    }
  } catch (err) {
    console.error("❌ Error draining deleted ad bookmark cleanup set:", err);
  }
  }

  return { flushedCounts, flushedViews, cleanedBookmarkRows };
}

/**
 * Combined bookmark flusher for crons and self-healing orchestrator.
 */
export async function flushBookmarkBuffersToDB(options?: {
  shouldAbort?: () => boolean;
}): Promise<{
  flushedMessages: number;
  flushedCounts: number;
  flushedViews: number;
  cleanedBookmarkRows: number;
}> {
  const [msgRes, stateRes] = await Promise.all([
    flushBookmarkMessageQueueToDB(BOOKMARK_MSG_FLUSH_BATCH_SIZE, {
      shouldAbort: options?.shouldAbort,
    }).catch(() => ({ flushed: 0, skipped: 0 })),
    options?.shouldAbort?.()
      ? Promise.resolve({ flushedCounts: 0, flushedViews: 0, cleanedBookmarkRows: 0 })
      : flushBookmarkStateBuffersToDB({ shouldAbort: options?.shouldAbort }).catch(() => ({
          flushedCounts: 0,
          flushedViews: 0,
          cleanedBookmarkRows: 0,
        })),
  ]);

  return {
    flushedMessages: msgRes.flushed,
    flushedCounts: stateRes.flushedCounts,
    flushedViews: stateRes.flushedViews,
    cleanedBookmarkRows: stateRes.cleanedBookmarkRows,
  };
}
