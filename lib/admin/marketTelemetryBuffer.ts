import crypto from "crypto";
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
  type ViewerGeo,
  analyzeGeoPipelineTail,
  getGeoPipelinePlan,
  queueGeoCommandsOnPipe,
} from "@/lib/ads/geoDistribution";
import { scheduleAdGeoPatch } from "@/lib/ads/adGeoBuffer";

// Hash-tagged keys keep each telemetry buffer, its `:processing:*` batch hash, and `:processing_index` SET co-located.
const REDIS_KEY_CTA_CLICKS = "buffer:{admin_ad_cta_clicks}";
const REDIS_KEY_USER_CTA_CLICKS_PENDING = "buffer:user_cta_clicks_pending";
const REDIS_KEY_IMP_FOCUS = "buffer:{admin_imp_focus}";
const REDIS_KEY_IMP_EARNED = "buffer:{admin_imp_earned}";
const REDIS_KEY_IMP_VIEWS = "buffer:{admin_imp_views}";
const REDIS_KEY_IMP_RETAINED = "buffer:{admin_imp_retained}";

const BATCH_CHUNK_SIZE = 500;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const TELEMETRY_ORPHAN_SWEEP_INTERVAL_MS = 60_000;
const lastTelemetryOrphanSweepByKey = new Map<string, number>();

export function resetMarketTelemetryOrphanSweepStateForTest(): void {
  lastTelemetryOrphanSweepByKey.clear();
}

const LUA_RESTORE_EXCEPT_FIELDS_INT = `
  local skip = {}
  for i = 1, #ARGV do
    skip[ARGV[i]] = true
  end
  local inFlight = redis.call('HGETALL', KEYS[1])
  local restored = 0
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      local field = inFlight[i]
      if not skip[field] then
        redis.call('HINCRBY', KEYS[2], field, tonumber(inFlight[i+1]))
        restored = restored + 1
      end
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return restored
`;

const LUA_RESTORE_EXCEPT_FIELDS_FLOAT = `
  local skip = {}
  for i = 1, #ARGV do
    skip[ARGV[i]] = true
  end
  local inFlight = redis.call('HGETALL', KEYS[1])
  local restored = 0
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      local field = inFlight[i]
      if not skip[field] then
        redis.call('HINCRBYFLOAT', KEYS[2], field, tonumber(inFlight[i+1]))
        restored = restored + 1
      end
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return restored
`;

async function maybeRecoverTelemetryOrphans(
  baseKey: string,
  restoreScript: string
): Promise<number> {
  const now = Date.now();
  const lastAt = lastTelemetryOrphanSweepByKey.get(baseKey);
  if (lastAt !== undefined && now >= lastAt && now - lastAt < TELEMETRY_ORPHAN_SWEEP_INTERVAL_MS) {
    return 0;
  }
  lastTelemetryOrphanSweepByKey.set(baseKey, now);
  return recoverOrphanedProcessingKeys(baseKey, restoreScript).catch(() => 0);
}

async function probeExistingTelemetryKeys(keys: string[]): Promise<Set<string> | null> {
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

const LUA_RENAME_HASH_TO_PROCESSING = `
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

const LUA_RESTORE_INT_HASH = `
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

const LUA_RESTORE_FLOAT_HASH = `
  local inFlight = redis.call('HGETALL', KEYS[1])
  if #inFlight > 0 then
    for i = 1, #inFlight, 2 do
      redis.call('HINCRBYFLOAT', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
    end
    redis.call('DEL', KEYS[1])
  end
  if KEYS[3] and KEYS[3] ~= '' then
    redis.call('SREM', KEYS[3], KEYS[1])
  end
  return true
`;

const LUA_DECREMENT_PENDING_USER_HASH = `
  local key = KEYS[1]
  local remaining = {}
  for i = 1, #ARGV, 2 do
    local field = ARGV[i]
    local dec = tonumber(ARGV[i+1]) or 0
    if dec > 0 then
      local cur = tonumber(redis.call('HGET', key, field) or '0')
      if cur > 0 then
        if cur <= dec then
          redis.call('HDEL', key, field)
          local left = dec - cur
          if left > 0 then
            table.insert(remaining, field)
            table.insert(remaining, tostring(left))
          end
        else
          redis.call('HSET', key, field, cur - dec)
        end
      else
        table.insert(remaining, field)
        table.insert(remaining, tostring(dec))
      end
    end
  end
  return remaining
`;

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
  return Boolean(redisConnection && redisConnection.status === "ready");
}

function pairsArrayToObject(raw: unknown): Record<string, string> {
  if (!Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (let i = 0; i < raw.length - 1; i += 2) {
    const k = String(raw[i] ?? "");
    const v = String(raw[i + 1] ?? "");
    if (k) out[k] = v;
  }
  return out;
}

function isMissingRpcError(error: any): boolean {
  if (!error) return false;
  const code = String(error.code || "");
  const msg = String(error.message || "").toLowerCase();
  return code === "42883" || code === "PGRST202" || msg.includes("does not exist") || msg.includes("could not find the function");
}

function buildCtaClickBatchEventId(
  batchScope: string,
  adId: string,
  userEmail: string,
  clickType: string,
  delta: number
): string {
  const hash = crypto
    .createHash("sha256")
    .update(`${batchScope}|${adId}|${userEmail.toLowerCase().trim()}|${clickType}|${delta}`)
    .digest("hex")
    .slice(0, 32);
  return `cta_${hash}`;
}

function emitCtaClicksToClickHouse(
  events: Array<{
    event_id: string;
    ad_id: string;
    user_email: string;
    click_type: string;
    click_delta: number;
  }>
): void {
  if (events.length === 0) return;
  import("@/lib/clickhouse")
    .then((ch) =>
      typeof ch.streamCtaClicksToClickHouse === "function"
        ? ch.streamCtaClicksToClickHouse(events)
        : false
    )
    .catch(() => {});
}

/**
 * Buffers per-user CTA click telemetry in Redis (`HINCRBY`) for 500M+ write-behind flushing,
 * falling back directly to `record_ad_cta_click_atomic` when Redis is unavailable.
 */
export async function bufferAdCtaClick(
  adId: string,
  userEmail: string,
  clickType: string,
  options?: {
    viewerGeo?: ViewerGeo | null;
    onGeoCommitted?: () => void;
  }
): Promise<void> {
  const cleanAdId = String(adId || "").trim();
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  const cleanType = String(clickType || "product_cta").trim().toLowerCase() || "product_cta";
  if (!UUID_RE.test(cleanAdId) || !cleanEmail) return;

  const ctaField = `${cleanAdId}|${cleanEmail}|${cleanType}`;
  const ctaKey = resolveBufferShardKey(REDIS_KEY_CTA_CLICKS, ctaField);
  const pendingUserKey = resolveBufferShardKey(REDIS_KEY_USER_CTA_CLICKS_PENDING, cleanEmail);
  const viewerGeo = options?.viewerGeo ?? null;

  if (isRedisAvailable() && typeof (redisConnection as any)?.hincrby === "function") {
    try {
      if (typeof (redisConnection as any)?.pipeline === "function") {
        const pipe = redisConnection.pipeline();
        pipe.hincrby(ctaKey, ctaField, 1);
        pipe.hincrby(pendingUserKey, cleanEmail, 1);
        const geoPlan = viewerGeo
          ? getGeoPipelinePlan(cleanAdId, viewerGeo, "click", 1)
          : null;
        let queuedGeo = false;
        if (viewerGeo && geoPlan) {
          try {
            queuedGeo = queueGeoCommandsOnPipe(pipe, cleanAdId, viewerGeo, "click", 1);
          } catch {}
        }
        const pipeRes = await pipe.exec();
        if (queuedGeo && geoPlan && viewerGeo && Array.isArray(pipeRes) && pipeRes.length >= 2) {
          const geoTail =
            pipeRes.length > 2 ? pipeRes.slice(2, 2 + geoPlan.cmdCount) : [];
          const geoCheck = analyzeGeoPipelineTail(geoPlan, geoTail);
          if (geoCheck.allCommitted) {
            options?.onGeoCommitted?.();
          } else if (geoCheck.succeeded.country || geoCheck.succeeded.region) {
            scheduleAdGeoPatch(cleanAdId, viewerGeo, "click", {
              country: geoCheck.missing.country,
              region: geoCheck.missing.region,
              dirty: geoCheck.missing.dirty,
              delta: 1,
            });
            options?.onGeoCommitted?.();
          }
        }
        return;
      }
      await redisConnection.hincrby(ctaKey, ctaField, 1);
      await redisConnection.hincrby(pendingUserKey, cleanEmail, 1).catch(() => {});
      return;
    } catch {}
  }

  if (typeof (supabaseAdmin as any)?.rpc === "function") {
    const rpcRes = await Promise.resolve(
      (supabaseAdmin as any).rpc("record_ad_cta_click_atomic", {
        p_ad_id: cleanAdId,
        p_user_email: cleanEmail,
        p_click_type: cleanType,
      })
    ).catch((err: unknown) => ({ error: err }));
    if (!rpcRes?.error) {
      const fallbackBucket = `fallback:${Math.floor(Date.now() / 1000)}`;
      emitCtaClicksToClickHouse([
        {
          event_id: buildCtaClickBatchEventId(fallbackBucket, cleanAdId, cleanEmail, cleanType, 1),
          ad_id: cleanAdId,
          user_email: cleanEmail,
          click_type: cleanType,
          click_delta: 1,
        },
      ]);
    }
  }
}

/**
 * O(1) lookup of unflushed CTA clicks buffered in Redis for a specific user so
 * My Analytics reflects verified actions immediately before the write-behind cron flushes.
 */
export async function getPendingUserCtaClicks(userEmail: string): Promise<number> {
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  if (!cleanEmail || !isRedisAvailable()) return 0;
  try {
    if (typeof (redisConnection as any)?.hget === "function") {
      const targetKeys = getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CTA_CLICKS_PENDING, cleanEmail);
      const raws = await Promise.all(
        targetKeys.map((k) => (redisConnection as any).hget(k, cleanEmail).catch(() => null))
      );
      let total = 0;
      for (const raw of raws) {
        const parsed = Math.floor(Number(raw) || 0);
        if (parsed > 0) total += parsed;
      }
      return total;
    }
  } catch {}
  return 0;
}

/**
 * Buffers per-user impression dwell focus time, earned delta, and view delta in Redis hashes,
 * falling back directly to `record_ad_impression_telemetry` when Redis is unavailable.
 */
export async function bufferAdImpressionTelemetry(
  adId: string,
  userEmail: string,
  focusSeconds: number,
  earnedDelta: number,
  viewDelta = 1,
  platformRetainedDelta = 0
): Promise<void> {
  const cleanAdId = String(adId || "").trim();
  const cleanEmail = String(userEmail || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdId) || !cleanEmail) return;

  const clampedFocus = Math.max(0, Math.min(120, Math.round(Number(focusSeconds) || 0)));
  const cleanEarned = Math.round(Math.max(0, Number(earnedDelta) || 0) * 100) / 100;
  const cleanViews = Math.max(0, Math.round(Number(viewDelta) || 0));
  const cleanRetained = Math.round(Math.max(0, Number(platformRetainedDelta) || 0) * 100) / 100;

  if (clampedFocus === 0 && cleanEarned === 0 && cleanViews === 0 && cleanRetained === 0) return;

  if (isRedisAvailable()) {
    try {
      const compositeKey = `${cleanAdId}|${cleanEmail}`;
      const focusKey = resolveBufferShardKey(REDIS_KEY_IMP_FOCUS, compositeKey);
      const earnedKey = resolveBufferShardKey(REDIS_KEY_IMP_EARNED, compositeKey);
      const viewsKey = resolveBufferShardKey(REDIS_KEY_IMP_VIEWS, compositeKey);
      const retainedKey = resolveBufferShardKey(REDIS_KEY_IMP_RETAINED, compositeKey);
      if (typeof (redisConnection as any)?.pipeline === "function") {
        const pipe = redisConnection.pipeline();
        if (clampedFocus > 0) pipe.hincrby(focusKey, compositeKey, clampedFocus);
        if (cleanEarned > 0) pipe.hincrbyfloat(earnedKey, compositeKey, cleanEarned);
        if (cleanViews > 0) pipe.hincrby(viewsKey, compositeKey, cleanViews);
        if (cleanRetained > 0) pipe.hincrbyfloat(retainedKey, compositeKey, cleanRetained);
        await pipe.exec();
        return;
      }
      if (typeof (redisConnection as any)?.hincrby === "function") {
        if (clampedFocus > 0) {
          await redisConnection.hincrby(focusKey, compositeKey, clampedFocus);
        }
        if (cleanEarned > 0 && typeof (redisConnection as any)?.hincrbyfloat === "function") {
          await redisConnection.hincrbyfloat(earnedKey, compositeKey, cleanEarned);
        }
        if (cleanViews > 0) {
          await redisConnection.hincrby(viewsKey, compositeKey, cleanViews);
        }
        if (cleanRetained > 0 && typeof (redisConnection as any)?.hincrbyfloat === "function") {
          await redisConnection.hincrbyfloat(retainedKey, compositeKey, cleanRetained);
        }
        return;
      }
    } catch {}
  }

  if (typeof (supabaseAdmin as any)?.rpc === "function") {
    await Promise.resolve(
      (supabaseAdmin as any).rpc("record_ad_impression_telemetry", {
        p_ad_id: cleanAdId,
        p_user_email: cleanEmail,
        p_focus_seconds: clampedFocus,
        p_earned_delta: cleanEarned,
      })
    ).catch(() => {});
  }
}

const LUA_RESTORE_SUBSET_INT_HASH = `
  local src = KEYS[1]
  local dst = KEYS[2]
  local restored = 0
  for i = 1, #ARGV do
    local f = ARGV[i]
    local val = redis.call('HGET', src, f)
    if val then
      redis.call('HINCRBY', dst, f, tonumber(val))
      redis.call('HDEL', src, f)
      restored = restored + 1
    end
  end
  return restored
`;

const LUA_RESTORE_SUBSET_FLOAT_HASH = `
  local src = KEYS[1]
  local dst = KEYS[2]
  local restored = 0
  for i = 1, #ARGV do
    local f = ARGV[i]
    local val = redis.call('HGET', src, f)
    if val then
      redis.call('HINCRBYFLOAT', dst, f, tonumber(val))
      redis.call('HDEL', src, f)
      restored = restored + 1
    end
  end
  return restored
`;

function isAmbiguousTimeoutError(err: any): boolean {
  const msg = String(err?.message || err || "").toLowerCase();
  return /timeout|timed out|abort|econnreset|etimedout|502|503|504|network|fetch failed/.test(msg);
}

async function hdelFields(key: string, fields: string[]): Promise<boolean> {
  if (
    fields.length === 0 ||
    !redisConnection ||
    typeof (redisConnection as any).hdel !== "function"
  ) {
    return true;
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await (redisConnection as any).hdel(key, ...fields);
      return true;
    } catch {
      if (attempt === 2) {
        console.error(
          `[marketTelemetryBuffer] CRITICAL: Failed to HDEL ${fields.length} committed field(s) from ${key} after 3 attempts; leaving isolated to prevent double-count restore.`
        );
        return false;
      }
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
  return false;
}

/**
 * Drains buffered CTA clicks and impression dwell/earning telemetry from Redis to PostgreSQL
 * in bulk UNNEST batches of 500 rows with orphan recovery and rollback on DB failures.
 */
export async function flushMarketTelemetryBuffersToDB(options?: {
  shouldAbort?: () => boolean;
}): Promise<{
  flushedCtaClicks: number;
  flushedImpressions: number;
  aborted?: boolean;
}> {
  if (
    !isRedisAvailable() ||
    !redisConnection ||
    typeof (redisConnection as any).eval !== "function"
  ) {
    return { flushedCtaClicks: 0, flushedImpressions: 0 };
  }
  const checkAbort = () => Boolean(options?.shouldAbort && options.shouldAbort());
  if (checkAbort()) {
    return { flushedCtaClicks: 0, flushedImpressions: 0, aborted: true };
  }

  const ctaKeys = getBufferReadKeys(REDIS_KEY_CTA_CLICKS);
  const focusKeys = getBufferReadKeys(REDIS_KEY_IMP_FOCUS);
  const earnedKeys = getBufferReadKeys(REDIS_KEY_IMP_EARNED);
  const viewsKeys = getBufferReadKeys(REDIS_KEY_IMP_VIEWS);
  const retainedKeys = getBufferReadKeys(REDIS_KEY_IMP_RETAINED);

  // Recover any orphaned processing hashes from crashed workers across legacy + all shards (gated 1/min/key)
  await Promise.all([
    ...ctaKeys.map((k) => maybeRecoverTelemetryOrphans(k, LUA_RESTORE_INT_HASH)),
    ...focusKeys.map((k) => maybeRecoverTelemetryOrphans(k, LUA_RESTORE_INT_HASH)),
    ...earnedKeys.map((k) => maybeRecoverTelemetryOrphans(k, LUA_RESTORE_FLOAT_HASH)),
    ...viewsKeys.map((k) => maybeRecoverTelemetryOrphans(k, LUA_RESTORE_INT_HASH)),
    ...retainedKeys.map((k) => maybeRecoverTelemetryOrphans(k, LUA_RESTORE_FLOAT_HASH)),
  ]);

  // Single-pipeline EXISTS pre-filter skips Lua EVALs on empty hashes when idle.
  const existingKeys = await probeExistingTelemetryKeys([
    ...ctaKeys,
    ...focusKeys,
    ...earnedKeys,
    ...viewsKeys,
    ...retainedKeys,
  ]);
  const keyMayExist = (k: string) => existingKeys === null || existingKeys.has(k);

  const batchId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let flushedCtaClicks = 0;
  let flushedImpressions = 0;
  let aborted = false;

  // --------------------------------------------------------------------------
  // 1. Flush CTA Clicks (legacy + all shards)
  // --------------------------------------------------------------------------
  for (const ctaKey of ctaKeys) {
    if (checkAbort()) {
      aborted = true;
      break;
    }
    if (!keyMayExist(ctaKey)) continue;
    const procClickKey = getProcessingBatchKey(ctaKey, batchId);
    const clickIndexKey = getProcessingIndexKey(ctaKey);
    const committedClickFields = new Set<string>();
    let clickAmbiguousOrHdelFail = false;
    try {
      const rawClicks = await (redisConnection as any).eval(
        LUA_RENAME_HASH_TO_PROCESSING,
        3,
        ctaKey,
        procClickKey,
        clickIndexKey
      );
      const clickObj = pairsArrayToObject(rawClicks);
      const clickEntries = Object.entries(clickObj);

      if (clickEntries.length > 0) {
        for (let i = 0; i < clickEntries.length; i += BATCH_CHUNK_SIZE) {
          if (checkAbort()) {
            aborted = true;
            // All prior committed chunks were already HDEL'd before iteration i, so
            // LUA_RESTORE_INT_HASH atomically restores remaining uncommitted fields, DELs, and SREMs.
            await (redisConnection as any)
              .eval(LUA_RESTORE_INT_HASH, 3, procClickKey, ctaKey, clickIndexKey)
              .catch(() => {});
            clickAmbiguousOrHdelFail = true;
            break;
          }
          const chunk = clickEntries.slice(i, i + BATCH_CHUNK_SIZE);
          const hasLaterChunks = i + BATCH_CHUNK_SIZE < clickEntries.length;
          const adIds: string[] = [];
          const userEmails: string[] = [];
          const clickTypes: string[] = [];
          const deltas: number[] = [];
          const chunkKeys: string[] = [];

          for (const [k, rawVal] of chunk) {
            const parts = k.split("|");
            if (parts.length < 3) {
              chunkKeys.push(k);
              continue;
            }
            const adId = parts[0];
            const clickType = parts[parts.length - 1] || "product_cta";
            const userEmail = parts.slice(1, -1).join("|");
            const delta = Math.max(0, Math.floor(Number(rawVal) || 0));
            chunkKeys.push(k);
            if (!UUID_RE.test(adId) || !userEmail || delta <= 0) continue;
            adIds.push(adId);
            userEmails.push(userEmail);
            clickTypes.push(clickType);
            deltas.push(delta);
          }

          if (adIds.length === 0) {
            const removed = await hdelFields(procClickKey, chunkKeys);
            if (!removed) {
              clickAmbiguousOrHdelFail = true;
              break;
            }
            continue;
          }

          const { error: rpcErr } = await (supabaseAdmin as any).rpc("flush_ad_cta_clicks_batch", {
            p_ad_ids: adIds,
            p_user_emails: userEmails,
            p_click_types: clickTypes,
            p_deltas: deltas,
          });

          const clearPendingForChunk = async () => {
            const perUserByKey = new Map<string, Map<string, number>>();
            for (let j = 0; j < userEmails.length; j++) {
              const em = userEmails[j];
              const d = deltas[j] || 0;
              if (!em || d <= 0) continue;
              const targetKey = resolveBufferShardKey(REDIS_KEY_USER_CTA_CLICKS_PENDING, em);
              let bucket = perUserByKey.get(targetKey);
              if (!bucket) {
                bucket = new Map();
                perUserByKey.set(targetKey, bucket);
              }
              bucket.set(em, (bucket.get(em) || 0) + d);
            }
            for (const [targetKey, perUser] of perUserByKey) {
              const args: Array<string | number> = [];
              for (const [em, d] of perUser) args.push(em, d);
              if (args.length === 0) continue;
              const remaining = (await (redisConnection as any)
                .eval(LUA_DECREMENT_PENDING_USER_HASH, 1, targetKey, ...args)
                .catch(() => [])) as Array<string | number> | null;
              if (
                targetKey !== REDIS_KEY_USER_CTA_CLICKS_PENDING &&
                Array.isArray(remaining) &&
                remaining.length > 0
              ) {
                await (redisConnection as any)
                  .eval(
                    LUA_DECREMENT_PENDING_USER_HASH,
                    1,
                    REDIS_KEY_USER_CTA_CLICKS_PENDING,
                    ...remaining
                  )
                  .catch(() => {});
              }
            }
          };

          if (!rpcErr) {
            flushedCtaClicks += deltas.reduce((s, d) => s + d, 0);
            chunkKeys.forEach((k) => committedClickFields.add(k));
            const removed = await hdelFields(procClickKey, chunkKeys);
            await clearPendingForChunk();
            if (!removed) {
              // Selective restore: discard committed unacked chunk while preserving later uncommitted chunks.
              if (hasLaterChunks) {
                await (redisConnection as any)
                  .eval(LUA_RESTORE_EXCEPT_FIELDS_INT, 3, procClickKey, ctaKey, clickIndexKey, ...chunkKeys)
                  .catch(() => {});
              } else {
                await (redisConnection as any).del?.(procClickKey)?.catch?.(() => {});
              }
              await (redisConnection as any).srem?.(clickIndexKey, procClickKey)?.catch?.(() => {});
              clickAmbiguousOrHdelFail = true;
              break;
            }
            // Mirror committed CTA clicks to ClickHouse AFTER hdelFields succeeds so failed-HDEL
            // retries never double-emit, and tag each row with a batch-scoped deterministic event_id.
            emitCtaClicksToClickHouse(
              adIds.map((adId, idx) => ({
                event_id: buildCtaClickBatchEventId(
                  procClickKey,
                  adId,
                  userEmails[idx],
                  clickTypes[idx],
                  deltas[idx]
                ),
                ad_id: adId,
                user_email: userEmails[idx],
                click_type: clickTypes[idx],
                click_delta: deltas[idx],
              }))
            );
          } else if (isMissingRpcError(rpcErr)) {
            let fallbackHadError = false;
            for (let j = 0; j < adIds.length; j++) {
              for (let c = 0; c < Math.min(deltas[j], 20); c++) {
                const fbRes = await Promise.resolve(
                  (supabaseAdmin as any).rpc("record_ad_cta_click_atomic", {
                    p_ad_id: adIds[j],
                    p_user_email: userEmails[j],
                    p_click_type: clickTypes[j],
                  })
                ).catch((e: any) => ({ error: e }));
                if (fbRes?.error) {
                  fallbackHadError = true;
                  break;
                }
              }
              if (fallbackHadError) break;
              flushedCtaClicks += deltas[j];
            }
            if (fallbackHadError) {
              clickAmbiguousOrHdelFail = true;
              break;
            }
            chunkKeys.forEach((k) => committedClickFields.add(k));
            const removed = await hdelFields(procClickKey, chunkKeys);
            await clearPendingForChunk();
            if (!removed) {
              if (hasLaterChunks) {
                await (redisConnection as any)
                  .eval(LUA_RESTORE_EXCEPT_FIELDS_INT, 3, procClickKey, ctaKey, clickIndexKey, ...chunkKeys)
                  .catch(() => {});
              } else {
                await (redisConnection as any).del?.(procClickKey)?.catch?.(() => {});
              }
              await (redisConnection as any).srem?.(clickIndexKey, procClickKey)?.catch?.(() => {});
              clickAmbiguousOrHdelFail = true;
              break;
            }
            emitCtaClicksToClickHouse(
              adIds.map((adId, idx) => ({
                event_id: buildCtaClickBatchEventId(
                  procClickKey,
                  adId,
                  userEmails[idx],
                  clickTypes[idx],
                  deltas[idx]
                ),
                ad_id: adId,
                user_email: userEmails[idx],
                click_type: clickTypes[idx],
                click_delta: deltas[idx],
              }))
            );
          } else if (isAmbiguousTimeoutError(rpcErr)) {
            // Do NOT restore on ambiguous timeout (avoids double-counting if DB committed)
            clickAmbiguousOrHdelFail = true;
            console.error("[marketTelemetryBuffer] Ambiguous RPC timeout flushing CTA clicks; skipping restore:", rpcErr?.message || rpcErr);
            break;
          } else {
            // Restore ONLY uncommitted chunk keys from this point forward
            const uncommitted = clickEntries.slice(i).map(([k]) => k).filter((k) => !committedClickFields.has(k));
            if (uncommitted.length > 0) {
              await (redisConnection as any)
                .eval(LUA_RESTORE_SUBSET_INT_HASH, 2, procClickKey, ctaKey, ...uncommitted)
                .catch(() => {});
            }
            break;
          }
        }
        if (!clickAmbiguousOrHdelFail) {
          let clickDeleted = false;
          await (redisConnection as any)
            .del?.(procClickKey)
            .then(() => {
              clickDeleted = true;
            })
            .catch(() => {});
          if (clickDeleted) {
            await (redisConnection as any).srem?.(clickIndexKey, procClickKey).catch(() => {});
          }
        }
      }
    } catch (err) {
      if (!clickAmbiguousOrHdelFail && committedClickFields.size === 0 && !isAmbiguousTimeoutError(err)) {
        let clickRestored = false;
        await (redisConnection as any)
          .eval(LUA_RESTORE_INT_HASH, 3, procClickKey, ctaKey, clickIndexKey)
          .then(() => {
            clickRestored = true;
          })
          .catch(() => {});
        if (clickRestored) {
          await (redisConnection as any).srem?.(clickIndexKey, procClickKey).catch(() => {});
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // 2. Flush Impression Focus Time, Earned & View Counters (legacy + all shards)
  // --------------------------------------------------------------------------
  for (let shardPos = 0; shardPos < focusKeys.length; shardPos++) {
    if (aborted || checkAbort()) {
      aborted = true;
      break;
    }
    const focusKey = focusKeys[shardPos];
    const earnedKey = earnedKeys[shardPos];
    const viewsKey = viewsKeys[shardPos];
    const retainedKey = retainedKeys[shardPos];
    const hasFocus = keyMayExist(focusKey);
    const hasEarned = keyMayExist(earnedKey);
    const hasViews = keyMayExist(viewsKey);
    const hasRetained = keyMayExist(retainedKey);
    if (!hasFocus && !hasEarned && !hasViews && !hasRetained) continue;

    const procFocusKey = getProcessingBatchKey(focusKey, batchId);
    const procEarnedKey = getProcessingBatchKey(earnedKey, batchId);
    const procViewsKey = getProcessingBatchKey(viewsKey, batchId);
    const procRetainedKey = getProcessingBatchKey(retainedKey, batchId);
    const focusIndexKey = getProcessingIndexKey(focusKey);
    const earnedIndexKey = getProcessingIndexKey(earnedKey);
    const viewsIndexKey = getProcessingIndexKey(viewsKey);
    const retainedIndexKey = getProcessingIndexKey(retainedKey);
    const committedImpFields = new Set<string>();
    let impAmbiguousOrHdelFail = false;

    try {
      const [rawFocus, rawEarned, rawViews, rawRetained] = await Promise.all([
        hasFocus ? (redisConnection as any).eval(LUA_RENAME_HASH_TO_PROCESSING, 3, focusKey, procFocusKey, focusIndexKey) : [],
        hasEarned ? (redisConnection as any).eval(LUA_RENAME_HASH_TO_PROCESSING, 3, earnedKey, procEarnedKey, earnedIndexKey) : [],
        hasViews ? (redisConnection as any).eval(LUA_RENAME_HASH_TO_PROCESSING, 3, viewsKey, procViewsKey, viewsIndexKey) : [],
        hasRetained ? (redisConnection as any).eval(LUA_RENAME_HASH_TO_PROCESSING, 3, retainedKey, procRetainedKey, retainedIndexKey) : [],
      ]);

      const focusMap = pairsArrayToObject(rawFocus);
      const earnedMap = pairsArrayToObject(rawEarned);
      const viewsMap = pairsArrayToObject(rawViews);
      const retainedMap = pairsArrayToObject(rawRetained);

      const allCompositeKeys = Array.from(
        new Set([
          ...Object.keys(focusMap),
          ...Object.keys(earnedMap),
          ...Object.keys(viewsMap),
          ...Object.keys(retainedMap),
        ])
      );

      if (allCompositeKeys.length > 0) {
        for (let i = 0; i < allCompositeKeys.length; i += BATCH_CHUNK_SIZE) {
          if (checkAbort()) {
            aborted = true;
            // All prior committed chunks were already HDEL'd before iteration i, so
            // full restore scripts atomically restore remaining uncommitted fields, DEL, and SREM.
            await Promise.all([
              (redisConnection as any).eval(LUA_RESTORE_INT_HASH, 3, procFocusKey, focusKey, focusIndexKey).catch(() => {}),
              (redisConnection as any).eval(LUA_RESTORE_FLOAT_HASH, 3, procEarnedKey, earnedKey, earnedIndexKey).catch(() => {}),
              (redisConnection as any).eval(LUA_RESTORE_INT_HASH, 3, procViewsKey, viewsKey, viewsIndexKey).catch(() => {}),
              (redisConnection as any).eval(LUA_RESTORE_FLOAT_HASH, 3, procRetainedKey, retainedKey, retainedIndexKey).catch(() => {}),
            ]);
            impAmbiguousOrHdelFail = true;
            break;
          }
          const chunkKeys = allCompositeKeys.slice(i, i + BATCH_CHUNK_SIZE);
          const adIds: string[] = [];
          const userEmails: string[] = [];
          const focusDeltas: number[] = [];
          const earnedDeltas: number[] = [];
          const viewDeltas: number[] = [];
          const retainedDeltas: number[] = [];

          for (const k of chunkKeys) {
            const sepIdx = k.indexOf("|");
            if (sepIdx <= 0) continue;
            const adId = k.slice(0, sepIdx);
            const userEmail = k.slice(sepIdx + 1);
            const focus = Math.max(0, Math.round(Number(focusMap[k] || 0) || 0));
            const earned = Math.round(Math.max(0, Number(earnedMap[k] || 0) || 0) * 100) / 100;
            const views = Math.max(0, Math.round(Number(viewsMap[k] || 0) || 0));
            const retained = Math.round(Math.max(0, Number(retainedMap[k] || 0) || 0) * 100) / 100;
            if (!UUID_RE.test(adId) || !userEmail) continue;
            if (focus === 0 && earned === 0 && views === 0 && retained === 0) continue;
            adIds.push(adId);
            userEmails.push(userEmail);
            focusDeltas.push(focus);
            earnedDeltas.push(earned);
            viewDeltas.push(views);
            retainedDeltas.push(retained);
          }

          if (adIds.length === 0) {
            const delOk = await Promise.all([
              hdelFields(procFocusKey, chunkKeys),
              hdelFields(procEarnedKey, chunkKeys),
              hdelFields(procViewsKey, chunkKeys),
              hdelFields(procRetainedKey, chunkKeys),
            ]);
            if (delOk.some((ok) => !ok)) {
              impAmbiguousOrHdelFail = true;
              break;
            }
            continue;
          }

          let impErr: any = null;
          const rpcParams: Record<string, any> = {
            p_ad_ids: adIds,
            p_user_emails: userEmails,
            p_focus_deltas: focusDeltas,
            p_earned_deltas: earnedDeltas,
            p_view_deltas: viewDeltas,
          };
          if (retainedDeltas.some((d) => d > 0)) {
            rpcParams.p_retained_deltas = retainedDeltas;
          }

          ({ error: impErr } = await (supabaseAdmin as any).rpc(
            "flush_ad_impression_telemetry_batch",
            rpcParams
          ));

          if (impErr && rpcParams.p_retained_deltas && isMissingRpcError(impErr)) {
            delete rpcParams.p_retained_deltas;
            ({ error: impErr } = await (supabaseAdmin as any).rpc(
              "flush_ad_impression_telemetry_batch",
              rpcParams
            ));
          }

          if (!impErr) {
            flushedImpressions += adIds.length;
            chunkKeys.forEach((k) => committedImpFields.add(k));
            const delOk = await Promise.all([
              hdelFields(procFocusKey, chunkKeys),
              hdelFields(procEarnedKey, chunkKeys),
              hdelFields(procViewsKey, chunkKeys),
              hdelFields(procRetainedKey, chunkKeys),
            ]);
            if (delOk.some((ok) => !ok)) {
              const hasLaterImpChunks = i + BATCH_CHUNK_SIZE < allCompositeKeys.length;
              if (hasLaterImpChunks) {
                await Promise.all([
                  (redisConnection as any).eval(LUA_RESTORE_EXCEPT_FIELDS_INT, 3, procFocusKey, focusKey, focusIndexKey, ...chunkKeys).catch(() => {}),
                  (redisConnection as any).eval(LUA_RESTORE_EXCEPT_FIELDS_FLOAT, 3, procEarnedKey, earnedKey, earnedIndexKey, ...chunkKeys).catch(() => {}),
                  (redisConnection as any).eval(LUA_RESTORE_EXCEPT_FIELDS_INT, 3, procViewsKey, viewsKey, viewsIndexKey, ...chunkKeys).catch(() => {}),
                  (redisConnection as any).eval(LUA_RESTORE_EXCEPT_FIELDS_FLOAT, 3, procRetainedKey, retainedKey, retainedIndexKey, ...chunkKeys).catch(() => {}),
                ]);
              } else {
                await Promise.all([
                  (redisConnection as any).del?.(procFocusKey)?.catch?.(() => {}),
                  (redisConnection as any).del?.(procEarnedKey)?.catch?.(() => {}),
                  (redisConnection as any).del?.(procViewsKey)?.catch?.(() => {}),
                  (redisConnection as any).del?.(procRetainedKey)?.catch?.(() => {}),
                ]);
              }
              await Promise.all([
                (redisConnection as any).srem?.(focusIndexKey, procFocusKey)?.catch?.(() => {}),
                (redisConnection as any).srem?.(earnedIndexKey, procEarnedKey)?.catch?.(() => {}),
                (redisConnection as any).srem?.(viewsIndexKey, procViewsKey)?.catch?.(() => {}),
                (redisConnection as any).srem?.(retainedIndexKey, procRetainedKey)?.catch?.(() => {}),
              ]);
              impAmbiguousOrHdelFail = true;
              break;
            }
          } else if (isMissingRpcError(impErr)) {
            let fbErr = false;
            for (let j = 0; j < adIds.length; j++) {
              const fbRes = await Promise.resolve(
                (supabaseAdmin as any).rpc("record_ad_impression_telemetry", {
                  p_ad_id: adIds[j],
                  p_user_email: userEmails[j],
                  p_focus_seconds: Math.min(120, focusDeltas[j]),
                  p_earned_delta: earnedDeltas[j],
                })
              ).catch((e: any) => ({ error: e }));
              if (fbRes?.error) {
                fbErr = true;
                break;
              }
              flushedImpressions += 1;
            }
            if (fbErr) {
              impAmbiguousOrHdelFail = true;
              break;
            }
            chunkKeys.forEach((k) => committedImpFields.add(k));
            const delOk = await Promise.all([
              hdelFields(procFocusKey, chunkKeys),
              hdelFields(procEarnedKey, chunkKeys),
              hdelFields(procViewsKey, chunkKeys),
              hdelFields(procRetainedKey, chunkKeys),
            ]);
            if (delOk.some((ok) => !ok)) {
              const hasLaterImpChunks = i + BATCH_CHUNK_SIZE < allCompositeKeys.length;
              if (hasLaterImpChunks) {
                await Promise.all([
                  (redisConnection as any).eval(LUA_RESTORE_EXCEPT_FIELDS_INT, 3, procFocusKey, focusKey, focusIndexKey, ...chunkKeys).catch(() => {}),
                  (redisConnection as any).eval(LUA_RESTORE_EXCEPT_FIELDS_FLOAT, 3, procEarnedKey, earnedKey, earnedIndexKey, ...chunkKeys).catch(() => {}),
                  (redisConnection as any).eval(LUA_RESTORE_EXCEPT_FIELDS_INT, 3, procViewsKey, viewsKey, viewsIndexKey, ...chunkKeys).catch(() => {}),
                  (redisConnection as any).eval(LUA_RESTORE_EXCEPT_FIELDS_FLOAT, 3, procRetainedKey, retainedKey, retainedIndexKey, ...chunkKeys).catch(() => {}),
                ]);
              } else {
                await Promise.all([
                  (redisConnection as any).del?.(procFocusKey)?.catch?.(() => {}),
                  (redisConnection as any).del?.(procEarnedKey)?.catch?.(() => {}),
                  (redisConnection as any).del?.(procViewsKey)?.catch?.(() => {}),
                  (redisConnection as any).del?.(procRetainedKey)?.catch?.(() => {}),
                ]);
              }
              await Promise.all([
                (redisConnection as any).srem?.(focusIndexKey, procFocusKey)?.catch?.(() => {}),
                (redisConnection as any).srem?.(earnedIndexKey, procEarnedKey)?.catch?.(() => {}),
                (redisConnection as any).srem?.(viewsIndexKey, procViewsKey)?.catch?.(() => {}),
                (redisConnection as any).srem?.(retainedIndexKey, procRetainedKey)?.catch?.(() => {}),
              ]);
              impAmbiguousOrHdelFail = true;
              break;
            }
          } else if (isAmbiguousTimeoutError(impErr)) {
            impAmbiguousOrHdelFail = true;
            console.error("[marketTelemetryBuffer] Ambiguous RPC timeout flushing impressions; skipping restore:", impErr?.message || impErr);
            break;
          } else {
            const uncommitted = allCompositeKeys.slice(i).filter((k) => !committedImpFields.has(k));
            if (uncommitted.length > 0) {
              await Promise.all([
                (redisConnection as any).eval(LUA_RESTORE_SUBSET_INT_HASH, 2, procFocusKey, focusKey, ...uncommitted).catch(() => {}),
                (redisConnection as any).eval(LUA_RESTORE_SUBSET_FLOAT_HASH, 2, procEarnedKey, earnedKey, ...uncommitted).catch(() => {}),
                (redisConnection as any).eval(LUA_RESTORE_SUBSET_INT_HASH, 2, procViewsKey, viewsKey, ...uncommitted).catch(() => {}),
                (redisConnection as any).eval(LUA_RESTORE_SUBSET_FLOAT_HASH, 2, procRetainedKey, retainedKey, ...uncommitted).catch(() => {}),
              ]);
            }
            break;
          }
        }

        if (!impAmbiguousOrHdelFail) {
          const delFlags = [false, false, false, false];
          await Promise.all([
            (redisConnection as any).del?.(procFocusKey)?.then?.(() => { delFlags[0] = true; })?.catch?.(() => {}),
            (redisConnection as any).del?.(procEarnedKey)?.then?.(() => { delFlags[1] = true; })?.catch?.(() => {}),
            (redisConnection as any).del?.(procViewsKey)?.then?.(() => { delFlags[2] = true; })?.catch?.(() => {}),
            (redisConnection as any).del?.(procRetainedKey)?.then?.(() => { delFlags[3] = true; })?.catch?.(() => {}),
          ]);
          const sremOps: Promise<unknown>[] = [];
          if (delFlags[0]) sremOps.push(Promise.resolve((redisConnection as any).srem?.(focusIndexKey, procFocusKey)).catch(() => {}));
          if (delFlags[1]) sremOps.push(Promise.resolve((redisConnection as any).srem?.(earnedIndexKey, procEarnedKey)).catch(() => {}));
          if (delFlags[2]) sremOps.push(Promise.resolve((redisConnection as any).srem?.(viewsIndexKey, procViewsKey)).catch(() => {}));
          if (delFlags[3]) sremOps.push(Promise.resolve((redisConnection as any).srem?.(retainedIndexKey, procRetainedKey)).catch(() => {}));
          if (sremOps.length > 0) await Promise.all(sremOps);
        }
      }
    } catch (err) {
      if (!impAmbiguousOrHdelFail && committedImpFields.size === 0 && !isAmbiguousTimeoutError(err)) {
        const restoreFlags = [false, false, false, false];
        await Promise.all([
          (redisConnection as any).eval(LUA_RESTORE_INT_HASH, 3, procFocusKey, focusKey, focusIndexKey).then(() => { restoreFlags[0] = true; }).catch(() => {}),
          (redisConnection as any).eval(LUA_RESTORE_FLOAT_HASH, 3, procEarnedKey, earnedKey, earnedIndexKey).then(() => { restoreFlags[1] = true; }).catch(() => {}),
          (redisConnection as any).eval(LUA_RESTORE_INT_HASH, 3, procViewsKey, viewsKey, viewsIndexKey).then(() => { restoreFlags[2] = true; }).catch(() => {}),
          (redisConnection as any).eval(LUA_RESTORE_FLOAT_HASH, 3, procRetainedKey, retainedKey, retainedIndexKey).then(() => { restoreFlags[3] = true; }).catch(() => {}),
        ]);
        const sremOps: Promise<unknown>[] = [];
        if (restoreFlags[0]) sremOps.push(Promise.resolve((redisConnection as any).srem?.(focusIndexKey, procFocusKey)).catch(() => {}));
        if (restoreFlags[1]) sremOps.push(Promise.resolve((redisConnection as any).srem?.(earnedIndexKey, procEarnedKey)).catch(() => {}));
        if (restoreFlags[2]) sremOps.push(Promise.resolve((redisConnection as any).srem?.(viewsIndexKey, procViewsKey)).catch(() => {}));
        if (restoreFlags[3]) sremOps.push(Promise.resolve((redisConnection as any).srem?.(retainedIndexKey, procRetainedKey)).catch(() => {}));
        if (sremOps.length > 0) await Promise.all(sremOps);
      }
    }
  }

  return aborted
    ? { flushedCtaClicks, flushedImpressions, aborted: true }
    : { flushedCtaClicks, flushedImpressions };
}
