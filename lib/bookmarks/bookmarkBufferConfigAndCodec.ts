// Hash-tagged keys keep each buffer/shard, its `:processing:*` batch key, `:processing_index` SET,
// cooldown key, and per-shard flush lock co-located in the exact same Redis Cluster slot.
export const REDIS_KEY_BOOKMARK_DELTAS = "buffer:{ad_bookmark_deltas}";
export const REDIS_KEY_BOOKMARK_LAST_VIEWED = "buffer:{bookmark_last_viewed}";
export const REDIS_KEY_BOOKMARK_MSG_QUEUE = "queue:{bm_legacy}:bookmark_messages";
export const REDIS_KEY_BOOKMARK_MSG_ACTIVE_SHARDS = "queue:{bm_meta}:active_shards";
export const REDIS_KEY_DELETED_BOOKMARK_ADS = "cleanup:deleted_bookmark_ads";

export const BOOKMARK_MSG_FULL_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
export const BOOKMARK_STATE_ORPHAN_SWEEP_INTERVAL_MS = 60_000;

export const BOOKMARK_MSG_SHARD_COUNT = 16;
export const BOOKMARK_MSG_SHARD_CAP = 100_000;
export const MAX_BOOKMARK_MSG_QUEUE_DEPTH = 1_600_000;
export const BOOKMARK_MSG_FLUSH_BATCH_SIZE = 1000;
export const BOOKMARK_MSG_MAX_BATCHES_PER_TICK = 25;
export const BOOKMARK_MSG_FLUSH_CONCURRENCY_DEFAULT = 6;
export const BOOKMARK_MSG_FLUSH_TIME_BUDGET_MS_DEFAULT = 8_000;
export const BOOKMARK_MSG_FLUSH_LOCK_TTL_MS = 30_000;
export const BOOKMARK_MSG_FLUSH_LOCK_RENEW_MS = 10_000;
export const BOOKMARK_MSG_BACKPRESSURE_WARN_RATIO = 0.75;
export const BOOKMARK_MSG_BACKPRESSURE_CRITICAL_RATIO = 0.9;
export const BOOKMARK_MSG_BUCKET_MS = 10_000;
export const BOOKMARK_MSG_PENDING_BUCKET_COUNT = 18; // 3m read-your-writes overlay across worker stalls

export type BookmarkMsgShardTarget = number | "legacy";

export const ALL_BOOKMARK_MSG_SHARDS: ReadonlyArray<BookmarkMsgShardTarget> = [
  ...Array.from({ length: BOOKMARK_MSG_SHARD_COUNT }, (_, i) => i),
  "legacy",
];

export const BOOKMARK_LAST_VIEWED_CACHE_PREFIX = "bookmark:last_viewed:";
export const BOOKMARK_MSG_PENDING_PREFIX = "bookmark:msg_pending:";
export const BOOKMARK_LAST_VIEWED_CACHE_TTL_SEC = 300;
export const BOOKMARK_MSG_PENDING_TTL_SEC =
  (BOOKMARK_MSG_BUCKET_MS / 1000) * BOOKMARK_MSG_PENDING_BUCKET_COUNT + 10; // 190s
export const BOOKMARK_MSG_DELETE_PIPELINE_CHUNK = 200;
export const BACKPRESSURE_LOG_THROTTLE_MS = 30_000;
export const DELETED_AD_CLEANUP_BATCH_LIMIT = 5000;
export const DELETED_AD_CLEANUP_MAX_CHUNKS_PER_RUN = 5;

export const LUA_CLEAR_BM_ACTIVE_SHARD_IF_GEN = `
  if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
    return redis.call('HDEL', KEYS[1], ARGV[1])
  end
  return 0
`;

export const RELEASE_SHARD_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export const RENEW_SHARD_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

export interface BookmarkMsgShardMetrics {
  shard: BookmarkMsgShardTarget;
  shardKey: string;
  depth: number;
  orphanIndexCount: number;
}

export interface BookmarkMsgQueueMetrics {
  shards: BookmarkMsgShardMetrics[];
  activeShards: BookmarkMsgShardTarget[];
  totalDepth: number;
  maxUtilizationPct: number;
  anyBackpressure: boolean;
  usedFallback: boolean;
  redisOffline?: boolean;
}

export interface BookmarkMsgShardFlushResult {
  flushed: number;
  skipped: number;
  batches: number;
  remainingDepth: number;
  hasMore: boolean;
  dbError: boolean;
  circuitOpen: boolean;
  skippedLock: boolean;
  lockLost?: boolean;
}

export interface QueuedBookmarkMessage {
  adId: string;
  advertiserEmail: string;
  message: string;
  sentAt: string;
}

function parseBoundedIntEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

/**
 * Bounded parallel shard drain concurrency (default 6, range 1..16).
 */
export function getBookmarkMsgFlushConcurrency(raw?: string | undefined): number {
  return parseBoundedIntEnv(
    raw !== undefined ? raw : process.env.BOOKMARK_MSG_FLUSH_CONCURRENCY,
    BOOKMARK_MSG_FLUSH_CONCURRENCY_DEFAULT,
    1,
    BOOKMARK_MSG_SHARD_COUNT
  );
}

/**
 * Max batches drained per shard in a single flush cycle (default 25, range 1..100).
 */
export function getBookmarkMsgMaxBatchesPerTick(raw?: string | undefined): number {
  return parseBoundedIntEnv(
    raw !== undefined ? raw : process.env.BOOKMARK_MSG_MAX_BATCHES_PER_TICK,
    BOOKMARK_MSG_MAX_BATCHES_PER_TICK,
    1,
    100
  );
}

/**
 * Per-shard flush time budget in ms (default 8000ms, range 1000..20000ms).
 */
export function getBookmarkMsgFlushTimeBudgetMs(raw?: string | undefined): number {
  return parseBoundedIntEnv(
    raw !== undefined ? raw : process.env.BOOKMARK_MSG_FLUSH_TIME_BUDGET_MS,
    BOOKMARK_MSG_FLUSH_TIME_BUDGET_MS_DEFAULT,
    1_000,
    20_000
  );
}

/**
 * Lock TTL guaranteed to outlive at least 2x the shard time budget + safety buffer.
 */
export function getBookmarkMsgFlushLockTTLMs(timeBudgetMs?: number): number {
  const budget = Math.max(1_000, Number(timeBudgetMs ?? getBookmarkMsgFlushTimeBudgetMs()));
  return Math.max(BOOKMARK_MSG_FLUSH_LOCK_TTL_MS, budget * 2 + 5_000);
}

/**
 * Returns the Redis Cluster hash-tagged distributed lock key for a bookmark message shard.
 */
export function getBookmarkMsgFlushLockKey(shard: BookmarkMsgShardTarget): string {
  if (shard === "legacy") {
    return "lock:{bm_legacy}:bm_msg_flush:legacy";
  }
  return `lock:{bm_s${shard}}:bm_msg_flush:s${shard}`;
}

export function getBookmarkMsgTargetListKey(shard: BookmarkMsgShardTarget): string {
  return shard === "legacy" ? REDIS_KEY_BOOKMARK_MSG_QUEUE : getBookmarkMsgShardKey(shard);
}

export function generateLockOwnerToken(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {}
  return `${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
}

/**
 * Deterministic 32-bit FNV-1a shard index (0..15) for a campaign ad ID.
 */
export function getBookmarkMsgShard(adId: string): number {
  const input = String(adId || "").trim().toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % BOOKMARK_MSG_SHARD_COUNT;
}

export function getBookmarkMsgShardKey(shard: number): string {
  return `queue:{bm_s${shard}}:bookmark_messages:${shard}`;
}

export function getBookmarkMsgCooldownKey(adId: string): string {
  const cleanAdId = String(adId || "").trim();
  const shard = getBookmarkMsgShard(cleanAdId);
  return `bookmark:{bm_s${shard}}:msg_cd:${cleanAdId}`;
}

export function getPendingBookmarkMsgBucketKey(nowMs = Date.now()): string {
  return `pending:bm_msg:${Math.floor(nowMs / BOOKMARK_MSG_BUCKET_MS)}`;
}

export function sanitizeMessageField(message: string): string {
  return String(message || "")
    .replace(/[\r\n|]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function parseEpochOrNowMs(sentAt?: string): number {
  const parsed = sentAt ? Date.parse(sentAt) : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/**
 * Packs a queued bookmark message into compact pipe-delimited `v1` format.
 */
export function packBookmarkQueueEntry(payload: QueuedBookmarkMessage): string {
  const adId = String(payload?.adId || "")
    .trim()
    .replace(/[\r\n|]+/g, "");
  const emailLower = String(payload?.advertiserEmail || "")
    .toLowerCase()
    .trim()
    .replace(/[\r\n|]+/g, "");
  const epochSec = Math.floor(parseEpochOrNowMs(payload?.sentAt) / 1000);
  const sanitizedMsg = sanitizeMessageField(payload?.message || "");
  return `v1|${adId}|${emailLower}|${epochSec}|${sanitizedMsg}`;
}

/**
 * Unpacks both compact `v1|...` queue entries and legacy JSON objects seamlessly.
 */
export function unpackBookmarkQueueEntry(raw: string): QueuedBookmarkMessage | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("v1|")) {
    const parts = trimmed.split("|");
    if (parts.length < 5) return null;
    const adId = parts[1].trim();
    const advertiserEmail = parts[2].toLowerCase().trim();
    const epochSec = Number(parts[3]);
    const message = parts.slice(4).join("|").trim();
    if (!adId || !advertiserEmail || !message || !Number.isFinite(epochSec) || epochSec <= 0) {
      return null;
    }
    return {
      adId,
      advertiserEmail,
      message,
      sentAt: new Date(epochSec * 1000).toISOString(),
    };
  }

  try {
    const obj = JSON.parse(trimmed);
    const adId = String(obj?.adId || "").trim();
    const advertiserEmail = String(obj?.advertiserEmail || "").toLowerCase().trim();
    const message = String(obj?.message || "").trim();
    const sentAtRaw = obj?.sentAt ? Date.parse(String(obj.sentAt)) : NaN;
    const sentAt = Number.isFinite(sentAtRaw)
      ? new Date(sentAtRaw).toISOString()
      : new Date().toISOString();

    if (!adId || !advertiserEmail || !message) {
      return null;
    }
    return { adId, advertiserEmail, message, sentAt };
  } catch {
    return null;
  }
}

// Single-slot atomic cooldown + shard cap check + enqueue (`KEYS[1]` = cooldown, `KEYS[2]` = shard list;
// both carry `{bm_s<shard>}` for Redis Cluster CROSSSLOT safety).
export const LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG = `
  local existingCd = redis.call('GET', KEYS[1])
  if existingCd and existingCd ~= '' then
    return {'COOLDOWN', existingCd}
  end
  local depth = redis.call('LLEN', KEYS[2])
  local cap = tonumber(ARGV[3]) or 100000
  if depth >= cap then
    return {'QUEUE_FULL', tostring(depth)}
  end
  local ok = redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]) or 86400, 'NX')
  if not ok then
    local raceCd = redis.call('GET', KEYS[1])
    if raceCd and raceCd ~= '' then
      return {'COOLDOWN', raceCd}
    end
    return {'COOLDOWN', ARGV[1]}
  end
  local newDepth = redis.call('RPUSH', KEYS[2], ARGV[4])
  return {'OK', tostring(newDepth)}
`;

// Two-Phase Lua Scripts (single-slot via `{hash_tag}`, maintaining `:processing_index` SET via optional KEYS[3])
export const LUA_RENAME_HASH_TO_PROCESSING = `
  local exists = redis.call('EXISTS', KEYS[1])
  if exists == 1 then
    redis.call('RENAME', KEYS[1], KEYS[2])
    if KEYS[3] and KEYS[3] ~= '' then
      redis.call('SADD', KEYS[3], KEYS[2])
    end
    return redis.call('HGETALL', KEYS[2])
  end
  return {}
`;

export const LUA_RESTORE_DELTAS_HASH = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      redis.call('HINCRBY', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return true
`;

export const LUA_RESTORE_LAST_VIEWED_HASH = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      local field = inFlight[i]
      local oldTs = inFlight[i+1]
      local curTs = redis.call('HGET', KEYS[2], field)
      if (not curTs) or (oldTs > curTs) then
        redis.call('HSET', KEYS[2], field, oldTs)
      end
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return true
`;

export const LUA_POP_MSG_BATCH_TO_PROCESSING = `
  local n = tonumber(ARGV[1]) or 1000
  if n <= 0 then return {} end
  local items = redis.call('LRANGE', KEYS[1], 0, n - 1)
  if #items == 0 then
    return {}
  end
  for i = 1, #items do
    redis.call('RPUSH', KEYS[2], items[i])
  end
  redis.call('LTRIM', KEYS[1], #items, -1)
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SADD', KEYS[3], KEYS[2])
  end
  return items
`;

export const LUA_RESTORE_MSG_PROCESSING_LIST = `
  local items = redis.call('LRANGE', KEYS[1], 0, -1)
  if #items > 0 then
    for i = #items, 1, -1 do
      redis.call('LPUSH', KEYS[2], items[i])
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return true
`;
