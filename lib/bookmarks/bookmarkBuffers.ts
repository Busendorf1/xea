import redisConnection, * as redisModule from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { recoverOrphanedProcessingKeys } from "@/lib/ads/impressionFlushWorker";
import { recordBookmarkDbFailure, recordBookmarkDbSuccess } from "./bookmarkCostGuard";

export const REDIS_KEY_BOOKMARK_DELTAS = "buffer:ad_bookmark_deltas";
export const REDIS_KEY_BOOKMARK_LAST_VIEWED = "buffer:bookmark_last_viewed";
export const REDIS_KEY_BOOKMARK_MSG_QUEUE = "queue:bookmark_messages";
export const REDIS_KEY_DELETED_BOOKMARK_ADS = "cleanup:deleted_bookmark_ads";

export const BOOKMARK_MSG_SHARD_COUNT = 16;
export const BOOKMARK_MSG_SHARD_CAP = 100_000;
export const MAX_BOOKMARK_MSG_QUEUE_DEPTH = 1_600_000;
export const BOOKMARK_MSG_FLUSH_BATCH_SIZE = 1000;
export const BOOKMARK_MSG_MAX_BATCHES_PER_TICK = 10;
export const BOOKMARK_MSG_BUCKET_MS = 10_000;
export const BOOKMARK_MSG_PENDING_BUCKET_COUNT = 18; // 3m read-your-writes overlay across worker stalls

const BOOKMARK_LAST_VIEWED_CACHE_PREFIX = "bookmark:last_viewed:";
const BOOKMARK_MSG_PENDING_PREFIX = "bookmark:msg_pending:";
const BOOKMARK_MSG_COOLDOWN_PREFIX = "bookmark:msg_cd:";
const BOOKMARK_LAST_VIEWED_CACHE_TTL_SEC = 300;
const BOOKMARK_MSG_PENDING_TTL_SEC =
  (BOOKMARK_MSG_BUCKET_MS / 1000) * BOOKMARK_MSG_PENDING_BUCKET_COUNT + 10; // 190s
const BOOKMARK_MSG_FLUSH_TIME_BUDGET_MS = 4500;
const DELETED_AD_CLEANUP_BATCH_LIMIT = 5000;
const DELETED_AD_CLEANUP_MAX_CHUNKS_PER_RUN = 5;

export interface QueuedBookmarkMessage {
  adId: string;
  advertiserEmail: string;
  message: string;
  sentAt: string;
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
  return `${REDIS_KEY_BOOKMARK_MSG_QUEUE}:${shard}`;
}

export function getPendingBookmarkMsgBucketKey(nowMs = Date.now()): string {
  return `pending:bm_msg:${Math.floor(nowMs / BOOKMARK_MSG_BUCKET_MS)}`;
}

function sanitizeMessageField(message: string): string {
  return String(message || "")
    .replace(/[\r\n|]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function parseEpochOrNowMs(sentAt?: string): number {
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

// Single-call atomic cooldown + shard cap check + enqueue + pending bucket + cache invalidation
export const LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG = `
  local existingCd = redis.call('GET', KEYS[1])
  if existingCd then
    return {'COOLDOWN', existingCd}
  end
  local depth = redis.call('LLEN', KEYS[2])
  local cap = tonumber(ARGV[3]) or 100000
  if depth >= cap then
    return {'QUEUE_FULL', tostring(depth)}
  end
  redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]) or 86400)
  local newDepth = redis.call('RPUSH', KEYS[2], ARGV[4])
  redis.call('HSET', KEYS[3], ARGV[5], ARGV[6])
  redis.call('EXPIRE', KEYS[3], tonumber(ARGV[7]) or 190)
  redis.call('DEL', KEYS[4], KEYS[5])
  return {'OK', tostring(newDepth)}
`;

// Two-Phase Lua Scripts
const LUA_RENAME_HASH_TO_PROCESSING = `
  local exists = redis.call('EXISTS', KEYS[1])
  if exists == 1 then
    redis.call('RENAME', KEYS[1], KEYS[2])
    return redis.call('HGETALL', KEYS[2])
  end
  return {}
`;

const LUA_RESTORE_DELTAS_HASH = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      redis.call('HINCRBY', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
    end
    redis.call('DEL', KEYS[1])
  end
  return true
`;

const LUA_RESTORE_LAST_VIEWED_HASH = `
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
  return true
`;

const LUA_POP_MSG_BATCH_TO_PROCESSING = `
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
  return items
`;

const LUA_RESTORE_MSG_PROCESSING_LIST = `
  local items = redis.call('LRANGE', KEYS[1], 0, -1)
  if #items > 0 then
    for i = #items, 1, -1 do
      redis.call('LPUSH', KEYS[2], items[i])
    end
    redis.call('DEL', KEYS[1])
  end
  return true
`;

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
 * Buffers an ad bookmark_count delta (+1 or -1) in Redis write-behind hash.
 */
export async function bufferAdBookmarkCountDelta(adId: string, delta: 1 | -1): Promise<boolean> {
  const cleanAdId = String(adId || "").trim();
  if (!cleanAdId || (delta !== 1 && delta !== -1)) return false;
  if (!isRedisAvailable()) return false;

  try {
    await redisConnection.hincrby(REDIS_KEY_BOOKMARK_DELTAS, cleanAdId, delta);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads un-flushed Redis + in-flight bookmark_count deltas for a batch of ad IDs.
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
      const vals = await redisConnection.hmget(REDIS_KEY_BOOKMARK_DELTAS, ...cleanIds);
      if (Array.isArray(vals)) {
        for (let i = 0; i < cleanIds.length; i++) {
          const parsed = vals[i] !== null && vals[i] !== undefined ? parseInt(String(vals[i]), 10) : 0;
          if (Number.isFinite(parsed) && parsed !== 0) {
            const id = cleanIds[i];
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
 * Buffers a user's `bookmarks_last_viewed_at` timestamp in Redis (write-behind hash + 5m read cache).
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
    await Promise.all([
      redisConnection.hset(REDIS_KEY_BOOKMARK_LAST_VIEWED, email, ts),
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
 * Returns the newest buffered `bookmarks_last_viewed_at` ISO timestamp for a user, if any.
 */
export async function getBufferedBookmarkLastViewed(emailLower: string): Promise<string | null> {
  const email = String(emailLower || "").toLowerCase().trim();
  if (!email) return null;

  let best = pickNewerIso(l1InFlightLastViewed.get(email), null);

  if (isRedisAvailable()) {
    try {
      const [cachedTs, hashTs] = await Promise.all([
        redisConnection.get(`${BOOKMARK_LAST_VIEWED_CACHE_PREFIX}${email}`).catch(() => null),
        redisConnection.hget(REDIS_KEY_BOOKMARK_LAST_VIEWED, email).catch(() => null),
      ]);
      best = pickNewerIso(best, cachedTs);
      best = pickNewerIso(best, hashTs);
    } catch {}
  }

  return best;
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

  const cdKey = `${BOOKMARK_MSG_COOLDOWN_PREFIX}${adId}`;
  const shardKey = getBookmarkMsgShardKey(getBookmarkMsgShard(adId));
  const bucketKey = getPendingBookmarkMsgBucketKey(sentAtMs);
  const detailKey = `ad:detail:${adId}`;
  const campaignsKey = `user:campaigns:${advertiserEmail}`;
  const packed = packBookmarkQueueEntry({ adId, advertiserEmail, message: sanitizedMsg, sentAt });
  const pendingVal = `${epochSec}|${sanitizedMsg}`;

  if (typeof (redisConnection as any).eval === "function") {
    try {
      const evalRes = (await (redisConnection as any).eval(
        LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG,
        5,
        cdKey,
        shardKey,
        bucketKey,
        detailKey,
        campaignsKey,
        nextAllowedAt,
        "86400",
        String(BOOKMARK_MSG_SHARD_CAP),
        packed,
        adId,
        pendingVal,
        String(BOOKMARK_MSG_PENDING_TTL_SEC)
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
          return { ok: false, reason: "queue_full" };
        }
        if (evalRes[0] === "OK") {
          const queueDepth = Math.max(1, Number(evalRes[1] || 1));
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

    const sideEffects: Promise<unknown>[] = [redisConnection.del(detailKey, campaignsKey)];
    if (typeof (redisConnection as any).hset === "function") {
      sideEffects.push((redisConnection as any).hset(bucketKey, adId, pendingVal));
    }
    if (typeof (redisConnection as any).expire === "function") {
      sideEffects.push((redisConnection as any).expire(bucketKey, BOOKMARK_MSG_PENDING_TTL_SEC));
    }
    await Promise.allSettled(sideEffects);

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

  const shardKey = getBookmarkMsgShardKey(getBookmarkMsgShard(normalized.adId));
  const bucketKey = getPendingBookmarkMsgBucketKey(sentAtMs);
  const packed = packBookmarkQueueEntry(normalized);
  const epochSec = Math.floor(sentAtMs / 1000);
  const pendingVal = `${epochSec}|${normalized.message}`;

  try {
    const depth = Number((await redisConnection.llen(shardKey)) || 0);
    if (depth >= BOOKMARK_MSG_SHARD_CAP) {
      return { ok: false, reason: "queue_full" };
    }

    await redisConnection.rpush(shardKey, packed);

    const sideEffects: Promise<unknown>[] = [
      redisConnection.del(`ad:detail:${normalized.adId}`),
    ];
    if (typeof (redisConnection as any).hset === "function") {
      sideEffects.push((redisConnection as any).hset(bucketKey, normalized.adId, pendingVal));
    }
    if (typeof (redisConnection as any).expire === "function") {
      sideEffects.push((redisConnection as any).expire(bucketKey, BOOKMARK_MSG_PENDING_TTL_SEC));
    }
    await Promise.allSettled(sideEffects);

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
  adIds: string[]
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
 * Two-phase continuous shard flusher for `queue:bookmark_messages:<shard>` (or `"legacy"`)
 * -> `flush_bookmark_messages_batch`. Drains up to `maxBatches` or `4500ms` per tick.
 */
export async function flushBookmarkMessageShardToDB(
  shard: number | "legacy",
  maxBatchSize = BOOKMARK_MSG_FLUSH_BATCH_SIZE,
  maxBatches = BOOKMARK_MSG_MAX_BATCHES_PER_TICK
): Promise<{ flushed: number; skipped: number; batches: number }> {
  if (!isRedisAvailable()) {
    return { flushed: 0, skipped: 0, batches: 0 };
  }

  const listKey = shard === "legacy" ? REDIS_KEY_BOOKMARK_MSG_QUEUE : getBookmarkMsgShardKey(shard);
  const batchSize = Math.max(
    1,
    Math.min(5000, Math.floor(maxBatchSize || BOOKMARK_MSG_FLUSH_BATCH_SIZE))
  );
  const maxLoops = Math.max(1, Math.floor(maxBatches || BOOKMARK_MSG_MAX_BATCHES_PER_TICK));
  const startedAtMs = Date.now();

  let totalFlushed = 0;
  let totalSkipped = 0;
  let batches = 0;

  try {
    await recoverOrphanedProcessingKeys(listKey, LUA_RESTORE_MSG_PROCESSING_LIST);

    for (let loop = 0; loop < maxLoops; loop++) {
      if (loop > 0 && Date.now() - startedAtMs >= BOOKMARK_MSG_FLUSH_TIME_BUDGET_MS) {
        break;
      }

      const batchId = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const processingKey = `${listKey}:processing:${batchId}`;

      const rawItems = (await redisConnection.eval(
        LUA_POP_MSG_BATCH_TO_PROCESSING,
        2,
        listKey,
        processingKey,
        batchSize
      )) as string[];

      if (!Array.isArray(rawItems) || rawItems.length === 0) {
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
        await redisConnection.del(processingKey).catch(() => {});
        totalSkipped += parseSkipped;
        if (rawItems.length < batchSize) break;
        continue;
      }

      for (const msg of parsedMessages) {
        l1InFlightMessages.set(msg.adId, { message: msg.message, sentAt: msg.sentAt });
      }

      let dbFailed = false;
      try {
        const { data, error } = await supabaseAdmin.rpc("flush_bookmark_messages_batch", {
          p_ad_ids: parsedMessages.map((m) => m.adId),
          p_advertiser_emails: parsedMessages.map((m) => m.advertiserEmail),
          p_messages: parsedMessages.map((m) => m.message),
          p_sent_ats: parsedMessages.map((m) => m.sentAt),
        });

        if (error) {
          dbFailed = true;
          recordBookmarkDbFailure(error);
          console.error(
            `❌ DB error during bookmark message shard ${shard} flush, restoring batch:`,
            error
          );
          await redisConnection
            .eval(LUA_RESTORE_MSG_PROCESSING_LIST, 2, processingKey, listKey)
            .catch(() => {});
        } else {
          recordBookmarkDbSuccess();
          await redisConnection.del(processingKey).catch(() => {});

          const uniqueAdIds = Array.from(new Set(parsedMessages.map((m) => m.adId)));
          if (uniqueAdIds.length > 0 && isRedisAvailable()) {
            await redisConnection
              .del(...uniqueAdIds.map((id) => `ad:detail:${id}`))
              .catch(() => {});
          }

          const inserted = Math.max(0, Number((data as any)?.inserted ?? 0));
          const rpcSkipped = Math.max(0, Number((data as any)?.skipped ?? 0));
          totalFlushed += inserted;
          totalSkipped += parseSkipped + rpcSkipped;
        }
      } catch (transportErr) {
        dbFailed = true;
        recordBookmarkDbFailure(transportErr);
        console.error(
          `❌ Transport error during bookmark message shard ${shard} flush, restoring batch:`,
          transportErr
        );
        await redisConnection
          .eval(LUA_RESTORE_MSG_PROCESSING_LIST, 2, processingKey, listKey)
          .catch(() => {});
      } finally {
        for (const msg of parsedMessages) {
          l1InFlightMessages.delete(msg.adId);
        }
      }

      if (dbFailed || rawItems.length < batchSize) {
        break;
      }
    }
  } catch (err) {
    console.error(`❌ Error in flushBookmarkMessageShardToDB(${shard}):`, err);
  }

  return { flushed: totalFlushed, skipped: totalSkipped, batches };
}

/**
 * Drains all 16 bookmark message shards (`0..15`) plus the legacy unsharded list.
 */
export async function flushBookmarkMessageQueueToDB(
  maxBatchSize = BOOKMARK_MSG_FLUSH_BATCH_SIZE
): Promise<{ flushed: number; skipped: number }> {
  if (!isRedisAvailable()) {
    return { flushed: 0, skipped: 0 };
  }

  const targets: Array<number | "legacy"> = [
    ...Array.from({ length: BOOKMARK_MSG_SHARD_COUNT }, (_, i) => i),
    "legacy",
  ];

  let flushed = 0;
  let skipped = 0;
  let cursor = 0;
  const concurrency = 4;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < targets.length) {
        const target = targets[cursor++];
        const res = await flushBookmarkMessageShardToDB(target, maxBatchSize).catch(() => ({
          flushed: 0,
          skipped: 0,
          batches: 0,
        }));
        flushed += res.flushed;
        skipped += res.skipped;
      }
    })
  );

  return { flushed, skipped };
}

/**
 * Two-phase flusher for bookmark count deltas, last_viewed timestamps, and async deleted-ad cleanup.
 */
export async function flushBookmarkStateBuffersToDB(): Promise<{
  flushedCounts: number;
  flushedViews: number;
  cleanedBookmarkRows: number;
}> {
  if (!isRedisAvailable()) {
    return { flushedCounts: 0, flushedViews: 0, cleanedBookmarkRows: 0 };
  }

  let flushedCounts = 0;
  let flushedViews = 0;
  let cleanedBookmarkRows = 0;
  const batchId = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

  // 1. Flush bookmark count deltas (`buffer:ad_bookmark_deltas`)
  try {
    await recoverOrphanedProcessingKeys(REDIS_KEY_BOOKMARK_DELTAS, LUA_RESTORE_DELTAS_HASH);
    const processingDeltasKey = `${REDIS_KEY_BOOKMARK_DELTAS}:processing:${batchId}`;
    const rawDeltaPairs = (await redisConnection.eval(
      LUA_RENAME_HASH_TO_PROCESSING,
      2,
      REDIS_KEY_BOOKMARK_DELTAS,
      processingDeltasKey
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
          await redisConnection.del(processingDeltasKey).catch(() => {});
        } catch (dbErr) {
          recordBookmarkDbFailure(dbErr);
          console.error("❌ DB error during bookmark count deltas flush, rolling back:", dbErr);
          await redisConnection
            .eval(LUA_RESTORE_DELTAS_HASH, 2, processingDeltasKey, REDIS_KEY_BOOKMARK_DELTAS)
            .catch(() => {});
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
    console.error("❌ Error flushing bookmark count deltas:", err);
  }

  // 2. Flush user `bookmarks_last_viewed_at` (`buffer:bookmark_last_viewed`)
  try {
    await recoverOrphanedProcessingKeys(
      REDIS_KEY_BOOKMARK_LAST_VIEWED,
      LUA_RESTORE_LAST_VIEWED_HASH
    );
    const processingViewsKey = `${REDIS_KEY_BOOKMARK_LAST_VIEWED}:processing:${batchId}`;
    const rawViewPairs = (await redisConnection.eval(
      LUA_RENAME_HASH_TO_PROCESSING,
      2,
      REDIS_KEY_BOOKMARK_LAST_VIEWED,
      processingViewsKey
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
        await redisConnection.del(processingViewsKey).catch(() => {});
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
          await redisConnection.del(processingViewsKey).catch(() => {});
        } catch (dbErr) {
          recordBookmarkDbFailure(dbErr);
          console.error("❌ DB error during bookmark last_viewed flush, rolling back:", dbErr);
          await redisConnection
            .eval(
              LUA_RESTORE_LAST_VIEWED_HASH,
              2,
              processingViewsKey,
              REDIS_KEY_BOOKMARK_LAST_VIEWED
            )
            .catch(() => {});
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
    console.error("❌ Error flushing bookmark last_viewed timestamps:", err);
  }

  // 3. Drain up to 5 chunks of 5,000 bookmark rows for deleted ads (`cleanup:deleted_bookmark_ads`)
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
        const adId = String(rawAdId || "").trim();
        if (!adId || chunksRemaining <= 0) break;

        while (chunksRemaining > 0) {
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

  return { flushedCounts, flushedViews, cleanedBookmarkRows };
}

/**
 * Combined bookmark flusher for crons and self-healing orchestrator.
 */
export async function flushBookmarkBuffersToDB(): Promise<{
  flushedMessages: number;
  flushedCounts: number;
  flushedViews: number;
  cleanedBookmarkRows: number;
}> {
  const [msgRes, stateRes] = await Promise.all([
    flushBookmarkMessageQueueToDB().catch(() => ({ flushed: 0, skipped: 0 })),
    flushBookmarkStateBuffersToDB().catch(() => ({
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
